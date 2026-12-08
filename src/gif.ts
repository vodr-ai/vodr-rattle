import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { CdpClient } from './cdp.js';

export interface GifRgbaFrame {
  width: number;
  height: number;
  rgba: Uint8Array; // width * height * 4
  delayCs?: number; // centiseconds (1/100s), default 12
}

export interface GifEncodeOptions {
  loopCount?: number; // 0 = infinite loop (default 0)
  defaultDelayCs?: number; // default 12 (120ms)
}

export interface DecodedRgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface GifRecorderOptions {
  maxFrames?: number; // default 36
  maxWidth?: number; // default 640
  maxHeight?: number; // default 400
  defaultDelayCs?: number; // default 18
  minIntervalMs?: number; // default 350
  browserCdp?: CdpClient; // optional browser-level CDP (retained for caller compatibility)
}

export interface GifWriteResult {
  path: string;
  frameCount: number;
  bytes: number;
}

// ============================================================================
// Pure-Node PNG Decoder (zero browser/CSP dependency)
// ============================================================================

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DECODE_PIXELS = 16_777_216; // 4096 * 4096
const MAX_SCANLINE_BYTES = 65_536 * 4; // 256 KiB per scanline max

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function pngCrc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function samplesPerPixelForColorType(colorType: number): number {
  switch (colorType) {
    case 0: // Grayscale
      return 1;
    case 2: // RGB
      return 3;
    case 3: // Indexed (PLTE)
      return 1;
    case 4: // Grayscale + Alpha
      return 2;
    case 6: // RGBA
      return 4;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }
}

function isValidBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

/**
 * Decodes a non-interlaced PNG buffer into tightly packed RGBA pixels using
 * Node's built-in `node:zlib` — 100% immune to page CSP, Trusted Types, or
 * browser disconnection.
 */
export function decodePngToRgba(pngBuf: Buffer | Uint8Array): DecodedRgbaImage {
  const buf = Buffer.isBuffer(pngBuf)
    ? pngBuf
    : Buffer.from(pngBuf.buffer, pngBuf.byteOffset, pngBuf.byteLength);

  if (buf.length < 33) {
    throw new Error(`Invalid PNG: buffer too short (${buf.length} bytes)`);
  }
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Invalid PNG: signature mismatch');
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let ihdrSeen = false;
  let iendSeen = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new Error(`Invalid PNG: truncated chunk header at offset ${offset}`);
    }
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Invalid PNG: truncated ${type} chunk`);
    }

    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = pngCrc32(buf, offset + 4, dataEnd);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `Invalid PNG: CRC mismatch in ${type} chunk (expected 0x${expectedCrc.toString(16).padStart(8, '0')}, got 0x${actualCrc.toString(16).padStart(8, '0')})`,
      );
    }

    if (type === 'IHDR') {
      if (ihdrSeen || length !== 13) {
        throw new Error('Invalid PNG: malformed IHDR chunk');
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compressionMethod = buf[dataStart + 10]!;
      const filterMethod = buf[dataStart + 11]!;
      const interlaceMethod = buf[dataStart + 12]!;

      if (width === 0 || height === 0) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
      }
      if (width * height > MAX_DECODE_PIXELS) {
        throw new Error(`PNG dimensions exceed safety limit: ${width}x${height}`);
      }
      if (!isValidBitDepth(colorType, bitDepth)) {
        throw new Error(`Unsupported PNG bit depth ${bitDepth} for color type ${colorType}`);
      }
      if (compressionMethod !== 0) {
        throw new Error(`Unsupported PNG compression method: ${compressionMethod}`);
      }
      if (filterMethod !== 0) {
        throw new Error(`Unsupported PNG filter method: ${filterMethod}`);
      }
      if (interlaceMethod !== 0) {
        throw new Error(`Unsupported interlaced PNG (interlaceMethod=${interlaceMethod})`);
      }
      ihdrSeen = true;
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0 || length > 768) {
        throw new Error(`Invalid PNG PLTE chunk length: ${length}`);
      }
      palette = new Uint8Array(buf.subarray(dataStart, dataEnd));
    } else if (type === 'tRNS') {
      trns = new Uint8Array(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IDAT') {
      if (!ihdrSeen) {
        throw new Error('Invalid PNG: IDAT appeared before IHDR');
      }
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      if (length !== 0) {
        throw new Error(`Invalid PNG: non-empty IEND chunk (${length} bytes)`);
      }
      iendSeen = true;
      offset = dataEnd + 4;
      break;
    }

    offset = dataEnd + 4; // skip verified 4-byte CRC
  }

  if (!ihdrSeen) {
    throw new Error('Invalid PNG: missing IHDR chunk');
  }
  if (!iendSeen) {
    throw new Error('Invalid PNG: missing IEND chunk');
  }
  if (idatChunks.length === 0) {
    throw new Error('Invalid PNG: missing IDAT chunk');
  }
  if (colorType === 3 && !palette) {
    throw new Error('Invalid PNG: indexed color image missing PLTE chunk');
  }

  const samplesPerPixel = samplesPerPixelForColorType(colorType);
  const bpp = Math.max(1, Math.ceil((samplesPerPixel * bitDepth) / 8));
  const scanlineBytes = Math.ceil((width * samplesPerPixel * bitDepth) / 8);
  if (scanlineBytes > MAX_SCANLINE_BYTES) {
    throw new Error(
      `PNG scanline exceeds safety limit: ${scanlineBytes} bytes > ${MAX_SCANLINE_BYTES}`,
    );
  }
  const expectedRawLen = height * (1 + scanlineBytes);

  let raw: Buffer;
  try {
    const compressed = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
    raw = zlib.inflateSync(compressed, { maxOutputLength: expectedRawLen });
  } catch (err) {
    throw new Error(`Failed to inflate PNG IDAT stream: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (raw.length !== expectedRawLen) {
    throw new Error(
      `Invalid PNG: decompressed data length mismatch (${raw.length} !== ${expectedRawLen})`,
    );
  }

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(scanlineBytes);
  let curRow = new Uint8Array(scanlineBytes);

  // Pre-decode tRNS color key for grayscale / RGB
  const trnsGray =
    colorType === 0 && trns && trns.length >= 2 ? (trns[0]! << 8) | trns[1]! : -1;
  const trnsR = colorType === 2 && trns && trns.length >= 6 ? (trns[0]! << 8) | trns[1]! : -1;
  const trnsG = colorType === 2 && trns && trns.length >= 6 ? (trns[2]! << 8) | trns[3]! : -1;
  const trnsB = colorType === 2 && trns && trns.length >= 6 ? (trns[4]! << 8) | trns[5]! : -1;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + scanlineBytes);
    const filterType = raw[rowStart]!;
    const srcOffset = rowStart + 1;

    switch (filterType) {
      case 0: // None
        for (let x = 0; x < scanlineBytes; x += 1) {
          curRow[x] = raw[srcOffset + x]!;
        }
        break;
      case 1: // Sub
        for (let x = 0; x < scanlineBytes; x += 1) {
          const left = x >= bpp ? curRow[x - bpp]! : 0;
          curRow[x] = (raw[srcOffset + x]! + left) & 0xff;
        }
        break;
      case 2: // Up
        for (let x = 0; x < scanlineBytes; x += 1) {
          const up = y > 0 ? prevRow[x]! : 0;
          curRow[x] = (raw[srcOffset + x]! + up) & 0xff;
        }
        break;
      case 3: // Average
        for (let x = 0; x < scanlineBytes; x += 1) {
          const left = x >= bpp ? curRow[x - bpp]! : 0;
          const up = y > 0 ? prevRow[x]! : 0;
          curRow[x] = (raw[srcOffset + x]! + ((left + up) >>> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let x = 0; x < scanlineBytes; x += 1) {
          const left = x >= bpp ? curRow[x - bpp]! : 0;
          const up = y > 0 ? prevRow[x]! : 0;
          const upLeft = x >= bpp && y > 0 ? prevRow[x - bpp]! : 0;
          curRow[x] = (raw[srcOffset + x]! + paethPredictor(left, up, upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
    }

    const dstRowStart = y * width * 4;

    if (colorType === 6 && bitDepth === 8) {
      rgba.set(curRow, dstRowStart);
    } else if (colorType === 2 && bitDepth === 8) {
      let s = 0;
      let d = dstRowStart;
      for (let x = 0; x < width; x += 1) {
        const r = curRow[s]!;
        const g = curRow[s + 1]!;
        const b = curRow[s + 2]!;
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = b;
        rgba[d + 3] = r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
        s += 3;
        d += 4;
      }
    } else if (colorType === 6 && bitDepth === 16) {
      let s = 0;
      let d = dstRowStart;
      for (let x = 0; x < width; x += 1) {
        rgba[d] = curRow[s]!;
        rgba[d + 1] = curRow[s + 2]!;
        rgba[d + 2] = curRow[s + 4]!;
        rgba[d + 3] = curRow[s + 6]!;
        s += 8;
        d += 4;
      }
    } else if (colorType === 2 && bitDepth === 16) {
      let s = 0;
      let d = dstRowStart;
      for (let x = 0; x < width; x += 1) {
        const r16 = (curRow[s]! << 8) | curRow[s + 1]!;
        const g16 = (curRow[s + 2]! << 8) | curRow[s + 3]!;
        const b16 = (curRow[s + 4]! << 8) | curRow[s + 5]!;
        rgba[d] = curRow[s]!;
        rgba[d + 1] = curRow[s + 2]!;
        rgba[d + 2] = curRow[s + 4]!;
        rgba[d + 3] = r16 === trnsR && g16 === trnsG && b16 === trnsB ? 0 : 255;
        s += 6;
        d += 4;
      }
    } else if (colorType === 3) {
      const pal = palette!;
      const palCount = Math.floor(pal.length / 3);
      const mask = (1 << bitDepth) - 1;
      const pixelsPerByte = 8 / bitDepth;
      let d = dstRowStart;
      for (let x = 0; x < width; x += 1) {
        let idx: number;
        if (bitDepth === 8) {
          idx = curRow[x]!;
        } else {
          const byteVal = curRow[Math.floor(x / pixelsPerByte)]!;
          const shift = 8 - bitDepth - (x % pixelsPerByte) * bitDepth;
          idx = (byteVal >>> shift) & mask;
        }
        if (idx >= palCount) {
          throw new Error(`Invalid PNG palette index ${idx} (palette has ${palCount} entries)`);
        }
        const p = idx * 3;
        rgba[d] = pal[p]!;
        rgba[d + 1] = pal[p + 1]!;
        rgba[d + 2] = pal[p + 2]!;
        rgba[d + 3] = trns && idx < trns.length ? trns[idx]! : 255;
        d += 4;
      }
    } else if (colorType === 0) {
      let d = dstRowStart;
      if (bitDepth === 8) {
        for (let x = 0; x < width; x += 1) {
          const v = curRow[x]!;
          rgba[d] = v;
          rgba[d + 1] = v;
          rgba[d + 2] = v;
          rgba[d + 3] = v === trnsGray ? 0 : 255;
          d += 4;
        }
      } else if (bitDepth === 16) {
        let s = 0;
        for (let x = 0; x < width; x += 1) {
          const v16 = (curRow[s]! << 8) | curRow[s + 1]!;
          const v = curRow[s]!;
          rgba[d] = v;
          rgba[d + 1] = v;
          rgba[d + 2] = v;
          rgba[d + 3] = v16 === trnsGray ? 0 : 255;
          s += 2;
          d += 4;
        }
      } else {
        const mask = (1 << bitDepth) - 1;
        const pixelsPerByte = 8 / bitDepth;
        for (let x = 0; x < width; x += 1) {
          const byteVal = curRow[Math.floor(x / pixelsPerByte)]!;
          const shift = 8 - bitDepth - (x % pixelsPerByte) * bitDepth;
          const sample = (byteVal >>> shift) & mask;
          const v = Math.round((sample * 255) / mask);
          rgba[d] = v;
          rgba[d + 1] = v;
          rgba[d + 2] = v;
          rgba[d + 3] = sample === trnsGray ? 0 : 255;
          d += 4;
        }
      }
    } else if (colorType === 4) {
      let d = dstRowStart;
      if (bitDepth === 8) {
        let s = 0;
        for (let x = 0; x < width; x += 1) {
          const v = curRow[s]!;
          rgba[d] = v;
          rgba[d + 1] = v;
          rgba[d + 2] = v;
          rgba[d + 3] = curRow[s + 1]!;
          s += 2;
          d += 4;
        }
      } else {
        let s = 0;
        for (let x = 0; x < width; x += 1) {
          const v = curRow[s]!;
          rgba[d] = v;
          rgba[d + 1] = v;
          rgba[d + 2] = v;
          rgba[d + 3] = curRow[s + 2]!;
          s += 4;
          d += 4;
        }
      }
    }

    // Swap row buffers
    const tmp = prevRow;
    prevRow = curRow;
    curRow = tmp;
  }

  return { width, height, rgba };
}

// ============================================================================
// Separable Area-Average (Box Filter) RGBA Downscaler
// ============================================================================

/**
 * Downscales an RGBA image proportionally to fit inside `maxWidth x maxHeight`
 * using a crisp two-pass separable area-averaging filter (preserves 1px UI lines
 * and anti-aliased text cleanly without nearest-neighbor aliasing).
 */
export function downscaleRgba(
  src: DecodedRgbaImage,
  maxWidth: number,
  maxHeight: number,
): DecodedRgbaImage {
  if (!Number.isInteger(src.width) || !Number.isInteger(src.height) || src.width <= 0 || src.height <= 0) {
    throw new Error(`Invalid source image dimensions: ${src.width}x${src.height}`);
  }
  if (src.rgba.length !== src.width * src.height * 4) {
    throw new Error(
      `Source RGBA buffer length mismatch: expected ${src.width * src.height * 4}, got ${src.rgba.length}`,
    );
  }
  if (!Number.isFinite(maxWidth) || !Number.isFinite(maxHeight) || maxWidth < 1 || maxHeight < 1) {
    throw new Error(`Invalid max dimensions for downscale: ${maxWidth}x${maxHeight}`);
  }

  const limitW = Math.floor(maxWidth);
  const limitH = Math.floor(maxHeight);

  if (src.width <= limitW && src.height <= limitH) {
    return {
      width: src.width,
      height: src.height,
      rgba: new Uint8Array(src.rgba),
    };
  }

  const scale = Math.min(limitW / src.width, limitH / src.height);
  const dstW = Math.max(1, Math.min(limitW, Math.round(src.width * scale)));
  const dstH = Math.max(1, Math.min(limitH, Math.round(src.height * scale)));

  // Pass 1: Horizontal area average (src.width x src.height -> dstW x src.height), row-major
  const tmp = new Uint8Array(dstW * src.height * 4);
  const scaleX = src.width / dstW;

  for (let y = 0; y < src.height; y += 1) {
    const srcRowBase = y * src.width * 4;
    const tmpRowBase = y * dstW * 4;
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(src.width - 1, Math.ceil(sx1) - 1);
      const invSpan = 1 / (sx1 - sx0);

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let ix = ix0; ix <= ix1; ix += 1) {
        const w = Math.min(ix + 1, sx1) - Math.max(ix, sx0);
        const off = srcRowBase + ix * 4;
        r += src.rgba[off]! * w;
        g += src.rgba[off + 1]! * w;
        b += src.rgba[off + 2]! * w;
        a += src.rgba[off + 3]! * w;
      }
      const dstOff = tmpRowBase + dx * 4;
      tmp[dstOff] = Math.min(255, Math.round(r * invSpan));
      tmp[dstOff + 1] = Math.min(255, Math.round(g * invSpan));
      tmp[dstOff + 2] = Math.min(255, Math.round(b * invSpan));
      tmp[dstOff + 3] = Math.min(255, Math.round(a * invSpan));
    }
  }

  // Pass 2: Vertical area average (dstW x src.height -> dstW x dstH), row-major
  const dst = new Uint8Array(dstW * dstH * 4);
  const scaleY = src.height / dstH;
  const rowStride = dstW * 4;
  const accRow = new Float64Array(rowStride);

  for (let dy = 0; dy < dstH; dy += 1) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(src.height - 1, Math.ceil(sy1) - 1);
    const invSpan = 1 / (sy1 - sy0);

    accRow.fill(0);
    for (let iy = iy0; iy <= iy1; iy += 1) {
      const w = Math.min(iy + 1, sy1) - Math.max(iy, sy0);
      const srcRowBase = iy * rowStride;
      for (let i = 0; i < rowStride; i += 1) {
        accRow[i] = accRow[i]! + tmp[srcRowBase + i]! * w;
      }
    }

    const dstRowBase = dy * rowStride;
    for (let i = 0; i < rowStride; i += 1) {
      dst[dstRowBase + i] = Math.min(255, Math.round(accRow[i]! * invSpan));
    }
  }

  return { width: dstW, height: dstH, rgba: dst };
}

function fitToUniformCanvas(
  img: DecodedRgbaImage,
  targetW: number,
  targetH: number,
): DecodedRgbaImage {
  if (img.width === targetW && img.height === targetH) {
    return img;
  }
  const rgba = new Uint8Array(targetW * targetH * 4);
  // Subtle dark slate letterbox background (#0f172a)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 15;
    rgba[i + 1] = 23;
    rgba[i + 2] = 42;
    rgba[i + 3] = 255;
  }
  const offsetX = Math.max(0, Math.floor((targetW - img.width) / 2));
  const offsetY = Math.max(0, Math.floor((targetH - img.height) / 2));
  const copyW = Math.min(img.width, targetW - offsetX);
  const copyH = Math.min(img.height, targetH - offsetY);

  for (let y = 0; y < copyH; y += 1) {
    const srcStart = y * img.width * 4;
    const dstStart = ((offsetY + y) * targetW + offsetX) * 4;
    rgba.set(img.rgba.subarray(srcStart, srcStart + copyW * 4), dstStart);
  }
  return { width: targetW, height: targetH, rgba };
}

// ============================================================================
// Adaptive 256-Color Median-Cut Palette Quantizer
// ============================================================================

interface ColorBin {
  r: number;
  g: number;
  b: number;
  count: number;
}

interface ColorBox {
  bins: ColorBin[];
  rMin: number;
  rMax: number;
  gMin: number;
  gMax: number;
  bMin: number;
  bMax: number;
  totalCount: number;
  priority: number;
}

const TRANSPARENT_PALETTE_INDEX = 255;

interface BuiltPalette {
  /** Flat 256 * 3 RGB table for GIF Global Color Table. */
  gct: Uint8Array;
  /** Number of active opaque colors in palette (0..256; <= 255 when hasTransparency is true). */
  colorCount: number;
  /** Non-null when total unique opaque RGB colors <= maxOpaqueColors (exact lossless mapping). */
  exactMap: Map<number, number> | null;
  /** True when at least one pixel has alpha === 0 and index 255 is reserved for transparency. */
  hasTransparency: boolean;
}

function makeColorBox(bins: ColorBin[]): ColorBox {
  let rMin = 255;
  let rMax = 0;
  let gMin = 255;
  let gMax = 0;
  let bMin = 255;
  let bMax = 0;
  let totalCount = 0;

  for (let i = 0; i < bins.length; i += 1) {
    const bin = bins[i]!;
    if (bin.r < rMin) rMin = bin.r;
    if (bin.r > rMax) rMax = bin.r;
    if (bin.g < gMin) gMin = bin.g;
    if (bin.g > gMax) gMax = bin.g;
    if (bin.b < bMin) bMin = bin.b;
    if (bin.b > bMax) bMax = bin.b;
    totalCount += bin.count;
  }

  const maxRange = Math.max(rMax - rMin, gMax - gMin, bMax - bMin);
  // Balance population and contrast so both large backgrounds and small vibrant UI accents keep crisp colors
  const priority = bins.length > 1 && maxRange > 0 ? Math.sqrt(totalCount) * maxRange : 0;

  return { bins, rMin, rMax, gMin, gMax, bMin, bMax, totalCount, priority };
}

function compositePixelRgb(rgba: Uint8Array, offset: number): [number, number, number] {
  const a = rgba[offset + 3]!;
  if (a === 255) {
    return [rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!];
  }
  if (a === 0) {
    return [0, 0, 0];
  }
  const r = Math.round((rgba[offset]! * a) / 255);
  const g = Math.round((rgba[offset + 1]! * a) / 255);
  const b = Math.round((rgba[offset + 2]! * a) / 255);
  return [r, g, b];
}

function buildGlobalPalette(frames: readonly GifRgbaFrame[]): BuiltPalette {
  const gct = new Uint8Array(256 * 3);

  // Detect whether any pixel across frames is fully transparent (alpha === 0)
  let hasTransparency = false;
  outer: for (let f = 0; f < frames.length; f += 1) {
    const rgba = frames[f]!.rgba;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] === 0) {
        hasTransparency = true;
        break outer;
      }
    }
  }

  const maxOpaqueColors = hasTransparency ? 255 : 256;

  // Fast lossless path: collect exact 24-bit colors if there are <= maxOpaqueColors distinct colors
  const exactMap = new Map<number, number>();
  let exceededExact = false;

  // 6-bit-per-channel (64x64x64 = 262,144 bins) histogram for fast median-cut
  const histCounts = new Uint32Array(262_144);

  for (let f = 0; f < frames.length; f += 1) {
    const rgba = frames[f]!.rgba;
    const len = rgba.length;
    for (let i = 0; i < len; i += 4) {
      const a = rgba[i + 3]!;
      if (hasTransparency && a < 128) {
        continue;
      }

      let r: number;
      let g: number;
      let b: number;
      if (a === 255) {
        r = rgba[i]!;
        g = rgba[i + 1]!;
        b = rgba[i + 2]!;
      } else if (a === 0) {
        r = 0;
        g = 0;
        b = 0;
      } else {
        r = Math.round((rgba[i]! * a) / 255);
        g = Math.round((rgba[i + 1]! * a) / 255);
        b = Math.round((rgba[i + 2]! * a) / 255);
      }

      if (!exceededExact) {
        const rgb24 = (r << 16) | (g << 8) | b;
        if (!exactMap.has(rgb24)) {
          if (exactMap.size < maxOpaqueColors) {
            exactMap.set(rgb24, exactMap.size);
          } else {
            exceededExact = true;
            exactMap.clear();
          }
        }
      }

      const key18 = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
      histCounts[key18] = histCounts[key18]! + 1;
    }
  }

  if (!exceededExact && (exactMap.size > 0 || hasTransparency)) {
    for (const [rgb24, idx] of exactMap.entries()) {
      const p = idx * 3;
      gct[p] = (rgb24 >>> 16) & 0xff;
      gct[p + 1] = (rgb24 >>> 8) & 0xff;
      gct[p + 2] = rgb24 & 0xff;
    }
    return { gct, colorCount: exactMap.size, exactMap, hasTransparency };
  }

  // Collect all occupied 18-bit bins with full-range 0..255 representatives
  const bins: ColorBin[] = [];
  for (let key = 0; key < 262_144; key += 1) {
    const count = histCounts[key]!;
    if (count === 0) continue;
    const r6 = (key >>> 12) & 0x3f;
    const g6 = (key >>> 6) & 0x3f;
    const b6 = key & 0x3f;
    bins.push({
      r: Math.round((r6 * 255) / 63),
      g: Math.round((g6 * 255) / 63),
      b: Math.round((b6 * 255) / 63),
      count,
    });
  }

  if (bins.length === 0) {
    return { gct, colorCount: hasTransparency ? 0 : 1, exactMap: null, hasTransparency };
  }

  const boxes: ColorBox[] = [makeColorBox(bins)];

  while (boxes.length < maxOpaqueColors) {
    let bestIdx = -1;
    let bestPriority = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i]!;
      if (box.priority > bestPriority) {
        bestPriority = box.priority;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;

    const target = boxes[bestIdx]!;
    const rSpan = target.rMax - target.rMin;
    const gSpan = target.gMax - target.gMin;
    const bSpan = target.bMax - target.bMin;

    if (gSpan >= rSpan && gSpan >= bSpan) {
      target.bins.sort((a, b) => a.g - b.g);
    } else if (rSpan >= bSpan) {
      target.bins.sort((a, b) => a.r - b.r);
    } else {
      target.bins.sort((a, b) => a.b - b.b);
    }

    const half = target.totalCount / 2;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < target.bins.length - 1; i += 1) {
      acc += target.bins[i]!.count;
      split = i + 1;
      if (acc >= half) break;
    }
    // Guarantee both halves are strictly non-empty
    split = Math.max(1, Math.min(target.bins.length - 1, split));

    const leftBins = target.bins.slice(0, split);
    const rightBins = target.bins.slice(split);

    boxes[bestIdx] = makeColorBox(leftBins);
    boxes.push(makeColorBox(rightBins));
  }

  const colorCount = Math.min(maxOpaqueColors, boxes.length);
  for (let i = 0; i < colorCount; i += 1) {
    const box = boxes[i]!;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let j = 0; j < box.bins.length; j += 1) {
      const bin = box.bins[j]!;
      sumR += bin.r * bin.count;
      sumG += bin.g * bin.count;
      sumB += bin.b * bin.count;
    }
    const p = i * 3;
    gct[p] = Math.max(0, Math.min(255, Math.round(sumR / box.totalCount)));
    gct[p + 1] = Math.max(0, Math.min(255, Math.round(sumG / box.totalCount)));
    gct[p + 2] = Math.max(0, Math.min(255, Math.round(sumB / box.totalCount)));
  }

  return { gct, colorCount, exactMap: null, hasTransparency };
}

function quantizeFrameToIndices(
  frame: GifRgbaFrame,
  palette: BuiltPalette,
  nearestCache: Int16Array | null,
): Uint8Array {
  const { width, height, rgba } = frame;
  const pixelCount = width * height;
  const indices = new Uint8Array(pixelCount);

  // Fast exact path (0 quantization error)
  if (palette.exactMap) {
    const map = palette.exactMap;
    for (let p = 0; p < pixelCount; p += 1) {
      const off = p * 4;
      if (palette.hasTransparency && rgba[off + 3]! < 128) {
        indices[p] = TRANSPARENT_PALETTE_INDEX;
        continue;
      }
      const [r, g, b] = compositePixelRgb(rgba, off);
      const key = (r << 16) | (g << 8) | b;
      indices[p] = map.get(key) ?? 0;
    }
    return indices;
  }

  const { gct, colorCount } = palette;
  const cache = nearestCache!;

  const lookupNearest = (r: number, g: number, b: number): number => {
    const r6 = r >> 2;
    const g6 = g >> 2;
    const b6 = b >> 2;
    const key18 = (r6 << 12) | (g6 << 6) | b6;
    const cached = cache[key18]!;
    if (cached >= 0) return cached;

    const qr = Math.round((r6 * 255) / 63);
    const qg = Math.round((g6 * 255) / 63);
    const qb = Math.round((b6 * 255) / 63);

    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < colorCount; i += 1) {
      const off = i * 3;
      const dr = qr - gct[off]!;
      const dg = qg - gct[off + 1]!;
      const db = qb - gct[off + 2]!;
      // Perceptual RGB squared distance (2, 4, 3 weights)
      const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist === 0) break;
      }
    }
    cache[key18] = bestIdx;
    return bestIdx;
  };

  // Floyd-Steinberg error diffusion to eliminate gradient banding cleanly
  let errCurR = new Float32Array(width + 2);
  let errCurG = new Float32Array(width + 2);
  let errCurB = new Float32Array(width + 2);
  let errNxtR = new Float32Array(width + 2);
  let errNxtG = new Float32Array(width + 2);
  let errNxtB = new Float32Array(width + 2);

  for (let y = 0; y < height; y += 1) {
    errNxtR.fill(0);
    errNxtG.fill(0);
    errNxtB.fill(0);
    const rowPixelBase = y * width;

    for (let x = 0; x < width; x += 1) {
      const p = rowPixelBase + x;
      const off = p * 4;
      if (palette.hasTransparency && rgba[off + 3]! < 128) {
        indices[p] = TRANSPARENT_PALETTE_INDEX;
        continue;
      }
      const [baseR, baseG, baseB] = compositePixelRgb(rgba, off);

      const ex = x + 1;
      const r = Math.max(0, Math.min(255, Math.round(baseR + errCurR[ex]!)));
      const g = Math.max(0, Math.min(255, Math.round(baseG + errCurG[ex]!)));
      const b = Math.max(0, Math.min(255, Math.round(baseB + errCurB[ex]!)));

      const idx = lookupNearest(r, g, b);
      indices[p] = idx;

      const pOff = idx * 3;
      const dr = r - gct[pOff]!;
      const dg = g - gct[pOff + 1]!;
      const db = b - gct[pOff + 2]!;

      if (dr !== 0 || dg !== 0 || db !== 0) {
        errCurR[ex + 1] = errCurR[ex + 1]! + dr * 0.4375; // 7/16
        errCurG[ex + 1] = errCurG[ex + 1]! + dg * 0.4375;
        errCurB[ex + 1] = errCurB[ex + 1]! + db * 0.4375;

        errNxtR[ex - 1] = errNxtR[ex - 1]! + dr * 0.1875; // 3/16
        errNxtG[ex - 1] = errNxtG[ex - 1]! + dg * 0.1875;
        errNxtB[ex - 1] = errNxtB[ex - 1]! + db * 0.1875;

        errNxtR[ex] = errNxtR[ex]! + dr * 0.3125; // 5/16
        errNxtG[ex] = errNxtG[ex]! + dg * 0.3125;
        errNxtB[ex] = errNxtB[ex]! + db * 0.3125;

        errNxtR[ex + 1] = errNxtR[ex + 1]! + dr * 0.0625; // 1/16
        errNxtG[ex + 1] = errNxtG[ex + 1]! + dg * 0.0625;
        errNxtB[ex + 1] = errNxtB[ex + 1]! + db * 0.0625;
      }
    }

    const tmpR = errCurR;
    errCurR = errNxtR;
    errNxtR = tmpR;
    const tmpG = errCurG;
    errCurG = errNxtG;
    errNxtG = tmpG;
    const tmpB = errCurB;
    errCurB = errNxtB;
    errNxtB = tmpB;
  }

  return indices;
}

// ============================================================================
// Spec-Compliant GIF89a Variable-Width LZW Encoder
// ============================================================================

const LZW_MIN_CODE_SIZE = 8;
const LZW_CLEAR_CODE = 1 << LZW_MIN_CODE_SIZE; // 256
const LZW_EOI_CODE = LZW_CLEAR_CODE + 1; // 257
const LZW_MAX_TABLE_CODE = 4095; // reset BEFORE hitting 4096
const LZW_HASH_SIZE = 8192;
const LZW_HASH_MASK = LZW_HASH_SIZE - 1;

function encodeLzwSubBlocks(indices: Uint8Array): Buffer {
  const chunks: Buffer[] = [];
  const subBlock = new Uint8Array(255);
  let subBlockLen = 0;

  let bitBuf = 0;
  let bitCount = 0;

  const flushSubBlock = (): void => {
    if (subBlockLen === 0) return;
    const block = Buffer.allocUnsafe(subBlockLen + 1);
    block[0] = subBlockLen;
    block.set(subBlock.subarray(0, subBlockLen), 1);
    chunks.push(block);
    subBlockLen = 0;
  };

  const writeCode = (code: number, width: number): void => {
    bitBuf |= code << bitCount;
    bitCount += width;
    while (bitCount >= 8) {
      subBlock[subBlockLen] = bitBuf & 0xff;
      subBlockLen += 1;
      bitBuf >>>= 8;
      bitCount -= 8;
      if (subBlockLen === 255) {
        flushSubBlock();
      }
    }
  };

  // Flat open-addressed hash table: key = (prefix << 8) | k
  const tableKeys = new Int32Array(LZW_HASH_SIZE);
  const tableVals = new Int16Array(LZW_HASH_SIZE);
  tableKeys.fill(-1);

  const hashSlot = (key: number): number => (Math.imul(key, 2654435761) >>> 19) & LZW_HASH_MASK;

  let codeSize = LZW_MIN_CODE_SIZE + 1; // 9
  let nextCode = LZW_EOI_CODE + 1; // 258

  // Emit initial Clear code
  writeCode(LZW_CLEAR_CODE, codeSize);

  if (indices.length > 0) {
    let prefix = indices[0]!;

    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i]!;
      const key = (prefix << 8) | k;

      let slot = hashSlot(key);
      let foundCode = -1;
      while (true) {
        const existing = tableKeys[slot]!;
        if (existing === -1) break;
        if (existing === key) {
          foundCode = tableVals[slot]!;
          break;
        }
        slot = (slot + 1) & LZW_HASH_MASK;
      }

      if (foundCode !== -1) {
        prefix = foundCode;
      } else {
        writeCode(prefix, codeSize);
        if (nextCode < LZW_MAX_TABLE_CODE) {
          tableKeys[slot] = key;
          tableVals[slot] = nextCode;
          // Standard GIF LZW bit-width transition: after emitting the code that causes
          // the decoder to reach (1 << codeSize), advance codeSize for subsequent codes.
          if (nextCode === 1 << codeSize && codeSize < 12) {
            codeSize += 1;
          }
          nextCode += 1;
        } else {
          // Reset dictionary BEFORE hitting code 4096 so high-entropy frames never corrupt LZW
          writeCode(LZW_CLEAR_CODE, codeSize);
          tableKeys.fill(-1);
          nextCode = LZW_EOI_CODE + 1;
          codeSize = LZW_MIN_CODE_SIZE + 1;
        }
        prefix = k;
      }
    }

    // Emit final prefix; if that causes decoder's nextCode to reach (1 << codeSize),
    // bump codeSize before writing EOI so encoder and decoder remain in exact bit lockstep.
    writeCode(prefix, codeSize);
    if (nextCode === 1 << codeSize && codeSize < 12) {
      codeSize += 1;
    }
  }

  writeCode(LZW_EOI_CODE, codeSize);

  if (bitCount > 0) {
    subBlock[subBlockLen] = bitBuf & 0xff;
    subBlockLen += 1;
    bitBuf = 0;
    bitCount = 0;
  }
  flushSubBlock();

  // Block terminator (0x00)
  chunks.push(Buffer.from([0x00]));
  return Buffer.concat(chunks);
}

// ============================================================================
// GIF89a Animated Encoder
// ============================================================================

function validateDelayCs(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid GIF ${label}: expected non-negative finite number, got ${value}`);
  }
  return Math.min(65_535, Math.round(value));
}

/**
 * Encodes one or more uniform-dimension RGBA frames into a spec-compliant
 * animated GIF89a Buffer with adaptive 256-color Global Color Table,
 * NETSCAPE2.0 looping extension, Graphic Control Extensions, and variable-width
 * LZW compression with automatic clear-code table resets.
 */
export function encodeAnimatedGif(
  frames: readonly GifRgbaFrame[],
  options?: GifEncodeOptions,
): Buffer {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('encodeAnimatedGif requires at least one RGBA frame');
  }

  const loopCountRaw = options?.loopCount ?? 0;
  if (!Number.isInteger(loopCountRaw) || loopCountRaw < 0 || loopCountRaw > 65_535) {
    throw new Error(`Invalid GIF loopCount: expected integer in [0, 65535], got ${loopCountRaw}`);
  }
  const defaultDelayCs = validateDelayCs(options?.defaultDelayCs ?? 12, 'defaultDelayCs');

  const first = frames[0]!;
  const width = first.width;
  const height = first.height;
  if (!Number.isInteger(width) || width <= 0 || width > 65_535) {
    throw new Error(`Invalid GIF width: expected integer in [1, 65535], got ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0 || height > 65_535) {
    throw new Error(`Invalid GIF height: expected integer in [1, 65535], got ${height}`);
  }

  const expectedRgbaLen = width * height * 4;
  const frameDelays: number[] = [];

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i]!;
    if (!Number.isInteger(f.width) || !Number.isInteger(f.height) || f.width <= 0 || f.height <= 0) {
      throw new Error(`Invalid dimensions on frame ${i}: ${f.width}x${f.height}`);
    }
    if (f.width !== width || f.height !== height) {
      throw new Error(
        `Inconsistent frame dimensions on frame ${i}: expected ${width}x${height}, got ${f.width}x${f.height}`,
      );
    }
    if (!(f.rgba instanceof Uint8Array) || f.rgba.length !== expectedRgbaLen) {
      throw new Error(
        `Invalid RGBA buffer length on frame ${i}: expected ${expectedRgbaLen}, got ${f.rgba?.length ?? 'invalid'}`,
      );
    }
    frameDelays.push(
      f.delayCs === undefined ? defaultDelayCs : validateDelayCs(f.delayCs, `delayCs on frame ${i}`),
    );
  }

  const palette = buildGlobalPalette(frames);
  const nearestCache = palette.exactMap ? null : new Int16Array(262_144).fill(-1);

  const parts: Buffer[] = [];

  // 1. Header ("GIF89a")
  parts.push(Buffer.from('GIF89a', 'ascii'));

  // 2. Logical Screen Descriptor (7 bytes)
  const lsd = Buffer.allocUnsafe(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0xf7; // GCT flag=1, ColorRes=7 (8-bit), Sort=0, GCT size=7 (256 entries)
  lsd[5] = palette.hasTransparency ? TRANSPARENT_PALETTE_INDEX : 0x00; // Background color index
  lsd[6] = 0x00; // Pixel aspect ratio
  parts.push(lsd);

  // 3. Global Color Table (256 * 3 = 768 bytes)
  parts.push(Buffer.from(palette.gct));

  // 4. NETSCAPE2.0 Application Extension (19 bytes)
  const netscape = Buffer.allocUnsafe(19);
  netscape[0] = 0x21; // Extension Introducer
  netscape[1] = 0xff; // Application Extension Label
  netscape[2] = 0x0b; // Block Size (11)
  netscape.write('NETSCAPE2.0', 3, 11, 'ascii');
  netscape[14] = 0x03; // Sub-block size (3)
  netscape[15] = 0x01; // Sub-block ID (1 = loop)
  netscape.writeUInt16LE(loopCountRaw, 16);
  netscape[18] = 0x00; // Block Terminator
  parts.push(netscape);

  // 5. Per-frame Graphic Control Extension + Image Descriptor + LZW Image Data
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const delayCs = frameDelays[i]!;

    // Graphic Control Extension (8 bytes)
    const gce = Buffer.allocUnsafe(8);
    gce[0] = 0x21; // Extension Introducer
    gce[1] = 0xf9; // Graphic Control Label
    gce[2] = 0x04; // Block Size
    // Packed: disposal 2 (restore bg) + transparent flag (0x01) when transparent, else disposal 1 (0x04)
    let packedFields = palette.hasTransparency ? 0x08 : 0x04;
    if (palette.hasTransparency) {
      packedFields |= 0x01;
    }
    gce[3] = packedFields;
    gce.writeUInt16LE(delayCs, 4);
    gce[6] = palette.hasTransparency ? TRANSPARENT_PALETTE_INDEX : 0x00; // Transparent color index
    gce[7] = 0x00; // Block Terminator
    parts.push(gce);

    // Image Descriptor (10 bytes)
    const desc = Buffer.allocUnsafe(10);
    desc[0] = 0x2c; // Image Separator
    desc.writeUInt16LE(0, 1); // Left
    desc.writeUInt16LE(0, 3); // Top
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    desc[9] = 0x00; // Packed: no LCT, not interlaced
    parts.push(desc);

    // LZW Minimum Code Size (1 byte) + LZW sub-blocks + 0x00 terminator
    parts.push(Buffer.from([LZW_MIN_CODE_SIZE]));
    const indices = quantizeFrameToIndices(frame, palette, nearestCache);
    parts.push(encodeLzwSubBlocks(indices));
  }

  // 6. GIF Trailer (0x3B)
  parts.push(Buffer.from([0x3b]));

  return Buffer.concat(parts);
}

// ============================================================================
// CDP Animated GIF Recorder (Pure-Node PNG Decode -> Uniform GIF89a)
// ============================================================================

interface BufferedPngFrame {
  pngBuf: Buffer;
  timestampMs: number;
}

function assertWritableNonSymlinkGif(resolvedPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to write GIF to symbolic link: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`GIF output path must be a regular non-symlink file: ${resolvedPath}`);
  }
}

export interface GifStartOptions {
  /** When true, caller owns Page.startScreencast/Ack/Stop and pushes PNG frames via pushPngFrame(). */
  externalScreencast?: boolean;
}

export class RattleGifRecorder {
  private readonly cdp: CdpClient;
  private readonly maxFrames: number;
  private readonly maxWidth: number;
  private readonly maxHeight: number;
  private readonly defaultDelayCs: number;
  private readonly minIntervalMs: number;

  private frames: BufferedPngFrame[] = [];
  private offScreencast: (() => void) | null = null;
  private started = false;
  private externalScreencast = false;
  private screencastStopRequested = false;
  private stopped = false;
  private disposed = false;
  private lastCapturedAtMs = 0;

  constructor(cdp: CdpClient, options?: GifRecorderOptions) {
    this.cdp = cdp;
    this.maxFrames = Math.max(1, Math.floor(options?.maxFrames ?? 36));
    this.maxWidth = Math.max(1, Math.min(65_535, Math.floor(options?.maxWidth ?? 640)));
    this.maxHeight = Math.max(1, Math.min(65_535, Math.floor(options?.maxHeight ?? 400)));
    this.defaultDelayCs = validateDelayCs(options?.defaultDelayCs ?? 18, 'defaultDelayCs');
    this.minIntervalMs = Math.max(0, Math.floor(options?.minIntervalMs ?? 350));
  }

  private stopScreencastOnce(): void {
    if (this.externalScreencast || this.screencastStopRequested) return;
    this.screencastStopRequested = true;
    this.started = false;
    void this.cdp.send('Page.stopScreencast').catch(() => {});
  }

  pushPngFrame(pngBuf: Buffer, timestampMs?: number): void {
    if (this.stopped || this.disposed) return;
    if (this.frames.length >= this.maxFrames) {
      if (!this.externalScreencast && this.started) {
        this.stopScreencastOnce();
      }
      return;
    }
    if (!Buffer.isBuffer(pngBuf) || pngBuf.length === 0) return;

    const now = typeof timestampMs === 'number' && Number.isFinite(timestampMs) ? timestampMs : Date.now();
    if (this.lastCapturedAtMs > 0 && now - this.lastCapturedAtMs < this.minIntervalMs) {
      return;
    }

    this.lastCapturedAtMs = now;
    this.frames.push({
      pngBuf,
      timestampMs: now,
    });

    if (this.frames.length >= this.maxFrames && !this.externalScreencast && this.started) {
      this.stopScreencastOnce();
    }
  }

  async start(startOptions?: GifStartOptions): Promise<void> {
    if (this.started || this.disposed) return;
    this.stopped = false;
    this.screencastStopRequested = false;
    this.externalScreencast = Boolean(startOptions?.externalScreencast);

    if (this.externalScreencast) {
      this.started = true;
      return;
    }

    const onScreencastFrame = (params: Record<string, unknown>): void => {
      // Always acknowledge immediately so Chrome's screencast pipeline never stalls
      const sessionId = params.sessionId;
      if (typeof sessionId === 'number') {
        void this.cdp.send('Page.screencastFrameAck', { sessionId }, 3_000).catch(() => {});
      }

      if (this.stopped || this.disposed) return;
      if (this.frames.length >= this.maxFrames) {
        this.stopScreencastOnce();
        return;
      }

      const data = params.data;
      if (typeof data !== 'string' || data.length === 0) return;

      const now = Date.now();
      if (this.lastCapturedAtMs > 0 && now - this.lastCapturedAtMs < this.minIntervalMs) {
        return;
      }

      this.lastCapturedAtMs = now;
      this.frames.push({
        pngBuf: Buffer.from(data, 'base64'),
        timestampMs: now,
      });

      if (this.frames.length >= this.maxFrames) {
        this.stopScreencastOnce();
      }
    };

    this.offScreencast = this.cdp.on('Page.screencastFrame', onScreencastFrame);

    try {
      await this.cdp.send('Page.enable', {}, 5_000).catch(() => {});
      await this.cdp.send('Page.startScreencast', {
        format: 'png',
        quality: 80,
        maxWidth: this.maxWidth,
        maxHeight: this.maxHeight,
        everyNthFrame: 2,
      });
      if (this.stopped || this.disposed || this.frames.length >= this.maxFrames) {
        this.stopScreencastOnce();
      } else {
        this.started = true;
      }
    } catch (err) {
      this.offScreencast?.();
      this.offScreencast = null;
      throw err;
    }
  }

  async captureNow(): Promise<void> {
    if (this.disposed || this.stopped || this.frames.length >= this.maxFrames) {
      return;
    }

    try {
      const res = await this.cdp.send<{ data?: string }>(
        'Page.captureScreenshot',
        { format: 'png', fromSurface: true },
        8_000,
      );
      if (this.disposed || this.stopped || this.frames.length >= this.maxFrames) {
        return;
      }
      if (typeof res.data === 'string' && res.data.length > 0) {
        const now = Date.now();
        this.lastCapturedAtMs = now;
        this.frames.push({
          pngBuf: Buffer.from(res.data, 'base64'),
          timestampMs: now,
        });
        if (this.frames.length >= this.maxFrames && this.started && !this.externalScreencast) {
          this.stopScreencastOnce();
        }
      }
    } catch {
      // Ignore transient screenshot errors during navigation/teardown
    }
  }

  getFrameCount(): number {
    return this.frames.length;
  }

  async stopAndWrite(outputPath: string, beforeCommit?: () => void): Promise<GifWriteResult | null> {
    this.stopped = true;
    this.offScreencast?.();
    this.offScreencast = null;

    if (this.started && !this.screencastStopRequested) {
      this.screencastStopRequested = true;
      this.started = false;
      if (!this.externalScreencast) {
        await this.cdp.send('Page.stopScreencast', {}, 3_000).catch(() => {});
      }
    }

    if (this.frames.length === 0) {
      return null;
    }

    const decoded: Array<{ img: DecodedRgbaImage; timestampMs: number }> = [];
    for (const rawFrame of this.frames) {
      try {
        const full = decodePngToRgba(rawFrame.pngBuf);
        const scaled = downscaleRgba(full, this.maxWidth, this.maxHeight);
        decoded.push({ img: scaled, timestampMs: rawFrame.timestampMs });
      } catch {
        // Skip any malformed/truncated PNG frame cleanly
      }
    }

    if (decoded.length === 0) {
      return null;
    }

    let targetW = 0;
    let targetH = 0;
    for (const item of decoded) {
      if (item.img.width > targetW) targetW = item.img.width;
      if (item.img.height > targetH) targetH = item.img.height;
    }

    const minDelayCs = Math.min(8, this.defaultDelayCs);
    const maxDelayCs = Math.max(120, this.defaultDelayCs);

    const gifFrames: GifRgbaFrame[] = decoded.map((item, idx) => {
      const uniform = fitToUniformCanvas(item.img, targetW, targetH);
      let delayCs = this.defaultDelayCs;
      if (idx + 1 < decoded.length) {
        const deltaMs = decoded[idx + 1]!.timestampMs - item.timestampMs;
        if (deltaMs > 0) {
          delayCs = Math.max(minDelayCs, Math.min(maxDelayCs, Math.round(deltaMs / 10)));
        }
      }
      return {
        width: uniform.width,
        height: uniform.height,
        rgba: uniform.rgba,
        delayCs,
      };
    });

    const gifBuf = encodeAnimatedGif(gifFrames, {
      loopCount: 0,
      defaultDelayCs: this.defaultDelayCs,
    });

    const resolvedPath = path.resolve(outputPath);
    assertWritableNonSymlinkGif(resolvedPath);
    const parentDir = path.dirname(resolvedPath);
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

    const tmpPath = path.join(
      parentDir,
      `.${path.basename(resolvedPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );

    let committed = false;
    try {
      fs.writeFileSync(tmpPath, gifBuf, { mode: 0o600, flag: 'wx' });
      if (process.platform !== 'win32') {
        fs.chmodSync(tmpPath, 0o600);
      }
      beforeCommit?.();
      assertWritableNonSymlinkGif(resolvedPath);
      fs.renameSync(tmpPath, resolvedPath);
      committed = true;
    } finally {
      if (!committed) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore temp cleanup error
        }
      }
    }

    return {
      path: resolvedPath,
      frameCount: gifFrames.length,
      bytes: gifBuf.length,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopped = true;
    this.offScreencast?.();
    this.offScreencast = null;
    if (this.started && !this.screencastStopRequested) {
      this.screencastStopRequested = true;
      this.started = false;
      if (!this.externalScreencast) {
        await this.cdp.send('Page.stopScreencast', {}, 2_000).catch(() => {});
      }
    }
    this.frames.length = 0;
  }
}
