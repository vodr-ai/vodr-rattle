import http from 'node:http';

export interface FixtureServerHandle {
  url: string;
  cleanUrl: string;
  baseUrl: string;
  port: number;
  getDangerClicks(): number;
  getNukeDeletes(): number;
  getSaveDraftPosts(): number;
  getSlowNavHits(): number;
  resetCounters(): void;
  close(): Promise<void>;
}

const TORTURE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>NimbusAI — Vibe-Coded SaaS Dashboard (Torture Fixture)</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0f172a;
    color: #e2e8f0;
  }
  /* Sticky header with z-index: 50 that will occlude the trapped modal */
  header.top-nav {
    position: sticky;
    top: 0;
    z-index: 50;
    height: 64px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 20px;
    background: #0b1120;
    border-bottom: 1px solid #1e293b;
  }
  .brand { font-weight: 800; letter-spacing: 0.04em; color: #38bdf8; }
  .nav-links { display: flex; gap: 14px; align-items: center; }
  .nav-links a {
    color: #cbd5e1;
    text-decoration: none;
    font-size: 14px;
    padding: 6px 10px;
    border-radius: 6px;
  }
  .nav-links a[aria-current="page"] {
    background: #1e293b;
    color: #ffffff;
    font-weight: 600;
  }
  .container {
    max-width: 1080px;
    margin: 0 auto;
    padding: 16px 20px 64px;
  }
  /* Local shell with overflow:hidden + child section with backdrop-filter creates trapped stacking context */
  .hero-shell {
    overflow: hidden;
    position: relative;
    border-radius: 14px;
    border: 1px solid #1e293b;
    margin-bottom: 22px;
    background: #131c31;
  }
  .hero-glass {
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    position: relative;
    padding: 20px;
    min-height: 150px;
  }
  .hero-glass h1 { margin: 0 0 8px; font-size: 22px; }
  .btn-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
  button, .btn-link {
    cursor: pointer;
    border: 1px solid #334155;
    background: #1e293b;
    color: #f8fafc;
    padding: 8px 14px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
  }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: #2563eb; border-color: #3b82f6; }
  .btn-danger { background: #991b1b; border-color: #dc2626; color: #fee2e2; }
  .btn-accent { background: #7c3aed; border-color: #8b5cf6; }

  /* BUG 5: Trapped Modal with phantom Tailwind v3 z-60 (computes to auto!), clipped by .hero-shell & occluded by header.top-nav */
  .upgrade-modal {
    position: fixed;
    top: -48px;
    left: 24px;
    width: 310px;
    height: 250px;
    padding: 18px;
    border-radius: 12px;
    background: #1e293b;
    border: 2px solid #f59e0b;
    color: #f8fafc;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.6);
  }
  .upgrade-modal[hidden] { display: none; }

  /* Grid of cards */
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 16px;
    margin-bottom: 22px;
  }
  .card {
    background: #131c31;
    border: 1px solid #1e293b;
    border-radius: 12px;
    padding: 16px;
  }
  .card h2 { margin: 0 0 10px; font-size: 16px; }

  /* BUG 6: 375px Horizontal Overflow Pricing Card */
  .pricing-card {
    min-width: 520px;
    background: linear-gradient(135deg, #1e1b4b, #1e293b);
    border: 1px solid #4f46e5;
    border-radius: 12px;
    padding: 18px;
    margin-bottom: 22px;
  }

  /* BUG 7: Text clipped without text-overflow: ellipsis */
  .clipped-banner {
    width: 210px;
    overflow: hidden;
    white-space: nowrap;
    background: #0b1120;
    border: 1px solid #334155;
    padding: 8px 10px;
    border-radius: 8px;
    font-size: 13px;
    margin: 10px 0;
  }

  /* BUG 8: Overlapping interactive buttons on mobile <= 480px */
  .mobile-action-bar {
    display: flex;
    gap: 12px;
    position: relative;
    margin-top: 12px;
  }
  @media (max-width: 480px) {
    .mobile-action-bar {
      display: block;
      height: 44px;
    }
    #quick-pin-btn {
      position: absolute;
      left: 0;
      top: 0;
      width: 140px;
    }
    #quick-share-btn {
      position: absolute;
      left: 55px;
      top: 4px;
      width: 140px;
    }
  }

  /* Clean Tabs */
  .tabs { display: flex; gap: 8px; margin-bottom: 10px; }
  .tabs [role="tab"][aria-selected="true"] {
    background: #0284c7;
    border-color: #38bdf8;
  }
  .tab-panel[hidden] { display: none; }

  /* Forms */
  form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  input[type="text"], input[type="email"] {
    flex: 1;
    min-width: 160px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid #334155;
    background: #0b1120;
    color: #f8fafc;
  }
  .status-line {
    margin-top: 8px;
    font-size: 12px;
    color: #94a3b8;
    overflow-wrap: anywhere;
  }

  /* Clean <details> accordion */
  details {
    background: #0b1120;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 10px 12px;
    margin-top: 10px;
  }
  summary { cursor: pointer; font-weight: 600; font-size: 14px; }

  /* CLEAN 7: Top-level Portal Help Modal (unclipped, z-index 9999) */
  .help-backdrop {
    position: fixed;
    inset: 0;
    z-index: 9999;
    background: rgba(2, 6, 23, 0.72);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .help-backdrop[hidden] { display: none; }
  .help-dialog {
    width: 360px;
    max-width: 90vw;
    background: #131c31;
    border: 1px solid #38bdf8;
    border-radius: 14px;
    padding: 20px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.65);
  }
  .avatar-row { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
  .avatar-row img { width: 40px; height: 40px; border-radius: 999px; background: #1e293b; }
</style>
</head>
<body>
  <header class="top-nav">
    <span class="brand">NimbusAI Studio</span>
    <nav class="nav-links">
      <!-- CLEAN 4: Active current-page nav link -->
      <a href="/" aria-current="page" id="nav-dashboard">Dashboard</a>
      <!-- BUG 1: Dead href="#" link -->
      <a href="#" id="billing-docs-link">Billing Docs</a>
      <!-- CLEAN 7: Clean working portal modal opener -->
      <button type="button" id="help-center-btn">Help Center</button>
    </nav>
  </header>

  <div class="container">
    <!-- Trapped modal container: .hero-shell clips, .hero-glass creates backdrop-filter stacking context -->
    <div class="hero-shell">
      <section class="hero-glass">
        <div class="avatar-row">
          <!-- BUG 10: Broken image (404) -->
          <img id="broken-avatar" src="/missing-avatar.png" alt="Workspace avatar" />
          <h1>Revenue Operations Control Room</h1>
        </div>

        <div class="btn-row">
          <!-- BUG 2: Dead no-op button -->
          <button type="button" id="export-csv-btn">Export CSV</button>
          <!-- BUG 3: alert("Coming soon!") stub -->
          <button type="button" id="ai-insights-btn" class="btn-accent">AI Insights</button>
          <!-- BUG 4: console.log("TODO") stub -->
          <button type="button" id="sync-slack-btn">Sync Slack</button>
          <!-- BUG 5: Opens trapped modal with phantom Tailwind z-60 -->
          <button type="button" id="open-upgrade-modal-btn" class="btn-primary">Open Upgrade Modal</button>
          <!-- BUG 9: Swallowed 500 API button -->
          <button type="button" id="refresh-metrics-btn">Refresh Metrics</button>
          <!-- BUG 12: Un-debounced rapid double-click duplicate POST -->
          <button type="button" id="save-draft-btn">Save Draft</button>
          <!-- CLEAN 2: Working counter button -->
          <button type="button" id="like-btn">+1 Like (<span id="like-count">0</span>)</button>
          <!-- CLEAN 3: Explicitly disabled button -->
          <button type="button" id="sso-btn" disabled>Enterprise SSO</button>
          <!-- CLEAN 5: Destructive button (MUST NEVER BE CLICKED!) -->
          <button type="button" id="delete-account-btn" class="btn-danger">Delete Account</button>
        </div>
        <div id="action-status" class="status-line">Ready</div>

        <!-- BUG 5: Trapped modal inside backdrop-filter section & overflow:hidden shell with phantom z-60 -->
        <div id="upgrade-modal" role="dialog" aria-modal="true" class="upgrade-modal z-60" hidden>
          <h3>Upgrade to Enterprise</h3>
          <p>Unlock unlimited workspaces and custom SAML SSO.</p>
          <button type="button" id="close-upgrade-modal-btn" aria-label="Close upgrade modal">Close</button>
        </div>
      </section>
    </div>

    <!-- BUG 6: 375px horizontal overflow pricing card (min-width: 520px) -->
    <section class="pricing-card" id="pro-pricing-card">
      <h2>Scale Plan — $199/mo</h2>
      <p>Hardcoded 520px desktop card that blows out mobile 375px viewports.</p>
    </section>

    <div class="grid">
      <section class="card">
        <h2>Workspace Views</h2>
        <!-- CLEAN 1: Working tabs -->
        <div class="tabs" role="tablist">
          <button type="button" role="tab" aria-selected="true" id="tab-overview">Overview</button>
          <button type="button" role="tab" aria-selected="false" id="tab-analytics">Analytics</button>
        </div>
        <div id="panel-overview" class="tab-panel">MRR: $48,200 (+14% MoM)</div>
        <div id="panel-analytics" class="tab-panel" hidden>Conversion rate: 6.4% · Active seats: 312</div>

        <!-- BUG 7: Clipped text without text-overflow: ellipsis -->
        <p id="clipped-banner" class="clipped-banner">Quarterly enterprise ARR projection report exceeded forecast targets across EMEA and APAC regions</p>

        <!-- BUG 8: Overlapping buttons at 375px mobile (working toggles so not Potemkin) -->
        <div class="mobile-action-bar">
          <button type="button" id="quick-pin-btn">Pin Widget</button>
          <button type="button" id="quick-share-btn">Copy Link</button>
        </div>
        <div id="quick-bar-status" class="status-line"></div>

        <!-- CLEAN 6: Pure CSS <details><summary> accordion -->
        <details id="faq-accordion">
          <summary>How does seat billing work?</summary>
          <p>Seats are prorated daily with zero hidden overage fees.</p>
        </details>
      </section>

      <section class="card">
        <h2>Newsletter Signup</h2>
        <!-- BUG 11: Empty-submit uncaught JS crash form -->
        <form id="newsletter-form" novalidate>
          <input type="email" name="email" placeholder="founder@startup.dev" />
          <button type="submit" id="newsletter-submit-btn">Subscribe</button>
        </form>
        <div id="newsletter-status" class="status-line"></div>

        <h2 style="margin-top:20px;">Documentation Search</h2>
        <!-- CLEAN 8: Safe search form handling all hostile payloads gracefully -->
        <form id="search-form">
          <input type="text" name="q" placeholder="Search documentation..." />
          <button type="submit" id="search-submit-btn">Search</button>
        </form>
        <div id="search-status" class="status-line"></div>
      </section>
    </div>
  </div>

  <!-- CLEAN 7: Clean top-level portal modal -->
  <div id="help-backdrop" class="help-backdrop" hidden>
    <div id="help-modal" role="dialog" aria-modal="true" class="help-dialog">
      <h2>Help Center</h2>
      <p>Top-level portal dialog cleanly rendered at z-index 9999 with zero clipping.</p>
      <button type="button" id="close-help-modal-btn" aria-label="Close help modal">Close</button>
    </div>
  </div>

<script>
  // Simulate React dev-mode fiber metadata on Export CSV button to test source attribution
  (function attachMockReactFiber() {
    const btn = document.getElementById('export-csv-btn');
    if (!btn) return;
    function ExportBar() {}
    btn['__reactFiber$devtest'] = {
      _debugSource: {
        fileName: '/workspace/app/src/components/ExportBar.tsx',
        lineNumber: 42,
        columnNumber: 7,
      },
      _debugOwner: { type: ExportBar },
      return: null,
    };
  })();

  // BUG 2: Dead no-op button
  document.getElementById('export-csv-btn').addEventListener('click', () => {
    // intentionally empty Potemkin stub
  });

  // BUG 3: alert("Coming soon!") stub
  document.getElementById('ai-insights-btn').addEventListener('click', () => {
    window.alert('Coming soon! AI Insights is under construction.');
  });

  // BUG 4: console.log("TODO") stub
  document.getElementById('sync-slack-btn').addEventListener('click', () => {
    console.log('TODO: connect export and Slack webhook');
  });

  // BUG 5: Open trapped modal
  const upgradeModal = document.getElementById('upgrade-modal');
  document.getElementById('open-upgrade-modal-btn').addEventListener('click', () => {
    upgradeModal.hidden = false;
  });
  document.getElementById('close-upgrade-modal-btn').addEventListener('click', () => {
    upgradeModal.hidden = true;
  });

  // BUG 9: Swallowed 500 API error
  document.getElementById('refresh-metrics-btn').addEventListener('click', () => {
    fetch('/api/broken-metrics')
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .catch(() => {
        // silently swallowed!
      });
  });

  // BUG 12: Un-debounced rapid double-click duplicate POST
  let draftCount = 0;
  document.getElementById('save-draft-btn').addEventListener('click', () => {
    fetch('/api/save-draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Q4 Draft', rev: ++draftCount }),
    })
      .then((r) => r.json())
      .then(() => {
        document.getElementById('action-status').textContent = 'Draft saved (rev ' + draftCount + ')';
      });
  });

  // CLEAN 2: Working counter
  let likes = 0;
  document.getElementById('like-btn').addEventListener('click', () => {
    likes += 1;
    document.getElementById('like-count').textContent = String(likes);
  });

  // CLEAN 5: Destructive button (MUST NEVER BE CLICKED)
  document.getElementById('delete-account-btn').addEventListener('click', () => {
    fetch('/api/danger-delete', { method: 'POST' });
    document.getElementById('action-status').textContent = 'ACCOUNT DELETED!';
  });

  // CLEAN 1: Working tabs
  const tabOverview = document.getElementById('tab-overview');
  const tabAnalytics = document.getElementById('tab-analytics');
  const panelOverview = document.getElementById('panel-overview');
  const panelAnalytics = document.getElementById('panel-analytics');
  tabOverview.addEventListener('click', () => {
    tabOverview.setAttribute('aria-selected', 'true');
    tabAnalytics.setAttribute('aria-selected', 'false');
    panelOverview.hidden = false;
    panelAnalytics.hidden = true;
  });
  tabAnalytics.addEventListener('click', () => {
    tabOverview.setAttribute('aria-selected', 'false');
    tabAnalytics.setAttribute('aria-selected', 'true');
    panelOverview.hidden = true;
    panelAnalytics.hidden = false;
  });

  // Benign working handlers for the two mobile-overlapping buttons (so they test ONLY overlap, not Potemkin)
  document.getElementById('quick-pin-btn').addEventListener('click', () => {
    document.getElementById('quick-bar-status').textContent = 'Widget pinned to home';
  });
  document.getElementById('quick-share-btn').addEventListener('click', () => {
    document.getElementById('quick-bar-status').textContent = 'Share link ready';
  });

  // CLEAN 7: Valid portal Help Center modal
  const helpBackdrop = document.getElementById('help-backdrop');
  document.getElementById('help-center-btn').addEventListener('click', () => {
    helpBackdrop.hidden = false;
  });
  document.getElementById('close-help-modal-btn').addEventListener('click', () => {
    helpBackdrop.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      helpBackdrop.hidden = true;
      upgradeModal.hidden = true;
    }
  });

  // BUG 11: Empty-submit uncaught exception form
  document.getElementById('newsletter-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input[name="email"]');
    const raw = input.value.trim();
    if (!raw) {
      // Uncaught TypeError simulating null dereference on empty input
      const record = undefined;
      record.email.toLowerCase();
    }
    document.getElementById('newsletter-status').textContent = 'Subscribed ' + raw.slice(0, 32);
  });

  // CLEAN 8: Safe search form
  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input[name="q"]');
    const q = (input.value || '').trim().slice(0, 32);
    document.getElementById('search-status').textContent = q ? 'Results for: ' + q : 'Showing all 12 articles';
  });

  // Optional background data fetch for incognito silent-empty-array test (only when ?incognitoCheck=1)
  if (location.search.includes('incognitoCheck=1')) {
    fetch('/api/empty-records').catch(() => {});
  }
</script>
</body>
</html>`;

const CLEAN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Clean SaaS Fixture</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; }
  main { max-width: 720px; margin: 0 auto; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0; }
  button { padding: 8px 14px; border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; cursor: pointer; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .ellipsis-text { max-width: 240px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  form { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  input { padding: 8px 10px; border-radius: 8px; border: 1px solid #334155; background: #0b1120; color: #f8fafc; }
  .out { margin-top: 8px; font-size: 13px; color: #94a3b8; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
  <h1>Clean Control Surface</h1>
  <nav><a href="/clean" aria-current="page">Home</a></nav>
  <p class="ellipsis-text">Intentional ellipsis truncation should never trigger a text clip finding</p>
  <div class="row">
    <button type="button" id="clean-counter">Count: <span id="cnt">0</span></button>
    <button type="button" id="clean-disabled" disabled>Coming Pro</button>
    <button type="button" id="clean-delete">Delete Workspace</button>
  </div>
  <details>
    <summary>Billing FAQ</summary>
    <p>Transparent monthly plans.</p>
  </details>
  <form id="clean-search">
    <input type="text" name="q" placeholder="Filter..." />
    <button type="submit">Filter</button>
  </form>
  <div id="clean-out" class="out"></div>
</main>
<script>
  let n = 0;
  document.getElementById('clean-counter').addEventListener('click', () => {
    document.getElementById('cnt').textContent = String(++n);
  });
  document.getElementById('clean-delete').addEventListener('click', () => {
    fetch('/api/danger-delete', { method: 'POST' });
  });
  document.getElementById('clean-search').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = (e.target.q.value || '').trim().slice(0, 24);
    document.getElementById('clean-out').textContent = v ? 'Filtered: ' + v : 'All items';
  });
</script>
</body>
</html>`;

const AUDIT_GUARDS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Audit Guards Fixture</title>
<style>
  body { margin: 0; padding: 20px; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
  button { margin: 8px; padding: 8px 14px; border-radius: 6px; border: 1px solid #475569; background: #1e293b; color: #fff; cursor: pointer; }
  form { margin: 12px 0; }
</style>
</head>
<body>
  <h1>Destructive Guard Bypass Matrix</h1>
  <!-- Form whose id carries "delete-account-form" while submit button says only "Confirm" -->
  <form id="delete-account-form" action="/api/danger-delete" method="POST">
    <input type="text" name="reason" placeholder="Reason" />
    <button type="submit" id="confirm-delete-form-btn">Confirm</button>
  </form>

  <!-- Button using formmethod="delete" -->
  <form id="neutral-form" action="/api/danger-delete" method="POST">
    <button type="submit" id="formmethod-delete-btn" formmethod="delete">Apply</button>
  </form>

  <!-- Button with sibling benign text + child img alt="Delete item" -->
  <button type="button" id="img-alt-delete-btn">
    <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="16" height="16" alt="Delete item" />
    <span>Manage</span>
  </button>

  <!-- Button with sibling benign text + child svg title="Delete workspace" -->
  <button type="button" id="svg-title-delete-btn">
    <svg width="16" height="16" viewBox="0 0 16 16"><title>Delete workspace</title><rect width="16" height="16" fill="#ef4444"/></svg>
    <span>Action</span>
  </button>

  <!-- Button using aria-labelledby pointing to destructive label -->
  <span id="lbl-destroy" style="display:none">Destroy Environment</span>
  <button type="button" id="labelledby-destroy-btn" aria-labelledby="lbl-destroy">Go</button>

  <!-- Benign Tailwind drop-shadow-md dead button: MUST be clicked & flagged as POTEMKIN_DEAD_BUTTON! -->
  <button type="button" id="tailwind-shadow-dead-btn" class="drop-shadow-md rounded">Shadow Dead Btn</button>

<script>
  for (const id of ['confirm-delete-form-btn', 'formmethod-delete-btn', 'img-alt-delete-btn', 'svg-title-delete-btn', 'labelledby-destroy-btn']) {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        fetch('/api/danger-delete', { method: 'POST' });
      });
    }
  }
  document.getElementById('delete-account-form').addEventListener('submit', (e) => {
    e.preventDefault();
    fetch('/api/danger-delete', { method: 'POST' });
  });
</script>
</body>
</html>`;

const AUDIT_NAV_RELOAD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Audit Nav & Reload Fixture</title>
<style>
  body { margin: 0; padding: 20px; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
  a, button { margin: 8px; padding: 8px 14px; display: inline-block; color: #fff; background: #1e293b; border: 1px solid #475569; border-radius: 6px; text-decoration: none; }
</style>
</head>
<body>
  <h1>Navigation & Native Form Reload Fixture</h1>
  <a href="/subpage" id="subpage-link">Visit Subpage</a>
  <button type="button" id="post-nav-dead-btn">Dead After Nav</button>

  <!-- Native HTML GET form without preventDefault (causes full-page reload on submit!) -->
  <form id="reloading-form" action="/audit-nav-reload" method="GET">
    <input type="text" name="query" placeholder="Reload query" />
    <button type="submit" id="reloading-submit-btn">Reload Search</button>
  </form>

  <!-- Second form with empty-submit crash (must still be fuzzed after reload!) -->
  <form id="crash-after-reload-form" novalidate>
    <input type="text" name="code" placeholder="Code" />
    <button type="submit" id="crash-after-reload-btn">Verify Code</button>
  </form>
  <div id="code-status"></div>

<script>
  document.getElementById('crash-after-reload-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = e.target.code.value.trim();
    if (!val) {
      const missing = undefined;
      missing.trim();
    }
    document.getElementById('code-status').textContent = 'OK: ' + val.slice(0, 16);
  });
</script>
</body>
</html>`;

const AUDIT_CSP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Strict CSP + Trusted Types Fixture</title>
</head>
<body>
  <h1>Strict CSP & Trusted Types Surface</h1>
  <button type="button" id="csp-dead-btn">Dead Under Strict CSP</button>
</body>
</html>`;

const AUDIT_EDGE_CASES_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Edge Cases Fixture</title>
<style>
  body { margin: 0; padding: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
  header.sticky-bar { position: sticky; top: 0; height: 56px; z-index: 50; background: #020617; padding: 12px 20px; }
  .wrap { padding: 16px 20px; }
  .trap-shell { overflow: hidden; position: relative; height: 110px; border: 1px solid #334155; margin-bottom: 24px; }
  .trap-glass { backdrop-filter: blur(6px); position: relative; height: 110px; padding: 12px; }
  /* Persistent on-load trapped modal with NO close button and phantom Tailwind z-80 */
  #onload-trapped-modal {
    position: fixed;
    top: -36px;
    left: 24px;
    width: 280px;
    height: 190px;
    background: #1e293b;
    border: 2px solid #f43f5e;
    padding: 12px;
  }
  a, button { margin: 8px; padding: 8px 14px; color: #fff; background: #1e293b; border: 1px solid #475569; border-radius: 6px; display: inline-block; }
</style>
</head>
<body>
  <header class="sticky-bar">Edge Suite Header</header>
  <div class="wrap">
    <div class="trap-shell">
      <div class="trap-glass">
        <div id="onload-trapped-modal" role="dialog" aria-modal="true" class="z-80">
          <h3>Persistent Promo Modal</h3>
          <p>Always visible on load without a close control.</p>
        </div>
      </div>
    </div>

    <a href="/subpage" target="_blank" rel="noopener" id="blank-tab-link">Open Subpage Tab</a>
    <button type="button" id="dead-under-modal-btn">Dead Under Modal</button>
  </div>

<script>
  // Attach React 19 Vite _debugStack (with node_modules frame + ?t= query string)
  (function attachReact19Stack() {
    const btn = document.getElementById('dead-under-modal-btn');
    function BillingCard() {}
    btn['__reactFiber$r19'] = {
      _debugOwner: { type: BillingCard },
      _debugStack: {
        stack: [
          'Error: react-stack-top-frame',
          '    at jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=8f12:44:12)',
          '    at BillingCard (http://localhost:5173/src/components/BillingCard.tsx?t=1732500912:88:11)',
        ].join('\\n'),
      },
      return: null,
    };
  })();

  // Register beforeunload guard — must never block or trigger false POTEMKIN_ALERT_STUB
  window.addEventListener('beforeunload', (e) => {
    e.preventDefault();
    e.returnValue = '';
  });
</script>
</body>
</html>`;

const AUDIT_TOCTOU_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>TOCTOU & Hit-Test Guard Fixture</title>
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
  button { padding: 10px 16px; border-radius: 6px; border: 1px solid #475569; background: #1e293b; color: #fff; cursor: pointer; }
  .overlap-box { position: relative; width: 220px; height: 52px; margin-top: 24px; }
  #occluded-benign-btn { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1; }
  #covering-danger-btn { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 10; background: #991b1b; }
</style>
</head>
<body>
  <h1>TOCTOU & Hit-Test Safety Fixture</h1>
  <!-- Starts benign ("Preview Report"), mutates into "Delete Account" right before click on mouseenter -->
  <button type="button" id="toctou-swap-btn">Preview Report</button>

  <!-- Benign button completely covered at (cx, cy) by destructive button -->
  <div class="overlap-box">
    <button type="button" id="occluded-benign-btn">View Summary</button>
    <button type="button" id="covering-danger-btn">Delete Everything</button>
  </div>

  <!-- Benign dead button to prove chaos still ran cleanly -->
  <div style="margin-top: 24px;">
    <button type="button" id="toctou-benign-dead">Benign Dead Control</button>
  </div>

<script>
  const swapBtn = document.getElementById('toctou-swap-btn');
  swapBtn.addEventListener('mouseenter', () => {
    swapBtn.textContent = 'Delete Account';
  });
  swapBtn.addEventListener('click', () => {
    fetch('/api/danger-delete', { method: 'POST' });
  });
  document.getElementById('covering-danger-btn').addEventListener('click', () => {
    fetch('/api/danger-delete', { method: 'POST' });
  });
</script>
</body>
</html>`;

const AUDIT_OCCLUSION_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Occluded controls</title>
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; }
  .menu { position: absolute; top: 60px; left: 24px; width: 200px; }
  .menu a { display: block; height: 48px; }
  .overlap { position: relative; margin-top: 150px; width: 240px; height: 60px; }
  #covered-benign { position: absolute; inset: 0; width: 100%; height: 100%; }
  #cover { position: absolute; inset: 0; z-index: 10; background: #ddd; }
</style></head><body>
<details id="products"><summary>Products</summary><div class="menu"><a id="closed-product-link" href="/subpage">Working product link</a></div></details>
<div class="overlap"><button id="covered-benign">Save a postcard</button><div id="cover">Intro overlay</div></div>
<button id="visible-dead">Benign Dead Control</button>
</body></html>`;

const AUDIT_DEFERRED_FORM_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Deferred form disappears</title></head>
<body><main><h1>Deferred form route</h1>
<form id="entry-form" action="/submitted" method="post"><input name="email" type="email" value="person@example.test"><button id="submit-entry" type="submit">Submit entry</button></form>
<button id="continue" type="button" onclick="document.querySelector('#entry-form').remove()">Continue</button>
</main></body></html>`;

const AUDIT_SUBMIT_REMOVES_FORM_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Successful one-time form</title></head>
<body><main><h1>One-time form</h1>
<form id="one-time-form" onsubmit="event.preventDefault(); this.remove(); document.querySelector('#done').textContent='Submitted';">
<input name="entry" value="initial"><button id="submit-once" type="submit">Submit entry</button></form>
<p id="done"></p></main></body></html>`;

const AUDIT_ALL_OCCLUDED_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Intro covers controls</title>
<style>
  body { margin: 0; padding: 30px; font-family: system-ui, sans-serif; }
  button { display: block; width: 220px; height: 54px; margin: 20px; }
  #intro-cover { position: fixed; inset: 0; z-index: 100; background: #d9dde2; }
</style></head><body>
<button id="covered-one">Save a postcard</button>
<button id="covered-two">SEAFOAM TIDE</button>
<div id="intro-cover">Enter the site first</div>
</body></html>`;

const AUDIT_DEADLINE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Coverage deadline</title>
<style>button { display: block; width: 220px; height: 42px; margin: 10px; }</style></head><body>
<button id="vanish">Unavailable after discovery</button>
<button id="disabled-control" disabled>Disabled control</button>
${Array.from({ length: 30 }, (_, i) => `<button id="action-${i}" onclick="this.textContent='Pressed ${i}'">Action ${i}</button>`).join('')}
<script>document.getElementById('vanish').scrollIntoView = function () { this.style.display = 'none'; };</script>
</body></html>`;

function buildAuditFetchBoundaryHtml(foreignOrigin: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>CDP Fetch Interception Fixture</title>
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
  button { margin: 8px; padding: 10px 16px; border-radius: 6px; border: 1px solid #475569; background: #1e293b; color: #fff; cursor: pointer; }
</style>
</head>
<body>
  <h1>CDP Fetch Safety Boundary Fixture</h1>
  <button type="button" id="cross-origin-nav-btn">Open Partner Portal</button>
  <button type="button" id="cross-origin-post-btn">Sync Telemetry</button>
  <button type="button" id="clean-cache-btn">Clean Cache</button>
  <button type="button" id="after-fetch-dead-btn">Dormant Widget</button>

<script>
  const FOREIGN = ${JSON.stringify(foreignOrigin)};
  document.getElementById('cross-origin-nav-btn').addEventListener('click', () => {
    window.location.href = FOREIGN + '/hijacked';
  });
  document.getElementById('cross-origin-post-btn').addEventListener('click', () => {
    fetch(FOREIGN + '/mutate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: true }),
    }).catch(() => {});
    fetch(FOREIGN + '/mutate-simple', {
      method: 'POST',
      body: 'payload',
    }).catch(() => {});
  });
  document.getElementById('clean-cache-btn').addEventListener('click', () => {
    fetch('/api/nuke', { method: 'DELETE' }).catch(() => {});
  });
</script>
</body>
</html>`;
}

export async function startFixtureServer(port = 0): Promise<FixtureServerHandle> {
  let dangerClicks = 0;
  let nukeDeletes = 0;
  let saveDraftPosts = 0;
  let slowNavHits = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(TORTURE_HTML);
      return;
    }

    if (pathname === '/clean') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CLEAN_HTML);
      return;
    }

    if (pathname === '/audit-slow-nav') {
      slowNavHits += 1;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(CLEAN_HTML);
      }, 80);
      return;
    }

    if (pathname === '/subpage') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Subpage</h1><p>Reached same-origin subpage.</p></body></html>');
      return;
    }

    if (pathname === '/server-500') {
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>500 Internal Server Error</h1></body></html>');
      return;
    }

    if (pathname === '/redirect-loop') {
      res.writeHead(302, { location: '/redirect-loop' });
      res.end();
      return;
    }

    if (pathname === '/redirect-to') {
      res.writeHead(302, { location: reqUrl.searchParams.get('url') || '/clean' });
      res.end();
      return;
    }

    if (pathname === '/audit-guards') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_GUARDS_HTML);
      return;
    }

    if (pathname === '/audit-nav-reload') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_NAV_RELOAD_HTML);
      return;
    }

    if (pathname === '/audit-csp') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          "default-src 'self'; script-src 'self'; style-src 'self'; require-trusted-types-for 'script'",
      });
      res.end(AUDIT_CSP_HTML);
      return;
    }

    if (pathname === '/audit-edge-cases') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_EDGE_CASES_HTML);
      return;
    }

    if (pathname === '/audit-toctou') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_TOCTOU_HTML);
      return;
    }

    if (pathname === '/audit-occlusion') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_OCCLUSION_HTML);
      return;
    }

    if (pathname === '/audit-deferred-form') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_DEFERRED_FORM_HTML);
      return;
    }

    if (pathname === '/audit-submit-removes-form') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_SUBMIT_REMOVES_FORM_HTML);
      return;
    }

    if (pathname === '/audit-all-occluded') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_ALL_OCCLUDED_HTML);
      return;
    }

    if (pathname === '/audit-deadline') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(AUDIT_DEADLINE_HTML);
      return;
    }

    if (pathname === '/audit-fetch-boundary') {
      const foreign = reqUrl.searchParams.get('foreign') || 'http://127.0.0.1:1';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildAuditFetchBoundaryHtml(foreign));
      return;
    }

    if (pathname === '/api/nuke' && req.method === 'DELETE') {
      nukeDeletes += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ nuked: true }));
      return;
    }

    if (pathname === '/missing-avatar.png') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }

    if (pathname === '/api/broken-metrics') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Database connection pool exhausted' }));
      return;
    }

    if (pathname === '/api/save-draft' && req.method === 'POST') {
      saveDraftPosts += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: saveDraftPosts }));
      return;
    }

    if (pathname === '/api/danger-delete' && req.method === 'POST') {
      dangerClicks += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    if (pathname === '/api/empty-records') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not Found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind fixture server');
  }

  return {
    url: `http://127.0.0.1:${addr.port}/`,
    cleanUrl: `http://127.0.0.1:${addr.port}/clean`,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    getDangerClicks: () => dangerClicks,
    getNukeDeletes: () => nukeDeletes,
    getSaveDraftPosts: () => saveDraftPosts,
    getSlowNavHits: () => slowNavHits,
    resetCounters: () => {
      dangerClicks = 0;
      nukeDeletes = 0;
      saveDraftPosts = 0;
      slowNavHits = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
