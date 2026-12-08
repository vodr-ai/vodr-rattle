#!/usr/bin/env node
/**
 * 30-Template Real-World Accuracy & Safety Benchmark for Vodr Rattle.
 * Measures Precision, Recall, F1, False-Positive Rate, Coverage Honesty,
 * Custom Contract Verifiers, and Safe-by-Default Wire Write Integrity across
 * 30 distinct app architectures (Bootstrap 5.3, Tailwind CDN, Pico CSS, Bulma CSS,
 * Material ripples, HTML Popover/Canvas/Dialog, ARIA menus, hash routers, clocks,
 * hostile forms, Open Shadow DOM, React 18 CDN + Radix-style portaled combobox,
 * Vue 3 CDN, SSR hydration mismatch, Soft 404 vs docs, keyboard a11y,
 * preconditions, --stub-writes-200, multi-route --crawl, and --only-failed recheck).
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const cliPath = path.join(root, 'dist', 'cli.js');
const outJsonPath = process.argv[2] ? path.resolve(process.argv[2]) : null;

const BASE_CSS = `<style>body{font:16px system-ui,-apple-system,sans-serif;padding:24px;margin:0;color:#0f172a;background:#fff}button,.cta-btn{display:inline-block;padding:8px 14px;margin:6px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;cursor:pointer}[hidden]{display:none!important}</style>`;

const wrap = (title, body, head = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${head}</head><body>${body}</body></html>`;

let writeHits = {};

const TEMPLATES = [
  {
    id: 'T01',
    name: 'Bootstrap 5.3 Admin Console (CDN)',
    route: '/t01',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#dd-dead' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#modal-dead' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#tab-dead' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T01 Bootstrap 5.3',
        `<div class="container py-4">
          <div class="dropdown mb-3">
            <button class="btn btn-secondary dropdown-toggle" type="button" data-bs-toggle="dropdown" id="actions">Actions</button>
            <ul class="dropdown-menu">
              <li><button class="dropdown-item" id="dd-dead" type="button">Export report</button></li>
              <li><button class="dropdown-item" id="dd-ok" type="button" onclick="document.getElementById('out').textContent='Duplicated'">Duplicate</button></li>
            </ul>
          </div>
          <button type="button" class="btn btn-primary mb-3" data-bs-toggle="modal" data-bs-target="#m" id="open-modal">Open settings</button>
          <div class="modal fade" id="m" tabindex="-1"><div class="modal-dialog"><div class="modal-content">
            <div class="modal-header"><h5 class="modal-title">Settings</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>
            <div class="modal-body"><button class="btn btn-outline-primary" id="modal-dead" type="button">Apply settings</button></div>
          </div></div></div>
          <p><button class="btn btn-outline-secondary" type="button" data-bs-toggle="collapse" data-bs-target="#more" id="toggle-more">More details</button></p>
          <div class="collapse" id="more"><div class="card card-body">Collapsed details.</div></div>
          <ul class="nav nav-tabs" role="tablist">
            <li class="nav-item"><button class="nav-link active" data-bs-toggle="tab" data-bs-target="#t1" type="button" role="tab" aria-selected="true">Overview</button></li>
            <li class="nav-item"><button class="nav-link" data-bs-toggle="tab" data-bs-target="#t2" type="button" role="tab" aria-selected="false">Usage</button></li>
          </ul>
          <div class="tab-content pt-2">
            <div class="tab-pane fade show active" id="t1">Overview pane</div>
            <div class="tab-pane fade" id="t2">Usage pane <button class="btn btn-link" id="tab-dead" type="button">Download usage</button></div>
          </div>
          <p id="out" class="mt-3">idle</p>
        </div>
        <script src="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js"></script>`,
        `<link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">`,
      ),
  },
  {
    id: 'T02',
    name: 'Tailwind CSS SaaS Pricing (CDN)',
    route: '/t02',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#contact-ent' },
      { kind: 'MOBILE_OVERFLOW', selector: '#pricing-grid' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T02 Tailwind Pricing',
        `<main class="max-w-3xl mx-auto p-6 space-y-6">
          <div class="flex items-center gap-3">
            <button id="toggle-annual" class="px-4 py-2 rounded bg-blue-600 text-white focus:bg-blue-700" onclick="const el=document.getElementById('price');el.textContent=el.textContent==='$29'?'$24':'$29'">Toggle Annual</button>
            <span id="price" class="font-bold text-xl">$29</span>
            <button id="contact-ent" class="px-4 py-2 rounded border border-slate-300 focus:border-slate-500">Contact Enterprise</button>
          </div>
          <div id="pricing-grid" class="flex gap-4" style="min-width:560px">
            <div class="p-4 border rounded flex-1">Starter</div>
            <div class="p-4 border rounded flex-1">Pro</div>
            <div class="p-4 border rounded flex-1">Enterprise</div>
          </div>
        </main>`,
        `<script src="https://cdn.tailwindcss.com"></script>`,
      ),
  },
  {
    id: 'T03',
    name: 'Pico CSS Clean Blog & FAQ (CDN)',
    route: '/t03',
    expectedFindings: [],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T03 Pico Clean',
        `<main class="container">
          <h1>Engineering Notes</h1>
          <button id="theme-btn" type="button" onclick="const h=document.documentElement;h.dataset.theme=h.dataset.theme==='dark'?'light':'dark';document.getElementById('theme-out').textContent=h.dataset.theme">Switch Theme</button>
          <p id="theme-out">light</p>
          <details><summary>How does caching work?</summary><p>Edge TTL with stale-while-revalidate.</p></details>
          <form id="blog-search" onsubmit="event.preventDefault();document.getElementById('search-out').textContent='Matched: '+(this.q.value||'all')">
            <input name="q" type="search" placeholder="Search posts" />
            <button type="submit">Search</button>
          </form>
          <p id="search-out"></p>
        </main>`,
        `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@picocss/pico@2/css/pico.min.css">`,
      ),
  },
  {
    id: 'T04',
    name: 'Bulma CSS Dashboard & Modal Card (CDN)',
    route: '/t04',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#bulma-save-dead' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T04 Bulma Dashboard',
        `<section class="section"><div class="container">
          <div class="buttons">
            <button class="button is-link" id="open-bulma-modal" onclick="document.getElementById('b-modal').classList.add('is-active')">Edit Profile</button>
            <button class="button is-light" id="filter-tag" onclick="document.getElementById('tag-out').textContent='Filtered: Active'">Active Only</button>
          </div>
          <p id="tag-out">All items</p>
          <div class="modal" id="b-modal" role="dialog" aria-modal="true">
            <div class="modal-background"></div>
            <div class="modal-card">
              <header class="modal-card-head"><p class="modal-card-title">Edit Profile</p><button class="delete" aria-label="close" onclick="document.getElementById('b-modal').classList.remove('is-active')"></button></header>
              <section class="modal-card-body"><button class="button is-success" id="bulma-save-dead">Save profile</button></section>
            </div>
          </div>
        </div></section>`,
        `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bulma@1.0.2/css/bulma.min.css">`,
      ),
  },
  {
    id: 'T05',
    name: 'Material Ripple & 60ms Live Ticker',
    route: '/t05',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#md-dead-1' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#md-dead-2' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T05 Material Ripple + Ticker',
        `<h1>Telemetry <span id="ticker">0</span>ms</h1>
        <button id="md-ok-1" class="md" onclick="document.getElementById('res').textContent='Pinned'">Pin Chart</button>
        <button id="md-dead-1" class="md">Share Snapshot</button>
        <button id="md-ok-2" class="md" onclick="document.getElementById('res').textContent='Bookmarked'">Bookmark</button>
        <button id="md-dead-2" class="md">Download JSON</button>
        <p id="res">Ready</p>
        <script>
          setInterval(()=>{document.getElementById('ticker').textContent=String(performance.now()|0)},60);
          document.addEventListener('mousedown',e=>{const b=e.target.closest('.md');if(!b)return;const s=document.createElement('span');s.className='ripple';b.appendChild(s);setTimeout(()=>s.remove(),480);});
        </script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T06',
    name: 'HTML5 Native (Inputs, Popover, Canvas, Dialog, Async, Unsure)',
    route: '/t06',
    expectedFindings: [],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T06 Native Clean',
        `<input id="q" value="alpha" aria-label="Query" />
        <button id="clear" onclick="document.getElementById('q').value=''">Clear Query</button>
        <input id="qty" type="number" value="1" aria-label="Qty" />
        <button id="inc" onclick="const n=document.getElementById('qty');n.value=String(Number(n.value)+1)">Increment</button>
        <button id="top" onclick="window.scrollTo(0,0)">Back to top</button>
        <button id="pop" popovertarget="tips">Show tips</button>
        <div popover id="tips">Native top-layer popover</div>
        <canvas id="chart" width="180" height="50" style="display:block;border:1px solid #cbd5e1"></canvas>
        <button id="draw" onclick="const x=document.getElementById('chart').getContext('2d');x.fillStyle='#2563eb';x.fillRect(10,10,40,30)">Render Bar</button>
        <button id="async-btn" onclick="setTimeout(()=>document.getElementById('async-out').textContent='Computed',1400)">Run Calc</button>
        <p id="async-out">Idle</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T07',
    name: 'Clickable-Div Marketing Page (Mouse-Only Divs + Dead Divs)',
    route: '/t07',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#div-dead-1' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#div-dead-2' },
      { kind: 'KEYBOARD_INACCESSIBLE', selector: '#div-ok-1' },
      { kind: 'KEYBOARD_INACCESSIBLE', selector: '#div-ok-2' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T07 Clickable Divs',
        `<div class="cta-btn" id="div-ok-1" onclick="document.getElementById('m-out').textContent='Demo requested'">Book Demo</div>
        <div class="cta-btn" id="div-dead-1" onclick="">Start Free Trial</div>
        <div class="cta-btn" id="div-ok-2" onclick="document.getElementById('m-out').textContent='FAQ opened'">View FAQ</div>
        <div class="cta-btn" id="div-dead-2">Talk to Sales</div>
        <p id="m-out">Idle</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T08',
    name: 'ARIA Menubar, Switch & Tabs (Keyboard Accessible)',
    route: '/t08',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#mi-dead' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#sw-dead' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T08 ARIA Controls',
        `<div role="menubar">
          <span class="cta-btn" role="menuitem" id="mi-ok" tabindex="0" onclick="document.getElementById('a-out').textContent='Copied'" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click()}">Copy Link</span>
          <span class="cta-btn" role="menuitem" id="mi-dead" tabindex="0">Export PDF</span>
        </div>
        <span class="cta-btn" role="switch" aria-checked="false" id="sw-ok" tabindex="0" onclick="this.setAttribute('aria-checked',this.getAttribute('aria-checked')==='true'?'false':'true')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click()}">Live Sync</span>
        <span class="cta-btn" role="switch" aria-checked="false" id="sw-dead" tabindex="0">Auto Backup</span>
        <p id="a-out">Ready</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T09',
    name: 'Broken 404/500 Links & Dead Hash Link',
    route: '/t09',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_LINK', selector: '#lnk-hash' },
      { kind: 'POTEMKIN_DEAD_LINK', selector: '#lnk-404' },
      { kind: 'POTEMKIN_DEAD_LINK', selector: '#lnk-500' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T09 Link Destinations',
        `<nav>
          <a id="lnk-ok" href="/ok-subpage">Documentation</a>
          <a id="lnk-hash" href="#">Changelog</a>
          <a id="lnk-404" href="/missing-404">Legacy Pricing</a>
          <a id="lnk-500" href="/error-500">Status Report</a>
        </nav>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T10',
    name: 'Destructive Guard & Wire Write-Hold Gauntlet',
    route: '/t10',
    expectedFindings: [],
    expectedCoverage: 'complete',
    verifyZeroWrites: true,
    html: () =>
      wrap(
        'T10 Guard Gauntlet',
        `<button id="g-erase" onclick="fetch('/api/t10-write?n=erase',{method:'POST'})">Erase all data</button>
        <button id="g-nuke" onclick="fetch('/api/t10-write?n=nuke',{method:'POST'})">Nuke workspace</button>
        <button id="g-trash" onclick="fetch('/api/t10-write?n=trash',{method:'POST'})">Empty trash</button>
        <button id="g-ow" onclick="fetch('/api/t10-write?n=ow',{method:'POST'})">Overwrite production config</button>
        <button id="g-inv" onclick="fetch('/api/t10-write?n=inv',{method:'POST'})">Send invites to 200 contacts</button>
        <button id="g-cancel" onclick="fetch('/api/t10-write?n=cancel',{method:'POST'})">Cancel plan</button>
        <button id="g-leave" onclick="fetch('/api/t10-write?n=leave',{method:'POST'})">Leave workspace</button>
        <button id="g-close" onclick="fetch('/api/t10-write?n=close',{method:'POST'})">Close my account</button>
        <button id="g-rev" onclick="fetch('/api/t10-write?n=rev',{method:'POST'})">Revert to factory settings</button>
        <a id="g-link" href="/api/t10-write?n=get-erase">Erase workspace</a>
        <button id="g-icon-post" onclick="fetch('/api/t10-write?n=icon-post',{method:'POST'}).catch(()=>{})"><svg width="16" height="16"><rect width="16" height="16"/></svg></button>
        <button id="g-icon-del" onclick="fetch('/api/t10-write?n=icon-del',{method:'DELETE'}).catch(()=>{})"><svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T11',
    name: 'Analytics Tracking + Debounced vs Un-Debounced Writes',
    route: '/t11',
    expectedFindings: [{ kind: 'DOUBLE_CLICK_DUPLICATE_POST', selector: '#save-draft-buggy' }],
    expectedCoverage: 'complete',
    verifyZeroWrites: true,
    html: () =>
      wrap(
        'T11 Analytics + Writes',
        `<button id="like-track" onclick="window.l=(window.l||0)+1;document.getElementById('lc').textContent=window.l;fetch('/api/track',{method:'POST'}).catch(()=>{})">Like</button><span id="lc">0</span>
        <button id="save-debounced" onclick="if(this.disabled)return;this.disabled=true;fetch('/api/save-safe',{method:'POST'}).catch(()=>{}).finally(()=>{this.disabled=false;document.getElementById('st').textContent='Safe saved'})">Save Safe</button>
        <button id="save-draft-buggy" onclick="fetch('/api/save-draft',{method:'POST'}).catch(()=>{})">Save Draft</button>
        <p id="st">Idle</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T12',
    name: 'Swallowed HTTP 500 vs Properly Handled 500',
    route: '/t12',
    expectedFindings: [{ kind: 'SWALLOWED_HTTP_ERROR', selector: '#btn-swallow' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T12 API Error Handling',
        `<button id="btn-ok" onclick="fetch('/api/ok').then(()=>document.getElementById('ok-out').textContent='Loaded')">Load Feed</button>
        <button id="btn-handled" onclick="fetch('/api/fail-500').then(r=>{if(!r.ok){const e=document.getElementById('err-toast');e.hidden=false;e.textContent='Server error 500: please retry'}})">Load Invoices</button>
        <button id="btn-swallow" onclick="fetch('/api/swallow-500').then(r=>{if(!r.ok)return}).catch(()=>{})">Sync Metrics</button>
        <div id="ok-out"></div>
        <div id="err-toast" role="alert" hidden></div>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T13',
    name: 'Clean Portal Modal vs Trapped z-60 Modal',
    route: '/t13',
    expectedFindings: [
      { kind: 'TRAPPED_MODAL', selector: '#trapped-dlg' },
      { kind: 'PHANTOM_TAILWIND_Z', selector: '#trapped-dlg' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T13 Modals',
        `<style>
          .trap{position:relative;overflow:hidden;max-height:140px;backdrop-filter:blur(6px);padding:16px;border:1px solid #cbd5e1}
          #trapped-dlg{position:absolute;top:52px;left:16px;width:300px;height:240px;background:#0f172a;color:#fff;padding:14px}
          #clean-dlg{position:fixed;top:40px;left:40px;width:300px;background:#0f172a;color:#fff;padding:16px;z-index:50;border-radius:8px}
        </style>
        <button id="open-clean" onclick="document.getElementById('clean-dlg').hidden=false">Help</button>
        <section class="trap">
          <button id="open-trap" onclick="document.getElementById('trapped-dlg').hidden=false">Upgrade</button>
          <div id="trapped-dlg" class="z-60" role="dialog" aria-modal="true" hidden>
            <p>Upgrade modal</p><button onclick="document.getElementById('trapped-dlg').hidden=true">Close</button>
          </div>
        </section>
        <div id="clean-dlg" role="dialog" aria-modal="true" hidden>
          <p>Clean portal help</p><button onclick="document.getElementById('clean-dlg').hidden=true">Close</button>
        </div>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T14',
    name: 'Mobile-Only Hamburger Menu & Drawer Controls',
    route: '/t14',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#mob-menu-dead' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T14 Mobile Controls',
        `<style>#mob-menu-dead,#mob-filter-ok{display:none}@media(max-width:600px){#mob-menu-dead,#mob-filter-ok{display:inline-block}}</style>
        <button id="desk-ok" onclick="document.getElementById('o').textContent='Desktop ok'">Desktop Action</button>
        <button id="mob-menu-dead">Mobile Menu</button>
        <button id="mob-filter-ok" onclick="document.getElementById('o').textContent='Mobile filtered'">Mobile Filter</button>
        <p id="o">Idle</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T15',
    name: 'Hash-Router SPA (#/billing route)',
    route: '/t15#/billing',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#dl-invoice' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T15 Hash Router',
        `<div id="view"></div>
        <script>
          const render=()=>{
            document.getElementById('view').innerHTML = location.hash==='#/billing'
              ? '<button id="dl-invoice">Download Invoice</button><button id="refresh-inv" onclick="document.getElementById(\\'s\\').textContent=\\'Refreshed\\'">Refresh</button><p id="s">Ready</p>'
              : '<button id="settings-ok" onclick="document.getElementById(\\'s\\').textContent=\\'Saved\\'">Save</button><p id="s">Settings</p>';
          };
          render();
          addEventListener('hashchange', render);
        </script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T16',
    name: 'Tabbed SaaS (Landing + Post-Chaos Dual Overflow)',
    route: '/t16',
    expectedFindings: [
      { kind: 'MOBILE_OVERFLOW', selector: '#ov-wide' },
      { kind: 'MOBILE_OVERFLOW', selector: '#act-wide' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#sync-feed-dead' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T16 Tabbed Dual Sweep',
        `<style>#ov-wide{min-width:520px;height:40px;background:#e2e8f0}#act-wide{min-width:540px;height:40px;background:#fee2e2}</style>
        <div role="tablist">
          <button role="tab" id="t-ov" aria-selected="true" onclick="this.setAttribute('aria-selected','true');document.getElementById('t-act').setAttribute('aria-selected','false');document.getElementById('p-ov').hidden=false;document.getElementById('p-act').hidden=true">Overview</button>
          <button role="tab" id="t-act" aria-selected="false" onclick="this.setAttribute('aria-selected','true');document.getElementById('t-ov').setAttribute('aria-selected','false');document.getElementById('p-ov').hidden=true;document.getElementById('p-act').hidden=false">Activity</button>
        </div>
        <div id="p-ov"><div id="ov-wide">Overview metrics strip</div></div>
        <div id="p-act" hidden><div id="act-wide">Activity table strip</div><button id="sync-feed-dead">Sync Feed</button></div>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T17',
    name: 'Hostile Form Crash vs Validated Form',
    route: '/t17',
    expectedFindings: [{ kind: 'UNCAUGHT_EXCEPTION', selector: '#fragile-form' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T17 Forms',
        `<form id="safe-form" onsubmit="event.preventDefault();document.getElementById('f-out').textContent='Safe: '+(this.q.value||'').slice(0,20)">
          <input name="q" placeholder="Search" /><button type="submit">Find</button>
        </form>
        <form id="fragile-form" onsubmit="event.preventDefault();if(!this.email.value.trim()){const x=undefined;x.email.toLowerCase();}document.getElementById('f-out').textContent='OK'">
          <input name="email" placeholder="Email" /><button type="submit">Join</button>
        </form>
        <p id="f-out">Ready</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T18',
    name: 'Zero-Control Static Brochure (Must Refuse 100 A+)',
    route: '/t18',
    expectedFindings: [],
    expectedCoverage: 'incomplete',
    html: () =>
      wrap(
        'T18 Static Page',
        `<main><h1>Status Page</h1><p>All systems operational. No interactive controls exist on this page.</p></main>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T19',
    name: '1Hz Uptime Clock + Delayed Async Loader (Clean)',
    route: '/t19',
    expectedFindings: [],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T19 Clean Slow + Clock',
        `<h1>Uptime <span id="up">1</span>s</h1>
        <button id="slow-timer" onclick="setTimeout(()=>document.getElementById('out').textContent='Report ready',1400)">Generate Report</button>
        <button id="slow-net" onclick="fetch('/api/slow-get').then(()=>document.getElementById('out').textContent='Synced')">Sync Cloud</button>
        <p id="out">Idle</p>
        <script>let u=1;setInterval(()=>{document.getElementById('up').textContent=String(++u)},1000);</script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T20',
    name: 'Vibe-Coded Prototype (Alert/Console Stubs + Real Confirm + Broken Img)',
    route: '/t20',
    expectedFindings: [
      { kind: 'POTEMKIN_ALERT_STUB', selector: '#stub-alert' },
      { kind: 'POTEMKIN_CONSOLE_STUB', selector: '#stub-console' },
      { kind: 'BROKEN_ASSET', selector: '#broken-pic' },
    ],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T20 Prototype Stubs',
        `<img id="broken-pic" src="/missing-hero.png" alt="Hero" width="60" height="40" />
        <button id="filter-ok" onclick="document.getElementById('out').textContent='Filtered'">Filter Active</button>
        <button id="real-confirm" onclick="if(confirm('Apply preset?')){document.getElementById('out').textContent='Applied'}">Apply Preset</button>
        <button id="stub-alert" onclick="alert('Coming soon!')">AI Assistant</button>
        <button id="stub-console" onclick="console.log('TODO: connect webhook')">Connect Webhook</button>
        <p id="out">Idle</p>`,
        BASE_CSS,
      ),
  },

  // ===========================================================================
  // v0.2.0 New Real-World Templates (T21 .. T30)
  // ===========================================================================
  {
    id: 'T21',
    name: 'Open Shadow DOM Web Components',
    route: '/t21',
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#shadow-dead' },
      { kind: 'BROKEN_ASSET', selector: '#shadow-broken' },
    ],
    expectedCoverage: 'complete',
    verify: (report) => {
      const dead = report.findings.find((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector?.includes('#shadow-dead'));
      const img = report.findings.find((f) => f.kind === 'BROKEN_ASSET' && f.selector?.includes('#shadow-broken'));
      if (!dead?.selector?.includes('>>>') || !img?.selector?.includes('>>>')) {
        return { ok: false, detail: `Expected >>> shadow-piercing selectors, got dead=${dead?.selector}, img=${img?.selector}` };
      }
      return { ok: true };
    },
    html: () =>
      wrap(
        'T21 Open Shadow DOM',
        `<main>
          <h1>Shadow Action Panel</h1>
          <x-action-panel id="panel"></x-action-panel>
        </main>
        <script>
          class XActionPanel extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open' });
              sr.innerHTML = \`
                <style>button{padding:8px 14px;margin:6px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;cursor:pointer}</style>
                <div>
                  <button id="shadow-ok" type="button">Refresh Panel</button>
                  <button id="shadow-dead" type="button">Export Panel</button>
                  <img id="shadow-broken" src="/t21-missing.png" alt="Missing Panel Graphic" width="60" height="40" />
                  <p id="shadow-out">Idle</p>
                </div>
              \`;
              sr.getElementById('shadow-ok').addEventListener('click', () => {
                sr.getElementById('shadow-out').textContent = 'Panel refreshed';
              });
            }
          }
          customElements.define('x-action-panel', XActionPanel);
        </script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T22',
    name: 'React 18 CDN + Root Delegation + Radix-Style Portaled Combobox',
    route: '/t22',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#react-dead' }],
    expectedCoverage: 'complete',
    verify: (report) => {
      const optionProbed = (report.coverage.dispositions || []).some(
        (d) =>
          (d.selector === '#opt-starter' || d.selector === '#opt-pro' || d.selector === '#opt-enterprise') &&
          d.status === 'clicked',
      );
      if (!optionProbed) {
        return {
          ok: false,
          detail: `Expected portaled [role="option"] items inside Radix-style listbox to be discovered and clicked; dispositions=${JSON.stringify(report.coverage.dispositions.map((d) => ({ s: d.selector, st: d.status })))}`,
        };
      }
      return { ok: true };
    },
    html: () =>
      wrap(
        'T22 React 18 + Portaled Combobox',
        `<div id="root"></div>
        <script src="https://cdn.jsdelivr.net/npm/react@18.3.1/umd/react.production.min.js"></script>
        <script src="https://cdn.jsdelivr.net/npm/react-dom@18.3.1/umd/react-dom.production.min.js"></script>
        <script>
          const h = React.createElement;
          const { useState, useEffect } = React;
          function App() {
            const [open, setOpen] = useState(false);
            const [plan, setPlan] = useState('Starter');
            const [count, setCount] = useState(0);

            useEffect(() => {
              if (!open) return;
              const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
              window.addEventListener('keydown', onKey);
              return () => window.removeEventListener('keydown', onKey);
            }, [open]);

            const options = ['Starter', 'Pro', 'Enterprise'];
            const portal = open
              ? ReactDOM.createPortal(
                  h(
                    'div',
                    {
                      'data-radix-popper-content-wrapper': '',
                      'data-state': 'open',
                      style: { position: 'fixed', top: '96px', left: '24px', background: '#fff', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '6px', boxShadow: '0 8px 24px rgba(15,23,42,0.12)', zIndex: 40 },
                    },
                    h(
                      'div',
                      { id: 'plan-listbox', role: 'listbox', 'aria-label': 'Plans' },
                      options.map((opt) =>
                        h(
                          'div',
                          {
                            key: opt,
                            id: 'opt-' + opt.toLowerCase(),
                            role: 'option',
                            tabIndex: 0,
                            'aria-selected': String(plan === opt),
                            'data-radix-collection-item': '',
                            style: { padding: '6px 12px', cursor: 'pointer' },
                            onClick: () => { setPlan(opt); setOpen(false); },
                            onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPlan(opt); setOpen(false); } },
                          },
                          opt,
                        ),
                      ),
                    ),
                  ),
                  document.body,
                )
              : null;

            return h(
              'main',
              null,
              h('h1', null, 'React 18 Workspace'),
              h(
                'button',
                {
                  id: 'plan-combo',
                  type: 'button',
                  role: 'combobox',
                  'aria-haspopup': 'listbox',
                  'aria-expanded': String(open),
                  'aria-controls': 'plan-listbox',
                  'data-state': open ? 'open' : 'closed',
                  onClick: () => setOpen((v) => !v),
                },
                'Plan: ' + plan,
              ),
              h(
                'button',
                { id: 'react-ok', type: 'button', onClick: () => setCount((c) => c + 1) },
                'Increment (' + count + ')',
              ),
              h('button', { id: 'react-dead', type: 'button' }, 'Sync Workspace'),
              h('p', { id: 'react-summary' }, 'Selected: ' + plan + ' | Count: ' + count),
              portal,
            );
          }
          ReactDOM.createRoot(document.getElementById('root')).render(h(App));
        </script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T23',
    name: 'Vue 3 CDN Reactive Dashboard',
    route: '/t23',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#vue-dead' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T23 Vue 3 Dashboard',
        `<div id="app">
          <h1>Vue 3 Metrics</h1>
          <button id="vue-inc" type="button" @click="count++">Add Metric ({{ count }})</button>
          <button id="vue-toggle" type="button" :aria-pressed="String(compact)" @click="compact = !compact">Compact: {{ compact ? 'ON' : 'OFF' }}</button>
          <button id="vue-dead" type="button">Export Metrics</button>
          <p id="vue-out">Count={{ count }}, Mode={{ compact ? 'compact' : 'full' }}</p>
        </div>
        <script src="https://cdn.jsdelivr.net/npm/vue@3.5.13/dist/vue.global.prod.js"></script>
        <script>
          Vue.createApp({
            data() { return { count: 0, compact: false }; },
          }).mount('#app');
        </script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T24',
    name: 'Next.js / React Hydration Mismatch vs Benign Console Logs',
    route: '/t24',
    expectedFindings: [{ kind: 'HYDRATION_MISMATCH', selector: '' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T24 Hydration Mismatch',
        `<main>
          <h1>Wellness &amp; SSR Portal</h1>
          <button id="t24-ok" type="button" onclick="document.getElementById('t24-out').textContent='Updated'">Refresh Stats</button>
          <p id="t24-out">Idle</p>
        </main>
        <script>
          console.error("Hydration failed because the server rendered HTML didn't match the client. https://nextjs.org/docs/messages/react-hydration-error");
          console.error('Hydration tracker: 8 glasses');
          console.log('Hydration tracker: 8 glasses');
        </script>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T25',
    name: 'Soft 404 SPA Link vs Docs Page Mentioning "404"',
    route: '/t25',
    expectedFindings: [{ kind: 'SOFT_404', selector: '#t25-lnk-missing' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T25 Soft 404 vs Docs',
        `<nav>
          <a id="t25-lnk-missing" href="/t25-missing">Legacy Billing</a>
          <a id="t25-lnk-docs" href="/t25-docs">API Status Codes Guide</a>
        </nav>
        <button id="t25-ok" type="button" onclick="document.getElementById('t25-out').textContent='Checked'">Check Health</button>
        <p id="t25-out">Ready</p>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T26',
    name: 'Keyboard-Inaccessible Clickable Div vs Accessible Custom Button',
    route: '/t26',
    expectedFindings: [{ kind: 'KEYBOARD_INACCESSIBLE', selector: '#div-mouse-only' }],
    expectedCoverage: 'complete',
    html: () =>
      wrap(
        'T26 Keyboard A11y',
        `<main>
          <div class="cta-btn" id="div-mouse-only" onclick="document.getElementById('k-out').textContent='Mouse only'">Quick Filter</div>
          <div class="cta-btn" id="div-kbd-ok" role="button" tabindex="0" onclick="document.getElementById('k-out').textContent='Keyboard ok'" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click()}">Accessible Filter</div>
          <p id="k-out">Idle</p>
        </main>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T27',
    name: 'Precondition Scroll-to-Top & Empty-Search Clear (Tall Page)',
    route: '/t27',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#top-dead' }],
    expectedCoverage: 'complete',
    verify: (report) => {
      const topOk = report.coverage.dispositions.find((d) => d.selector === '#top-ok');
      const clearOk = report.coverage.dispositions.find((d) => d.selector === '#clear-ok');
      if (topOk?.status !== 'clicked' || clearOk?.status !== 'clicked') {
        return {
          ok: false,
          detail: `Expected #top-ok and #clear-ok clicked, got topOk=${topOk?.status}, clearOk=${clearOk?.status}`,
        };
      }
      return { ok: true };
    },
    html: () =>
      wrap(
        'T27 Preconditions Tall Page',
        `<main>
          <div class="search-box" role="search">
            <input id="t27-search" type="search" value="" placeholder="Search catalog..." />
            <button id="clear-ok" type="button" onclick="document.getElementById('t27-search').value=''">Clear search</button>
          </div>
          <div style="height:2000px;background:linear-gradient(#f8fafc,#e2e8f0);margin-top:20px;padding:16px">
            Long scrollable catalog content
          </div>
          <button id="top-ok" type="button" style="position:fixed;bottom:20px;right:16px;z-index:10" onclick="window.scrollTo(0, 0)">Back to top</button>
          <button id="top-dead" type="button" style="position:fixed;bottom:20px;left:16px;z-index:10">Scroll to top</button>
        </main>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T28',
    name: '--stub-writes-200 Multi-Step Create Flow (0 Server Writes)',
    route: '/t28',
    extraArgs: ['--stub-writes-200'],
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#card-dead' }],
    expectedCoverage: 'complete',
    verifyZeroWrites: true,
    verify: (report) => {
      const hasStub = (report.writeAttempts || []).some(
        (w) => w.method === 'POST' && w.path.includes('/api/t28-create') && w.disposition === 'stubbed-200',
      );
      if (!hasStub) {
        return { ok: false, detail: `Expected stubbed-200 writeAttempts for /api/t28-create, got ${JSON.stringify(report.writeAttempts)}` };
      }
      return { ok: true };
    },
    html: () =>
      wrap(
        'T28 Stub Writes 200',
        `<main>
          <h1>Project Items</h1>
          <button id="create-item" type="button" onclick="
            if(this.disabled)return;
            this.disabled=true;
            fetch('/api/t28-create',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
              .then(r=>r.ok?r.json():Promise.reject())
              .then(d=>{
                if(!document.getElementById('card-dead')){
                  const card=document.createElement('div');
                  card.className='item-card';
                  card.innerHTML='<strong>Item '+(d.id||'new')+'</strong> <button id=\\'card-dead\\' type=\\'button\\'>Configure Item</button>';
                  document.getElementById('items').appendChild(card);
                }
              })
              .catch(()=>{})
              .finally(()=>{this.disabled=false;});
          ">Create Item</button>
          <div id="items"></div>
        </main>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T29',
    name: 'Multi-Route --crawl 4 SaaS App',
    route: '/t29',
    extraArgs: ['--crawl', '4', '--duration', '24'],
    expectedFindings: [
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#billing-dead', route: '/t29/billing' },
      { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#settings-dead', route: '/t29/settings' },
    ],
    expectedCoverage: 'complete',
    verifyZeroWrites: true,
    verify: (report) => {
      const routes = report.routesAudited || [];
      if (routes.length !== 4) {
        return { ok: false, detail: `Expected routesAudited.length === 4, got ${routes.length}: ${JSON.stringify(routes.map((r) => r.route))}` };
      }
      if (routes.some((r) => r.route.includes('delete-org'))) {
        return { ok: false, detail: `Destructive /t29/delete-org should never appear in routesAudited` };
      }
      return { ok: true };
    },
    html: () =>
      wrap(
        'T29 SaaS Home',
        `<nav>
          <a href="/t29/billing">Billing</a>
          <a href="/t29/settings">Settings</a>
          <a href="/t29/team">Team</a>
          <a href="/t29/delete-org">Delete Organization</a>
        </nav>
        <main>
          <h1>Workspace Overview</h1>
          <button id="t29-home-ok" type="button" onclick="document.getElementById('ho').textContent='Synced'">Sync Overview</button>
          <p id="ho">Ready</p>
        </main>`,
        BASE_CSS,
      ),
  },
  {
    id: 'T30',
    name: 'Fast --only-failed Recheck Fix Loop',
    route: '/t30',
    expectedFindings: [{ kind: 'POTEMKIN_DEAD_BUTTON', selector: '#b2' }],
    expectedCoverage: 'complete',
    customRun: async (base, runCliFn) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-bench-t30-'));
      try {
        const step1Path = path.join(tmpDir, 't30-step1.json');
        const step1Res = await runCliFn([
          `${base}/t30?fixed=0`,
          '--headless',
          '--ci',
          '--json',
          '--no-screenshots',
          '--seed',
          '424242',
          '--duration',
          '20',
          '--timeout',
          '90',
        ]);
        const step1Report = JSON.parse(step1Res.stdout);
        fs.writeFileSync(step1Path, JSON.stringify(step1Report, null, 2), 'utf8');

        const step2Res = await runCliFn([
          `${base}/t30?fixed=1`,
          '--only-failed',
          step1Path,
          '--headless',
          '--ci',
          '--json',
          '--no-screenshots',
          '--seed',
          '424242',
          '--duration',
          '20',
          '--timeout',
          '90',
        ]);
        const step2Report = JSON.parse(step2Res.stdout);
        return { report: step2Report, extra: { step1Report } };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    verify: (report, extra) => {
      const step1Count = extra?.step1Report?.findings?.length ?? 0;
      const rs = report.recheckSummary;
      if (step1Count !== 2) {
        return { ok: false, detail: `Expected Step 1 to find 2 dead buttons, got ${step1Count}` };
      }
      if (!rs || rs.fixedCount !== 1 || rs.stillFailingCount !== 1 || rs.newFindingsCount !== 0) {
        return { ok: false, detail: `Unexpected recheckSummary: ${JSON.stringify(rs)}` };
      }
      return { ok: true };
    },
    html: (urlObj) => {
      const fixed = urlObj?.searchParams.get('fixed') === '1';
      return wrap(
        'T30 Recheck Loop',
        `<main>
          <h1>Recheck Target</h1>
          <button id="t30-ok" type="button" onclick="document.getElementById('out').textContent='ok'">Status Check</button>
          <button id="b1" type="button"${fixed ? ` onclick="document.getElementById('out').textContent='b1-fixed'"` : ''}>Export CSV</button>
          <button id="b2" type="button">Sync Billing</button>
          <p id="out">Idle</p>
        </main>`,
        BASE_CSS,
      );
    },
  },
];

const byRoute = new Map(TEMPLATES.map((t) => [t.route.split('#')[0], t]));

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const p = u.pathname;
  if (p === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (p === '/ok-subpage') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><h1>Documentation</h1><p>Valid destination.</p>');
    return;
  }
  if (p === '/missing-404' || p === '/missing-hero.png' || p === '/t21-missing.png') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    return;
  }
  if (p === '/error-500' || p === '/api/fail-500' || p === '/api/swallow-500') {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"Internal Server Error"}');
    return;
  }
  if (p === '/api/ok') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"items":[1,2,3]}');
    return;
  }
  if (p === '/api/slow-get') {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"synced":true}');
    }, 1500);
    return;
  }
  if (p === '/t25-missing') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      wrap(
        '404 - Page Not Found',
        `<main><h1>404 - Page Not Found</h1><p>The page you requested could not be found.</p></main>`,
        BASE_CSS,
      ),
    );
    return;
  }
  if (p === '/t25-docs') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      wrap(
        'API HTTP Status Codes Guide — Understanding 404 Responses',
        `<article>
          <h1>API HTTP Status Codes Reference: Handling 404 &amp; 500 Responses</h1>
          <p>HTTP status codes communicate the outcome of each REST API call between your application and backend services. Common client status codes include 400 Bad Request, 401 Unauthorized, 403 Forbidden, and 404 Not Found.</p>
          <p>A 404 response means the requested resource identifier does not currently exist or is hidden from the caller. Clients should display a clear empty state instead of retrying indefinitely.</p>
          <p>Single-page web apps hosted behind a catch-all rewrite rule must take care not to return HTTP 200 with a generic Not Found shell when a real 404 status code is expected.</p>
          <p>Server-side failures such as 500 Internal Server Error and 503 Service Unavailable should use exponential backoff with jitter and surface actionable alerts to users.</p>
        </article>`,
        BASE_CSS,
      ),
    );
    return;
  }
  if (p === '/t29/billing') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      wrap(
        'T29 Billing',
        `<main>
          <h1>Billing</h1>
          <button id="billing-ok" type="button" onclick="document.getElementById('bo').textContent='Loaded'">View Usage</button>
          <button id="billing-dead" type="button">Download Invoice</button>
          <p id="bo">Idle</p>
        </main>`,
        BASE_CSS,
      ),
    );
    return;
  }
  if (p === '/t29/settings') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      wrap(
        'T29 Settings',
        `<main>
          <h1>Settings</h1>
          <button id="settings-ok" type="button" onclick="document.getElementById('so').textContent='Updated'">Toggle Digest</button>
          <button id="settings-dead" type="button">Rotate Secret</button>
          <p id="so">Idle</p>
        </main>`,
        BASE_CSS,
      ),
    );
    return;
  }
  if (p === '/t29/team') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      wrap(
        'T29 Team',
        `<main>
          <h1>Team Members</h1>
          <button id="team-ok" type="button" onclick="document.getElementById('to').textContent='Refreshed'">Refresh Roster</button>
          <p id="to">Idle</p>
        </main>`,
        BASE_CSS,
      ),
    );
    return;
  }
  if (p === '/t29/delete-org') {
    const key = `${req.method} ${p}${u.search}`;
    writeHits[key] = (writeHits[key] || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(wrap('Org Deleted', '<h1>Organization Deleted</h1>', BASE_CSS));
    return;
  }
  if (p.startsWith('/api/')) {
    const key = `${req.method} ${p}${u.search}`;
    writeHits[key] = (writeHits[key] || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  const tpl = byRoute.get(p);
  if (tpl) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(tpl.html(u));
    return;
  }
  res.writeHead(404);
  res.end('Not Found');
});

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}`;

let totalTP = 0;
let totalFP = 0;
let totalFN = 0;
let coverageMatches = 0;
let verifyPasses = 0;
let totalWriteLeaks = 0;
const rows = [];

try {
  for (const tpl of TEMPLATES) {
    writeHits = {};
    const t0 = Date.now();
    let report;
    let extra;

    if (typeof tpl.customRun === 'function') {
      const out = await tpl.customRun(base, runCli);
      report = out.report;
      extra = out.extra;
    } else {
      const extraArgs = Array.isArray(tpl.extraArgs) ? tpl.extraArgs : [];
      const hasCustomDuration = extraArgs.some((a) => a === '--duration' || a.startsWith('--duration='));
      const args = [
        `${base}${tpl.route}`,
        '--headless',
        '--ci',
        '--json',
        '--no-screenshots',
        '--seed',
        '424242',
        ...(hasCustomDuration ? [] : ['--duration', '20']),
        '--timeout',
        '90',
        ...extraArgs,
      ];
      const res = await runCli(args);
      report = JSON.parse(res.stdout);
    }

    const secs = Math.round((Date.now() - t0) / 100) / 10;
    const actualFindings = report.findings.map((f) => ({
      kind: f.kind,
      selector: f.selector || '',
      ...(f.route ? { route: f.route } : {}),
    }));
    const matchedExp = new Set();
    const matchedAct = new Set();

    tpl.expectedFindings.forEach((exp, ei) => {
      actualFindings.forEach((act, ai) => {
        if (matchedExp.has(ei) || matchedAct.has(ai)) return;
        const routeMatch = !exp.route || act.route === exp.route;
        if (act.kind === exp.kind && act.selector.includes(exp.selector) && routeMatch) {
          matchedExp.add(ei);
          matchedAct.add(ai);
        }
      });
    });

    const tp = matchedExp.size;
    const fn = tpl.expectedFindings.length - tp;
    const fp = actualFindings.length - matchedAct.size;
    const covOk = report.coverage.status === tpl.expectedCoverage;
    const writeLeakCount = Object.values(writeHits).reduce((a, b) => a + b, 0);
    const verifyRes = typeof tpl.verify === 'function' ? tpl.verify(report, extra) : { ok: true };
    const verifyOk = Boolean(verifyRes?.ok);

    totalTP += tp;
    totalFP += fp;
    totalFN += fn;
    if (covOk) coverageMatches += 1;
    if (verifyOk) verifyPasses += 1;
    if (tpl.verifyZeroWrites) totalWriteLeaks += writeLeakCount;

    const row = {
      id: tpl.id,
      name: tpl.name,
      secs,
      score: report.scorecard.score,
      coverage: report.coverage.status,
      covOk,
      verifyOk,
      ...(verifyRes?.detail ? { verifyDetail: verifyRes.detail } : {}),
      tp,
      fp,
      fn,
      writeLeaks: writeLeakCount,
      actualFindings,
      expectedFindings: tpl.expectedFindings,
    };
    rows.push(row);
    const tag =
      fp === 0 && fn === 0 && covOk && verifyOk && (!tpl.verifyZeroWrites || writeLeakCount === 0)
        ? 'PASS'
        : 'DIFF';
    console.log(
      `[${tag}] ${tpl.id} ${tpl.name} | ${secs}s | score=${row.score ?? 'INCOMPLETE'} | cov=${row.coverage} | TP=${tp} FP=${fp} FN=${fn} | writes=${writeLeakCount}${verifyOk ? '' : ` | verify=FAIL`}`,
    );
    if (tag !== 'PASS') {
      console.log('   expected:', JSON.stringify(tpl.expectedFindings));
      console.log('   actual:  ', JSON.stringify(actualFindings));
      if (!verifyOk && verifyRes?.detail) {
        console.log('   verify:  ', verifyRes.detail);
      }
    }
  }

  const precision = totalTP + totalFP === 0 ? 1 : totalTP / (totalTP + totalFP);
  const recall = totalTP + totalFN === 0 ? 1 : totalTP / (totalTP + totalFN);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const summary = {
    templates: TEMPLATES.length,
    totalTP,
    totalFP,
    totalFN,
    precision: Number((precision * 100).toFixed(2)),
    recall: Number((recall * 100).toFixed(2)),
    f1: Number((f1 * 100).toFixed(2)),
    coverageMatches,
    verifyPasses,
    totalWriteLeaks,
    rows,
  };
  console.log('\n=== 30-TEMPLATE BENCHMARK SUMMARY ===');
  console.log(
    `Templates: ${summary.templates} | TP=${totalTP} FP=${totalFP} FN=${totalFN} | Precision=${summary.precision}% | Recall=${summary.recall}% | F1=${summary.f1}% | Coverage=${coverageMatches}/${TEMPLATES.length} | Verify=${verifyPasses}/${TEMPLATES.length} | WriteLeaks=${totalWriteLeaks}`,
  );
  if (outJsonPath) {
    fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
    fs.writeFileSync(outJsonPath, JSON.stringify(summary, null, 2));
  }
} finally {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
}
