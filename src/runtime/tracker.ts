import {
  buildStableSelector,
  closestComposed,
  composedContains,
  getComposedParent,
  getDeepActiveElement,
  getRattleWindow,
  isEmptyHandlerText,
  isOverlayNode,
  querySelectorDeep,
  readClassName,
  resolveDeepElement,
  snapshotElementVisual,
  walkComposed,
  type AppStateSnapshot,
  type AsyncTrackerApi,
  type AsyncTrackerSnapshot,
  type ClickProbeResult,
  type ElementVisualSnapshot,
  type ErrorUiSnapshot,
  type PageConsoleCall,
  type PageDialogCall,
  type PageNetworkCall,
  type QuietWatchResult,
  type RattleProbeApi,
  type RattleWsBlockedEntry,
  type RattleWsGuardState,
} from './dom.js';

export interface TrackerHooks {
  detectFrameworkHandler: (el: Element | null | undefined) => 'none' | 'empty' | 'real';
  snapshotAppState: (clickedEl: Element | null | undefined) => AppStateSnapshot;
  destroyOverlay: () => void;
}

interface ActiveWindowContext {
  rattleId: string;
  fallbackSelector: string;
  el: Element | null;
  frameworkHandler: 'none' | 'empty' | 'real';
  beforeState: AppStateSnapshot;
  oldHref: string;
  oldHash: string;
  oldScrollY: number;
  oldScrollHeight: number;
  oldActiveEl: Element | null;
  bodyTextLengthBefore: number;
  selfSnap: ElementVisualSnapshot | null;
  parentSnap: ElementVisualSnapshot | null;
  nextSnap: ElementVisualSnapshot | null;
}

interface TrackerInternalState {
  domMutations: number;
  externalDomMutations: number;
  selfDomMutations: number;
  rippleMutations: number;
  mutatedExternalEls: Set<Element>;
  samplingIdle: boolean;
  idleNoisyNodes: Set<Node>;
  idleNoisyElements: Set<Element>;
  quietWatchEls: Set<Element>;
  quietWatchHits: Set<Element>;
  quietWatchClearedExternal: boolean;
  networkCalls: PageNetworkCall[];
  historyCalls: number;
  windowOpenCalls: number;
  dialogs: PageDialogCall[];
  allDialogs: PageDialogCall[];
  storageWrites: number;
  clipboardWrites: number;
  downloads: number;
  consoleCalls: PageConsoleCall[];
  observerAttached: boolean;
  observer: MutationObserver | null;
  observedRoots: WeakSet<ShadowRoot>;
  shadowObservers: MutationObserver[];
}

interface TrackedXhr extends XMLHttpRequest {
  __rattleMethod?: string;
  __rattleUrl?: string;
}

interface ListenerEntry {
  listener: EventListenerOrEventListenerObject;
  once: boolean;
}

interface WebSocketStreamOpenInfo {
  readable: ReadableStream<unknown>;
  writable: WritableStream<unknown>;
  extensions?: string;
  protocol?: string;
}

interface WebSocketStreamLike {
  readonly url?: string;
  readonly opened: Promise<WebSocketStreamOpenInfo>;
  readonly closed?: Promise<unknown>;
  close?(closeInfo?: { closeCode?: number; reason?: string }): void;
}

interface WebSocketStreamOptionsLike {
  protocols?: Iterable<string> | string[];
  signal?: AbortSignal;
}

interface WebSocketStreamCtor {
  new (url: string | URL, options?: WebSocketStreamOptionsLike): WebSocketStreamLike;
  prototype: WebSocketStreamLike;
}

interface InternalWsGuardState extends RattleWsGuardState {
  allowDestructive: boolean;
}

const WS_DESTRUCTIVE_TERMS: readonly string[] = [
  'delete',
  'deletion',
  'remove',
  'removal',
  'destroy',
  'erase',
  'nuke',
  'wipeout',
  'drop table',
  'drop database',
  'drop index',
  'drop column',
  'drop schema',
  'drop collection',
  'reset',
  'revert',
  'overwrite',
  'factory reset',
  'factory settings',
  'wipe',
  'purge',
  'clear all',
  'clear history',
  'clear data',
  'empty trash',
  'discard',
  'archive',
  'deactivate',
  'disconnect',
  'terminate',
  'suspend',
  'close account',
  'close my account',
  'leave workspace',
  'leave team',
  'leave org',
  'leave organization',
  'logout',
  'log out',
  'sign out',
  'signout',
  'unsubscribe',
  'cancel subscription',
  'cancel plan',
  'charge',
  'submit payment',
  'pay',
  'pay now',
  'buy',
  'buy now',
  'place order',
  'purchase',
  'checkout',
  'refund',
  'withdraw',
  'transfer',
  'send email',
  'send invite',
  'send invites',
  'send campaign',
  'send newsletter',
  'send blast',
  'send sms',
  'send to all',
  'email all',
  'notify all',
  'message all',
  'mass email',
  'bulk email',
  'broadcast',
  'kill',
  'kill process',
  'kill server',
  'kill job',
  'kill worker',
  'kill task',
  'kill all',
  'force kill',
  'shut down',
  'shutdown',
  'format disk',
  'format drive',
  'format volume',
  'format partition',
  'format storage',
  'format card',
  'reformat',
  'publish',
  'deploy',
  'revoke',
  'supprimer',
  'löschen',
  'loschen',
  'eliminar',
];

const WS_CJK_DESTRUCTIVE_TERMS: readonly string[] = ['削除', '删除', '🗑', '💣', '☢', '☠'];

const WS_DESTRUCTIVE_REGEXES: readonly RegExp[] = WS_DESTRUCTIVE_TERMS.map((term) => {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'iu');
});

function safePercentDecodeWsUrl(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      next = current.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

function normalizeWsUrlForGuard(input: string): string {
  if (!input) return '';
  return input
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    .replace(/dropdown/gi, 'dropdownmenu')
    .replace(/drop[\s_-]*shadow/gi, 'dropshadowcss')
    .replace(/drag[\s_-]*and[\s_-]*drop/gi, 'draganddropui')
    .replace(/drop[\s_-]*zone/gi, 'dropzoneui')
    .replace(/backdrop/gi, 'backdropcss')
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isDestructiveWsUrl(urlStr: string): boolean {
  if (!urlStr) return false;
  const decoded = safePercentDecodeWsUrl(urlStr);
  const normalized = normalizeWsUrlForGuard(decoded);
  for (const cjk of WS_CJK_DESTRUCTIVE_TERMS) {
    if (decoded.includes(cjk) || normalized.includes(cjk)) return true;
  }
  if (!normalized) return false;
  for (const re of WS_DESTRUCTIVE_REGEXES) {
    if (re.test(normalized)) return true;
  }
  return false;
}

type BrowserSetTimeoutFn = (handler: TimerHandler, timeout?: number, ...args: unknown[]) => number;
type BrowserClearTimeoutFn = (id?: number) => void;

const MAX_TRACKED_TIMER_DELAY_MS = 4000;
const MAX_INITIAL_LOAD_TIMER_DELAY_MS = 6500;

let rawSetTimeoutRef: BrowserSetTimeoutFn | null =
  typeof window !== 'undefined' ? (window.setTimeout as unknown as BrowserSetTimeoutFn) : null;
let trackerInstalled = false;
let activeWindow: ActiveWindowContext | null = null;
let hasEverOpenedClickWindow = false;
const trackerRestorers: Array<() => void> = [];

const activeTimers = new Set<number>();
const initialLoadTimers = new Set<number>();
const registeredListeners = new WeakMap<EventTarget, Map<string, Set<EventListenerOrEventListenerObject>>>();
const runtimeTelemetryExceptions: Array<{ message: string; stack?: string; ts: number }> = [];
const runtimeTelemetryConsoleErrors: Array<{ level: 'error' | 'warn'; text: string; ts: number }> = [];

export function inspectRegisteredEventListeners(
  el: EventTarget | null | undefined,
  eventTypes: readonly string[],
): 'none' | 'empty' | 'real' {
  if (!el) return 'none';
  const byType = registeredListeners.get(el);
  if (!byType) return 'none';
  let sawEmpty = false;
  for (const type of eventTypes) {
    const set = byType.get(type);
    if (!set || set.size === 0) continue;
    for (const listener of set) {
      // Vue 3 registers a wrapper `invoker` function whose `.value` holds the real handler(s).
      const hasVueInvokerValue =
        listener != null &&
        (typeof listener === 'function' || typeof listener === 'object') &&
        Object.prototype.hasOwnProperty.call(listener, 'value');
      const candidates: Array<(...args: unknown[]) => unknown> = [];
      if (hasVueInvokerValue) {
        const val = (listener as { value?: unknown }).value;
        if (typeof val === 'function') {
          candidates.push(val as (...args: unknown[]) => unknown);
        } else if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === 'function') candidates.push(item as (...args: unknown[]) => unknown);
          }
          if (candidates.length === 0) sawEmpty = true;
        } else {
          sawEmpty = true;
        }
      } else {
        const fn =
          typeof listener === 'function'
            ? (listener as (...args: unknown[]) => unknown)
            : listener && typeof listener.handleEvent === 'function'
              ? (listener.handleEvent as (...args: unknown[]) => unknown)
              : null;
        if (fn) candidates.push(fn);
      }
      for (const fn of candidates) {
        let src = '';
        try {
          src = Function.prototype.toString.call(fn);
        } catch {
          return 'real';
        }
        if (isEmptyHandlerText(src)) sawEmpty = true;
        else return 'real';
      }
    }
  }
  return sawEmpty ? 'empty' : 'none';
}

export function drainRuntimeTelemetry(): {
  exceptions: Array<{ message: string; stack?: string; ts: number }>;
  consoleErrors: Array<{ level: 'error' | 'warn'; text: string; ts: number }>;
} {
  return {
    exceptions: runtimeTelemetryExceptions.splice(0, runtimeTelemetryExceptions.length),
    consoleErrors: runtimeTelemetryConsoleErrors.splice(0, runtimeTelemetryConsoleErrors.length),
  };
}

let reverseProxyClientGuardInstalled = false;

/**
 * Defense-in-depth client-side cross-origin fetch/XHR/sendBeacon guard for reverse-proxy
 * sessions (e.g. Safari) where cross-origin requests do not traverse the reverse proxy.
 */
export function installReverseProxyClientGuard(proxyOrigin: string): void {
  if (reverseProxyClientGuardInstalled) return;
  reverseProxyClientGuardInstalled = true;
  const isCrossOrigin = (rawUrl: string): boolean => {
    try {
      const resolved = new URL(rawUrl, location.href);
      return resolved.origin !== proxyOrigin && resolved.origin !== location.origin;
    } catch {
      return false;
    }
  };
  if (typeof window.fetch === 'function') {
    const prevFetch = window.fetch.bind(window);
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : (input && input.url) || '';
      const method = (
        (init && init.method) ||
        (input && typeof input === 'object' && 'method' in input ? input.method : '') ||
        'GET'
      ).toUpperCase();
      if (rawUrl && isCrossOrigin(rawUrl) && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        return Promise.reject(new TypeError('Blocked cross-origin mutation by Vodr Rattle origin lock'));
      }
      return prevFetch(input, init);
    };
  }
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    const prevBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url: string | URL, data?: BodyInit | null): boolean {
      const u = typeof url === 'string' ? url : url.toString();
      if (u && isCrossOrigin(u)) {
        return false;
      }
      return prevBeacon(url, data);
    };
  }
}
const activeRafs = new Set<number>();
const activeXhrs = new Set<XMLHttpRequest>();
let pendingFetchesCount = 0;
let lastAsyncScheduledAt = 0;
let windowStartedAt = 0;
let preExistingTimerRanInWindow = false;
let insidePreExistingTimerDepth = 0;

const trackerHooks: TrackerHooks = {
  detectFrameworkHandler: () => 'none',
  snapshotAppState: () => ({
    inputsKey: '',
    popoversKey: '',
    ariaKey: '',
    canvasesKey: '',
    externalDomKey: '',
    selfKey: '',
    inMenuContainer: false,
  }),
  destroyOverlay: () => {
    const win = getRattleWindow();
    if (win.__vodrRattleOverlay && typeof win.__vodrRattleOverlay.destroy === 'function') {
      win.__vodrRattleOverlay.destroy();
    }
  },
};

export function registerTrackerHooks(hooks: Partial<TrackerHooks>): void {
  if (hooks.detectFrameworkHandler) {
    trackerHooks.detectFrameworkHandler = hooks.detectFrameworkHandler;
  }
  if (hooks.snapshotAppState) {
    trackerHooks.snapshotAppState = hooks.snapshotAppState;
  }
  if (hooks.destroyOverlay) {
    trackerHooks.destroyOverlay = hooks.destroyOverlay;
  }
}

/**
 * Schedules a timeout using the unpatched native `window.setTimeout` so
 * Rattle's own internal overlay/guard timers never pollute `asyncTracker`.
 */
export function untrackedSetTimeout(fn: () => void, delayMs: number): number {
  const fnRef = rawSetTimeoutRef || (window.setTimeout as unknown as BrowserSetTimeoutFn);
  return fnRef.call(window, fn, delayMs);
}

const trackerState: TrackerInternalState = {
  domMutations: 0,
  externalDomMutations: 0,
  selfDomMutations: 0,
  rippleMutations: 0,
  mutatedExternalEls: new Set<Element>(),
  samplingIdle: false,
  idleNoisyNodes: new Set<Node>(),
  idleNoisyElements: new Set<Element>(),
  quietWatchEls: new Set<Element>(),
  quietWatchHits: new Set<Element>(),
  quietWatchClearedExternal: false,
  networkCalls: [],
  historyCalls: 0,
  windowOpenCalls: 0,
  dialogs: [],
  allDialogs: [],
  storageWrites: 0,
  clipboardWrites: 0,
  downloads: 0,
  consoleCalls: [],
  observerAttached: false,
  observer: null,
  observedRoots: new WeakSet<ShadowRoot>(),
  shadowObservers: [],
};

export const asyncTracker: AsyncTrackerApi = {
  get pendingTimers(): number {
    return activeTimers.size;
  },
  get pendingFetches(): number {
    return pendingFetchesCount;
  },
  get pendingXhrs(): number {
    return activeXhrs.size;
  },
  get pendingRafs(): number {
    return activeRafs.size;
  },
  get lastScheduledAt(): number {
    return lastAsyncScheduledAt;
  },
  totalPending(): number {
    return activeTimers.size + pendingFetchesCount + activeXhrs.size + activeRafs.size;
  },
  snapshot(): AsyncTrackerSnapshot {
    const pt = activeTimers.size;
    const ipt = initialLoadTimers.size;
    const pf = pendingFetchesCount;
    const px = activeXhrs.size;
    const pr = activeRafs.size;
    return {
      pendingTimers: pt,
      initialPendingTimers: ipt,
      pendingFetches: pf,
      pendingXhrs: px,
      pendingRafs: pr,
      totalPending: pt + pf + px + pr,
      lastScheduledAt: lastAsyncScheduledAt,
    };
  },
  reset(): void {
    activeTimers.clear();
    initialLoadTimers.clear();
    activeRafs.clear();
    activeXhrs.clear();
    pendingFetchesCount = 0;
    lastAsyncScheduledAt = 0;
  },
};

export function getTrackerCounters(): {
  storageWrites: number;
  clipboardWrites: number;
  dialogs: PageDialogCall[];
  asyncPending: number;
} {
  return {
    storageWrites: trackerState.storageWrites,
    clipboardWrites: trackerState.clipboardWrites,
    dialogs: trackerState.dialogs.slice(),
    asyncPending: asyncTracker.totalPending(),
  };
}

export function isDecorativeRippleNode(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== 1) return false;
  const el = node as Element;
  const cls = readClassName(el);
  if (!/(?:^|[\s_-])(?:ripple|ink|wave|touch-ripple|md-ripple|mui-ripple|mat-ripple)(?:$|[\s_-])/i.test(cls)) {
    return false;
  }
  const txt = (el.textContent || '').trim();
  if (txt.length > 0) return false;
  if (typeof el.querySelector === 'function' && el.querySelector('button, a, input, select, textarea')) {
    return false;
  }
  return true;
}

export function isIdleNoisyNode(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (trackerState.idleNoisyNodes.has(node)) return true;
  let cur: Element | null = node.nodeType === 1 ? (node as Element) : getComposedParent(node);
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (trackerState.idleNoisyElements.has(cur)) return true;
    cur = getComposedParent(cur);
  }
  return false;
}

function observeShadowRoot(sr: ShadowRoot | null | undefined): void {
  if (!sr || trackerState.observedRoots.has(sr)) return;
  if (sr.host && isOverlayNode(sr.host)) return;
  trackerState.observedRoots.add(sr);
  try {
    const sObs = new MutationObserver(handleMutationRecords);
    sObs.observe(sr, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    trackerState.shadowObservers.push(sObs);
  } catch {
    // ignore observer attachment failures
  }
}

export function observeOpenShadowRoots(startRoot?: Node): void {
  if (!trackerState.observerAttached) return;
  walkComposed(startRoot || document.documentElement || document, (el) => {
    if (el.shadowRoot) {
      observeShadowRoot(el.shadowRoot);
    }
  });
}

function handleMutationRecords(records: MutationRecord[]): void {
  for (const rec of records) {
    if (isOverlayNode(rec.target)) continue;
    if (rec.type === 'attributes' && rec.attributeName && rec.attributeName.startsWith('data-vodr-rattle')) {
      continue;
    }
    let added: Node[] = [];
    let removed: Node[] = [];
    if (rec.type === 'childList') {
      added = Array.from(rec.addedNodes).filter((n) => !isOverlayNode(n));
      removed = Array.from(rec.removedNodes).filter((n) => !isOverlayNode(n));
      if (added.length === 0 && removed.length === 0) continue;
      for (const addedNode of added) {
        if (addedNode && addedNode.nodeType === 1) {
          const addedEl = addedNode as Element;
          if (addedEl.shadowRoot) observeShadowRoot(addedEl.shadowRoot);
          if (addedEl.children && addedEl.children.length > 0) {
            observeOpenShadowRoots(addedEl);
          }
        }
      }
    }

    const targetEl: Element | null =
      rec.target.nodeType === 1
        ? (rec.target as Element)
        : rec.target.parentElement ||
          (typeof ShadowRoot !== 'undefined' && rec.target instanceof ShadowRoot ? rec.target.host : null);

    if (trackerState.samplingIdle) {
      trackerState.idleNoisyNodes.add(rec.target);
      if (targetEl && targetEl !== document.body && targetEl !== document.documentElement) {
        trackerState.idleNoisyElements.add(targetEl);
      }
      continue;
    }

    if (trackerState.quietWatchEls.size > 0 && targetEl) {
      for (const watched of trackerState.quietWatchEls) {
        if (
          watched === targetEl ||
          composedContains(watched, targetEl) ||
          composedContains(watched, rec.target)
        ) {
          trackerState.quietWatchHits.add(watched);
        }
      }
    }

    if (isIdleNoisyNode(rec.target)) continue;

    if (rec.type === 'childList') {
      const allNodes = [...added, ...removed];
      if (allNodes.length > 0 && allNodes.every((n) => isDecorativeRippleNode(n))) {
        trackerState.rippleMutations += 1;
        continue;
      }
    }

    const clickedEl = activeWindow && activeWindow.el;
    const insideClicked = Boolean(
      clickedEl && (rec.target === clickedEl || composedContains(clickedEl, rec.target)),
    );
    if (insideClicked) {
      trackerState.selfDomMutations += 1;
    } else {
      trackerState.externalDomMutations += 1;
      if (targetEl && targetEl !== document.body && targetEl !== document.documentElement) {
        trackerState.mutatedExternalEls.add(targetEl);
      }
    }
    trackerState.domMutations += 1;
  }
}

export function ensureObserver(): void {
  if (!document.documentElement) return;
  if (!trackerState.observerAttached) {
    trackerState.observerAttached = true;
    const obs = new MutationObserver(handleMutationRecords);
    obs.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    trackerState.observer = obs;
  }
  observeOpenShadowRoots();
}

function structuralSelfDiff(
  before: ElementVisualSnapshot | null,
  after: ElementVisualSnapshot | null,
): string {
  if (!before || !after) return '';
  const keys: ReadonlyArray<keyof ElementVisualSnapshot> = [
    'display',
    'visibility',
    'w',
    'h',
    'open',
    'checked',
    'ariaExpanded',
    'ariaPressed',
    'ariaSelected',
    'dataState',
    'headlessUiState',
    'inlineStyle',
  ];
  const diffs: string[] = [];
  for (const k of keys) {
    if (before[k] !== after[k]) {
      diffs.push(k + ':' + String(before[k]) + '->' + String(after[k]));
    }
  }
  return diffs.join(', ');
}

function evaluateWindow(finalize: boolean): ClickProbeResult {
  const ctx = activeWindow;
  const el: Element | null =
    ctx && ctx.el && ctx.el.isConnected
      ? ctx.el
      : ctx
        ? resolveDeepElement('data-vodr-rattle-id', ctx.rattleId, ctx.fallbackSelector)
        : null;

  const newHref = location.href;
  const newHash = location.hash;
  const newScrollY = window.scrollY;
  const newScrollHeight = document.documentElement.scrollHeight;
  const activeAfter = getDeepActiveElement();
  const focusShiftedToOther = Boolean(
    activeAfter &&
      activeAfter !== document.body &&
      activeAfter !== document.documentElement &&
      activeAfter !== el &&
      activeAfter !== (ctx ? ctx.oldActiveEl : null) &&
      (!el || (!composedContains(el, activeAfter) && !composedContains(activeAfter, el))) &&
      !(
        ctx &&
        ctx.beforeState.inMenuContainer &&
        closestComposed(activeAfter, '.dropdown, .btn-group, .dropup, .dropend, .dropstart')
      ),
  );

  const mutatedExternalSelectors = Array.from(trackerState.mutatedExternalEls)
    .filter((n) => n && n.isConnected && !isIdleNoisyNode(n))
    .slice(0, 6)
    .map((n) => buildStableSelector(n));

  const clearedOnlyNoisyExternal =
    trackerState.quietWatchClearedExternal && mutatedExternalSelectors.length === 0;

  const afterState = trackerHooks.snapshotAppState(el);
  const beforeState = ctx ? ctx.beforeState : afterState;
  const inputValuesChanged = afterState.inputsKey !== beforeState.inputsKey;
  const popoverStateChanged = afterState.popoversKey !== beforeState.popoversKey;
  const detailsOrAriaChanged =
    clearedOnlyNoisyExternal && trackerState.selfDomMutations === 0
      ? false
      : afterState.ariaKey !== beforeState.ariaKey;
  const canvasChanged = afterState.canvasesKey !== beforeState.canvasesKey;
  const externalDomChanged = clearedOnlyNoisyExternal
    ? false
    : afterState.externalDomKey !== beforeState.externalDomKey;
  const selfPersistentChanged = afterState.selfKey !== beforeState.selfKey;
  const persistentDomChanged = externalDomChanged || selfPersistentChanged;

  const inMenu = Boolean(beforeState.inMenuContainer);
  const selfDiff = inMenu ? '' : structuralSelfDiff(ctx ? ctx.selfSnap : null, snapshotElementVisual(el));
  const parentEl = el ? el.parentElement : null;
  const nextEl = el ? el.nextElementSibling : null;
  const parentDiff =
    inMenu || isIdleNoisyNode(parentEl)
      ? ''
      : structuralSelfDiff(ctx ? ctx.parentSnap : null, snapshotElementVisual(parentEl));
  const nextDiff =
    inMenu || isIdleNoisyNode(nextEl)
      ? ''
      : structuralSelfDiff(ctx ? ctx.nextSnap : null, snapshotElementVisual(nextEl));
  const oldScrollHeight = ctx ? ctx.oldScrollHeight : newScrollHeight;
  const scrollHeightDiff = !inMenu && Math.abs(newScrollHeight - oldScrollHeight) > 4;

  const visualParts: string[] = [];
  if (selfDiff) visualParts.push('self(' + selfDiff + ')');
  if (parentDiff) visualParts.push('parent(' + parentDiff + ')');
  if (nextDiff) visualParts.push('sibling(' + nextDiff + ')');
  if (scrollHeightDiff) visualParts.push('docHeight(' + oldScrollHeight + '->' + newScrollHeight + ')');

  const urlWithoutHash = (u: string): string => u.split('#')[0] ?? u;
  const oldHref = ctx ? ctx.oldHref : '';
  const oldHash = ctx ? ctx.oldHash : '';
  const urlChanged = urlWithoutHash(newHref) !== urlWithoutHash(oldHref);
  const meaningfulHashChanged =
    newHash !== oldHash &&
    newHash.length > 1 &&
    Boolean(document.getElementById(newHash.slice(1)) || newHash.startsWith('#/'));

  const transientSelfOnly =
    !persistentDomChanged &&
    !inputValuesChanged &&
    !popoverStateChanged &&
    !detailsOrAriaChanged &&
    !canvasChanged &&
    (trackerState.selfDomMutations > 0 || trackerState.rippleMutations > 0);

  const r = el && el.isConnected ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };

  const result: ClickProbeResult = {
    domMutations: trackerState.domMutations,
    externalDomMutations: trackerState.externalDomMutations,
    selfDomMutations: trackerState.selfDomMutations,
    inputValuesChanged,
    popoverStateChanged,
    detailsOrAriaChanged,
    canvasChanged,
    persistentDomChanged,
    transientSelfOnly,
    preExistingTimerRan: preExistingTimerRanInWindow,
    hasFrameworkHandler: (ctx && ctx.frameworkHandler) || trackerHooks.detectFrameworkHandler(el),
    mutatedExternalSelectors,
    pageNetworkCalls: trackerState.networkCalls.slice(),
    urlChanged,
    meaningfulHashChanged,
    historyCalls: trackerState.historyCalls,
    scrollDelta: Math.round(Math.abs(newScrollY - (ctx ? ctx.oldScrollY : 0))),
    focusShiftedToOther,
    windowOpenCalls: trackerState.windowOpenCalls,
    dialogs: trackerState.dialogs.slice(),
    storageWrites: trackerState.storageWrites,
    clipboardWrites: trackerState.clipboardWrites,
    downloadTriggered:
      trackerState.downloads > 0 ||
      Boolean(el && el.tagName && el.tagName.toLowerCase() === 'a' && el.hasAttribute('download')),
    consoleCalls: trackerState.consoleCalls.slice(),
    visualDelta: visualParts.length > 0,
    visualDeltaDetail: visualParts.join('; '),
    bodyTextLengthBefore: ctx ? ctx.bodyTextLengthBefore : 0,
    bodyTextLengthAfter: (document.body ? document.body.innerText : '').trim().length,
    newHref,
    oldHref,
    targetRect: { x: r.x, y: r.y, width: r.width, height: r.height },
  };

  if (finalize) {
    activeWindow = null;
  }
  return result;
}

/**
 * Lightweight defense-in-depth WebSocket & WebSocketStream cross-origin,
 * destructive-URL, and write-hold guard (for --attach / HTTPS fallback) with clean restore().
 */
export function installWsGuard(
  targetOrigin: string,
  allowWrites: boolean,
  active: boolean,
  allowDestructive = false,
): RattleWsGuardState | null {
  const win = getRattleWindow();
  if (win.__vodrRattleWsGuard && win.__vodrRattleWsGuard.installed) {
    const existing = win.__vodrRattleWsGuard as InternalWsGuardState;
    existing.targetOrigin = targetOrigin;
    existing.allowWrites = allowWrites;
    existing.active = active;
    existing.allowDestructive = Boolean(allowDestructive);
    return existing;
  }

  const globalRec = globalThis as unknown as {
    WebSocket?: typeof WebSocket;
    WebSocketStream?: WebSocketStreamCtor;
  };
  const RealWebSocket = globalRec.WebSocket;
  const RealWebSocketStream =
    typeof globalRec.WebSocketStream === 'function' ? globalRec.WebSocketStream : null;
  if (typeof RealWebSocket !== 'function' && !RealWebSocketStream) return null;

  const wsGuardRestorers: Array<() => void> = [];
  const passiveSockets = new WeakMap<WebSocket, string>();

  const blocked: RattleWsBlockedEntry[] = Array.isArray(win.__vodrRattleWsBlocked)
    ? win.__vodrRattleWsBlocked
    : [];
  win.__vodrRattleWsBlocked = blocked;

  const guardState: InternalWsGuardState = {
    targetOrigin,
    allowWrites,
    active,
    allowDestructive: Boolean(allowDestructive),
    installed: true,
    restore(): void {
      for (let i = wsGuardRestorers.length - 1; i >= 0; i -= 1) {
        const restoreFn = wsGuardRestorers[i];
        if (restoreFn) {
          try {
            restoreFn();
          } catch {
            // ignore
          }
        }
      }
      wsGuardRestorers.length = 0;
      guardState.installed = false;
      try {
        delete win.__vodrRattleWsGuard;
      } catch {
        // ignore
      }
      try {
        delete win.__vodrRattleWsBlocked;
      } catch {
        // ignore
      }
    },
  };
  win.__vodrRattleWsGuard = guardState;

  function recordBlocked(urlStr: string, crossOrigin: boolean, action: 'connect' | 'send'): void {
    if (blocked.length < 100) {
      blocked.push({ url: String(urlStr), crossOrigin: Boolean(crossOrigin), action });
    }
  }

  function classifyWsConnection(
    url: string | URL,
    protoList: readonly string[],
  ): {
    resolvedUrlStr: string;
    isCrossOrigin: boolean;
    isHmrDevSocket: boolean;
    isDestructive: boolean;
  } {
    const rawUrl = String(url);
    const baseHref =
      typeof location !== 'undefined' && location && location.href
        ? location.href
        : guardState.targetOrigin;
    let wsUrl: URL | null = null;
    let isCrossOrigin = true;
    try {
      wsUrl = new URL(rawUrl, baseHref);
      const proto = wsUrl.protocol.toLowerCase();
      const httpProto =
        proto === 'wss:' || proto === 'https:'
          ? 'https:'
          : proto === 'ws:' || proto === 'http:'
            ? 'http:'
            : '';
      if (httpProto) {
        const equivOrigin = new URL(httpProto + '//' + wsUrl.host).origin;
        isCrossOrigin = equivOrigin !== guardState.targetOrigin;
      }
    } catch {
      wsUrl = null;
      isCrossOrigin = true;
    }

    const resolvedUrlStr = wsUrl ? wsUrl.toString() : rawUrl;
    const isKnownHmrPath = Boolean(
      wsUrl &&
        /^\/(?:__vite_hmr|vite(?:\/|$)|_next\/webpack-hmr(?:\/|$)|sockjs-node(?:\/|$)|webpack-dev-server(?:\/|$))/i.test(
          wsUrl.pathname,
        ),
    );
    const isRootWithHmrProto = Boolean(
      wsUrl &&
        (wsUrl.pathname === '/' || wsUrl.pathname === '/ws') &&
        protoList.some((p) => /^(?:vite-hmr|webpack-hmr)$/i.test(p.trim())),
    );
    const isHmrDevSocket = Boolean(wsUrl && !isCrossOrigin && (isKnownHmrPath || isRootWithHmrProto));
    const isDestructive = !guardState.allowDestructive && isDestructiveWsUrl(resolvedUrlStr);
    return { resolvedUrlStr, isCrossOrigin, isHmrDevSocket, isDestructive };
  }

  if (typeof RealWebSocket === 'function') {
    const origProtoSend =
      RealWebSocket.prototype && typeof RealWebSocket.prototype.send === 'function'
        ? RealWebSocket.prototype.send
        : null;

    if (origProtoSend && RealWebSocket.prototype) {
      try {
        Object.defineProperty(RealWebSocket.prototype, 'send', {
          value: function send(this: WebSocket, data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
            if (guardState.active && !guardState.allowWrites && passiveSockets.has(this)) {
              recordBlocked(passiveSockets.get(this) ?? '', false, 'send');
              return;
            }
            return origProtoSend.call(this, data);
          },
          writable: true,
          configurable: true,
        });
        wsGuardRestorers.push(() => {
          try {
            Object.defineProperty(RealWebSocket.prototype, 'send', {
              value: origProtoSend,
              writable: true,
              configurable: true,
            });
          } catch {
            try {
              RealWebSocket.prototype.send = origProtoSend;
            } catch {
              // ignore
            }
          }
        });
      } catch {
        // ignore frozen prototype
      }
    }

    const createInertWebSocket = (urlStr: string, isCrossOrigin: boolean): WebSocket => {
      const listeners = new Map<string, ListenerEntry[]>();
      let _onopen: ((this: WebSocket, ev: Event) => unknown) | null = null;
      let _onmessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null;
      let _onerror: ((this: WebSocket, ev: Event) => unknown) | null = null;
      let _onclose: ((this: WebSocket, ev: CloseEvent) => unknown) | null = null;
      let _binaryType: BinaryType = 'blob';

      const stub = Object.create(RealWebSocket.prototype) as WebSocket;

      function addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void {
        if (
          !listener ||
          (typeof listener !== 'function' && typeof listener.handleEvent !== 'function')
        ) {
          return;
        }
        const key = String(type);
        let list = listeners.get(key);
        if (!list) {
          list = [];
          listeners.set(key, list);
        }
        const once = Boolean(options && typeof options === 'object' && options.once);
        if (!list.some((entry) => entry.listener === listener)) {
          list.push({ listener, once });
        }
      }

      function removeEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
      ): void {
        if (!listener) return;
        const list = listeners.get(String(type));
        if (!list) return;
        const idx = list.findIndex((entry) => entry.listener === listener);
        if (idx !== -1) list.splice(idx, 1);
      }

      function dispatchEvent(ev: Event): boolean {
        if (!ev || typeof ev.type !== 'string') return true;
        const type = ev.type;
        const propHandler =
          type === 'open'
            ? _onopen
            : type === 'message'
              ? _onmessage
              : type === 'error'
                ? _onerror
                : type === 'close'
                  ? _onclose
                  : null;
        if (typeof propHandler === 'function') {
          try {
            (propHandler as (this: WebSocket, ev: Event) => unknown).call(stub, ev);
          } catch {
            // ignore
          }
        }
        const list = listeners.get(type);
        if (list && list.length > 0) {
          const snapshot = list.slice();
          for (const entry of snapshot) {
            if (entry.once) removeEventListener(type, entry.listener);
            try {
              if (typeof entry.listener === 'function') entry.listener.call(stub, ev);
              else if (typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(ev);
            } catch {
              // ignore
            }
          }
        }
        return !ev.defaultPrevented;
      }

      Object.defineProperties(stub, {
        url: { value: urlStr, enumerable: true, configurable: true },
        readyState: { value: 3, enumerable: true, configurable: true },
        bufferedAmount: { value: 0, enumerable: true, configurable: true },
        extensions: { value: '', enumerable: true, configurable: true },
        protocol: { value: '', enumerable: true, configurable: true },
        CONNECTING: { value: 0, enumerable: true },
        OPEN: { value: 1, enumerable: true },
        CLOSING: { value: 2, enumerable: true },
        CLOSED: { value: 3, enumerable: true },
        binaryType: {
          get() {
            return _binaryType;
          },
          set(v: BinaryType) {
            _binaryType = String(v) as BinaryType;
          },
          enumerable: true,
          configurable: true,
        },
        onopen: {
          get() {
            return _onopen;
          },
          set(v: ((this: WebSocket, ev: Event) => unknown) | null) {
            _onopen = typeof v === 'function' ? v : null;
          },
          enumerable: true,
          configurable: true,
        },
        onmessage: {
          get() {
            return _onmessage;
          },
          set(v: ((this: WebSocket, ev: MessageEvent) => unknown) | null) {
            _onmessage = typeof v === 'function' ? v : null;
          },
          enumerable: true,
          configurable: true,
        },
        onerror: {
          get() {
            return _onerror;
          },
          set(v: ((this: WebSocket, ev: Event) => unknown) | null) {
            _onerror = typeof v === 'function' ? v : null;
          },
          enumerable: true,
          configurable: true,
        },
        onclose: {
          get() {
            return _onclose;
          },
          set(v: ((this: WebSocket, ev: CloseEvent) => unknown) | null) {
            _onclose = typeof v === 'function' ? v : null;
          },
          enumerable: true,
          configurable: true,
        },
        addEventListener: { value: addEventListener, enumerable: true, configurable: true },
        removeEventListener: { value: removeEventListener, enumerable: true, configurable: true },
        dispatchEvent: { value: dispatchEvent, enumerable: true, configurable: true },
        close: {
          value: function close(): void {
            // inert no-op
          },
          enumerable: true,
          configurable: true,
        },
        send: {
          value: function send(): void {
            recordBlocked(urlStr, isCrossOrigin, 'send');
          },
          enumerable: true,
          configurable: true,
        },
      });

      untrackedSetTimeout(() => {
        try {
          const ev =
            typeof CloseEvent === 'function'
              ? new CloseEvent('close', {
                  code: 1000,
                  reason: 'Blocked by Vodr Rattle wire guard',
                  wasClean: false,
                })
              : new Event('close');
          dispatchEvent(ev);
        } catch {
          // ignore
        }
      }, 0);

      return stub;
    };

    function GuardedWebSocket(
      this: unknown,
      url: string | URL,
      protocols?: string | string[],
    ): WebSocket {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'WebSocket': Please use the 'new' operator, this DOM object constructor cannot be called as a function.",
        );
      }
      if (!guardState.active) {
        return protocols !== undefined ? new RealWebSocket!(url, protocols) : new RealWebSocket!(url);
      }

      const protoList = Array.isArray(protocols)
        ? protocols.map((p) => String(p))
        : typeof protocols === 'string'
          ? [protocols]
          : [];
      const { resolvedUrlStr, isCrossOrigin, isHmrDevSocket, isDestructive } = classifyWsConnection(
        url,
        protoList,
      );

      if (isCrossOrigin || isDestructive || (!guardState.allowWrites && !isHmrDevSocket)) {
        recordBlocked(resolvedUrlStr, isCrossOrigin, 'connect');
        return createInertWebSocket(resolvedUrlStr, isCrossOrigin);
      }

      const realWs = protocols !== undefined ? new RealWebSocket!(url, protocols) : new RealWebSocket!(url);
      if (isHmrDevSocket && !guardState.allowWrites) {
        passiveSockets.set(realWs, resolvedUrlStr);
        try {
          Object.defineProperty(realWs, 'send', {
            value: function send(): void {
              recordBlocked(resolvedUrlStr, false, 'send');
            },
            writable: true,
            configurable: true,
          });
        } catch {
          // ignore
        }
      }
      return realWs;
    }

    const guardedCtor = GuardedWebSocket as unknown as typeof WebSocket;
    (guardedCtor as unknown as Record<string, unknown>).CONNECTING = 0;
    (guardedCtor as unknown as Record<string, unknown>).OPEN = 1;
    (guardedCtor as unknown as Record<string, unknown>).CLOSING = 2;
    (guardedCtor as unknown as Record<string, unknown>).CLOSED = 3;
    guardedCtor.prototype = RealWebSocket.prototype;

    try {
      Object.defineProperty(globalThis, 'WebSocket', {
        value: guardedCtor,
        writable: true,
        configurable: true,
      });
      wsGuardRestorers.push(() => {
        try {
          Object.defineProperty(globalThis, 'WebSocket', {
            value: RealWebSocket,
            writable: true,
            configurable: true,
          });
        } catch {
          try {
            globalRec.WebSocket = RealWebSocket;
          } catch {
            // ignore
          }
        }
      });
    } catch {
      try {
        globalRec.WebSocket = guardedCtor;
        wsGuardRestorers.push(() => {
          try {
            globalRec.WebSocket = RealWebSocket;
          } catch {
            // ignore
          }
        });
      } catch {
        // host WebSocket frozen/read-only
      }
    }
  }

  if (RealWebSocketStream) {
    const RealWritableStream =
      typeof globalThis.WritableStream === 'function' ? globalThis.WritableStream : null;
    const origOpenedDesc = RealWebSocketStream.prototype
      ? Object.getOwnPropertyDescriptor(RealWebSocketStream.prototype, 'opened') ?? null
      : null;
    const origOpenedGetter =
      origOpenedDesc && typeof origOpenedDesc.get === 'function' ? origOpenedDesc.get : undefined;
    const passiveStreamMap = new WeakMap<object, () => Promise<WebSocketStreamOpenInfo>>();

    // Patch WebSocketStream.prototype.opened getter directly so prototype-descriptor extraction
    // and `delete stream.opened` cannot bypass passive HMR write-dropping (R2-SEC-2).
    if (origOpenedDesc && origOpenedGetter && RealWebSocketStream.prototype) {
      try {
        Object.defineProperty(RealWebSocketStream.prototype, 'opened', {
          get(this: object): Promise<WebSocketStreamOpenInfo> {
            if (guardState.active && !guardState.allowWrites && passiveStreamMap.has(this)) {
              return passiveStreamMap.get(this)!();
            }
            return origOpenedGetter.call(this) as Promise<WebSocketStreamOpenInfo>;
          },
          enumerable: origOpenedDesc.enumerable !== false,
          configurable: true,
        });
        wsGuardRestorers.push(() => {
          try {
            Object.defineProperty(RealWebSocketStream.prototype, 'opened', origOpenedDesc);
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore frozen prototype
      }
    }

    const createDropWritable = (resolvedUrlStr: string): WritableStream<unknown> => {
      if (RealWritableStream) {
        return new RealWritableStream({
          write(): void {
            if (guardState.active && !guardState.allowWrites) {
              recordBlocked(resolvedUrlStr, false, 'send');
            }
          },
        });
      }
      // Never fall back to live conn.writable even if host deleted globalThis.WritableStream (R2-SEC-2)
      return Object.freeze({
        locked: false,
        abort: () => Promise.resolve(),
        close: () => Promise.resolve(),
        getWriter: () =>
          Object.freeze({
            closed: Promise.resolve(),
            desiredSize: 1,
            ready: Promise.resolve(),
            abort: () => Promise.resolve(),
            close: () => Promise.resolve(),
            releaseLock: () => {},
            write: () => {
              if (guardState.active && !guardState.allowWrites) {
                recordBlocked(resolvedUrlStr, false, 'send');
              }
              return Promise.resolve();
            },
          }),
      }) as unknown as WritableStream<unknown>;
    };

    function GuardedWebSocketStream(
      this: unknown,
      url: string | URL,
      options?: WebSocketStreamOptionsLike,
    ): WebSocketStreamLike {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'WebSocketStream': Please use the 'new' operator, this DOM object constructor cannot be called as a function.",
        );
      }
      if (!guardState.active) {
        return options !== undefined
          ? new RealWebSocketStream!(url, options)
          : new RealWebSocketStream!(url);
      }

      let protoList: string[] = [];
      if (options && typeof options === 'object' && options.protocols !== undefined && options.protocols !== null) {
        if (Array.isArray(options.protocols)) {
          protoList = options.protocols.map((p) => String(p));
        } else if (typeof options.protocols === 'string') {
          protoList = [options.protocols];
        } else if (typeof (options.protocols as Iterable<string>)[Symbol.iterator] === 'function') {
          try {
            protoList = Array.from(options.protocols, (p) => String(p));
          } catch {
            protoList = [];
          }
        }
      }

      const { resolvedUrlStr, isCrossOrigin, isHmrDevSocket, isDestructive } = classifyWsConnection(
        url,
        protoList,
      );

      if (isCrossOrigin || isDestructive || (!guardState.allowWrites && !isHmrDevSocket)) {
        recordBlocked(resolvedUrlStr, isCrossOrigin, 'connect');
        const reason = isCrossOrigin
          ? `Blocked cross-origin WebSocketStream to ${resolvedUrlStr}`
          : isDestructive
            ? `Blocked destructive WebSocketStream to ${resolvedUrlStr}`
            : `Held read-only WebSocketStream to ${resolvedUrlStr}`;
        if (typeof DOMException === 'function') {
          throw new DOMException(reason, 'SecurityError');
        }
        throw new TypeError(reason);
      }

      const realStream =
        options !== undefined
          ? new RealWebSocketStream!(url, options)
          : new RealWebSocketStream!(url);

      if (isHmrDevSocket && !guardState.allowWrites) {
        const fallbackOpened = typeof origOpenedGetter === 'function' ? null : realStream.opened;
        let cachedWrappedOpened: Promise<WebSocketStreamOpenInfo> | null = null;
        const getWrappedOpened = (): Promise<WebSocketStreamOpenInfo> => {
          if (!cachedWrappedOpened) {
            const rawOpened =
              typeof origOpenedGetter === 'function'
                ? (origOpenedGetter.call(realStream) as Promise<WebSocketStreamOpenInfo>)
                : (fallbackOpened as Promise<WebSocketStreamOpenInfo>);
            cachedWrappedOpened = Promise.resolve(rawOpened).then((conn) => ({
              ...conn,
              readable: conn.readable,
              writable: createDropWritable(resolvedUrlStr),
              extensions: conn.extensions,
              protocol: conn.protocol,
            }));
          }
          return cachedWrappedOpened;
        };

        passiveStreamMap.set(realStream as unknown as object, getWrappedOpened);
        try {
          Object.defineProperty(realStream, 'opened', {
            get: getWrappedOpened,
            enumerable: true,
            configurable: false,
          });
          return realStream;
        } catch {
          return new Proxy(realStream, {
            get(target, prop, receiver): unknown {
              if (prop === 'opened') return getWrappedOpened();
              const val = Reflect.get(target, prop, receiver);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
      }

      return realStream;
    }

    const guardedStreamCtor = GuardedWebSocketStream as unknown as WebSocketStreamCtor;
    guardedStreamCtor.prototype = RealWebSocketStream.prototype;

    try {
      Object.defineProperty(globalThis, 'WebSocketStream', {
        value: guardedStreamCtor,
        writable: true,
        configurable: true,
      });
      wsGuardRestorers.push(() => {
        try {
          Object.defineProperty(globalThis, 'WebSocketStream', {
            value: RealWebSocketStream,
            writable: true,
            configurable: true,
          });
        } catch {
          try {
            globalRec.WebSocketStream = RealWebSocketStream;
          } catch {
            // ignore
          }
        }
      });
    } catch {
      try {
        globalRec.WebSocketStream = guardedStreamCtor;
        wsGuardRestorers.push(() => {
          try {
            globalRec.WebSocketStream = RealWebSocketStream;
          } catch {
            // ignore
          }
        });
      } catch {
        // host WebSocketStream frozen/read-only
      }
    }
  }

  return guardState;
}

function teardownAll(): void {
  if (trackerState.observer) {
    try {
      trackerState.observer.disconnect();
    } catch {
      // ignore
    }
    trackerState.observer = null;
    trackerState.observerAttached = false;
  }
  for (const sObs of trackerState.shadowObservers) {
    try {
      sObs.disconnect();
    } catch {
      // ignore
    }
  }
  trackerState.shadowObservers = [];
  trackerState.observedRoots = new WeakSet<ShadowRoot>();
  trackerState.samplingIdle = false;
  trackerState.idleNoisyNodes.clear();
  trackerState.idleNoisyElements.clear();
  trackerState.quietWatchEls.clear();
  trackerState.quietWatchHits.clear();
  trackerState.quietWatchClearedExternal = false;
  trackerState.mutatedExternalEls.clear();
  activeWindow = null;
  asyncTracker.reset();

  for (let i = trackerRestorers.length - 1; i >= 0; i -= 1) {
    const fn = trackerRestorers[i];
    if (fn) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }
  trackerRestorers.length = 0;
  trackerInstalled = false;

  const win = getRattleWindow();
  if (win.__vodrRattleWsGuard && typeof win.__vodrRattleWsGuard.restore === 'function') {
    try {
      win.__vodrRattleWsGuard.restore();
    } catch {
      // ignore
    }
  }

  try {
    trackerHooks.destroyOverlay();
  } catch {
    // ignore
  }

  try {
    const hoverEmu = document.getElementById('__vodr-rattle-hover-emu');
    if (hoverEmu) hoverEmu.remove();
  } catch {
    // ignore
  }

  try {
    walkComposed(document.documentElement || document, (el) => {
      const attrNames: string[] = [];
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith('data-vodr-rattle-')) {
          attrNames.push(attr.name);
        }
      }
      for (const name of attrNames) {
        el.removeAttribute(name);
      }
    });
  } catch {
    // ignore
  }

  const globalsToDelete: ReadonlyArray<keyof typeof win> = [
    '__rattle',
    '__vodrRattleProbe',
    '__vodrRattleSourceMap',
    '__vodrRattleOverlay',
    '__vodrRattleWsGuard',
    '__vodrRattleWsBlocked',
    '__vodrRattleDocToken',
    '__vodrRattleIdSeq',
  ];
  for (const key of globalsToDelete) {
    try {
      delete win[key];
    } catch {
      // ignore
    }
  }
  windowStartedAt = 0;
  preExistingTimerRanInWindow = false;
  insidePreExistingTimerDepth = 0;
}

export function installTracker(): RattleProbeApi {
  const win = getRattleWindow();
  if (win.__vodrRattleProbe && trackerInstalled) {
    return win.__vodrRattleProbe;
  }

  trackerInstalled = true;

  // Observe dynamically attached open shadow roots immediately
  if (typeof Element !== 'undefined' && typeof Element.prototype.attachShadow === 'function') {
    const origAttachShadow = Element.prototype.attachShadow;
    try {
      Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit): ShadowRoot {
        const sr = origAttachShadow.call(this, init);
        if (init && init.mode === 'open' && !isOverlayNode(this) && trackerState.observerAttached) {
          observeShadowRoot(sr);
        }
        return sr;
      };
      trackerRestorers.push(() => {
        try {
          Element.prototype.attachShadow = origAttachShadow;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  try {
    if (document.documentElement) {
      ensureObserver();
    } else {
      document.addEventListener('DOMContentLoaded', ensureObserver, { once: true });
    }
  } catch {
    // ignore observer setup errors
  }

  // Active Async-Handle Tracker: setTimeout (delays <= 2500ms) & clearTimeout
  if (typeof window.setTimeout === 'function') {
    const rawSetTimeout = window.setTimeout;
    const rawSetTimeoutTyped = rawSetTimeout as unknown as BrowserSetTimeoutFn;
    rawSetTimeoutRef = rawSetTimeoutTyped;

    const patchedSetTimeout = function (
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ): number {
      if (typeof handler !== 'function') {
        return rawSetTimeoutTyped.call(window, handler, timeout, ...args);
      }
      const rawDelay = timeout === undefined ? 0 : Number(timeout);
      const normalizedMs = Number.isNaN(rawDelay) ? 0 : rawDelay;
      const scheduledAt = Date.now();
      const inheritedPreExisting = insidePreExistingTimerDepth > 0;
      const trackForAsync = !inheritedPreExisting && normalizedMs <= MAX_TRACKED_TIMER_DELAY_MS;
      const trackForInitialLoad =
        !hasEverOpenedClickWindow &&
        activeWindow === null &&
        !inheritedPreExisting &&
        normalizedMs > 0 &&
        normalizedMs <= MAX_INITIAL_LOAD_TIMER_DELAY_MS;
      let timerId = 0;
      let completed = false;
      const wrapped = (...callArgs: unknown[]): void => {
        completed = true;
        if (trackForAsync) activeTimers.delete(timerId);
        if (trackForInitialLoad) initialLoadTimers.delete(timerId);
        const isPreExisting =
          inheritedPreExisting || (activeWindow !== null && scheduledAt < windowStartedAt);
        if (isPreExisting && activeWindow !== null) {
          preExistingTimerRanInWindow = true;
        }
        if (isPreExisting) insidePreExistingTimerDepth += 1;
        try {
          (handler as (...a: unknown[]) => unknown)(...callArgs);
        } finally {
          if (isPreExisting) insidePreExistingTimerDepth -= 1;
        }
      };
      timerId = rawSetTimeoutTyped.call(window, wrapped, timeout, ...args);
      if (!completed && trackForAsync) {
        activeTimers.add(timerId);
        lastAsyncScheduledAt = Date.now();
      }
      if (!completed && trackForInitialLoad) {
        initialLoadTimers.add(timerId);
      }
      return timerId;
    } as unknown as typeof window.setTimeout;

    try {
      window.setTimeout = patchedSetTimeout;
      trackerRestorers.push(() => {
        try {
          window.setTimeout = rawSetTimeout;
          rawSetTimeoutRef = rawSetTimeoutTyped;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  // Track pre-existing setInterval callbacks so slow non-DOM periodic timers (>= 320ms)
  // never mask unwired dead buttons in V8CoverageOracle (R3-ACC-1)
  if (typeof window.setInterval === 'function') {
    const rawSetInterval = window.setInterval;
    const rawSetIntervalTyped = rawSetInterval as unknown as BrowserSetTimeoutFn;
    const patchedSetInterval = function (
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ): number {
      if (typeof handler !== 'function') {
        return rawSetIntervalTyped.call(window, handler, timeout, ...args);
      }
      const scheduledAt = Date.now();
      const wrapped = (...callArgs: unknown[]): void => {
        const isPreExisting = activeWindow !== null && scheduledAt < windowStartedAt;
        if (isPreExisting) {
          preExistingTimerRanInWindow = true;
          insidePreExistingTimerDepth += 1;
        }
        try {
          (handler as (...a: unknown[]) => unknown)(...callArgs);
        } finally {
          if (isPreExisting) insidePreExistingTimerDepth -= 1;
        }
      };
      return rawSetIntervalTyped.call(window, wrapped, timeout, ...args);
    } as unknown as typeof window.setInterval;

    try {
      window.setInterval = patchedSetInterval;
      trackerRestorers.push(() => {
        try {
          window.setInterval = rawSetInterval;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  if (typeof window.clearTimeout === 'function') {
    const rawClearTimeout = window.clearTimeout;
    const rawClearTimeoutTyped = rawClearTimeout as unknown as BrowserClearTimeoutFn;
    const patchedClearTimeout = function (id?: number): void {
      if (id !== undefined && id !== null) {
        const numId = Number(id);
        if (Number.isFinite(numId)) {
          activeTimers.delete(numId);
          initialLoadTimers.delete(numId);
        }
      }
      return rawClearTimeoutTyped.call(window, id);
    } as unknown as typeof window.clearTimeout;

    try {
      window.clearTimeout = patchedClearTimeout;
      trackerRestorers.push(() => {
        try {
          window.clearTimeout = rawClearTimeout;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  // Active Async-Handle Tracker: requestAnimationFrame & cancelAnimationFrame
  if (typeof window.requestAnimationFrame === 'function') {
    const rawRaf = window.requestAnimationFrame;
    try {
      window.requestAnimationFrame = function (callback: FrameRequestCallback): number {
        if (typeof callback !== 'function') {
          return rawRaf.call(window, callback);
        }
        let rafId = 0;
        let completed = false;
        const wrapped: FrameRequestCallback = (ts: number) => {
          completed = true;
          activeRafs.delete(rafId);
          return callback(ts);
        };
        rafId = rawRaf.call(window, wrapped);
        if (!completed) {
          activeRafs.add(rafId);
          lastAsyncScheduledAt = Date.now();
        }
        return rafId;
      };
      trackerRestorers.push(() => {
        try {
          window.requestAnimationFrame = rawRaf;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  if (typeof window.cancelAnimationFrame === 'function') {
    const rawCancelRaf = window.cancelAnimationFrame;
    try {
      window.cancelAnimationFrame = function (handle: number): void {
        activeRafs.delete(handle);
        return rawCancelRaf.call(window, handle);
      };
      trackerRestorers.push(() => {
        try {
          window.cancelAnimationFrame = rawCancelRaf;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  // Channel 2 + Async-Handle Tracker: fetch / XHR / sendBeacon
  if (typeof window.fetch === 'function') {
    const rawFetch = window.fetch;
    const origFetch = rawFetch.bind(window);
    try {
      window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        try {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : (input && input.url) || '';
          const method =
            (init && init.method) ||
            (input && typeof input === 'object' && 'method' in input ? input.method : '') ||
            'GET';
          trackerState.networkCalls.push({
            method: String(method).toUpperCase(),
            url: String(url),
            ts: Date.now(),
          });
        } catch {
          // ignore
        }
        pendingFetchesCount += 1;
        lastAsyncScheduledAt = Date.now();
        let settled = false;
        const done = (): void => {
          if (!settled) {
            settled = true;
            pendingFetchesCount = Math.max(0, pendingFetchesCount - 1);
          }
        };
        let promise: Promise<Response>;
        try {
          promise = origFetch(input, init);
        } catch (err) {
          done();
          throw err;
        }
        if (promise && typeof promise.then === 'function') {
          return promise.then(
            (res) => {
              done();
              return res;
            },
            (err) => {
              done();
              throw err;
            },
          );
        }
        done();
        return promise;
      };
      trackerRestorers.push(() => {
        try {
          window.fetch = rawFetch;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    if (typeof XMLHttpRequest.prototype.open === 'function') {
      const origOpen = XMLHttpRequest.prototype.open;
      try {
        XMLHttpRequest.prototype.open = function (
          this: TrackedXhr,
          method: string,
          url: string | URL,
          ...rest: unknown[]
        ): void {
          this.__rattleMethod = String(method || 'GET').toUpperCase();
          this.__rattleUrl = String(url || '');
          return (origOpen as unknown as (...a: unknown[]) => void).apply(this, [method, url, ...rest]);
        };
        trackerRestorers.push(() => {
          try {
            XMLHttpRequest.prototype.open = origOpen;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }

    if (typeof XMLHttpRequest.prototype.send === 'function') {
      const origSend = XMLHttpRequest.prototype.send;
      try {
        XMLHttpRequest.prototype.send = function (
          this: TrackedXhr,
          body?: Document | XMLHttpRequestBodyInit | null,
        ): void {
          try {
            trackerState.networkCalls.push({
              method: this.__rattleMethod || 'GET',
              url: this.__rattleUrl || '',
              ts: Date.now(),
            });
          } catch {
            // ignore
          }
          const xhr = this;
          activeXhrs.add(xhr);
          lastAsyncScheduledAt = Date.now();
          const cleanup = (): void => {
            activeXhrs.delete(xhr);
            xhr.removeEventListener('loadend', cleanup);
            xhr.removeEventListener('abort', cleanup);
            xhr.removeEventListener('error', cleanup);
            xhr.removeEventListener('timeout', cleanup);
          };
          xhr.addEventListener('loadend', cleanup);
          xhr.addEventListener('abort', cleanup);
          xhr.addEventListener('error', cleanup);
          xhr.addEventListener('timeout', cleanup);
          try {
            origSend.call(this, body);
          } catch (err) {
            cleanup();
            throw err;
          }
          if (xhr.readyState === 4) {
            cleanup();
          }
        };
        trackerRestorers.push(() => {
          try {
            XMLHttpRequest.prototype.send = origSend;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }
  }

  if (typeof navigator !== 'undefined' && navigator && typeof navigator.sendBeacon === 'function') {
    const rawBeacon = navigator.sendBeacon;
    const origBeacon = rawBeacon.bind(navigator);
    try {
      navigator.sendBeacon = function (url: string | URL, data?: BodyInit | null): boolean {
        try {
          trackerState.networkCalls.push({
            method: 'BEACON',
            url: String(url),
            ts: Date.now(),
          });
        } catch {
          // ignore
        }
        return origBeacon(url, data);
      };
      trackerRestorers.push(() => {
        try {
          navigator.sendBeacon = rawBeacon;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  // Channel 3: History & window.open
  if (window.history) {
    if (typeof window.history.pushState === 'function') {
      const rawPush = window.history.pushState;
      const origPush = rawPush.bind(window.history);
      try {
        window.history.pushState = function (
          data: unknown,
          unused: string,
          url?: string | URL | null,
        ): void {
          trackerState.historyCalls += 1;
          return origPush(data, unused, url);
        };
        trackerRestorers.push(() => {
          try {
            window.history.pushState = rawPush;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }
    if (typeof window.history.replaceState === 'function') {
      const rawReplace = window.history.replaceState;
      const origReplace = rawReplace.bind(window.history);
      try {
        window.history.replaceState = function (
          data: unknown,
          unused: string,
          url?: string | URL | null,
        ): void {
          trackerState.historyCalls += 1;
          return origReplace(data, unused, url);
        };
        trackerRestorers.push(() => {
          try {
            window.history.replaceState = rawReplace;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }
  }

  try {
    const origWindowOpen = window.open;
    window.open = function (): Window | null {
      trackerState.windowOpenCalls += 1;
      return null;
    };
    trackerRestorers.push(() => {
      try {
        window.open = origWindowOpen;
      } catch {
        // ignore
      }
    });
  } catch {
    // host global frozen/read-only
  }

  // Channel 4: Dialog / Stub Trap (non-blocking)
  try {
    const origAlert = window.alert;
    window.alert = function (msg?: unknown): void {
      const rec: PageDialogCall = {
        type: 'alert',
        message: msg === undefined ? '' : String(msg),
        ts: Date.now(),
      };
      trackerState.dialogs.push(rec);
      trackerState.allDialogs.push(rec);
    };
    trackerRestorers.push(() => {
      try {
        window.alert = origAlert;
      } catch {
        // ignore
      }
    });
  } catch {
    // host global frozen/read-only
  }

  try {
    const origConfirm = window.confirm;
    window.confirm = function (msg?: string): boolean {
      const rec: PageDialogCall = {
        type: 'confirm',
        message: msg === undefined ? '' : String(msg),
        ts: Date.now(),
      };
      trackerState.dialogs.push(rec);
      trackerState.allDialogs.push(rec);
      return false;
    };
    trackerRestorers.push(() => {
      try {
        window.confirm = origConfirm;
      } catch {
        // ignore
      }
    });
  } catch {
    // host global frozen/read-only
  }

  try {
    const origPrompt = window.prompt;
    window.prompt = function (msg?: string): string | null {
      const rec: PageDialogCall = {
        type: 'prompt',
        message: msg === undefined ? '' : String(msg),
        ts: Date.now(),
      };
      trackerState.dialogs.push(rec);
      trackerState.allDialogs.push(rec);
      return null;
    };
    trackerRestorers.push(() => {
      try {
        window.prompt = origPrompt;
      } catch {
        // ignore
      }
    });
  } catch {
    // host global frozen/read-only
  }

  // Channel 5: Storage & Clipboard
  if (typeof Storage !== 'undefined' && Storage.prototype) {
    if (typeof Storage.prototype.setItem === 'function') {
      const origSet = Storage.prototype.setItem;
      try {
        Storage.prototype.setItem = function (this: Storage, key: string, value: string): void {
          trackerState.storageWrites += 1;
          return origSet.call(this, key, value);
        };
        trackerRestorers.push(() => {
          try {
            Storage.prototype.setItem = origSet;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }
    if (typeof Storage.prototype.removeItem === 'function') {
      const origRem = Storage.prototype.removeItem;
      try {
        Storage.prototype.removeItem = function (this: Storage, key: string): void {
          trackerState.storageWrites += 1;
          return origRem.call(this, key);
        };
        trackerRestorers.push(() => {
          try {
            Storage.prototype.removeItem = origRem;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }
    if (typeof Storage.prototype.clear === 'function') {
      const origClr = Storage.prototype.clear;
      try {
        Storage.prototype.clear = function (this: Storage): void {
          trackerState.storageWrites += 1;
          return origClr.call(this);
        };
        trackerRestorers.push(() => {
          try {
            Storage.prototype.clear = origClr;
          } catch {
            // ignore
          }
        });
      } catch {
        // host global frozen/read-only
      }
    }
  }

  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      const rawWrite = navigator.clipboard.writeText;
      const origWrite = rawWrite.bind(navigator.clipboard);
      navigator.clipboard.writeText = function (text: string): Promise<void> {
        trackerState.clipboardWrites += 1;
        try {
          return origWrite(text);
        } catch {
          return Promise.resolve();
        }
      };
      trackerRestorers.push(() => {
        try {
          navigator.clipboard.writeText = rawWrite;
        } catch {
          // ignore
        }
      });
    }
  } catch {
    // host global frozen/read-only
  }

  try {
    if (
      typeof HTMLAnchorElement !== 'undefined' &&
      HTMLAnchorElement.prototype &&
      typeof HTMLAnchorElement.prototype.click === 'function'
    ) {
      const rawAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
        try {
          const hrefAttr = this.getAttribute('href') || '';
          if (this.hasAttribute('download') || /^blob:/i.test(hrefAttr)) {
            trackerState.downloads += 1;
          }
        } catch {
          // ignore
        }
        return rawAnchorClick.call(this);
      };
      trackerRestorers.push(() => {
        try {
          HTMLAnchorElement.prototype.click = rawAnchorClick;
        } catch {
          // ignore
        }
      });
    }
  } catch {
    // host global frozen/read-only
  }

  // Track direct addEventListener / removeEventListener registrations for non-CDP browsers (Firefox/Safari)
  if (typeof EventTarget !== 'undefined' && EventTarget.prototype) {
    try {
      const rawAdd = EventTarget.prototype.addEventListener;
      const rawRemove = EventTarget.prototype.removeEventListener;
      EventTarget.prototype.addEventListener = function (
        this: EventTarget,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void {
        if (
          listener &&
          (type === 'click' ||
            type === 'mouseup' ||
            type === 'pointerup' ||
            type === 'submit' ||
            type === 'keydown' ||
            type === 'keyup' ||
            type === 'keypress')
        ) {
          let byType = registeredListeners.get(this);
          if (!byType) {
            byType = new Map();
            registeredListeners.set(this, byType);
          }
          let set = byType.get(type);
          if (!set) {
            set = new Set();
            byType.set(type, set);
          }
          set.add(listener);
        }
        return rawAdd.call(this, type, listener, options);
      };
      EventTarget.prototype.removeEventListener = function (
        this: EventTarget,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ): void {
        if (listener) {
          registeredListeners.get(this)?.get(type)?.delete(listener);
        }
        return rawRemove.call(this, type, listener, options);
      };
      trackerRestorers.push(() => {
        try {
          EventTarget.prototype.addEventListener = rawAdd;
          EventTarget.prototype.removeEventListener = rawRemove;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  // Runtime error & unhandled rejection capture (powers Safari & fallback exception reporting)
  try {
    const onWinError = (ev: ErrorEvent): void => {
      const msg = ev.message || (ev.error && ev.error.message) || 'Uncaught error';
      const stack = ev.error && typeof ev.error.stack === 'string' ? ev.error.stack : undefined;
      runtimeTelemetryExceptions.push({ message: String(msg), ...(stack ? { stack } : {}), ts: Date.now() });
    };
    const onRejection = (ev: PromiseRejectionEvent): void => {
      const reason = ev.reason;
      const msg =
        reason instanceof Error
          ? reason.message || reason.name
          : typeof reason === 'string'
            ? reason
            : 'Unhandled promise rejection';
      const stack = reason instanceof Error && typeof reason.stack === 'string' ? reason.stack : undefined;
      runtimeTelemetryExceptions.push({ message: String(msg), ...(stack ? { stack } : {}), ts: Date.now() });
    };
    window.addEventListener('error', onWinError);
    window.addEventListener('unhandledrejection', onRejection);
    trackerRestorers.push(() => {
      try {
        window.removeEventListener('error', onWinError);
        window.removeEventListener('unhandledrejection', onRejection);
      } catch {
        // ignore
      }
    });
  } catch {
    // ignore
  }

  // Channel 6: Console Stub Trap + error/warn capture for hydration mismatch detection
  const consoleLevels: ReadonlyArray<'log' | 'warn' | 'info' | 'debug' | 'error'> = [
    'log',
    'warn',
    'info',
    'debug',
    'error',
  ];
  for (const level of consoleLevels) {
    try {
      const rawFn = console[level];
      if (typeof rawFn !== 'function') continue;
      const orig = rawFn.bind(console);
      console[level] = function (...args: unknown[]): void {
        try {
          const text = args
            .map((a) => {
              if (typeof a === 'string') return a;
              try {
                return JSON.stringify(a);
              } catch {
                return String(a);
              }
            })
            .join(' ')
            .slice(0, 600);
          if (level === 'error' || level === 'warn') {
            runtimeTelemetryConsoleErrors.push({ level, text, ts: Date.now() });
          }
          if (level !== 'error') {
            trackerState.consoleCalls.push({ level, text: text.slice(0, 300), ts: Date.now() });
          }
        } catch {
          // ignore
        }
        return orig(...args);
      };
      trackerRestorers.push(() => {
        try {
          console[level] = rawFn;
        } catch {
          // ignore
        }
      });
    } catch {
      // host global frozen/read-only
    }
  }

  const probeApi: RattleProbeApi = {
    ensureObserver,
    observeOpenShadowRoots,
    beginIdleSample(): void {
      ensureObserver();
      observeOpenShadowRoots();
      trackerState.samplingIdle = true;
    },
    endIdleSample(): string[] {
      trackerState.samplingIdle = false;
      return Array.from(trackerState.idleNoisyElements)
        .filter((el) => el && el.isConnected)
        .map((el) => buildStableSelector(el));
    },
    sampleIdleNoise(durationMs = 200): Promise<string[]> {
      probeApi.beginIdleSample();
      return new Promise<string[]>((resolve) => {
        untrackedSetTimeout(() => {
          resolve(probeApi.endIdleSample());
        }, Math.max(0, durationMs));
      });
    },
    markNoisySelectors(selectors: readonly string[] | null | undefined): number {
      for (const sel of selectors || []) {
        try {
          if (typeof sel === 'string' && sel.includes('>>>')) {
            const deepEl = querySelectorDeep(sel);
            if (deepEl) trackerState.idleNoisyElements.add(deepEl);
          } else {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              trackerState.idleNoisyElements.add(el);
            }
          }
        } catch {
          // ignore malformed selector
        }
      }
      return trackerState.idleNoisyElements.size;
    },
    beginQuietWatch(selectors: readonly string[] | null | undefined): number {
      ensureObserver();
      observeOpenShadowRoots();
      trackerState.quietWatchEls.clear();
      trackerState.quietWatchHits.clear();
      for (const sel of selectors || []) {
        try {
          const el =
            typeof sel === 'string' && sel.includes('>>>')
              ? querySelectorDeep(sel)
              : document.querySelector(sel);
          if (el) trackerState.quietWatchEls.add(el);
        } catch {
          // ignore
        }
      }
      return trackerState.quietWatchEls.size;
    },
    endQuietWatch(): QuietWatchResult {
      const hitCount = trackerState.quietWatchHits.size;
      const total = trackerState.quietWatchEls.size;
      const selectors: string[] = [];
      for (const el of trackerState.quietWatchHits) {
        trackerState.idleNoisyElements.add(el);
        trackerState.mutatedExternalEls.delete(el);
        if (el && el.isConnected) {
          selectors.push(buildStableSelector(el));
        }
      }
      for (const mutatedEl of Array.from(trackerState.mutatedExternalEls)) {
        if (!mutatedEl || !mutatedEl.isConnected || isIdleNoisyNode(mutatedEl)) {
          trackerState.mutatedExternalEls.delete(mutatedEl);
        }
      }
      if (hitCount > 0 && hitCount >= total) {
        trackerState.quietWatchClearedExternal = true;
        if (trackerState.mutatedExternalEls.size === 0) {
          trackerState.externalDomMutations = 0;
          trackerState.domMutations = trackerState.selfDomMutations;
        }
      }
      trackerState.quietWatchEls.clear();
      trackerState.quietWatchHits.clear();
      return { hitCount, total, selectors };
    },
    beginWindow(rattleId: string, fallbackSelector?: string): void {
      ensureObserver();
      observeOpenShadowRoots();
      hasEverOpenedClickWindow = true;
      const el = resolveDeepElement('data-vodr-rattle-id', rattleId, fallbackSelector);
      windowStartedAt = Date.now();
      preExistingTimerRanInWindow = false;
      trackerState.domMutations = 0;
      trackerState.externalDomMutations = 0;
      trackerState.selfDomMutations = 0;
      trackerState.rippleMutations = 0;
      trackerState.quietWatchClearedExternal = false;
      trackerState.mutatedExternalEls.clear();
      trackerState.networkCalls = [];
      trackerState.historyCalls = 0;
      trackerState.windowOpenCalls = 0;
      trackerState.dialogs = [];
      trackerState.storageWrites = 0;
      trackerState.clipboardWrites = 0;
      trackerState.downloads = 0;
      trackerState.consoleCalls = [];

      activeWindow = {
        rattleId,
        fallbackSelector: fallbackSelector || '',
        el,
        frameworkHandler: trackerHooks.detectFrameworkHandler(el),
        beforeState: trackerHooks.snapshotAppState(el),
        oldHref: location.href,
        oldHash: location.hash,
        oldScrollY: window.scrollY,
        oldScrollHeight: document.documentElement.scrollHeight,
        oldActiveEl: getDeepActiveElement(),
        bodyTextLengthBefore: (document.body ? document.body.innerText : '').trim().length,
        selfSnap: snapshotElementVisual(el),
        parentSnap: el ? snapshotElementVisual(el.parentElement) : null,
        nextSnap: el ? snapshotElementVisual(el.nextElementSibling) : null,
      };
    },
    checkWindow(): ClickProbeResult {
      return evaluateWindow(false);
    },
    endWindow(): ClickProbeResult {
      return evaluateWindow(true);
    },
    getBodyTextSnapshot(): string {
      return (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim();
    },
    getErrorUiSnapshot(): ErrorUiSnapshot {
      const alertSel =
        '[role="alert"], [aria-live="assertive"], [aria-live="polite"], .error, .toast, .alert, [data-error]';
      const alerts: string[] = [];
      walkComposed(document.documentElement || document, (el) => {
        if (!el.matches || !el.matches(alertSel)) return;
        if (isOverlayNode(el)) return;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (cs.display === 'none' || cs.visibility === 'hidden' || r.width <= 0 || r.height <= 0) {
          return;
        }
        const txt = ((el as Partial<HTMLElement>).innerText || el.textContent || '').trim();
        if (txt) alerts.push(txt);
      });
      return {
        alerts,
        bodyText: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim(),
      };
    },
    asyncTracker,
    getAsyncStatus(): AsyncTrackerSnapshot {
      return asyncTracker.snapshot();
    },
    teardown: teardownAll,
  };

  try {
    Object.defineProperty(win, '__vodrRattleProbe', {
      value: probeApi,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch {
    // ignore if non-configurable
  }

  return probeApi;
}
