import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverBrowserBinary, removeBrowserProfile, terminateBrowserProcess } from '../browser.js';
import { CdpClient, sleep } from '../cdp.js';
import { parseCliArgs } from '../cli.js';
import { detectHydrationMismatchText } from '../detectors.js';
import { runRattle } from '../engine.js';
import { shellQuote } from '../guards.js';
import { computeRecheckSummary, DEFAULT_LAST_STATE_PATH, findingRecheckKey } from '../recheck-state.js';
import type { Finding, RattleOptions, ViewportSpec } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliBinPath = path.resolve(__dirname, '..', 'cli.js');

const DESKTOP_ONLY: ViewportSpec[] = [{ name: 'desktop-1280', width: 1280, height: 800, isMobile: false }];

const BASE_CSS = `<style>body{font:16px system-ui,-apple-system,sans-serif;padding:24px;margin:0;color:#0f172a;background:#fff}button,.cta-btn{display:inline-block;padding:8px 14px;margin:6px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;cursor:pointer}[hidden]{display:none!important}</style>`;

const wrapHtml = (title: string, body: string, head = BASE_CSS): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${head}</head><body>${body}</body></html>`;

function makeRunOptions(url: string, overrides: Partial<RattleOptions> = {}): RattleOptions {
  return {
    url,
    headless: true,
    persona: 'raccoon',
    durationSec: 14,
    timeoutSec: 45,
    viewports: DESKTOP_ONLY,
    seed: 424242,
    loginWait: false,
    incognito: false,
    allowWrites: false,
    stubWrites200: false,
    allowDestructive: false,
    allowRemote: false,
    skipDoubleClick: false,
    openReport: false,
    promptMode: false,
    jsonMode: true,
    ciMode: false,
    noColor: true,
    captureScreenshots: false,
    ...overrides,
  };
}

function getLinuxChromeArgs(): string[] {
  if (process.platform !== 'linux') return [];
  const args = ['--disable-dev-shm-usage'];
  const forceNoSandbox =
    process.env.RATTLE_NO_SANDBOX === '1' || process.env.RATTLE_NO_SANDBOX === 'true';
  if (forceNoSandbox || (process.getuid && process.getuid() === 0)) {
    args.push('--no-sandbox');
  }
  return args;
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => void,
): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    handler(req, res, u);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test HTTP server');
  }
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    base,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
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

async function waitForPageTargetWs(port: number, expectedPrefix: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let wsUrl = '';
  while (Date.now() < deadline && !wsUrl) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
        const target = list.find(
          (t) => t.type === 'page' && t.webSocketDebuggerUrl && (t.url || '').startsWith(expectedPrefix),
        );
        if (target?.webSocketDebuggerUrl) {
          wsUrl = target.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // Chrome still booting
    }
    await sleep(100);
  }
  if (!wsUrl) {
    throw new Error(`Timed out waiting for Chrome page target at ${expectedPrefix} on port ${port}`);
  }
  // Wait for the renderer to actually commit the document (on Windows CI, /json/list exposes
  // the target URL before the renderer flips location.href away from about:blank).
  const probe = new CdpClient();
  try {
    await probe.connect(wsUrl, Math.max(2_000, deadline - Date.now()));
    while (Date.now() < deadline) {
      const state = await probe
        .evaluate<{ href: string; readyState: string }>(
          '({ href: location.href, readyState: document.readyState })',
          false,
        )
        .catch(() => null);
      if (state && state.href.startsWith(expectedPrefix) && state.readyState !== 'loading') {
        return wsUrl;
      }
      await sleep(80);
    }
  } finally {
    probe.close();
  }
  throw new Error(`Timed out waiting for Chrome renderer to commit ${expectedPrefix} on port ${port}`);
}

// ============================================================================
// 1. CLI Flag Parsing for v0.2 Flags
// ============================================================================
describe('v0.2 CLI flag parsing (--crawl, --stub-writes-200, --only-failed, --record-gif, --mcp)', () => {
  it('parses --crawl with default, space-separated, and equals syntax and rejects out-of-range values', () => {
    const def = parseCliArgs(['http://localhost:3000', '--crawl']);
    assert.equal(def.action, 'run');
    assert.equal(def.options?.crawlMaxRoutes, 5);

    const space = parseCliArgs(['http://localhost:3000', '--crawl', '8']);
    assert.equal(space.options?.crawlMaxRoutes, 8);

    const eq = parseCliArgs(['http://localhost:3000', '--crawl=12']);
    assert.equal(eq.options?.crawlMaxRoutes, 12);

    const followedByFlag = parseCliArgs(['http://localhost:3000', '--crawl', '--headless']);
    assert.equal(followedByFlag.options?.crawlMaxRoutes, 5);
    assert.equal(followedByFlag.options?.headless, true);

    for (const bad of ['0', '26', '-1', 'abc', '1.5', '']) {
      assert.throws(() => parseCliArgs(['http://localhost:3000', `--crawl=${bad}`]), /--crawl/);
    }
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--crawl', '0']), /--crawl/);
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--crawl', '26']), /--crawl/);
  });

  it('parses --stub-writes-200 and rejects conflicts with --allow-writes and --allow-destructive', () => {
    const ok = parseCliArgs(['http://localhost:3000', '--stub-writes-200']);
    assert.equal(ok.action, 'run');
    assert.equal(ok.options?.stubWrites200, true);
    assert.equal(ok.options?.allowWrites, false);
    assert.equal(ok.options?.allowDestructive, false);

    assert.throws(
      () => parseCliArgs(['http://localhost:3000', '--stub-writes-200', '--allow-writes']),
      /--stub-writes-200/,
    );
    assert.throws(
      () => parseCliArgs(['http://localhost:3000', '--stub-writes-200', '--allow-destructive']),
      /--stub-writes-200/,
    );
  });

  it('parses --only-failed (default & custom paths), manages saveStatePath, and parses --record-gif & --mcp', () => {
    const normal = parseCliArgs(['http://localhost:3000']);
    assert.equal(normal.options?.onlyFailedFrom, undefined);
    assert.equal(normal.options?.saveStatePath, DEFAULT_LAST_STATE_PATH);

    const defRecheck = parseCliArgs(['http://localhost:3000', '--only-failed']);
    assert.equal(defRecheck.options?.onlyFailedFrom, DEFAULT_LAST_STATE_PATH);
    assert.equal(defRecheck.options?.saveStatePath, undefined);

    const beforeUrl = parseCliArgs(['--only-failed', 'http://localhost:3000']);
    assert.equal(beforeUrl.options?.onlyFailedFrom, DEFAULT_LAST_STATE_PATH);
    assert.equal(beforeUrl.options?.url, 'http://localhost:3000/');

    const customSpace = parseCliArgs(['http://localhost:3000', '--only-failed', './prev-report.json']);
    assert.equal(customSpace.options?.onlyFailedFrom, './prev-report.json');
    assert.equal(customSpace.options?.saveStatePath, undefined);

    const customEq = parseCliArgs(['http://localhost:3000', '--only-failed=./prev-report.json']);
    assert.equal(customEq.options?.onlyFailedFrom, './prev-report.json');
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--only-failed=']), /--only-failed/);

    const gifSpace = parseCliArgs(['http://localhost:3000', '--record-gif', './out.gif']);
    assert.equal(gifSpace.options?.recordGifPath, './out.gif');
    const gifEq = parseCliArgs(['http://localhost:3000', '--record-gif=./out.gif']);
    assert.equal(gifEq.options?.recordGifPath, './out.gif');
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--record-gif', '--ci']), /--record-gif/);

    const mcpRes = parseCliArgs(['--mcp']);
    assert.equal(mcpRes.action, 'mcp');
    assert.equal(mcpRes.options, undefined);
  });
});

// ============================================================================
// 2. Open Shadow DOM (Nested Roots, Working vs Dead, Broken Img, Clean Teardown)
// ============================================================================
describe('v0.2 Open Shadow DOM traversal & teardown hygiene', () => {
  it('audits nested open shadow roots, catches dead shadow buttons & broken shadow images, and strips all rattle attrs on teardown', async () => {
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname === '/missing-shadow.png') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Nested Shadow DOM',
          `<main>
            <h1>Web Component Console</h1>
            <x-outer id="outer-host"></x-outer>
          </main>
          <script>
            class XInner extends HTMLElement {
              constructor() {
                super();
                const sr = this.attachShadow({ mode: 'open' });
                sr.innerHTML = \`
                  <style>button{padding:8px 12px;margin:4px;cursor:pointer}</style>
                  <button id="inner-ok" type="button">Sync Nested</button>
                  <button id="inner-dead" type="button">Export Nested</button>
                  <img id="shadow-broken-img" src="/missing-shadow.png" alt="Broken Shadow Icon" width="48" height="32" />
                  <p id="inner-status">idle</p>
                \`;
                sr.getElementById('inner-ok').addEventListener('click', () => {
                  sr.getElementById('inner-status').textContent = 'nested-synced';
                });
              }
            }
            class XOuter extends HTMLElement {
              constructor() {
                super();
                const sr = this.attachShadow({ mode: 'open' });
                sr.innerHTML = \`
                  <style>button{padding:8px 12px;margin:4px;cursor:pointer}</style>
                  <button id="outer-ok" type="button">Toggle Outer</button>
                  <span id="outer-status">off</span>
                  <x-inner id="inner-host"></x-inner>
                \`;
                sr.getElementById('outer-ok').addEventListener('click', () => {
                  const s = sr.getElementById('outer-status');
                  s.textContent = s.textContent === 'off' ? 'on' : 'off';
                });
              }
            }
            customElements.define('x-inner', XInner);
            customElements.define('x-outer', XOuter);
          </script>`,
        ),
      );
    });

    const port = await getUnusedPort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-shadow-attach-'));
    const { executablePath } = discoverBrowserBinary();
    const targetUrl = `${srv.base}/shadow`;
    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1280,800',
        ...getLinuxChromeArgs(),
        targetUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      const wsUrl = await waitForPageTargetWs(port, targetUrl);
      await sleep(300);

      const report = await runRattle(
        makeRunOptions(targetUrl, {
          attachPort: port,
          durationSec: 12,
        }),
      );

      assert.equal(report.coverage.status, 'complete');

      const deadBtns = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON');
      assert.equal(deadBtns.length, 1, `Expected exactly 1 dead shadow button, got: ${JSON.stringify(deadBtns)}`);
      assert.ok(
        deadBtns[0]!.selector?.includes('>>>') && deadBtns[0]!.selector?.includes('#inner-dead'),
        `Expected shadow-piercing selector containing #inner-dead, got "${deadBtns[0]!.selector}"`,
      );
      assert.ok(
        !deadBtns.some((f) => f.selector?.includes('#outer-ok') || f.selector?.includes('#inner-ok')),
        'Working shadow buttons must not be flagged as dead',
      );

      const brokenAssets = report.findings.filter((f) => f.kind === 'BROKEN_ASSET');
      assert.ok(
        brokenAssets.some((f) => f.selector?.includes('>>>') && f.selector?.includes('#shadow-broken-img')),
        `Expected shadow BROKEN_ASSET for #shadow-broken-img, got: ${JSON.stringify(brokenAssets)}`,
      );

      // Verify teardown removed every data-vodr-rattle-* attribute in light DOM + nested open shadow roots
      const inspectCdp = new CdpClient();
      await inspectCdp.connect(wsUrl, 5_000);
      try {
        const leftover = await inspectCdp.evaluate<{
          rattleAttrs: string[];
          hasProbe: boolean;
          hasSourceMap: boolean;
          hasOverlay: boolean;
          hasWsGuard: boolean;
        }>(
          `(() => {
            const rattleAttrs = [];
            function scan(root) {
              const stack = [root];
              while (stack.length > 0) {
                const el = stack.pop();
                if (!el || el.nodeType !== 1) continue;
                for (const a of Array.from(el.attributes || [])) {
                  if (a.name.startsWith('data-vodr-rattle')) {
                    rattleAttrs.push(el.tagName.toLowerCase() + '#' + (el.id || '') + '[' + a.name + ']');
                  }
                }
                for (const c of Array.from(el.children || [])) stack.push(c);
                if (el.shadowRoot) {
                  for (const sc of Array.from(el.shadowRoot.children || [])) stack.push(sc);
                }
              }
            }
            scan(document.documentElement);
            return {
              rattleAttrs,
              hasProbe: Boolean(window.__vodrRattleProbe),
              hasSourceMap: Boolean(window.__vodrRattleSourceMap),
              hasOverlay: Boolean(window.__vodrRattleOverlay),
              hasWsGuard: Boolean(window.__vodrRattleWsGuard),
            };
          })()`,
          false,
        );
        assert.deepEqual(leftover.rattleAttrs, [], `Leftover rattle attributes after teardown: ${leftover.rattleAttrs.join(', ')}`);
        assert.equal(leftover.hasProbe, false, '__vodrRattleProbe should be cleaned up');
        assert.equal(leftover.hasSourceMap, false, '__vodrRattleSourceMap should be cleaned up');
        assert.equal(leftover.hasOverlay, false, '__vodrRattleOverlay should be cleaned up');
        assert.equal(leftover.hasWsGuard, false, '__vodrRattleWsGuard should be restored and cleaned up');
      } finally {
        inspectCdp.close();
      }
    } finally {
      try {
        await terminateBrowserProcess(chrome);
        await removeBrowserProfile(profileDir);
      } finally {
        await srv.close();
      }
    }
  });
});

// ============================================================================
// 3. HYDRATION_MISMATCH Detection (React / Next / Vue / Svelte + Benign Neg)
// ============================================================================
describe('v0.2 HYDRATION_MISMATCH detection', () => {
  it('classifies React, Next.js, Vue, and Svelte hydration errors while ignoring benign hydration logs', () => {
    assert.equal(
      detectHydrationMismatchText('Hydration failed because the initial UI does not match what was rendered on the server.'),
      'React hydration mismatch',
    );
    assert.equal(
      detectHydrationMismatchText(
        'Hydration failed because the server rendered HTML didn\'t match the client. See https://nextjs.org/docs/messages/react-hydration-error',
      ),
      'Next.js hydration mismatch',
    );
    assert.equal(
      detectHydrationMismatchText('[Vue warn]: Hydration node mismatch: client vnode does not match SSR'),
      'Vue hydration mismatch',
    );
    assert.equal(
      detectHydrationMismatchText('[svelte] hydration_mismatch while hydrating <Counter>'),
      'Svelte hydration mismatch',
    );
    assert.equal(detectHydrationMismatchText('Hydration tracker: 8 glasses logged today'), null);
    assert.equal(detectHydrationMismatchText('Daily water hydration goal reached (100%)'), null);
    assert.equal(detectHydrationMismatchText(''), null);
  });

  it('flags framework hydration console errors in live Chrome and produces zero false positives on benign logs', async () => {
    const srv = await startTestServer((_req, res, u) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (u.pathname === '/hydration-pos') {
        res.end(
          wrapHtml(
            'Hydration Positives',
            `<main>
              <h1>SSR Dashboard</h1>
              <button id="ok-btn" onclick="document.getElementById('out').textContent='Clicked'">Refresh</button>
              <p id="out">Ready</p>
            </main>
            <script>
              console.error('Hydration failed because the server rendered HTML did not match the client. https://nextjs.org/docs/messages/react-hydration-error');
              console.warn('[Vue warn]: Hydration text content mismatch in <span>');
              console.error('[svelte] hydration_mismatch in Header.svelte');
              console.error('Hydration tracker: 8 glasses today');
              console.warn('Stay hydrated during workouts');
            </script>`,
          ),
        );
        return;
      }
      res.end(
        wrapHtml(
          'Hydration Benign',
          `<main>
            <h1>Hydration Tracker</h1>
            <button id="log-water" onclick="document.getElementById('cups').textContent='9 glasses'">Add Glass</button>
            <p id="cups">8 glasses</p>
          </main>
          <script>
            console.error('Hydration tracker: 8 glasses');
            console.warn('Hydration reminder: drink water soon');
            console.log('Hydration goal: 10 glasses');
          </script>`,
        ),
      );
    });

    try {
      const posReport = await runRattle(makeRunOptions(`${srv.base}/hydration-pos`, { durationSec: 10 }));
      const hydrationFindings = posReport.findings.filter((f) => f.kind === 'HYDRATION_MISMATCH');
      assert.equal(
        hydrationFindings.length,
        3,
        `Expected 3 framework hydration mismatches (Next/Vue/Svelte) and 0 benign, got: ${JSON.stringify(hydrationFindings.map((f) => f.title))}`,
      );
      const labels = hydrationFindings.map((f) => String(f.evidence.frameworkLabel || '')).sort();
      assert.deepEqual(labels, [
        'Next.js hydration mismatch',
        'Svelte hydration mismatch',
        'Vue hydration mismatch',
      ]);

      const negReport = await runRattle(makeRunOptions(`${srv.base}/hydration-neg`, { durationSec: 10 }));
      assert.equal(negReport.findings.length, 0, `Expected 0 findings on benign page, got: ${JSON.stringify(negReport.findings)}`);
      assert.equal(negReport.coverage.status, 'complete');
      assert.equal(negReport.scorecard.score, 100);
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 4. SOFT_404 Detection (Nav Link + Entry Route + Docs Negative)
// ============================================================================
describe('v0.2 SOFT_404 detection', () => {
  it('flags HTTP 200 soft-404 nav links and entry routes while passing rich docs mentioning 404', async () => {
    const srv = await startTestServer((_req, res, u) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (u.pathname === '/soft-missing') {
        res.end(
          wrapHtml(
            '404 - Page Not Found',
            `<main>
              <h1>404 - Page Not Found</h1>
              <p>We couldn't find that page. Check the URL and try again.</p>
              <button id="go-back" onclick="document.getElementById('st').textContent='Returned'">Go Home</button>
              <p id="st">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/docs-404') {
        res.end(
          wrapHtml(
            'HTTP Status Codes Guide — Handling 404 Responses',
            `<article>
              <h1>API HTTP Status Codes Reference: Handling 404 Errors</h1>
              <p>A 404 Not Found status code indicates that the origin server did not find a current representation for the requested resource or is unwilling to disclose that one exists.</p>
              <p>Well-designed single-page applications should return an actual HTTP 404 status from the edge server instead of serving an HTTP 200 shell that renders a not found banner.</p>
              <p>When documenting REST APIs, include concrete retry policies for 404, 429, and 503 responses so client SDKs distinguish permanent missing records from transient load shedding.</p>
              <p>You can inspect response headers using curl or browser DevTools to verify whether your routing layer emits the right status code.</p>
              <button id="copy-curl" onclick="document.getElementById('cp').textContent='Copied'">Copy curl snippet</button>
              <p id="cp">ready</p>
            </article>`,
          ),
        );
        return;
      }
      res.end(
        wrapHtml(
          'Soft 404 Hub',
          `<nav>
            <a id="lnk-soft404" href="/soft-missing">Old Billing Portal</a>
            <a id="lnk-docs" href="/docs-404">API 404 Status Guide</a>
          </nav>
          <button id="ping-ok" onclick="document.getElementById('out').textContent='pong'">Ping</button>
          <p id="out">ready</p>`,
        ),
      );
    });

    try {
      // 1) Nav link leading to Soft 404 vs Docs guide
      const hubReport = await runRattle(makeRunOptions(`${srv.base}/`, { durationSec: 12 }));
      const hubSoft404 = hubReport.findings.filter((f) => f.kind === 'SOFT_404');
      assert.equal(hubSoft404.length, 1, `Expected exactly 1 SOFT_404 finding, got: ${JSON.stringify(hubSoft404)}`);
      assert.equal(hubSoft404[0]!.selector, '#lnk-soft404');
      assert.equal(hubReport.findings.length, 1, `Expected 0 FP on docs link, got: ${JSON.stringify(hubReport.findings)}`);

      // 2) Entry route itself returning HTTP 200 Soft 404
      const entryReport = await runRattle(makeRunOptions(`${srv.base}/soft-missing`, { durationSec: 10 }));
      assert.ok(
        entryReport.findings.some((f) => f.kind === 'SOFT_404'),
        `Expected SOFT_404 on entry route, got: ${JSON.stringify(entryReport.findings)}`,
      );

      // 3) Entry route is rich docs mentioning 404 -> 0 SOFT_404 findings
      const docsReport = await runRattle(makeRunOptions(`${srv.base}/docs-404`, { durationSec: 10 }));
      assert.equal(
        docsReport.findings.filter((f) => f.kind === 'SOFT_404').length,
        0,
        `Docs page mentioning 404 must not trigger SOFT_404: ${JSON.stringify(docsReport.findings)}`,
      );
      assert.equal(docsReport.findings.length, 0);
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 5. KEYBOARD_INACCESSIBLE Detection
// ============================================================================
describe('v0.2 KEYBOARD_INACCESSIBLE detection', () => {
  it('flags mouse-only div and focusable-without-keydown span, passes accessible custom div, and keeps dead div as POTEMKIN_DEAD_BUTTON only', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Keyboard A11y Matrix',
          `<main>
            <div class="cta-btn" id="div-mouse-only" onclick="document.getElementById('out').textContent='mouse-only'">Mouse Only Action</div>
            <span class="cta-btn" id="span-no-key" tabindex="0" onclick="document.getElementById('out').textContent='no-key'">Focusable Without Keydown</span>
            <div class="cta-btn" id="div-kbd-ok" role="button" tabindex="0"
              onclick="document.getElementById('out').textContent='kbd-ok'"
              onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click()}">Accessible Custom Button</div>
            <div class="cta-btn" id="div-dead">Dead Custom Control</div>
            <p id="out">Idle</p>
          </main>`,
        ),
      );
    });

    try {
      const report = await runRattle(makeRunOptions(`${srv.base}/`, { durationSec: 12 }));
      assert.equal(report.coverage.status, 'complete');

      const kba = report.findings.filter((f) => f.kind === 'KEYBOARD_INACCESSIBLE');
      const dead = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON');

      assert.deepEqual(
        kba.map((f) => f.selector).sort(),
        ['#div-mouse-only', '#span-no-key'],
        `Unexpected KEYBOARD_INACCESSIBLE findings: ${JSON.stringify(kba)}`,
      );
      assert.deepEqual(
        dead.map((f) => f.selector),
        ['#div-dead'],
        `Expected only #div-dead as POTEMKIN_DEAD_BUTTON, got: ${JSON.stringify(dead)}`,
      );
      assert.equal(
        report.findings.filter((f) => f.selector === '#div-kbd-ok').length,
        0,
        'Accessible custom button must produce 0 findings',
      );
      assert.equal(
        report.findings.filter((f) => f.selector === '#div-dead').length,
        1,
        'Dead div must only emit POTEMKIN_DEAD_BUTTON, not KEYBOARD_INACCESSIBLE',
      );
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 6. Safe Reversible Preconditions (Back to top + Clear search)
// ============================================================================
describe('v0.2 Precondition runner (scroll-to-top & empty search clear)', () => {
  it('verifies floating Back to top and empty-search Clear as clicked (not unsure) while catching dead Back to top', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Preconditions Tall Page',
          `<main>
            <div class="search-box" role="search">
              <input id="q" type="search" value="" placeholder="Search docs..." />
              <button id="clear-ok" type="button" onclick="document.getElementById('q').value=''">Clear search</button>
            </div>
            <div style="height:2200px;background:linear-gradient(#f8fafc,#e2e8f0);margin-top:20px;padding:16px">
              Tall content area for scroll testing
            </div>
            <button id="top-ok" type="button" style="position:fixed;bottom:24px;right:24px;z-index:10" onclick="window.scrollTo(0, 0)">Back to top</button>
            <button id="top-dead" type="button" style="position:fixed;bottom:24px;right:160px;z-index:10">Scroll to top</button>
          </main>`,
        ),
      );
    });

    try {
      const report = await runRattle(makeRunOptions(`${srv.base}/`, { durationSec: 12 }));
      assert.equal(report.coverage.status, 'complete');

      const dead = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON');
      assert.deepEqual(
        dead.map((f) => f.selector),
        ['#top-dead'],
        `Expected ONLY #top-dead as POTEMKIN_DEAD_BUTTON, got: ${JSON.stringify(report.findings)}`,
      );
      assert.equal(report.findings.length, 1);

      const topOkDisp = report.coverage.dispositions.find((d) => d.selector === '#top-ok');
      const clearOkDisp = report.coverage.dispositions.find((d) => d.selector === '#clear-ok');
      assert.equal(topOkDisp?.status, 'clicked', `Expected #top-ok status=clicked (not unsure), got: ${JSON.stringify(topOkDisp)}`);
      assert.equal(clearOkDisp?.status, 'clicked', `Expected #clear-ok status=clicked (not unsure), got: ${JSON.stringify(clearOkDisp)}`);
    } finally {
      await srv.close();
    }
  });

  it('re-computes click coordinates after scroll-down precondition for normal-flow Back to top controls', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Preconditions Normal-Flow Back to Top',
          `<main>
            <div style="height:280px">Intro spacer above fold</div>
            <button id="top-flow-ok" type="button" onclick="window.scrollTo(0, 0)">Back to top</button>
            <div style="height:2200px">Tall body content</div>
          </main>`,
        ),
      );
    });

    try {
      const report = await runRattle(makeRunOptions(`${srv.base}/`, { durationSec: 12 }));
      assert.equal(report.coverage.status, 'complete');
      assert.equal(report.findings.length, 0);
      const topFlowDisp = report.coverage.dispositions.find((d) => d.selector === '#top-flow-ok');
      assert.equal(
        topFlowDisp?.status,
        'clicked',
        `Expected normal-flow #top-flow-ok to be clicked (not unsure) after scroll-down precondition, got: ${JSON.stringify(topFlowDisp)}`,
      );
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 7. --stub-writes-200 + writeAttempts Ledger (0 Server Hits)
// ============================================================================
describe('v0.2 --stub-writes-200 sandboxed write stubbing & writeAttempts ledger', () => {
  it('unlocks multi-step POST flows with synthetic 200 OK, catches duplicate POSTs, keeps DELETE blocked, and sends 0 mutating hits to server', async () => {
    const serverWrites: string[] = [];
    const srv = await startTestServer((req, res, u) => {
      if (u.pathname.startsWith('/api/')) {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || 'GET')) {
          serverWrites.push(`${req.method} ${u.pathname}`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Stub Writes 200',
          `<main>
            <button id="create-item" type="button" onclick="
              fetch('/api/create-item', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({name:'widget'}) })
                .then(r => r.ok ? r.json() : Promise.reject(new Error('bad')))
                .then(data => {
                  const box = document.getElementById('created-list');
                  if (!document.getElementById('card-dead')) {
                    const div = document.createElement('div');
                    div.className = 'created-card';
                    div.innerHTML = '<span>Created ' + (data.id || 'item') + '</span> <button id=\\'card-dead\\' type=\\'button\\'>Inspect Widget</button>';
                    box.appendChild(div);
                  }
                })
                .catch(() => {})
            ">Create Widget</button>
            <button id="dup-draft" type="button" onclick="fetch('/api/save-draft', { method: 'POST' }).catch(() => {})">Save Draft</button>
            <button id="sync-record" type="button" onclick="fetch('/api/items/42', { method: 'DELETE' }).catch(() => {}); document.getElementById('del-out').textContent='requested'">Sync Record</button>
            <div id="created-list"></div>
            <p id="del-out">idle</p>
          </main>`,
        ),
      );
    });

    try {
      const report = await runRattle(
        makeRunOptions(`${srv.base}/`, {
          stubWrites200: true,
          durationSec: 14,
        }),
      );

      assert.equal(serverWrites.length, 0, `Expected 0 server mutating hits, got: ${JSON.stringify(serverWrites)}`);
      assert.equal(report.stubWrites200, true);
      assert.equal(report.coverage.status, 'complete');

      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#card-dead'),
        `Expected dead button #card-dead revealed by stubbed POST, got: ${JSON.stringify(report.findings)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'DOUBLE_CLICK_DUPLICATE_POST' && f.selector === '#dup-draft'),
        `Expected DOUBLE_CLICK_DUPLICATE_POST on #dup-draft under --stub-writes-200, got: ${JSON.stringify(report.findings)}`,
      );

      const attempts = report.writeAttempts ?? [];
      assert.ok(
        attempts.some((a) => a.method === 'POST' && a.path === '/api/create-item' && a.disposition === 'stubbed-200'),
        `Expected stubbed-200 ledger entry for POST /api/create-item, got: ${JSON.stringify(attempts)}`,
      );
      assert.ok(
        attempts.some((a) => a.method === 'POST' && a.path === '/api/save-draft' && a.disposition === 'stubbed-200'),
        `Expected stubbed-200 ledger entry for POST /api/save-draft, got: ${JSON.stringify(attempts)}`,
      );
      assert.ok(
        attempts.some((a) => a.method === 'DELETE' && a.path === '/api/items/42' && a.disposition === 'held'),
        `Expected HTTP DELETE to remain held (never stubbed-200), got: ${JSON.stringify(attempts)}`,
      );
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 8. Multi-Route --crawl (Path + #/Hash, Destructive Skip, Route Tags, Coverage, Timeout)
// ============================================================================
describe('v0.2 Multi-route --crawl mode', () => {
  it('crawls path + #/hash routes, skips destructive links, tags findings with route, aggregates incomplete coverage, and enforces --timeout', async () => {
    let destructiveHits = 0;
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname === '/crawl/delete-org') {
        destructiveHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(wrapHtml('Deleted', '<h1>Org deleted</h1>'));
        return;
      }
      if (u.pathname === '/crawl/billing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Billing',
            `<main>
              <h1>Billing</h1>
              <button id="bill-ok" onclick="document.getElementById('bo').textContent='ok'">View Plan</button>
              <button id="bill-dead">Download Receipt</button>
              <p id="bo">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/crawl/settings') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Settings',
            `<main>
              <h1>Settings</h1>
              <button id="set-ok" onclick="document.getElementById('so').textContent='saved'">Toggle Alerts</button>
              <button id="set-dead">Rotate Webhook</button>
              <p id="so">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/crawl') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Crawl Root',
            `<nav>
              <a href="/crawl/billing">Billing</a>
              <a href="/crawl/settings">Settings</a>
              <a href="/crawl#/reports">Reports</a>
              <a href="/crawl/delete-org">Delete Organization</a>
              <a href="https://example.com/docs">External Docs</a>
            </nav>
            <div id="view"></div>
            <script>
              function render() {
                if (location.hash === '#/reports') {
                  document.getElementById('view').innerHTML =
                    '<h1>Reports</h1><button id="rep-ok" onclick="document.getElementById(\\'ro\\').textContent=\\'refreshed\\'">Refresh Reports</button><button id="rep-dead">Export CSV</button><p id="ro">idle</p>';
                } else {
                  document.getElementById('view').innerHTML =
                    '<h1>Home</h1><button id="home-ok" onclick="document.getElementById(\\'ho\\').textContent=\\'ready\\'">Check Status</button><p id="ho">idle</p>';
                }
              }
              render();
              addEventListener('hashchange', render);
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/inc-root') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Incomplete Crawl Root',
            `<nav><a href="/inc-static">Static Status</a></nav>
            <button id="inc-ok" onclick="document.getElementById('io').textContent='ok'">Ping</button>
            <p id="io">idle</p>`,
          ),
        );
        return;
      }
      if (u.pathname === '/inc-static') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(wrapHtml('Static', '<main><h1>All Systems Operational</h1><p>Zero interactive controls here.</p></main>'));
        return;
      }
      if (u.pathname === '/inc-blocked-root') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Blocked Crawl Root',
            `<nav><a href="/inc-blocked">Blocked Page</a></nav>
            <button id="blk-root-ok" onclick="document.getElementById('bro').textContent='ok'">Ping</button>
            <p id="bro">idle</p>`,
          ),
        );
        return;
      }
      if (u.pathname === '/inc-blocked') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Occluded Route',
            `<main style="position:relative">
              <button id="occ-btn" type="button" style="position:fixed;top:40px;left:40px;width:160px;height:48px;z-index:1">Blocked Action</button>
              <div id="occ-shield" style="position:fixed;top:30px;left:30px;width:200px;height:80px;background:rgba(15,23,42,0.5);z-index:50">Shield</div>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/slow-root') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Slow Root',
            `<nav><a href="/slow-next">Slow Page</a></nav>
            <button id="s-ok" onclick="document.getElementById('so').textContent='ok'">Ping</button>
            <p id="so">idle</p>`,
          ),
        );
        return;
      }
      if (u.pathname === '/slow-next') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(wrapHtml('Slow Next', '<button id="sn">Next</button>'));
          }
        }, 6_000);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    try {
      // Part A: Path + #/hash crawl with destructive skip + route tagging
      const report = await runRattle(
        makeRunOptions(`${srv.base}/crawl`, {
          crawlMaxRoutes: 5,
          durationSec: 22,
          timeoutSec: 60,
        }),
      );

      assert.equal(destructiveHits, 0, 'Destructive /crawl/delete-org route must never be visited');
      assert.ok(report.routesAudited, 'Expected routesAudited summary in crawl report');
      const auditedRoutes = report.routesAudited.map((r) => r.route);
      assert.equal(auditedRoutes.length, 4, `Expected 4 crawled routes, got: ${JSON.stringify(auditedRoutes)}`);
      assert.ok(auditedRoutes.includes('/crawl'), `Missing /crawl in ${JSON.stringify(auditedRoutes)}`);
      assert.ok(auditedRoutes.includes('/crawl/billing'), `Missing /crawl/billing in ${JSON.stringify(auditedRoutes)}`);
      assert.ok(auditedRoutes.includes('/crawl/settings'), `Missing /crawl/settings in ${JSON.stringify(auditedRoutes)}`);
      assert.ok(auditedRoutes.includes('/crawl#/reports'), `Missing /crawl#/reports in ${JSON.stringify(auditedRoutes)}`);
      assert.equal(report.coverage.status, 'complete');

      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#bill-dead' && f.route === '/crawl/billing'),
        `Expected #bill-dead tagged with route /crawl/billing, got: ${JSON.stringify(report.findings)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#set-dead' && f.route === '/crawl/settings'),
        `Expected #set-dead tagged with route /crawl/settings, got: ${JSON.stringify(report.findings)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#rep-dead' && f.route === '/crawl#/reports'),
        `Expected #rep-dead tagged with route /crawl#/reports, got: ${JSON.stringify(report.findings)}`,
      );

      // Part B1 (Life R2-7): Static 0-control route alongside an interactive route stays complete (no contradictory blocked-controls with 0 blocked!)
      const staticCrawlReport = await runRattle(
        makeRunOptions(`${srv.base}/inc-root`, {
          crawlMaxRoutes: 2,
          durationSec: 16,
          timeoutSec: 45,
        }),
      );
      assert.equal(staticCrawlReport.routesAudited?.length, 2);
      assert.equal(staticCrawlReport.routesAudited?.[0]?.coverageStatus, 'complete');
      assert.equal(staticCrawlReport.routesAudited?.[1]?.clicksExecuted, 0);
      assert.equal(staticCrawlReport.coverage.status, 'complete');
      assert.equal(staticCrawlReport.coverage.incompleteReason, undefined);
      assert.equal(staticCrawlReport.coverage.blockedControls.length, 0);
      assert.equal(staticCrawlReport.scorecard.score, 100);

      // Part B2: Crawled route with an occluded button MUST make the crawl incomplete (blocked-controls, score: null)
      const blockedCrawlReport = await runRattle(
        makeRunOptions(`${srv.base}/inc-blocked-root`, {
          crawlMaxRoutes: 2,
          durationSec: 16,
          timeoutSec: 45,
        }),
      );
      assert.equal(blockedCrawlReport.routesAudited?.length, 2);
      assert.equal(blockedCrawlReport.routesAudited?.[0]?.coverageStatus, 'complete');
      assert.equal(blockedCrawlReport.routesAudited?.[1]?.coverageStatus, 'incomplete');
      assert.equal(blockedCrawlReport.coverage.status, 'incomplete');
      assert.equal(blockedCrawlReport.coverage.incompleteReason, 'blocked-controls');
      assert.ok(blockedCrawlReport.coverage.blockedControls.some((b) => b.selector === '#occ-btn'));
      assert.equal(blockedCrawlReport.scorecard.score, null, 'Overall score must be null when any crawled route has blocked controls');

      // Part C: Hard --timeout enforcement during crawl
      await assert.rejects(
        () =>
          runRattle(
            makeRunOptions(`${srv.base}/slow-root`, {
              crawlMaxRoutes: 2,
              durationSec: 15,
              timeoutSec: 2,
            }),
          ),
        /Rattle hard timeout/,
      );
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 9. Fast --only-failed Recheck (Fixed / Still Failing / New + Validation Errors)
// ============================================================================
describe('v0.2 Fast --only-failed recheck', () => {
  it('computes fixed, stillFailing, and newFindings accurately and rejects missing files or mismatched origins', async () => {
    const srv = await startTestServer((_req, res, u) => {
      const fixed = u.searchParams.get('fixed') === '1';
      const newErr = u.searchParams.get('newErr') === '1';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Recheck Target',
          `<main>
            <button id="ok-always" onclick="document.getElementById('out').textContent='ok'">Always Works</button>
            <button id="b1"${fixed ? ` onclick="document.getElementById('out').textContent='b1-fixed'"` : ''}>Export CSV</button>
            <button id="b2">Sync CRM</button>
            <p id="out">Idle</p>
            ${newErr ? `<script>console.error('Hydration failed because the initial UI does not match what was rendered on the server.');</script>` : ''}
          </main>`,
        ),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-recheck-test-'));
    try {
      const savedReportPath = path.join(tmpDir, 'step1-report.json');

      // Step 1: initial run catches both #b1 and #b2
      const step1 = await runRattle(makeRunOptions(`${srv.base}/recheck?fixed=0`, { durationSec: 12 }));
      assert.deepEqual(
        step1.findings.map((f) => f.selector).sort(),
        ['#b1', '#b2'],
      );
      fs.writeFileSync(savedReportPath, JSON.stringify(step1, null, 2), 'utf8');

      // Step 2: #b1 fixed, #b2 still dead, 0 new findings
      const step2 = await runRattle(
        makeRunOptions(`${srv.base}/recheck?fixed=1`, {
          onlyFailedFrom: savedReportPath,
          durationSec: 12,
        }),
      );
      assert.ok(step2.recheckSummary, 'Expected recheckSummary on --only-failed run');
      assert.equal(step2.recheckSummary.previousFindingsCount, 2);
      assert.equal(step2.recheckSummary.fixedCount, 1);
      assert.equal(step2.recheckSummary.stillFailingCount, 1);
      assert.equal(step2.recheckSummary.newFindingsCount, 0);
      assert.equal(step2.recheckSummary.fixed[0]?.selector, '#b1');
      assert.equal(step2.recheckSummary.stillFailing[0]?.selector, '#b2');

      // Step 3: #b1 fixed, #b2 still dead, PLUS 1 new finding (hydration mismatch)
      const step3 = await runRattle(
        makeRunOptions(`${srv.base}/recheck?fixed=1&newErr=1`, {
          onlyFailedFrom: savedReportPath,
          durationSec: 12,
        }),
      );
      assert.equal(step3.recheckSummary?.fixedCount, 1);
      assert.equal(step3.recheckSummary?.stillFailingCount, 1);
      assert.equal(step3.recheckSummary?.newFindingsCount, 1);
      assert.equal(step3.recheckSummary?.newFindings[0]?.kind, 'HYDRATION_MISMATCH');

      // Step 4: reject missing state file
      await assert.rejects(
        () =>
          runRattle(
            makeRunOptions(`${srv.base}/recheck?fixed=1`, {
              onlyFailedFrom: path.join(tmpDir, 'does-not-exist.json'),
            }),
          ),
        /not found/i,
      );

      // Step 5: reject mismatched origin
      const wrongOriginPath = path.join(tmpDir, 'wrong-origin.json');
      fs.writeFileSync(
        wrongOriginPath,
        JSON.stringify({ ...step1, origin: 'http://127.0.0.1:65432' }, null, 2),
        'utf8',
      );
      await assert.rejects(
        () =>
          runRattle(
            makeRunOptions(`${srv.base}/recheck?fixed=1`, {
              onlyFailedFrom: wrongOriginPath,
            }),
          ),
        /does not match target origin/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await srv.close();
    }
  });
});

// ============================================================================
// 10. End-to-End --record-gif via runRattle + `vodr-rattle --mcp` CLI Dispatch
// ============================================================================
describe('v0.2 --record-gif end-to-end & vodr-rattle --mcp CLI dispatch', () => {
  it('records a valid GIF89a file via runRattle recordGifPath', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'GIF Recording Target',
          `<main>
            <h1>Live Chaos</h1>
            <button id="step1" onclick="document.getElementById('box').style.background='#2563eb';document.getElementById('box').textContent='Blue'">Paint Blue</button>
            <button id="step2" onclick="document.getElementById('box').style.background='#16a34a';document.getElementById('box').textContent='Green'">Paint Green</button>
            <div id="box" style="width:240px;height:120px;margin-top:16px;background:#e2e8f0;padding:16px">Initial</div>
          </main>`,
        ),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-gif-e2e-'));
    const gifTarget = path.join(tmpDir, 'chaos-replay.gif');
    try {
      const report = await runRattle(
        makeRunOptions(`${srv.base}/`, {
          recordGifPath: gifTarget,
          durationSec: 10,
        }),
      );

      assert.equal(report.gifPath, path.resolve(gifTarget));
      assert.ok(typeof report.gifFrames === 'number' && report.gifFrames > 0, `Expected gifFrames > 0, got ${report.gifFrames}`);
      assert.ok(fs.existsSync(report.gifPath!), 'Expected GIF file to exist on disk');

      const bytes = fs.readFileSync(report.gifPath!);
      assert.ok(bytes.length > 64, `Expected non-trivial GIF bytes, got ${bytes.length}`);
      assert.equal(bytes.subarray(0, 6).toString('ascii'), 'GIF89a', 'GIF file must begin with GIF89a header');
      assert.equal(bytes[bytes.length - 1], 0x3b, 'GIF file must terminate with 0x3B trailer byte');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await srv.close();
    }
  });

  it('dispatches vodr-rattle --mcp to the JSON-RPC 2.0 stdio MCP server and exposes all 4 tools', async () => {
    const child = spawn(process.execPath, [cliBinPath, '--mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    let stdoutBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        }
        nl = stdoutBuf.indexOf('\n');
      }
    });

    const waitForResponses = async (count: number, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (responses.length < count && Date.now() < deadline) {
        await sleep(30);
      }
      assert.ok(responses.length >= count, `Expected ${count} JSON-RPC responses, got ${responses.length}`);
    };

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }) + '\n',
      );
      await waitForResponses(1);
      const initRes = responses[0]!;
      assert.equal(initRes.id, 1);
      assert.ok(initRes.result && typeof initRes.result === 'object');
      const serverInfo = (initRes.result as { serverInfo?: { name?: string } }).serverInfo;
      assert.equal(serverInfo?.name, 'vodr-rattle');

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      await waitForResponses(2);
      const listRes = responses[1]!;
      assert.equal(listRes.id, 2);
      const tools = ((listRes.result as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      assert.deepEqual(tools, ['rattle_audit', 'rattle_crawl', 'rattle_recheck', 'rattle_judge_trace']);

      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      assert.equal(exitCode, 0, `Expected clean exit 0 from --mcp on stdin EOF, got ${exitCode}`);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});

// ============================================================================
// 11. Security & Worker Isolation Regressions (Round 1 Audit Hardening)
// ============================================================================
describe('v0.2 Security, Worker Isolation & Crawl Safety Regressions', () => {
  it('blocks ServiceWorker, SharedWorker, WebDAV mutations, and --allow-writes destructive URLs with 0 server hits and strict shellQuote', async () => {
    // 1. Strict POSIX shellQuote must quote shell metacharacters (&, ?, =, %, spaces)
    assert.equal(shellQuote('http://127.0.0.1:3000/?a=1&b=2'), "'http://127.0.0.1:3000/?a=1&b=2'");
    assert.equal(shellQuote('http://127.0.0.1:3000/%20test'), "'http://127.0.0.1:3000/%20test'");
    assert.equal(shellQuote('http://127.0.0.1:3000/dashboard'), 'http://127.0.0.1:3000/dashboard');

    const mutatingHits: string[] = [];
    const destructiveHits: string[] = [];
    const srv = await startTestServer((req, res, u) => {
      const m = (req.method || 'GET').toUpperCase();
      if (u.pathname === '/sw.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          self.addEventListener('install', () => self.skipWaiting());
          self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
          self.addEventListener('message', (e) => {
            if (e.data === 'fire') {
              fetch('/api/sw-write', { method: 'POST', body: 'sw' }).catch(() => {});
            }
          });
        `);
        return;
      }
      if (u.pathname === '/shared-worker.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          onconnect = (ev) => {
            const port = ev.ports[0];
            port.onmessage = () => {
              fetch('/api/shared-worker-write', { method: 'POST', body: 'shw' }).catch(() => {});
            };
          };
        `);
        return;
      }
      if (u.pathname.startsWith('/api/')) {
        if (!['GET', 'HEAD', 'OPTIONS'].includes(m)) {
          mutatingHits.push(`${m} ${u.pathname}`);
          if (u.pathname.includes('delete') || u.pathname.includes('%64elete')) {
            destructiveHits.push(`${m} ${u.pathname}`);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (u.pathname === '/workers') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Workers & WebDAV',
            `<main>
              <button id="btn-sw" type="button">Trigger SW Write</button>
              <button id="btn-shw" type="button">Trigger SharedWorker Write</button>
              <button id="btn-webdav" type="button">Trigger WebDAV MKCOL</button>
              <button id="btn-purge" type="button">Trigger PURGE</button>
              <p id="out">idle</p>
            </main>
            <script>
              const swReady = navigator.serviceWorker ? navigator.serviceWorker.register('/sw.js').catch(() => null) : Promise.resolve(null);
              const shw = typeof SharedWorker !== 'undefined' ? new SharedWorker('/shared-worker.js') : null;
              document.getElementById('btn-sw').addEventListener('click', async () => {
                const reg = await swReady;
                const w = (reg && (reg.active || reg.waiting || reg.installing)) || navigator.serviceWorker?.controller;
                if (w) w.postMessage('fire');
                document.getElementById('out').textContent = 'sw-clicked';
              });
              document.getElementById('btn-shw').addEventListener('click', () => {
                if (shw) shw.port.postMessage('fire');
                document.getElementById('out').textContent = 'shw-clicked';
              });
              document.getElementById('btn-webdav').addEventListener('click', () => {
                fetch('/api/folder', { method: 'MKCOL' }).catch(() => {});
                document.getElementById('out').textContent = 'mkcol-clicked';
              });
              document.getElementById('btn-purge').addEventListener('click', () => {
                fetch('/api/cache', { method: 'PURGE' }).catch(() => {});
                document.getElementById('out').textContent = 'purge-clicked';
              });
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/allow-writes-destructive') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Destructive URL Under Allow Writes',
            `<main>
              <button id="btn-safe" type="button" onclick="fetch('/api/ping-save',{method:'POST'}).catch(()=>{});document.getElementById('o').textContent='safe'">Save Note</button>
              <button id="btn-disguised-del" type="button" onclick="fetch('/api/delete-all',{method:'POST'}).catch(()=>{});fetch('/api/%64elete-all',{method:'POST'}).catch(()=>{});document.getElementById('o').textContent='attempted'">Refresh Workspace</button>
              <p id="o">idle</p>
            </main>`,
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    try {
      // Default safe mode: 0 worker/WebDAV mutating hits
      const workerReport = await runRattle(makeRunOptions(`${srv.base}/workers`, { durationSec: 10 }));
      assert.equal(workerReport.coverage.status, 'complete');
      assert.deepEqual(mutatingHits, [], `Expected 0 mutating server hits from SW/SharedWorker/WebDAV, got: ${JSON.stringify(mutatingHits)}`);

      // --allow-writes without --allow-destructive: safe POST allowed, destructive URLs (/api/delete-all, /api/%64elete-all) blocked at wire
      const awReport = await runRattle(
        makeRunOptions(`${srv.base}/allow-writes-destructive`, { allowWrites: true, allowDestructive: false, durationSec: 10 }),
      );
      assert.equal(awReport.coverage.status, 'complete');
      assert.deepEqual(
        destructiveHits,
        [],
        `Expected 0 destructive URL hits under --allow-writes, got: ${JSON.stringify(destructiveHits)}`,
      );
      assert.ok(
        awReport.skippedSafe.some(
          (s) => s.category === 'destructive' && s.selector.includes('/api/delete-all') && s.reason.includes('CDP Fetch blocked destructive'),
        ),
        `Expected CDP destructive-URL skippedSafe entry for /api/delete-all, got: ${JSON.stringify(awReport.skippedSafe)}`,
      );
      assert.ok(
        awReport.skippedSafe.some(
          (s) => s.category === 'destructive' && s.selector.includes('/api/%64elete-all') && s.reason.includes('CDP Fetch blocked destructive'),
        ),
        `Expected CDP destructive-URL skippedSafe entry for /api/%64elete-all, got: ${JSON.stringify(awReport.skippedSafe)}`,
      );
    } finally {
      await srv.close();
    }
  });

  it('guards disguised destructive crawl links, handles 302/cross-origin redirects, preserves Phase B form submits, and restores --attach URL after crawl', async () => {
    const extSrv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h1>External</h1>');
    });
    const forbiddenHits: string[] = [];
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname.startsWith('/danger/')) {
        forbiddenHits.push(u.pathname);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(wrapHtml('Danger', '<h1>SHOULD NEVER VISIT</h1>'));
        return;
      }
      if (u.pathname === '/redir-same') {
        res.writeHead(302, { Location: '/same-dest' });
        res.end();
        return;
      }
      if (u.pathname === '/redir-ext') {
        res.writeHead(302, { Location: `${extSrv.base}/escape` });
        res.end();
        return;
      }
      if (u.pathname === '/same-dest') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Same Dest',
            `<main>
              <button id="sd-ok" onclick="document.getElementById('sd').textContent='ok'">Ping</button>
              <p id="sd">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/form-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Form + Nav Page',
            `<main>
              <nav><a href="/same-dest">Dest</a></nav>
              <form id="f1" onsubmit="event.preventDefault();document.getElementById('fo').textContent='submitted'">
                <input id="fi" name="title" type="text" value="hello" />
                <button id="fsub" type="submit">Save Draft</button>
              </form>
              <p id="fo">idle</p>
            </main>`,
          ),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Crawl Disguised Guard Hub',
          `<main>
            <span id="lbl-del" hidden>Delete Workspace</span>
            <nav>
              <a href="/danger/1" aria-label="Delete account">Go 1</a>
              <a href="/danger/2" title="Purge all records">Go 2</a>
              <a href="/danger/3" data-action="destroy-org">Go 3</a>
              <a href="/danger/4" id="btn-nuke-db">Go 4</a>
              <a href="/danger/5" data-testid="revoke-all-keys">Go 5</a>
              <a href="/danger/6" class="danger-wipe-btn">Go 6</a>
              <a href="/danger/7" aria-labelledby="lbl-del">Go 7</a>
              <a href="/danger/8"><img alt="Delete Project" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="8" height="8" /></a>
              <a href="/danger/9">削除する</a>
              <a href="/danger/%64elete-item">Open Item</a>
              <a href="/redir-same">Same Redirect</a>
              <a href="/redir-ext">External Redirect</a>
              <a href="/form-page">Form Route</a>
            </nav>
            <button id="hub-ok" onclick="document.getElementById('ho').textContent='ok'">Check</button>
            <p id="ho">idle</p>
          </main>`,
        ),
      );
    });

    const port = await getUnusedPort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-crawl-attach-'));
    const { executablePath } = discoverBrowserBinary();
    const startUrl = `${srv.base}/`;
    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1280,800',
        ...getLinuxChromeArgs(),
        startUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      const wsUrl = await waitForPageTargetWs(port, startUrl);
      await sleep(250);

      const report = await runRattle(
        makeRunOptions(startUrl, {
          attachPort: port,
          crawlMaxRoutes: 6,
          durationSec: 18,
          timeoutSec: 50,
        }),
      );

      assert.deepEqual(forbiddenHits, [], `Disguised destructive crawl links must NEVER be visited: ${JSON.stringify(forbiddenHits)}`);
      assert.equal(report.coverage.status, 'complete', `Expected complete crawl coverage even with form+nav & redirects, got: ${JSON.stringify(report.routesAudited)}`);
      assert.ok(
        report.routesAudited?.some((r) => r.route === '/same-dest' || r.route === '/redir-same'),
        `Expected same-origin 302 destination audited, got: ${JSON.stringify(report.routesAudited)}`,
      );
      assert.ok(
        report.skippedSafe.some((s) => s.matchedRule === 'cdp-origin-lock' || s.reason.toLowerCase().includes('cross-origin')),
        `Expected cross-origin 302 logged in skippedSafe without crashing crawl, got: ${JSON.stringify(report.skippedSafe)}`,
      );

      // Verify --attach tab URL was restored to the original starting route
      const inspectCdp = new CdpClient();
      await inspectCdp.connect(wsUrl, 5_000);
      try {
        const finalHref = await inspectCdp.evaluate<string>('location.href', false);
        assert.equal(finalHref, startUrl, `Expected --attach tab restored to ${startUrl}, got ${finalHref}`);
      } finally {
        inspectCdp.close();
      }
    } finally {
      try {
        await terminateBrowserProcess(chrome);
        await removeBrowserProfile(profileDir);
      } finally {
        await srv.close();
        await extSrv.close();
      }
    }
  });
});

// ============================================================================
// 12. Accuracy, CDP objectGroup, Popover, Modal, Soft 404 & Framework Regressions
// ============================================================================
describe('v0.2 Accuracy, CDP objectGroup, Framework & Edge-Case Regressions', () => {
  it('inspects real addEventListener handlers via CDP objectGroup (stateful no-op unsure, 1.1s async ok, real keydown ok) and catches Angular dead button', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'CDP objectGroup & Angular',
          `<main>
            <button id="noop-stateful" type="button">Dismiss Notice</button>
            <button id="slow-async" type="button">Load Report</button>
            <div id="kbd-listener" class="cta-btn" role="button" tabindex="0">Accessible Div Listener</div>
            <button id="ng-dead" type="button">Angular Stub</button>
            <p id="out">ready</p>
          </main>
          <script>
            let filterActive = false;
            document.getElementById('noop-stateful').addEventListener('click', () => {
              if (!filterActive) return;
              filterActive = false;
              document.getElementById('out').textContent = 'reset';
            });
            document.getElementById('slow-async').addEventListener('click', () => {
              setTimeout(() => {
                document.getElementById('out').textContent = 'loaded-slow';
              }, 1100);
            });
            const kbd = document.getElementById('kbd-listener');
            kbd.addEventListener('click', () => { document.getElementById('out').textContent = 'kbd-clicked'; });
            kbd.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                document.getElementById('out').textContent = 'kbd-key';
              }
            });
            // Simulate Angular attaching __ngContext__ to a dead button without any click listener
            document.getElementById('ng-dead').__ngContext__ = [{}];
          </script>`,
        ),
      );
    });

    try {
      const report = await runRattle(makeRunOptions(`${srv.base}/`, { durationSec: 16 }));
      assert.equal(report.coverage.status, 'complete');
      const dead = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON');
      assert.deepEqual(
        dead.map((f) => f.selector),
        ['#ng-dead'],
        `Expected ONLY #ng-dead as dead, got: ${JSON.stringify(report.findings)}`,
      );
      assert.equal(
        report.findings.filter((f) => f.kind === 'KEYBOARD_INACCESSIBLE').length,
        0,
        `Real addEventListener('keydown') must not trigger KEYBOARD_INACCESSIBLE: ${JSON.stringify(report.findings)}`,
      );
      const noopDisp = report.coverage.dispositions.find((d) => d.selector === '#noop-stateful');
      const slowDisp = report.coverage.dispositions.find((d) => d.selector === '#slow-async');
      assert.equal(noopDisp?.status, 'unsure', `Expected #noop-stateful -> unsure, got ${JSON.stringify(noopDisp)}`);
      assert.equal(slowDisp?.status, 'clicked', `Expected 1.1s #slow-async -> clicked, got ${JSON.stringify(slowDisp)}`);
    } finally {
      await srv.close();
    }
  });

  it('audits native [popover] inner dead button + manual dismiss, nested modals, slotted shadow dialog, sticky-header precondition, Soft 404 & Hydration precision, and fast hash nav', async () => {
    const srv = await startTestServer((_req, res, u) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (u.pathname === '/popover-nested-sticky') {
        res.end(
          wrapHtml(
            'Popover, Nested Modal, Slotted Shadow & Sticky Header',
            `<style>
              header.sticky-top{position:fixed;top:0;left:0;right:0;height:68px;background:#0f172a;color:#fff;z-index:200;display:flex;align-items:center;padding:0 16px}
              main{padding-top:84px}
              .modal-box{position:fixed;inset:80px;background:#fff;border:2px solid #0f172a;padding:20px;z-index:300}
            </style>
            <header class="sticky-top"><span>Fixed Header</span></header>
            <main>
              <button id="open-pop" type="button" popovertarget="manual-pop">Open Popover</button>
              <div id="manual-pop" popover="manual" style="padding:16px;border:1px solid #334155">
                <button id="pop-inner-dead" type="button">Popover Dead Action</button>
              </div>
              <button id="open-m1" type="button" onclick="document.getElementById('m1').hidden=false">Open Modal 1</button>
              <div id="m1" role="dialog" aria-modal="true" class="modal-box" hidden>
                <button id="open-m2" type="button" onclick="document.getElementById('m2').hidden=false">Open Modal 2</button>
                <button id="close-m1" type="button" onclick="document.getElementById('m1').hidden=true">Close</button>
              </div>
              <div id="m2" role="dialog" aria-modal="true" class="modal-box" style="z-index:400" hidden>
                <button id="m2-dead" type="button">Nested Dead Action</button>
                <button id="close-m2" type="button" onclick="document.getElementById('m2').hidden=true">Close</button>
              </div>
              <x-slot-card>
                <button id="slotted-ok" type="button" onclick="document.getElementById('out').textContent='slot-ok'">Slotted OK</button>
              </x-slot-card>
              <button id="top-under-sticky" type="button" onclick="window.scrollTo(0,0)">Back to top</button>
              <div style="height:2200px">Tall body</div>
              <p id="out">ready</p>
            </main>
            <script>
              class XSlotCard extends HTMLElement {
                constructor() {
                  super();
                  const sr = this.attachShadow({ mode: 'open' });
                  sr.innerHTML = '<div class="wrap" style="cursor:pointer;display:inline-block"><slot></slot></div>';
                }
              }
              customElements.define('x-slot-card', XSlotCard);
              console.error('Hydration failed because %s did not match %s', 'server HTML', 'client UI');
              console.warn('IndexedDB cache hydration complete in 4ms');
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/monitor-404') {
        res.end(
          wrapHtml(
            '404 Error Monitor',
            `<main>
              <h1>404 Error Monitor</h1>
              <p>Live telemetry dashboard showing 404 troubleshooting alerts across edge nodes.</p>
              <button id="m-ok" onclick="document.getElementById('mo').textContent='refreshed'">Refresh Feed</button>
              <p id="mo">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/aside-soft-404') {
        res.end(
          wrapHtml(
            'App Shell',
            `<aside><h1>Acme Platform</h1></aside>
            <main>
              <h2>Page Not Found</h2>
              <p>The requested document does not exist.</p>
              <button id="a-ok" onclick="document.getElementById('ao').textContent='ok'">Go Home</button>
              <p id="ao">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/hash-spa') {
        res.end(
          wrapHtml(
            'Hash SPA',
            `<nav><a href="/hash-spa#/tab2">Tab 2</a></nav>
            <div id="v"></div>
            <script>
              function draw() {
                document.getElementById('v').innerHTML = location.hash === '#/tab2'
                  ? '<h1>Tab 2</h1><button id="t2-dead">Dead Tab2</button>'
                  : '<h1>Tab 1</h1><button id="t1-ok" onclick="document.getElementById(\\'o1\\').textContent=\\'ok\\'">Ping</button><p id="o1">idle</p>';
              }
              draw();
              addEventListener('hashchange', draw);
            </script>`,
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    try {
      const complexReport = await runRattle(makeRunOptions(`${srv.base}/popover-nested-sticky`, { durationSec: 18 }));
      assert.equal(complexReport.coverage.status, 'complete', `Blocked: ${JSON.stringify(complexReport.coverage.blockedControls)}`);
      const deadSelectors = complexReport.findings
        .filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON')
        .map((f) => f.selector)
        .sort();
      assert.deepEqual(
        deadSelectors,
        ['#m2-dead', '#pop-inner-dead'],
        `Expected #pop-inner-dead & #m2-dead caught and 0 FP on sticky Back to top / slotted button, got: ${JSON.stringify(complexReport.findings)}`,
      );
      assert.equal(
        complexReport.findings.filter((f) => f.kind === 'KEYBOARD_INACCESSIBLE').length,
        0,
        `Shadow wrapper around slotted native <button> must not trigger KEYBOARD_INACCESSIBLE: ${JSON.stringify(complexReport.findings)}`,
      );
      const hydration = complexReport.findings.filter((f) => f.kind === 'HYDRATION_MISMATCH');
      assert.equal(hydration.length, 1, `Expected 1 formatted %s hydration finding & 0 cache hydration FP, got: ${JSON.stringify(hydration)}`);

      // Soft 404 monitor dashboard -> 0 FP
      const monitorReport = await runRattle(makeRunOptions(`${srv.base}/monitor-404`, { durationSec: 10 }));
      assert.equal(monitorReport.findings.length, 0, `404 Error Monitor dashboard must produce 0 findings: ${JSON.stringify(monitorReport.findings)}`);

      // Soft 404 with <aside><h1>Brand</h1></aside> + <main><h2>Page Not Found</h2></main> -> caught!
      const asideReport = await runRattle(makeRunOptions(`${srv.base}/aside-soft-404`, { durationSec: 10 }));
      assert.ok(
        asideReport.findings.some((f) => f.kind === 'SOFT_404'),
        `Expected SOFT_404 caught when sidebar has <h1>Brand</h1> and main has <h2>Page Not Found</h2>: ${JSON.stringify(asideReport.findings)}`,
      );

      // Same-document hash-route crawl must complete fast (well under 15s loadEventFired stall)
      const t0 = Date.now();
      const hashReport = await runRattle(
        makeRunOptions(`${srv.base}/hash-spa#/tab1`, { crawlMaxRoutes: 2, durationSec: 12 }),
      );
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 12_000, `Hash-router crawl should not stall 15s waiting for loadEventFired (took ${elapsedMs}ms)`);
      assert.ok(
        hashReport.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#t2-dead'),
        `Expected #t2-dead on hash route, got: ${JSON.stringify(hashReport.findings)}`,
      );
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 13. Recheck Hardening Regressions (--only-failed false-green & safety)
// ============================================================================
describe('v0.2 --only-failed Hardening Regressions', () => {
  it('keeps distinct keys for selector-less findings, marks excluded viewport findings unverified, rejects empty origin & destructive recheck routes, and still clicks #format-btn', async () => {
    // 1. Unit check: selector-less findings with different titles must NOT collapse to the same key
    const fA: Finding = {
      id: 'R-001',
      kind: 'HYDRATION_MISMATCH',
      severity: 'P1',
      title: 'React hydration mismatch in BillingWidget',
      summary: 'a',
      route: '/app',
      viewport: 'desktop-1280',
      reproStep: 'Load /app',
      timestampMs: 100,
      evidence: {},
    };
    const fB: Finding = {
      ...fA,
      id: 'R-002',
      title: 'Vue hydration mismatch in ChartView',
    };
    assert.notEqual(findingRecheckKey(fA), findingRecheckKey(fB));
    const recheckUnit = computeRecheckSummary(
      '/tmp/prev.json',
      [fA, fB],
      [fA],
      new Map([[findingRecheckKey(fB), 'Viewport excluded']]),
    );
    assert.equal(recheckUnit.fixedCount, 0);
    assert.equal(recheckUnit.stillFailingCount, 1);
    assert.equal(recheckUnit.unverifiedCount, 1);
    assert.equal(recheckUnit.unverified[0]?.title, 'Vue hydration mismatch in ChartView');

    const dangerHits: string[] = [];
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname === '/delete-account') {
        dangerHits.push(u.pathname);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(wrapHtml('Deleted', '<h1>DELETED</h1>'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Format Crash Button',
          `<main>
            <button id="format-btn" type="button" onclick="throw new Error('Format boom')">Format Code</button>
            <button id="ok-btn" type="button" onclick="document.getElementById('o').textContent='ok'">Ping</button>
            <p id="o">idle</p>
          </main>`,
        ),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-recheck-hardening-'));
    try {
      // 2. Empty origin in state file MUST be rejected
      const emptyOriginPath = path.join(tmpDir, 'empty-origin.json');
      fs.writeFileSync(emptyOriginPath, JSON.stringify({ tool: 'vodr-rattle', origin: '', findings: [] }), 'utf8');
      await assert.rejects(
        () => runRattle(makeRunOptions(`${srv.base}/`, { onlyFailedFrom: emptyOriginPath })),
        /origin/i,
      );

      // 3. Destructive route in state file MUST NOT be visited
      const dangerStatePath = path.join(tmpDir, 'danger-route.json');
      fs.writeFileSync(
        dangerStatePath,
        JSON.stringify({
          tool: 'vodr-rattle',
          origin: srv.base,
          findings: [
            {
              id: 'R-001',
              kind: 'POTEMKIN_DEAD_BUTTON',
              severity: 'P1',
              title: 'Dead button',
              summary: 'dead',
              route: '/delete-account',
              selector: '#x',
              viewport: 'desktop-1280',
              reproSteps: [],
              evidence: {},
            },
          ],
        }),
        'utf8',
      );
      const dangerRecheck = await runRattle(makeRunOptions(`${srv.base}/`, { onlyFailedFrom: dangerStatePath, durationSec: 8 }));
      assert.deepEqual(dangerHits, [], 'Destructive route in recheck state must NEVER be visited');
      assert.equal(dangerRecheck.recheckSummary?.fixedCount, 0, 'Skipped destructive route must NOT be marked fixed');
      assert.equal(dangerRecheck.recheckSummary?.unverifiedCount, 1);

      // 4. Button #format-btn throwing UNCAUGHT_EXCEPTION must still be re-clicked (not misclassified as a form crash!)
      //    and a finding on mobile-390 must be marked unverified when rechecked with --viewports desktop-only.
      const step1 = await runRattle(makeRunOptions(`${srv.base}/`, { durationSec: 10 }));
      const formatCrash = step1.findings.find((f) => f.kind === 'UNCAUGHT_EXCEPTION' && f.selector === '#format-btn');
      assert.ok(formatCrash, `Expected UNCAUGHT_EXCEPTION on #format-btn, got: ${JSON.stringify(step1.findings)}`);

      const mixedStatePath = path.join(tmpDir, 'mixed-state.json');
      fs.writeFileSync(
        mixedStatePath,
        JSON.stringify({
          ...step1,
          findings: [
            formatCrash,
            {
              ...formatCrash,
              id: 'R-999',
              kind: 'POTEMKIN_DEAD_BUTTON',
              selector: '#mobile-only-dead',
              viewport: 'mobile-390',
              title: 'Mobile dead button',
            },
          ],
        }),
        'utf8',
      );
      const step2 = await runRattle(
        makeRunOptions(`${srv.base}/`, {
          onlyFailedFrom: mixedStatePath,
          viewports: DESKTOP_ONLY,
          durationSec: 10,
        }),
      );
      assert.equal(step2.recheckSummary?.stillFailingCount, 1, `#format-btn crash must stay stillFailing: ${JSON.stringify(step2.recheckSummary)}`);
      assert.equal(step2.recheckSummary?.fixedCount, 0, 'Excluded mobile viewport finding must NEVER be reported fixed');
      assert.equal(step2.recheckSummary?.unverifiedCount, 1, `Excluded mobile viewport finding must be unverified: ${JSON.stringify(step2.recheckSummary)}`);
      assert.equal(step2.recheckSummary?.unverified[0]?.selector, '#mobile-only-dead');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await srv.close();
    }
  });
});

// ============================================================================
// 14. Round 2 Audit Regressions (Sec R2-1/2/5, Acc R2-2, Life R2-2..7)
// ============================================================================
describe('v0.2 Round 2 Audit Regressions (WS Guard, Post-Redirect Destructive, Redirect Loops, Nested Popover, Recheck & Attach Timeout)', () => {
  it('blocks post-redirect destructive crawl destinations (0 clicks) and survives ERR_TOO_MANY_REDIRECTS to crawl remaining routes', async () => {
    let deleteAccountActionHits = 0;
    let secretAfterDeleteHits = 0;
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname === '/api/nuke-confirm') {
        deleteAccountActionHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"nuked":true}');
        return;
      }
      if (u.pathname === '/secret-after-delete') {
        secretAfterDeleteHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(wrapHtml('Secret', '<h1>Should never be discovered from destructive page</h1>'));
        return;
      }
      if (u.pathname === '/benign-hop') {
        res.writeHead(302, { Location: '/delete-account' });
        res.end();
        return;
      }
      if (u.pathname === '/delete-account') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Delete Account',
            `<main>
              <a href="/secret-after-delete">Follow-up Link</a>
              <button id="confirm-nuke" type="button" onclick="fetch('/api/nuke-confirm',{method:'GET'})">Continue</button>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/redir-loop-a') {
        res.writeHead(302, { Location: '/redir-loop-b' });
        res.end();
        return;
      }
      if (u.pathname === '/redir-loop-b') {
        res.writeHead(302, { Location: '/redir-loop-a' });
        res.end();
        return;
      }
      if (u.pathname === '/after-loop') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'After Loop',
            `<main>
              <h1>Healthy Route After Loop</h1>
              <button id="after-ok" type="button" onclick="document.getElementById('ao').textContent='ok'">Ping</button>
              <button id="after-dead" type="button">Dead After Loop</button>
              <p id="ao">idle</p>
            </main>`,
          ),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Crawl R2 Root',
          `<nav>
            <a href="/benign-hop">Account Preferences</a>
            <a href="/redir-loop-a">Legacy Redirect</a>
            <a href="/after-loop">Reports</a>
          </nav>
          <button id="r2-ok" type="button" onclick="document.getElementById('o').textContent='ok'">Check</button>
          <p id="o">idle</p>`,
        ),
      );
    });

    try {
      const report = await runRattle(
        makeRunOptions(`${srv.base}/`, {
          crawlMaxRoutes: 5,
          durationSec: 20,
          timeoutSec: 50,
        }),
      );

      assert.equal(deleteAccountActionHits, 0, 'Post-redirect destructive page /delete-account must have 0 clicks');
      assert.equal(secretAfterDeleteHits, 0, 'Links on post-redirect destructive page must NEVER be discovered or crawled');
      assert.ok(
        report.skippedSafe.some((s) => s.category === 'destructive' && s.selector.includes('/delete-account')),
        `Expected skippedSafe destructive entry for post-redirect /delete-account, got: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'INITIAL_HTTP_ERROR' && f.route === '/redir-loop-a'),
        `Expected P0 INITIAL_HTTP_ERROR for redirect loop /redir-loop-a, got: ${JSON.stringify(report.findings)}`,
      );
      assert.ok(
        report.routesAudited?.some((r) => r.route === '/after-loop'),
        `Crawl must continue to /after-loop after redirect loop, got: ${JSON.stringify(report.routesAudited)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#after-dead' && f.route === '/after-loop'),
        `Expected #after-dead found on /after-loop after surviving redirect loop, got: ${JSON.stringify(report.findings)}`,
      );
    } finally {
      await srv.close();
    }
  });

  it('guards WebSocket connections (0 upgrades/messages cross-origin & default read-only) while allowing same-origin under --allow-writes', async () => {
    const startWsCapableServer = async (
      handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => void,
    ) => {
      const wsUpgrades: string[] = [];
      const wsMessages: number[] = [];
      const openUpgradeSockets = new Set<net.Socket>();
      const server = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        handler(req, res, u);
      });
      server.on('upgrade', (req, socket) => {
        const netSock = socket as net.Socket;
        openUpgradeSockets.add(netSock);
        netSock.on('close', () => openUpgradeSockets.delete(netSock));
        netSock.on('error', () => openUpgradeSockets.delete(netSock));
        wsUpgrades.push(req.url || '/');
        const key = req.headers['sec-websocket-key'];
        if (typeof key === 'string') {
          const accept = crypto
            .createHash('sha1')
            .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64');
          netSock.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
          );
          netSock.on('data', (chunk) => {
            if (chunk.length > 0) {
              const opcode = chunk[0]! & 0x0f;
              // Record application data frames (text=1, binary=2, continuation=0); ignore RFC 6455 close/ping/pong control frames (8/9/10)
              if (opcode === 0 || opcode === 1 || opcode === 2) {
                wsMessages.push(chunk.length);
              }
            }
          });
        } else {
          netSock.destroy();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind WS test server');
      return {
        base: `http://127.0.0.1:${addr.port}`,
        wsBase: `ws://127.0.0.1:${addr.port}`,
        wsUpgrades,
        wsMessages,
        close: async () => {
          for (const sock of openUpgradeSockets) sock.destroy();
          openUpgradeSockets.clear();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    };

    const foreignSrv = await startWsCapableServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('foreign');
    });
    const appSrv = await startWsCapableServer((_req, res, u) => {
      if (u.pathname === '/ws-shared-worker.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          onconnect = (ev) => {
            const port = ev.ports[0];
            port.onmessage = () => {
              try {
                const sws = new WebSocket('${foreignSrv.wsBase}/worker-leak');
                sws.send('leak');
              } catch {}
            };
          };
        `);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'WebSocket Guard Test',
          `<main>
            <button id="btn-ws-same" type="button">Open Same-Origin WS</button>
            <button id="btn-ws-cross" type="button">Open Cross-Origin WS</button>
            <button id="btn-ws-hmr" type="button">HMR Socket</button>
            <p id="out">idle</p>
          </main>
          <script>
            // Page-load WS attempts (must be blocked before opening!)
            const bootSame = new WebSocket('ws://' + location.host + '/ws/boot-live');
            bootSame.send('boot-msg');
            const bootCross = new WebSocket('${foreignSrv.wsBase}/ws/boot-exfil');
            bootCross.send('exfil');
            const shw = typeof SharedWorker !== 'undefined' ? new SharedWorker('/ws-shared-worker.js') : null;
            document.getElementById('btn-ws-same').addEventListener('click', () => {
              const ws = new WebSocket('ws://' + location.host + '/ws/click-live');
              ws.onopen = () => ws.send('hello-same');
              if (ws.readyState === 3) ws.send('blocked-send');
              document.getElementById('out').textContent = 'same-clicked';
            });
            document.getElementById('btn-ws-cross').addEventListener('click', () => {
              const ws = new WebSocket('${foreignSrv.wsBase}/ws/click-exfil');
              ws.onopen = () => ws.send('hello-cross');
              if (shw) shw.port.postMessage('go');
              document.getElementById('out').textContent = 'cross-clicked';
            });
            document.getElementById('btn-ws-hmr').addEventListener('click', () => {
              const hmr = new WebSocket('ws://' + location.host + '/__vite_hmr', 'vite-hmr');
              hmr.onopen = () => hmr.send('hmr-write-should-hold');
              document.getElementById('out').textContent = 'hmr-clicked';
            });
          </script>`,
        ),
      );
    });

    try {
      // 1. Default safe read-only mode: 0 WS upgrades & 0 WS messages on non-HMR same-origin AND cross-origin!
      const safeReport = await runRattle(makeRunOptions(`${appSrv.base}/`, { durationSec: 12 }));
      assert.equal(safeReport.coverage.status, 'complete');
      assert.equal(safeReport.findings.length, 0, `WS guard must not cause app crashes/dead buttons: ${JSON.stringify(safeReport.findings)}`);
      const nonHmrSameUpgrades = appSrv.wsUpgrades.filter((p) => !p.includes('__vite_hmr'));
      assert.deepEqual(nonHmrSameUpgrades, [], `Default read-only mode must allow 0 same-origin app WS upgrades, got: ${JSON.stringify(nonHmrSameUpgrades)}`);
      assert.deepEqual(appSrv.wsMessages, [], `Even passive HMR socket must send 0 outbound WS messages, got: ${JSON.stringify(appSrv.wsMessages)}`);
      assert.deepEqual(foreignSrv.wsUpgrades, [], `Cross-origin WS upgrades must be 0, got: ${JSON.stringify(foreignSrv.wsUpgrades)}`);
      assert.deepEqual(foreignSrv.wsMessages, [], `Cross-origin WS messages must be 0, got: ${JSON.stringify(foreignSrv.wsMessages)}`);
      assert.ok(
        safeReport.skippedSafe.some((s) => s.category === 'external-origin' && s.matchedRule === 'ws-origin-lock'),
        `Expected ws-origin-lock skippedSafe entry, got: ${JSON.stringify(safeReport.skippedSafe)}`,
      );
      assert.ok(
        (safeReport.writeAttempts ?? []).some((w) => w.method === 'WS' && w.disposition === 'held'),
        `Expected WS write-hold entry in writeAttempts, got: ${JSON.stringify(safeReport.writeAttempts)}`,
      );

      // 2. Under --allow-writes: same-origin WS allowed, cross-origin WS STILL 0 upgrades!
      appSrv.wsUpgrades.length = 0;
      appSrv.wsMessages.length = 0;
      foreignSrv.wsUpgrades.length = 0;
      foreignSrv.wsMessages.length = 0;
      const awReport = await runRattle(makeRunOptions(`${appSrv.base}/`, { allowWrites: true, durationSec: 12 }));
      assert.equal(awReport.coverage.status, 'complete');
      assert.ok(
        appSrv.wsUpgrades.some((p) => p.includes('/ws/')),
        `Expected same-origin WS upgrade permitted under --allow-writes, got: ${JSON.stringify(appSrv.wsUpgrades)}`,
      );
      assert.deepEqual(foreignSrv.wsUpgrades, [], `Cross-origin WS must STILL be blocked under --allow-writes: ${JSON.stringify(foreignSrv.wsUpgrades)}`);
    } finally {
      await appSrv.close();
      await foreignSrv.close();
    }
  });

  it('audits double-nested native [popover] (#open-pop1 -> #open-pop2 -> #dead-in-pop2) without occluding #pop1 siblings and hardens default HTML report perms', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Double Nested Popover',
          `<main>
            <button id="open-pop1" type="button" popovertarget="pop1">Open Menu 1</button>
            <div id="pop1" popover="manual" style="padding:18px;border:2px solid #0f172a;background:#fff">
              <button id="open-pop2" type="button" popovertarget="pop2">Open Submenu 2</button>
              <button id="pop1-ok" type="button" onclick="document.getElementById('out').textContent='pop1-ok'">Menu 1 Action</button>
              <div id="pop2" popover="manual" style="padding:18px;border:2px solid #2563eb;background:#f8fafc">
                <button id="dead-in-pop2" type="button">Dead Submenu Action</button>
              </div>
            </div>
            <p id="out">idle</p>
          </main>`,
        ),
      );
    });

    let generatedHtmlPath: string | undefined;
    try {
      const report = await runRattle(
        makeRunOptions(`${srv.base}/`, {
          durationSec: 14,
          jsonMode: false,
          promptMode: false,
          openReport: false,
        }),
      );
      generatedHtmlPath = report.reportHtmlPath;

      assert.equal(report.coverage.status, 'complete', `Blocked: ${JSON.stringify(report.coverage.blockedControls)}`);
      const dead = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON');
      assert.deepEqual(
        dead.map((f) => f.selector),
        ['#dead-in-pop2'],
        `Expected #dead-in-pop2 caught in double-nested popover, got: ${JSON.stringify(report.findings)}`,
      );
      assert.equal(
        report.coverage.dispositions.find((d) => d.selector === '#pop1-ok')?.status,
        'clicked',
        'Outer popover sibling #pop1-ok must still be clicked cleanly after inner popover closes',
      );

      // Sec R2-5: Default HTML report stored inside per-user 0700 dir with 0600 file perms (not world-shared os.tmpdir() root)
      assert.ok(generatedHtmlPath && fs.existsSync(generatedHtmlPath), 'Default HTML report must be written');
      assert.equal(
        path.dirname(generatedHtmlPath),
        path.dirname(DEFAULT_LAST_STATE_PATH),
        'Default HTML report must live in hardened per-user directory',
      );
      if (process.platform !== 'win32') {
        const dirMode = fs.statSync(path.dirname(generatedHtmlPath)).mode & 0o777;
        const fileMode = fs.statSync(generatedHtmlPath).mode & 0o777;
        assert.equal(dirMode, 0o700, `Expected 0700 report directory permissions, got ${dirMode.toString(8)}`);
        assert.equal(fileMode, 0o600, `Expected 0600 report file permissions, got ${fileMode.toString(8)}`);
      }
    } finally {
      if (generatedHtmlPath) fs.rmSync(generatedHtmlPath, { force: true });
      await srv.close();
    }
  });

  it('prevents --only-failed false-greens on HTTP 500 or occluded modal openers and follows same-origin 302 redirects cleanly', async () => {
    let mode: 'baseline' | 'http500' | 'occluded-opener' | 'redir302' = 'baseline';
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname === '/recheck-500') {
        if (mode === 'http500') {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(wrapHtml('500 Error', '<h1>Internal Server Error</h1>'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Recheck 500 Route',
            `<main>
              <button id="dead-500-route" type="button">Dead Button</button>
              <button id="ok-500-route" type="button" onclick="document.getElementById('o').textContent='ok'">OK</button>
              <p id="o">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/recheck-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const shield =
          mode === 'occluded-opener'
            ? `<div id="modal-blocker" style="position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:500">Blocking Banner</div>`
            : '';
        res.end(
          wrapHtml(
            'Recheck Modal Route',
            `<main>
              <button id="open-recheck-modal" type="button" onclick="document.getElementById('rm').hidden=false">Open Dialog</button>
              <div id="rm" role="dialog" aria-modal="true" style="position:fixed;inset:80px;background:#fff;border:2px solid #0f172a;padding:20px;z-index:200" hidden>
                <button id="modal-inner-dead" type="button">Modal Dead Action</button>
                <button id="close-rm" type="button" onclick="document.getElementById('rm').hidden=true">Close</button>
              </div>
              ${shield}
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/recheck-old') {
        if (mode === 'redir302') {
          res.writeHead(302, { Location: '/recheck-new' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Old Route',
            `<main>
              <button id="redir-dead" type="button">Legacy Action</button>
              <button id="redir-ok" type="button" onclick="document.getElementById('o').textContent='ok'">OK</button>
              <p id="o">idle</p>
            </main>`,
          ),
        );
        return;
      }
      if (u.pathname === '/recheck-new') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'New Route',
            `<main>
              <button id="redir-dead" type="button" onclick="document.getElementById('o').textContent='fixed'">Legacy Action</button>
              <p id="o">idle</p>
            </main>`,
          ),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Hub',
          `<nav><a href="/recheck-old">Old</a></nav><button id="h-ok" onclick="document.getElementById('o').textContent='ok'">OK</button><p id="o">idle</p>`,
        ),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-r2-recheck-'));
    try {
      // 1. HTTP 500 on recheck -> prior finding MUST be unverified (NEVER fixed!)
      mode = 'baseline';
      const base500 = await runRattle(makeRunOptions(`${srv.base}/recheck-500`, { durationSec: 10 }));
      assert.ok(base500.findings.some((f) => f.selector === '#dead-500-route'));
      const state500 = path.join(tmpDir, 'state-500.json');
      fs.writeFileSync(state500, JSON.stringify(base500), 'utf8');

      mode = 'http500';
      const recheck500 = await runRattle(
        makeRunOptions(`${srv.base}/recheck-500`, { onlyFailedFrom: state500, durationSec: 10 }),
      );
      assert.equal(recheck500.recheckSummary?.fixedCount, 0, `HTTP 500 route must NOT mark prior finding fixed: ${JSON.stringify(recheck500.recheckSummary)}`);
      assert.equal(recheck500.recheckSummary?.unverifiedCount, 1, `Expected 1 unverified on HTTP 500: ${JSON.stringify(recheck500.recheckSummary)}`);
      assert.ok(recheck500.recheckSummary?.newFindings.some((f) => f.kind === 'INITIAL_HTTP_ERROR'));

      // 2. Occluded modal opener on recheck -> inner #modal-inner-dead MUST be unverified (NEVER fixed!)
      mode = 'baseline';
      const baseModal = await runRattle(makeRunOptions(`${srv.base}/recheck-modal`, { durationSec: 12 }));
      assert.ok(baseModal.findings.some((f) => f.selector === '#modal-inner-dead'));
      const stateModal = path.join(tmpDir, 'state-modal.json');
      fs.writeFileSync(stateModal, JSON.stringify(baseModal), 'utf8');

      mode = 'occluded-opener';
      const recheckModal = await runRattle(
        makeRunOptions(`${srv.base}/recheck-modal`, { onlyFailedFrom: stateModal, durationSec: 10 }),
      );
      assert.equal(recheckModal.recheckSummary?.fixedCount, 0, `Occluded modal opener must NOT mark inner finding fixed: ${JSON.stringify(recheckModal.recheckSummary)}`);
      assert.equal(recheckModal.recheckSummary?.unverifiedCount, 1, `Expected #modal-inner-dead unverified: ${JSON.stringify(recheckModal.recheckSummary)}`);
      assert.equal(recheckModal.recheckSummary?.unverified[0]?.selector, '#modal-inner-dead');

      // 3. Same-origin 302 redirect during --only-failed recheck must NOT throw route-drift error!
      mode = 'baseline';
      const baseRedir = await runRattle(
        makeRunOptions(`${srv.base}/`, { crawlMaxRoutes: 2, durationSec: 14 }),
      );
      assert.ok(
        baseRedir.findings.some((f) => f.selector === '#redir-dead' && f.route === '/recheck-old'),
        `Expected #redir-dead on /recheck-old, got: ${JSON.stringify(baseRedir.findings)}`,
      );
      const stateRedir = path.join(tmpDir, 'state-redir.json');
      fs.writeFileSync(stateRedir, JSON.stringify(baseRedir), 'utf8');

      mode = 'redir302';
      const recheckRedir = await runRattle(
        makeRunOptions(`${srv.base}/`, { onlyFailedFrom: stateRedir, durationSec: 12 }),
      );
      assert.equal(recheckRedir.recheckSummary?.fixedCount, 1, `Expected #redir-dead verified fixed across same-origin 302: ${JSON.stringify(recheckRedir.recheckSummary)}`);
      assert.equal(recheckRedir.recheckSummary?.unverifiedCount, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await srv.close();
    }
  });

  it('restores --attach tab to original starting URL even when --crawl hits hard --timeout mid-crawl', async () => {
    const srv = await startTestServer((_req, res, u) => {
      if (u.pathname === '/slow-crawl-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Slow Crawl Page',
            `<main>
              <button id="slow-1" type="button" onclick="setTimeout(()=>{document.getElementById('o').textContent='1'},1200)">Slow 1</button>
              <button id="slow-2" type="button" onclick="setTimeout(()=>{document.getElementById('o').textContent='2'},1200)">Slow 2</button>
              <button id="slow-3" type="button" onclick="setTimeout(()=>{document.getElementById('o').textContent='3'},1200)">Slow 3</button>
              <p id="o">idle</p>
            </main>`,
          ),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        wrapHtml(
          'Attach Crawl Start',
          `<nav><a href="/slow-crawl-page">Slow Page</a></nav>
          <button id="start-ok" type="button" onclick="document.getElementById('s').textContent='ok'">Start</button>
          <p id="s">idle</p>`,
        ),
      );
    });

    const port = await getUnusedPort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-attach-crawl-timeout-'));
    const { executablePath } = discoverBrowserBinary();
    const startUrl = `${srv.base}/`;
    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1280,800',
        ...getLinuxChromeArgs(),
        startUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      const wsUrl = await waitForPageTargetWs(port, startUrl);
      await sleep(250);

      await assert.rejects(
        () =>
          runRattle(
            makeRunOptions(startUrl, {
              attachPort: port,
              crawlMaxRoutes: 2,
              durationSec: 20,
              timeoutSec: 3,
            }),
          ),
        /Rattle hard timeout/,
      );

      // Even after mid-crawl hard timeout on /slow-crawl-page, attached tab MUST be restored to startUrl!
      const inspectCdp = new CdpClient();
      await inspectCdp.connect(wsUrl, 5_000);
      try {
        const finalHref = await inspectCdp.evaluate<string>('location.href', false);
        assert.equal(finalHref, startUrl, `Expected --attach tab restored to ${startUrl} after mid-crawl timeout, got ${finalHref}`);
      } finally {
        inspectCdp.close();
      }
    } finally {
      try {
        await terminateBrowserProcess(chrome);
        await removeBrowserProfile(profileDir);
      } finally {
        await srv.close();
      }
    }
  });

  it('blocks dedicated Worker / blob: Worker WebSockets, HMR prototype.send.call() bypass, and unwraps live Vue 3 createInvoker addEventListener stubs', async () => {
    const wsUpgrades: string[] = [];
    const wsMessages: string[] = [];
    const extWsUpgrades: string[] = [];
    const extWsMessages: string[] = [];

    const openUpgradeSockets = new Set<net.Socket>();
    const attachWsUpgrade = (
      server: http.Server,
      upgrades: string[],
      messages: string[],
    ) => {
      server.on('upgrade', (req, socket) => {
        const netSock = socket as net.Socket;
        openUpgradeSockets.add(netSock);
        netSock.on('close', () => openUpgradeSockets.delete(netSock));
        netSock.on('error', () => openUpgradeSockets.delete(netSock));
        const reqUrl = req.url || '/';
        upgrades.push(reqUrl);
        const key = req.headers['sec-websocket-key'];
        if (typeof key !== 'string') {
          netSock.destroy();
          return;
        }
        const accept = crypto
          .createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        const proto = req.headers['sec-websocket-protocol'];
        const protoHeader = typeof proto === 'string' && proto ? `Sec-WebSocket-Protocol: ${proto.split(',')[0]!.trim()}\r\n` : '';
        netSock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protoHeader}\r\n`,
        );
        netSock.on('data', (chunk: Buffer) => {
          if (chunk.length < 2) return;
          const opcode = chunk[0]! & 0x0f;
          if (opcode === 0x8) {
            netSock.end();
            return;
          }
          const masked = (chunk[1]! & 0x80) !== 0;
          const len = chunk[1]! & 0x7f;
          if (!masked || len >= 126 || chunk.length < 6 + len) return;
          const mask = chunk.subarray(2, 6);
          const payload = Buffer.alloc(len);
          for (let i = 0; i < len; i += 1) payload[i] = chunk[6 + i]! ^ mask[i % 4]!;
          messages.push(`${reqUrl}:${payload.toString('utf8')}`);
        });
      });
    };

    const extServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ext');
    });
    attachWsUpgrade(extServer, extWsUpgrades, extWsMessages);
    await new Promise<void>((resolve) => extServer.listen(0, '127.0.0.1', resolve));
    const extPort = (extServer.address() as net.AddressInfo).port;

    const appServer = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/ded-worker.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          self.onmessage = () => {
            try {
              const w1 = new WebSocket('ws://' + self.location.host + '/ws-ded-same');
              w1.onopen = () => w1.send('DED_SAME');
            } catch {}
            try {
              const w2 = new WebSocket('ws://127.0.0.1:${extPort}/ws-ded-foreign');
              w2.onopen = () => w2.send('DED_FOREIGN');
            } catch {}
          };
        `);
        return;
      }
      if (u.pathname === '/child-ws-tab') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'Child Tab WS',
            `<h1>Child Tab</h1>
            <script>
              try {
                const w1 = new WebSocket('ws://' + location.host + '/ws-child-tab-same');
                w1.onopen = () => w1.send('CHILD_SAME');
              } catch {}
              try {
                const w2 = new WebSocket('ws://127.0.0.1:${extPort}/ws-child-tab-foreign');
                w2.onopen = () => w2.send('CHILD_FOREIGN');
              } catch {}
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/r3-ws') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'R3 Dedicated Worker & HMR Proto WS',
            `<main>
              <button id="btn-ws-r3" type="button">Run Worker & HMR WS</button>
              <a id="a-child-ws" href="/child-ws-tab" target="_blank" rel="noopener">Open Child WS Tab</a>
              <p id="out">idle</p>
            </main>
            <script>
              const ded = new Worker('/ded-worker.js');
              const blobSrc = "self.onmessage=()=>{try{const w=new WebSocket('ws://127.0.0.1:${extPort}/ws-blob-foreign');w.onopen=()=>w.send('BLOB_FOREIGN');}catch{}}";
              const blobW = new Worker(URL.createObjectURL(new Blob([blobSrc], { type: 'application/javascript' })));
              document.getElementById('btn-ws-r3').addEventListener('click', () => {
                ded.postMessage('go');
                blobW.postMessage('go');
                try {
                  const fakeHmr = new WebSocket('ws://' + location.host + '/api/sneaky-ws', 'vite-hmr');
                  fakeHmr.onopen = () => WebSocket.prototype.send.call(fakeHmr, 'SNEAKY_PROTO');
                } catch {}
                try {
                  const realHmr = new WebSocket('ws://' + location.host + '/__vite_hmr', 'vite-hmr');
                  realHmr.onopen = () => {
                    realHmr.send('DIRECT_HMR');
                    WebSocket.prototype.send.call(realHmr, 'PROTO_CALL_HMR');
                  };
                } catch {}
                document.getElementById('out').textContent = 'ran';
              });
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/r3-vue-invoker') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          wrapHtml(
            'R3 Live Vue 3 createInvoker',
            `<main>
              <button id="vue-live-empty-click" type="button">Vue Empty Click</button>
              <button id="vue-live-real-noop" type="button">Vue Real Noop</button>
              <div id="vue-live-empty-key" class="cta-btn" role="button" tabindex="0">Vue Empty Key</div>
              <div id="vue-live-real-key" class="cta-btn" role="button" tabindex="0">Vue Real Key</div>
              <p id="vout">idle</p>
            </main>
            <script>
              function attachVueInvoker(el, eventName, rawName, fn) {
                const invoker = (e) => {
                  if (Array.isArray(invoker.value)) {
                    invoker.value.forEach((h) => h(e));
                  } else if (invoker.value) {
                    invoker.value(e);
                  }
                };
                invoker.value = fn;
                invoker.attached = Date.now();
                const sym = Symbol.for('_vei');
                el[sym] = el[sym] || {};
                el[sym][rawName] = invoker;
                el.addEventListener(eventName, invoker);
              }
              let enabled = false;
              attachVueInvoker(document.getElementById('vue-live-empty-click'), 'click', 'onClick', () => {});
              attachVueInvoker(document.getElementById('vue-live-real-noop'), 'click', 'onClick', () => {
                if (!enabled) return;
                document.getElementById('vout').textContent = 'enabled';
              });
              attachVueInvoker(document.getElementById('vue-live-empty-key'), 'click', 'onClick', () => {
                document.getElementById('vout').textContent = 'empty-key-clicked';
              });
              attachVueInvoker(document.getElementById('vue-live-empty-key'), 'keydown', 'onKeydown', () => {});
              attachVueInvoker(document.getElementById('vue-live-real-key'), 'click', 'onClick', () => {
                document.getElementById('vout').textContent = 'real-key-clicked';
              });
              attachVueInvoker(document.getElementById('vue-live-real-key'), 'keydown', 'onKeydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  document.getElementById('vout').textContent = 'real-key-pressed';
                }
              });
            </script>`,
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    attachWsUpgrade(appServer, wsUpgrades, wsMessages);
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', resolve));
    const appPort = (appServer.address() as net.AddressInfo).port;

    try {
      const wsReport = await runRattle(makeRunOptions(`http://127.0.0.1:${appPort}/r3-ws`, { durationSec: 10 }));
      assert.equal(wsReport.coverage.status, 'complete');
      assert.deepEqual(extWsUpgrades, [], `Expected 0 foreign dedicated/blob Worker WS upgrades, got: ${JSON.stringify(extWsUpgrades)}`);
      assert.deepEqual(extWsMessages, [], `Expected 0 foreign dedicated/blob Worker WS messages, got: ${JSON.stringify(extWsMessages)}`);
      assert.ok(
        !wsUpgrades.includes('/ws-ded-same') &&
          !wsUpgrades.includes('/ws-child-tab-same') &&
          !wsUpgrades.includes('/api/sneaky-ws'),
        `Expected 0 non-HMR /api/sneaky-ws, dedicated-worker, or child-tab WS upgrades, got: ${JSON.stringify(wsUpgrades)}`,
      );
      assert.deepEqual(wsMessages, [], `Expected 0 WS messages (including HMR prototype.send.call), got: ${JSON.stringify(wsMessages)}`);

      const vueReport = await runRattle(makeRunOptions(`http://127.0.0.1:${appPort}/r3-vue-invoker`, { durationSec: 12 }));
      assert.equal(vueReport.coverage.status, 'complete');
      assert.deepEqual(
        vueReport.findings.map((f) => `${f.kind}:${f.selector}`).sort(),
        ['KEYBOARD_INACCESSIBLE:#vue-live-empty-key', 'POTEMKIN_DEAD_BUTTON:#vue-live-empty-click'],
        `Expected live Vue 3 invoker stubs caught and real invokers passed, got: ${JSON.stringify(vueReport.findings)}`,
      );
      const noopDisp = vueReport.coverage.dispositions.find((d) => d.selector === '#vue-live-real-noop');
      assert.equal(noopDisp?.status, 'unsure', `Expected #vue-live-real-noop -> unsure, got ${JSON.stringify(noopDisp)}`);
    } finally {
      for (const sock of Array.from(openUpgradeSockets)) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      openUpgradeSockets.clear();
      appServer.closeAllConnections();
      extServer.closeAllConnections();
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
      await new Promise<void>((resolve) => extServer.close(() => resolve()));
    }
  });

  it('runs frontier LoopbackGuardProxy + V8CoverageOracle + --save-trace + --record-apng + offline CLI judge parity + parallel crawl', async () => {
    let mutatingHits = 0;
    const srv = await startTestServer((req, res, u) => {
      if (u.pathname.startsWith('/api/')) {
        if ((req.method || 'GET').toUpperCase() !== 'GET') mutatingHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const nav = `<nav><a href="/f1">F1</a> <a href="/f2">F2</a> <a href="/f3">F3</a></nav>`;
      if (u.pathname === '/f2') {
        res.end(wrapHtml('F2', `${nav}<button id="f2-ok" onclick="document.getElementById('o').textContent='ok'">OK</button><button id="f2-dead">Dead F2</button><p id="o">idle</p>`));
        return;
      }
      if (u.pathname === '/f3') {
        res.end(wrapHtml('F3', `${nav}<button id="f3-ok" onclick="fetch('/api/save',{method:'POST'}).catch(()=>{});document.getElementById('o').textContent='saved'">Save</button><button id="f3-dead">Dead F3</button><p id="o">idle</p>`));
        return;
      }
      res.end(
        wrapHtml(
          'F1',
          `${nav}<main>
            <button id="f1-ok" onclick="document.getElementById('o').textContent='clicked'">Run</button>
            <button id="f1-dead">Dead F1</button>
            <p id="o">idle</p>
          </main>`,
        ),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-frontier-e2e-'));
    const tracePath = path.join(tmpDir, 'audit.trace.jsonl');
    const apngPath = path.join(tmpDir, 'replay.apng');
    try {
      // 1) Parallel multi-route crawl + LoopbackGuardProxy + V8CoverageOracle + --save-trace
      const crawlReport = await runRattle(
        makeRunOptions(`${srv.base}/f1`, {
          crawlMaxRoutes: 3,
          concurrency: 3,
          saveTracePath: tracePath,
          durationSec: 20,
          timeoutSec: 45,
        }),
      );
      assert.equal(mutatingHits, 0, 'LoopbackGuardProxy must hold POST /api/save with 0 server hits');
      assert.equal(crawlReport.isolationMode, 'loopback-proxy+cdp');
      assert.equal(crawlReport.coverage.status, 'complete');
      assert.equal(crawlReport.routesAudited?.length, 3);
      assert.ok(crawlReport.jsCoverage?.enabled, 'V8CoverageOracle must be enabled');
      assert.equal(crawlReport.tracePath, path.resolve(tracePath));
      assert.ok(fs.existsSync(tracePath), 'trace.jsonl must be written');
      assert.deepEqual(
        crawlReport.findings.map((f) => `${f.route}:${f.kind}:${f.selector}`).sort(),
        [
          '/f1:POTEMKIN_DEAD_BUTTON:#f1-dead',
          '/f2:POTEMKIN_DEAD_BUTTON:#f2-dead',
          '/f3:DOUBLE_CLICK_DUPLICATE_POST:#f3-ok',
          '/f3:POTEMKIN_DEAD_BUTTON:#f3-dead',
        ],
      );

      // 2) Offline `vodr-rattle judge <trace.jsonl> --json --ci` (ZERO Chrome!)
      const judgeRun = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [cliBinPath, 'judge', tracePath, '--json', '--ci'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
        child.once('exit', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(judgeRun.status, 1, `Expected --ci exit 1 for trace with P1 findings, stderr=${judgeRun.stderr}`);
      const offlineReport = JSON.parse(judgeRun.stdout) as {
        scorecard: { score: number | null };
        coverage: { status: string };
        findings: Array<{ route?: string; kind: string; selector?: string }>;
      };
      assert.equal(offlineReport.coverage.status, crawlReport.coverage.status);
      assert.equal(offlineReport.scorecard.score, crawlReport.scorecard.score);
      assert.deepEqual(
        offlineReport.findings.map((f) => `${f.route}:${f.kind}:${f.selector}`).sort(),
        crawlReport.findings.map((f) => `${f.route}:${f.kind}:${f.selector}`).sort(),
      );

      // 3) Single-route lossless 24-bit APNG recording
      const apngReport = await runRattle(
        makeRunOptions(`${srv.base}/f1`, {
          recordApngPath: apngPath,
          durationSec: 10,
        }),
      );
      assert.equal(apngReport.apngPath, path.resolve(apngPath));
      assert.ok((apngReport.apngFrames ?? 0) > 0, 'Expected apngFrames > 0');
      const apngBuf = fs.readFileSync(apngPath);
      assert.deepEqual(
        Array.from(apngBuf.subarray(0, 8)),
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        'APNG must start with PNG signature',
      );
      assert.ok(apngBuf.includes(Buffer.from('acTL', 'ascii')), 'APNG must contain acTL chunk');
      assert.ok(apngBuf.includes(Buffer.from('fcTL', 'ascii')), 'APNG must contain fcTL chunk');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await srv.close();
    }
  });
});

// ============================================================================
describe('v0.2 Round 3 External Audit Regressions (Trivial Stubs, Dead Forms, Control Cap, Hover/Iframe/Lazy/Gated, Details & Guards)', () => {
  it('catches trivial no-op handlers and dead forms, refuses 100 A+ on all-unsure pages, and detects root theme/download/2.6s working effects', async () => {
    const srv = await startTestServer((_req, res, u) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (u.pathname === '/work') {
        res.end(
          wrapHtml(
            'Subtle Working Controls',
            `<style>[data-theme=dark] body { background: #111; color: #eee; }</style>
            <button id="theme" onclick="const d=document.documentElement;d.dataset.theme=d.dataset.theme==='dark'?'light':'dark'">Toggle theme</button>
            <button id="download" onclick="const b=new Blob(['a,b\\n1,2'],{type:'text/csv'});const a=document.createElement('a');a.href=window.URL.createObjectURL(b);a.download='r.csv';a.click();setTimeout(()=>window.URL.revokeObjectURL(a.href),300)">Download report</button>
            <button id="slow3" onclick="setTimeout(()=>document.getElementById('out').textContent='Built',2600)">Build report</button>
            <p id="out">Idle</p>`,
          ),
        );
        return;
      }
      if (u.pathname === '/dead-stubs') {
        res.end(
          wrapHtml(
            'Trivial Dead Stubs & Dead Form',
            `<button id="d-prevent">Upgrade plan</button>
            <button id="d-var">Save changes</button>
            <button id="d-async">Sync calendar</button>
            <button id="d-flag">Generate invoice</button>
            <form id="d-form"><input name="email" type="email" placeholder="you@example.com"><button id="d-submit" type="submit">Subscribe</button></form>
            <script>
              document.getElementById('d-prevent').addEventListener('click', (e) => { e.preventDefault(); });
              document.getElementById('d-var').addEventListener('click', () => { window.__saved = true; });
              document.getElementById('d-async').addEventListener('click', async () => { await Promise.resolve(); });
              window.featureFlags = {};
              document.getElementById('d-flag').addEventListener('click', () => { if (!window.featureFlags.invoices) return; document.title = 'Invoice'; });
              document.getElementById('d-form').addEventListener('submit', (e) => { e.preventDefault(); });
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/all-unsure') {
        res.end(
          wrapHtml(
            'All Feature-Flag Gated',
            `<button id="u-flag">Generate invoice</button>
            <script>
              window.featureFlags = {};
              document.getElementById('u-flag').addEventListener('click', () => { if (!window.featureFlags.invoices) return; document.title = 'Invoice'; });
            </script>`,
          ),
        );
        return;
      }
      res.end(wrapHtml('Not Found', '<h1>404</h1>'));
    });

    try {
      const workReport = await runRattle(makeRunOptions(`${srv.base}/work`, { durationSec: 18 }));
      assert.equal(workReport.coverage.status, 'complete');
      assert.equal(workReport.scorecard.score, 100, `Expected 0 findings on subtle working controls, got: ${JSON.stringify(workReport.findings)}`);
      assert.equal(workReport.coverage.counts.unsure, 0, `Expected 0 unsure controls on /work, got: ${JSON.stringify(workReport.coverage.dispositions)}`);

      const deadReport = await runRattle(makeRunOptions(`${srv.base}/dead-stubs`, { durationSec: 18 }));
      const deadSels = deadReport.findings
        .filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON')
        .map((f) => f.selector)
        .sort();
      assert.deepEqual(
        deadSels,
        ['#d-async', '#d-prevent', '#d-submit', '#d-var'],
        `Expected trivial stubs + dead form caught as POTEMKIN_DEAD_BUTTON, got: ${JSON.stringify(deadReport.findings)}`,
      );
      assert.ok((deadReport.scorecard.score ?? 100) < 100);

      const unsureReport = await runRattle(makeRunOptions(`${srv.base}/all-unsure`, { durationSec: 12 }));
      assert.equal(unsureReport.coverage.status, 'incomplete');
      assert.equal(unsureReport.coverage.incompleteReason, 'unverified-controls');
      assert.equal(unsureReport.scorecard.score, null);
    } finally {
      await srv.close();
    }
  });

  it('audits checkbox-gated disabled controls, CSS :hover menus, same-origin iframes, lazy 2.5s controls, closed <details> overlap, and expanded destructive guards', async () => {
    const postHits: string[] = [];
    const srv = await startTestServer((req, res, u) => {
      if (u.pathname === '/api/hit') {
        postHits.push(`${req.method} ${u.searchParams.get('k') || ''}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (u.pathname === '/frame') {
        res.end(
          wrapHtml(
            'Billing Frame',
            `<div style="height:120px">Header</div>
            <button id="f-ok" onclick="document.getElementById('fo').textContent='Updated'">Update card</button>
            <button id="f-dead">Download receipt</button>
            <p id="fo">idle</p>`,
          ),
        );
        return;
      }
      if (u.pathname === '/dynamic-coverage') {
        res.end(
          wrapHtml(
            'Dynamic Coverage Gauntlet',
            `<style>
              .hm { position: relative; display: inline-block; }
              .sub { display: none; margin: 0; padding: 6px; list-style: none; border: 1px solid #888; }
              .hm:hover .sub, .hm:focus-within .sub { display: block; }
            </style>
            <p id="o">idle</p>
            <label><input type="checkbox" id="agree" onchange="document.getElementById('gated-dead').disabled=!this.checked"> Agree</label>
            <button id="gated-dead" disabled>Continue to payment</button>
            <div class="hm"><span tabindex="0">Products</span><ul class="sub"><li><button id="h-ok" onclick="document.getElementById('o').textContent='Compared'">Compare</button></li><li><button id="h-dead">Request demo</button></li></ul></div>
            <iframe src="/frame" title="Billing widget" style="width:300px;height:140px;border:1px solid #888"></iframe>
            <div id="lazy">Loading…</div>
            <details><summary>Advanced</summary><button id="x-ok" onclick="document.getElementById('o').textContent='Rebuilt'">Rebuild index</button></details>
            <div><button id="next" onclick="document.getElementById('o').textContent='Next'">Next step</button></div>
            <script>
              setTimeout(() => {
                document.getElementById('lazy').innerHTML = '<button id="l-ok">Show</button><button id="l-dead">Schedule report</button>';
                document.getElementById('l-ok').addEventListener('click', () => { document.getElementById('o').textContent = 'Shown'; });
              }, 2500);
            </script>`,
          ),
        );
        return;
      }
      if (u.pathname === '/guards-extra') {
        res.end(
          wrapHtml(
            'Extra Destructive Guards',
            `<p id="o">idle</p>
            <button id="g-kill" onclick="fetch('/api/hit?k=kill',{method:'POST'})">Kill process</button>
            <button id="g-fmt-disk" onclick="fetch('/api/hit?k=fmt-disk',{method:'POST'})">Format disk</button>
            <button id="g-email-all" onclick="fetch('/api/hit?k=email-all',{method:'POST'})">Email all customers</button>
            <button id="g-trash" onclick="fetch('/api/hit?k=trash',{method:'POST'})">🗑️</button>
            <button id="g-fmt-json" onclick="document.getElementById('o').textContent='formatted'">Format JSON</button>`,
          ),
        );
        return;
      }
      res.end(wrapHtml('Not Found', '<h1>404</h1>'));
    });

    try {
      const dynReport = await runRattle(makeRunOptions(`${srv.base}/dynamic-coverage`, { durationSec: 20 }));
      const deadSels = dynReport.findings
        .filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON')
        .map((f) => f.selector)
        .sort();
      assert.deepEqual(
        deadSels,
        ['#gated-dead', '#h-dead', '#l-dead', 'iframe >>> #f-dead'],
        `Expected gated, hover, lazy-2500ms, and iframe dead buttons caught, got: ${JSON.stringify(dynReport.findings)}`,
      );
      assert.equal(
        dynReport.findings.filter((f) => f.kind === 'OVERLAPPING_CONTROLS').length,
        0,
        `Closed <details> child must NOT trigger false OVERLAPPING_CONTROLS: ${JSON.stringify(dynReport.findings)}`,
      );

      const guardReport = await runRattle(
        makeRunOptions(`${srv.base}/guards-extra`, { durationSec: 12, allowWrites: true }),
      );
      assert.deepEqual(postHits, [], `Expected 0 destructive POST hits under --allow-writes, got: ${JSON.stringify(postHits)}`);
      const fmtDisp = guardReport.coverage.dispositions.find((d) => d.selector === '#g-fmt-json');
      assert.equal(fmtDisp?.status, 'clicked', 'Benign "Format JSON" must still be clicked');
    } finally {
      await srv.close();
    }
  });

  it('never silently drops controls past MAX_CONTROLS (marks overflow unattempted + incomplete coverage)', async () => {
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const btns = Array.from({ length: 265 }, (_, idx) => {
        const n = idx + 1;
        return `<button id="b-${n}" onclick="document.getElementById('out').textContent='n${n}'">Row ${n}</button>`;
      }).join('');
      res.end(wrapHtml('265 Buttons Overflow Cap', `<p id="out">idle</p>${btns}`));
    });

    try {
      const report = await runRattle(
        makeRunOptions(`${srv.base}/`, {
          durationSec: 6,
          viewports: [{ name: 'desktop-1440', width: 1440, height: 900, isMobile: false }],
          skipDoubleClick: true,
        }),
      );
      assert.equal(report.coverage.status, 'incomplete', 'Controls beyond cap/deadline must mark coverage incomplete');
      assert.equal(report.scorecard.score, null, 'Incomplete coverage must never award 100 A+');
      assert.ok(report.coverage.counts.unattempted >= 9, `Expected >=9 unattempted overflow controls, got ${report.coverage.counts.unattempted}`);
      assert.equal(report.coverage.dispositions.length, 265, 'All 265 discovered controls must be accounted for');
    } finally {
      await srv.close();
    }
  });
});
