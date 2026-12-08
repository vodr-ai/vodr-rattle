# Vodr Rattle — Research Rationale, Architecture & Continuation Roadmap

> **Product:** Vodr Rattle (`vodr-rattle`, CLIs `vodr-rattle` / `rattle` / `rattle-mcp`)  
> **Tagline:** *Run a visible chaos critter on your localhost app for 20 seconds — exposing dead AI buttons, soft 404s, hydration mismatches, keyboard-inaccessible divs, 375px mobile overflows, trapped modals, hostile-input crashes, and swallowed 500s with zero config and $0 LLM tokens.*  
> **Verification Receipt:** [`docs/VERIFICATION_RECEIPT.md`](./VERIFICATION_RECEIPT.md)

---

## 1. Research Rationale & Gap Selection

Vodr Rattle emerged from a 10-gap reverse-research audit across 20 breakout open-source developer tools and raw complaint mining across developer communities (`r/vibecoding`, `r/ClaudeCode`, `r/cursor`, `r/webdev`, `r/SaaS`, `r/SideProject`, Hacker News).

The highest-frequency pain points in modern AI-assisted frontend development are all deterministic runtime failures that static linters miss and LLM browser agents take minutes and hundreds of thousands of tokens to click through:

1. **Potemkin / Fake UI Controls & Soft 404s:** Dead `href="#"` links, `404`/`500` destinations, HTTP `200` SPA soft-404 catch-alls, no-op `onClick={() => {}}` buttons, `alert("Coming soon!")`, and `console.log("TODO")` stubs across light DOM, open Shadow DOM web components, dropdowns, modals, popovers, and mobile-only menus.
2. **Causal CSS Breakage, Trapped Modals & Mouse-Only Controls:** 375px horizontal overflow from hardcoded desktop widths, un-ellipsized clipped text, overlapping mobile buttons, modals clipped by ancestor `overflow: hidden` or trapped behind sticky headers by `backdrop-filter`/`transform` stacking contexts, hallucinated Tailwind v3 `z-60`/`z-100` classes, and working clickable `<div>`/`<span>` elements that cannot be focused or activated by keyboard (`KEYBOARD_INACCESSIBLE`).
3. **Hostile Input, Hydration Mismatches & Double-Click Races:** React 18/19, Next.js App Router, Vue 3, and Svelte hydration mismatches, empty/500-char/Unicode/negative form crashes, and un-debounced rapid double-clicks firing duplicate `POST`/`PUT`/`PATCH` requests.
4. **Silent Runtime Lies:** Swallowed `4xx`/`5xx` API responses with zero error feedback rendered in the DOM, broken images (light & open Shadow DOM), hardcoded `localhost` links on deployed URLs, and silent `200 OK []` empty responses under incognito/unauthenticated sessions.

---

## 2. Core Engineering Principles

1. **Zero Runtime Dependencies (`"dependencies": {}`):** Pure strict TypeScript compiled to ESM targeting Node >= 22, using native `WebSocket`, `fetch`, `node:http`, `node:net`, `node:dns`, `node:crypto`, `node:zlib`, and `node:test`. Includes a compiled TypeScript browser runtime (`src/runtime/*.ts` → `dist/runtime.bundle.js`), pure-Node GIF89a & lossless 24-bit APNG encoders (`src/gif.ts`, `src/apng.ts`), an external loopback wire proxy (`src/proxy.ts`), an event-sourced offline trace judge (`src/trace.ts` → `src/judge.ts`), and a native stdio MCP JSON-RPC 2.0 server (`src/mcp.ts`) with a warm `BrowserContext` pool (`WarmBrowserPool`).
2. **Direct CDP Over Existing Local Browser + Parallel Multiplexing:** Auto-discovers Chrome, Chromium, Brave, or Edge across macOS, Linux, and Windows (plus `CHROME_PATH` and Playwright cache fallback), launching an isolated temporary profile cleaned up on exit/`SIGINT`/`SIGTERM`/abort, multiplexing parallel `--crawl` routes (`concurrency 1..6`, default `4`) across isolated `BrowserContext`s sharing Route-0 cookies, or attaching directly via `--attach [port]` with background-tab focus emulation.
3. **Shadow-DOM Visual Spectacle With Zero Interference:** The pixel-art critter (`raccoon`, `toddler`, `gremlin`), floating dark-glass HUD, paw-tap ripple, and neon finding stickers live inside a closed Shadow DOM host (`[data-vodr-rattle-overlay]`, `pointer-events: none`, `overflow: hidden`) ignored by MutationObservers, open Shadow DOM traversal, and CSS audits.
4. **Frontier Precision & Hybrid Wire Safety Wall:** Combines an external `LoopbackGuardProxy` (`--proxy-server` + `<-loopback>` + `--disable-quic`, per-tab endpoints, RFC 6455 passive-HMR client-frame dropper, `X-HTTP-Method-Override` enforcement, and private-IP/DNS-rebinding SSRF blocking) with `CdpIsolationController` (`Fetch` + `WebSocket`/`WebSocketStream` guards across main/worker/child/SW/SharedWorker/Dedicated/blob targets). Pairs V8 `Profiler.startPreciseCoverage` (`V8CoverageOracle`) with `asyncTracker` (active timers/fetches/XHRs/rAFs) and multi-root inert `<button>` calibration to classify dead controls rapidly with zero false positives across vanilla, React 18/19, Vue 3, Svelte 5, Angular, Lit, Shadow DOM, Bootstrap, Tailwind, and Radix apps.
5. **Event-Sourced Agent Feedback Loop:** Emits immutable append-only JSONL traces (`--save-trace`) projected deterministically in `<1 ms` offline via `vodr-rattle judge <trace.jsonl>` or MCP `rattle_judge_trace`, alongside `--crawl`, `--only-failed`, `<1,500`-token `--prompt` briefs, CSP-hardened HTML Damage Reports, `--record-gif`/`--record-apng`, and 4-tool native MCP integration.

---

## 3. Architecture Overview

| Module | Responsibility |
| :--- | :--- |
| `src/types.ts` | Canonical types for 21 finding kinds, severity, personas, viewports, isolation modes, JS coverage, crawl/recheck/write-attempt ledgers, warm-context hooks, options, and report schema |
| `src/prng.ts` | Seeded `mulberry32` PRNG for deterministic, replayable chaos sequences |
| `src/guards.ts` | Destructive-click safe-guard regexes (4-pass percent-decoding, NFKC/zero-width & camelCase normalization), origin lock, analytics filter, and strict POSIX `shellQuote` |
| `src/proxy.ts` | External `LoopbackGuardProxy` with per-tab `createTabEndpoint`, RFC 6455 `PassiveHmrFrameFilter`, non-101 Upgrade smuggling rejection, `X-HTTP-Method-Override` enforcement, `--stub-writes-200`, dynamic `--login` switch, and private-IP/DNS-rebinding SSRF blocking |
| `src/browser.ts` | Cross-platform Chrome/Chromium/Brave/Edge discovery, `WarmBrowserPool` (lazy proxy-bound context acquisition, idle reap, crash respawn), `--attach` exact origin+route+hash matching, and signal cleanup |
| `src/cdp.ts` | Native `WebSocket` Chrome DevTools Protocol client (RPC, `sessionId`-scoped helpers, events, input dispatch, viewport emulation, clipped screenshots, `objectGroup`-scoped event-listener inspection, inline empty-body classifier) |
| `src/cdp-isolation.ts` | `CdpIsolationController` & thin `TabCdpAdapter` managing browser/page/worker `Fetch` interception, `WebSocket`/`WebSocketStream` guards across dedicated/`blob:`/shared/service workers, child-tab isolation, and bounded-deadline teardown |
| `src/runtime/*.ts` → `dist/runtime.bundle.js` | 7 strictly typechecked TypeScript browser modules (`dom`, `source-map`, `tracker`, `controls`, `layout`, `overlay`, `index`) compiled into a single syntax-verified IIFE bundle (`scripts/build-runtime.mjs`) and loaded via `src/runtime-loader.ts` |
| `src/coverage-oracle.ts` | `V8CoverageOracle` using `Profiler.startPreciseCoverage`, idle ticker & multi-root inert `<button>` calibration, Vue 3 invoker unwrapping, and per-run JS function coverage accounting |
| `src/route-driver.ts` | Single-route audit execution engine driving Phases A–E, event-driven async/transition settling, chained-`fetch` draining, QuietWatch 1Hz filtering, modal/popover recursion, and `TraceEvent` emission |
| `src/crawler.ts` | Deterministic BFS-wave parallel `--crawl` scheduler (`concurrency 1..6`, Route-0 cookie seeding, FNV-1a route-hash PRNG seeds) and `--only-failed` recheck runner |
| `src/trace.ts` | Immutable append-only `TraceLog`, strict nested schema validation (`TRACE_SCHEMA_VERSION = 1`, 32 MiB cap, `RunStarted` header enforcement), and atomic `0600` symlink-safe JSONL reader/writer |
| `src/judge.ts` | Pure synchronous `judgeTrace(events) -> RattleReport` verdict projector across all 21 `FindingKind`s, coverage honesty, swept screenshots, and `--only-failed` recheck diffing (`<1 ms` offline replay) |
| `src/detectors.ts` / `src/source-map.ts` / `src/overlay.ts` | Compact TypeScript type facades and persona constants backed by `dist/runtime.bundle.js` |
| `src/gif.ts` & `src/apng.ts` | Zero-dep pure-Node PNG decoder (shared `PNG_SIGNATURE`/CRC-32 + zlib bomb limits), Median-Cut + Floyd-Steinberg GIF89a LZW encoder, lossless 24-bit W3C APNG muxer, and shared screencast support |
| `src/recheck-state.ts` | Atomic `0600`/`0700` symlink-safe state persistence and `fixed`/`stillFailing`/`unverified`/`newFindings` diff engine |
| `src/engine.ts` | Thin orchestrator wiring `LoopbackGuardProxy`, `WarmBrowserPool`, `CdpIsolationController`, `RouteDriver`, `runCrawl`/`runRecheck`, shared GIF+APNG screencast hub, `TraceLog` → `judgeTrace`, and commit-time output validation |
| `src/scorecard.ts` | Deterministic 0–100 survival score, letter grade (`A+`..`F`), hardened replay command builder, ANSI/OSC control-sequence sanitizer, and Terminal Survival Receipt |
| `src/prompt.ts` | Compact (`<1,500`-token) Markdown Agent Repair Brief with ANSI/OSC & fence-breakout sanitization and untrusted-data framing |
| `src/report.ts` | Self-contained CSP-hardened offline dark-studio HTML Damage Report with SVG gauge, cropped screenshots, crawled-routes table, wire write guard ledger, recheck diff banner, and 1-click Copy Fix Prompt |
| `src/cli.ts` | CLI entry (`vodr-rattle` / `rattle`) with `judge <trace.jsonl>` offline subcommand plus `--crawl`, `--concurrency`, `--save-trace`, `--record-gif`, `--record-apng`, `--stub-writes-200`, `--only-failed`, `--no-proxy`, `--no-v8-coverage`, `--mcp`, `--attach`, `--login`, `--incognito`, `--ci`, `--json`, `--prompt`, and `--out` |
| `src/mcp.ts` | Zero-dependency stdio MCP JSON-RPC 2.0 server (`rattle-mcp`) exposing 4 tools (`rattle_audit`, `rattle_crawl`, `rattle_recheck`, `rattle_judge_trace`) with `WarmBrowserPool`, commit-time `realpathSync` confinement, queue cap, `Content-Length` + newline framing, and abort-on-disconnect |

---

## 4. Next Horizon (v0.3+ After Launch)

1. **Auth Cookie & Header Injection (`--cookies <file>`, `--header "Authorization: ..."`):** Scriptable authenticated staging/CI runs without interactive `--login`.
2. **Custom Allow/Deny Config (`rattle.config.json`) & GitHub PR Comment Formatter (`--format github-pr`):** Project-level ignore rules, custom viewport presets, and drop-in GitHub Actions PR survival summaries.
3. **Interactive Watch Mode (`--watch`):** Re-run `--only-failed` automatically whenever local source files change.
4. **Live Enter/Space Keyboard Execution Probe:** Dispatch real keyboard activation alongside static/CDP listener verification to catch listeners that only handle `Escape` or non-activation keys.
