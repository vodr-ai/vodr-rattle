import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { CdpClient } from './cdp.js';
import {
  PNG_SIGNATURE,
  decodePngToRgba,
  downscaleRgba,
  pngCrc32,
  type DecodedRgbaImage,
} from './gif.js';

export interface ApngInputFrame {
  png: Buffer | Uint8Array;
  delayMs?: number;
  delayNum?: number;
  delayDen?: number;
  disposeOp?: 0 | 1 | 2;
  blendOp?: 0 | 1;
}

export interface ApngMuxOptions {
  /** Number of times to loop the animation; 0 = infinite (default 0). */
  numPlays?: number;
  /** Alias for numPlays (mirrors GifEncodeOptions.loopCount). */
  loopCount?: number;
  /** Default per-frame delay in milliseconds (default 180). */
  defaultDelayMs?: number;
  /** Default delay numerator (used when defaultDelayMs is not specified). */
  defaultDelayNum?: number;
  /** Default delay denominator (used with defaultDelayNum, default 1000). */
  defaultDelayDen?: number;
}

export interface ApngRecorderOptions {
  maxFrames?: number; // default 36
  maxWidth?: number; // default 640
  maxHeight?: number; // default 400
  defaultDelayMs?: number; // default 180
  minIntervalMs?: number; // default 350
  numPlays?: number; // default 0 (infinite)
  browserCdp?: CdpClient; // retained for caller compatibility
}

export interface ApngWriteResult {
  path: string;
  frameCount: number;
  bytes: number;
}

// ============================================================================
// Pure-Node Lossless APNG Muxer (Zero Dependencies)
// ============================================================================

const MAX_APNG_FRAMES = 10_000;
const MAX_APNG_DIM = 16_384;
const MAX_APNG_PIXELS = 16_777_216; // 4096 * 4096
const MAX_CHUNK_DATA_BYTES = 0x4000_0000; // 1 GiB safe single-chunk cap (< 0x7fffffff)

function buildPngChunk(type: string, data: Uint8Array): Buffer {
  if (type.length !== 4) {
    throw new Error(`Invalid PNG chunk type: "${type}"`);
  }
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  if (data.length > 0) {
    chunk.set(data, 8);
  }
  chunk.writeUInt32BE(pngCrc32(chunk, 4, 8 + data.length), 8 + data.length);
  return chunk;
}

function isValidChunkTypeBytes(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const b = buf[offset + i]!;
    const isUpper = b >= 0x41 && b <= 0x5a;
    const isLower = b >= 0x61 && b <= 0x7a;
    if (!isUpper && !isLower) return false;
  }
  return true;
}

function samplesPerPixel(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1;
    case 2:
      return 3;
    case 3:
      return 1;
    case 4:
      return 2;
    case 6:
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

interface ParsedPngFrame {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  ihdrData: Buffer;
  plteData: Buffer | null;
  trnsData: Buffer | null;
  idatPayload: Buffer;
}

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function parsePngFrame(rawInput: Buffer | Uint8Array, frameIndex: number): ParsedPngFrame {
  const buf = toBuffer(rawInput);
  if (buf.length < 33) {
    throw new Error(`Invalid PNG at frame ${frameIndex}: buffer too short (${buf.length} bytes)`);
  }
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      throw new Error(`Invalid PNG at frame ${frameIndex}: signature mismatch`);
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let ihdrData: Buffer | null = null;
  let plteData: Buffer | null = null;
  let trnsData: Buffer | null = null;
  const idatChunks: Buffer[] = [];
  let idatFinished = false;
  let iendSeen = false;
  let chunkIndex = 0;

  let offset = 8;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new Error(`Invalid PNG at frame ${frameIndex}: truncated chunk header at offset ${offset}`);
    }
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff) {
      throw new Error(`Invalid PNG at frame ${frameIndex}: chunk length exceeds PNG limit (${length})`);
    }
    if (!isValidChunkTypeBytes(buf, offset + 4)) {
      throw new Error(`Invalid PNG at frame ${frameIndex}: non-ASCII chunk type at offset ${offset}`);
    }
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Invalid PNG at frame ${frameIndex}: truncated ${type} chunk`);
    }

    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = pngCrc32(buf, offset + 4, dataEnd);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `Invalid PNG at frame ${frameIndex}: CRC-32 mismatch in ${type} chunk (expected 0x${expectedCrc.toString(16).padStart(8, '0')}, got 0x${actualCrc.toString(16).padStart(8, '0')})`,
      );
    }

    if (chunkIndex === 0 && type !== 'IHDR') {
      throw new Error(`Invalid PNG at frame ${frameIndex}: first chunk must be IHDR, got ${type}`);
    }

    if (type === 'IHDR') {
      if (ihdrData !== null || length !== 13) {
        throw new Error(`Invalid PNG at frame ${frameIndex}: malformed or duplicate IHDR chunk`);
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compressionMethod = buf[dataStart + 10]!;
      const filterMethod = buf[dataStart + 11]!;
      const interlaceMethod = buf[dataStart + 12]!;

      if (width === 0 || height === 0 || width > MAX_APNG_DIM || height > MAX_APNG_DIM) {
        throw new Error(`Invalid PNG at frame ${frameIndex}: dimensions out of bounds (${width}x${height})`);
      }
      if (width * height > MAX_APNG_PIXELS) {
        throw new Error(`Invalid PNG at frame ${frameIndex}: pixel count exceeds limit (${width}x${height})`);
      }
      if (!isValidBitDepth(colorType, bitDepth)) {
        throw new Error(
          `Invalid PNG at frame ${frameIndex}: unsupported bitDepth ${bitDepth} for colorType ${colorType}`,
        );
      }
      if (compressionMethod !== 0 || filterMethod !== 0) {
        throw new Error(
          `Invalid PNG at frame ${frameIndex}: unsupported compression/filter method (${compressionMethod}/${filterMethod})`,
        );
      }
      if (interlaceMethod !== 0) {
        throw new Error(`Invalid PNG at frame ${frameIndex}: interlaced PNGs are not supported`);
      }
      ihdrData = buf.subarray(dataStart, dataEnd);
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0 || length > 768) {
        throw new Error(`Invalid PNG at frame ${frameIndex}: invalid PLTE length (${length})`);
      }
      plteData = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trnsData = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      if (idatFinished) {
        throw new Error(`Invalid PNG at frame ${frameIndex}: non-contiguous IDAT chunks`);
      }
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else {
      if (idatChunks.length > 0) {
        idatFinished = true;
      }
      if (type === 'IEND') {
        if (length !== 0) {
          throw new Error(`Invalid PNG at frame ${frameIndex}: non-empty IEND chunk (${length} bytes)`);
        }
        iendSeen = true;
        break;
      }
    }

    offset = dataEnd + 4;
    chunkIndex += 1;
  }

  if (!ihdrData) {
    throw new Error(`Invalid PNG at frame ${frameIndex}: missing IHDR chunk`);
  }
  if (!iendSeen) {
    throw new Error(`Invalid PNG at frame ${frameIndex}: missing IEND chunk`);
  }
  if (idatChunks.length === 0) {
    throw new Error(`Invalid PNG at frame ${frameIndex}: missing IDAT chunk`);
  }
  if (colorType === 3 && !plteData) {
    throw new Error(`Invalid PNG at frame ${frameIndex}: indexed PNG missing PLTE chunk`);
  }

  const idatPayload = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
  if (idatPayload.length === 0) {
    throw new Error(`Invalid PNG at frame ${frameIndex}: empty IDAT data`);
  }

  // Verify zlib IDAT stream integrity and exact scanline byte length
  const spp = samplesPerPixel(colorType);
  const scanlineBytes = Math.ceil((width * spp * bitDepth) / 8);
  const expectedRawLen = height * (1 + scanlineBytes);
  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(idatPayload, { maxOutputLength: expectedRawLen });
  } catch (err) {
    throw new Error(
      `Invalid PNG at frame ${frameIndex}: corrupted IDAT stream (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (inflated.length !== expectedRawLen) {
    throw new Error(
      `Invalid PNG at frame ${frameIndex}: IDAT decompressed size mismatch (${inflated.length} !== ${expectedRawLen})`,
    );
  }

  return { width, height, bitDepth, colorType, ihdrData, plteData, trnsData, idatPayload };
}

function delayMsToFraction(delayMs: number, label: string): { delayNum: number; delayDen: number } {
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error(`Invalid ${label}: must be a finite non-negative number (got ${delayMs})`);
  }
  if (delayMs <= 65_535) {
    return { delayNum: Math.round(delayMs), delayDen: 1000 };
  }
  const cs = Math.round(delayMs / 10);
  if (cs <= 65_535) {
    return { delayNum: cs, delayDen: 100 };
  }
  throw new Error(`Invalid ${label}: exceeds APNG maximum frame delay (${delayMs} ms)`);
}

function validateDelayFraction(
  delayNum: number,
  delayDen: number,
  label: string,
): { delayNum: number; delayDen: number } {
  if (!Number.isInteger(delayNum) || delayNum < 0 || delayNum > 65_535) {
    throw new Error(`Invalid ${label} delayNum: expected integer in 0..65535 (got ${delayNum})`);
  }
  if (!Number.isInteger(delayDen) || delayDen < 1 || delayDen > 65_535) {
    throw new Error(`Invalid ${label} delayDen: expected integer in 1..65535 (got ${delayDen})`);
  }
  return { delayNum, delayDen };
}

function resolveFrameDelay(
  frameObj: ApngInputFrame | null,
  options: ApngMuxOptions | undefined,
  frameIndex: number,
): { delayNum: number; delayDen: number } {
  if (frameObj && (frameObj.delayNum !== undefined || frameObj.delayDen !== undefined)) {
    return validateDelayFraction(frameObj.delayNum ?? 180, frameObj.delayDen ?? 1000, `frame[${frameIndex}]`);
  }
  if (frameObj && frameObj.delayMs !== undefined) {
    return delayMsToFraction(frameObj.delayMs, `frame[${frameIndex}].delayMs`);
  }
  if (options && (options.defaultDelayNum !== undefined || options.defaultDelayDen !== undefined)) {
    return validateDelayFraction(
      options.defaultDelayNum ?? 180,
      options.defaultDelayDen ?? 1000,
      'options',
    );
  }
  return delayMsToFraction(options?.defaultDelayMs ?? 180, 'defaultDelayMs');
}

function buildActlChunk(numFrames: number, numPlays: number): Buffer {
  const data = Buffer.allocUnsafe(8);
  data.writeUInt32BE(numFrames, 0);
  data.writeUInt32BE(numPlays, 4);
  return buildPngChunk('acTL', data);
}

function buildFctlChunk(params: {
  sequenceNumber: number;
  width: number;
  height: number;
  delayNum: number;
  delayDen: number;
  disposeOp: 0 | 1 | 2;
  blendOp: 0 | 1;
}): Buffer {
  const data = Buffer.allocUnsafe(26);
  data.writeUInt32BE(params.sequenceNumber, 0);
  data.writeUInt32BE(params.width, 4);
  data.writeUInt32BE(params.height, 8);
  data.writeUInt32BE(0, 12); // x_offset
  data.writeUInt32BE(0, 16); // y_offset
  data.writeUInt16BE(params.delayNum, 20);
  data.writeUInt16BE(params.delayDen, 22);
  data[24] = params.disposeOp;
  data[25] = params.blendOp;
  return buildPngChunk('fcTL', data);
}

function buildFdatChunks(idatPayload: Buffer, nextSeq: () => number): Buffer[] {
  const chunks: Buffer[] = [];
  const maxSlice = MAX_CHUNK_DATA_BYTES - 4;
  for (let offset = 0; offset < idatPayload.length; offset += maxSlice) {
    const slice = idatPayload.subarray(offset, Math.min(idatPayload.length, offset + maxSlice));
    const data = Buffer.allocUnsafe(4 + slice.length);
    data.writeUInt32BE(nextSeq(), 0);
    slice.copy(data, 4);
    chunks.push(buildPngChunk('fdAT', data));
  }
  return chunks;
}

function isInputFrameObject(entry: Buffer | Uint8Array | ApngInputFrame): entry is ApngInputFrame {
  return !(entry instanceof Uint8Array);
}

/**
 * Muxes a sequence of lossless PNG frame buffers with identical dimensions and
 * color format into a W3C PNG 3rd Edition / APNG 1.0 animated PNG buffer.
 */
export function muxApngFromPngBuffers(
  frames: readonly (Buffer | Uint8Array | ApngInputFrame)[],
  options?: ApngMuxOptions,
): Buffer {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('Cannot mux APNG: at least one PNG frame is required.');
  }
  if (frames.length > MAX_APNG_FRAMES) {
    throw new Error(`Cannot mux APNG: frame count ${frames.length} exceeds limit of ${MAX_APNG_FRAMES}.`);
  }

  const numPlays = options?.numPlays ?? options?.loopCount ?? 0;
  if (!Number.isInteger(numPlays) || numPlays < 0 || numPlays > 0xffffffff) {
    throw new Error(`Invalid APNG numPlays: expected uint32 integer (got ${numPlays})`);
  }

  const parsedFrames: Array<{
    parsed: ParsedPngFrame;
    delayNum: number;
    delayDen: number;
    disposeOp: 0 | 1 | 2;
    blendOp: 0 | 1;
  }> = [];

  for (let i = 0; i < frames.length; i += 1) {
    const entry = frames[i]!;
    const frameObj = isInputFrameObject(entry) ? entry : null;
    const rawPng = frameObj ? frameObj.png : entry;
    if (!(rawPng instanceof Uint8Array)) {
      throw new Error(`Invalid APNG frame ${i}: expected Buffer or Uint8Array PNG payload.`);
    }

    const parsed = parsePngFrame(rawPng, i);
    const { delayNum, delayDen } = resolveFrameDelay(frameObj, options, i);
    const disposeOp = frameObj?.disposeOp ?? 0;
    const blendOp = frameObj?.blendOp ?? 0;
    if (disposeOp !== 0 && disposeOp !== 1 && disposeOp !== 2) {
      throw new Error(`Invalid APNG disposeOp at frame ${i}: ${String(disposeOp)}`);
    }
    if (blendOp !== 0 && blendOp !== 1) {
      throw new Error(`Invalid APNG blendOp at frame ${i}: ${String(blendOp)}`);
    }

    if (i > 0) {
      const first = parsedFrames[0]!.parsed;
      if (parsed.width !== first.width || parsed.height !== first.height) {
        throw new Error(
          `APNG frame ${i} dimensions (${parsed.width}x${parsed.height}) do not match frame 0 (${first.width}x${first.height}).`,
        );
      }
      if (Buffer.compare(parsed.ihdrData, first.ihdrData) !== 0) {
        throw new Error(
          `APNG frame ${i} PNG header (colorType=${parsed.colorType}, bitDepth=${parsed.bitDepth}) does not match frame 0 (colorType=${first.colorType}, bitDepth=${first.bitDepth}).`,
        );
      }
      if (first.colorType === 3) {
        if (!parsed.plteData || !first.plteData || Buffer.compare(parsed.plteData, first.plteData) !== 0) {
          throw new Error(`APNG frame ${i} PLTE palette does not match frame 0.`);
        }
        const t0 = first.trnsData;
        const ti = parsed.trnsData;
        if ((t0 === null) !== (ti === null) || (t0 && ti && Buffer.compare(t0, ti) !== 0)) {
          throw new Error(`APNG frame ${i} tRNS table does not match frame 0.`);
        }
      }
    }

    parsedFrames.push({ parsed, delayNum, delayDen, disposeOp, blendOp });
  }

  const first = parsedFrames[0]!.parsed;
  const parts: Buffer[] = [
    PNG_SIGNATURE,
    buildPngChunk('IHDR', first.ihdrData),
    buildActlChunk(parsedFrames.length, numPlays),
  ];

  if (first.plteData) {
    parts.push(buildPngChunk('PLTE', first.plteData));
  }
  if (first.trnsData) {
    parts.push(buildPngChunk('tRNS', first.trnsData));
  }

  let seq = 0;
  const nextSeq = (): number => {
    const current = seq;
    seq += 1;
    return current;
  };

  for (let i = 0; i < parsedFrames.length; i += 1) {
    const frame = parsedFrames[i]!;
    parts.push(
      buildFctlChunk({
        sequenceNumber: nextSeq(),
        width: first.width,
        height: first.height,
        delayNum: frame.delayNum,
        delayDen: frame.delayDen,
        disposeOp: frame.disposeOp,
        blendOp: frame.blendOp,
      }),
    );

    if (i === 0) {
      parts.push(buildPngChunk('IDAT', frame.parsed.idatPayload));
    } else {
      parts.push(...buildFdatChunks(frame.parsed.idatPayload, nextSeq));
    }
  }

  parts.push(buildPngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ============================================================================
// Uniform-Canvas Fallback Encoder (for mixed-viewport CDP screencast frames)
// ============================================================================

function encodeRgbaToPng(img: DecodedRgbaImage): Buffer {
  const rowBytes = img.width * 4;
  const raw = Buffer.allocUnsafe(img.height * (1 + rowBytes));
  for (let y = 0; y < img.height; y += 1) {
    const dstStart = y * (1 + rowBytes);
    raw[dstStart] = 0; // Filter type 0 (None)
    raw.set(img.rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dstStart + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    buildPngChunk('IHDR', ihdr),
    buildPngChunk('IDAT', compressed),
    buildPngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function fitRgbaToCanvas(img: DecodedRgbaImage, targetW: number, targetH: number): DecodedRgbaImage {
  if (img.width === targetW && img.height === targetH) return img;
  const rgba = new Uint8Array(targetW * targetH * 4);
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

function assertWritableNonSymlink(resolvedPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to write APNG to symbolic link: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`APNG output path must be a regular non-symlink file: ${resolvedPath}`);
  }
}

// ============================================================================
// CDP Lossless APNG Recorder (mirrors RattleGifRecorder API)
// ============================================================================

interface BufferedPngFrame {
  pngBuf: Buffer;
  timestampMs: number;
}

export interface ApngStartOptions {
  /** When true, caller owns Page.startScreencast/Ack/Stop and pushes PNG frames via pushPngFrame(). */
  externalScreencast?: boolean;
}

export class RattleApngRecorder {
  private readonly cdp: CdpClient;
  private readonly maxFrames: number;
  private readonly maxWidth: number;
  private readonly maxHeight: number;
  private readonly defaultDelayMs: number;
  private readonly minIntervalMs: number;
  private readonly numPlays: number;

  private frames: BufferedPngFrame[] = [];
  private offScreencast: (() => void) | null = null;
  private started = false;
  private externalScreencast = false;
  private screencastStopRequested = false;
  private stopped = false;
  private disposed = false;
  private lastCapturedAtMs = 0;

  constructor(cdp: CdpClient, options?: ApngRecorderOptions) {
    this.cdp = cdp;
    this.maxFrames = Math.max(1, Math.min(MAX_APNG_FRAMES, Math.floor(options?.maxFrames ?? 36)));
    this.maxWidth = Math.max(1, Math.min(MAX_APNG_DIM, Math.floor(options?.maxWidth ?? 640)));
    this.maxHeight = Math.max(1, Math.min(MAX_APNG_DIM, Math.floor(options?.maxHeight ?? 400)));
    const rawDelay = options?.defaultDelayMs ?? 180;
    delayMsToFraction(rawDelay, 'defaultDelayMs');
    this.defaultDelayMs = Math.round(rawDelay);
    this.minIntervalMs = Math.max(0, Math.floor(options?.minIntervalMs ?? 350));
    const rawPlays = options?.numPlays ?? 0;
    if (!Number.isInteger(rawPlays) || rawPlays < 0 || rawPlays > 0xffffffff) {
      throw new Error(`Invalid APNG numPlays: ${rawPlays}`);
    }
    this.numPlays = rawPlays;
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

  async start(startOptions?: ApngStartOptions): Promise<void> {
    if (this.started || this.disposed) return;
    this.stopped = false;
    this.screencastStopRequested = false;
    this.externalScreencast = Boolean(startOptions?.externalScreencast);

    if (this.externalScreencast) {
      this.started = true;
      return;
    }

    const onScreencastFrame = (params: Record<string, unknown>): void => {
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
        quality: 100,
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

  async stopAndWrite(outputPath: string, beforeCommit?: () => void): Promise<ApngWriteResult | null> {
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

    const valid: Array<{ pngBuf: Buffer; parsed: ParsedPngFrame; timestampMs: number }> = [];
    for (const rawFrame of this.frames) {
      try {
        const parsed = parsePngFrame(rawFrame.pngBuf, valid.length);
        valid.push({ pngBuf: rawFrame.pngBuf, parsed, timestampMs: rawFrame.timestampMs });
      } catch {
        // Skip any malformed/truncated PNG frame cleanly
      }
    }

    if (valid.length === 0) {
      return null;
    }

    const first = valid[0]!.parsed;
    const allUniform = valid.every((f) => {
      if (
        f.parsed.width > this.maxWidth ||
        f.parsed.height > this.maxHeight ||
        Buffer.compare(f.parsed.ihdrData, first.ihdrData) !== 0
      ) {
        return false;
      }
      if (first.colorType === 3) {
        if (
          f.parsed.plteData === null ||
          first.plteData === null ||
          Buffer.compare(f.parsed.plteData, first.plteData) !== 0
        ) {
          return false;
        }
        const t0 = first.trnsData;
        const ti = f.parsed.trnsData;
        if ((t0 === null) !== (ti === null) || (t0 && ti && Buffer.compare(t0, ti) !== 0)) {
          return false;
        }
      }
      return true;
    });

    const minDelayMs = Math.min(80, this.defaultDelayMs);
    const maxDelayMs = Math.max(1_200, this.defaultDelayMs);

    const computeDelayMs = (idx: number): number => {
      if (idx + 1 < valid.length) {
        const deltaMs = valid[idx + 1]!.timestampMs - valid[idx]!.timestampMs;
        if (deltaMs > 0) {
          return Math.max(minDelayMs, Math.min(maxDelayMs, Math.round(deltaMs)));
        }
      }
      return this.defaultDelayMs;
    };

    let muxInputs: ApngInputFrame[];
    if (allUniform) {
      muxInputs = valid.map((item, idx) => ({
        png: item.pngBuf,
        delayMs: computeDelayMs(idx),
      }));
    } else {
      const scaled: DecodedRgbaImage[] = [];
      let targetW = 0;
      let targetH = 0;
      for (const item of valid) {
        const img = downscaleRgba(decodePngToRgba(item.pngBuf), this.maxWidth, this.maxHeight);
        if (img.width > targetW) targetW = img.width;
        if (img.height > targetH) targetH = img.height;
        scaled.push(img);
      }
      muxInputs = scaled.map((img, idx) => ({
        png: encodeRgbaToPng(fitRgbaToCanvas(img, targetW, targetH)),
        delayMs: computeDelayMs(idx),
      }));
    }

    const apngBuf = muxApngFromPngBuffers(muxInputs, {
      numPlays: this.numPlays,
      defaultDelayMs: this.defaultDelayMs,
    });

    const resolvedPath = path.resolve(outputPath);
    assertWritableNonSymlink(resolvedPath);
    const parentDir = path.dirname(resolvedPath);
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

    const tmpPath = path.join(
      parentDir,
      `.${path.basename(resolvedPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );

    let committed = false;
    try {
      fs.writeFileSync(tmpPath, apngBuf, { mode: 0o600, flag: 'wx' });
      if (process.platform !== 'win32') {
        fs.chmodSync(tmpPath, 0o600);
      }
      beforeCommit?.();
      assertWritableNonSymlink(resolvedPath);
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
      frameCount: muxInputs.length,
      bytes: apngBuf.length,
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
