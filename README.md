# Vodr Rattle

**Chaos critter finds localhost bugs in 20 seconds.**

[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-16a34a?style=flat-square)](https://nodejs.org)
[![Zero Runtime Dependencies](https://img.shields.io/badge/dependencies-0-f59e0b?style=flat-square)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-38bdf8?style=flat-square)](./LICENSE)

One command opens an isolated Chrome session behind an external loopback wire-guard proxy and turns a pixel **raccoon** (balanced full audit), **toddler** (mobile-first + rapid-tap masher), or **gremlin** (deep modal/dropdown + expanded form fuzzer) loose on your running app — exposing dead AI buttons and dead forms (including trivial `preventDefault()` / no-op assignment / empty async stubs, open Shadow DOM web components, same-origin iframes, CSS `:hover` menus, checkbox-gated controls, late-rendering UI, Radix/React/Vue/Svelte/Bootstrap dropdowns, dialogs, nested popovers, clickable divs, and mobile-only menus), broken `404`/`500` and HTTP `200` **Soft 404** links, React/Next.js/Vue/Svelte **hydration mismatches**, mouse-only **keyboard-inaccessible** `<div>`/`<span>` controls, `1440px → 768px → 375px` causal CSS overflows and trapped modals, hostile-input crashes, duplicate concurrent mutations, and swallowed `500`s — **safe by default**, holding all non-safe same-origin HTTP methods (`POST`/`PUT`/`PATCH`/`DELETE`/WebDAV, plus `X-HTTP-Method-Override` headers) and non-HMR `WebSocket`/`WebSocketStream` mutations across pages and workers unless you pass `--stub-writes-200` or `--allow-writes`.

No Playwright browser download. No `ffmpeg`. No API keys. No test specs. Lightweight zero-dependency npm package (`~275 KB`, `58` files). Ships a **Terminal Survival Receipt**, a **self-contained offline HTML Damage Report with cropped screenshots**, a **1-click `<1,500`-token Agent Fix Prompt**, **parallel multi-tab crawling (`--crawl`, `--concurrency 1..6`)**, **V8 precise coverage click classification**, **immutable event-sourced JSONL traces (`--save-trace`) with sub-millisecond offline replay (`vodr-rattle judge <trace.jsonl>`)**, **fast `<3s` diff rechecks (`--only-failed`)**, **zero-dep animated GIF89a (`--record-gif`) and lossless 24-bit APNG (`--record-apng`) recordings**, and a **native stdio MCP server (`rattle-mcp` / `--mcp`) with a warm `BrowserContext` pool** for Claude Code, Codex, Cursor, and Antigravity.

---

## Quick Start

> **Pre-npm-publish note:** `vodr-rattle` is not yet published on the npm registry (so `npx vodr-rattle` returns `404` until the `v0.2.0` npm publish completes). Until then, run directly from this repository:

```bash
git clone https://github.com/vodr-ai/vodr-rattle.git
cd vodr-rattle
npm ci && npm run build
node dist/cli.js http://localhost:3000
```

Once published on npm:

```bash
npx vodr-rattle http://localhost:3000
```

Common workflows:

```bash
# Visible raccoon run + auto-open single-file HTML Damage Report
npx vodr-rattle http://localhost:3000 --open

# Crawl up to 5 same-origin routes in one session (shares --login / --attach auth)
npx vodr-rattle http://localhost:3000 --crawl 5 --persona gremlin --open

# Headless CI gate (exits 1 on P0/P1 findings or incomplete coverage)
npx vodr-rattle http://localhost:3000 --headless --ci

# Pipe a compact (<1,500-token) repair brief straight to Claude Code / clipboard
npx vodr-rattle http://localhost:3000 --headless --prompt | pbcopy

# Fast <3s recheck of ONLY previously failing findings after editing code
npx vodr-rattle http://localhost:3000 --only-failed --headless --ci

# Exercise multi-step create/update flows with synthetic 200 OK JSON (0 real DB writes)
npx vodr-rattle http://localhost:3000 --stub-writes-200 --headless --prompt

# Save a zero-dependency animated GIF89a or lossless 24-bit APNG recording
npx vodr-rattle http://localhost:3000 --record-gif ./rattle-run.gif --record-apng ./rattle-run.png

# Save an immutable JSONL trace and replay verdicts offline in <1ms (0 Chrome)
npx vodr-rattle http://localhost:3000 --headless --save-trace ./rattle-trace.jsonl
npx vodr-rattle judge ./rattle-trace.jsonl --prompt --ci
```

Rattle records an outcome for each discovered control (`clicked`, `unsure`, `intentional-skip`, `blocked`, `unavailable`, `unattempted`). Safe preconditions automatically scroll tall pages down (respecting sticky headers) before testing `"Back to top"` and seed empty adjacent search inputs before testing `"Clear"`. Controls whose verified handler ran cleanly without throwing but produced no visible change in the current page state are reported as **`unsure`** with **0 score penalty**. If 0 interactive controls are discovered/tested (on non-error pages), or if an eligible control is occluded, unavailable, or left untested at deadline (or any `--only-failed` target is `unverified`), the run is **INCOMPLETE** with no survival score or grade and `--ci` exits `1`.

---

## Sample Terminal Survival Receipt

```text
╭──────────────────────────────────────────────────────────────────────────────╮
│ VODR RATTLE v0.2.0   RACCOON · http://localhost:3000/                        │
├──────────────────────────────────────────────────────────────────────────────┤
│ SURVIVAL SCORE: 0/100  [F]  ░░░░░░░░░░░░░░░░░░░░  15.2s                      │
│ P0 2  P1 7  P2 4  │  Potemkin 4 · Layout 5 · Crash 1 · Net 3                 │
│ Clicks 25 · Forms 2 (10 payloads) · 2xClick 1 · Viewports 3 · Safe 2         │
├──────────────────────────────────────────────────────────────────────────────┤
│ TOP FINDINGS (showing 10 of 13)                                              │
│ P0 TRAPPED_MODAL Modal trapped by ancestor stacking context / clipping       │
│    ↳ #upgrade-modal                                                          │
│ P0 UNCAUGHT_EXCEPTION Form crash on empty-submit (#newsletter-form)          │
│    ↳ #newsletter-form                                                        │
│ P1 MOBILE_OVERFLOW Horizontal overflow (+165px) at 375px                     │
│    ↳ #pro-pricing-card                                                       │
│ P1 POTEMKIN_DEAD_LINK Dead placeholder link "Billing Docs" (#)               │
│    ↳ #billing-docs-link                                                      │
│ P1 SWALLOWED_HTTP_ERROR Swallowed HTTP 500 on GET /api/broken-metrics        │
│    ↳ #refresh-metrics-btn                                                    │
│ P1 POTEMKIN_CONSOLE_STUB Console-only TODO stub on "Sync Slack"              │
│    ↳ #sync-slack-btn                                                         │
│ P1 POTEMKIN_DEAD_BUTTON Dead no-op control "Export CSV"                      │
│    ↳ <ExportBar> src/components/ExportBar.tsx:42                             │
│ P1 POTEMKIN_ALERT_STUB Stub alert() on "AI Insights"                         │
│    ↳ #ai-insights-btn                                                        │
│ P1 DOUBLE_CLICK_DUPLICATE_POST Duplicate POST /api/save-draft on rapid doub… │
│    ↳ #save-draft-btn                                                         │
│ P2 BROKEN_ASSET Broken image failed to load (missing-avatar.png)             │
│    ↳ #broken-avatar                                                          │
├──────────────────────────────────────────────────────────────────────────────┤
│ SAFE GUARD: Skipped 2 protected control(s): POST http://localhost:3000/api…  │
│ WIRE WRITES: Held 3 (POST /api/save-draft ×3) · 0 DB mutations               │
│ JS COVERAGE: 17/19 functions (89.5%) · isolation: loopback-proxy+cdp         │
│ Replay: npx vodr-rattle http://localhost:3000/ --seed 424242 --persona rac…  │
│ Report: /tmp/vodr-rattle-1796370628-424242.html                              │
╰──────────────────────────────────────────────────────────────────────────────╯
```

---

## What Vodr Rattle Detects (21 Deterministic Checks)

| Detector | Finding Kinds | Severity | How It Works (Zero LLM Tokens) |
| :--- | :--- | :---: | :--- |
| **Causal Potemkin & Soft-404 Prober** | `POTEMKIN_DEAD_BUTTON`, `POTEMKIN_DEAD_LINK`, `POTEMKIN_ALERT_STUB`, `POTEMKIN_CONSOLE_STUB`, `SOFT_404` | `P1` | Samples idle background DOM churn first so live clocks/tickers never hide dead controls; compares settled before/after state across light & open Shadow DOM (`>>>` selectors), input `.value`, `:popover-open`, dialogs, Radix/HeadlessUI/ARIA attributes, `<canvas>` bitmaps, network, navigation (`4xx`/`5xx` broken links AND HTTP `200` SPA **Soft 404** pages with strict docs/monitor/dashboard guards), storage, and clipboard; applies safe scroll/search preconditions; ignores self-reverting ripples and CSS `:focus` paint; adaptively waits up to ~`2s`; dynamically re-discovers controls inside dropdowns, tabs, nested dialogs (depth 3), popovers, clickable divs, custom elements, and mobile viewports (`375px`); marks verified no-diff handlers as **`unsure`** (`0` penalty). |
| **Causal CSS, Trapped-Modal & Keyboard A11y X-Ray** | `TRAPPED_MODAL`, `MOBILE_OVERFLOW`, `LAYOUT_OVERFLOW`, `TEXT_CLIPPED`, `OVERLAPPING_CONTROLS`, `PHANTOM_TAILWIND_Z`, `KEYBOARD_INACCESSIBLE` | `P0`–`P2` | Sweeps `1440×900`, `768×1024`, and `375×812` on both landing (pre-chaos) and post-chaos views across light and open Shadow DOM. Attributes horizontal overflow to root CSS culprits, catches clipped text, overlapping mobile tap targets (`IoU > 15%`), trapped modals (5-point `elementsFromPoint` + ancestor clipping + stacking-context chain + `.fade` settle), phantom Tailwind v3 `z-60..z-100`, and working mouse-only clickable `<div>`/`<span>`/custom elements missing `tabindex="0"` or real `Enter`/`Space` keyboard activation. |
| **Hostile Input, Hydration & Double-Click Fuzzer** | `UNCAUGHT_EXCEPTION`, `WHITE_SCREEN`, `HYDRATION_MISMATCH`, `DOUBLE_CLICK_DUPLICATE_POST` | `P0`–`P1` | Detects React 18/19, Next.js App Router, Vue 3, and Svelte hydration mismatch console errors (supporting `%s`/`%c` formatting while ignoring storage/cache logs). Submits 5 hostile payloads (`7` under `--persona gremlin`) across visible forms. Rapid double-clicks (`35ms` raccoon, `20ms` toddler, `30ms` gremlin) non-analytics mutating buttons with `0` server hits under default hold or `--stub-writes-200`. |
| **Silent Runtime Lies & Load Failures** | `INITIAL_HTTP_ERROR`, `SWALLOWED_HTTP_ERROR`, `BROKEN_ASSET`, `HARDCODED_LOCALHOST_URL`, `SILENT_EMPTY_API` | `P0`–`P2` | Flags `4xx`/`5xx` main-document load errors, waits 450ms after any `4xx`/`5xx` API response to check whether error UI rendered, catches `naturalWidth === 0` images across light & open Shadow DOM, hardcoded `localhost` URLs on deployed hosts, and silent `200 OK []` payloads under `--incognito`. |
| **Safe-by-Default Wire & Destructive Guards** | Logged in `skippedSafe` + `writeAttempts` ledger (`held`, `stubbed-200`, `allowed`) | Guard | **External `LoopbackGuardProxy` (`--proxy-server` + `<-loopback>` + `--disable-quic`) paired with CDP `Fetch` interception & `WebSocket`/`WebSocketStream` guards** holds all non-safe same-origin HTTP methods (`POST`/`PUT`/`PATCH`/`DELETE`/WebDAV, plus `X-HTTP-Method-Override` headers) and drops outbound client frames on passive HMR sockets at the raw RFC 6455 TCP wire across main tabs, parallel worker contexts, child tabs, and `ServiceWorker`/`SharedWorker`/`Worker` targets unless `--allow-writes` or `--stub-writes-200` is passed. Enforces localhost-only default (`--allow-remote` opt-in), private/loopback/DNS-rebinding SSRF blocking, live pre-click/pre-submit TOCTOU + hit-test destructive checks, and exact origin + route + `#hash` matching in `--attach`. |

> **Safe-by-Default Wire Guarantee:** By default, Vodr Rattle blocks cross-origin requests AND holds all non-safe same-origin mutations (`POST`/`PUT`/`PATCH`/`DELETE`/WebDAV) across pages and workers before they reach your server. Use `--stub-writes-200` to exercise multi-step UI write flows with `0` server writes, or `--allow-writes` only on disposable dev/staging servers.

---

## CLI Options & Subcommands

```bash
# Offline trace replay (0 Chrome, <1ms, supports --json, --prompt, --out, --ci, --no-color)
npx vodr-rattle judge <trace.jsonl> [--json] [--prompt] [--out <report.html>] [--ci]
```

| Flag | Default | Description |
| :--- | :--- | :--- |
| `<url>` | *(required unless `--mcp` or `judge`)* | Target `http://` or `https://` localhost URL (pass `--allow-remote` for disposable staging/preview) |
| `--browser <engine>` | `chrome` | Browser engine: `chrome` (CDP + V8 coverage), `firefox` (native WebDriver BiDi + loopback proxy), `safari` (macOS `safaridriver` + reverse-proxy gateway; enable once via `safaridriver --enable`), or `all` (multi-browser matrix across installed engines) |
| `--headless` | `false` | Run Chrome/Firefox in headless mode (Safari always uses its WebDriver automation window) |
| `--persona <name>` | `raccoon` | Critter strategy & sprite: `raccoon` (balanced), `toddler` (mobile-first + `20ms` rapid-tap), or `gremlin` (modals/dialogs first + `7` hostile form payloads) |
| `--duration <sec>` | `20` | Chaos budget in seconds (`3..600`) |
| `--timeout <sec>` | off | Run deadline excluding manual login wait (`1..600` seconds). Atomic report/trace/GIF/APNG commits only succeed before the deadline; otherwise existing files stay untouched and exit code is `1`. |
| `--crawl [max-routes]` | off (`5` if flag set) | Crawl up to `N` same-origin routes (`1..25`) in deterministic BFS waves (parallelized across isolated `BrowserContext`s sharing Route-0 cookies; sequential for `--login`/`--attach`/`--record-gif`/`--record-apng`) |
| `--concurrency <1..6>` | `4` (`--crawl`) / `1` | Parallel worker tabs during `--crawl` (`1..6` over one multiplexed Chrome + isolated per-tab `LoopbackGuardProxy` endpoints) |
| `--viewports <list>` | `1440x900,768x1024,375x812` | Comma-separated `WxH` viewports (`1..10` entries, `200..3840 × 200..2160`, preserved in replay & `--prompt`) |
| `--seed <n>` | random | Deterministic `mulberry32` seed (`>= 1`) for exact replay |
| `--attach [port]` | off (`9222` if flag set) | Attach to an open Chrome tab matching exact origin + route + `#hash` (fast background-tab focus emulation, restores original URL & globals on teardown) |
| `--login` | `false` | Launch visible browser, pause for manual login + Enter, then lock proxy + CDP guards and start chaos timer |
| `--incognito` | `false` | Launch incognito and detect silent `200 OK []` data endpoints |
| `--allow-writes` | `false` | Permit non-destructive same-origin `POST`/`PUT`/`PATCH` writes to reach the server (mutually exclusive with `--stub-writes-200`) |
| `--stub-writes-200` | `false` | Return synthetic `200 OK` JSON for non-destructive same-origin `POST`/`PUT`/`PATCH` (`0` server writes; `DELETE`, `X-HTTP-Method-Override: DELETE`, WebDAV & destructive URLs stay blocked) |
| `--allow-remote` | `false` | Permit targeting non-localhost URLs (use ONLY on disposable staging/preview apps you own) |
| `--no-double-click` | `false` | Skip Phase D rapid double-click mutation testing |
| `--allow-destructive` | `false` | Disable destructive-click, write-hold & `HTTP DELETE` guards (not recommended; prohibited in MCP mode) |
| `--no-proxy` | `false` | Disable the external `LoopbackGuardProxy` and force legacy `cdp-only` wire isolation |
| `--no-v8-coverage` | `false` | Disable the V8 `Profiler.startPreciseCoverage` causal click oracle & JS coverage summary |
| `--only-failed [path]` | off (last run state if bare) | Fast recheck of only previously failing findings/routes, reporting `fixed`, `stillFailing`, `unverified`, and `newFindings` |
| `--save-trace <path>` | off | Save the immutable append-only JSONL trace log (`0600`) for offline `vodr-rattle judge` replay |
| `--record-gif <path>` | off | Save a zero-dependency animated GIF89a recording of the chaos run |
| `--record-apng <path>` | off | Save a zero-dependency lossless 24-bit APNG recording (can run alongside `--record-gif` via shared screencast) |
| `--mcp` | `false` | Start the zero-dependency stdio MCP JSON-RPC 2.0 server (same as `rattle-mcp`) |
| `--out <path>` | OS temp dir | Custom path for the self-contained CSP-hardened HTML Damage Report |
| `--open` | `false` | Automatically open the HTML Damage Report after the run |
| `--prompt` | `false` | Print compact (`<1,500`-token) Markdown Agent Repair Brief to stdout |
| `--json` | `false` | Print full structured JSON report to stdout |
| `--ci` | `false` | Exit with code `1` for a `P0`/`P1` finding or incomplete coverage |
| `--no-screenshots` | `false` | Skip cropped PNG screenshot capture |
| `--no-color` | `false` | Disable ANSI colors in terminal output |
| `-v, --version` | — | Print version and exit |
| `-h, --help` | — | Show help text and exit |

> **Linux Containers:** Set `RATTLE_NO_SANDBOX=1` when launching Chrome inside unprivileged Docker/CI containers. Set `CHROME_PATH=/path/to/chrome` to override browser auto-discovery.

---

## Claude Code / Codex / Cursor & MCP Integration

### 1. Native MCP Server (`rattle-mcp`)
Add Vodr Rattle directly to any MCP client (`Claude Code`, `Codex`, `Cursor`, `Antigravity`) with zero extra dependencies:

```json
{
  "mcpServers": {
    "vodr-rattle": {
      "command": "npx",
      "args": ["-y", "-p", "vodr-rattle", "rattle-mcp"]
    }
  }
}
```

Or run `npx vodr-rattle --mcp`. Exposes 4 structured tools (`rattle_audit`, `rattle_crawl`, `rattle_recheck`, `rattle_judge_trace`) backed by a warm `BrowserContext` pool (`WarmBrowserPool`) with built-in localhost guard, `allowDestructive` hard block, commit-time `realpathSync` path confinement (`.html`, `.gif`, `.png`/`.apng`, `.json`, `.jsonl`), queue cap, and abort-on-disconnect cleanup.

### 2. One-Shot CLI Agent Fix Loop
```bash
npx vodr-rattle http://localhost:3000 --headless --prompt
# Apply fixes in Claude Code / Codex / Cursor, then fast-recheck failed items in <3s:
npx vodr-rattle http://localhost:3000 --only-failed --headless --ci
# Final full deterministic verification:
npx vodr-rattle http://localhost:3000 --seed <SEED> --headless --ci
```

Vodr Rattle also ships a ready-to-use agent skill at [`skills/vodr-rattle/SKILL.md`](./skills/vodr-rattle/SKILL.md).

### 3. GitHub Actions CI Gate
```yaml
- name: Run Vodr Rattle chaos gate
  env:
    RATTLE_NO_SANDBOX: "1"
  run: |
    npm run start &
    npx wait-on http://localhost:3000
    npx vodr-rattle http://localhost:3000 --crawl 5 --headless --ci --seed 424242 --out ./rattle-report.html
```

---

## Benchmark Results (30 Real-World Templates)

Reproduce locally with `npm run benchmark` (`scripts/benchmark-templates.mjs` in the source repository):

| Metric | Measured Result |
| :--- | :--- |
| **Templates audited** | `30 / 30` pass — Bootstrap 5.3 CDN, Tailwind CSS CDN, Pico CSS CDN, Bulma CSS CDN, React 18 CDN + Radix-style portaled combobox, Vue 3 CDN, Open Shadow DOM Web Components, Next.js/React hydration mismatch, Soft 404 vs docs, keyboard-inaccessible clickable divs vs accessible custom buttons, Material ripples + 60ms ticker, HTML5 Popover/Canvas/Dialog/Async/Unsure, ARIA menubar/switch, 404/500 links, guard gauntlet, analytics + debounced vs un-debounced writes, swallowed vs handled 500s, portal vs trapped `z-60` modal, mobile-only hamburger, `#/hash` SPA, tabbed dual overflow, hostile forms, zero-control static brochure, 1Hz clock + slow loader, vibe-coded stubs, tall-page preconditions, `--stub-writes-200` multi-step create flow, `--crawl 4` multi-route SaaS, and `--only-failed` recheck fix loop |
| **Finding accuracy** | **TP `42` · FP `0` · FN `0`** (**Precision `100%` · Recall `100%` · F1 `100%`**) |
| **Coverage & custom checks** | **`30 / 30`** coverage honesty · **`30 / 30`** verifier assertions |
| **Default & stub-mode write leaks** | **`0`** (`0` mutating hits reached the server) |

---

## Architecture & Programmatic API

- **Zero runtime dependencies** (`"dependencies": {}`), strict TypeScript ESM targeting **Node >= 22**.
- **Public package exports (6 entrypoints)**:
  - `import { runRattle, type RattleOptions, type RattleReport } from 'vodr-rattle'`
  - `import { startMcpServer } from 'vodr-rattle/mcp'`
  - `import type { Finding, FindingKind, RecheckSummary } from 'vodr-rattle/types'`
  - `import { TraceLog, readTraceJsonl, writeTraceJsonl, parseTraceJsonl } from 'vodr-rattle/trace'`
  - `import { judgeTrace } from 'vodr-rattle/judge'`
  - `import { LoopbackGuardProxy, PassiveHmrFrameFilter } from 'vodr-rattle/proxy'`
- **External hybrid wire wall (`src/proxy.ts` + `src/cdp-isolation.ts`)**: `LoopbackGuardProxy` with per-tab isolated endpoints (`createTabEndpoint`), RFC 6455 passive-HMR client-frame dropping, `X-HTTP-Method-Override` enforcement, and private/DNS-rebinding SSRF blocking, paired with `CdpIsolationController` for cross-origin HTTPS and `WebSocket`/`WebSocketStream` guards across pages and workers.
- **100% statically typechecked browser runtime (`src/runtime/*.ts` → `dist/runtime.bundle.js`)**: Compiled TypeScript IIFE bundle injected once per document, paired with **V8 Precise Coverage (`src/coverage-oracle.ts`)** + active async-handle tracking (`asyncTracker`) for fast, framework-agnostic click classification.
- **Event-sourced trace & pure judge (`src/trace.ts` → `src/judge.ts`)**: Immutable append-only JSONL traces projected deterministically in `<1 ms` with zero browser overhead via `vodr-rattle judge <trace.jsonl>` or `rattle_judge_trace`.
- **Parallel `--crawl` (`src/crawler.ts`) & `WarmBrowserPool` (`src/browser.ts`)**: Deterministic BFS-wave multi-tab crawling (`concurrency 1..6`, default `4`) over one multiplexed Chrome with Route-0 cookie propagation and single-context warm MCP reuse.
- **Pure-Node zero-dep GIF89a (`src/gif.ts`) & lossless 24-bit APNG (`src/apng.ts`) recorders**: CRC-32 & zlib-bomb-safe PNG decoding, Median-Cut + Floyd-Steinberg GIF89a LZW encoding, spec-compliant W3C APNG muxing, and shared screencast coordination when recording both simultaneously.
- **Closed Shadow-DOM visual overlay** (`[data-vodr-rattle-overlay="true"]`, `pointer-events: none`, `overflow: hidden`) — never blocks clicks, never mutates target layout, and hides cleanly during raw CSS layout sweeps.

---

## Local Development & Verification

```bash
npm install
npm run typecheck
npm run build
npm test             # Unit + live Chrome E2E suites across all 8 test files (rattle, v02-features, gif, apng-trace, proxy, runtime, judge, mcp)
npm run smoke        # Runs CLI end to end against the built-in torture fixture
npm run benchmark    # Runs the 30-template real-world accuracy & safety benchmark
npm run test:package # Verifies 0 deps, dist/runtime.bundle.js, executable CLI/MCP modes, markdown links, 0 G0 leaks & publish dry-run
```

## License

MIT © 2026 [Vodr](./LICENSE)
