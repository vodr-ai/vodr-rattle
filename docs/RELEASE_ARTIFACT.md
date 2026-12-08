# Vodr Rattle v0.2.0 release artifact

- **Architecture:** Frontier (Solution C — External `LoopbackGuardProxy` + Compiled TS Runtime + `V8CoverageOracle` + Event-Sourced `TraceLog`/`judgeTrace` + Parallel BFS `--crawl` + `WarmBrowserPool` + Zero-Dep APNG/GIF89a)
- **Source commit:** `ca49af6f15fa655cd8de0afd160825544360aa3c`
- **Verification receipt commit:** `848e2cb788b83aee6721605120b7d39148af9541`
- **Branch:** `main` (and fast-forwarded `release/github`)
- **Canonical packing toolchain:** Node `v26.7.0` / npm `11.19.0` (macOS arm64)

## Packed Release Tarball

| Field | Value |
| :--- | :--- |
| Filename | `vodr-rattle-0.2.0.tgz` |
| Size | `277,105` bytes (`1,272,421` bytes unpacked) |
| Entry count | `58` files (`dist/cli.js` and `dist/mcp.js` mode `0755`, `dist/runtime.bundle.js` `242,695` B, `0` declared runtime dependencies) |
| SHA-256 | `ba422aa95c128c038b40dc386de3d2353236889b306dcdf494d1c00ee5f443e4` |
| npm shasum | `aff99a86df9f4977879fe6083944549080fc8324` |
| npm integrity | `sha512-ihyIIPGq7IRmywwagG2VGZDn2sHOen00XQF7LqnHjtr9DF5Ci9/Avs8ThUn+vuBDdeIzeUnuVWGdvK6Y9L1k8w==` |

## Verification Summary

- `npm run typecheck`: pass (`0` errors across `tsconfig.json` and `tsconfig.runtime.json` on all 7 OS/Node environments)
- `npm run build`: pass (`dist/runtime.bundle.js` `242,695` B compiled from `7` TS runtime modules, `139` top-level symbols, syntax verified)
- `npm test` — local macOS arm64 (Node `v26.7.0`, Google Chrome `158.0.8127.108`, `--test-concurrency=2`): **165/165 passed** across `39` suites (`0` failed, `0` skipped, `194.67 s` — `rattle.test.ts`: `63`, `v02-features.test.ts`: `27`, `mcp.test.ts`: `25`, `gif.test.ts`: `16`, `proxy.test.ts`: `11`, `apng-trace.test.ts`: `8`, `runtime.test.ts`: `8`, `judge.test.ts`: `7`)
- Hosted 3-OS × Node 22/24 CI matrix (prior baseline commit `ca49af6f15fa655cd8de0afd160825544360aa3c`: `main` run `47674542414` **6/6 passed**; sibling `release/github` run `47676204328` failed on Windows × Node 24 Chrome shutdown/navigation hang — fixed locally and awaiting push for consecutive multi-run CI verification):
  - `ubuntu-latest` × Node `22.23.5` (job `146161165810`): `165/165` pass (`0` fail, `0` skip), smoke (`7.7s`), `test:package` (`0` G0 leaks)
  - `ubuntu-latest` × Node `24.22.3` (job `146161165383`): `165/165` pass (`0` fail, `0` skip), smoke (`8.5s`), `test:package` (`0` G0 leaks), **30/30 benchmark (`TP=42, FP=0, FN=0, Precision=100%, Recall=100%, F1=100%, Coverage=30/30, Verify=30/30, WriteLeaks=0`)**
  - `macos-latest` × Node `22.23.5` (job `146161165703`): `165/165` pass (`0` fail, `0` skip), smoke (`11.0s`), `test:package` (`0` G0 leaks)
  - `macos-latest` × Node `24.22.3` (job `146161165696`): `165/165` pass (`0` fail, `0` skip), smoke (`11.0s`), `test:package` (`0` G0 leaks)
  - `windows-latest` × Node `22.23.5` (job `146161165640`): `163/163` run (`0` fail, `2` POSIX-signal skips), smoke (`8.1s`), `test:package` (`0` G0 leaks)
  - `windows-latest` × Node `24.22.3` (job `146161165717`): `163/163` run (`0` fail, `2` POSIX-signal skips), smoke (`8.5s`), `test:package` (`0` G0 leaks)
- `npm run benchmark` (30 real-world templates): **30/30 passed on BOTH macOS arm64 (Node `v26.7.0`) and Ubuntu Linux x64 (Node `v24.22.3`)**, `TP=42`, `FP=0`, `FN=0` (**Precision `100%`**, **Recall `100%`**, **F1 `100%`**), Coverage honesty **`30/30`**, Verifier assertions **`30/30`**, **`0` default-mode & stub-mode server write leaks**
- Frontier measured speedup (5 measured runs + 1 warmup, identical fixtures & findings): single-route Torture Fixture **`7,098 ms` p50** vs `14,136 ms` baseline (**`1.99x` faster**, `-14.5 MiB` peak RSS); 5-route `--crawl` **`3,660 ms` p50** vs `14,168 ms` baseline (**`3.87x` faster**)
- 4-specialist adversarial audit team (Rounds 1–4): **4/4 independent PASS (`0` P0 · `0` P1 · `0` P2)** across `42/42` live-reproduced defects closed — Security & Wire Isolation (`14/14`), Accuracy, Runtime & V8 Oracle (`12/12` across `77+` live Chrome pages), Lifecycle/Parallel-Crawl/WarmPool/Trace/APNG/MCP (`11/11`), and Packaging/External-Drivers/Critters/Exports Referee (`5/5`; `17/17` external audit driver runs, `6/6` critter runs across `raccoon`/`toddler`/`gremlin`, `0` regressions)
- `npm run smoke`: pass across all 3 OSes (`7.4 s` local macOS, `7.7–8.5 s` Ubuntu, `8.1–8.5 s` Windows, `11.0 s` CI macOS; `13` findings = `12/12` planted fixture bugs + `DOUBLE_CLICK_DUPLICATE_POST`, `0/8` clean-control false positives, `0` destructive clicks, `2` safe-guard skips, `3` held wire writes, `JS COVERAGE: 17/19 functions (89.5%)`, `isolation: loopback-proxy+cdp`)
- `npm run test:package`: verified `58` packed files (`277,105` B; `dist/runtime.bundle.js` included; `assets/demo.gif` excluded), mode `0755` on `dist/cli.js` and `dist/mcp.js`, `0` declared runtime dependencies, `58` packed text files and all repository files scanned with `0` G0 leaks, `4` Markdown links resolved with `0` `file://` links, and strict JSON assertions from `npm publish --dry-run --json --offline --ignore-scripts`
- `npm view vodr-rattle version`: returned `404 Not Found` (package name available on the npm registry)
- Clean offline consumer install (`npm install --offline --no-audit --no-fund vodr-rattle-0.2.0.tgz`): installed `1` package (`0` transitive dependencies) in `194ms`; `vodr-rattle --version` and `rattle --version` returned `vodr-rattle v0.2.0`; `vodr-rattle --help` lists all `4` MCP tools; `rattle-mcp` answered JSON-RPC 2.0 `initialize` + `tools/list` (`rattle_audit`, `rattle_crawl`, `rattle_recheck`, `rattle_judge_trace`, `0` stderr bytes); strict `NodeNext` TypeScript `tsc --noEmit` and runtime ESM consumer imports passed across all `6` exports (`'vodr-rattle'`, `'vodr-rattle/mcp'`, `'vodr-rattle/types'`, `'vodr-rattle/trace'`, `'vodr-rattle/judge'`, `'vodr-rattle/proxy'`)

This manifest is excluded from `package.json` `files`, so committing it does not alter the packed archive bytes (verified via bit-for-bit repack SHA-256 parity).

## Held Release Boundaries

The GitHub repository (`github.com/vodr-ai/vodr-rattle`) is public. Live `npm publish`, release tagging, and re-sealing the final canonical tarball hashes after consecutive 3-OS CI runs on the Round 3 fix commit remain intentionally held until explicitly authorized. Actual OS clipboard readback from the offline report copy button is not claimed; the live failure path and simulated success branch are tested.
