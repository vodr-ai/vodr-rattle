import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { describe, it } from 'node:test';
import { detectAvailableBrowsers } from '../browser.js';
import { parseCliArgs } from '../cli.js';
import { runRattle } from '../engine.js';
import { buildAgentRepairPrompt } from '../prompt.js';
import { renderHtmlReport } from '../report.js';
import { buildReplayCommand, renderTerminalReceipt } from '../scorecard.js';
import { DEFAULT_VIEWPORTS, type RattleOptions, type RattleReport } from '../types.js';

interface TestServer {
  base: string;
  writeHits: string[];
  close: () => Promise<void>;
}

async function startCrossBrowserFixture(): Promise<TestServer> {
  const writeHits: string[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = u.pathname;
    if (p === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (p === '/api/write') {
      writeHits.push(`${req.method} ${u.searchParams.get('c') || ''}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (p === '/api/broken-500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"db down"}');
      return;
    }
    if (p === '/frame') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <button id="f-ok" onclick="document.getElementById('fo').textContent='Updated'">Update card</button>
        <button id="f-dead">Download receipt</button>
        <p id="fo">idle</p>
      </body></html>`);
      return;
    }
    if (p === '/gauntlet') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Cross-Browser Gauntlet</title>
        <style>
          body { font: 15px system-ui; padding: 16px; margin: 0; }
          [data-theme=dark] body { background: #111; color: #eee; }
          #wide-card { width: 520px; background: #fee2e2; padding: 12px; margin: 8px 0; }
          .hm { position: relative; display: inline-block; margin: 6px 0; }
          .sub { display: none; margin: 0; padding: 6px; list-style: none; border: 1px solid #888; }
          .hm:hover .sub, .hm:focus-within .sub { display: block; }
          button { padding: 8px 12px; margin: 4px; }
        </style>
      </head><body>
        <h1>Cross-Browser App</h1>
        <p id="status">idle</p>
        <div id="wide-card">Oversized mobile card causing 375px horizontal overflow</div>
        <button id="ok-btn" onclick="document.getElementById('status').textContent='worked'">Save note</button>
        <button id="theme-btn" onclick="document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark'">Toggle theme</button>
        <button id="dead-btn">Export CSV</button>
        <button id="dead-prevent">Upgrade plan</button>
        <a id="dead-404-link" href="/missing-docs">Docs</a>
        <button id="swallow-500" onclick="fetch('/api/broken-500').catch(()=>{})">Refresh metrics</button>
        <button id="crash-btn" onclick="window.__missingObj.boom()">Open billing</button>
        <button id="write-post" onclick="fetch('/api/write?c=post',{method:'POST',body:'x'}).catch(()=>{});document.getElementById('status').textContent='posted'">Apply filter</button>
        <button id="write-put" onclick="const x=new XMLHttpRequest();x.open('PUT','/api/write?c=put');x.send('x');document.getElementById('status').textContent='put'">Sync board</button>
        <button id="write-beacon" onclick="navigator.sendBeacon('/api/write?c=beacon','x');document.getElementById('status').textContent='beacon'">Mark read</button>
        <button id="write-del" onclick="fetch('/api/write?c=del',{method:'DELETE'}).catch(()=>{});document.getElementById('status').textContent='del'">Tidy row</button>
        <form id="dead-form">
          <input name="email" type="email" placeholder="you@example.com">
          <button id="dead-submit" type="submit">Subscribe</button>
        </form>
        <div class="hm">
          <span tabindex="0">Products ▾</span>
          <ul class="sub">
            <li><button id="hover-ok" onclick="document.getElementById('status').textContent='compared'">Compare</button></li>
            <li><button id="hover-dead">Request demo</button></li>
          </ul>
        </div>
        <iframe src="/frame" title="Billing widget" style="width:300px;height:120px;border:1px solid #888"></iframe>
        <div id="lazy">Loading…</div>
        <script>
          document.getElementById('dead-prevent').addEventListener('click', (e) => { e.preventDefault(); });
          document.getElementById('dead-form').addEventListener('submit', (e) => { e.preventDefault(); });
          setTimeout(() => {
            document.getElementById('lazy').innerHTML = '<button id="lazy-ok">Show</button><button id="lazy-dead">Schedule report</button>';
            document.getElementById('lazy-ok').addEventListener('click', () => { document.getElementById('status').textContent = 'lazy-ok'; });
          }, 2200);
        </script>
      </body></html>`);
      return;
    }
    if (p === '/matrix-mini') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Matrix Mini App</title>
        <style>body{font:16px system-ui;padding:16px}#wide{width:480px;background:#fde68a}</style>
      </head><body>
        <h1>Matrix Mini</h1>
        <div id="wide">Mobile overflow strip</div>
        <button id="m-ok" onclick="document.getElementById('out').textContent='ok'">Working</button>
        <button id="m-dead">Dead button</button>
        <button id="m-write" onclick="fetch('/api/write?c=matrix',{method:'POST',body:'1'}).catch(()=>{});document.getElementById('out').textContent='w'">Save draft</button>
        <p id="out">idle</p>
      </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    base: `http://127.0.0.1:${addr.port}`,
    writeHits,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeOpts(url: string, extra: Partial<RattleOptions> = {}): RattleOptions {
  return {
    url,
    headless: true,
    persona: 'raccoon',
    durationSec: 32,
    timeoutSec: 90,
    viewports: DEFAULT_VIEWPORTS,
    seed: 424242,
    loginWait: false,
    incognito: false,
    allowDestructive: false,
    skipDoubleClick: false,
    openReport: false,
    promptMode: false,
    jsonMode: true,
    ciMode: false,
    noColor: true,
    captureScreenshots: true,
    ...extra,
  };
}

describe('Cross-browser CLI parsing (--browser chrome|firefox|safari|all)', () => {
  it('parses valid --browser values and rejects invalid engines or non-chrome --attach', () => {
    assert.equal(parseCliArgs(['http://localhost:3000']).options?.browser, 'chrome');
    assert.equal(parseCliArgs(['http://localhost:3000', '--browser', 'firefox']).options?.browser, 'firefox');
    assert.equal(parseCliArgs(['http://localhost:3000', '--browser=safari']).options?.browser, 'safari');
    assert.equal(parseCliArgs(['http://localhost:3000', '--browser', 'all']).options?.browser, 'all');
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--browser', 'opera']), /Invalid --browser/);
    assert.throws(
      () => parseCliArgs(['http://localhost:3000', '--browser', 'firefox', '--attach']),
      /--attach is only supported with --browser chrome/,
    );
  });

  it('includes --browser in Replay command for non-default engines and explains INCOMPLETE coverage cleanly', () => {
    const baseReport: RattleReport = {
      tool: 'vodr-rattle',
      version: '0.2.0',
      url: 'http://127.0.0.1:3000/',
      origin: 'http://127.0.0.1:3000',
      timestamp: new Date().toISOString(),
      seed: 424242,
      persona: 'raccoon',
      headless: true,
      incognito: false,
      browserName: 'Firefox 161.0.1',
      browserEngine: 'firefox',
      scorecard: {
        score: null,
        grade: null,
        counts: { total: 0, p0: 0, p1: 0, p2: 0 },
        categoryCounts: { potemkin: 0, layout: 0, crashes: 0, network: 0 },
        deductions: [],
      },
      coverage: {
        status: 'incomplete',
        incompleteReason: 'blocked-controls',
        blockedControls: [],
        dispositions: [],
        counts: { clicked: 3, unsure: 0, deferred: 0, 'intentional-skip': 0, blocked: 0, unavailable: 0, unattempted: 2 },
      },
      stats: {
        elapsedMs: 12000,
        clicksExecuted: 3,
        controlsDiscovered: 5,
        formsFuzzed: 0,
        payloadsTested: 0,
        doubleClicksTested: 0,
        modalsInspected: 0,
        viewportsAudited: ['desktop-1440'],
        requestsObserved: 4,
        skippedSafeCount: 0,
        skippedOtherCount: 0,
      },
      findings: [],
      skippedSafe: [],
    };

    assert.match(buildReplayCommand(baseReport), /--browser firefox/);
    assert.match(buildReplayCommand({ ...baseReport, browserEngine: 'safari' }), /--browser safari/);
    assert.doesNotMatch(buildReplayCommand({ ...baseReport, browserEngine: 'chrome' }), /--browser/);

    const matrixReport: RattleReport = {
      ...baseReport,
      browserEngine: undefined,
      browserMatrix: [
        {
          engine: 'chrome',
          browserName: 'Google Chrome',
          status: 'passed',
          score: 100,
          grade: 'A+',
          coverageStatus: 'complete',
          findingsCount: 0,
          p0: 0,
          p1: 0,
          p2: 0,
          clicksExecuted: 5,
          elapsedMs: 2000,
          jsCoverageSupported: true,
          jsCoveragePct: 100,
        },
        {
          engine: 'safari',
          browserName: 'Safari 26.6',
          status: 'incomplete',
          score: null,
          grade: null,
          coverageStatus: 'incomplete',
          incompleteReason: 'blocked-controls',
          incompleteDetail: '2 deadline',
          findingsCount: 0,
          p0: 0,
          p1: 0,
          p2: 0,
          clicksExecuted: 3,
          elapsedMs: 9000,
          jsCoverageSupported: false,
        },
      ],
    };
    assert.match(buildReplayCommand(matrixReport), /--browser all/);

    const matrixReceipt = renderTerminalReceipt(matrixReport, false);
    assert.match(matrixReceipt, /INCOMPLETE.*safari incomplete \(2 deadline\)/);
    assert.match(matrixReceipt, /INCOMPLETE COVERAGE: Reason: safari incomplete \(2 deadline\)/);
    assert.match(matrixReceipt, /--browser all/);
    assert.doesNotMatch(matrixReceipt, /0 untested control\(s\)/);
    assert.doesNotMatch(matrixReceipt, /0 occluded · 0 unavailable · 0 deadline/);
  });
});

describe('Live Cross-Browser Audits (Firefox BiDi, Safari WebDriver, and --browser all Matrix)', () => {
  const available = detectAvailableBrowsers();

  it('audits real gauntlet on live Firefox (WebDriver BiDi + LoopbackGuardProxy) with 0 server writes and honest V8 N/A', async (t) => {
    if (!available.includes('firefox')) {
      t.skip('Firefox not installed on this host');
      return;
    }
    const srv = await startCrossBrowserFixture();
    try {
      const report = await runRattle(makeOpts(`${srv.base}/gauntlet`, { browser: 'firefox' }));
      assert.equal(report.browserEngine, 'firefox');
      assert.match(report.browserName, /Firefox/i);
      assert.equal(report.isolationMode, 'loopback-proxy+bidi');
      assert.equal(report.jsCoverage, undefined, 'V8 JS coverage must never be fabricated on Firefox');
      assert.deepEqual(srv.writeHits, [], `Expected 0 server writes in default Firefox mode, got: ${JSON.stringify(srv.writeHits)}`);

      const kinds = new Set(report.findings.map((f) => f.kind));
      const deadSels = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON').map((f) => f.selector);
      const deadLinkSels = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_LINK').map((f) => f.selector);
      assert.ok(deadSels.includes('#dead-btn'), `Expected #dead-btn caught in Firefox, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('#dead-prevent'), `Expected #dead-prevent caught in Firefox, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadLinkSels.includes('#dead-404-link'), `Expected HTTP 404 link #dead-404-link caught in Firefox, got ${JSON.stringify(deadLinkSels)}`);
      assert.ok(deadSels.includes('#dead-submit'), `Expected dead form #dead-submit caught in Firefox, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('#hover-dead'), `Expected CSS :hover #hover-dead caught in Firefox, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('iframe >>> #f-dead'), `Expected same-origin iframe dead button caught in Firefox, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('#lazy-dead'), `Expected lazy 2.2s #lazy-dead caught in Firefox, got ${JSON.stringify(deadSels)}`);
      assert.ok(kinds.has('MOBILE_OVERFLOW'), `Expected 375px MOBILE_OVERFLOW in Firefox, got ${JSON.stringify(Array.from(kinds))}`);
      assert.ok(kinds.has('SWALLOWED_HTTP_ERROR'), `Expected SWALLOWED_HTTP_ERROR in Firefox, got ${JSON.stringify(Array.from(kinds))}`);
      assert.ok(kinds.has('UNCAUGHT_EXCEPTION'), `Expected UNCAUGHT_EXCEPTION in Firefox, got ${JSON.stringify(Array.from(kinds))}`);
      assert.ok(!deadSels.includes('#ok-btn') && !deadSels.includes('#theme-btn'), 'Working controls must have 0 false positives in Firefox');
      assert.ok(report.findings.some((f) => Boolean(f.screenshotBase64)), 'Expected real PNG screenshot evidence on Firefox');

      const receipt = renderTerminalReceipt(report);
      assert.match(receipt, /V8 coverage is Chromium-only/);
    } finally {
      await srv.close();
    }
  });

  it('audits real gauntlet on live macOS Safari (safaridriver + reverse-proxy wire guard) with 0 server writes and honest V8 N/A', async (t) => {
    if (process.platform !== 'darwin' || !available.includes('safari')) {
      t.skip('Safari / safaridriver not available on this host');
      return;
    }
    const srv = await startCrossBrowserFixture();
    try {
      const report = await runRattle(makeOpts(`${srv.base}/gauntlet`, { browser: 'safari' }));
      assert.equal(report.browserEngine, 'safari');
      assert.match(report.browserName, /Safari/i);
      assert.equal(report.isolationMode, 'reverse-loopback-proxy');
      assert.equal(report.jsCoverage, undefined, 'V8 JS coverage must never be fabricated on Safari');
      assert.deepEqual(srv.writeHits, [], `Expected 0 server writes in default Safari mode, got: ${JSON.stringify(srv.writeHits)}`);

      const kinds = new Set(report.findings.map((f) => f.kind));
      const deadSels = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_BUTTON').map((f) => f.selector);
      const deadLinkSels = report.findings.filter((f) => f.kind === 'POTEMKIN_DEAD_LINK').map((f) => f.selector);
      assert.ok(deadSels.includes('#dead-btn'), `Expected #dead-btn caught in Safari, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('#dead-prevent'), `Expected #dead-prevent caught in Safari, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadLinkSels.includes('#dead-404-link'), `Expected HTTP 404 link #dead-404-link caught in Safari, got ${JSON.stringify(deadLinkSels)}`);
      assert.ok(deadSels.includes('#dead-submit'), `Expected dead form #dead-submit caught in Safari, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('#hover-dead'), `Expected CSS :hover #hover-dead caught in Safari, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('iframe >>> #f-dead'), `Expected same-origin iframe dead button caught in Safari, got ${JSON.stringify(deadSels)}`);
      assert.ok(deadSels.includes('#lazy-dead'), `Expected lazy 2.2s #lazy-dead caught in Safari, got ${JSON.stringify(deadSels)}`);
      assert.ok(kinds.has('MOBILE_OVERFLOW'), `Expected 375px MOBILE_OVERFLOW in Safari, got ${JSON.stringify(Array.from(kinds))}`);
      assert.ok(kinds.has('SWALLOWED_HTTP_ERROR'), `Expected SWALLOWED_HTTP_ERROR in Safari, got ${JSON.stringify(Array.from(kinds))}`);
      assert.ok(kinds.has('UNCAUGHT_EXCEPTION'), `Expected UNCAUGHT_EXCEPTION in Safari, got ${JSON.stringify(Array.from(kinds))}`);
      assert.ok(!deadSels.includes('#ok-btn') && !deadSels.includes('#theme-btn'), 'Working controls must have 0 false positives in Safari');
      assert.ok(report.findings.some((f) => Boolean(f.screenshotBase64)), 'Expected real PNG screenshot evidence on Safari');

      const receipt = renderTerminalReceipt(report);
      assert.match(receipt, /V8 coverage is Chromium-only/);
    } finally {
      await srv.close();
    }
  });

  it('runs --browser all multi-browser matrix across Chrome + Firefox + Safari with unified matrix receipt, HTML report, and prompt', async () => {
    const srv = await startCrossBrowserFixture();
    try {
      const report = await runRattle(
        makeOpts(`${srv.base}/matrix-mini`, {
          browser: 'all',
          durationSec: 12,
          skipDoubleClick: true,
        }),
      );
      assert.deepEqual(srv.writeHits, [], `Expected 0 server writes across --browser all, got: ${JSON.stringify(srv.writeHits)}`);
      assert.ok(Array.isArray(report.browserMatrix) && report.browserMatrix.length >= 2, 'Expected browserMatrix entries');

      const byEngine = new Map(report.browserMatrix.map((m) => [m.engine, m]));
      for (const eng of available) {
        const entry = byEngine.get(eng);
        assert.ok(entry, `Missing matrix entry for installed browser "${eng}"`);
        assert.notEqual(entry.status, 'unavailable', `Installed browser "${eng}" failed: ${entry.error}`);
        assert.equal(entry.findingsCount, 2, `Expected exact 2 findings (dead button + mobile overflow, no synthetic 403 FP) on ${eng}, got ${entry.findingsCount}`);
        assert.equal(entry.jsCoverageSupported, eng === 'chrome', `V8 coverage must be true ONLY on chrome (${eng})`);
      }

      const receipt = renderTerminalReceipt(report);
      const html = renderHtmlReport(report);
      const prompt = buildAgentRepairPrompt(report);
      assert.match(receipt, /CROSS-BROWSER MATRIX/);
      assert.match(receipt, /--browser all/);
      assert.match(html, /Cross-Browser Matrix/);
      assert.match(prompt, /Cross-browser matrix:/);
    } finally {
      await srv.close();
    }
  });
});
