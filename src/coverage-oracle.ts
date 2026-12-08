import { CdpClient, isEmptyFunctionSource, sleep } from './cdp.js';
import type { JsCoverageSummary } from './types.js';

export type { JsCoverageSummary };

export interface ExecutedFunctionDelta {
  key: string;
  count: number;
  empty: boolean;
  snippet: string;
  isVueInvokerWrapper: boolean;
}

export interface ClickCoverageDelta {
  executedFns: ExecutedFunctionDelta[];
}

interface RawCoverageRange {
  startOffset?: number;
  endOffset?: number;
  count?: number;
}

interface RawCoverageFunction {
  functionName?: string;
  ranges?: RawCoverageRange[];
  isBlockCoverage?: boolean;
}

interface RawScriptCoverage {
  scriptId?: string;
  url?: string;
  functions?: RawCoverageFunction[];
}

interface RangeEntry {
  scriptId: string;
  startOffset: number;
  endOffset: number;
  count: number;
}

function buildInjectCalibrationButtonJs(rootIndex: number): string {
  return `(() => {
  const isUsableRoot = (el) => {
    if (!el) return false;
    const cs = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return (
      cs.display !== 'none' &&
      cs.visibility !== 'hidden' &&
      (r.width > 0 || r.height > 0 || el.childElementCount > 0)
    );
  };

  const roots = [];
  const addRoot = (el) => {
    if (!el || roots.includes(el)) return;
    if (isUsableRoot(el)) roots.push(el);
  };

  for (const sel of ['#root', '#app', '#__next', '[data-reactroot]']) {
    const el = document.querySelector(sel);
    if (el && isUsableRoot(el)) {
      addRoot(el);
      break;
    }
  }
  for (const sel of ['header', 'nav', 'main']) {
    if (roots.length >= 4) break;
    addRoot(document.querySelector(sel));
  }
  addRoot(document.body || document.documentElement);

  for (const old of document.querySelectorAll('[data-vodr-rattle-cal]')) {
    old.remove();
  }
  if (roots.length === 0) return null;
  const idx = ${Math.max(0, Math.floor(rootIndex))};
  if (idx >= roots.length) {
    return { done: true, totalRoots: roots.length };
  }

  const host = roots[idx];
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-vodr-rattle-cal', '1');
  btn.setAttribute('aria-hidden', 'true');
  btn.tabIndex = -1;
  btn.style.cssText =
    'position:fixed;left:2px;top:2px;width:4px;height:4px;padding:0;margin:0;border:0;opacity:0;pointer-events:auto;z-index:2147483647';
  host.appendChild(btn);

  // Hit-test candidate corners via elementsFromPoint so a lower stacking context
  // under a fixed header/aside NEVER clicks real app UI during calibration (R2-ACC-1).
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  const corners = [
    [2, 2],
    [Math.max(2, vw - 6), 2],
    [2, Math.max(2, vh - 6)],
    [Math.max(2, vw - 6), Math.max(2, vh - 6)],
  ];
  for (const [leftPx, topPx] of corners) {
    btn.style.left = leftPx + 'px';
    btn.style.top = topPx + 'px';
    const rect = btn.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (rect.width <= 0 || rect.height <= 0 || cx < 0 || cy < 0 || cx >= vw || cy >= vh) {
      continue;
    }
    const hits = typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint(cx, cy).filter(
          (el) => !(el instanceof Element && el.closest('[data-vodr-rattle-overlay]')),
        )
      : [document.elementFromPoint ? document.elementFromPoint(cx, cy) : btn];
    if (hits[0] === btn) {
      return { x: cx, y: cy, totalRoots: roots.length };
    }
  }
  btn.remove();
  return { skipped: true, totalRoots: roots.length };
})()`;
}

const REMOVE_CALIBRATION_SPAN_JS = `(() => {
  for (const el of document.querySelectorAll('[data-vodr-rattle-cal]')) {
    el.remove();
  }
})()`;

/**
 * Checks whether an executed V8 function or inline HTML event attribute snippet
 * (e.g. `;;;`, `/* noop *\/ ;`, `() => {}`, `function() { return; }`) is empty.
 */
function isEmptyExecutedSource(src: string): boolean {
  if (isEmptyFunctionSource(src)) return true;
  const noComments = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n\r]*/g, '')
    .replace(/;/g, '')
    .trim();
  if (!noComments) return true;
  return /^(?:return(?:\s+(?:undefined|null|void\s+0|false))?|undefined|null|void\s+0|false)$/i.test(
    noComments,
  );
}

/**
 * Detects Vue 3 `createInvoker` event wrapper functions (both unminified/synthetic
 * `invoker.value` forms and minified `_vts` + `.attached` / `_stopped` production forms)
 * so that single-file Vue bundles cannot mask an empty user stub like `() => {}`, `null`, or `[]`.
 */
export function isVueInvokerWrapperSource(src: string): boolean {
  if (!src) return false;
  if (/\binvoker\s*(?:\.\s*value\b|\[\s*['"]value['"]\s*\])/.test(src)) return true;
  if (/\._vts\b/.test(src) && (/\.attached\b/.test(src) || /\.value\b/.test(src))) return true;
  if (/\bpatchStopImmediatePropagation\b/.test(src)) return true;
  if (/\bstopImmediatePropagation\b/.test(src) && /\._stopped\b/.test(src)) return true;
  if (/!\s*[A-Za-z_$][\w$]*\._stopped\b/.test(src)) return true;
  if (/^function\s+callWith(?:Async)?ErrorHandling\b/.test(src.trim())) return true;
  return false;
}

/**
 * Classifies a collected V8 click coverage delta into `'none'`, `'empty'`, or `'real'`.
 * Filters out Vue 3 invoker wrappers; if ONLY Vue invoker wrappers ran (e.g. `value = null` or `[]`),
 * returns `'empty'` so empty invokers never mask dead buttons.
 */
export function classifyClickCoverage(delta: ClickCoverageDelta): 'none' | 'empty' | 'real' {
  if (delta.executedFns.length === 0) return 'none';
  const nonInvokerFns = delta.executedFns.filter((f) => !f.isVueInvokerWrapper);
  if (nonInvokerFns.length === 0) return 'empty';
  return nonInvokerFns.every((f) => f.empty) ? 'empty' : 'real';
}

/**
 * Zero-dependency V8 Precise Coverage oracle over CDP (`Debugger` + `Profiler`).
 * Works seamlessly across both single-tab page CDP sockets (`sessionId === undefined`)
 * and parallel multi-tab flat CDP sessions (`sessionId !== undefined`).
 */
export class V8CoverageOracle {
  private readonly cdp: CdpClient;
  private readonly sessionId?: string;
  private _enabled = false;
  private targetOrigin = '';
  private offScriptParsed: (() => void) | null = null;

  private readonly appScripts = new Map<string, string>();
  private readonly scriptSources = new Map<string, string | null>();
  private readonly scriptSourceInflight = new Map<string, Promise<string | null>>();
  private readonly baselineRanges = new Set<string>();
  private readonly baselineUrlRanges = new Set<string>();
  private readonly knownFunctionKeys = new Set<string>();
  private readonly executedFunctionKeys = new Set<string>();

  constructor(cdp: CdpClient, sessionId?: string) {
    this.cdp = cdp;
    this.sessionId = sessionId;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get baselineRangeCount(): number {
    return this.baselineRanges.size;
  }

  private normalizeOrigin(rawOrigin: string): string {
    try {
      return new URL(rawOrigin).origin;
    } catch {
      return rawOrigin.replace(/\/+$/, '');
    }
  }

  private isAppOriginUrl(url: string): boolean {
    if (!url || !this.targetOrigin) return false;
    try {
      return new URL(url).origin === this.targetOrigin;
    } catch {
      return url.startsWith(this.targetOrigin);
    }
  }

  /**
   * Enables V8 Debugger & Precise Coverage for app-origin scripts on this session.
   * Gracefully degrades (`enabled = false`) if the tab cannot start debugging/coverage
   * (e.g., `--attach` tab where user DevTools already owns the debugger).
   */
  async start(targetOrigin: string): Promise<boolean> {
    if (this.offScriptParsed) {
      this.offScriptParsed();
      this.offScriptParsed = null;
    }
    this._enabled = false;
    this.targetOrigin = this.normalizeOrigin(targetOrigin);
    this.appScripts.clear();
    this.scriptSources.clear();
    this.scriptSourceInflight.clear();
    this.baselineRanges.clear();
    this.baselineUrlRanges.clear();
    this.knownFunctionKeys.clear();
    this.executedFunctionKeys.clear();

    // Subscribe BEFORE Debugger.enable so already-parsed scripts are captured immediately
    this.offScriptParsed = this.cdp.on('Debugger.scriptParsed', (params, evSessionId) => {
      if (evSessionId !== this.sessionId) return;
      const scriptId = typeof params.scriptId === 'string' ? params.scriptId : '';
      const url = typeof params.url === 'string' ? params.url : '';
      if (!scriptId || !url) return;
      if (this.isAppOriginUrl(url)) {
        this.appScripts.set(scriptId, url);
      }
    });

    try {
      await this.cdp.send('Debugger.enable', {}, 5_000, this.sessionId);
      await this.cdp.send('Profiler.enable', {}, 5_000, this.sessionId);
      await this.cdp.send(
        'Profiler.startPreciseCoverage',
        { callCount: true, detailed: true },
        5_000,
        this.sessionId,
      );
      this._enabled = true;
      return true;
    } catch {
      this._enabled = false;
      if (this.offScriptParsed) {
        this.offScriptParsed();
        this.offScriptParsed = null;
      }
      await this.cdp.send('Profiler.stopPreciseCoverage', {}, 2_000, this.sessionId).catch(() => {});
      await this.cdp.send('Profiler.disable', {}, 2_000, this.sessionId).catch(() => {});
      await this.cdp.send('Debugger.disable', {}, 2_000, this.sessionId).catch(() => {});
      return false;
    }
  }

  private async fetchScriptSourceNullable(scriptId: string): Promise<string | null> {
    if (!scriptId) return null;
    if (this.scriptSources.has(scriptId)) {
      return this.scriptSources.get(scriptId) ?? null;
    }
    const inflight = this.scriptSourceInflight.get(scriptId);
    if (inflight) return inflight;

    const req = this.cdp
      .send<{ scriptSource?: string }>('Debugger.getScriptSource', { scriptId }, 5_000, this.sessionId)
      .then((res) => {
        const src = typeof res?.scriptSource === 'string' ? res.scriptSource : '';
        this.scriptSources.set(scriptId, src);
        return src;
      })
      .catch(() => null)
      .finally(() => {
        this.scriptSourceInflight.delete(scriptId);
      });

    this.scriptSourceInflight.set(scriptId, req);
    return req;
  }

  /**
   * Lazily fetches and caches `Debugger.getScriptSource` on demand (zero fire-and-forget race).
   */
  async getScriptSourceCached(scriptId: string): Promise<string> {
    return (await this.fetchScriptSourceNullable(scriptId)) ?? '';
  }

  private async takeAppRangeCounts(): Promise<Map<string, RangeEntry>> {
    const counts = new Map<string, RangeEntry>();
    if (!this._enabled) return counts;

    let res: { result?: RawScriptCoverage[] };
    try {
      res = await this.cdp.send<{ result?: RawScriptCoverage[] }>(
        'Profiler.takePreciseCoverage',
        {},
        5_000,
        this.sessionId,
      );
    } catch {
      return counts;
    }

    for (const script of res?.result ?? []) {
      const scriptId = typeof script.scriptId === 'string' ? script.scriptId : '';
      if (!scriptId) continue;

      if (!this.appScripts.has(scriptId)) {
        const url = typeof script.url === 'string' ? script.url : '';
        if (url && this.isAppOriginUrl(url)) {
          this.appScripts.set(scriptId, url);
        } else {
          continue;
        }
      }

      for (const fn of script.functions ?? []) {
        const r0 = fn.ranges?.[0];
        if (!r0) continue;
        const startOffset = Number(r0.startOffset ?? 0);
        const endOffset = Number(r0.endOffset ?? 0);
        const count = Number(r0.count ?? 0);
        const key = `${scriptId}:${startOffset}:${endOffset}`;

        this.knownFunctionKeys.add(key);
        if (count > 0) {
          this.executedFunctionKeys.add(key);
        }

        const existing = counts.get(key);
        if (existing) {
          existing.count += count;
        } else {
          counts.set(key, { scriptId, startOffset, endOffset, count });
        }
      }
    }

    return counts;
  }

  private addEntryToBaseline(key: string, entry: RangeEntry): boolean {
    const scriptUrl = this.appScripts.get(entry.scriptId);
    if (scriptUrl) {
      this.baselineUrlRanges.add(`${scriptUrl}:${entry.startOffset}:${entry.endOffset}`);
    }
    if (!this.baselineRanges.has(key)) {
      this.baselineRanges.add(key);
      return true;
    }
    return false;
  }

  private isBaselined(key: string, entry: RangeEntry): boolean {
    if (this.baselineRanges.has(key)) return true;
    const scriptUrl = this.appScripts.get(entry.scriptId);
    if (scriptUrl && this.baselineUrlRanges.has(`${scriptUrl}:${entry.startOffset}:${entry.endOffset}`)) {
      return true;
    }
    return false;
  }

  /**
   * Synchronously absorbs executed function ranges from a previously collected click delta
   * (e.g. a slow silent background timer that coincided with an unwired dead click) into the
   * inert baseline with 0 extra CDP roundtrips (R3-ACC-1).
   */
  absorbClickDelta(delta: ClickCoverageDelta): number {
    if (!this._enabled) return 0;
    let added = 0;
    for (const fn of delta.executedFns) {
      const parts = fn.key.split(':');
      if (parts.length !== 3) continue;
      const scriptId = parts[0]!;
      const startOffset = Number(parts[1]);
      const endOffset = Number(parts[2]);
      if (!scriptId || !Number.isFinite(startOffset) || !Number.isFinite(endOffset)) continue;
      if (this.addEntryToBaseline(fn.key, { scriptId, startOffset, endOffset, count: fn.count })) {
        added += 1;
      }
    }
    return added;
  }

  /**
   * Absorbs all currently executed app-origin function ranges into the inert baseline
   * without resetting first (used after QuietWatch confirms an autonomous 1Hz background timer).
   */
  async absorbIntoBaseline(): Promise<number> {
    if (!this._enabled) return 0;
    const counts = await this.takeAppRangeCounts();
    let added = 0;
    for (const [key, entry] of counts) {
      if (entry.count > 0 && this.addEntryToBaseline(key, entry)) {
        added += 1;
      }
    }
    return added;
  }

  /**
   * Captures periodic background timers / tickers (e.g. 60ms `setInterval`, 1Hz clocks)
   * into `baselineRanges` so idle background execution never fools click attribution.
   */
  async recordIdleBaseline(idleMs = 120): Promise<number> {
    if (!this._enabled) return 0;
    await this.takeAppRangeCounts();
    if (idleMs > 0) {
      await sleep(idleMs);
    }
    const idleCounts = await this.takeAppRangeCounts();
    let added = 0;
    for (const [key, entry] of idleCounts) {
      if (entry.count > 0 && this.addEntryToBaseline(key, entry)) {
        added += 1;
      }
    }
    return added;
  }

  /**
   * Injects an inert `<button type="button" data-vodr-rattle-cal="1">` sequentially inside
   * major visible app/landmark roots (`#root`, `#app`, `#__next`, `[data-reactroot]`,
   * `header`, `nav`, `main`, up to 4 distinct roots) AND `document.body`, dispatches 1 click
   * per root to baseline delegated `e.target.closest('button')` & framework root dispatchers
   * into `baselineRanges`, and removes the calibration button immediately.
   */
  async calibrateFrameworkDispatcher(
    clickFn: (x: number, y: number) => Promise<void>,
    evalFn?: <T = unknown>(expression: string) => Promise<T>,
  ): Promise<number> {
    if (!this._enabled) return 0;

    const evaluate =
      evalFn ??
      (async <T = unknown>(expression: string): Promise<T> => {
        const res = await this.cdp.send<{
          result?: { value?: T };
          exceptionDetails?: { text?: string };
        }>(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: false },
          5_000,
          this.sessionId,
        );
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.text ?? 'Calibration evaluation error');
        }
        return res.result?.value as T;
      });

    let added = 0;
    try {
      await this.takeAppRangeCounts();
      let totalRoots = 1;
      for (let idx = 0; idx < totalRoots && idx < 5; idx += 1) {
        const pt = await evaluate<{
          x?: number;
          y?: number;
          done?: boolean;
          skipped?: boolean;
          totalRoots?: number;
        } | null>(buildInjectCalibrationButtonJs(idx));
        if (!pt || pt.done) break;
        if (typeof pt.totalRoots === 'number' && pt.totalRoots > 0) {
          totalRoots = Math.min(5, pt.totalRoots);
        }
        if (
          !pt.skipped &&
          typeof pt.x === 'number' &&
          typeof pt.y === 'number' &&
          Number.isFinite(pt.x) &&
          Number.isFinite(pt.y)
        ) {
          await clickFn(pt.x, pt.y);
          await sleep(18);
        }
      }
      const calCounts = await this.takeAppRangeCounts();
      for (const [key, entry] of calCounts) {
        if (entry.count > 0 && this.addEntryToBaseline(key, entry)) {
          added += 1;
        }
      }
    } catch {
      // Best-effort calibration; ignore navigation/detached-document races
    } finally {
      await evaluate(REMOVE_CALIBRATION_SPAN_JS).catch(() => {});
    }
    return added;
  }

  /**
   * Resets V8 precise coverage counters immediately before dispatching a control click.
   */
  async resetDelta(): Promise<void> {
    if (!this._enabled) return;
    await this.takeAppRangeCounts();
  }

  /**
   * Collects app-origin functions executed since the previous reset, excluding
   * idle timers and calibrated framework root dispatchers in `baselineRanges`.
   */
  async collectClickDelta(): Promise<ClickCoverageDelta> {
    if (!this._enabled) return { executedFns: [] };
    const counts = await this.takeAppRangeCounts();
    const candidates: Array<{ key: string } & RangeEntry> = [];

    for (const [key, entry] of counts) {
      if (entry.count > 0 && !this.isBaselined(key, entry)) {
        candidates.push({ key, ...entry });
      }
    }

    if (candidates.length === 0) {
      return { executedFns: [] };
    }

    const uniqueScriptIds = Array.from(new Set(candidates.map((c) => c.scriptId)));
    const sourceMap = new Map<string, string | null>();
    await Promise.all(
      uniqueScriptIds.map(async (sid) => {
        sourceMap.set(sid, await this.fetchScriptSourceNullable(sid));
      }),
    );

    const executedFns: ExecutedFunctionDelta[] = [];
    for (const entry of candidates) {
      const fullSource = sourceMap.get(entry.scriptId);
      if (fullSource === null || fullSource === undefined) {
        // Source could not be retrieved: fail-safe non-empty so we never falsely report DEAD
        executedFns.push({
          key: entry.key,
          count: entry.count,
          empty: false,
          snippet: '',
          isVueInvokerWrapper: false,
        });
        continue;
      }
      const fnSource = fullSource.slice(entry.startOffset, entry.endOffset);
      const isVueInvokerWrapper = isVueInvokerWrapperSource(fnSource);
      const empty = !isVueInvokerWrapper && isEmptyExecutedSource(fnSource);
      const snippet = fnSource.slice(0, 80).replace(/\s+/g, ' ').trim();
      executedFns.push({
        key: entry.key,
        count: entry.count,
        empty,
        snippet,
        isVueInvokerWrapper,
      });
    }

    return { executedFns };
  }

  /**
   * Computes cumulative JS function coverage across all tracked app-origin scripts.
   */
  getSummary(): JsCoverageSummary {
    if (!this._enabled) {
      return {
        enabled: false,
        scriptsTracked: 0,
        functionsExecuted: 0,
        totalFunctions: 0,
        coveragePct: 0,
      };
    }
    const totalFunctions = this.knownFunctionKeys.size;
    const functionsExecuted = this.executedFunctionKeys.size;
    const coveragePct =
      totalFunctions > 0 ? Math.round((functionsExecuted / totalFunctions) * 10_000) / 100 : 0;
    return {
      enabled: true,
      scriptsTracked: this.appScripts.size,
      functionsExecuted,
      totalFunctions,
      coveragePct,
    };
  }

  /**
   * Cleanly unsubscribes CDP listeners and stops V8 coverage/debugger domains
   * (ignoring errors on already-closed tabs).
   */
  async dispose(): Promise<void> {
    const wasEnabled = this._enabled;
    this._enabled = false;
    if (this.offScriptParsed) {
      this.offScriptParsed();
      this.offScriptParsed = null;
    }
    if (!wasEnabled) return;
    await this.cdp.send('Profiler.stopPreciseCoverage', {}, 2_000, this.sessionId).catch(() => {});
    await this.cdp.send('Profiler.disable', {}, 2_000, this.sessionId).catch(() => {});
    await this.cdp.send('Debugger.disable', {}, 2_000, this.sessionId).catch(() => {});
  }
}
