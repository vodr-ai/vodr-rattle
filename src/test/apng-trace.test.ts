import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { muxApngFromPngBuffers, RattleApngRecorder } from '../apng.js';
import type { CdpClient } from '../cdp.js';
import { decodePngToRgba } from '../gif.js';
import {
  parseTraceJsonl,
  readTraceJsonl,
  TRACE_EVENT_TYPES,
  TRACE_MAX_FILE_BYTES,
  TRACE_SCHEMA_VERSION,
  TraceLog,
  writeTraceJsonl,
  type TraceEvent,
} from '../trace.js';

// ============================================================================
// Independent PNG / APNG Test Helpers & IEEE CRC-32 Verifier
// ============================================================================

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TEST_CRC_TABLE = (() => {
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

function testCrc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = TEST_CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(testCrc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function makeSolidRgbPng(
  width: number,
  height: number,
  rgb: [number, number, number],
  options?: { splitIdat?: boolean },
): Buffer {
  const rowBytes = width * 3;
  const raw = Buffer.alloc(height * (1 + rowBytes));
  for (let y = 0; y < height; y += 1) {
    const base = y * (1 + rowBytes);
    raw[base] = 0; // None filter
    for (let x = 0; x < width; x += 1) {
      raw[base + 1 + x * 3] = rgb[0];
      raw[base + 1 + x * 3 + 1] = rgb[1];
      raw[base + 1 + x * 3 + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // RGB (24-bit)
  const compressed = zlib.deflateSync(raw);
  const idatChunks =
    options?.splitIdat && compressed.length >= 4
      ? [
          makeChunk('IDAT', compressed.subarray(0, Math.floor(compressed.length / 2))),
          makeChunk('IDAT', compressed.subarray(Math.floor(compressed.length / 2))),
        ]
      : [makeChunk('IDAT', compressed)];
  return Buffer.concat([PNG_SIG, makeChunk('IHDR', ihdr), ...idatChunks, makeChunk('IEND', Buffer.alloc(0))]);
}

function makeSolidRgbaPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const rowBytes = width * 4;
  const raw = Buffer.alloc(height * (1 + rowBytes));
  for (let y = 0; y < height; y += 1) {
    const base = y * (1 + rowBytes);
    raw[base] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[base + 1 + x * 4] = rgba[0];
      raw[base + 1 + x * 4 + 1] = rgba[1];
      raw[base + 1 + x * 4 + 2] = rgba[2];
      raw[base + 1 + x * 4 + 3] = rgba[3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA (32-bit)
  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

interface ParsedChunk {
  type: string;
  data: Buffer;
  crcStored: number;
  crcActual: number;
}

function parseAllChunksAndVerifyCrc(buf: Buffer): ParsedChunk[] {
  assert.ok(buf.length >= 33, 'APNG buffer too short');
  assert.deepStrictEqual(buf.subarray(0, 8), PNG_SIG, 'PNG signature must match');

  const chunks: ParsedChunk[] = [];
  let offset = 8;
  while (offset < buf.length) {
    assert.ok(offset + 12 <= buf.length, `Truncated chunk header at ${offset}`);
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    assert.ok(dataEnd + 4 <= buf.length, `Truncated ${type} chunk`);
    const crcStored = buf.readUInt32BE(dataEnd);
    const crcActual = testCrc32(buf, offset + 4, dataEnd);
    assert.strictEqual(crcStored, crcActual, `IEEE CRC-32 mismatch on chunk ${type}`);
    chunks.push({
      type,
      data: buf.subarray(dataStart, dataEnd),
      crcStored,
      crcActual,
    });
    offset = dataEnd + 4;
  }
  assert.strictEqual(offset, buf.length, 'No trailing unparsed bytes after IEND');
  return chunks;
}

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-apng-trace-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

// ============================================================================
// APNG Muxer & Recorder Tests
// ============================================================================

describe('muxApngFromPngBuffers (pure-Node lossless 24-bit APNG)', () => {
  it('emits valid signature, IHDR, acTL, sequential fcTL/fdAT, IDAT on frame 0, CRCs, and IEND', () => {
    const f0 = makeSolidRgbPng(6, 4, [255, 16, 32]);
    const f1 = makeSolidRgbPng(6, 4, [16, 220, 64], { splitIdat: true });
    const f2 = makeSolidRgbPng(6, 4, [32, 96, 250]);

    const apng = muxApngFromPngBuffers(
      [
        { png: f0, delayMs: 120 },
        { png: f1, delayMs: 250 },
        { png: f2, delayNum: 1, delayDen: 2, disposeOp: 1, blendOp: 0 },
      ],
      { numPlays: 3 },
    );

    const chunks = parseAllChunksAndVerifyCrc(apng);
    assert.deepStrictEqual(
      chunks.map((c) => c.type),
      ['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'fcTL', 'fdAT', 'IEND'],
    );

    // IHDR verification
    const ihdr = chunks[0]!.data;
    assert.strictEqual(ihdr.length, 13);
    assert.strictEqual(ihdr.readUInt32BE(0), 6);
    assert.strictEqual(ihdr.readUInt32BE(4), 4);
    assert.strictEqual(ihdr[8], 8);
    assert.strictEqual(ihdr[9], 2);

    // acTL verification
    const actl = chunks[1]!.data;
    assert.strictEqual(actl.length, 8);
    assert.strictEqual(actl.readUInt32BE(0), 3, 'acTL num_frames');
    assert.strictEqual(actl.readUInt32BE(4), 3, 'acTL num_plays');

    // Global APNG sequence numbers across fcTL & fdAT: 0, 1, 2, 3, 4
    const fctl0 = chunks[2]!.data;
    assert.strictEqual(fctl0.length, 26);
    assert.strictEqual(fctl0.readUInt32BE(0), 0, 'frame 0 fcTL seq');
    assert.strictEqual(fctl0.readUInt32BE(4), 6);
    assert.strictEqual(fctl0.readUInt32BE(8), 4);
    assert.strictEqual(fctl0.readUInt16BE(20), 120);
    assert.strictEqual(fctl0.readUInt16BE(22), 1000);

    const fctl1 = chunks[4]!.data;
    assert.strictEqual(fctl1.readUInt32BE(0), 1, 'frame 1 fcTL seq');
    assert.strictEqual(fctl1.readUInt16BE(20), 250);
    assert.strictEqual(fctl1.readUInt16BE(22), 1000);

    const fdat1 = chunks[5]!.data;
    assert.strictEqual(fdat1.readUInt32BE(0), 2, 'frame 1 fdAT seq');

    const fctl2 = chunks[6]!.data;
    assert.strictEqual(fctl2.readUInt32BE(0), 3, 'frame 2 fcTL seq');
    assert.strictEqual(fctl2.readUInt16BE(20), 1);
    assert.strictEqual(fctl2.readUInt16BE(22), 2);
    assert.strictEqual(fctl2[24], 1, 'disposeOp');
    assert.strictEqual(fctl2[25], 0, 'blendOp');

    const fdat2 = chunks[7]!.data;
    assert.strictEqual(fdat2.readUInt32BE(0), 4, 'frame 2 fdAT seq');

    // IEND verification
    assert.strictEqual(chunks[8]!.data.length, 0);

    // Lossless pixel round-trip verification for ALL 3 frames!
    const decoded0 = decodePngToRgba(apng);
    assert.strictEqual(decoded0.width, 6);
    assert.strictEqual(decoded0.height, 4);
    assert.deepStrictEqual(Array.from(decoded0.rgba.subarray(0, 4)), [255, 16, 32, 255]);

    const reconstructed1 = Buffer.concat([
      PNG_SIG,
      makeChunk('IHDR', ihdr),
      makeChunk('IDAT', fdat1.subarray(4)),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);
    const decoded1 = decodePngToRgba(reconstructed1);
    assert.deepStrictEqual(Array.from(decoded1.rgba.subarray(0, 4)), [16, 220, 64, 255]);

    const reconstructed2 = Buffer.concat([
      PNG_SIG,
      makeChunk('IHDR', ihdr),
      makeChunk('IDAT', fdat2.subarray(4)),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);
    const decoded2 = decodePngToRgba(reconstructed2);
    assert.deepStrictEqual(Array.from(decoded2.rgba.subarray(0, 4)), [32, 96, 250, 255]);
  });

  it('accepts raw Buffer arrays directly with default options', () => {
    const f0 = makeSolidRgbPng(4, 4, [10, 20, 30]);
    const f1 = makeSolidRgbPng(4, 4, [40, 50, 60]);
    const apng = muxApngFromPngBuffers([f0, f1]);
    const chunks = parseAllChunksAndVerifyCrc(apng);
    assert.strictEqual(chunks[1]!.type, 'acTL');
    assert.strictEqual(chunks[1]!.data.readUInt32BE(0), 2);
    assert.strictEqual(chunks[1]!.data.readUInt32BE(4), 0); // infinite plays
  });

  it('rejects empty frame lists, corrupted CRCs, corrupted IDAT streams, missing IEND, and mismatched dimensions', () => {
    const valid4x4 = makeSolidRgbPng(4, 4, [10, 20, 30]);
    const valid6x4 = makeSolidRgbPng(6, 4, [10, 20, 30]);
    const validRgba4x4 = makeSolidRgbaPng(4, 4, [10, 20, 30, 255]);

    assert.throws(() => muxApngFromPngBuffers([]), /at least one PNG frame/i);

    assert.throws(() => muxApngFromPngBuffers([Buffer.from('not a png')]), /too short|signature/i);

    const badSig = Buffer.from(valid4x4);
    badSig[0] = 0x00;
    assert.throws(() => muxApngFromPngBuffers([badSig]), /signature mismatch/i);

    // Flip a byte inside IHDR to break its CRC-32
    const badCrc = Buffer.from(valid4x4);
    badCrc[16] = (badCrc[16]! ^ 0xff) & 0xff;
    assert.throws(() => muxApngFromPngBuffers([badCrc]), /CRC-32 mismatch/i);

    // Valid-CRC IDAT chunk with corrupted zlib payload
    const badZlibPng = Buffer.concat([
      PNG_SIG,
      valid4x4.subarray(8, 33), // valid IHDR
      makeChunk('IDAT', Buffer.from([0x78, 0x9c, 0xde, 0xad, 0xbe, 0xef])),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => muxApngFromPngBuffers([badZlibPng]), /corrupted IDAT/i);

    // Truncated before IEND
    const missingIend = valid4x4.subarray(0, valid4x4.length - 12);
    assert.throws(() => muxApngFromPngBuffers([missingIend]), /missing IEND/i);

    // Mismatched dimensions
    assert.throws(() => muxApngFromPngBuffers([valid4x4, valid6x4]), /dimensions \(6x4\) do not match frame 0 \(4x4\)/i);

    // Mismatched colorType (RGB vs RGBA)
    assert.throws(() => muxApngFromPngBuffers([valid4x4, validRgba4x4]), /colorType=6.*does not match/i);

    // Invalid negative delay
    assert.throws(() => muxApngFromPngBuffers([{ png: valid4x4, delayMs: -5 }]), /non-negative/i);
  });
});

describe('RattleApngRecorder (CDP screencast + atomic write)', () => {
  function createMockCdp(screenshotPng: Buffer) {
    const handlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const cdp = {
      on(event: string, fn: (params: Record<string, unknown>) => void): () => void {
        let set = handlers.get(event);
        if (!set) {
          set = new Set();
          handlers.set(event, set);
        }
        set.add(fn);
        return () => set?.delete(fn);
      },
      async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === 'Page.captureScreenshot') {
          return { data: screenshotPng.toString('base64') } as T;
        }
        return {} as T;
      },
    } as unknown as CdpClient;

    const emitScreencast = (png: Buffer, sessionId: number) => {
      for (const fn of handlers.get('Page.screencastFrame') ?? []) {
        fn({ data: png.toString('base64'), sessionId });
      }
    };

    return { cdp, calls, emitScreencast };
  }

  it('records screencast + captureNow frames, honors beforeCommit, handles mixed viewports, and writes atomically', async () => {
    await withTempDir(async (dir) => {
      const desktopPng = makeSolidRgbPng(8, 6, [12, 34, 56]);
      const mobilePng = makeSolidRgbPng(4, 8, [200, 100, 50]);
      const { cdp, calls, emitScreencast } = createMockCdp(mobilePng);

      const recorder = new RattleApngRecorder(cdp, {
        maxFrames: 10,
        maxWidth: 16,
        maxHeight: 16,
        minIntervalMs: 0,
        defaultDelayMs: 150,
      });

      await recorder.start();
      emitScreencast(desktopPng, 1);
      emitScreencast(Buffer.from('corrupt-frame'), 2); // skipped cleanly
      await recorder.captureNow(); // mixed dimension frame (4x8)

      assert.strictEqual(recorder.getFrameCount(), 3);
      assert.ok(calls.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 1));

      const outPath = path.join(dir, 'replay.apng');
      let beforeCommitSawTarget = true;
      const result = await recorder.stopAndWrite(outPath, () => {
        beforeCommitSawTarget = fs.existsSync(outPath);
      });

      assert.strictEqual(beforeCommitSawTarget, false, 'beforeCommit must run before atomic rename');
      assert.ok(result);
      assert.strictEqual(result.frameCount, 2, 'corrupted frame skipped, 2 valid frames normalized');
      assert.strictEqual(result.path, path.resolve(outPath));

      const written = fs.readFileSync(outPath);
      const chunks = parseAllChunksAndVerifyCrc(written);
      assert.strictEqual(chunks[0]!.data.readUInt32BE(0), 8, 'uniform canvas max width');
      assert.strictEqual(chunks[0]!.data.readUInt32BE(4), 8, 'uniform canvas max height');
      assert.strictEqual(chunks[1]!.data.readUInt32BE(0), 2, 'acTL num_frames');

      // No leftover .tmp files
      const entries = fs.readdirSync(dir);
      assert.deepStrictEqual(entries, ['replay.apng']);
    });
  });

  it('refuses to write APNG to an existing symbolic link', async () => {
    await withTempDir(async (dir) => {
      const png = makeSolidRgbPng(4, 4, [1, 2, 3]);
      const { cdp, emitScreencast } = createMockCdp(png);
      const recorder = new RattleApngRecorder(cdp, { minIntervalMs: 0 });
      await recorder.start();
      emitScreencast(png, 1);

      const realTarget = path.join(dir, 'target.txt');
      fs.writeFileSync(realTarget, 'do-not-clobber');
      const linkPath = path.join(dir, 'evil.apng');
      fs.symlinkSync(realTarget, linkPath);

      await assert.rejects(() => recorder.stopAndWrite(linkPath), /symbolic link/i);
      assert.strictEqual(fs.readFileSync(realTarget, 'utf8'), 'do-not-clobber');
    });
  });
});

// ============================================================================
// Canonical TraceLog & JSONL Round-Trip / Validation Tests
// ============================================================================

describe('TraceLog, writeTraceJsonl, and readTraceJsonl', () => {
  function buildFullSampleTrace(): TraceLog {
    const log = new TraceLog();
    const box = { x: 10, y: 20, width: 100, height: 32 };
    const source = {
      selector: 'button#save',
      tagName: 'BUTTON',
      text: 'Save',
      componentName: 'SaveButton',
      sourceFile: 'src/SaveButton.tsx',
      sourceLine: 42,
      framework: 'react' as const,
    };

    log.emit({
      type: 'RunStarted',
      ts: 1_700_000_000_000,
      url: 'http://127.0.0.1:3000/',
      origin: 'http://127.0.0.1:3000',
      persona: 'raccoon',
      seed: 1337,
      version: '0.3.0',
      viewports: [{ name: 'desktop-1440', width: 1440, height: 900, isMobile: false }],
      allowWrites: false,
      stubWrites200: false,
      allowDestructive: false,
      crawlMaxRoutes: 5,
      onlyFailedFrom: '/tmp/prev.json',
      isolationMode: 'loopback-proxy+cdp',
    });

    log.emit({
      schemaVersion: TRACE_SCHEMA_VERSION,
      type: 'RouteEntered',
      ts: 1_700_000_000_100,
      route: '/',
      url: 'http://127.0.0.1:3000/',
      initialHttpStatus: 200,
      initialDocUrl: 'http://127.0.0.1:3000/',
    });

    log.emit({
      type: 'ViewportSwept',
      ts: 1_700_000_000_200,
      route: '/',
      viewport: 'desktop-1440',
      width: 1440,
      height: 900,
      overflows: [
        {
          selector: '.hero',
          text: 'Hero',
          overflowPx: 42,
          viewportWidth: 1440,
          scrollWidth: 1482,
          cssCulprits: ['min-width: 1500px'],
          rect: box,
          source,
        },
      ],
      textClips: [],
      overlaps: [],
      trappedModals: [],
      phantomTailwindZ: [],
      brokenAssets: [],
      localhostLeaks: [],
      whiteScreen: false,
      soft404: null,
    });

    log.emit({
      type: 'ControlDiscovered',
      ts: 1_700_000_000_300,
      route: '/',
      viewport: 'desktop-1440',
      selector: 'button#save',
      text: 'Save',
      tag: 'BUTTON',
      role: 'button',
      href: '',
      isNonSemantic: false,
      inDialog: false,
      inPopover: false,
    });

    log.emit({
      type: 'ControlEvaluated',
      ts: 1_700_000_000_400,
      route: '/',
      viewport: 'desktop-1440',
      selector: 'button#save',
      text: 'Save',
      tag: 'BUTTON',
      disposition: 'clicked',
      reason: 'dead button',
      reproStep: 'Click "Save" (button#save)',
      sourceLocation: source,
      handlerKind: 'none',
      v8ExecutedFns: 0,
      domChanged: false,
      networkChanged: false,
      navigated: false,
      writeBlocked: false,
      keyboardInaccessible: false,
      preconditionApplied: null,
      elapsedMs: 120,
    });

    log.emit({
      type: 'FormEvaluated',
      ts: 1_700_000_000_500,
      route: '/',
      viewport: 'desktop-1440',
      selector: 'form#signup',
      text: 'Sign up',
      payloadsRun: 4,
      crashed: false,
    });

    log.emit({
      type: 'DoubleClickEvaluated',
      ts: 1_700_000_000_600,
      route: '/',
      viewport: 'desktop-1440',
      selector: 'button#pay',
      text: 'Pay',
      duplicateCount: 2,
      method: 'POST',
      path: '/api/pay',
      sourceLocation: source,
    });

    log.emit({
      type: 'RuntimeExceptionObserved',
      ts: 1_700_000_000_700,
      route: '/',
      viewport: 'desktop-1440',
      message: 'TypeError: cannot read properties of undefined',
      stack: 'TypeError at app.js:12',
      sourceLocation: 'app.js:12',
      selector: 'button#crash',
      duringAction: 'click',
    });

    log.emit({
      type: 'HydrationWarningObserved',
      ts: 1_700_000_000_800,
      route: '/',
      viewport: 'desktop-1440',
      frameworkLabel: 'React',
      message: 'Hydration failed because server HTML did not match client',
    });

    log.emit({
      type: 'SwallowedHttpErrorObserved',
      ts: 1_700_000_000_900,
      route: '/',
      viewport: 'desktop-1440',
      method: 'POST',
      url: 'http://127.0.0.1:3000/api/save',
      status: 500,
      selector: 'button#save',
      text: 'Save',
    });

    log.emit({
      type: 'EmptyApiUnauthObserved',
      ts: 1_700_000_001_000,
      route: '/',
      viewport: 'desktop-1440',
      method: 'GET',
      url: 'http://127.0.0.1:3000/api/items',
      status: 200,
    });

    log.emit({
      type: 'GuardSkipped',
      ts: 1_700_000_001_100,
      route: '/',
      selector: 'button#delete',
      text: 'Delete Account',
      reason: 'Matched destructive guard',
      matchedRule: 'destructive-keyword',
      category: 'destructive',
    });

    log.emit({
      type: 'WriteAttemptObserved',
      ts: 1_700_000_001_200,
      route: '/',
      method: 'DELETE',
      url: 'http://127.0.0.1:3000/api/items/1',
      disposition: 'held',
      via: 'proxy',
    });

    log.emit({
      type: 'RouteCompleted',
      ts: 1_700_000_001_300,
      route: '/',
      url: 'http://127.0.0.1:3000/',
      controlsDiscovered: 2,
      clicksExecuted: 1,
      formsFuzzed: 1,
      blockedCount: 0,
      hadInitialHttpError: false,
      durationMs: 1200,
    });

    log.emit({
      type: 'JsCoverageRecorded',
      ts: 1_700_000_001_400,
      scriptsTracked: 3,
      functionsExecuted: 18,
      totalFunctions: 24,
      coveragePct: 75,
    });

    log.emit({
      type: 'RecheckContextRecorded',
      ts: 1_700_000_001_500,
      sourceReportPath: '/tmp/prev.json',
      previousFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: 'button#save', route: '/', title: 'Dead Save' }],
      unverifiedByKey: { '/::POTEMKIN_DEAD_BUTTON::button#missing': 'not found in DOM' },
    });

    log.emit({
      type: 'RunFinished',
      ts: 1_700_000_001_600,
      durationMs: 1600,
    });

    return log;
  }

  it('round-trips all 17 TraceEvent types with atomic 0600 write and preserves immutability', async () => {
    await withTempDir((dir) => {
      const log = buildFullSampleTrace();
      const events = log.events();
      assert.strictEqual(events.length, TRACE_EVENT_TYPES.length);
      assert.deepStrictEqual(
        events.map((e) => e.type),
        Array.from(TRACE_EVENT_TYPES),
      );
      assert.ok(events.every((e) => e.schemaVersion === 1));

      // Verify immutability: mutating caller input after emit does not alter trace
      const mutableViewports = [{ name: 'mobile-375', width: 375, height: 812, isMobile: true }];
      const log2 = new TraceLog();
      log2.emit({
        type: 'RunStarted',
        ts: 1,
        url: 'http://127.0.0.1:3000/',
        origin: 'http://127.0.0.1:3000',
        persona: 'gremlin',
        seed: 42,
        version: '0.3.0',
        viewports: mutableViewports,
        allowWrites: false,
        stubWrites200: false,
        allowDestructive: false,
      });
      mutableViewports.push({ name: 'mutated', width: 1, height: 1, isMobile: false });
      const firstEv = log2.events()[0]!;
      assert.strictEqual(firstEv.type, 'RunStarted');
      assert.strictEqual(firstEv.viewports.length, 1);

      // Write atomically & read back
      const tracePath = path.join(dir, 'nested', 'trace.jsonl');
      const writtenPath = writeTraceJsonl(tracePath, events);
      assert.strictEqual(writtenPath, path.resolve(tracePath));

      // Verify no temp files left behind
      assert.deepStrictEqual(fs.readdirSync(path.dirname(tracePath)), ['trace.jsonl']);

      // Verify 0600 file permissions on POSIX
      if (process.platform !== 'win32') {
        const mode = fs.lstatSync(tracePath).mode & 0o777;
        assert.strictEqual(mode, 0o600, `expected 0600 permissions, got 0${mode.toString(8)}`);
      }

      const loaded = readTraceJsonl(tracePath);
      assert.deepStrictEqual(loaded, Array.from(events));
      assert.strictEqual(log.toJsonl(), fs.readFileSync(tracePath, 'utf8'));
    });
  });

  it('rejects symbolic links on both writeTraceJsonl and readTraceJsonl', async () => {
    await withTempDir((dir) => {
      const log = new TraceLog();
      log.emit({
        type: 'RunStarted',
        ts: 90,
        url: 'http://127.0.0.1:3000/',
        origin: 'http://127.0.0.1:3000',
        persona: 'raccoon',
        seed: 42,
        version: '0.2.0',
        viewports: [{ name: 'desktop-1440', width: 1440, height: 900, isMobile: false }],
        allowWrites: false,
        stubWrites200: false,
        allowDestructive: false,
      });
      log.emit({ type: 'RunFinished', ts: 100, durationMs: 50 });

      const targetFile = path.join(dir, 'real.jsonl');
      const headerLine = JSON.stringify({
        schemaVersion: 1,
        type: 'RunStarted',
        ts: 1,
        url: 'http://127.0.0.1:3000/',
        origin: 'http://127.0.0.1:3000',
        persona: 'raccoon',
        seed: 1,
        version: '0.2.0',
        viewports: [{ name: 'desktop-1440', width: 1440, height: 900, isMobile: false }],
        allowWrites: false,
        stubWrites200: false,
        allowDestructive: false,
      });
      fs.writeFileSync(
        targetFile,
        `${headerLine}\n${JSON.stringify({ schemaVersion: 1, type: 'RunFinished', ts: 2, durationMs: 1 })}\n`,
      );
      const symlinkPath = path.join(dir, 'link.jsonl');
      fs.symlinkSync(targetFile, symlinkPath);

      assert.throws(() => writeTraceJsonl(symlinkPath, log.events()), /symbolic link/i);
      assert.throws(() => readTraceJsonl(symlinkPath), /symbolic link/i);

      // Confirm real target untouched
      assert.strictEqual(readTraceJsonl(targetFile)[0]!.ts, 1);
    });
  });

  it('rejects malformed JSONL, wrong schemaVersion, unknown types, missing fields, and oversized files', async () => {
    await withTempDir((dir) => {
      const badJsonPath = path.join(dir, 'bad-json.jsonl');
      fs.writeFileSync(badJsonPath, '{"schemaVersion":1,"type":"RunFinished","ts":1,"durationMs":1}\n{not-json}\n');
      assert.throws(() => readTraceJsonl(badJsonPath), /:2: malformed JSON syntax/i);

      const badVersionPath = path.join(dir, 'bad-ver.jsonl');
      fs.writeFileSync(badVersionPath, '{"schemaVersion":99,"type":"RunFinished","ts":1,"durationMs":1}\n');
      assert.throws(() => readTraceJsonl(badVersionPath), /unsupported schemaVersion 99/i);

      const unknownTypePath = path.join(dir, 'unknown.jsonl');
      fs.writeFileSync(unknownTypePath, '{"schemaVersion":1,"type":"BogusEvent","ts":1}\n');
      assert.throws(() => readTraceJsonl(unknownTypePath), /unknown event type "BogusEvent"/i);

      const missingFieldPath = path.join(dir, 'missing-field.jsonl');
      fs.writeFileSync(
        missingFieldPath,
        JSON.stringify({
          schemaVersion: 1,
          type: 'ControlEvaluated',
          ts: 1,
          route: '/',
          viewport: 'desktop-1440',
          selector: 'button',
          text: 'OK',
          tag: 'BUTTON',
          disposition: 'invalid-status',
          reason: 'x',
        }) + '\n',
      );
      assert.throws(() => readTraceJsonl(missingFieldPath), /ControlDispositionStatus/i);

      assert.throws(() => readTraceJsonl(path.join(dir, 'does-not-exist.jsonl')), /not found/i);

      // Oversized file (> 32 MiB) rejected without crashing
      const bigPath = path.join(dir, 'huge.jsonl');
      const fd = fs.openSync(bigPath, 'w');
      try {
        fs.ftruncateSync(fd, TRACE_MAX_FILE_BYTES + 1);
      } finally {
        fs.closeSync(fd);
      }
      assert.throws(() => readTraceJsonl(bigPath), /32 MiB safety limit/i);

      // Rejects empty and headerless traces missing RunStarted (LIFE-8)
      assert.throws(() => parseTraceJsonl(''), /missing required RunStarted header event/i);
      assert.throws(() => parseTraceJsonl('\n   \n'), /missing required RunStarted header event/i);
      assert.throws(
        () => parseTraceJsonl('{"schemaVersion":1,"type":"RunFinished","ts":5,"durationMs":10}\n'),
        /missing required RunStarted header event/i,
      );

      // parseTraceJsonl skips blank lines cleanly when RunStarted header is present
      const validHeader = JSON.stringify({
        schemaVersion: 1,
        type: 'RunStarted',
        ts: 1,
        url: 'http://127.0.0.1:3000/',
        origin: 'http://127.0.0.1:3000',
        persona: 'raccoon',
        seed: 7,
        version: '0.2.0',
        viewports: [{ name: 'desktop-1440', width: 1440, height: 900, isMobile: false }],
        allowWrites: false,
        stubWrites200: false,
        allowDestructive: false,
      });
      const parsed: TraceEvent[] = parseTraceJsonl(
        `\n${validHeader}\n\n{"schemaVersion":1,"type":"RunFinished","ts":5,"durationMs":10}\n\n`,
      );
      assert.strictEqual(parsed.length, 2);
      assert.strictEqual(parsed[0]!.type, 'RunStarted');
      assert.strictEqual(parsed[1]!.type, 'RunFinished');
    });
  });
});
