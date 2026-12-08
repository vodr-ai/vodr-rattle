import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { launchOrAttachBrowser } from '../browser.js';
import { CdpClient, sleep } from '../cdp.js';
import {
  decodePngToRgba,
  downscaleRgba,
  encodeAnimatedGif,
  RattleGifRecorder,
  type GifRgbaFrame,
} from '../gif.js';
import { createPrng } from '../prng.js';

// ============================================================================
// Strict Reference GIF89a Parser & Bit-Exact LZW Decoder (Test Oracle)
// ============================================================================

interface ParsedGifFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  delayCs: number;
  disposalMethod: number;
  hasTransparency: boolean;
  transparentColorIndex: number;
  indices: Uint8Array;
  clearCount: number;
  maxCodeSeen: number;
}

interface ParsedGif {
  version: string;
  width: number;
  height: number;
  gct: Uint8Array;
  hasNetscapeExt: boolean;
  loopCount: number | null;
  frames: ParsedGifFrame[];
}

function decodeGifLzwStrict(
  compressed: Uint8Array,
  minCodeSize: number,
  expectedPixels: number,
): { indices: Uint8Array; clearCount: number; maxCodeSeen: number } {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  let bitPos = 0;
  const totalBits = compressed.length * 8;

  const readCode = (codeSize: number): number => {
    if (bitPos + codeSize > totalBits) {
      throw new Error(`Unexpected EOF in GIF LZW stream at bit ${bitPos}/${totalBits} (width=${codeSize})`);
    }
    let val = 0;
    for (let b = 0; b < codeSize; b += 1) {
      const idx = bitPos + b;
      const bit = (compressed[idx >>> 3]! >>> (idx & 7)) & 1;
      val |= bit << b;
    }
    bitPos += codeSize;
    return val;
  };

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  const prefixes = new Int32Array(4096);
  const suffixes = new Uint8Array(4096);
  const firstChars = new Uint8Array(4096);

  const resetTable = (): void => {
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
    for (let i = 0; i < clearCode; i += 1) {
      prefixes[i] = -1;
      suffixes[i] = i;
      firstChars[i] = i;
    }
  };
  resetTable();

  const out: number[] = [];
  const stack = new Uint8Array(4096);
  let oldCode = -1;
  let clearCount = 0;
  let maxCodeSeen = 0;
  let sawEoi = false;

  while (bitPos + codeSize <= totalBits) {
    const code = readCode(codeSize);
    if (code > maxCodeSeen) maxCodeSeen = code;
    if (code >= 4096) {
      throw new Error(`Illegal LZW code >= 4096: ${code}`);
    }

    if (code === clearCode) {
      clearCount += 1;
      resetTable();
      oldCode = -1;
      continue;
    }

    if (code === eoiCode) {
      sawEoi = true;
      break;
    }

    if (oldCode === -1) {
      if (code >= clearCode) {
        throw new Error(`First code after Clear must be root pixel (< ${clearCode}), got ${code}`);
      }
      out.push(code);
      oldCode = code;
      continue;
    }

    let inCode = code;
    let stackLen = 0;

    if (code < nextCode) {
      let cur = code;
      while (cur >= clearCode) {
        stack[stackLen] = suffixes[cur]!;
        stackLen += 1;
        cur = prefixes[cur]!;
      }
      stack[stackLen] = cur;
      stackLen += 1;
    } else if (code === nextCode) {
      // Standard LZW KwKwK case
      stack[stackLen] = firstChars[oldCode]!;
      stackLen += 1;
      let cur = oldCode;
      while (cur >= clearCode) {
        stack[stackLen] = suffixes[cur]!;
        stackLen += 1;
        cur = prefixes[cur]!;
      }
      stack[stackLen] = cur;
      stackLen += 1;
    } else {
      throw new Error(`Corrupt LZW code ${code} > nextCode ${nextCode}`);
    }

    const firstChar = stack[stackLen - 1]!;
    for (let i = stackLen - 1; i >= 0; i -= 1) {
      out.push(stack[i]!);
    }

    if (nextCode < 4096) {
      prefixes[nextCode] = oldCode;
      suffixes[nextCode] = firstChar;
      firstChars[nextCode] = firstChars[oldCode]!;
      nextCode += 1;
      if (nextCode === 1 << codeSize && codeSize < 12) {
        codeSize += 1;
      }
    }

    oldCode = inCode;
  }

  assert.equal(sawEoi, true, 'GIF LZW stream did not terminate with EOI code');
  assert.equal(
    out.length,
    expectedPixels,
    `Decoded pixel count mismatch: got ${out.length}, expected ${expectedPixels}`,
  );
  return { indices: Uint8Array.from(out), clearCount, maxCodeSeen };
}

function parseGifStrict(buf: Buffer): ParsedGif {
  assert.ok(buf.length >= 14, 'GIF buffer too short');
  const version = buf.toString('ascii', 0, 6);
  assert.equal(version, 'GIF89a', `Expected GIF89a header, got ${version}`);

  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10]!;
  const hasGct = (packed & 0x80) !== 0;
  assert.equal(hasGct, true, 'Expected Global Color Table');
  const gctCount = 1 << ((packed & 0x07) + 1);
  assert.equal(gctCount, 256, `Expected 256-entry GCT, got ${gctCount}`);

  let off = 13;
  const gct = new Uint8Array(buf.subarray(off, off + gctCount * 3));
  off += gctCount * 3;

  let hasNetscapeExt = false;
  let loopCount: number | null = null;
  let pendingDelayCs = 0;
  let pendingDisposal = 0;
  let pendingHasTransparency = false;
  let pendingTransparentIndex = 0;
  const frames: ParsedGifFrame[] = [];
  let sawTrailer = false;

  while (off < buf.length) {
    const intro = buf[off]!;
    off += 1;

    if (intro === 0x3b) {
      sawTrailer = true;
      break;
    }

    if (intro === 0x21) {
      const label = buf[off]!;
      off += 1;

      if (label === 0xff) {
        const blockSize = buf[off]!;
        off += 1;
        const appId = buf.toString('ascii', off, off + blockSize);
        off += blockSize;

        const subChunks: Buffer[] = [];
        while (true) {
          const sz = buf[off]!;
          off += 1;
          if (sz === 0) break;
          subChunks.push(buf.subarray(off, off + sz));
          off += sz;
        }
        if (appId === 'NETSCAPE2.0') {
          hasNetscapeExt = true;
          const payload = Buffer.concat(subChunks);
          assert.equal(payload.length, 3);
          assert.equal(payload[0], 0x01);
          loopCount = payload.readUInt16LE(1);
        }
      } else if (label === 0xf9) {
        const blockSize = buf[off]!;
        assert.equal(blockSize, 4);
        off += 1;
        const gcePacked = buf[off]!;
        pendingDisposal = (gcePacked >>> 2) & 0x07;
        pendingHasTransparency = (gcePacked & 0x01) !== 0;
        pendingDelayCs = buf.readUInt16LE(off + 1);
        pendingTransparentIndex = buf[off + 3]!;
        off += 4;
        assert.equal(buf[off], 0x00, 'Expected GCE terminator 0x00');
        off += 1;
      } else {
        while (true) {
          const sz = buf[off]!;
          off += 1;
          if (sz === 0) break;
          off += sz;
        }
      }
    } else if (intro === 0x2c) {
      const left = buf.readUInt16LE(off);
      const top = buf.readUInt16LE(off + 2);
      const fw = buf.readUInt16LE(off + 4);
      const fh = buf.readUInt16LE(off + 6);
      const imgPacked = buf[off + 8]!;
      off += 9;
      if ((imgPacked & 0x80) !== 0) {
        const lctCount = 1 << ((imgPacked & 0x07) + 1);
        off += lctCount * 3;
      }

      const minCodeSize = buf[off]!;
      off += 1;
      assert.equal(minCodeSize, 8, `Expected LZW minCodeSize 8, got ${minCodeSize}`);

      const subBlocks: Buffer[] = [];
      while (true) {
        const sz = buf[off]!;
        off += 1;
        if (sz === 0) break;
        assert.ok(sz >= 1 && sz <= 255);
        subBlocks.push(buf.subarray(off, off + sz));
        off += sz;
      }

      const compressed = Buffer.concat(subBlocks);
      const decoded = decodeGifLzwStrict(compressed, minCodeSize, fw * fh);
      frames.push({
        left,
        top,
        width: fw,
        height: fh,
        delayCs: pendingDelayCs,
        disposalMethod: pendingDisposal,
        hasTransparency: pendingHasTransparency,
        transparentColorIndex: pendingTransparentIndex,
        indices: decoded.indices,
        clearCount: decoded.clearCount,
        maxCodeSeen: decoded.maxCodeSeen,
      });
    } else {
      throw new Error(`Unexpected GIF block introducer 0x${intro.toString(16)} at offset ${off - 1}`);
    }
  }

  assert.equal(sawTrailer, true, 'Missing GIF 0x3B trailer');
  assert.equal(off, buf.length, `Unexpected trailing bytes after 0x3B trailer (${buf.length - off} bytes)`);

  return { version, width, height, gct, hasNetscapeExt, loopCount, frames };
}

// ============================================================================
// Minimal PNG Builder Helper (for testing all 5 PNG filters & color types)
// ============================================================================

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function buildTestPng(params: {
  width: number;
  height: number;
  colorType: number;
  bitDepth?: number;
  scanlines: Uint8Array[];
  filterTypes: number[];
  palette?: Uint8Array;
  trns?: Uint8Array;
  splitIdat?: boolean;
}): Buffer {
  const { width, height, colorType, bitDepth = 8, scanlines, filterTypes, palette, trns, splitIdat } = params;
  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  const rawRows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const line = scanlines[y]!;
    const prev = y > 0 ? scanlines[y - 1]! : null;
    const f = filterTypes[y % filterTypes.length]!;
    const encoded = Buffer.alloc(1 + line.length);
    encoded[0] = f;
    for (let x = 0; x < line.length; x += 1) {
      const cur = line[x]!;
      const left = x >= bpp ? line[x - bpp]! : 0;
      const up = prev ? prev[x]! : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp]! : 0;
      let val = cur;
      if (f === 1) val = (cur - left) & 0xff;
      else if (f === 2) val = (cur - up) & 0xff;
      else if (f === 3) val = (cur - ((left + up) >>> 1)) & 0xff;
      else if (f === 4) val = (cur - paeth(left, up, upLeft)) & 0xff;
      encoded[1 + x] = val;
    }
    rawRows.push(encoded);
  }

  const deflated = zlib.deflateSync(Buffer.concat(rawRows));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
  ];
  if (palette) chunks.push(pngChunk('PLTE', Buffer.from(palette)));
  if (trns) chunks.push(pngChunk('tRNS', Buffer.from(trns)));

  if (splitIdat && deflated.length > 4) {
    const mid = Math.floor(deflated.length / 2);
    chunks.push(pngChunk('IDAT', deflated.subarray(0, mid)));
    chunks.push(pngChunk('IDAT', deflated.subarray(mid)));
  } else {
    chunks.push(pngChunk('IDAT', deflated));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeSolidFrame(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
  delayCs?: number,
): GifRgbaFrame {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  }
  return { width, height, rgba, delayCs };
}

async function startTestHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ============================================================================
// Unit Tests: GIF89a Encoder
// ============================================================================

describe('encodeAnimatedGif', () => {
  it('encodes multi-frame synthetic RGBA into spec-compliant GIF89a with NETSCAPE2.0 and exact pixels', () => {
    const frames: GifRgbaFrame[] = [
      makeSolidFrame(24, 16, 239, 68, 68, 255, 10),
      makeSolidFrame(24, 16, 16, 185, 129, 255, 25),
      makeSolidFrame(24, 16, 59, 130, 246, 255), // falls back to defaultDelayCs
    ];

    const gif = encodeAnimatedGif(frames, { loopCount: 0, defaultDelayCs: 15 });

    assert.equal(gif.toString('ascii', 0, 6), 'GIF89a');
    assert.ok(gif.includes(Buffer.from('NETSCAPE2.0', 'ascii')), 'Expected NETSCAPE2.0 extension');
    assert.equal(gif[gif.length - 1], 0x3b, 'Expected 0x3B trailer at EOF');

    const parsed = parseGifStrict(gif);
    assert.equal(parsed.width, 24);
    assert.equal(parsed.height, 16);
    assert.equal(parsed.hasNetscapeExt, true);
    assert.equal(parsed.loopCount, 0);
    assert.equal(parsed.frames.length, 3);
    assert.deepEqual(
      parsed.frames.map((f) => f.hasTransparency),
      [false, false, false],
    );
    assert.deepEqual(
      parsed.frames.map((f) => f.delayCs),
      [10, 25, 15],
    );

    const expectedRgb: Array<[number, number, number]> = [
      [239, 68, 68],
      [16, 185, 129],
      [59, 130, 246],
    ];
    for (let f = 0; f < 3; f += 1) {
      const pf = parsed.frames[f]!;
      const [er, eg, eb] = expectedRgb[f]!;
      for (let p = 0; p < pf.indices.length; p += 1) {
        const idx = pf.indices[p]!;
        assert.equal(parsed.gct[idx * 3], er);
        assert.equal(parsed.gct[idx * 3 + 1], eg);
        assert.equal(parsed.gct[idx * 3 + 2], eb);
      }
    }
  });

  it('supports custom finite loopCount and 1x1 single-pixel frames', () => {
    const gif = encodeAnimatedGif([makeSolidFrame(1, 1, 42, 99, 211, 255, 8)], { loopCount: 4 });
    const parsed = parseGifStrict(gif);
    assert.equal(parsed.width, 1);
    assert.equal(parsed.height, 1);
    assert.equal(parsed.loopCount, 4);
    assert.equal(parsed.frames.length, 1);
    const idx = parsed.frames[0]!.indices[0]!;
    assert.deepEqual(
      [parsed.gct[idx * 3], parsed.gct[idx * 3 + 1], parsed.gct[idx * 3 + 2]],
      [42, 99, 211],
    );
  });

  it('handles high-entropy 320x200 noise with multiple LZW clear-code resets and zero corruption', () => {
    const width = 320;
    const height = 200;
    const prng = createPrng(0x5eed1234);

    const makeNoiseFrame = (): GifRgbaFrame => {
      const rgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = Math.floor(prng.next() * 256);
        rgba[i + 1] = Math.floor(prng.next() * 256);
        rgba[i + 2] = Math.floor(prng.next() * 256);
        rgba[i + 3] = 255;
      }
      return { width, height, rgba, delayCs: 12 };
    };

    const gif = encodeAnimatedGif([makeNoiseFrame(), makeNoiseFrame()]);
    const parsed = parseGifStrict(gif);

    assert.equal(parsed.width, width);
    assert.equal(parsed.height, height);
    assert.equal(parsed.frames.length, 2);

    for (const frame of parsed.frames) {
      assert.equal(frame.indices.length, width * height);
      // 64,000 random pixels force repeated 4095-code table fills and clear-code resets
      assert.ok(
        frame.clearCount >= 10,
        `Expected >= 10 LZW clear-code resets on 320x200 noise frame, got ${frame.clearCount}`,
      );
      assert.ok(frame.maxCodeSeen < 4096, `Expected LZW codes < 4096, saw ${frame.maxCodeSeen}`);
    }
  });

  it('maintains exact LZW bit-width lockstep across every boundary (512, 1024, 2048, 4095) at frame end', () => {
    // Construct sequences of distinct 2-pixel transitions so nextCode hits exact bit-width edges right at EOF
    const prng = createPrng(999111);
    const palette256 = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i += 1) {
      palette256[i * 3] = (i * 53) & 0xff;
      palette256[i * 3 + 1] = (i * 97) & 0xff;
      palette256[i * 3 + 2] = (i * 193) & 0xff;
    }

    // Test pixel counts around 255 (512 boundary), 767 (1024 boundary), 1791 (2048 boundary), 3838 (4095 boundary)
    const testWidths = [254, 255, 256, 257, 766, 767, 768, 769, 1790, 1791, 1792, 1793, 3837, 3838, 3839, 3840];
    for (const w of testWidths) {
      const rgba = new Uint8Array(w * 4);
      for (let x = 0; x < w; x += 1) {
        const ci = Math.floor(prng.next() * 256);
        rgba[x * 4] = palette256[ci * 3]!;
        rgba[x * 4 + 1] = palette256[ci * 3 + 1]!;
        rgba[x * 4 + 2] = palette256[ci * 3 + 2]!;
        rgba[x * 4 + 3] = 255;
      }
      const gif = encodeAnimatedGif([{ width: w, height: 1, rgba }]);
      const parsed = parseGifStrict(gif);
      assert.equal(parsed.frames[0]!.indices.length, w);
    }
  });

  it('quantizes smooth 24-bit gradients cleanly with median-cut palette and low color error', () => {
    const width = 128;
    const height = 64;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const off = (y * width + x) * 4;
        rgba[off] = Math.round((x / (width - 1)) * 255);
        rgba[off + 1] = Math.round((y / (height - 1)) * 255);
        rgba[off + 2] = Math.round(((x + y) / (width + height - 2)) * 255);
        rgba[off + 3] = 255;
      }
    }

    const gif = encodeAnimatedGif([{ width, height, rgba }]);
    const parsed = parseGifStrict(gif);
    const frame = parsed.frames[0]!;
    let totalAbsErr = 0;
    for (let p = 0; p < width * height; p += 1) {
      const idx = frame.indices[p]!;
      totalAbsErr +=
        Math.abs(parsed.gct[idx * 3]! - rgba[p * 4]!) +
        Math.abs(parsed.gct[idx * 3 + 1]! - rgba[p * 4 + 1]!) +
        Math.abs(parsed.gct[idx * 3 + 2]! - rgba[p * 4 + 2]!);
    }
    const meanChannelErr = totalAbsErr / (width * height * 3);
    assert.ok(meanChannelErr < 12, `Expected smooth gradient mean channel error < 12, got ${meanChannelErr.toFixed(2)}`);
  });

  it('rejects empty frames, invalid dimensions, inconsistent dimensions, and mismatched RGBA buffers', () => {
    assert.throws(() => encodeAnimatedGif([]), /at least one/i);
    assert.throws(() => encodeAnimatedGif([makeSolidFrame(0, 10, 0, 0, 0)]), /width/i);
    assert.throws(() => encodeAnimatedGif([makeSolidFrame(10, 0, 0, 0, 0)]), /height/i);
    assert.throws(
      () => encodeAnimatedGif([{ width: 65536, height: 1, rgba: new Uint8Array(65536 * 4) }]),
      /width/i,
    );
    assert.throws(
      () => encodeAnimatedGif([{ width: 4, height: 4, rgba: new Uint8Array(10) }]),
      /RGBA buffer length/i,
    );
    assert.throws(
      () =>
        encodeAnimatedGif([
          makeSolidFrame(8, 8, 255, 0, 0),
          makeSolidFrame(10, 8, 0, 255, 0),
        ]),
      /Inconsistent frame dimensions/i,
    );
    assert.throws(
      () => encodeAnimatedGif([makeSolidFrame(4, 4, 0, 0, 0)], { loopCount: -1 }),
      /loopCount/i,
    );
    assert.throws(
      () => encodeAnimatedGif([makeSolidFrame(4, 4, 0, 0, 0, 255, -3)]),
      /delayCs/i,
    );
  });

  it('preserves transparency (hasTransparency: true, index 255) when any pixel has alpha === 0 on exact and median-cut paths', () => {
    // 1. Exact-palette path: mix of alpha === 0, alpha < 128, and opaque pixels
    const exactRgba = new Uint8Array([
      255, 0, 0, 255, // (0,0) opaque red
      0, 0, 0, 0, // (1,0) fully transparent
      0, 255, 0, 255, // (2,0) opaque green
      12, 34, 56, 64, // (3,0) alpha < 128 -> maps to transparent index 255
      0, 0, 255, 255, // (0,1) opaque blue
      255, 255, 255, 0, // (1,1) fully transparent
      240, 180, 30, 200, // (2,1) semi-opaque (>= 128) -> opaque palette entry (< 255)
      10, 20, 30, 255, // (3,1) opaque dark
    ]);
    const exactGif = encodeAnimatedGif([{ width: 4, height: 2, rgba: exactRgba, delayCs: 10 }]);
    const exactParsed = parseGifStrict(exactGif);
    assert.equal(exactParsed.frames.length, 1);
    const ef = exactParsed.frames[0]!;
    assert.equal(ef.hasTransparency, true);
    assert.equal(ef.transparentColorIndex, 255);
    assert.equal(ef.indices[1], 255);
    assert.equal(ef.indices[3], 255);
    assert.equal(ef.indices[5], 255);
    for (const opaqueIdx of [0, 2, 4, 6, 7]) {
      assert.ok(ef.indices[opaqueIdx]! < 255, `Expected opaque pixel ${opaqueIdx} to use index < 255`);
    }
    const redIdx = ef.indices[0]!;
    assert.deepEqual(
      [exactParsed.gct[redIdx * 3], exactParsed.gct[redIdx * 3 + 1], exactParsed.gct[redIdx * 3 + 2]],
      [255, 0, 0],
    );

    // 2. Median-cut path (> 255 distinct opaque colors + transparent pixels)
    const width = 32;
    const height = 16;
    const gradRgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const off = (y * width + x) * 4;
        if (x === 0 && y === 0) {
          gradRgba[off] = 0;
          gradRgba[off + 1] = 0;
          gradRgba[off + 2] = 0;
          gradRgba[off + 3] = 0;
        } else if (x === 1 && y === 0) {
          gradRgba[off] = 99;
          gradRgba[off + 1] = 88;
          gradRgba[off + 2] = 77;
          gradRgba[off + 3] = 100;
        } else {
          gradRgba[off] = (x * 8) & 0xff;
          gradRgba[off + 1] = (y * 16) & 0xff;
          gradRgba[off + 2] = ((x + y) * 5) & 0xff;
          gradRgba[off + 3] = 255;
        }
      }
    }
    const mcGif = encodeAnimatedGif([{ width, height, rgba: gradRgba }]);
    const mcParsed = parseGifStrict(mcGif);
    const mf = mcParsed.frames[0]!;
    assert.equal(mf.hasTransparency, true);
    assert.equal(mf.transparentColorIndex, 255);
    assert.equal(mf.indices[0], 255);
    assert.equal(mf.indices[1], 255);
    for (let p = 2; p < width * height; p += 1) {
      assert.ok(mf.indices[p]! < 255, `Expected opaque median-cut pixel ${p} to avoid transparent index 255`);
    }
  });
});

// ============================================================================
// Unit Tests: Pure-Node PNG Decoder & Downscaler
// ============================================================================

describe('decodePngToRgba & downscaleRgba', () => {
  it('decodes RGBA and RGB PNGs across all 5 scanline filters (None, Sub, Up, Average, Paeth) and split IDATs', () => {
    const width = 10;
    const height = 10;
    const prng = createPrng(424242);

    // 1. ColorType 6 (RGBA), split IDAT chunks, cycling all 5 filters
    const rgbaLines: Uint8Array[] = [];
    for (let y = 0; y < height; y += 1) {
      const line = new Uint8Array(width * 4);
      for (let i = 0; i < line.length; i += 1) {
        line[i] = Math.floor(prng.next() * 256);
      }
      rgbaLines.push(line);
    }
    const pngRgba = buildTestPng({
      width,
      height,
      colorType: 6,
      scanlines: rgbaLines,
      filterTypes: [0, 1, 2, 3, 4],
      splitIdat: true,
    });
    const decRgba = decodePngToRgba(pngRgba);
    assert.equal(decRgba.width, width);
    assert.equal(decRgba.height, height);
    for (let y = 0; y < height; y += 1) {
      assert.deepEqual(
        decRgba.rgba.subarray(y * width * 4, (y + 1) * width * 4),
        rgbaLines[y]!,
        `RGBA mismatch on row ${y}`,
      );
    }

    // 2. ColorType 2 (RGB), cycling all 5 filters
    const rgbLines: Uint8Array[] = [];
    for (let y = 0; y < height; y += 1) {
      const line = new Uint8Array(width * 3);
      for (let i = 0; i < line.length; i += 1) {
        line[i] = Math.floor(prng.next() * 256);
      }
      rgbLines.push(line);
    }
    const pngRgb = buildTestPng({
      width,
      height,
      colorType: 2,
      scanlines: rgbLines,
      filterTypes: [4, 3, 2, 1, 0],
    });
    const decRgb = decodePngToRgba(pngRgb);
    assert.equal(decRgb.width, width);
    assert.equal(decRgb.height, height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 3;
        const d = (y * width + x) * 4;
        assert.equal(decRgb.rgba[d], rgbLines[y]![s]);
        assert.equal(decRgb.rgba[d + 1], rgbLines[y]![s + 1]);
        assert.equal(decRgb.rgba[d + 2], rgbLines[y]![s + 2]);
        assert.equal(decRgb.rgba[d + 3], 255);
      }
    }

    // 3. ColorType 3 (Indexed PLTE + tRNS)
    const pal = new Uint8Array([
      255, 0, 0, // idx 0: red
      0, 255, 0, // idx 1: green (semi-transparent via tRNS)
      0, 0, 255, // idx 2: blue
    ]);
    const trns = new Uint8Array([255, 128]);
    const idxLines = [new Uint8Array([0, 1, 2]), new Uint8Array([2, 1, 0])];
    const pngIdx = buildTestPng({
      width: 3,
      height: 2,
      colorType: 3,
      scanlines: idxLines,
      filterTypes: [0, 1],
      palette: pal,
      trns,
    });
    const decIdx = decodePngToRgba(pngIdx);
    assert.deepEqual(Array.from(decIdx.rgba.subarray(0, 12)), [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255]);

    // 4. ColorType 0 (8-bit Grayscale + tRNS) and ColorType 4 (Grayscale + Alpha)
    const pngGray = buildTestPng({
      width: 3,
      height: 1,
      colorType: 0,
      scanlines: [new Uint8Array([0, 128, 255])],
      filterTypes: [0],
      trns: new Uint8Array([0x00, 0x80]), // gray 128 transparent
    });
    const decGray = decodePngToRgba(pngGray);
    assert.deepEqual(
      Array.from(decGray.rgba),
      [0, 0, 0, 255, 128, 128, 128, 0, 255, 255, 255, 255],
    );

    const pngGrayAlpha = buildTestPng({
      width: 2,
      height: 1,
      colorType: 4,
      scanlines: [new Uint8Array([64, 200, 192, 50])],
      filterTypes: [1],
    });
    const decGrayAlpha = decodePngToRgba(pngGrayAlpha);
    assert.deepEqual(
      Array.from(decGrayAlpha.rgba),
      [64, 64, 64, 200, 192, 192, 192, 50],
    );
  });

  it('rejects malformed PNG buffers clearly', () => {
    assert.throws(() => decodePngToRgba(Buffer.from('not a png')), /too short|signature/i);
    assert.throws(() => decodePngToRgba(Buffer.alloc(64)), /signature/i);
  });

  it('rejects zlib bomb 1x1 PNG inflating beyond expectedRawLen and enforces pixel & scanline limits', () => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const makeIhdr = (w: number, h: number, colorType = 6, bitDepth = 8): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = bitDepth;
      ihdr[9] = colorType;
      return pngChunk('IHDR', ihdr);
    };

    // 1. Classic 1x1 RGBA zlib bomb: expectedRawLen = 5 bytes, compressed stream inflates to 1 MiB
    const bombDeflated = zlib.deflateSync(Buffer.alloc(1024 * 1024));
    const bombPng = Buffer.concat([
      sig,
      makeIhdr(1, 1, 6, 8),
      pngChunk('IDAT', bombDeflated),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(
      () => decodePngToRgba(bombPng),
      /Failed to inflate PNG IDAT stream|length mismatch/i,
    );

    // 2. 1-byte oversized decompressed payload (6 bytes vs expected 5 bytes)
    const plusOnePng = Buffer.concat([
      sig,
      makeIhdr(1, 1, 6, 8),
      pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(6))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(
      () => decodePngToRgba(plusOnePng),
      /Failed to inflate PNG IDAT stream|length mismatch/i,
    );

    // 3. Exceeds 16,777,216 (4096*4096) pixel cap
    const hugePixelsPng = Buffer.concat([
      sig,
      makeIhdr(4097, 4096, 6, 8),
      pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(5))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePngToRgba(hugePixelsPng), /exceed safety limit/i);

    // 4. Within pixel cap (65,537 x 1) but exceeds 65,536 * 4 scanline cap
    const hugeScanlinePng = Buffer.concat([
      sig,
      makeIhdr(65_537, 1, 6, 8),
      pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(5))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePngToRgba(hugeScanlinePng), /scanline exceeds safety limit/i);
  });

  it('rejects missing IEND, truncated chunks/headers, and corrupted chunk CRCs', () => {
    const validPng = buildTestPng({
      width: 2,
      height: 2,
      colorType: 6,
      scanlines: [
        new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
        new Uint8Array([0, 0, 255, 255, 255, 255, 0, 255]),
      ],
      filterTypes: [0, 0],
    });
    // Sanity check valid PNG decodes cleanly
    assert.equal(decodePngToRgba(validPng).width, 2);

    // 1. Missing IEND (strip the 12-byte IEND chunk)
    const missingIend = validPng.subarray(0, validPng.length - 12);
    assert.throws(() => decodePngToRgba(missingIend), /missing IEND/i);

    // 2. Truncated chunk header (6 partial bytes where IEND should start)
    const truncatedHeader = validPng.subarray(0, validPng.length - 6);
    assert.throws(() => decodePngToRgba(truncatedHeader), /truncated chunk header/i);

    // 3. Truncated IDAT chunk payload/CRC
    const truncatedIdat = validPng.subarray(0, validPng.length - 16);
    assert.throws(() => decodePngToRgba(truncatedIdat), /truncated IDAT/i);

    // 4. Corrupted IHDR CRC (flip a bit in IHDR CRC at byte offset 8 + 4 + 4 + 13 = 29)
    const badIhdrCrc = Buffer.from(validPng);
    badIhdrCrc[29] = badIhdrCrc[29]! ^ 0x01;
    assert.throws(() => decodePngToRgba(badIhdrCrc), /CRC mismatch in IHDR/i);

    // 5. Corrupted IDAT payload bit (causes IDAT CRC mismatch)
    const badIdatCrc = Buffer.from(validPng);
    // IHDR ends at 8 + (12 + 13) = 33; IDAT data starts at 33 + 8 = 41
    badIdatCrc[41] = badIdatCrc[41]! ^ 0x80;
    assert.throws(() => decodePngToRgba(badIdatCrc), /CRC mismatch in IDAT/i);
  });

  it('downscales proportionally with crisp area averaging and preserves small images untouched', () => {
    // 2x2 checkerboard: (255,0,0,255) and (255,255,255,255) -> 1x1 average = (255, 128, 128, 255)
    const src = {
      width: 2,
      height: 2,
      rgba: new Uint8Array([
        255, 0, 0, 255, 255, 255, 255, 255,
        255, 255, 255, 255, 255, 0, 0, 255,
      ]),
    };
    const scaled1 = downscaleRgba(src, 1, 1);
    assert.equal(scaled1.width, 1);
    assert.equal(scaled1.height, 1);
    assert.deepEqual(Array.from(scaled1.rgba), [255, 128, 128, 255]);

    // Aspect ratio preservation on desktop (1440x900 -> 640x400) and mobile (375x812 -> 185x400)
    const desktop = downscaleRgba(
      { width: 1440, height: 900, rgba: new Uint8Array(1440 * 900 * 4).fill(200) },
      640,
      400,
    );
    assert.equal(desktop.width, 640);
    assert.equal(desktop.height, 400);

    const mobile = downscaleRgba(
      { width: 375, height: 812, rgba: new Uint8Array(375 * 812 * 4).fill(100) },
      640,
      400,
    );
    assert.equal(mobile.height, 400);
    assert.equal(mobile.width, 185);

    // Already within bounds -> copied untouched
    const small = downscaleRgba(src, 640, 400);
    assert.equal(small.width, 2);
    assert.equal(small.height, 2);
    assert.deepEqual(small.rgba, src.rgba);
    assert.notEqual(small.rgba, src.rgba);
  });
});

// ============================================================================
// Live Chrome E2E Tests: Strict-CSP PNG Decode + RattleGifRecorder + Browser Playback
// ============================================================================

describe('RattleGifRecorder & Chrome E2E', () => {
  it('decodes real Chrome screenshots from a strict-CSP / Trusted-Types page and records a playable animated GIF', async () => {
    const server = await startTestHttpServer((req, res) => {
      if (req.url === '/strict-csp') {
        // Hostile strict CSP: blocks images, scripts, inline styles, and enforces Trusted Types
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'none'; img-src 'none'; script-src 'none'; style-src 'none'; require-trusted-types-for 'script'",
        });
        res.end('<!doctype html><html><body bgcolor="#2255aa"><h1>Strict CSP Target</h1></body></html>');
        return;
      }

      if (req.url === '/animated') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          // Strict img-src 'none' on target page to prove recorder never relies on page <img> decoding
          'Content-Security-Policy': "default-src 'self'; img-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        });
        res.end(`<!doctype html>
<html>
<head>
  <style>
    body { margin: 0; background: #0f172a; color: #f8fafc; font-family: system-ui, sans-serif; }
    #stage { width: 100vw; height: 100vh; display: flex; align-items: center; justify-content: center; gap: 24px; }
    #box { width: 240px; height: 160px; border-radius: 16px; background: #ef4444; transition: none; }
    #badge { font-size: 36px; font-weight: 700; padding: 16px 24px; border-radius: 12px; background: #1e293b; }
  </style>
</head>
<body>
  <div id="stage">
    <div id="box"></div>
    <div id="badge">FRAME 0</div>
  </div>
  <script>
    const colors = ['#ef4444', '#10b981', '#3b82f6', '#f59e0b'];
    let step = 0;
    window.__setFrame = (n) => {
      step = n;
      document.getElementById('box').style.background = colors[n % colors.length];
      document.getElementById('badge').textContent = 'FRAME ' + n;
    };
    setInterval(() => {
      step = (step + 1) % colors.length;
      window.__setFrame(step);
    }, 120);
  </script>
</body>
</html>`);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-gif-test-'));
    const session = await launchOrAttachBrowser({
      headless: true,
      incognito: true,
      targetUrl: `${server.url}/strict-csp`,
      timeoutMs: 20_000,
    });

    try {
      const { cdp } = session;
      await cdp.send('Page.enable');
      await cdp.setViewport(800, 500, false);

      // 1. Navigate to hostile strict-CSP / Trusted-Types page & capture real Chrome PNG screenshot
      const loadStrict = cdp.once('Page.loadEventFired', undefined, 10_000);
      await cdp.send('Page.navigate', { url: `${server.url}/strict-csp` });
      await loadStrict;
      await sleep(120);

      const strictShot = await cdp.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
      });
      assert.ok(strictShot.data && strictShot.data.length > 100, 'Expected Chrome PNG screenshot data');

      const strictPngBuf = Buffer.from(strictShot.data, 'base64');
      const strictRgba = decodePngToRgba(strictPngBuf);
      assert.equal(strictRgba.width, 800);
      assert.equal(strictRgba.height, 500);
      assert.equal(strictRgba.rgba.length, 800 * 500 * 4);

      // Bottom-right corner of <body bgcolor="#2255aa"> must decode to exact RGB (0x22, 0x55, 0xaa)
      const cornerOff = ((strictRgba.height - 20) * strictRgba.width + (strictRgba.width - 20)) * 4;
      assert.equal(strictRgba.rgba[cornerOff], 0x22);
      assert.equal(strictRgba.rgba[cornerOff + 1], 0x55);
      assert.equal(strictRgba.rgba[cornerOff + 2], 0xaa);
      assert.equal(strictRgba.rgba[cornerOff + 3], 255);

      const strictDown = downscaleRgba(strictRgba, 400, 300);
      assert.equal(strictDown.width, 400);
      assert.equal(strictDown.height, 250);

      // 2. Test zero-frame recorder returns null cleanly
      const emptyRecorder = new RattleGifRecorder(cdp, { maxWidth: 320, maxHeight: 200 });
      assert.equal(emptyRecorder.getFrameCount(), 0);
      const emptyResult = await emptyRecorder.stopAndWrite(path.join(tmpDir, 'empty.gif'));
      assert.equal(emptyResult, null);
      assert.equal(fs.existsSync(path.join(tmpDir, 'empty.gif')), false);
      await emptyRecorder.dispose();

      // 3. Record animated page with RattleGifRecorder (including viewport resize mid-recording)
      const loadAnim = cdp.once('Page.loadEventFired', undefined, 10_000);
      await cdp.send('Page.navigate', { url: `${server.url}/animated` });
      await loadAnim;
      await sleep(100);

      const recorder = new RattleGifRecorder(cdp, {
        maxFrames: 12,
        maxWidth: 480,
        maxHeight: 300,
        defaultDelayCs: 16,
        minIntervalMs: 180,
      });

      await recorder.start();
      await cdp.evaluate('window.__setFrame(0)');
      await recorder.captureNow();
      await sleep(180);

      await cdp.evaluate('window.__setFrame(1)');
      await recorder.captureNow();
      await sleep(180);

      await cdp.evaluate('window.__setFrame(2)');
      await recorder.captureNow();

      // Switch to mobile viewport mid-recording to exercise uniform canvas letterboxing
      await cdp.setViewport(375, 667, true);
      await sleep(120);
      await cdp.evaluate('window.__setFrame(3)');
      await recorder.captureNow();

      assert.ok(
        recorder.getFrameCount() >= 4,
        `Expected at least 4 captured frames, got ${recorder.getFrameCount()}`,
      );

      const outGifPath = path.join(tmpDir, 'nested', 'rattle-session.gif');
      const written = await recorder.stopAndWrite(outGifPath);
      assert.ok(written !== null, 'Expected GIF write result');
      assert.equal(written.path, path.resolve(outGifPath));
      assert.ok(written.frameCount >= 4, `Expected >= 4 encoded frames, got ${written.frameCount}`);
      assert.ok(written.bytes > 1_000, `Expected non-trivial GIF size, got ${written.bytes}`);

      // Verify atomic rename left no leftover .tmp files
      const nestedEntries = fs.readdirSync(path.dirname(outGifPath));
      assert.deepEqual(nestedEntries, ['rattle-session.gif']);

      const gifBytes = fs.readFileSync(outGifPath);
      assert.equal(gifBytes.length, written.bytes);

      // Verify strict spec compliance & bit-exact LZW decode on the recorded Chrome GIF
      const parsedGif = parseGifStrict(gifBytes);
      assert.equal(parsedGif.frames.length, written.frameCount);
      assert.equal(parsedGif.hasNetscapeExt, true);
      assert.equal(parsedGif.loopCount, 0);
      assert.ok(parsedGif.width > 0 && parsedGif.width <= 480);
      assert.ok(parsedGif.height > 0 && parsedGif.height <= 300);

      // 4. Load the exact written .gif file back into real Chrome via data:image/gif;base64,...
      //    and assert Chromium's native GIF decoder renders it with valid dimensions and pixels!
      await cdp.setViewport(800, 500, false);
      const loadBlank = cdp.once('Page.loadEventFired', undefined, 10_000);
      await cdp.send('Page.navigate', { url: 'about:blank' });
      await loadBlank;

      const dataUrl = `data:image/gif;base64,${gifBytes.toString('base64')}`;
      const browserCheck = await cdp.evaluate<{
        complete: boolean;
        naturalWidth: number;
        naturalHeight: number;
        nonZeroAlphaPixels: number;
        distinctColors: number;
      }>(
        `new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const data = ctx.getImageData(0, 0, c.width, c.height).data;
            let nonZeroAlphaPixels = 0;
            const seen = new Set();
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 3] > 0) nonZeroAlphaPixels++;
              if (seen.size < 32) seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
            }
            resolve({
              complete: img.complete,
              naturalWidth: img.naturalWidth,
              naturalHeight: img.naturalHeight,
              nonZeroAlphaPixels,
              distinctColors: seen.size,
            });
          };
          img.onerror = () => reject(new Error('Chrome rejected encoded GIF image'));
          img.src = ${JSON.stringify(dataUrl)};
        })`,
        true,
        10_000,
      );

      assert.equal(browserCheck.complete, true);
      assert.equal(browserCheck.naturalWidth, parsedGif.width);
      assert.equal(browserCheck.naturalHeight, parsedGif.height);
      assert.equal(browserCheck.nonZeroAlphaPixels, parsedGif.width * parsedGif.height);
      assert.ok(
        browserCheck.distinctColors >= 2,
        `Expected rendered GIF to contain multiple colors, got ${browserCheck.distinctColors}`,
      );

      // 5. Also verify Chrome's native GIF decoder renders a 320x200 high-entropy multi-reset LZW noise GIF
      const noisePrng = createPrng(0xabcdef01);
      const noiseRgba = new Uint8Array(320 * 200 * 4);
      for (let i = 0; i < noiseRgba.length; i += 4) {
        noiseRgba[i] = Math.floor(noisePrng.next() * 256);
        noiseRgba[i + 1] = Math.floor(noisePrng.next() * 256);
        noiseRgba[i + 2] = Math.floor(noisePrng.next() * 256);
        noiseRgba[i + 3] = 255;
      }
      const noiseGif = encodeAnimatedGif([{ width: 320, height: 200, rgba: noiseRgba }]);
      const noiseDataUrl = `data:image/gif;base64,${noiseGif.toString('base64')}`;
      const noiseCheck = await cdp.evaluate<{ complete: boolean; naturalWidth: number; naturalHeight: number }>(
        `new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve({
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
          });
          img.onerror = () => reject(new Error('Chrome rejected high-entropy noise GIF'));
          img.src = ${JSON.stringify(noiseDataUrl)};
        })`,
        true,
        10_000,
      );
      assert.equal(noiseCheck.complete, true);
      assert.equal(noiseCheck.naturalWidth, 320);
      assert.equal(noiseCheck.naturalHeight, 200);

      await recorder.dispose();
      assert.equal(recorder.getFrameCount(), 0);
    } finally {
      await session.close();
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('acknowledges every Page.screencastFrame immediately and enforces minIntervalMs and maxFrames', async () => {
    // Build a valid tiny 2x2 PNG payload for simulated screencast events
    const samplePng = buildTestPng({
      width: 2,
      height: 2,
      colorType: 6,
      scanlines: [
        new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
        new Uint8Array([0, 0, 255, 255, 255, 255, 0, 255]),
      ],
      filterTypes: [0, 0],
    });
    const sampleBase64 = samplePng.toString('base64');

    const sentCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const handlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();

    // Lightweight CdpClient test double matching CdpClient surface
    const fakeCdp = Object.create(CdpClient.prototype) as CdpClient & {
      emitEvent: (method: string, params: Record<string, unknown>) => void;
    };
    fakeCdp.send = (async (method: string, params: Record<string, unknown> = {}) => {
      sentCalls.push({ method, params });
      if (method === 'Page.captureScreenshot') {
        return { data: sampleBase64 };
      }
      return {};
    }) as CdpClient['send'];
    fakeCdp.on = ((event: string, handler: (params: Record<string, unknown>) => void) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    }) as CdpClient['on'];
    fakeCdp.emitEvent = (method: string, params: Record<string, unknown>) => {
      for (const h of handlers.get(method) ?? []) {
        h(params);
      }
    };

    const recorder = new RattleGifRecorder(fakeCdp, {
      maxFrames: 2,
      maxWidth: 320,
      maxHeight: 200,
      minIntervalMs: 80,
      defaultDelayCs: 14,
    });

    await recorder.start();
    const startCall = sentCalls.find((c) => c.method === 'Page.startScreencast');
    assert.ok(startCall, 'Expected Page.startScreencast command');
    assert.deepEqual(startCall.params, {
      format: 'png',
      quality: 80,
      maxWidth: 320,
      maxHeight: 200,
      everyNthFrame: 2,
    });

    // Emit 3 immediate frames: #1 accepted, #2 and #3 throttled by minIntervalMs, ALL 3 acked!
    fakeCdp.emitEvent('Page.screencastFrame', { sessionId: 101, data: sampleBase64 });
    fakeCdp.emitEvent('Page.screencastFrame', { sessionId: 102, data: sampleBase64 });
    fakeCdp.emitEvent('Page.screencastFrame', { sessionId: 103, data: sampleBase64 });
    assert.equal(recorder.getFrameCount(), 1);

    // Wait past minIntervalMs, emit #4 (accepted -> hits maxFrames=2 -> auto-stops screencast!) and #5 (dropped, still acked!)
    await sleep(95);
    fakeCdp.emitEvent('Page.screencastFrame', { sessionId: 104, data: sampleBase64 });
    assert.ok(
      sentCalls.some((c) => c.method === 'Page.stopScreencast'),
      'Expected Page.stopScreencast to fire automatically once maxFrames is reached',
    );
    await sleep(95);
    fakeCdp.emitEvent('Page.screencastFrame', { sessionId: 105, data: sampleBase64 });
    assert.equal(recorder.getFrameCount(), 2);

    // Explicit captureNow also respects maxFrames=2
    await recorder.captureNow();
    assert.equal(recorder.getFrameCount(), 2);

    const ackIds = sentCalls
      .filter((c) => c.method === 'Page.screencastFrameAck')
      .map((c) => c.params.sessionId);
    assert.deepEqual(ackIds, [101, 102, 103, 104, 105], 'Every screencast frame must be acked immediately');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-gif-mock-'));
    try {
      const outPath = path.join(tmpDir, 'mock.gif');
      const result = await recorder.stopAndWrite(outPath);
      assert.ok(result !== null);
      assert.equal(result.frameCount, 2);
      assert.ok(sentCalls.some((c) => c.method === 'Page.stopScreencast'), 'Expected Page.stopScreencast');
      const parsed = parseGifStrict(fs.readFileSync(outPath));
      assert.equal(parsed.frames.length, 2);
      assert.equal(parsed.width, 2);
      assert.equal(parsed.height, 2);
    } finally {
      await recorder.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts stopAndWrite when beforeCommit throws without creating outputPath or leaving .tmp files', async () => {
    const samplePng = buildTestPng({
      width: 2,
      height: 2,
      colorType: 6,
      scanlines: [
        new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
        new Uint8Array([0, 0, 255, 255, 255, 255, 0, 255]),
      ],
      filterTypes: [0, 0],
    });
    const sampleBase64 = samplePng.toString('base64');

    const fakeCdp = Object.create(CdpClient.prototype) as CdpClient;
    fakeCdp.send = (async (method: string) => {
      if (method === 'Page.captureScreenshot') {
        return { data: sampleBase64 };
      }
      return {};
    }) as CdpClient['send'];
    fakeCdp.on = (() => () => {}) as CdpClient['on'];

    const recorder = new RattleGifRecorder(fakeCdp, { maxFrames: 4, maxWidth: 64, maxHeight: 64 });
    await recorder.captureNow();
    assert.equal(recorder.getFrameCount(), 1);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-gif-abort-'));
    try {
      const outPath = path.join(tmpDir, 'should-not-exist.gif');
      await assert.rejects(
        () =>
          recorder.stopAndWrite(outPath, () => {
            throw new Error('hard-timeout-before-commit');
          }),
        /hard-timeout-before-commit/,
      );
      assert.equal(fs.existsSync(outPath), false, 'outputPath must not be created when beforeCommit throws');
      assert.deepEqual(fs.readdirSync(tmpDir), [], 'No leftover .tmp files may remain after aborted commit');
    } finally {
      await recorder.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('writes buffered frames cleanly even if CDP disconnects before stopAndWrite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-gif-disconnect-'));
    const session = await launchOrAttachBrowser({
      headless: true,
      incognito: true,
      targetUrl: 'about:blank',
      timeoutMs: 20_000,
    });

    try {
      const { cdp } = session;
      await cdp.send('Page.enable');
      await cdp.setViewport(400, 300, false);

      const recorder = new RattleGifRecorder(cdp, { maxWidth: 320, maxHeight: 240 });
      await recorder.start();
      await recorder.captureNow();
      await recorder.captureNow();
      assert.ok(recorder.getFrameCount() >= 2);

      // Simulate abrupt CDP disconnect BEFORE stopAndWrite()
      cdp.close();

      const outPath = path.join(tmpDir, 'after-disconnect.gif');
      const res = await recorder.stopAndWrite(outPath);
      assert.ok(res !== null, 'Expected GIF to still encode and write after CDP close');
      assert.ok(res.frameCount >= 2);
      const parsed = parseGifStrict(fs.readFileSync(outPath));
      assert.equal(parsed.frames.length, res.frameCount);
      await recorder.dispose();
    } finally {
      await session.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
