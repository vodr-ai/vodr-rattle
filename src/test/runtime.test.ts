import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchOrAttachBrowser, type BrowserSession } from '../browser.js';
import { sleep } from '../cdp.js';
import type {
  AssetAndLocalhostScanResult,
  ClickProbeResult,
  ClickStateSnapshot,
  DiscoveredControl,
  DiscoveredForm,
  DiscoveredRoute,
  KeyboardA11yInspection,
  LayoutXrayBundle,
  LivePreClickInspection,
  ModalDismissInspection,
  PreconditionResult,
  Soft404CheckResult,
} from '../runtime/dom.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const buildScriptPath = path.join(repoRoot, 'scripts', 'build-runtime.mjs');
const bundlePath = path.join(repoRoot, 'dist', 'runtime.bundle.js');
const tempPartsDir = path.join(repoRoot, 'dist', 'runtime-parts');

interface TestServer {
  baseUrl: string;
  origin: string;
  close(): Promise<void>;
}

function startRuntimeFixtureServer(): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    let baseUrl = '';
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (pathname === '/api/slow') {
        const delayMs = Math.min(800, Math.max(20, Number(urlObj.searchParams.get('ms') || '160')));
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, delayMs }));
        }, delayMs);
        return;
      }

      if (pathname === '/missing-img.png') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }

      if (pathname === '/shadow-dom') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Shadow DOM Fixture</title></head>
<body>
  <button id="light-btn">Light Action</button>
  <details id="closed-details">
    <summary id="details-summary">Toggle Details</summary>
    <button id="inside-closed-details" style="display:block;width:100px;height:30px">Hidden Inside Details</button>
  </details>
  <div role="listbox" id="lb-container" style="cursor:pointer;padding:8px;border:1px solid #ccc;width:140px;height:60px">
    <div role="option" id="lb-option-1" style="padding:4px">Option A</div>
  </div>
  <span role="link" id="aria-link" tabindex="0" style="display:inline-block;padding:4px 8px">Aria Link</span>
  <div role="treeitem" id="aria-treeitem" tabindex="0" style="display:inline-block;padding:4px 8px">Tree Item</div>

  <outer-widget id="outer-host"></outer-widget>
  <shadow-modal-host id="modal-host">
    <button id="slotted-dialog-btn">Slotted Dialog Action</button>
    <button id="slotted-close-btn">Close</button>
  </shadow-modal-host>

  <script>
    const outer = document.getElementById('outer-host');
    const outerSr = outer.attachShadow({ mode: 'open' });
    outerSr.innerHTML = \`
      <div class="nested-wrap"><button>Nested First</button></div>
      <button>Top Shadow First</button>
      <button>Top Shadow Second</button>
      <inner-card></inner-card>
    \`;
    const inner = outerSr.querySelector('inner-card');
    const innerSr = inner.attachShadow({ mode: 'open' });
    innerSr.innerHTML = '<button id="deep-save">Deep Shadow Save</button>';

    const modalHost = document.getElementById('modal-host');
    const modalSr = modalHost.attachShadow({ mode: 'open' });
    modalSr.innerHTML = '<div role="dialog" aria-modal="true" style="padding:12px;border:1px solid #000"><slot></slot></div>';
  </script>
</body>
</html>`);
        return;
      }

      if (pathname === '/base-and-svg') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Base &amp; SVG Fixture</title>
  <base href="${baseUrl}/app/">
</head>
<body style="margin:0;padding:24px">
  <span id="lbl-ref">Annual Billing</span>
  <nav>
    <a id="rel-link" href="reports/q1" aria-labelledby="lbl-ref" data-testid="nav-q1" data-action="open-report" title="Q1 Title">Q1 Report</a>
    <a id="hash-stub" href="#section-1">Hash Stub</a>
    <a id="js-stub" href="javascript:void(0)">JS Stub</a>
    <a id="mailto-stub" href="mailto:team@example.com">Email</a>
  </nav>

  <div style="position:relative;margin-top:20px;width:220px;height:60px">
    <svg width="200" height="50" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <a id="svg-nav-anchor" xlink:href="svg-target" class="svg-nav-link" aria-label="SVG Target">
        <rect x="0" y="0" width="180" height="44" fill="#2563eb"></rect>
        <text x="16" y="28" fill="#ffffff">SVG Link</text>
      </a>
    </svg>
  </div>

  <div style="position:relative;margin-top:20px;width:200px;height:50px">
    <button id="under-btn" style="position:absolute;left:0;top:0;width:160px;height:40px">Underlying</button>
    <button id="cover-btn" data-action="delete-item" style="position:absolute;left:0;top:0;width:160px;height:40px;z-index:5">Cover Delete</button>
  </div>

  <svg width="160" height="40" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <a id="svg-localhost-leak" xlink:href="http://localhost:3000/secret-admin">
      <rect x="0" y="0" width="150" height="32" fill="#dc2626"></rect>
      <text x="10" y="22" fill="#ffffff">Leak</text>
    </a>
  </svg>

  <shadow-asset-host id="asset-host"></shadow-asset-host>
  <script>
    const ah = document.getElementById('asset-host');
    const sr = ah.attachShadow({ mode: 'open' });
    sr.innerHTML = '<img id="broken-shadow-img" src="/missing-img.png" alt="Broken Icon" width="40" height="40">';
  </script>
</body>
</html>`);
        return;
      }

      if (pathname === '/frameworks-a11y') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Frameworks &amp; A11y Fixture</title></head>
<body style="padding:20px">
  <div id="svelte-single" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">Svelte Single</div>
  <div id="svelte-tuple-real" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">Svelte Tuple Real</div>
  <div id="svelte-tuple-empty" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">Svelte Tuple Empty</div>
  <div id="vue-sym-empty" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">Vue Sym Empty</div>
  <div id="vue-sym-real" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">Vue Sym Real</div>
  <div id="angular-bare" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">Angular Bare</div>
  <div id="blink-empty-attr" role="button" tabindex="0" onclick="" onkeydown="" style="display:inline-block;padding:8px 12px;cursor:pointer">Blink Empty</div>
  <div id="react-btn" role="button" tabindex="0" style="display:inline-block;padding:8px 12px;cursor:pointer">React Fiber Btn</div>
  <custom-slot-card id="slot-card" role="button" style="display:inline-block;padding:8px 12px;cursor:pointer">
    <button id="slotted-native-btn">Native Inside Slot</button>
  </custom-slot-card>

  <script>
    // Svelte 5 click + keydown handlers
    const sSingle = document.getElementById('svelte-single');
    sSingle.__click = () => { window.__counter = (window.__counter || 0) + 1; };
    sSingle.__keydown = () => { window.__counter = (window.__counter || 0) + 1; };
    sSingle.__svelte_meta = { loc: { file: '/workspace/src/components/SvelteWidget.svelte', line: 41 } };

    const sTupleReal = document.getElementById('svelte-tuple-real');
    sTupleReal.__click = [(e, data) => { document.body.dataset.last = String(data.id); }, { id: 1 }];
    sTupleReal.__keydown = [(e, data) => { if (e.key === 'Enter') document.body.dataset.last = String(data.id); }, { id: 1 }];

    const sTupleEmpty = document.getElementById('svelte-tuple-empty');
    sTupleEmpty.__click = [() => {}, { id: 2 }];
    sTupleEmpty.__keydown = [() => { /* noop */ }, { id: 2 }];

    // Vue 3 Symbol('_vei') invoker functions (callable fn WITH .value!)
    const veiSym = Symbol('_vei');
    const makeVueInvoker = (fn) => {
      const invoker = function (e) { return invoker.value(e); };
      invoker.value = fn;
      return invoker;
    };

    const vEmpty = document.getElementById('vue-sym-empty');
    vEmpty[veiSym] = {
      onClick: makeVueInvoker(() => {}),
      onKeydown: makeVueInvoker(() => undefined),
    };
    vEmpty.__vueParentComponent = { type: { name: 'EmptyVueCard', __file: '/repo/src/components/EmptyVueCard.vue' } };

    const vReal = document.getElementById('vue-sym-real');
    vReal[veiSym] = {
      onClick: makeVueInvoker(() => { document.body.dataset.vueClicked = 'true'; }),
      onKeydown: makeVueInvoker((e) => { if (e.key === 'Enter') document.body.dataset.vueKey = 'true'; }),
    };

    // Angular __ngContext__ without real click listener must NOT blanket-pass as 'real'
    const ngEl = document.getElementById('angular-bare');
    ngEl.__ngContext__ = [null, null, null, null, null, null, null, null, {}];

    // React Fiber + Props attribution
    const rEl = document.getElementById('react-btn');
    function CheckoutButton() {}
    rEl['__reactProps$abc123'] = {
      onClick: () => { document.body.dataset.reactOk = 'true'; },
      onKeyDown: () => { document.body.dataset.reactKey = 'true'; },
    };
    rEl['__reactFiber$abc123'] = {
      type: 'div',
      _debugSource: { fileName: '/repo/src/components/CheckoutButton.tsx', lineNumber: 88 },
      _debugOwner: { type: CheckoutButton },
    };

    // Custom element with slotted native button
    const slotCard = document.getElementById('slot-card');
    const scSr = slotCard.attachShadow({ mode: 'open' });
    scSr.innerHTML = '<div class="wrap"><slot></slot></div>';
  </script>
</body>
</html>`);
        return;
      }

      if (pathname === '/soft404') {
        const variant = urlObj.searchParams.get('v') || 'title-h1';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (variant === 'title-h1') {
          res.end(`<!doctype html><html><head><title>404 — Acme</title></head><body><h1>404 Error</h1><p>Sorry.</p></body></html>`);
        } else if (variant === 'aside-h2') {
          res.end(`<!doctype html><html><head><title>Acme App</title></head><body><aside><h1>Acme Brand</h1></aside><main><h2>Page Not Found</h2><p>We could not locate that route.</p></main></body></html>`);
        } else if (variant === 'shadow-style') {
          res.end(`<!doctype html><html><head><title>Not Found</title></head><body><h1>404 Not Found</h1><styled-card id="sc"></styled-card><script>
            const sr = document.getElementById('sc').attachShadow({ mode: 'open' });
            const bigCss = '/* ' + 'x'.repeat(3000) + ' */ .card { color: red; }';
            sr.innerHTML = '<style>' + bigCss + '</style><p>Missing item</p>';
          </script></body></html>`);
        } else if (variant === 'monitor-neg') {
          res.end(`<!doctype html><html><head><title>404 Error Monitor</title></head><body><h1>404 Error Monitor</h1><p>Live status board for 404 metrics.</p></body></html>`);
        } else if (variant === 'troubleshoot-neg') {
          res.end(`<!doctype html><html><head><title>404 Troubleshooting</title></head><body><h1>404 Troubleshooting</h1><p>Steps to resolve routing issues.</p></body></html>`);
        } else {
          res.end(`<!doctype html><html><head><title>Why am I seeing a 404?</title></head><body><h1>Why am I seeing a 404?</h1><p>Check your route configuration.</p></body></html>`);
        }
        return;
      }

      if (pathname === '/preconditions') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Preconditions Fixture</title></head>
<body style="margin:0;height:2400px;padding-top:90px">
  <header style="position:fixed;top:0;left:0;right:0;height:80px;background:#111;color:#fff;z-index:20">Sticky Header</header>

  <button id="top-under-header" style="margin-top:10px;display:block;width:160px;height:36px">Back to top</button>

  <div style="margin-top:320px">
    <button id="top-safe" style="display:block;width:160px;height:36px">Back to top</button>
  </div>

  <form id="auth-form" style="margin-top:40px">
    <input id="outer-username" type="text" placeholder="Username" />
    <div class="password-row" style="margin-top:8px">
      <input id="secret-pw" type="password" placeholder="Password" />
      <button type="button" id="clear-pw-btn">Clear</button>
    </div>
  </form>

  <div class="search-box" role="search" style="margin-top:24px">
    <input id="filter-search" type="search" placeholder="Search items" />
    <button type="button" id="clear-search-btn">Clear</button>
  </div>
</body>
</html>`);
        return;
      }

      if (pathname === '/layout-and-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Layout &amp; Modal Fixture</title>
  <style>
    body { margin: 0; font-family: sans-serif; }
    .wide-culprit { min-width: 520px; height: 40px; background: #fee2e2; }
    .clipped-line { width: 80px; overflow-x: hidden; white-space: nowrap; }
    .overlap-wrap { position: relative; height: 60px; }
    .overlap-a { position: absolute; left: 10px; top: 10px; width: 100px; height: 36px; }
    .overlap-b { position: absolute; left: 50px; top: 10px; width: 100px; height: 36px; }
    .phantom-box { width: 100px; height: 30px; }
    .fixed-hdr { position: fixed; top: 0; left: 0; right: 0; height: 60px; z-index: 50; background: #1e293b; color: #fff; }
    .sc-wrap { position: relative; z-index: 1; margin-top: 20px; }
    .trapped-dlg { position: fixed; top: 10px; left: 10px; width: 240px; height: 120px; z-index: 999; background: #fff; border: 2px solid #000; }
  </style>
</head>
<body>
  <header class="fixed-hdr">App Header</header>
  <div class="wide-culprit" style="margin-top:70px">Very wide overflow bar</div>
  <p class="clipped-line">This text is definitely much longer than eighty pixels and gets clipped</p>
  <div class="overlap-wrap">
    <button class="overlap-a">Alpha</button>
    <button class="overlap-b">Beta</button>
  </div>
  <nav id="wrapped-inline-nav" style="width:260px;line-height:1.5;margin-top:8px">
    <a id="wrap-lnk-1" href="/a">Documentation</a>
    <a id="wrap-lnk-2" href="/b">Changelog</a>
    <a id="wrap-lnk-3" href="/c">Legacy Enterprise Pricing Guide</a>
    <a id="wrap-lnk-4" href="/d">Status Report</a>
  </nav>
  <div class="phantom-box z-80">Phantom Z</div>

  <div class="sc-wrap">
    <div role="dialog" aria-modal="true" class="trapped-dlg">
      <p>Trapped Modal</p>
      <form method="get" action="/noop">
        <input name="method" value="shadowed" />
        <button type="button" id="safe-dismiss" aria-label="Close modal">Close</button>
      </form>
    </div>
  </div>

  <div id="pop-1" popover="manual">Popover One</div>
  <div id="pop-2" popover="manual">Popover Two</div>

  <form id="contact-form" action="/submit-contact" method="post" style="margin-top:160px">
    <input name="email" type="email" placeholder="you@example.com" />
    <input name="qty" type="number" />
    <button type="submit" id="contact-submit">Send</button>
  </form>
</body>
</html>`);
        return;
      }

      if (pathname === '/async-and-teardown') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Async &amp; Teardown Fixture</title></head>
<body style="padding:20px">
  <button id="probe-btn">Trigger Effects</button>
  <div id="output">idle</div>
  <form id="td-form"><input id="td-input" type="text" /><button type="submit">Go</button></form>
  <div role="dialog" aria-modal="true" style="width:120px;height:60px"><button id="td-close">Close</button></div>
  <shadow-td id="td-shadow"></shadow-td>
  <script>
    const sr = document.getElementById('td-shadow').attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="td-shadow-btn">Shadow Button</button>';
    document.getElementById('probe-btn').addEventListener('click', () => {
      document.getElementById('output').textContent = 'updated';
      localStorage.setItem('rattle_test_k', '1');
      console.log('TODO button clicked');
      alert('Coming soon');
    });
  </script>
</body>
</html>`);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>OK</title></head><body><p>OK</p></body></html>');
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind fixture server'));
        return;
      }
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        baseUrl,
        origin: baseUrl,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.closeAllConnections();
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

describe('Compiled Browser Runtime (src/runtime -> dist/runtime.bundle.js)', () => {
  let server: TestServer;
  let session: BrowserSession;
  let runtimeBundle = '';

  before(async () => {
    execFileSync(process.execPath, [buildScriptPath], { cwd: repoRoot, stdio: 'pipe' });
    assert.ok(fs.existsSync(bundlePath), 'dist/runtime.bundle.js must exist after build');
    assert.equal(fs.existsSync(tempPartsDir), false, 'dist/runtime-parts/ must be cleaned up');
    runtimeBundle = fs.readFileSync(bundlePath, 'utf8');
    assert.ok(runtimeBundle.length > 5_000, 'Runtime bundle must be non-trivial');
    new Function(runtimeBundle);

    server = await startRuntimeFixtureServer();
    session = await launchOrAttachBrowser({
      headless: true,
      incognito: false,
      targetUrl: `${server.baseUrl}/`,
    });
    await session.cdp.send('Page.enable');
    await session.cdp.send('Runtime.enable');
  });

  after(async () => {
    try {
      if (session) await session.close();
    } finally {
      if (server) await server.close();
    }
  });

  async function loadAndInject(routePath: string): Promise<void> {
    const { cdp } = session;
    await cdp.send('Page.navigate', { url: `${server.baseUrl}${routePath}` });
    await sleep(320);
    await cdp.evaluate(runtimeBundle, false);
    // Verify idempotency on double injection
    await cdp.evaluate(runtimeBundle, false);
    const installed = await cdp.evaluate<boolean>(
      'Boolean(window.__rattle && window.__vodrRattleProbe && window.__vodrRattleSourceMap)',
      false,
    );
    assert.equal(installed, true, 'Runtime globals must be mounted after injection');
  }

  it('discovers open Shadow DOM, :host > selectors, slotted shadow dialogs, and excludes closed <details> & [role="listbox"]', async () => {
    await loadAndInject('/shadow-dom');
    const { cdp } = session;

    const topLevelControls = await cdp.evaluate<DiscoveredControl[]>(
      'window.__rattle.discoverControls()',
      false,
    );
    const ids = new Set(topLevelControls.map((c) => c.id));
    const texts = new Set(topLevelControls.map((c) => c.text));

    assert.ok(ids.has('light-btn'), 'Should discover light DOM button');
    assert.ok(ids.has('details-summary'), 'Should discover closed <details> summary');
    assert.equal(ids.has('inside-closed-details'), false, 'Must exclude controls inside closed <details>');
    assert.equal(ids.has('lb-container'), false, 'Must exclude [role="listbox"] container');
    assert.ok(ids.has('lb-option-1'), 'Should discover [role="option"] inside listbox');
    assert.ok(ids.has('aria-link'), 'Should discover [role="link"]');
    assert.ok(ids.has('aria-treeitem'), 'Should discover [role="treeitem"]');
    assert.ok(ids.has('deep-save'), 'Should pierce nested open Shadow DOM');
    assert.ok(texts.has('Top Shadow First'), 'Should discover top-level shadow button');
    assert.equal(
      ids.has('slotted-dialog-btn'),
      false,
      'Must exclude slotted light-DOM button inside shadow dialog from default discovery',
    );

    const dialogControls = await cdp.evaluate<DiscoveredControl[]>(
      'window.__rattle.discoverControls({ insideDialogOnly: true })',
      false,
    );
    assert.ok(
      dialogControls.some((c) => c.id === 'slotted-dialog-btn'),
      'Should discover slotted light-DOM button when insideDialogOnly: true',
    );
    assert.equal(
      dialogControls.some((c) => c.id === 'slotted-close-btn'),
      false,
      'Must exclude modal dismiss Close button from insideDialogOnly controls',
    );

    const shadowRoundTrip = await cdp.evaluate<{
      composedParentTag: string;
      topBtnSelector: string;
      resolvedTopText: string;
      resolvedDeepId: string;
    }>(
      `(() => {
        const slotted = document.getElementById('slotted-dialog-btn');
        const parent = window.__rattle.dom.getComposedParent(slotted);
        const sr = document.getElementById('outer-host').shadowRoot;
        const topBtn = sr.children[1];
        const sel = window.__rattle.dom.buildStableSelector(topBtn);
        const resolvedTop = window.__rattle.dom.querySelectorDeep(sel);
        const resolvedDeep = window.__rattle.dom.querySelectorDeep('#outer-host >>> inner-card >>> #deep-save');
        return {
          composedParentTag: parent ? parent.tagName : '',
          topBtnSelector: sel,
          resolvedTopText: resolvedTop ? resolvedTop.textContent.trim() : '',
          resolvedDeepId: resolvedDeep ? resolvedDeep.id : '',
        };
      })()`,
      false,
    );

    assert.equal(shadowRoundTrip.composedParentTag, 'SLOT', 'getComposedParent must check assignedSlot BEFORE parentElement');
    assert.match(shadowRoundTrip.topBtnSelector, /:host\s*>/, 'Top-level ambiguous shadow child must use :host > specificity');
    assert.equal(shadowRoundTrip.resolvedTopText, 'Top Shadow First', 'querySelectorDeep must round-trip :host > tag:nth-of-type(N)');
    assert.equal(shadowRoundTrip.resolvedDeepId, 'deep-save', 'querySelectorDeep must resolve chained >>> selectors');
  });

  it('handles <base href>, SVG <a xlink:href>, SVGAnimatedString className, livePreClickInspect, routes, and shadow assets', async () => {
    await loadAndInject('/base-and-svg');
    const { cdp } = session;

    const controls = await cdp.evaluate<DiscoveredControl[]>('window.__rattle.discoverControls()', false);
    const relLink = controls.find((c) => c.id === 'rel-link');
    const svgLink = controls.find((c) => c.id === 'svg-nav-anchor');
    const hashStub = controls.find((c) => c.id === 'hash-stub');
    const jsStub = controls.find((c) => c.id === 'js-stub');
    const mailtoStub = controls.find((c) => c.id === 'mailto-stub');
    const underBtn = controls.find((c) => c.id === 'under-btn');

    assert.ok(relLink, 'Relative link must be discovered');
    assert.equal(relLink.href, `${server.baseUrl}/app/reports/q1`, 'Relative link must resolve against <base href>');
    assert.equal(relLink.ariaLabelledByText, 'Annual Billing');

    assert.ok(svgLink, 'SVG <a xlink:href> must be discovered');
    assert.equal(svgLink.href, `${server.baseUrl}/app/svg-target`, 'SVG xlink:href must resolve against <base href>');
    assert.equal(svgLink.className, 'svg-nav-link', 'SVGAnimatedString className must be read cleanly');

    assert.equal(hashStub?.href, '#section-1', 'Raw # fragment stub must be preserved');
    assert.equal(jsStub?.href, 'javascript:void(0)', 'Raw javascript: stub must be preserved');
    assert.equal(mailtoStub?.href, 'mailto:team@example.com', 'Raw mailto: stub must be preserved');

    assert.ok(underBtn, 'Underlying button must be discovered');
    const preClick = await cdp.evaluate<LivePreClickInspection | null>(
      `window.__rattle.livePreClickInspect(${JSON.stringify(underBtn.rattleId)}, ${underBtn.rect.x + 20}, ${underBtn.rect.y + 20})`,
      false,
    );
    assert.ok(preClick, 'livePreClickInspect(rattleId, cx, cy) must return snapshot');
    assert.equal(preClick.target.candidate.id, 'under-btn');
    assert.equal(preClick.hit?.candidate.id, 'cover-btn', 'Hit-test must detect covering control');
    assert.equal(preClick.hit?.candidate.dataAction, 'delete-item');

    const svgPreClick = await cdp.evaluate<LivePreClickInspection | null>(
      `window.__rattle.livePreClickInspect(${JSON.stringify(svgLink.rattleId)})`,
      false,
    );
    assert.equal(svgPreClick?.target.href, `${server.baseUrl}/app/svg-target`);
    assert.equal(svgPreClick?.target.candidate.className, 'svg-nav-link');

    const routes = await cdp.evaluate<DiscoveredRoute[]>(
      `window.__rattle.discoverRoutes(${JSON.stringify(server.origin)})`,
      false,
    );
    const q1Route = routes.find((r) => r.route === '/app/reports/q1');
    const svgRoute = routes.find((r) => r.route === '/app/svg-target');
    assert.ok(q1Route, 'discoverRoutes must resolve relative href against <base href>');
    assert.equal(q1Route.candidate.dataTestId, 'nav-q1');
    assert.equal(q1Route.candidate.dataAction, 'open-report');
    assert.equal(q1Route.candidate.ariaLabelledByText, 'Annual Billing');
    assert.ok(svgRoute, 'discoverRoutes must include SVG <a xlink:href>');
    assert.equal(svgRoute.candidate.className, 'svg-nav-link');

    const scan = await cdp.evaluate<AssetAndLocalhostScanResult>(
      'window.__rattle.scanAssetsAndLocalhost(true)',
      false,
    );
    assert.ok(
      scan.brokenAssets.some((a) => a.src.includes('/missing-img.png')),
      'scanAssetsAndLocalhost must detect broken <img> inside open Shadow DOM',
    );
    assert.ok(
      scan.localhostLeaks.some((l) => l.url === 'http://localhost:3000/secret-admin' && l.attr === 'href'),
      'scanAssetsAndLocalhost must detect hardcoded localhost leak on SVG <a xlink:href>',
    );
  });

  it('detects Svelte 5, Vue 3 Symbol("_vei"), React Fiber, rejects Angular blanket __ngContext__ & Blink empty onkeydown=""', async () => {
    await loadAndInject('/frameworks-a11y');
    const { cdp } = session;

    const controls = await cdp.evaluate<DiscoveredControl[]>('window.__rattle.discoverControls()', false);
    const byId = new Map(controls.map((c) => [c.id, c]));

    const handlerResults = await cdp.evaluate<Record<string, string>>(
      `(() => {
        const ids = ['svelte-single', 'svelte-tuple-real', 'svelte-tuple-empty', 'vue-sym-empty', 'vue-sym-real', 'angular-bare', 'blink-empty-attr', 'react-btn'];
        const out = {};
        for (const id of ids) {
          out[id] = window.__rattle.detectFrameworkHandler(document.getElementById(id));
        }
        return out;
      })()`,
      false,
    );

    assert.equal(handlerResults['svelte-single'], 'real');
    assert.equal(handlerResults['svelte-tuple-real'], 'real');
    assert.equal(handlerResults['svelte-tuple-empty'], 'empty');
    assert.equal(handlerResults['vue-sym-empty'], 'empty', 'Vue 3 Symbol("_vei") invoker with empty .value must be empty, not real');
    assert.equal(handlerResults['vue-sym-real'], 'real');
    assert.equal(handlerResults['angular-bare'], 'none', 'Angular __ngContext__ alone must NOT blanket-pass as real');
    assert.equal(handlerResults['blink-empty-attr'], 'empty', 'Blink empty onclick="" must be empty, not real');
    assert.equal(handlerResults['react-btn'], 'real');

    const checkA11y = async (id: string): Promise<KeyboardA11yInspection> => {
      const ctrl = byId.get(id);
      assert.ok(ctrl, `Control #${id} must be discovered`);
      return cdp.evaluate<KeyboardA11yInspection>(
        `window.__rattle.inspectKeyboardA11y(${JSON.stringify(ctrl.rattleId)})`,
        false,
      );
    };

    assert.equal((await checkA11y('svelte-single')).hasInlineKeyHandler, true);
    assert.equal((await checkA11y('svelte-tuple-real')).hasInlineKeyHandler, true);
    assert.equal((await checkA11y('svelte-tuple-empty')).hasInlineKeyHandler, false);
    assert.equal((await checkA11y('vue-sym-empty')).hasInlineKeyHandler, false);
    assert.equal((await checkA11y('vue-sym-real')).hasInlineKeyHandler, true);
    assert.equal((await checkA11y('blink-empty-attr')).hasInlineKeyHandler, false, 'Blink empty onkeydown="" must NOT count as a real keyboard handler');
    assert.equal((await checkA11y('react-btn')).hasInlineKeyHandler, true);

    const slotCardA11y = await cdp.evaluate<KeyboardA11yInspection>(
      `(() => {
        const el = document.getElementById('slot-card');
        el.setAttribute('data-vodr-rattle-id', 'manual-slot-card');
        return window.__rattle.inspectKeyboardA11y('manual-slot-card');
      })()`,
      false,
    );
    assert.equal(slotCardA11y.nonSemantic, false, 'Element wrapping slotted native <button> must not be flagged non-semantic');

    const attrs = await cdp.evaluate<{
      react: { framework?: string; componentName?: string; sourceFile?: string; sourceLine?: number };
      vue: { framework?: string; componentName?: string; sourceFile?: string };
      svelte: { framework?: string; sourceFile?: string; sourceLine?: number };
    }>(
      `({
        react: window.__rattle.sourceMap.getAttribution(document.getElementById('react-btn')),
        vue: window.__rattle.sourceMap.getAttribution(document.getElementById('vue-sym-empty')),
        svelte: window.__rattle.sourceMap.getAttribution(document.getElementById('svelte-single')),
      })`,
      false,
    );
    assert.equal(attrs.react.framework, 'react');
    assert.equal(attrs.react.componentName, 'CheckoutButton');
    assert.equal(attrs.react.sourceFile, 'src/components/CheckoutButton.tsx');
    assert.equal(attrs.react.sourceLine, 88);
    assert.equal(attrs.vue.framework, 'vue');
    assert.equal(attrs.vue.componentName, 'EmptyVueCard');
    assert.equal(attrs.svelte.framework, 'svelte');
    assert.equal(attrs.svelte.sourceLine, 42);
  });

  it('enforces Soft 404 R1-R3 positive and negative rules including chrome headings and shadow <style> stripping', async () => {
    const cases: Array<{ v: string; expect404: boolean; expectedHeading?: string }> = [
      { v: 'title-h1', expect404: true, expectedHeading: '404 Error' },
      { v: 'aside-h2', expect404: true, expectedHeading: 'Page Not Found' },
      { v: 'shadow-style', expect404: true, expectedHeading: '404 Not Found' },
      { v: 'monitor-neg', expect404: false },
      { v: 'troubleshoot-neg', expect404: false },
      { v: 'question-neg', expect404: false },
    ];

    for (const tc of cases) {
      await loadAndInject(`/soft404?v=${tc.v}`);
      const res = await session.cdp.evaluate<Soft404CheckResult>('window.__rattle.checkSoft404()', false);
      assert.equal(res.isSoft404, tc.expect404, `Soft404 variant=${tc.v} mismatch (reason=${res.reason})`);
      if (tc.expectedHeading) {
        assert.equal(res.heading, tc.expectedHeading, `Soft404 heading mismatch for ${tc.v}`);
      }
      if (tc.v === 'shadow-style') {
        assert.ok(res.bodyTextLen < 500, `Shadow <style> must be stripped from bodyTextLen (got ${res.bodyTextLen})`);
      }
    }
  });

  it('enforces Preconditions: sticky-header clearance/rollback and password non-escalation', async () => {
    await loadAndInject('/preconditions');
    const { cdp } = session;

    const controls = await cdp.evaluate<DiscoveredControl[]>('window.__rattle.discoverControls()', false);
    const byId = new Map(controls.map((c) => [c.id, c]));

    const underHeader = byId.get('top-under-header')!;
    const safeTop = byId.get('top-safe')!;
    const clearPw = byId.get('clear-pw-btn')!;
    const clearSearch = byId.get('clear-search-btn')!;

    // 1. Button right below 80px fixed header must NOT be scrolled underneath header
    const resUnder = await cdp.evaluate<{ res: PreconditionResult; scrollY: number }>(
      `(() => {
        window.scrollTo(0, 0);
        const res = window.__rattle.applyPrecondition(${JSON.stringify(underHeader.rattleId)});
        return { res, scrollY: window.scrollY };
      })()`,
      false,
    );
    assert.equal(resUnder.res.applied, null, 'Must refuse/rollback scroll when sticky header would occlude Back to top');
    assert.equal(resUnder.scrollY, 0, 'window.scrollY must remain 0 after sticky-header guard');

    // 2. Button with safe vertical clearance scrolls down cleanly
    const resSafe = await cdp.evaluate<{ res: PreconditionResult; scrollY: number }>(
      `(() => {
        window.scrollTo(0, 0);
        const res = window.__rattle.applyPrecondition(${JSON.stringify(safeTop.rattleId)});
        return { res, scrollY: window.scrollY };
      })()`,
      false,
    );
    assert.equal(resSafe.res.applied, 'scroll-down');
    assert.ok(resSafe.scrollY >= 24, `Expected scrollY >= 24, got ${resSafe.scrollY}`);

    // 3. Clear button next to <input type="password"> must NOT escalate to outer form text input
    const resPw = await cdp.evaluate<{ res: PreconditionResult; outerVal: string; pwVal: string }>(
      `(() => {
        const res = window.__rattle.applyPrecondition(${JSON.stringify(clearPw.rattleId)});
        return {
          res,
          outerVal: document.getElementById('outer-username').value,
          pwVal: document.getElementById('secret-pw').value,
        };
      })()`,
      false,
    );
    assert.equal(resPw.res.applied, null, 'Disallowed password input in immediate scope must stop escalation');
    assert.equal(resPw.outerVal, '', 'Outer username text input must remain untouched');
    assert.equal(resPw.pwVal, '', 'Password input must remain untouched');

    // 4. Clear button next to empty <input type="search"> seeds cleanly
    const resSearch = await cdp.evaluate<{ res: PreconditionResult; val: string }>(
      `(() => {
        const res = window.__rattle.applyPrecondition(${JSON.stringify(clearSearch.rattleId)});
        return { res, val: document.getElementById('filter-search').value };
      })()`,
      false,
    );
    assert.equal(resSearch.res.applied, 'seed-input');
    assert.equal(resSearch.val, 'rattle-probe');
  });

  it('runs layoutXray (with automatic overlay hide/restore), modal dismiss TOCTOU, popovers, and forms', async () => {
    await loadAndInject('/layout-and-modal');
    const { cdp } = session;

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await sleep(100);

    try {
      const overlayCheck = await cdp.evaluate<{ hostExists: boolean; isClosedShadow: boolean; visibleBefore: boolean }>(
        `(() => {
          window.__rattle.installOverlay('raccoon');
          window.__rattle.moveOverlay(100, 120, 'Auditing');
          window.__rattle.updateHud({ elapsedSec: 1.5, clicks: 3, potemkin: 1, overflow: 1, crashes: 0 });
          const host = document.querySelector('[data-vodr-rattle-overlay="true"]');
          return {
            hostExists: Boolean(host),
            isClosedShadow: Boolean(host && host.shadowRoot === null),
            visibleBefore: window.__rattle.isOverlayVisible(),
          };
        })()`,
        false,
      );
      assert.equal(overlayCheck.hostExists, true);
      assert.equal(overlayCheck.isClosedShadow, true);
      assert.equal(overlayCheck.visibleBefore, true);

      const xray = await cdp.evaluate<{ bundle: LayoutXrayBundle; visibleAfter: boolean }>(
        `({
          bundle: window.__rattle.layoutXray(375, 812),
          visibleAfter: window.__rattle.isOverlayVisible(),
        })`,
        false,
      );
      assert.equal(xray.visibleAfter, true, 'Overlay visibility must be restored after layoutXray');
      assert.ok(xray.bundle.overflows.length >= 1, 'Must detect horizontal overflow');
      assert.ok(xray.bundle.clippedText.length >= 1, 'Must detect clipped text without ellipsis');
      assert.ok(xray.bundle.overlaps.length >= 1, 'Must detect overlapping controls at 375px');
      assert.ok(
        xray.bundle.overlaps.some(
          (o) =>
            (o.selectorA.includes('overlap-a') && o.selectorB.includes('overlap-b')) ||
            (o.selectorA.includes('overlap-b') && o.selectorB.includes('overlap-a')),
        ),
        'Must detect genuine .overlap-a / .overlap-b collision',
      );
      assert.equal(
        xray.bundle.overlaps.some((o) => o.selectorA.includes('wrap-lnk-') || o.selectorB.includes('wrap-lnk-')),
        false,
        `Multi-line wrapped inline links must NOT trigger false OVERLAPPING_CONTROLS: ${JSON.stringify(xray.bundle.overlaps)}`,
      );
      assert.ok(xray.bundle.phantomZ.some((p) => p.phantomClass === 'z-80'), 'Must detect phantom z-80');
      assert.ok(xray.bundle.modals.some((m) => m.trapped), 'Must detect trapped modal behind fixed header');

      // Modal dismiss inspection + TOCTOU rejection on mutation + clean dismissal
      const dismissInsp = await cdp.evaluate<ModalDismissInspection>('window.__rattle.inspectModalDismiss()', false);
      assert.equal(dismissInsp.hadModal, true);
      const safeCand = dismissInsp.candidates.find((c) => c.snapshot.candidate.id === 'safe-dismiss');
      assert.ok(safeCand, 'Should find safe-dismiss button');
      assert.equal(safeCand.isFormSubmitter, false, 'type="button" inside form with shadowed <input name="method"> must not be submitter');

      const toctouRejected = await cdp.evaluate<boolean>(
        `(() => {
          const btn = document.getElementById('safe-dismiss');
          btn.setAttribute('aria-label', 'Delete account');
          return window.__rattle.clickModalDismiss(${JSON.stringify(safeCand.dismissId)}, ${JSON.stringify(safeCand)});
        })()`,
        false,
      );
      assert.equal(toctouRejected, false, 'clickModalDismiss must refuse click when DOM mutated between inspect and click');

      // Popover list / selective hide / dismiss all
      const popResult = await cdp.evaluate<{ open2: string[]; afterHideOne: string[]; closedRest: number; afterAll: string[] }>(
        `(() => {
          document.getElementById('pop-1').showPopover();
          document.getElementById('pop-2').showPopover();
          const open2 = window.__rattle.listOpenPopovers();
          window.__rattle.hideSpecificPopovers(['#pop-2'], 1);
          const afterHideOne = window.__rattle.listOpenPopovers();
          const closedRest = window.__rattle.dismissOpenPopovers();
          const afterAll = window.__rattle.listOpenPopovers();
          return { open2, afterHideOne, closedRest, afterAll };
        })()`,
        false,
      );
      assert.equal(popResult.open2.length, 2);
      assert.deepEqual(popResult.afterHideOne, ['#pop-1']);
      assert.equal(popResult.closedRest, 1);
      assert.equal(popResult.afterAll.length, 0);

      // Forms discover / liveFormInspect / fillForm
      const forms = await cdp.evaluate<DiscoveredForm[]>('window.__rattle.discoverForms()', false);
      const contactForm = forms.find((f) => f.id === 'contact-form');
      assert.ok(contactForm, 'Should discover #contact-form');
      const liveForm = await cdp.evaluate<{ formAction: string } | null>(
        `window.__rattle.liveFormInspect(${JSON.stringify(contactForm.rattleFormId)})`,
        false,
      );
      assert.ok(liveForm && liveForm.formAction.endsWith('/submit-contact'));
      const filledVals = await cdp.evaluate<{ email: string; qty: string }>(
        `(() => {
          window.__rattle.fillForm(${JSON.stringify(contactForm.rattleFormId)}, { value: 'hello@test.dev', numericSafe: false });
          const f = document.getElementById('contact-form');
          return {
            email: f.querySelector('[name="email"]').value,
            qty: f.querySelector('[name="qty"]').value,
          };
        })()`,
        false,
      );
      assert.equal(filledVals.email, 'hello@test.dev');
      assert.equal(filledVals.qty, '-999999');
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
  });

  it('tracks live pendingTimers, pendingFetches, pendingXhrs, and pendingRafs accurately in asyncTracker', async () => {
    await loadAndInject('/async-and-teardown');
    const { cdp } = session;

    // 1. Timers (<= 2500ms tracked, > 2500ms untracked, clearTimeout decrements immediately)
    const timerDuring = await cdp.evaluate<{
      duringShort: number;
      totalDuring: number;
      lastScheduledAt: number;
      afterLongScheduled: number;
      afterCancelled: number;
    }>(
      `(() => {
        window.__timerFired = false;
        setTimeout(() => { window.__timerFired = true; }, 140);
        const duringShort = window.__rattle.asyncTracker.pendingTimers;
        const totalDuring = window.__rattle.asyncTracker.totalPending();
        const lastScheduledAt = window.__rattle.asyncTracker.lastScheduledAt;

        const longId = setTimeout(() => {}, 5000);
        const afterLongScheduled = window.__rattle.asyncTracker.pendingTimers;
        clearTimeout(longId);

        const cancelId = setTimeout(() => {}, 400);
        clearTimeout(cancelId);
        const afterCancelled = window.__rattle.asyncTracker.pendingTimers;
        return { duringShort, totalDuring, lastScheduledAt, afterLongScheduled, afterCancelled };
      })()`,
      false,
    );
    assert.equal(timerDuring.duringShort, 1, 'Short setTimeout (140ms) must increment pendingTimers to 1');
    assert.ok(timerDuring.totalDuring >= 1);
    assert.ok(timerDuring.lastScheduledAt > 0);
    assert.equal(timerDuring.afterLongScheduled, 1, 'Long setTimeout (5000ms > 2500ms) must NOT be tracked');
    assert.equal(timerDuring.afterCancelled, 1, 'Cleared timeout must be removed from pendingTimers immediately');

    await sleep(220);
    const timerAfter = await cdp.evaluate<{ pendingTimers: number; fired: boolean }>(
      '({ pendingTimers: window.__rattle.asyncTracker.pendingTimers, fired: Boolean(window.__timerFired) })',
      false,
    );
    assert.equal(timerAfter.fired, true);
    assert.equal(timerAfter.pendingTimers, 0, 'pendingTimers must return to 0 after timer fires');

    // 2. Fetch tracking (rising to 1 while in-flight, returning to 0 on settle)
    const fetchDuring = await cdp.evaluate<{ pendingFetches: number; totalPending: number }>(
      `(() => {
        window.__fetchDone = false;
        window.__fetchPromise = fetch('/api/slow?ms=160').then(() => { window.__fetchDone = true; });
        return {
          pendingFetches: window.__rattle.asyncTracker.pendingFetches,
          totalPending: window.__rattle.asyncTracker.totalPending(),
        };
      })()`,
      false,
    );
    assert.equal(fetchDuring.pendingFetches, 1, 'In-flight fetch must increment pendingFetches to 1');
    assert.ok(fetchDuring.totalPending >= 1);

    await sleep(280);
    const fetchAfter = await cdp.evaluate<{ pendingFetches: number; done: boolean }>(
      '({ pendingFetches: window.__rattle.asyncTracker.pendingFetches, done: Boolean(window.__fetchDone) })',
      false,
    );
    assert.equal(fetchAfter.done, true);
    assert.equal(fetchAfter.pendingFetches, 0, 'pendingFetches must return to 0 after fetch settles');

    // 3. XHR + rAF tracking
    const xhrAndRafDuring = await cdp.evaluate<{ pendingXhrs: number; pendingRafs: number }>(
      `(() => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/slow?ms=120');
        xhr.send();
        requestAnimationFrame(() => { window.__rafDone = true; });
        return {
          pendingXhrs: window.__rattle.asyncTracker.pendingXhrs,
          pendingRafs: window.__rattle.asyncTracker.pendingRafs,
        };
      })()`,
      false,
    );
    assert.equal(xhrAndRafDuring.pendingXhrs, 1, 'In-flight XHR must increment pendingXhrs to 1');
    assert.ok(xhrAndRafDuring.pendingRafs >= 1, 'Pending rAF must increment pendingRafs');

    await sleep(240);
    const xhrAndRafAfter = await cdp.evaluate<{ pendingXhrs: number; pendingRafs: number; totalPending: number }>(
      'window.__rattle.getAsyncStatus()',
      false,
    );
    assert.equal(xhrAndRafAfter.pendingXhrs, 0);
    assert.equal(xhrAndRafAfter.pendingRafs, 0);
    assert.equal(xhrAndRafAfter.totalPending, 0);

    // 4. Probe window + snapshotClickState + WS guard
    const probeCheck = await cdp.evaluate<{
      probe: ClickProbeResult;
      snapBefore: ClickStateSnapshot;
      snapAfter: ClickStateSnapshot;
      wsReadyState: number;
      wsTimersNotPolluted: number;
    }>(
      `(() => {
        const ctrls = window.__rattle.discoverControls();
        const btn = ctrls.find((c) => c.id === 'probe-btn');
        const snapBefore = window.__rattle.snapshotClickState(btn.rattleId);
        window.__rattle.beginWindow(btn.rattleId);
        document.getElementById('probe-btn').click();
        const probe = window.__rattle.endWindow();
        const snapAfter = window.__rattle.snapshotClickState(btn.rattleId);

        window.__rattle.installWsGuard(${JSON.stringify(server.origin)}, false, true);
        const ws = new WebSocket('ws://blocked.invalid/socket');
        const wsReadyState = ws.readyState;
        const wsTimersNotPolluted = window.__rattle.asyncTracker.pendingTimers;
        return { probe, snapBefore, snapAfter, wsReadyState, wsTimersNotPolluted };
      })()`,
      false,
    );
    assert.equal(probeCheck.probe.persistentDomChanged, true);
    assert.equal(probeCheck.probe.storageWrites, 1);
    assert.equal(probeCheck.probe.dialogs[0]?.type, 'alert');
    assert.equal(probeCheck.probe.dialogs[0]?.message, 'Coming soon');
    assert.ok(probeCheck.probe.consoleCalls.some((c) => c.text.includes('TODO button clicked')));
    assert.notEqual(probeCheck.snapBefore.externalDomKey, probeCheck.snapAfter.externalDomKey);
    assert.equal(probeCheck.wsReadyState, 3, 'Cross-origin WebSocket must be intercepted into inert CLOSED stub');
    assert.equal(probeCheck.wsTimersNotPolluted, 0, 'Internal WS guard close timer must not pollute asyncTracker.pendingTimers');
  });

  it('performs 100% clean teardown removing all data-vodr-rattle-* attrs, overlay, globals, and restoring patched APIs', async () => {
    const { cdp } = session;
    await cdp.send('Page.navigate', { url: `${server.baseUrl}/async-and-teardown` });
    await sleep(300);

    // Save exact native references BEFORE injecting runtime
    await cdp.evaluate(
      `(() => {
        window.__origRefs = {
          setTimeout: window.setTimeout,
          clearTimeout: window.clearTimeout,
          fetch: window.fetch,
          xhrOpen: XMLHttpRequest.prototype.open,
          xhrSend: XMLHttpRequest.prototype.send,
          raf: window.requestAnimationFrame,
          cancelRaf: window.cancelAnimationFrame,
          alert: window.alert,
          confirm: window.confirm,
          prompt: window.prompt,
          consoleLog: console.log,
          webSocket: window.WebSocket,
          attachShadow: Element.prototype.attachShadow,
        };
      })()`,
      false,
    );

    await cdp.evaluate(runtimeBundle, false);

    // Stamp light DOM, shadow DOM, form, input, dismiss attrs + install overlay & WS guard
    const preTeardownStamps = await cdp.evaluate<number>(
      `(() => {
        window.__rattle.discoverControls();
        window.__rattle.discoverForms();
        window.__rattle.inspectModalDismiss();
        window.__rattle.installOverlay('gremlin');
        window.__rattle.installWsGuard(${JSON.stringify(server.origin)}, false, true);
        let count = 0;
        window.__rattle.dom.walkComposed(document.documentElement, (el) => {
          for (const a of Array.from(el.attributes)) {
            if (a.name.startsWith('data-vodr-rattle-')) count += 1;
          }
        });
        return count;
      })()`,
      false,
    );
    assert.ok(preTeardownStamps >= 4, `Expected >= 4 stamped data-vodr-rattle-* attrs before teardown, got ${preTeardownStamps}`);

    // Teardown and inspect every attribute, global, and native reference
    const post = await cdp.evaluate<{
      leftoverAttrs: number;
      overlayPresent: boolean;
      leftoverGlobals: string[];
      unrestoredApis: string[];
    }>(
      `(() => {
        window.__rattle.teardown();

        let leftoverAttrs = 0;
        const visit = (root) => {
          const stack = [root];
          while (stack.length > 0) {
            const el = stack.pop();
            if (!el || el.nodeType !== 1) continue;
            for (const a of Array.from(el.attributes)) {
              if (a.name.startsWith('data-vodr-rattle-')) leftoverAttrs += 1;
            }
            for (const ch of Array.from(el.children || [])) stack.push(ch);
            if (el.shadowRoot) {
              for (const ch of Array.from(el.shadowRoot.children || [])) stack.push(ch);
            }
          }
        };
        visit(document.documentElement);

        const overlayPresent = Boolean(document.querySelector('[data-vodr-rattle-overlay="true"]'));

        const globalNames = [
          '__rattle',
          '__vodrRattleProbe',
          '__vodrRattleSourceMap',
          '__vodrRattleOverlay',
          '__vodrRattleWsGuard',
          '__vodrRattleWsBlocked',
          '__vodrRattleDocToken',
          '__vodrRattleIdSeq',
        ];
        const leftoverGlobals = globalNames.filter((k) => k in window);

        const refs = window.__origRefs;
        const checks = [
          ['setTimeout', window.setTimeout === refs.setTimeout],
          ['clearTimeout', window.clearTimeout === refs.clearTimeout],
          ['fetch', window.fetch === refs.fetch],
          ['xhrOpen', XMLHttpRequest.prototype.open === refs.xhrOpen],
          ['xhrSend', XMLHttpRequest.prototype.send === refs.xhrSend],
          ['raf', window.requestAnimationFrame === refs.raf],
          ['cancelRaf', window.cancelAnimationFrame === refs.cancelRaf],
          ['alert', window.alert === refs.alert],
          ['confirm', window.confirm === refs.confirm],
          ['prompt', window.prompt === refs.prompt],
          ['consoleLog', console.log === refs.consoleLog],
          ['webSocket', window.WebSocket === refs.webSocket],
          ['attachShadow', Element.prototype.attachShadow === refs.attachShadow],
        ];
        const unrestoredApis = checks.filter(([, ok]) => !ok).map(([name]) => name);
        delete window.__origRefs;

        return { leftoverAttrs, overlayPresent, leftoverGlobals, unrestoredApis };
      })()`,
      false,
    );

    assert.equal(post.leftoverAttrs, 0, 'teardown() must remove 100% of data-vodr-rattle-* attrs across light + shadow DOM');
    assert.equal(post.overlayPresent, false, 'teardown() must remove overlay host');
    assert.deepEqual(post.leftoverGlobals, [], 'teardown() must delete all runtime globals');
    assert.deepEqual(post.unrestoredApis, [], 'teardown() must restore all patched browser APIs to exact native refs');
  });
});
