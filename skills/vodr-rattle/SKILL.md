---
name: vodr-rattle
description: Run Vodr Rattle (CLI or native MCP server) against a localhost or preview web app to expose dead Potemkin buttons (including open Shadow DOM, Radix/React/Vue/Bootstrap), soft 404s, React/Next/Vue/Svelte hydration mismatches, mouse-only keyboard-inaccessible divs, 375px mobile overflows, trapped modals, hostile-input crashes, duplicate POSTs, and swallowed 4xx/5xx API errors — returning a compact Agent Fix Prompt with zero LLM token burn.
---

# Vodr Rattle Skill

Use **Vodr Rattle** (`npx vodr-rattle` or native MCP `rattle-mcp` / `vodr-rattle --mcp`) whenever you finish implementing or modifying a web frontend and want a fast, deterministic runtime audit before shipping or asking the user to manually QA.

## Quick Commands

### 1. Run headless and get an Agent Repair Brief directly
```bash
npx vodr-rattle http://localhost:3000 --headless --prompt --ci
```

### 2. Crawl up to 5 same-origin routes in parallel (default `--concurrency 4`)
```bash
npx vodr-rattle http://localhost:3000 --crawl 5 --concurrency 4 --headless --prompt --ci
```

### 3. Fast recheck of ONLY previously failing findings (`<3s` loop)
```bash
npx vodr-rattle http://localhost:3000 --only-failed --headless --ci
```

### 4. Exercise multi-step create/update UI flows safely with zero server writes
```bash
npx vodr-rattle http://localhost:3000 --stub-writes-200 --headless --prompt
```

### 5. Run visible with animated critter overlay & export GIF89a / lossless APNG / JSONL trace
```bash
npx vodr-rattle http://localhost:3000 --persona raccoon --open --record-gif ./rattle-run.gif --record-apng ./rattle-run.png --save-trace ./rattle-trace.jsonl
# Replay a saved JSONL trace offline in <1ms (zero Chrome):
npx vodr-rattle judge ./rattle-trace.jsonl --prompt --ci
```
*(Optional diagnostic toggles: `--no-proxy` forces legacy CDP-only isolation; `--no-v8-coverage` disables V8 precise coverage classification.)*

### 6. Audit an authenticated or disposable staging app
- Attach to an open Chrome debugging tab matching the exact origin, route, and `#hash`:
  ```bash
  npx vodr-rattle http://localhost:3000 --attach 9222 --prompt
  ```
- Pause for manual login before chaos starts (cookies carry across `--crawl` routes):
  ```bash
  npx vodr-rattle http://localhost:3000 --login --crawl 5 --open
  ```
- Opt in to a disposable remote staging/preview app:
  ```bash
  npx vodr-rattle https://preview.example.com --allow-remote --no-double-click --headless --prompt
  ```

### 7. Native MCP Server (`rattle-mcp` / `vodr-rattle --mcp`)
Configure any MCP-compatible coding agent (Claude Code, Codex, Cursor, Antigravity) with:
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
Exposed MCP tools (`4`):
- `rattle_audit`: single-page chaos audit (backed by a warm `BrowserContext` pool) returning compact fix brief + structured JSON summary (`saveTracePath`, `recordGifPath`, `recordApngPath`, `outPath`).
- `rattle_crawl`: bounded parallel multi-route same-origin crawl (`maxRoutes` `1..25`, `concurrency` `1..6`, default `4`).
- `rattle_recheck`: fast recheck against the last run state (or an explicit `.json` report path), returning `fixed`, `stillFailing`, `unverified`, and `newFindings`.
- `rattle_judge_trace`: sub-millisecond offline deterministic verdict projection from a saved `.jsonl` trace file (zero Chrome launched, optional CSP-hardened HTML `outPath`).

> **Safety Boundary:** Vodr Rattle is **safe by default**: it targets localhost only (`--allow-remote` opt-in), enforces live pre-click/pre-submit TOCTOU + hit-test destructive guards (light & open Shadow DOM), uses an external **`LoopbackGuardProxy`** paired with CDP `Fetch` and `WebSocket`/`WebSocketStream` guards to **hold all non-safe same-origin HTTP methods (`POST`/`PUT`/`PATCH`/`DELETE`/WebDAV, plus `X-HTTP-Method-Override`) and drop outbound passive-HMR frames at the RFC 6455 wire across pages, parallel worker contexts, iframes, and workers unless `--allow-writes` or `--stub-writes-200` is passed**, blocks destructive URLs and cross-origin/private-IP/DNS-rebinding SSRF, and hard-prohibits `allowDestructive` in MCP mode.

> **Coverage & Verdict Boundary:** Controls whose verified handler runs cleanly with no visible state diff in the current page state are classified as **`unsure`** (`0` score penalty). Safe preconditions automatically scroll tall pages before testing `"Back to top"` and seed empty adjacent search inputs before testing `"Clear"`. If 0 interactive controls are tested (excluding HTTP 4xx/5xx error pages), or if any eligible control is occluded, unavailable, or unattempted at deadline (or any `--only-failed` target is `unverified`), coverage is **INCOMPLETE** with no score/grade and `--ci` exits `1`.

## How to Act on Findings

1. Read the grouped **Vodr Rattle Fix Brief** (`P0` -> `P1` -> `P2`).
2. Fix every issue at its real root cause:
   - **`TRAPPED_MODAL` / `PHANTOM_TAILWIND_Z`**: Move the modal into a top-level portal (`document.body`), replace invalid Tailwind v3 `z-60..z-100` classes (`z-50` or `z-[60]`), and remove ancestor `overflow: hidden` / `backdrop-filter` traps.
   - **`HYDRATION_MISMATCH`**: Eliminate server/client nondeterminism (`Date.now()`, `Math.random()`, `window` reads during initial render) or defer client-only markup into `useEffect` / `onMounted`.
   - **`SOFT_404` / `POTEMKIN_*`**: Wire real routes/handlers, return genuine HTTP `404` status on missing pages, and remove placeholder stubs (`href="#"`, `alert("Coming soon")`, `console.log("TODO")`).
   - **`KEYBOARD_INACCESSIBLE`**: Replace mouse-only clickable `<div>`/`<span>` elements with semantic `<button>` / `<a href>` (or add `role="button" tabindex="0"` plus real `Enter`/`Space` `keydown` handling).
   - **`DOUBLE_CLICK_DUPLICATE_POST`**: Disable the action button while in-flight or add an idempotency guard.
   - **`SWALLOWED_HTTP_ERROR`**: Render visible error feedback (`role="alert"` / toast) on non-2xx responses instead of empty `.catch(() => {})`.
   - **`MOBILE_OVERFLOW` / `TEXT_CLIPPED` / `OVERLAPPING_CONTROLS`**: Replace hardcoded desktop `min-width` values with responsive widths (`max-w-full`), add wrapping or ellipsis, and fix mobile tap-target spacing.
3. Verify quickly with `--only-failed --headless --ci`, then run a final full `--seed <SEED> --headless --ci` pass until exit code is `0` and Survival Score reaches `100/100`.
