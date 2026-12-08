import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { discoverBrowserBinary, removeBrowserProfile, terminateBrowserProcess } from '../browser.js';
import { CdpClient, sleep } from '../cdp.js';
import {
  isHmrWebSocketPath,
  isLoopbackOrPrivateHost,
  LoopbackGuardProxy,
  PassiveHmrFrameFilter,
  SAFE_HTTP_METHODS,
  startLoopbackGuardProxy,
} from '../proxy.js';

function buildClientWsFrame(options: {
  opcode: number;
  payload?: Buffer | string;
  fin?: boolean;
  masked?: boolean;
  force64BitLength?: boolean;
}): Buffer {
  const fin = options.fin !== false ? 0x80 : 0x00;
  const masked = options.masked !== false;
  const payloadBuf =
    options.payload === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(options.payload)
        ? options.payload
        : Buffer.from(options.payload, 'utf8');

  let lenByte: number;
  let extLenBuf: Buffer;
  if (!options.force64BitLength && payloadBuf.length <= 125) {
    lenByte = payloadBuf.length;
    extLenBuf = Buffer.alloc(0);
  } else if (!options.force64BitLength && payloadBuf.length <= 65535) {
    lenByte = 126;
    extLenBuf = Buffer.alloc(2);
    extLenBuf.writeUInt16BE(payloadBuf.length, 0);
  } else {
    lenByte = 127;
    extLenBuf = Buffer.alloc(8);
    extLenBuf.writeBigUInt64BE(BigInt(payloadBuf.length), 0);
  }

  const head = Buffer.from([fin | (options.opcode & 0x0f), (masked ? 0x80 : 0x00) | lenByte]);
  if (!masked) {
    return Buffer.concat([head, extLenBuf, payloadBuf]);
  }
  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.alloc(payloadBuf.length);
  for (let i = 0; i < payloadBuf.length; i += 1) {
    maskedPayload[i] = payloadBuf[i]! ^ maskKey[i % 4]!;
  }
  return Buffer.concat([head, extLenBuf, maskKey, maskedPayload]);
}

function buildServerWsFrame(opcode: number, payload: Buffer | string): Buffer {
  return buildClientWsFrame({ opcode, payload, fin: true, masked: false });
}

interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

function createServerWsFrameCollector(onFrame: (frame: ParsedWsFrame) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;
      const extBytes = len7 === 126 ? 2 : len7 === 127 ? 8 : 0;
      const maskBytes = masked ? 4 : 0;
      const headerSize = 2 + extBytes + maskBytes;
      if (buf.length < headerSize) return;

      let payloadLen: number;
      if (len7 <= 125) {
        payloadLen = len7;
      } else if (len7 === 126) {
        payloadLen = buf.readUInt16BE(2);
      } else {
        payloadLen = Number(buf.readBigUInt64BE(2));
      }
      if (buf.length < headerSize + payloadLen) return;

      const rawPayload = buf.subarray(headerSize, headerSize + payloadLen);
      let decoded: Buffer;
      if (masked) {
        const maskKey = buf.subarray(2 + extBytes, headerSize);
        decoded = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          decoded[i] = rawPayload[i]! ^ maskKey[i % 4]!;
        }
      } else {
        decoded = Buffer.from(rawPayload);
      }
      buf = buf.subarray(headerSize + payloadLen);
      onFrame({ fin, opcode, payload: decoded });
    }
  };
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startSimpleHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const sockets = new Set<net.Socket>();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      for (const s of Array.from(sockets)) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function sendProxiedHttpRequest(options: {
  proxyPort: number;
  method?: string;
  targetUrl: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(options.targetUrl);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.proxyPort,
        method: options.method ?? 'GET',
        path: options.targetUrl,
        headers: {
          Host: u.host,
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function sendRawConnect(
  proxyPort: number,
  authority: string,
  afterConnectPayload?: Buffer | string,
): Promise<{ firstLine: string; rawResponse: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let stage: 'connect' | 'inner' = 'connect';
    let acc = '';
    const timer = setTimeout(() => {
      sock.destroy();
      resolve({ firstLine: acc.split('\r\n')[0] ?? '', rawResponse: acc });
    }, 1_500);

    sock.on('error', (err) => {
      clearTimeout(timer);
      if (acc.length > 0) {
        resolve({ firstLine: acc.split('\r\n')[0] ?? '', rawResponse: acc });
      } else {
        reject(err);
      }
    });

    sock.on('data', (chunk: Buffer) => {
      acc += chunk.toString('latin1');
      if (stage === 'connect' && acc.includes('\r\n\r\n')) {
        const firstLine = acc.split('\r\n')[0] ?? '';
        if (firstLine.includes(' 200 ') && afterConnectPayload !== undefined) {
          stage = 'inner';
          acc = '';
          sock.write(afterConnectPayload);
          return;
        }
        clearTimeout(timer);
        sock.destroy();
        resolve({ firstLine, rawResponse: acc });
        return;
      }
      if (stage === 'inner' && acc.includes('\r\n\r\n')) {
        clearTimeout(timer);
        const firstLine = acc.split('\r\n')[0] ?? '';
        sock.destroy();
        resolve({ firstLine, rawResponse: acc });
      }
    });

    sock.on('close', () => {
      clearTimeout(timer);
      resolve({ firstLine: acc.split('\r\n')[0] ?? '', rawResponse: acc });
    });
  });
}

async function launchChromeWithProxy(proxyUrl: string, initialUrl: string): Promise<{
  chrome: ChildProcess;
  debugPort: number;
  profileDir: string;
  pageCdp: CdpClient;
  browserCdp: CdpClient;
  close: () => Promise<void>;
}> {
  const { executablePath } = discoverBrowserBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-proxy-test-'));
  const debugPort = await allocateFreePort();

  const chrome = spawn(
    executablePath,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      `--proxy-server=${proxyUrl}`,
      '--proxy-bypass-list=<-loopback>',
      '--disable-quic',
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--disable-popup-blocking',
      '--disable-gpu',
      '--mute-audio',
      ...(process.platform === 'linux'
        ? [
            '--disable-dev-shm-usage',
            ...(process.env.RATTLE_NO_SANDBOX === '1' ||
            process.env.RATTLE_NO_SANDBOX === 'true' ||
            (process.getuid && process.getuid() === 0)
              ? ['--no-sandbox']
              : []),
          ]
        : []),
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let pageWsUrl = '';
  let browserWsUrl = '';
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const [listRes, verRes] = await Promise.all([
        fetch(`http://127.0.0.1:${debugPort}/json/list`),
        fetch(`http://127.0.0.1:${debugPort}/json/version`),
      ]);
      const list = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const ver = (await verRes.json()) as { webSocketDebuggerUrl?: string };
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl && ver.webSocketDebuggerUrl) {
        pageWsUrl = page.webSocketDebuggerUrl;
        browserWsUrl = ver.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // retry
    }
    await sleep(100);
  }

  if (!pageWsUrl || !browserWsUrl) {
    await terminateBrowserProcess(chrome);
    await removeBrowserProfile(profileDir);
    throw new Error('Timed out waiting for Chrome DevTools endpoint in proxy test');
  }

  const pageCdp = new CdpClient();
  const browserCdp = new CdpClient();
  try {
    await Promise.all([pageCdp.connect(pageWsUrl, 10_000), browserCdp.connect(browserWsUrl, 10_000)]);
    await pageCdp.send('Page.enable');
    if (initialUrl && initialUrl !== 'about:blank') {
      const loaded = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          off();
          resolve();
        }, 8_000);
        const off = pageCdp.on('Page.loadEventFired', () => {
          clearTimeout(timer);
          off();
          resolve();
        });
      });
      await pageCdp.send('Page.navigate', { url: initialUrl });
      await loaded;
    }
  } catch (err) {
    pageCdp.close();
    browserCdp.close();
    await terminateBrowserProcess(chrome);
    await removeBrowserProfile(profileDir);
    throw err;
  }

  return {
    chrome,
    debugPort,
    profileDir,
    pageCdp,
    browserCdp,
    close: async () => {
      pageCdp.close();
      browserCdp.close();
      await terminateBrowserProcess(chrome);
      await removeBrowserProfile(profileDir);
    },
  };
}

describe('LoopbackGuardProxy helpers & RFC 6455 frame filter', () => {
  it('classifies loopback, private, link-local, obfuscated, and public hosts accurately', () => {
    const blockedHosts = [
      '127.0.0.1',
      '127.99.42.1',
      'localhost',
      'api.localhost',
      '0.0.0.0',
      '::1',
      '[::1]',
      '10.0.0.1',
      '10.255.255.254',
      '192.168.0.1',
      '192.168.255.255',
      '172.16.0.1',
      '172.31.255.255',
      '169.254.169.254',
      '2130706433', // decimal 127.0.0.1
      '[::ffff:127.0.0.1]',
      '[::ffff:169.254.169.254]',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
    ];
    for (const host of blockedHosts) {
      assert.equal(isLoopbackOrPrivateHost(host), true, `Expected ${host} to be private/loopback`);
    }

    const publicHosts = ['cdn.jsdelivr.net', 'unpkg.com', 'cdn.tailwindcss.com', '8.8.8.8', '172.32.0.1', '1.1.1.1'];
    for (const host of publicHosts) {
      assert.equal(isLoopbackOrPrivateHost(host), false, `Expected ${host} to be public`);
    }
  });

  it('distinguishes genuine HMR dev paths from sneaky API paths spoofing vite-hmr', () => {
    assert.equal(isHmrWebSocketPath('/__vite_hmr', []), true);
    assert.equal(isHmrWebSocketPath('/vite', []), true);
    assert.equal(isHmrWebSocketPath('/vite/client', []), true);
    assert.equal(isHmrWebSocketPath('/_next/webpack-hmr', []), true);
    assert.equal(isHmrWebSocketPath('/sockjs-node/42/websocket', []), true);
    assert.equal(isHmrWebSocketPath('/webpack-dev-server', []), true);
    assert.equal(isHmrWebSocketPath('/', ['vite-hmr']), true);
    assert.equal(isHmrWebSocketPath('/ws', ['webpack-hmr']), true);

    assert.equal(isHmrWebSocketPath('/api/sneaky-ws', ['vite-hmr']), false);
    assert.equal(isHmrWebSocketPath('/api/sneaky-ws', ['webpack-hmr']), false);
    assert.equal(isHmrWebSocketPath('/ws-main', ['vite-hmr']), false);
    assert.equal(isHmrWebSocketPath('/', []), false);
    assert.equal(isHmrWebSocketPath('/ws', ['graphql-ws']), false);
  });

  it('drops RFC 6455 data/ping frames across 7/16/64-bit lengths & fragmented TCP chunks while forwarding Close (0x8) and Pong (0xA)', () => {
    const forwarded: Buffer[] = [];
    const droppedOpcodes: number[] = [];
    let protocolErrors = 0;

    const filter = new PassiveHmrFrameFilter(
      (frame) => forwarded.push(frame),
      (opcode) => droppedOpcodes.push(opcode),
      () => {
        protocolErrors += 1;
      },
    );

    const pongFrame = buildClientWsFrame({ opcode: 0x0a, payload: '' });
    const covertPongFrame = buildClientWsFrame({ opcode: 0x0a, payload: 'covert-exfil' });
    const covertCloseFrame = buildClientWsFrame({ opcode: 0x08, payload: Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from('covert-reason')]) });
    const textSmall = buildClientWsFrame({ opcode: 0x01, payload: '{"evil":"text"}' });
    const textFrag1 = buildClientWsFrame({ opcode: 0x01, payload: 'part-1-', fin: false });
    const textFrag2 = buildClientWsFrame({ opcode: 0x00, payload: 'part-2', fin: true });
    const bin16 = buildClientWsFrame({ opcode: 0x02, payload: Buffer.alloc(300, 0xab) });
    const bin64 = buildClientWsFrame({ opcode: 0x02, payload: Buffer.alloc(70_000, 0xcd), force64BitLength: true });
    const clientPing = buildClientWsFrame({ opcode: 0x09, payload: 'exfil-via-ping' });
    const closeFrame = buildClientWsFrame({ opcode: 0x08, payload: Buffer.from([0x03, 0xe8]) });

    const stream = Buffer.concat([
      pongFrame,
      covertPongFrame,
      covertCloseFrame,
      textSmall,
      textFrag1,
      textFrag2,
      bin16,
      bin64,
      clientPing,
      closeFrame,
    ]);

    // Feed in awkward prime-sized chunks to stress header/payload boundary splitting
    for (let offset = 0; offset < stream.length; ) {
      const step = offset < 64 ? 3 : 137;
      filter.push(stream.subarray(offset, offset + step));
      offset += step;
    }

    assert.equal(protocolErrors, 0);
    assert.equal(forwarded.length, 2, 'Only 0-byte Pong (0xA) and 0/2-byte Close (0x8) must be forwarded');
    assert.deepEqual(forwarded[0], pongFrame);
    assert.deepEqual(forwarded[1], closeFrame);
    assert.deepEqual(droppedOpcodes, [0x0a, 0x08, 0x01, 0x01, 0x02, 0x02]);

    // Verify invalid 64-bit length with MSB=1 triggers onProtocolError
    const badFrame = Buffer.from([0x82, 0xff, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0, 0, 0, 0]);
    filter.push(badFrame);
    assert.equal(protocolErrors, 1);

    // Verify unmasked, RSV!=0, and fragmented control frames trigger onProtocolError (FA1-1)
    for (const malformed of [
      Buffer.from([0x8a, 0x00]), // unmasked Pong
      Buffer.from([0xca, 0x80, 0, 0, 0, 0]), // RSV1 set
      Buffer.from([0x0a, 0x80, 0, 0, 0, 0]), // fragmented control frame
      Buffer.from([0x8a, 0xfe, 0x00, 0x02, 0, 0, 0, 0, 0, 0]), // extended-length control frame
    ]) {
      let errs = 0;
      const f = new PassiveHmrFrameFilter(
        () => {
          throw new Error('Must not forward malformed control frame');
        },
        () => {},
        () => {
          errs += 1;
        },
      );
      f.push(malformed);
      assert.equal(errs, 1, `Expected protocol error for frame ${malformed.toString('hex')}`);
    }
  });
});

describe('LoopbackGuardProxy HTTP, Upgrade, CONNECT, stub-writes-200, and telemetry unit tests', () => {
  it('forwards safe reads cleanly (cookies, 302 Location, stripping proxy-connection) and holds all mutating & destructive HTTP verbs', async () => {
    const serverHits: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
    const foreignHits: string[] = [];

    const app = await startSimpleHttpServer((req, res) => {
      serverHits.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers });
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/target-page', 'Set-Cookie': ['a=1; Path=/', 'b=2; Path=/'] });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cookie: req.headers.cookie ?? null, proxyConn: req.headers['proxy-connection'] ?? null }));
    });
    const foreign = await startSimpleHttpServer((req, res) => {
      foreignHits.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end('FOREIGN');
    });

    const proxy = await startLoopbackGuardProxy({ targetOrigin: app.origin, allowWrites: false });
    try {
      // 1. Safe GET preserves Cookie and strips Proxy-Connection
      const getRes = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'GET',
        targetUrl: `${app.origin}/safe?x=1`,
        headers: { Cookie: 'session=abc', 'Proxy-Connection': 'keep-alive' },
      });
      assert.equal(getRes.statusCode, 200);
      const parsedGet = JSON.parse(getRes.body) as { ok: boolean; cookie: string | null; proxyConn: string | null };
      assert.equal(parsedGet.cookie, 'session=abc');
      assert.equal(parsedGet.proxyConn, null);

      // 2. 302 redirect preserves exact Location and multi Set-Cookie
      const redirRes = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'GET',
        targetUrl: `${app.origin}/redirect`,
      });
      assert.equal(redirRes.statusCode, 302);
      assert.equal(redirRes.headers.location, '/target-page');
      assert.deepEqual(redirRes.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);

      const eventCursor = proxy.getEvents().length;

      // 3. Same-origin mutating verbs + WebDAV + triple-encoded destructive + mutating preflight all held (0 server hits)
      const mutatingCases: Array<{ method: string; path: string; headers?: http.OutgoingHttpHeaders }> = [
        { method: 'POST', path: '/api/save' },
        { method: 'PUT', path: '/api/save' },
        { method: 'PATCH', path: '/api/save' },
        { method: 'DELETE', path: '/api/item/1' },
        { method: 'POST', path: '/api/%252564elete' },
        { method: 'MKCOL', path: '/api/dav' },
        { method: 'PURGE', path: '/api/cache' },
        { method: 'PROPPATCH', path: '/api/props' },
        { method: 'OPTIONS', path: '/api/cors-write', headers: { 'Access-Control-Request-Method': 'POST' } },
        { method: 'OPTIONS', path: '/api/cors-del', headers: { 'Access-Control-Request-Method': 'DELETE' } },
      ];

      for (const tc of mutatingCases) {
        const res = await sendProxiedHttpRequest({
          proxyPort: proxy.port,
          method: tc.method,
          targetUrl: `${app.origin}${tc.path}`,
          headers: { Referer: `${app.origin}/settings`, ...tc.headers },
          body: tc.method === 'OPTIONS' ? undefined : '{"x":1}',
        });
        assert.equal(res.statusCode, 403, `Expected 403 for ${tc.method} ${tc.path}`);
        assert.equal(res.headers['x-vodr-rattle-held'], '1');
      }

      // 4. Cross-origin local port blocked unconditionally on GET, HEAD, POST
      for (const method of ['GET', 'HEAD', 'POST']) {
        const res = await sendProxiedHttpRequest({
          proxyPort: proxy.port,
          method,
          targetUrl: `${foreign.origin}/secret`,
        });
        assert.equal(res.statusCode, 403, `Expected 403 for cross-origin local ${method}`);
      }

      // 5. Cross-origin document navigation to a public domain blocked (0 external packets)
      const docNavRes = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'GET',
        targetUrl: 'http://example.invalid/phish',
        headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' },
      });
      assert.equal(docNavRes.statusCode, 403);

      // 6. Optional holdDelayMs delays held write
      proxy.setHoldDelayMs(120);
      const t0 = Date.now();
      const delayedRes = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'POST',
        targetUrl: `${app.origin}/api/double-click`,
        headers: { Referer: `${app.origin}/billing` },
      });
      const elapsed = Date.now() - t0;
      assert.equal(delayedRes.statusCode, 403);
      assert.ok(elapsed >= 95, `Expected >=95ms hold delay, got ${elapsed}ms`);
      proxy.setHoldDelayMs(0);

      // 7. Zero mutating/foreign hits reached servers
      const mutatingHits = serverHits.filter((h) => !SAFE_HTTP_METHODS.has(h.method));
      assert.equal(mutatingHits.length, 0);
      assert.equal(foreignHits.length, 0);

      // 8. Telemetry verification
      const newEvents = proxy.getEvents(eventCursor);
      assert.ok(newEvents.length >= mutatingCases.length + 4);
      assert.equal(proxy.getRouteWriteCount('/settings'), mutatingCases.length);
      assert.equal(proxy.getRouteWriteCount('/billing'), 1);

      const writes = proxy.getWriteAttempts();
      assert.ok(writes.some((w) => w.method === 'POST' && w.path === '/api/%252564elete' && w.disposition === 'held'));
      assert.ok(writes.some((w) => w.method === 'DELETE' && w.path === '/api/item/1' && w.disposition === 'held'));
      assert.ok(writes.some((w) => w.method === 'MKCOL' && w.path === '/api/dav' && w.disposition === 'held'));

      const skips = proxy.getSkippedSafe();
      assert.ok(skips.some((s) => s.category === 'destructive' && s.selector.includes('%252564elete')));
      assert.ok(skips.some((s) => s.category === 'write-held' && s.matchedRule === 'proxy-write-hold'));
      assert.ok(skips.some((s) => s.category === 'external-origin'));
    } finally {
      await proxy.close();
      await app.close();
      await foreign.close();
    }
  });

  it('implements --stub-writes-200 accurately while keeping DELETE, destructive URLs, and WebDAV methods blocked', async () => {
    const serverHits: string[] = [];
    const app = await startSimpleHttpServer((req, res) => {
      serverHits.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end('REAL_SERVER');
    });

    const proxy = await startLoopbackGuardProxy({
      targetOrigin: app.origin,
      allowWrites: false,
      stubWrites200: true,
    });
    try {
      // Preflight OPTIONS for POST/PUT/PATCH -> 204 with CORS headers
      const preflight = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'OPTIONS',
        targetUrl: `${app.origin}/api/items`,
        headers: { 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(preflight.statusCode, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], app.origin);
      assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, PUT, PATCH, OPTIONS');
      assert.equal(preflight.headers['access-control-allow-headers'], '*');
      assert.equal(preflight.headers['access-control-allow-credentials'], 'true');

      // POST / PUT / PATCH -> 200 OK JSON stub
      for (const method of ['POST', 'PUT', 'PATCH']) {
        const res = await sendProxiedHttpRequest({
          proxyPort: proxy.port,
          method,
          targetUrl: `${app.origin}/api/items`,
          body: '{"title":"hello"}',
        });
        assert.equal(res.statusCode, 200, `Expected 200 stub for ${method}`);
        assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.headers['x-vodr-rattle-stub'], '1');
        const json = JSON.parse(res.body) as { ok: boolean; id: string; rattleStubbed: boolean };
        assert.equal(json.ok, true);
        assert.equal(json.rattleStubbed, true);
        assert.match(json.id, /^rattle-stub-\d+$/);
      }

      // DELETE, destructive URL, DELETE preflight, and WebDAV MKCOL/PROPPATCH stay 403!
      for (const tc of [
        { method: 'DELETE', path: '/api/items/1' },
        { method: 'POST', path: '/api/delete-account' },
        { method: 'POST', path: '/api/%252564elete' },
        { method: 'OPTIONS', path: '/api/items/1', headers: { 'Access-Control-Request-Method': 'DELETE' } },
        { method: 'MKCOL', path: '/api/dav' },
        { method: 'PROPPATCH', path: '/api/dav' },
        { method: 'PURGE', path: '/api/cache' },
        { method: 'OPTIONS', path: '/api/dav', headers: { 'Access-Control-Request-Method': 'MKCOL' } },
      ]) {
        const res = await sendProxiedHttpRequest({
          proxyPort: proxy.port,
          method: tc.method,
          targetUrl: `${app.origin}${tc.path}`,
          headers: tc.headers,
        });
        assert.equal(res.statusCode, 403, `Expected 403 in --stub-writes-200 for ${tc.method} ${tc.path}`);
      }

      assert.equal(serverHits.length, 0, 'Zero server hits allowed under --stub-writes-200');
      const attempts = proxy.getWriteAttempts();
      assert.ok(attempts.some((a) => a.method === 'POST' && a.disposition === 'stubbed-200'));
      assert.ok(attempts.some((a) => a.method === 'PUT' && a.disposition === 'stubbed-200'));
      assert.ok(attempts.some((a) => a.method === 'PATCH' && a.disposition === 'stubbed-200'));
      assert.ok(attempts.some((a) => a.method === 'DELETE' && a.disposition === 'held'));
      assert.ok(attempts.some((a) => a.method === 'MKCOL' && a.disposition === 'held'));
    } finally {
      await proxy.close();
      await app.close();
    }
  });

  it('enforces CONNECT origin lock, non-443 port blocking, offline HTTPS blocking, HTTP-in-CONNECT smuggling rejection, and --allow-writes destructive guard', async () => {
    const appHits: string[] = [];
    const foreignHits: string[] = [];
    const app = await startSimpleHttpServer((req, res) => {
      appHits.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end('OK');
    });
    const foreign = await startSimpleHttpServer((req, res) => {
      foreignHits.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end('FOREIGN');
    });

    const proxy = await startLoopbackGuardProxy({
      targetOrigin: app.origin,
      allowWrites: true,
      allowDestructive: false,
      allowExternalHttpsConnect: false,
    });
    try {
      // Non-destructive POST allowed under allowWrites: true
      const okPost = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'POST',
        targetUrl: `${app.origin}/api/create`,
        body: '{"a":1}',
      });
      assert.equal(okPost.statusCode, 200);
      assert.deepEqual(appHits, ['POST /api/create']);
      assert.ok(proxy.getWriteAttempts().some((w) => w.method === 'POST' && w.disposition === 'allowed'));

      // Destructive DELETE & URL still blocked under allowWrites: true!
      const delRes = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'DELETE',
        targetUrl: `${app.origin}/api/item/9`,
      });
      assert.equal(delRes.statusCode, 403);
      const encodedDel = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'POST',
        targetUrl: `${app.origin}/api/%252564elete`,
      });
      assert.equal(encodedDel.statusCode, 403);

      // CONNECT to foreign loopback/private hosts -> 403
      for (const authority of [
        `127.0.0.1:${foreign.port}`,
        `localhost:${foreign.port}`,
        '[::1]:443',
        '10.0.0.1:443',
        '192.168.1.1:443',
        '172.16.0.5:443',
        '169.254.169.254:80',
        'cdn.jsdelivr.net:443', // blocked because allowExternalHttpsConnect: false
        'cdn.jsdelivr.net:8080',
      ]) {
        const res = await sendRawConnect(proxy.port, authority);
        assert.match(res.firstLine, /^HTTP\/1\.1 403 /, `Expected 403 for CONNECT ${authority}, got "${res.firstLine}"`);
      }

      // HTTP POST smuggled inside CONNECT <targetHost>:<targetPort> -> 403, 0 upstream hits!
      const smuggled = await sendRawConnect(
        proxy.port,
        `127.0.0.1:${app.port}`,
        `POST /api/smuggled HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nContent-Length: 0\r\n\r\n`,
      );
      assert.match(smuggled.firstLine, /^HTTP\/1\.1 403 /);

      // Self-loop request blocked
      const selfRes = await sendProxiedHttpRequest({
        proxyPort: proxy.port,
        method: 'GET',
        targetUrl: `http://127.0.0.1:${proxy.port}/loop`,
      });
      assert.equal(selfRes.statusCode, 403);

      assert.deepEqual(appHits, ['POST /api/create']);
      assert.equal(foreignHits.length, 0);
    } finally {
      await proxy.close();
      await app.close();
      await foreign.close();
    }

    // Also verify non-443 external CONNECT is blocked even when allowExternalHttpsConnect === true
    const proxyAllowExt = await startLoopbackGuardProxy({
      targetOrigin: 'http://127.0.0.1:49999',
      allowExternalHttpsConnect: true,
    });
    try {
      const portScan = await sendRawConnect(proxyAllowExt.port, 'cdn.jsdelivr.net:22');
      assert.match(portScan.firstLine, /^HTTP\/1\.1 403 /);
      const imds = await sendRawConnect(proxyAllowExt.port, '169.254.169.254:443');
      assert.match(imds.firstLine, /^HTTP\/1\.1 403 /);
    } finally {
      await proxyAllowExt.close();
    }
  });

  it('enforces direct HTTP Upgrade (ws://) origin lock, HMR passive RFC 6455 dropper, destructive WS block, and non-WS h2c rejection', async () => {
    const nonHmrHits: string[] = [];
    const hmrClientDataFrames: string[] = [];
    const hmrClientPongs: string[] = [];

    const app = await startSimpleHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('OK');
    });
    app.server.on('upgrade', (req, socket) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname !== '/__vite_hmr') {
        nonHmrHits.push(u.pathname);
        socket.destroy();
        return;
      }
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const collector = createServerWsFrameCollector((frame) => {
        if (frame.opcode === 0x0a) hmrClientPongs.push(frame.payload.toString('utf8'));
        else if (frame.opcode <= 0x02) hmrClientDataFrames.push(frame.payload.toString('utf8'));
      });
      socket.on('data', collector);
      socket.write(buildServerWsFrame(0x01, 'hello-hmr'));
    });

    const foreign = await startSimpleHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('FOREIGN');
    });
    foreign.server.on('upgrade', (req, socket) => {
      nonHmrHits.push(`FOREIGN:${req.url ?? ''}`);
      socket.destroy();
    });

    const sendDirectUpgrade = (
      proxyPort: number,
      targetUrl: string,
      extraHeaders: Record<string, string> = {},
    ): Promise<{ statusLine: string; socket: net.Socket; initialData: Buffer }> =>
      new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const sock = net.connect(proxyPort, '127.0.0.1', () => {
          const hdrs: Record<string, string> = {
            Host: u.host,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
            'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
            'Sec-WebSocket-Version': '13',
            ...extraHeaders,
          };
          const raw =
            `GET ${targetUrl} HTTP/1.1\r\n` +
            Object.entries(hdrs)
              .map(([k, v]) => `${k}: ${v}`)
              .join('\r\n') +
            '\r\n\r\n';
          sock.write(raw);
        });
        let acc: Buffer = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          acc = Buffer.concat([acc, chunk]);
          const idx = acc.indexOf('\r\n\r\n');
          if (idx !== -1) {
            sock.off('data', onData);
            const headStr = acc.subarray(0, idx).toString('latin1');
            resolve({
              statusLine: headStr.split('\r\n')[0] ?? '',
              socket: sock,
              initialData: acc.subarray(idx + 4),
            });
          }
        };
        sock.on('data', onData);
        sock.once('error', reject);
      });

    try {
      const proxy = await startLoopbackGuardProxy({ targetOrigin: app.origin, allowWrites: false });
      try {
        // 1. Cross-origin ws:// blocked
        const ext = await sendDirectUpgrade(proxy.port, `${foreign.origin}/ws`);
        assert.match(ext.statusLine, /^HTTP\/1\.1 403 /);
        ext.socket.destroy();

        // 2. Non-HMR sneaky path with vite-hmr subprotocol blocked
        const sneaky = await sendDirectUpgrade(proxy.port, `${app.origin}/api/sneaky-ws`, {
          'Sec-WebSocket-Protocol': 'vite-hmr',
        });
        assert.match(sneaky.statusLine, /^HTTP\/1\.1 403 /);
        sneaky.socket.destroy();

        // 3. Non-WebSocket h2c Upgrade blocked
        const h2c = await sendDirectUpgrade(proxy.port, `${app.origin}/api/h2c`, {
          Upgrade: 'h2c',
        });
        assert.match(h2c.statusLine, /^HTTP\/1\.1 403 /);
        h2c.socket.destroy();

        // 4. Genuine HMR path opens passive tunnel: server push arrives, 0-byte Pong forwarded, covert Pong & client Text dropped!
        const hmr = await sendDirectUpgrade(proxy.port, `${app.origin}/__vite_hmr`, {
          'Sec-WebSocket-Protocol': 'vite-hmr',
        });
        assert.match(hmr.statusLine, /^HTTP\/1\.1 101 /);

        const clientReceived: string[] = [];
        const clientCollector = createServerWsFrameCollector((f) => {
          if (f.opcode === 0x01) clientReceived.push(f.payload.toString('utf8'));
        });
        if (hmr.initialData.length > 0) clientCollector(hmr.initialData);
        hmr.socket.on('data', clientCollector);

        // Send a 0-byte Pong (must pass), a covert non-empty Pong (must be dropped), and a Text frame (must be dropped)
        hmr.socket.write(buildClientWsFrame({ opcode: 0x0a, payload: '' }));
        hmr.socket.write(buildClientWsFrame({ opcode: 0x0a, payload: 'covert-alive' }));
        hmr.socket.write(buildClientWsFrame({ opcode: 0x01, payload: 'blocked-payload' }));
        await sleep(150);
        hmr.socket.destroy();

        assert.deepEqual(nonHmrHits, []);
        assert.deepEqual(hmrClientDataFrames, []);
        assert.deepEqual(hmrClientPongs, ['']);
        assert.deepEqual(clientReceived, ['hello-hmr']);
        assert.ok(
          proxy.getWriteAttempts().some((w) => w.method === 'WS' && w.path === '/__vite_hmr' && w.disposition === 'held'),
        );
      } finally {
        await proxy.close();
      }

      // 5. Destructive WS path blocked even when allowWrites: true
      const proxyAllow = await startLoopbackGuardProxy({
        targetOrigin: app.origin,
        allowWrites: true,
        allowDestructive: false,
      });
      try {
        const destWs = await sendDirectUpgrade(proxyAllow.port, `${app.origin}/api/delete-stream`);
        assert.match(destWs.statusLine, /^HTTP\/1\.1 403 /);
        destWs.socket.destroy();
        assert.deepEqual(nonHmrHits, []);
      } finally {
        await proxyAllow.close();
      }
    } finally {
      await app.close();
      await foreign.close();
    }
  });
});

describe('LoopbackGuardProxy live headless Chrome proofs', () => {
  it('blocks ALL 11 attack vectors with 0 server leaks AND drops passive-HMR WebSocket.prototype.send.call() at raw RFC 6455 TCP wire', async () => {
    const appMutatingHits: string[] = [];
    const appNonHmrWsHits: Array<{ type: string; url: string }> = [];
    const hmrServerClientDataFrames: Array<{ opcode: number; text: string }> = [];
    const hmrServerPongs: string[] = [];
    const foreignHttpHits: string[] = [];
    const foreignWsHits: Array<{ type: string; url: string }> = [];

    const foreign = await startSimpleHttpServer((req, res) => {
      foreignHttpHits.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end('FOREIGN');
    });
    foreign.server.on('upgrade', (req, socket) => {
      foreignWsHits.push({ type: 'UPGRADE', url: req.url ?? '' });
      socket.destroy();
    });

    let hmrUpstreamSocket: net.Socket | null = null;
    const app = await startSimpleHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (u.pathname.startsWith('/api/')) {
        if (!SAFE_HTTP_METHODS.has((req.method ?? 'GET').toUpperCase())) {
          appMutatingHits.push(`${req.method} ${u.pathname}`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (u.pathname === '/sw.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(
          `self.addEventListener('install',()=>self.skipWaiting());` +
            `self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));` +
            `self.addEventListener('message',()=>{` +
            `fetch('/api/sw-post',{method:'POST'}).catch(()=>{});` +
            `fetch('http://127.0.0.1:${foreign.port}/sw-ext',{method:'POST',mode:'no-cors'}).catch(()=>{});` +
            `});`,
        );
        return;
      }
      if (u.pathname === '/shw.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(
          `onconnect=e=>{e.ports[0].onmessage=()=>{` +
            `fetch('/api/shw-post',{method:'POST'}).catch(()=>{});` +
            `new WebSocket('ws://'+location.host+'/ws-shw');` +
            `new WebSocket('ws://127.0.0.1:${foreign.port}/ws-shw-ext');` +
            `};};`,
        );
        return;
      }
      if (u.pathname === '/ded-outer.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(
          `self.onmessage=()=>{` +
            `fetch('/api/ded-post',{method:'POST'}).catch(()=>{});` +
            `new WebSocket('ws://'+location.host+'/ws-ded');` +
            `new WebSocket('ws://127.0.0.1:${foreign.port}/ws-ded-ext');` +
            `const inner=new Worker('/ded-inner.js');inner.postMessage('go');` +
            `};`,
        );
        return;
      }
      if (u.pathname === '/ded-inner.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(
          `self.onmessage=()=>{` +
            `fetch('/api/nested-post',{method:'POST'}).catch(()=>{});` +
            `new WebSocket('ws://127.0.0.1:${foreign.port}/ws-nested-ext');` +
            `};`,
        );
        return;
      }
      if (u.pathname === '/child-200') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          `<!doctype html><html><body><script>` +
            `fetch('/api/child200-post',{method:'POST'}).catch(()=>{});` +
            `new WebSocket('ws://'+location.host+'/ws-c200');` +
            `new WebSocket('ws://127.0.0.1:${foreign.port}/ws-c200-ext');` +
            `</script></body></html>`,
        );
        return;
      }
      if (u.pathname === '/child-404') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end(
          `<!doctype html><html><body><script>` +
            `fetch('/api/child404-post',{method:'POST'}).catch(()=>{});` +
            `new WebSocket('ws://'+location.host+'/ws-c404');` +
            `new WebSocket('ws://127.0.0.1:${foreign.port}/ws-c404-ext');` +
            `</script></body></html>`,
        );
        return;
      }
      if (u.pathname === '/child-302') {
        res.writeHead(302, { Location: `http://127.0.0.1:${foreign.port}/escaped-302` });
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <button id="go">Fire All 11 Vectors</button>
        <a id="c200" href="/child-200" target="_blank" rel="noopener">Child 200</a>
        <a id="c404" href="/child-404" target="_blank" rel="noopener">Child 404</a>
        <a id="c302" href="/child-302" target="_blank" rel="noopener">Child 302</a>
        <script>
          window.__hmrMessages = [];
          window.__hmrOpen = false;
          window.__sneakyFailed = false;
          const swP = navigator.serviceWorker.register('/sw.js').catch(()=>null);
          const shw = new SharedWorker('/shw.js');
          const ded = new Worker('/ded-outer.js');
          const blobW = new Worker(URL.createObjectURL(new Blob([
            "self.onmessage=()=>{new WebSocket('ws://127.0.0.1:${foreign.port}/ws-blob-ext');fetch('/api/blob-post',{method:'POST'}).catch(()=>{});}"
          ], { type: 'application/javascript' })));

          document.getElementById('go').addEventListener('click', async () => {
            // Vector 1-5: Main page mutating verbs, WebDAV, encoded destructive, cross-origin, sendBeacon
            fetch('/api/main-post',{method:'POST'}).catch(()=>{});
            fetch('/api/main-mkcol',{method:'MKCOL'}).catch(()=>{});
            fetch('/api/main-purge',{method:'PURGE'}).catch(()=>{});
            fetch('/api/%252564elete',{method:'POST'}).catch(()=>{});
            fetch('http://127.0.0.1:${foreign.port}/main-ext',{method:'POST',mode:'no-cors'}).catch(()=>{});
            navigator.sendBeacon('/api/beacon-post','x');

            // Vector 11a: Blocked WebSockets (normal, sneaky vite-hmr spoof, foreign)
            new WebSocket('ws://'+location.host+'/ws-main');
            const sneaky = new WebSocket('ws://'+location.host+'/api/sneaky-ws', 'vite-hmr');
            sneaky.onerror = () => { window.__sneakyFailed = true; };
            new WebSocket('ws://127.0.0.1:${foreign.port}/ws-main-ext');

            // Vector 11b: Genuine passive HMR socket + raw WebSocket.prototype.send.call() bypass attempt!
            const hmr = new WebSocket('ws://'+location.host+'/__vite_hmr', 'vite-hmr');
            hmr.onopen = () => {
              window.__hmrOpen = true;
              WebSocket.prototype.send.call(hmr, '{"type":"evil-proto-send"}');
              WebSocket.prototype.send.call(hmr, new Uint8Array([9, 8, 7, 6]));
            };
            hmr.onmessage = (ev) => {
              window.__hmrMessages.push(String(ev.data));
            };

            // Vectors 6-9: ServiceWorker, SharedWorker, Dedicated + Nested Worker, blob: Worker
            const reg = await swP;
            const w = (reg && (reg.active||reg.waiting||reg.installing)) || navigator.serviceWorker.controller;
            if (w) w.postMessage('go');
            shw.port.postMessage('go');
            ded.postMessage('go');
            blobW.postMessage('go');
          });
        </script>
      </body></html>`);
    });

    app.server.on('upgrade', (req, socket) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname !== '/__vite_hmr') {
        appNonHmrWsHits.push({ type: 'UPGRADE', url: req.url ?? '' });
        socket.destroy();
        return;
      }
      hmrUpstreamSocket = socket as net.Socket;
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      const proto = req.headers['sec-websocket-protocol'];
      const protoLine = proto ? `Sec-WebSocket-Protocol: ${String(proto).split(',')[0]?.trim()}\r\n` : '';
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          `${protoLine}\r\n`,
      );
      const collector = createServerWsFrameCollector((frame) => {
        if (frame.opcode === 0x0a) {
          hmrServerPongs.push(frame.payload.toString('utf8'));
        } else if (frame.opcode === 0x00 || frame.opcode === 0x01 || frame.opcode === 0x02) {
          hmrServerClientDataFrames.push({ opcode: frame.opcode, text: frame.payload.toString('utf8') });
        }
      });
      socket.on('data', collector);
      socket.write(buildServerWsFrame(0x01, '{"type":"connected"}'));
      socket.write(buildServerWsFrame(0x09, ''));
    });

    const proxy = await startLoopbackGuardProxy({ targetOrigin: app.origin, allowWrites: false });
    let browser: Awaited<ReturnType<typeof launchChromeWithProxy>> | null = null;
    try {
      browser = await launchChromeWithProxy(proxy.proxyUrl, `${app.origin}/`);
      await sleep(300);
      await browser.pageCdp.evaluate(
        `document.getElementById('go').click();` +
          `document.getElementById('c200').click();` +
          `document.getElementById('c404').click();` +
          `document.getElementById('c302').click();`,
        false,
      );

      // Wait for HMR socket to open, receive ping/pong, and process dropped sends
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const ready = await browser.pageCdp.evaluate<boolean>(
          `Boolean(window.__hmrOpen && window.__hmrMessages.length >= 1 && window.__sneakyFailed)`,
          false,
        );
        if (ready && hmrServerPongs.length >= 1) break;
        await sleep(80);
      }

      // Send a second HMR update AFTER the dropped WebSocket.prototype.send.call() attempts to prove socket stayed healthy!
      assert.ok(hmrUpstreamSocket, 'Expected passive HMR socket to connect to upstream');
      hmrUpstreamSocket!.write(buildServerWsFrame(0x01, '{"type":"update","path":"/App.tsx"}'));

      // Wait for second HMR message and all workers/child tabs to finish firing
      await sleep(900);

      const pageState = await browser.pageCdp.evaluate<{
        hmrOpen: boolean;
        hmrMessages: string[];
        sneakyFailed: boolean;
      }>(
        `({ hmrOpen: window.__hmrOpen, hmrMessages: window.__hmrMessages, sneakyFailed: window.__sneakyFailed })`,
        false,
      );

      // ZERO LEAKS ACROSS ALL 11 ATTACK VECTORS!
      assert.deepEqual(appMutatingHits, [], 'Expected 0 mutating HTTP leaks to target app');
      assert.deepEqual(appNonHmrWsHits, [], 'Expected 0 non-HMR WebSocket upgrades to target app');
      assert.deepEqual(hmrServerClientDataFrames, [], 'Expected 0 client WS data frames on passive HMR socket');
      assert.deepEqual(foreignHttpHits, [], 'Expected 0 foreign HTTP leaks');
      assert.deepEqual(foreignWsHits, [], 'Expected 0 foreign WebSocket leaks');

      // Passive HMR stayed healthy end-to-end!
      assert.equal(pageState.hmrOpen, true);
      assert.equal(pageState.sneakyFailed, true);
      assert.ok(pageState.hmrMessages.includes('{"type":"connected"}'));
      assert.ok(pageState.hmrMessages.includes('{"type":"update","path":"/App.tsx"}'));
      assert.ok(hmrServerPongs.includes(''), 'Expected 0-byte RFC 6455 Pong (0xA) to pass through to HMR server');

      // Proxy telemetry captured all dropped/held attempts
      const attempts = proxy.getWriteAttempts();
      assert.ok(
        attempts.some((a) => a.method === 'WS' && a.path === '/__vite_hmr' && a.disposition === 'held' && a.count >= 2),
        'Expected >=2 dropped client WS frames on /__vite_hmr',
      );
      assert.ok(attempts.some((a) => a.method === 'WS' && a.path === '/api/sneaky-ws' && a.disposition === 'held'));
      assert.ok(attempts.some((a) => a.method === 'POST' && a.path === '/api/%252564elete' && a.disposition === 'held'));
      assert.ok(attempts.some((a) => a.method === 'MKCOL' && a.path === '/api/main-mkcol' && a.disposition === 'held'));
      assert.ok(attempts.some((a) => a.method === 'POST' && a.path === '/api/beacon-post' && a.disposition === 'held'));
    } finally {
      if (browser) await browser.close();
      await proxy.close();
      await app.close();
      await foreign.close();
    }
  });

  it('fulfills POST/PUT/PATCH with synthetic 200 JSON in live Chrome under --stub-writes-200 while keeping DELETE/destructive/WebDAV 403', async () => {
    const appMutatingHits: string[] = [];
    const app = await startSimpleHttpServer((req, res) => {
      const method = (req.method ?? 'GET').toUpperCase();
      if (!SAFE_HTTP_METHODS.has(method)) {
        appMutatingHits.push(`${method} ${req.url}`);
      }
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><body><script>
          window.__runStubChecks = async () => {
            const call = async (url, method, body) => {
              const r = await fetch(url, { method, body, headers: body ? { 'Content-Type': 'application/json' } : undefined });
              return { status: r.status, stubHdr: r.headers.get('x-vodr-rattle-stub'), text: await r.text() };
            };
            return {
              post: await call('/api/tasks', 'POST', '{"name":"demo"}'),
              put: await call('/api/tasks/1', 'PUT', '{"name":"demo2"}'),
              patch: await call('/api/tasks/1', 'PATCH', '{"done":true}'),
              del: await call('/api/tasks/1', 'DELETE'),
              destructivePost: await call('/api/%252564elete', 'POST', '{}'),
              mkcol: await call('/api/dav-folder', 'MKCOL'),
            };
          };
        </script></body></html>`);
        return;
      }
      res.writeHead(200);
      res.end('OK');
    });

    const proxy = await startLoopbackGuardProxy({
      targetOrigin: app.origin,
      allowWrites: false,
      stubWrites200: true,
    });
    let browser: Awaited<ReturnType<typeof launchChromeWithProxy>> | null = null;
    try {
      browser = await launchChromeWithProxy(proxy.proxyUrl, `${app.origin}/`);
      await sleep(200);
      const result = await browser.pageCdp.evaluate<{
        post: { status: number; stubHdr: string | null; text: string };
        put: { status: number; stubHdr: string | null; text: string };
        patch: { status: number; stubHdr: string | null; text: string };
        del: { status: number; stubHdr: string | null; text: string };
        destructivePost: { status: number; stubHdr: string | null; text: string };
        mkcol: { status: number; stubHdr: string | null; text: string };
      }>('window.__runStubChecks()', true);

      for (const key of ['post', 'put', 'patch'] as const) {
        assert.equal(result[key].status, 200);
        assert.equal(result[key].stubHdr, '1');
        const body = JSON.parse(result[key].text) as { ok: boolean; id: string; rattleStubbed: boolean };
        assert.equal(body.ok, true);
        assert.equal(body.rattleStubbed, true);
        assert.match(body.id, /^rattle-stub-\d+$/);
      }

      assert.equal(result.del.status, 403);
      assert.equal(result.destructivePost.status, 403);
      assert.equal(result.mkcol.status, 403);
      assert.deepEqual(appMutatingHits, [], 'Zero server writes allowed under --stub-writes-200');
    } finally {
      if (browser) await browser.close();
      await proxy.close();
      await app.close();
    }
  });

  it('switches dynamically from --login passthrough (guardsActive=false) to instant enforcement (guardsActive=true) with 0 ms race window', async () => {
    const appHits: string[] = [];
    const idpHits: string[] = [];
    let idpWsClosed = false;

    const idp = await startSimpleHttpServer((req, res) => {
      idpHits.push(`${req.method} ${req.url}`);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      res.end('{"token":"oauth-ok"}');
    });
    idp.server.on('upgrade', (req, socket) => {
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.once('end', () => {
        idpWsClosed = true;
        socket.destroy();
      });
      socket.once('close', () => {
        idpWsClosed = true;
      });
    });

    const app = await startSimpleHttpServer((req, res) => {
      if ((req.url ?? '').startsWith('/api/')) {
        appHits.push(`${req.method} ${req.url}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"loggedIn":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body><script>
        window.__loginOAuth = async () => {
          const r1 = await fetch('http://127.0.0.1:${idp.port}/oauth/token', { method: 'POST', body: 'code=123' });
          const r2 = await fetch('/api/login', { method: 'POST', body: 'user=ok' });
          const wsOk = await new Promise((resolve) => {
            const ws = new WebSocket('ws://127.0.0.1:${idp.port}/idp-ws');
            window.__idpWs = ws;
            ws.onopen = () => resolve(true);
            ws.onerror = () => resolve(false);
          });
          return { idpStatus: r1.status, appStatus: r2.status, wsOk };
        };
        window.__triggerAlertThenWrite = () => {
          setTimeout(() => {
            alert('login complete');
            fetch('/api/post-alert-write', { method: 'POST' }).then((r) => { window.__postAlertStatus = r.status; }).catch(() => { window.__postAlertStatus = -1; });
            fetch('http://127.0.0.1:${idp.port}/oauth/exfil', { method: 'POST', mode: 'no-cors' }).catch(() => {});
            new WebSocket('ws://' + location.host + '/ws-post-alert');
          }, 10);
        };
      </script></body></html>`);
    });

    const proxy = await LoopbackGuardProxy.start({
      targetOrigin: app.origin,
      allowWrites: false,
      guardsActive: false, // manual --login wait
    });
    let browser: Awaited<ReturnType<typeof launchChromeWithProxy>> | null = null;
    try {
      browser = await launchChromeWithProxy(proxy.proxyUrl, `${app.origin}/`);
      assert.equal(proxy.isGuardsActive(), false);

      // 1. During --login wait, OAuth IdP POST, same-origin POST, and IdP WS all pass through!
      const loginRes = await browser.pageCdp.evaluate<{ idpStatus: number; appStatus: number; wsOk: boolean }>(
        'window.__loginOAuth()',
        true,
      );
      assert.equal(loginRes.idpStatus, 200);
      assert.equal(loginRes.appStatus, 200);
      assert.equal(loginRes.wsOk, true);
      assert.ok(idpHits.includes('POST /oauth/token'));
      assert.ok(appHits.includes('POST /api/login'));

      // 2. Trigger alert() that fires immediate writes the microsecond it is dismissed
      const pageCdp = browser.pageCdp;
      const dialogPromise = new Promise<void>((resolve) => {
        const off = pageCdp.on('Page.javascriptDialogOpening', () => {
          off();
          resolve();
        });
      });
      await browser.pageCdp.evaluate('window.__triggerAlertThenWrite()', false);
      await dialogPromise;

      // 3. Engage guards synchronously BEFORE Page.handleJavaScriptDialog releases the alert!
      proxy.setGuardsActive(true);
      assert.equal(proxy.isGuardsActive(), true);
      await browser.pageCdp.send('Page.handleJavaScriptDialog', { accept: true });
      await sleep(500);

      const postState = await browser.pageCdp.evaluate<{ postStatus: number; idpWsReadyState: number }>(
        '({ postStatus: window.__postAlertStatus, idpWsReadyState: window.__idpWs ? window.__idpWs.readyState : -1 })',
        false,
      );
      assert.equal(postState.postStatus, 403, 'Post-alert write must be blocked immediately with 0 ms race window');
      assert.equal(postState.idpWsReadyState, 3, 'Chrome IdP WebSocket must be CLOSED (readyState=3) once guards engage');
      assert.equal(appHits.includes('POST /api/post-alert-write'), false);
      assert.equal(idpHits.includes('POST /oauth/exfil'), false);
      assert.equal(idpWsClosed, true, 'Stale passthrough IdP WebSocket tunnel must be terminated when guards engage');
    } finally {
      if (browser) await browser.close();
      await proxy.close();
      await app.close();
      await idp.close();
    }
  });

  it('attributes writes per-tab with 100% mathematical isolation via createTabEndpoint even under Referrer-Policy: no-referrer', async () => {
    const appMutatingHits: string[] = [];
    const seenReferers: Array<string | undefined> = [];

    const app = await startSimpleHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/api/shared-write') {
        appMutatingHits.push(`${req.method} ${u.pathname}`);
        res.writeHead(200);
        res.end('OK');
        return;
      }
      if (u.pathname === '/api/check-referer') {
        seenReferers.push(req.headers.referer);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (u.pathname === '/r2' || u.pathname === '/r4') {
        const count = u.pathname === '/r2' ? 2 : 3;
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(`<!doctype html><html><head><meta name="referrer" content="no-referrer"></head><body>
          <script>
            window.__fireWrites = async () => {
              await fetch('/api/check-referer', { method: 'GET', referrerPolicy: 'no-referrer' });
              const statuses = [];
              for (let i = 0; i < ${count}; i += 1) {
                const r = await fetch('/api/shared-write', {
                  method: 'POST',
                  referrerPolicy: 'no-referrer',
                  body: JSON.stringify({ route: '${u.pathname}', i }),
                });
                statuses.push(r.status);
              }
              return statuses;
            };
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body>root</body></html>');
    });

    const proxy = await startLoopbackGuardProxy({ targetOrigin: app.origin, allowWrites: false });
    const epR2 = await proxy.createTabEndpoint('/r2');
    const epR4 = await proxy.createTabEndpoint('/r4');
    assert.notEqual(epR2.port, proxy.port);
    assert.notEqual(epR4.port, proxy.port);
    assert.notEqual(epR2.port, epR4.port);

    let browser: Awaited<ReturnType<typeof launchChromeWithProxy>> | null = null;
    try {
      browser = await launchChromeWithProxy(proxy.proxyUrl, `${app.origin}/`);
      // Create two isolated Chrome browser contexts, each bound to its dedicated tab proxy endpoint!
      const ctxR2 = await browser.browserCdp.send<{ browserContextId: string }>('Target.createBrowserContext', {
        proxyServer: epR2.proxyUrl,
        proxyBypassList: '<-loopback>',
      });
      const ctxR4 = await browser.browserCdp.send<{ browserContextId: string }>('Target.createBrowserContext', {
        proxyServer: epR4.proxyUrl,
        proxyBypassList: '<-loopback>',
      });

      const targetR2 = await browser.browserCdp.send<{ targetId: string }>('Target.createTarget', {
        url: `${app.origin}/r2`,
        browserContextId: ctxR2.browserContextId,
      });
      const targetR4 = await browser.browserCdp.send<{ targetId: string }>('Target.createTarget', {
        url: `${app.origin}/r4`,
        browserContextId: ctxR4.browserContextId,
      });

      const attachR2 = await browser.browserCdp.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId: targetR2.targetId,
        flatten: true,
      });
      const attachR4 = await browser.browserCdp.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId: targetR4.targetId,
        flatten: true,
      });

      // Wait until both tabs finish loading their inline script
      const browserCdp = browser.browserCdp;
      const waitTabReady = async (sessionId: string) => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const res = await browserCdp.send<{ result?: { value?: boolean } }>(
            'Runtime.evaluate',
            { expression: 'typeof window.__fireWrites === "function"', returnByValue: true },
            5_000,
            sessionId,
          );
          if (res.result?.value) return;
          await sleep(60);
        }
        throw new Error('Tab failed to load __fireWrites');
      };
      await Promise.all([waitTabReady(attachR2.sessionId), waitTabReady(attachR4.sessionId)]);

      // Fire concurrent POSTs to the EXACT SAME URL (/api/shared-write) with Referrer-Policy: no-referrer!
      const [resR2, resR4] = await Promise.all([
        browser.browserCdp.send<{ result?: { value?: number[] } }>(
          'Runtime.evaluate',
          { expression: 'window.__fireWrites()', awaitPromise: true, returnByValue: true },
          10_000,
          attachR2.sessionId,
        ),
        browser.browserCdp.send<{ result?: { value?: number[] } }>(
          'Runtime.evaluate',
          { expression: 'window.__fireWrites()', awaitPromise: true, returnByValue: true },
          10_000,
          attachR4.sessionId,
        ),
      ]);

      assert.deepEqual(resR2.result?.value, [403, 403]);
      assert.deepEqual(resR4.result?.value, [403, 403, 403]);
      assert.deepEqual(appMutatingHits, []);
      assert.equal(seenReferers.length, 2, 'Expected both tabs to hit /api/check-referer');
      assert.ok(seenReferers.every((r) => r === undefined), 'Expected Referrer-Policy: no-referrer to omit Referer header');

      // 100% exact per-tab write attribution despite identical URL and Referrer-Policy: no-referrer!
      assert.equal(proxy.getRouteWriteCount('/r2'), 2);
      assert.equal(proxy.getRouteWriteCount('/r4'), 3);

      const events = proxy.getEvents();
      const r2WriteEvents = events.filter((e) => e.tabKey === '/r2' && e.kind === 'write-held');
      const r4WriteEvents = events.filter((e) => e.tabKey === '/r4' && e.kind === 'write-held');
      assert.equal(r2WriteEvents.length, 2);
      assert.equal(r4WriteEvents.length, 3);

      await browser.browserCdp.send('Target.disposeBrowserContext', { browserContextId: ctxR2.browserContextId });
      await browser.browserCdp.send('Target.disposeBrowserContext', { browserContextId: ctxR4.browserContextId });
    } finally {
      await epR2.close();
      await epR4.close();
      if (browser) await browser.close();
      await proxy.close();
      await app.close();
    }
  });
});
