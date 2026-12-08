import net from 'node:net';
import { urlsMatchExactRoute } from './browser.js';
import { sleep } from './cdp.js';
import {
  type CdpIsolationController,
  type TabCdpAdapter,
  type TabTraceSink,
} from './cdp-isolation.js';
import { classifyClickCoverage, V8CoverageOracle } from './coverage-oracle.js';
import {
  ALERT_STUB_REGEX,
  CONSOLE_STUB_REGEX,
  ERROR_UI_REGEX,
  GREMLIN_EXTRA_PAYLOADS,
  HOSTILE_PAYLOADS,
  detectHydrationMismatchText,
  type BrokenAssetHit,
  type ClickProbeResult,
  type DiscoveredControl,
  type DiscoveredForm,
  type DiscoveredRoute,
  type KeyboardA11yInspection,
  type LayoutXrayBundle,
  type LiveElementSnapshot,
  type LivePreClickInspection,
  type LocalhostLeakHit,
  type ModalDismissCandidate,
  type ModalDismissInspection,
  type ModalXrayHit,
  type PreconditionResult,
  type Soft404CheckResult,
} from './detectors.js';
import {
  checkDestructiveControl,
  isAnalyticsOrTelemetryEndpoint,
  isCurrentPageNavLink,
  isLocalhostUrl,
  isWithinAllowedOrigin,
} from './guards.js';
import type { Prng } from './prng.js';
import { getRuntimeBundleSource } from './runtime-loader.js';
import type { TraceEventInput } from './trace.js';
import type {
  BlockedControl,
  BoundingBox,
  ControlDispositionStatus,
  FindingKind,
  JsCoverageSummary,
  RattleOptions,
  SkippedControl,
  ViewportSpec,
} from './types.js';

export interface TrackedRequest {
  requestId: string;
  method: string;
  url: string;
  resourceType: string;
  frameId?: string;
  loaderId?: string;
  documentOrigin?: string;
  ts: number;
}

export interface TrackedResponse {
  requestId: string;
  method: string;
  url: string;
  status: number;
  mimeType: string;
  resourceType: string;
  frameId?: string;
  loaderId?: string;
  documentOrigin?: string;
  ts: number;
  handledForSwallow?: boolean;
}

export interface TrackedException {
  message: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: string;
  origin?: string;
  frameId?: string;
  loaderId?: string;
  ts: number;
}

export interface TrackedHydrationWarning {
  label: string;
  message: string;
  origin?: string;
  frameId?: string;
  loaderId?: string;
  ts: number;
}

export interface FailedAssetEntry {
  url: string;
  resourceType: string;
  errorText: string;
  frameId?: string;
  loaderId?: string;
  documentOrigin?: string;
  ts: number;
}

export interface EmptyApiCandidate {
  requestId: string;
  url: string;
  method: string;
  status: number;
  frameId?: string;
  loaderId?: string;
  documentOrigin?: string;
  ts: number;
}

export interface CdpFrameTreeNode {
  frame: {
    id: string;
    loaderId?: string;
    url?: string;
    parentId?: string;
  };
  childFrames?: CdpFrameTreeNode[];
}

export interface RecheckRouteFilter {
  controlSelectors: Set<string>;
  formSelectors: Set<string>;
  doubleClickSelectors: Set<string>;
  layoutViewports: Set<string>;
  checkForms: boolean;
  checkDoubleClicks: boolean;
  checkLayout: boolean;
}

export interface RouteRunSpec {
  routeUrl: string;
  /** Canonical route label emitted on TraceEvents (e.g. `/billing`). */
  routeLabel: string;
  routeBudgetMs: number;
  initialDocResp?: TrackedResponse;
  recheckFilter?: RecheckRouteFilter;
}

export interface RouteAuditResult {
  controlsDiscovered: number;
  clicksExecuted: number;
  formsFuzzed: number;
  blockedCount: number;
  hadInitialHttpError: boolean;
  hadRouteSoft404: boolean;
  durationMs: number;
}

interface ErrorUiSnapshot {
  alerts: string[];
  bodyText: string;
}

interface AsyncTrackerSnapshot {
  pendingTimers: number;
  initialPendingTimers?: number;
  pendingFetches: number;
  pendingXhrs: number;
  pendingRafs: number;
  totalPending: number;
  lastScheduledAt: number;
}

interface HoverTriggerInfo {
  hoverId: string;
  selector: string;
  cx: number;
  cy: number;
  hasTabIndex: boolean;
}

interface SameOriginIframeControl {
  iframeId: string;
  iframeSelector: string;
  rattleId: string;
  selector: string;
  tagName: string;
  role: string;
  text: string;
  ariaLabel: string;
  ariaLabelledByText: string;
  childIconText: string;
  title: string;
  id: string;
  name: string;
  href: string;
  className: string;
  dataTestId: string;
  dataAction: string;
  disabled: boolean;
  ariaDisabled: boolean;
  hasInlineOrFrameworkHandler: 'none' | 'empty' | 'real';
  rect: BoundingBox & { cx: number; cy: number };
  source: DiscoveredControl['source'];
}

interface IframeClickProbeResult {
  domChanged: boolean;
  urlChanged: boolean;
  newHref: string;
  oldHref: string;
  mutations: number;
  hasHandler: 'none' | 'empty' | 'real';
}

interface InFlightRequest {
  url: string;
  ts: number;
  isEventStream?: boolean;
}

interface LocalHudCounters {
  clicks: number;
  potemkin: number;
  overflow: number;
  crashes: number;
}

const EXACT_SAFE_DISMISS_LABELS = new Set(['×', '✕', '✖', 'x', 'close', 'cancel', 'dismiss']);
const SAFE_DISMISS_PHRASE_RE =
  /^(?:close|dismiss|cancel)(?:\s+(?:this\s+)?(?:[a-z0-9-]+\s+)?(?:modal|dialog|popup|drawer|panel|window|overlay|sheet|banner|alert|menu|popover|lightbox))?$/i;

export function isSafeModalDismissPhrase(raw: string): boolean {
  const norm = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!norm) return false;
  if (EXACT_SAFE_DISMISS_LABELS.has(norm)) return true;
  return SAFE_DISMISS_PHRASE_RE.test(norm);
}

export function isSafeModalDismissCandidate(candidate: ModalDismissCandidate): boolean {
  if (candidate.isFormSubmitter) return false;
  const c = candidate.snapshot.candidate;
  const visibleText = (c.text ?? '').replace(/\s+/g, ' ').trim();
  const accessibleLabels = [c.ariaLabel, c.ariaLabelledByText, c.childIconText, c.title]
    .map((s) => (s ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (visibleText) {
    if (!isSafeModalDismissPhrase(visibleText)) return false;
    return accessibleLabels.every((lbl) => isSafeModalDismissPhrase(lbl));
  }
  if (accessibleLabels.length === 0) return false;
  return accessibleLabels.every((lbl) => isSafeModalDismissPhrase(lbl));
}

export function safeOriginOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

export function collectFrameIds(node: CdpFrameTreeNode | undefined, out = new Set<string>()): Set<string> {
  if (!node?.frame?.id) return out;
  out.add(node.frame.id);
  for (const child of node.childFrames ?? []) {
    collectFrameIds(child, out);
  }
  return out;
}

export function routePathOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hash.startsWith('#/')) {
      return `${u.pathname}${u.hash}`;
    }
    return `${u.pathname}${u.search}` || '/';
  } catch {
    return rawUrl || '/';
  }
}

export function normalizeCrawlRouteKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const pathname = u.pathname.length > 1 && u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname;
    if (u.hash.startsWith('#/')) {
      const hash = u.hash.length > 2 && u.hash.endsWith('/') ? u.hash.slice(0, -1) : u.hash;
      return `${u.origin}${pathname}${hash}`;
    }
    return `${u.origin}${pathname}`;
  } catch {
    return rawUrl;
  }
}

export function normalizeExercisedUrl(rawHref: string, fallback: string, parsedTarget: URL): string {
  if (!rawHref) return fallback;
  try {
    const u = new URL(rawHref);
    if (parsedTarget.hash.length > 1 || u.hash.startsWith('#/')) {
      return u.toString();
    }
    return rawHref.split('#')[0] || fallback;
  } catch {
    return rawHref.split('#')[0] || fallback;
  }
}

function formatCdpConsoleArgs(args: Array<Record<string, unknown>>): string {
  const stringifyArg = (a: Record<string, unknown>): string => {
    if (typeof a.value === 'string') return a.value;
    if (typeof a.description === 'string') return a.description;
    if (a.value !== undefined && a.value !== null) return String(a.value);
    return '';
  };
  if (args.length === 0) return '';
  const first = args[0]!;
  if (typeof first.value === 'string' && /%[sdifoOc%]/.test(first.value)) {
    let argIdx = 1;
    const formatted = first.value.replace(/%([sdifoOc%])/g, (match, spec: string) => {
      if (spec === '%') return '%';
      if (argIdx >= args.length) return match;
      const next = args[argIdx++]!;
      if (spec === 'c') return '';
      return stringifyArg(next);
    });
    const rest = args.slice(argIdx).map(stringifyArg).filter(Boolean);
    return [formatted, ...rest].join(' ').replace(/\s+/g, ' ').trim();
  }
  return args.map(stringifyArg).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function hasNewErrorFeedback(before: ErrorUiSnapshot, after: ErrorUiSnapshot): boolean {
  const beforeAlerts = new Set(before.alerts);
  for (const a of after.alerts) {
    if (!beforeAlerts.has(a) && a.length > 0) return true;
  }
  if (after.bodyText !== before.bodyText) {
    const beforeSet = new Set(before.bodyText.split(/\s+/).filter(Boolean));
    const addedWords = after.bodyText
      .split(/\s+/)
      .filter((w) => w && !beforeSet.has(w))
      .join(' ');
    if (addedWords && ERROR_UI_REGEX.test(addedWords)) {
      return true;
    }
    if (after.bodyText.length > before.bodyText.length) {
      const idx = after.bodyText.indexOf(before.bodyText);
      const diffChunk = idx === 0 ? after.bodyText.slice(before.bodyText.length) : addedWords;
      if (diffChunk && ERROR_UI_REGEX.test(diffChunk)) {
        return true;
      }
    }
  }
  return false;
}

function mergeHandlerKinds(
  a: 'none' | 'empty' | 'real',
  b: 'none' | 'empty' | 'real',
): 'none' | 'empty' | 'real' {
  if (a === 'real' || b === 'real') return 'real';
  if (a === 'empty' || b === 'empty') return 'empty';
  return 'none';
}

/**
 * Probes raw TCP reachability for a target URL to distinguish proxy-generated 502 Bad Gateway
 * (when the target dev server is down / ECONNREFUSED) from a genuine server HTTP 502 response.
 */
async function probeTcpReachable(urlStr: string): Promise<{ reachable: boolean; errorCode?: string }> {
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    return { reachable: true };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const done = (reachable: boolean, errorCode?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve({ reachable, errorCode });
    };
    const timer = setTimeout(() => done(false, 'ETIMEDOUT'), 1_000);
    sock.once('connect', () => done(true));
    sock.once('error', (err: NodeJS.ErrnoException) => done(false, err.code || err.message));
  });
}

export interface RouteDriverOptions {
  tabCdp: TabCdpAdapter;
  tabTargetId: string;
  isolation: CdpIsolationController;
  options: RattleOptions;
  parsedTarget: URL;
  targetOrigin: string;
  targetIsLocalhost: boolean;
  allowWrites: boolean;
  prng: Prng;
  isWorkerTab: boolean;
  crawlQueuedRouteKeys: Set<string>;
  getChaosStartTime: () => number;
  getGlobalDeadline: () => number;
  throwIfHardTimedOut: () => void;
  captureMediaFrame?: () => Promise<void>;
  progress: (message: string) => void;
  emitTrace: (ev: TraceEventInput) => void;
}

/**
 * Self-contained single-tab route audit driver.
 *
 * Mounts the compiled browser runtime (`dist/runtime.bundle.js`) once per document,
 * runs the V8 Precise Coverage + Active Async-Handle Event-Driven Causal Oracle,
 * executes Phases A–F, and emits all observations strictly into the canonical `TraceEvent` stream.
 * Runs identically on both the primary tab (`sessionId = undefined`) and parallel crawl worker tabs.
 */
export class RouteDriver {
  readonly tabCdp: TabCdpAdapter;
  private readonly tabTargetId: string;
  private readonly isolation: CdpIsolationController;
  private readonly options: RattleOptions;
  private readonly parsedTarget: URL;
  private readonly targetOrigin: string;
  private readonly targetIsLocalhost: boolean;
  private readonly allowWrites: boolean;
  private prng: Prng;
  private readonly isWorkerTab: boolean;
  private readonly crawlQueuedRouteKeys: Set<string>;
  private readonly getChaosStartTime: () => number;
  private readonly getGlobalDeadline: () => number;
  private readonly throwIfHardTimedOut: () => void;
  private readonly captureMediaFrame?: () => Promise<void>;
  private readonly progress: (message: string) => void;
  private emitTraceFn: (ev: TraceEventInput) => void;

  private activeVp: ViewportSpec;
  private exercisedUrl: string;
  private currentRouteLabel: string;
  private docTokenSeq = 1;

  // CDP per-tab telemetry buffers
  readonly requests: TrackedRequest[] = [];
  readonly requestById = new Map<string, TrackedRequest>();
  readonly responses: TrackedResponse[] = [];
  readonly exceptions: TrackedException[] = [];
  readonly hydrationWarnings: TrackedHydrationWarning[] = [];
  readonly failedAssets: FailedAssetEntry[] = [];
  readonly emptyApiCandidates: EmptyApiCandidate[] = [];

  private readonly inFlightAppRequests = new Map<string, InFlightRequest>();
  private readonly execContextInfo = new Map<number, { origin: string; frameId: string }>();
  private readonly workerDialogs: Array<{ type: string; message: string; ts: number }> = [];
  private readonly frameLoaderById = new Map<string, string>();
  private readonly loaderCommitTs = new Map<string, number>();
  private readonly persistedNoisySelectors = new Set<string>();
  private readonly hud: LocalHudCounters = { clicks: 0, potemkin: 0, overflow: 0, crashes: 0 };

  private mainFrameId = '';
  private mainLoaderId = '';
  private mainFrameCommitTs = 0;
  private lastMainFrameUrl = '';

  private consumedExceptionIdx = 0;
  private consumedHydrationIdx = 0;
  private consumedFailedAssetIdx = 0;
  private consumedEmptyApiIdx = 0;
  private consumedReqForLocalhostIdx = 0;
  private emittedRequestsObservedCount = 0;

  private coverageOracle: V8CoverageOracle | null = null;
  private readonly completedRouteCoverages: JsCoverageSummary[] = [];
  private coverageRoutesResetCount = 0;
  private workerNewDocScriptId: string | null = null;
  private readonly findingScreenshots = new Map<string, string>();

  constructor(opts: RouteDriverOptions) {
    this.tabCdp = opts.tabCdp;
    this.tabTargetId = opts.tabTargetId;
    this.isolation = opts.isolation;
    this.options = opts.options;
    this.parsedTarget = opts.parsedTarget;
    this.targetOrigin = opts.targetOrigin;
    this.targetIsLocalhost = opts.targetIsLocalhost;
    this.allowWrites = opts.allowWrites;
    this.prng = opts.prng;
    this.isWorkerTab = opts.isWorkerTab;
    this.crawlQueuedRouteKeys = opts.crawlQueuedRouteKeys;
    this.getChaosStartTime = opts.getChaosStartTime;
    this.getGlobalDeadline = opts.getGlobalDeadline;
    this.throwIfHardTimedOut = opts.throwIfHardTimedOut;
    this.captureMediaFrame = opts.captureMediaFrame;
    this.progress = opts.progress;
    this.emitTraceFn = opts.emitTrace;

    this.activeVp = opts.options.viewports[0] ?? {
      name: 'desktop-1440',
      width: 1440,
      height: 900,
      isMobile: false,
    };
    this.exercisedUrl = opts.parsedTarget.toString();
    this.currentRouteLabel = routePathOf(this.exercisedUrl);
  }

  getMainFrameId(): string {
    return this.mainFrameId;
  }

  getCurrentRouteLabel(): string {
    return this.currentRouteLabel;
  }

  setCurrentRouteLabel(route: string): void {
    this.currentRouteLabel = route;
  }

  getExercisedUrl(): string {
    return this.exercisedUrl;
  }

  getFindingScreenshots(): ReadonlyMap<string, string> {
    return this.findingScreenshots;
  }

  setExercisedUrl(url: string): void {
    this.exercisedUrl = url;
  }

  setPrng(prng: Prng): void {
    this.prng = prng;
  }

  setTraceEmitter(emit: (ev: TraceEventInput) => void): void {
    this.emitTraceFn = emit;
  }

  getTraceSink(): TabTraceSink {
    return {
      getRoute: () => this.currentRouteLabel,
      emitTrace: (ev) => this.emitTraceFn(ev),
    };
  }

  getActiveViewport(): ViewportSpec {
    return this.activeVp;
  }

  getRequestsObservedCount(): number {
    return this.requests.length;
  }

  emitTrace(ev: TraceEventInput): void {
    this.emitTraceFn(ev);
  }

  private emit(ev: TraceEventInput): void {
    this.emitTraceFn(ev);
  }

  /**
   * Enables core CDP domains and subscribes per-tab telemetry listeners.
   */
  async initDomains(): Promise<void> {
    await Promise.all([
      this.tabCdp.send('Page.enable'),
      this.tabCdp.send('Runtime.enable'),
      this.tabCdp.send('Network.enable'),
      this.tabCdp.send('DOM.enable'),
    ]);

    try {
      const initialTree = await this.tabCdp.send<{ frameTree?: CdpFrameTreeNode }>('Page.getFrameTree');
      const rootFrame = initialTree?.frameTree?.frame;
      if (rootFrame?.id) {
        this.mainFrameId = rootFrame.id;
        if (rootFrame.loaderId) {
          this.mainLoaderId = rootFrame.loaderId;
          this.frameLoaderById.set(rootFrame.id, rootFrame.loaderId);
          this.loaderCommitTs.set(rootFrame.loaderId, Date.now());
        }
        this.mainFrameCommitTs = Date.now();
      }
    } catch {
      // ignore if Page.getFrameTree is temporarily unavailable before navigation
    }

    this.tabCdp.on('Page.frameNavigated', (params) => {
      const frame = params.frame as
        | { id?: string; parentId?: string; loaderId?: string; url?: string }
        | undefined;
      if (!frame?.id) return;
      const now = Date.now();
      if (frame.loaderId) {
        this.frameLoaderById.set(frame.id, frame.loaderId);
        this.loaderCommitTs.set(frame.loaderId, now);
      }
      if (!frame.parentId) {
        this.mainFrameId = frame.id;
        if (frame.loaderId) this.mainLoaderId = frame.loaderId;
        if (frame.url) this.lastMainFrameUrl = frame.url;
        this.mainFrameCommitTs = now;
      }
    });

    this.tabCdp.on('Runtime.executionContextCreated', (params) => {
      const ctx = params.context as
        | { id?: number; origin?: string; auxData?: { frameId?: string } }
        | undefined;
      if (typeof ctx?.id !== 'number') return;
      this.execContextInfo.set(ctx.id, {
        origin: typeof ctx.origin === 'string' ? ctx.origin : '',
        frameId: typeof ctx.auxData?.frameId === 'string' ? ctx.auxData.frameId : '',
      });
    });

    this.tabCdp.on('Runtime.executionContextDestroyed', (params) => {
      if (typeof params.executionContextId === 'number') {
        this.execContextInfo.delete(params.executionContextId);
      }
    });

    this.tabCdp.on('Runtime.executionContextsCleared', () => {
      this.execContextInfo.clear();
    });

    this.tabCdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as Record<string, unknown> | undefined;
      if (!details) return;
      const exObj = details.exception as Record<string, unknown> | undefined;
      const description = typeof exObj?.description === 'string' ? exObj.description : '';
      const text = typeof details.text === 'string' ? details.text : 'Uncaught exception';
      const firstLine = (description || text).split('\n')[0] || text;
      const ctxId = typeof details.executionContextId === 'number' ? details.executionContextId : undefined;
      const ctx = ctxId !== undefined ? this.execContextInfo.get(ctxId) : undefined;
      const url = typeof details.url === 'string' ? details.url : undefined;
      const frameId = ctx?.frameId || undefined;
      const loaderId = (frameId ? this.frameLoaderById.get(frameId) : undefined) || this.mainLoaderId || undefined;
      const origin = ctx?.origin || safeOriginOf(url) || undefined;
      this.exceptions.push({
        message: firstLine.slice(0, 300),
        stack: description.slice(0, 600),
        url,
        lineNumber: typeof details.lineNumber === 'number' ? details.lineNumber + 1 : undefined,
        columnNumber: typeof details.columnNumber === 'number' ? details.columnNumber + 1 : undefined,
        origin,
        frameId,
        loaderId,
        ts: Date.now(),
      });
    });

    this.tabCdp.on('Runtime.consoleAPICalled', (params) => {
      const level = String(params.type ?? '').toLowerCase();
      if (level !== 'error' && level !== 'warning') return;
      const args = Array.isArray(params.args) ? (params.args as Array<Record<string, unknown>>) : [];
      const text = formatCdpConsoleArgs(args);
      if (!text) return;
      const label = detectHydrationMismatchText(text);
      if (!label) return;
      const ctxId = typeof params.executionContextId === 'number' ? params.executionContextId : undefined;
      const ctx = ctxId !== undefined ? this.execContextInfo.get(ctxId) : undefined;
      const frameId = ctx?.frameId || undefined;
      const loaderId = (frameId ? this.frameLoaderById.get(frameId) : undefined) || this.mainLoaderId || undefined;
      const origin = ctx?.origin || undefined;
      this.hydrationWarnings.push({
        label,
        message: text.slice(0, 320),
        origin,
        frameId,
        loaderId,
        ts: Date.now(),
      });
    });

    this.tabCdp.on('Network.requestWillBeSent', (params) => {
      const reqId = String(params.requestId ?? '');
      const req = params.request as Record<string, unknown> | undefined;
      if (!reqId || !req) return;
      const frameId = typeof params.frameId === 'string' ? params.frameId : undefined;
      const loaderId = typeof params.loaderId === 'string' ? params.loaderId : undefined;
      const documentURL = typeof params.documentURL === 'string' ? params.documentURL : undefined;
      const url = String(req.url ?? '');
      const resourceType = String(params.type ?? 'Other');
      const ts = Date.now();
      const entry: TrackedRequest = {
        requestId: reqId,
        method: String(req.method ?? 'GET').toUpperCase(),
        url,
        resourceType,
        frameId,
        loaderId,
        documentOrigin: safeOriginOf(documentURL) || undefined,
        ts,
      };
      this.requests.push(entry);
      this.requestById.set(reqId, entry);
      if (
        (resourceType === 'Fetch' || resourceType === 'XHR' || resourceType === 'Document') &&
        !url.endsWith('/favicon.ico')
      ) {
        this.inFlightAppRequests.set(reqId, { url, ts });
      }
    });

    this.tabCdp.on('Network.responseReceived', (params) => {
      const reqId = String(params.requestId ?? '');
      const res = params.response as Record<string, unknown> | undefined;
      if (!reqId || !res) return;
      const status = Number(res.status ?? 0);
      const url = String(res.url ?? '');
      const mimeType = String(res.mimeType ?? '');
      const resourceType = String(params.type ?? 'Other');
      const req = this.requestById.get(reqId);
      const method = req?.method ?? 'GET';
      const frameId = typeof params.frameId === 'string' ? params.frameId : req?.frameId;
      const loaderId = typeof params.loaderId === 'string' ? params.loaderId : req?.loaderId;
      const documentOrigin = req?.documentOrigin;
      const ts = Date.now();

      const inflight = this.inFlightAppRequests.get(reqId);
      if (inflight && mimeType.toLowerCase().includes('event-stream')) {
        inflight.isEventStream = true;
      }

      this.responses.push({
        requestId: reqId,
        method,
        url,
        status,
        mimeType,
        resourceType,
        frameId,
        loaderId,
        documentOrigin,
        ts,
      });

      if (
        status >= 400 &&
        !url.endsWith('/favicon.ico') &&
        ['Font', 'Stylesheet', 'Script'].includes(resourceType)
      ) {
        this.failedAssets.push({
          url,
          resourceType,
          errorText: `HTTP ${status}`,
          frameId,
          loaderId,
          documentOrigin,
          ts,
        });
      }

      if (
        this.options.incognito &&
        status === 200 &&
        (resourceType === 'Fetch' || resourceType === 'XHR') &&
        mimeType.toLowerCase().includes('json')
      ) {
        this.emptyApiCandidates.push({
          requestId: reqId,
          url,
          method,
          status,
          frameId,
          loaderId,
          documentOrigin,
          ts,
        });
      }
    });

    this.tabCdp.on('Network.loadingFinished', (params) => {
      const reqId = String(params.requestId ?? '');
      if (reqId) this.inFlightAppRequests.delete(reqId);
    });

    this.tabCdp.on('Network.loadingFailed', (params) => {
      const reqId = String(params.requestId ?? '');
      if (reqId) this.inFlightAppRequests.delete(reqId);
      const req = this.requestById.get(reqId);
      if (!req) return;
      if (params.canceled) return;
      const resourceType = String(params.type ?? req.resourceType ?? 'Other');
      const errorText = String(params.errorText ?? 'Failed to load');
      if (errorText === 'net::ERR_BLOCKED_BY_CLIENT' || params.blockedReason === 'inspector') return;
      if (req.url.endsWith('/favicon.ico')) return;
      if (['Image', 'Font', 'Stylesheet', 'Script'].includes(resourceType)) {
        this.failedAssets.push({
          url: req.url,
          resourceType,
          errorText,
          frameId: req.frameId,
          loaderId: req.loaderId,
          documentOrigin: req.documentOrigin,
          ts: Date.now(),
        });
      }
    });

    // Worker tab specific setup (bypass CSP, auto-dismiss native dialogs, pre-register compiled runtime)
    if (this.isWorkerTab) {
      await this.tabCdp.send('Page.setBypassCSP', { enabled: true }).catch(() => {});
      await this.tabCdp.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
      await this.tabCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      this.tabCdp.on('Page.javascriptDialogOpening', (params) => {
        const type = String(params.type ?? 'alert');
        const msg = String(params.message ?? '');
        if (type === 'beforeunload') {
          void this.tabCdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
          return;
        }
        this.workerDialogs.push({ type, message: msg, ts: Date.now() });
        void this.tabCdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      });
      const source =
        getRuntimeBundleSource() +
        `\n;window.__rattle && window.__rattle.installWsGuard(${JSON.stringify(this.targetOrigin)}, ${JSON.stringify(this.allowWrites)}, true, ${JSON.stringify(this.options.allowDestructive)});`;
      const res = await this.tabCdp
        .send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', { source })
        .catch(() => null);
      if (res?.identifier) this.workerNewDocScriptId = res.identifier;
      await this.tabCdp.setViewport(this.activeVp.width, this.activeVp.height, this.activeVp.isMobile);
    }
  }

  /**
   * Starts V8 Precise Coverage oracle on this tab (if `useV8Coverage !== false`).
   * Gracefully degrades (`enabled = false`) when DevTools already owns the debugger.
   */
  async startV8Coverage(): Promise<boolean> {
    if (this.options.useV8Coverage === false) return false;
    if (!this.coverageOracle) {
      this.coverageOracle = new V8CoverageOracle(this.tabCdp.client, this.tabCdp.sessionId);
    }
    return this.coverageOracle.start(this.targetOrigin);
  }

  getCoverageSummary(): JsCoverageSummary | null {
    const parts: JsCoverageSummary[] = [...this.completedRouteCoverages];
    if (this.coverageOracle && this.coverageOracle.enabled) {
      parts.push(this.coverageOracle.getSummary());
    }
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0]!;
    let scriptsTracked = 0;
    let functionsExecuted = 0;
    let totalFunctions = 0;
    for (const p of parts) {
      scriptsTracked += p.scriptsTracked;
      functionsExecuted += p.functionsExecuted;
      totalFunctions += p.totalFunctions;
    }
    const coveragePct =
      totalFunctions > 0 ? Math.round((functionsExecuted / totalFunctions) * 10_000) / 100 : 0;
    return {
      enabled: true,
      scriptsTracked,
      functionsExecuted,
      totalFunctions,
      coveragePct,
    };
  }

  async dispose(): Promise<void> {
    if (this.coverageOracle) {
      await this.coverageOracle.dispose().catch(() => {});
      this.coverageOracle = null;
    }
    if (this.isWorkerTab && this.workerNewDocScriptId) {
      const id = this.workerNewDocScriptId;
      this.workerNewDocScriptId = null;
      await this.tabCdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: id }).catch(() => {});
    }
    this.tabCdp.dispose();
  }

  /**
   * Scopes baseline telemetry strictly to the committed post-login authenticated document (RC4).
   */
  scopeTelemetryToCommittedDoc(
    topFrame: CdpFrameTreeNode['frame'],
    frameTree: CdpFrameTreeNode | undefined,
  ): TrackedResponse | undefined {
    this.mainFrameId = topFrame.id;
    const committedLoaderId = topFrame.loaderId || this.mainLoaderId;
    if (committedLoaderId) this.mainLoaderId = committedLoaderId;
    const committedFrameIds = collectFrameIds(frameTree);
    const commitTs =
      (committedLoaderId ? this.loaderCommitTs.get(committedLoaderId) : undefined) ?? this.mainFrameCommitTs;

    const mainFrameDocs = this.responses.filter(
      (r) =>
        r.resourceType === 'Document' &&
        r.frameId === this.mainFrameId &&
        (!committedLoaderId || r.loaderId === committedLoaderId),
    );
    const initialDocResponse =
      mainFrameDocs.length > 0 ? mainFrameDocs[mainFrameDocs.length - 1] : undefined;

    const belongsToCommittedDoc = (item: {
      loaderId?: string;
      frameId?: string;
      origin?: string;
      documentOrigin?: string;
      ts: number;
    }): boolean => {
      if (committedLoaderId && item.loaderId === committedLoaderId) return true;
      const itemOrigin = item.origin ?? item.documentOrigin ?? '';
      if (itemOrigin !== this.targetOrigin) return false;
      if (item.ts < commitTs) return false;
      if (item.frameId && !committedFrameIds.has(item.frameId)) return false;
      return true;
    };

    const filterInPlace = <T extends { loaderId?: string; frameId?: string; origin?: string; documentOrigin?: string; ts: number }>(
      arr: T[],
    ) => {
      const kept = arr.filter((x) => belongsToCommittedDoc(x));
      arr.length = 0;
      arr.push(...kept);
    };

    filterInPlace(this.exceptions);
    filterInPlace(this.hydrationWarnings);
    filterInPlace(this.failedAssets);
    filterInPlace(this.requests);
    filterInPlace(this.responses);
    filterInPlace(this.emptyApiCandidates);
    this.isolation.cdpDialogs.length = 0;
    this.consumedExceptionIdx = 0;
    this.consumedHydrationIdx = 0;
    this.consumedFailedAssetIdx = 0;
    this.consumedEmptyApiIdx = 0;
    this.consumedReqForLocalhostIdx = 0;
    this.emittedRequestsObservedCount = 0;

    return initialDocResponse;
  }

  async ensureScriptsMounted(): Promise<void> {
    const hasRuntime = await this.tabCdp.evaluate<boolean>('Boolean(window.__rattle)', false).catch(() => false);
    if (!hasRuntime) {
      await this.tabCdp.evaluate(getRuntimeBundleSource(), false);
    }
    await this.tabCdp.evaluate(
      `window.__rattle && window.__rattle.installWsGuard(${JSON.stringify(this.targetOrigin)}, ${JSON.stringify(this.allowWrites)}, ${JSON.stringify(this.isolation.isEnforcingGuards())}, ${JSON.stringify(this.options.allowDestructive)})`,
      false,
    );
    if (this.persistedNoisySelectors.size > 0) {
      await this.tabCdp
        .evaluate(
          `window.__rattle && window.__rattle.markNoisySelectors(${JSON.stringify(Array.from(this.persistedNoisySelectors))})`,
          false,
        )
        .catch(() => {});
    }
    if (!this.isWorkerTab) {
      await this.tabCdp.evaluate(
        `window.__rattle && window.__rattle.installOverlay(${JSON.stringify(this.options.persona)})`,
        false,
      );
      await this.updateHud();
    }
  }

  async stampDocToken(): Promise<string> {
    const tok = `rattle-doc-${this.docTokenSeq++}`;
    await this.tabCdp.evaluate(`window.__vodrRattleDocToken = ${JSON.stringify(tok)}`, false).catch(() => {});
    return tok;
  }

  async updateHud(): Promise<void> {
    if (this.isWorkerTab) return;
    try {
      await this.tabCdp.evaluate(
        `window.__rattle && window.__rattle.updateHud(${JSON.stringify({
          elapsedSec: Math.max(0, (Date.now() - this.getChaosStartTime()) / 1000),
          clicks: this.hud.clicks,
          potemkin: this.hud.potemkin,
          overflow: this.hud.overflow,
          crashes: this.hud.crashes,
        })})`,
        false,
      );
    } catch {
      // overlay may be unavailable during navigation
    }
  }

  private async snapHighlight(
    rect: BoundingBox | undefined,
    label: string,
    tone: 'error' | 'warn' | 'info',
  ): Promise<string | undefined> {
    if (!this.options.captureScreenshots) return undefined;
    try {
      const showOverlayHighlight = !this.isWorkerTab && Boolean(rect && rect.width > 0 && rect.height > 0);
      if (showOverlayHighlight && rect) {
        await this.tabCdp.evaluate(
          `window.__rattle && window.__rattle.setOverlayScreenshotHighlight(${JSON.stringify(rect)}, ${JSON.stringify(label)}, ${JSON.stringify(tone)})`,
          false,
        );
        await sleep(35);
      }
      const shot = await this.tabCdp.captureClip(rect, this.activeVp.width, this.activeVp.height, 44);
      if (showOverlayHighlight) {
        await this.tabCdp.evaluate(
          'window.__rattle && window.__rattle.clearOverlayScreenshotHighlight()',
          false,
        );
      }
      return shot;
    } catch {
      return undefined;
    }
  }

  private async captureSweptScreenshot(
    kind: FindingKind,
    selector: string,
    rect: BoundingBox | undefined,
    label: string,
    tone: 'error' | 'warn' | 'info',
    sweepShots?: Record<string, string>,
  ): Promise<string | undefined> {
    if (!this.options.captureScreenshots) return undefined;
    const mapKey = `${this.currentRouteLabel}::${kind}::${selector}`;
    const sweepKey = `${kind}::${selector}`;
    const existing = this.findingScreenshots.get(mapKey);
    if (existing) {
      if (sweepShots && !(sweepKey in sweepShots)) {
        sweepShots[sweepKey] = existing;
      }
      return existing;
    }
    const shot = await this.snapHighlight(rect, label, tone);
    if (shot) {
      this.findingScreenshots.set(mapKey, shot);
      if (sweepShots) {
        sweepShots[sweepKey] = shot;
      }
    }
    return shot;
  }

  private async calibrateV8Baseline(idleMs: number): Promise<void> {
    if (!this.coverageOracle?.enabled) return;
    if (idleMs > 0) {
      await this.coverageOracle.recordIdleBaseline(idleMs);
    }
    await this.coverageOracle.calibrateFrameworkDispatcher(
      (x, y) => this.tabCdp.clickAt(x, y),
      (expr) => this.tabCdp.evaluate(expr, false),
    );
  }

  private async pinBadge(
    rect: BoundingBox | undefined,
    label: string,
    tone: 'error' | 'warn' | 'info',
  ): Promise<void> {
    if (!rect || this.options.headless || this.isWorkerTab) return;
    await this.tabCdp
      .evaluate(
        `window.__rattle && window.__rattle.pinOverlayBadge(${JSON.stringify(rect)}, ${JSON.stringify(label)}, ${JSON.stringify(tone)}, 2200)`,
        false,
      )
      .catch(() => {});
  }

  async navigateAndWait(
    url: string,
    expectedRouteUrl?: string,
    allowCrossOriginForLogin = false,
  ): Promise<{ response: TrackedResponse | undefined; finalHref: string }> {
    if (!allowCrossOriginForLogin && this.isolation.isEnforcingGuards()) {
      await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
      this.isolation.drainProxyEvents();
    }
    this.isolation.clearBlockedDocumentUrl(this.tabCdp.sessionId);
    this.lastMainFrameUrl = '';
    const resIdxBefore = this.responses.length;

    let isSameDocumentHashNav = false;
    if (!allowCrossOriginForLogin) {
      try {
        const curHrefNow = await this.tabCdp.evaluate<string>('location.href', false).catch(() => '');
        if (curHrefNow && curHrefNow !== 'about:blank') {
          const curU = new URL(curHrefNow);
          const nextU = new URL(url);
          if (
            curU.origin === nextU.origin &&
            curU.pathname === nextU.pathname &&
            curU.search === nextU.search &&
            (curU.hash !== nextU.hash || Boolean(nextU.hash))
          ) {
            isSameDocumentHashNav = true;
          }
        }
      } catch {
        // ignore URL parse issues
      }
    }

    const loadPromise = this.tabCdp.once('Page.loadEventFired', undefined, 15_000).catch(() => ({}));
    const withinDocPromise = isSameDocumentHashNav
      ? this.tabCdp.once('Page.navigatedWithinDocument', undefined, 2_000).catch(() => ({}))
      : null;
    const dialogDuringLoginPromise = allowCrossOriginForLogin
      ? this.tabCdp.once('Page.javascriptDialogOpening', undefined, 15_000).catch(() => ({}))
      : null;

    const remainingBudgetMs = this.getGlobalDeadline() - Date.now();
    const navTimeoutMs =
      this.options.timeoutSec !== undefined
        ? Math.max(2_000, Math.min(30_000, this.options.timeoutSec * 1_000))
        : Math.max(15_000, Math.min(30_000, remainingBudgetMs));
    const navRes = await this.tabCdp.send<{ frameId?: string; loaderId?: string; errorText?: string }>(
      'Page.navigate',
      { url },
      navTimeoutMs,
    );
    if (!this.mainFrameId && navRes.frameId) {
      this.mainFrameId = navRes.frameId;
    }

    const blockedDoc = this.isolation.getBlockedDocumentUrl(this.tabCdp.sessionId);
    if (navRes.errorText) {
      if (blockedDoc) {
        throw new Error(`Refusing cross-origin document navigation from ${this.targetOrigin} to ${blockedDoc}`);
      }
      throw new Error(`Navigation failed for ${url}: ${navRes.errorText}`);
    }

    if (dialogDuringLoginPromise) {
      await Promise.race([loadPromise, dialogDuringLoginPromise]);
    } else if (withinDocPromise && !navRes.loaderId) {
      await Promise.race([withinDocPromise, loadPromise, sleep(400)]);
    } else if (withinDocPromise) {
      await Promise.race([loadPromise, withinDocPromise]);
    } else {
      await loadPromise;
    }
    await sleep(isSameDocumentHashNav ? 200 : 280);

    const blockedDocAfter = this.isolation.getBlockedDocumentUrl(this.tabCdp.sessionId);
    if (blockedDocAfter) {
      throw new Error(`Refusing cross-origin document navigation from ${this.targetOrigin} to ${blockedDocAfter}`);
    }

    let finalHref = '';
    if (allowCrossOriginForLogin) {
      // Zero renderer-bound CDP queries before manual --login prompt (RC6/RC7)
      finalHref = this.lastMainFrameUrl || url;
    } else {
      finalHref = await this.tabCdp.evaluate<string>('location.href', false).catch(() => '');
    }

    if (finalHref.startsWith('chrome-error://')) {
      const blocked = this.isolation.getBlockedDocumentUrl(this.tabCdp.sessionId);
      if (blocked) {
        throw new Error(`Refusing cross-origin document navigation from ${this.targetOrigin} to ${blocked}`);
      }
      throw new Error(
        `Failed to load ${url}: Chrome landed on ${finalHref} (is the server running and reachable?)`,
      );
    }

    const docResponses = this.responses
      .slice(resIdxBefore)
      .filter((r) => r.resourceType === 'Document' && (!this.mainFrameId || r.frameId === this.mainFrameId));
    const loaderMatched = this.mainLoaderId
      ? docResponses.filter((r) => r.loaderId === this.mainLoaderId)
      : [];
    const chosenDocs = loaderMatched.length > 0 ? loaderMatched : docResponses;
    const chosenDoc = chosenDocs[chosenDocs.length - 1];

    // When LoopbackGuardProxy is active, an unreachable upstream (ECONNREFUSED) surfaces as proxy 502 Bad Gateway.
    // Probe TCP reachability ONLY on 502 so dead ports throw crisp Navigation failed / ECONNREFUSED (AUD-01)
    // while real servers returning HTTP 502 are preserved as INITIAL_HTTP_ERROR.
    if (!allowCrossOriginForLogin && this.isolation.proxy && chosenDoc?.status === 502) {
      const tcp = await probeTcpReachable(url);
      if (!tcp.reachable) {
        throw new Error(
          `Failed to load ${url}: net::ERR_CONNECTION_REFUSED (${tcp.errorCode ?? 'unreachable'}) (is the server running and reachable?)`,
        );
      }
    }

    let finalOrigin = '';
    try {
      finalOrigin = new URL(finalHref).origin;
    } catch {
      // An unreadable location is not safe to inspect or click
    }
    if (!allowCrossOriginForLogin && finalOrigin !== this.targetOrigin) {
      throw new Error(
        `Refusing navigation outside target origin ${this.targetOrigin}: ${finalHref || '(unreadable URL)'}`,
      );
    }
    if (expectedRouteUrl && !urlsMatchExactRoute(finalHref, expectedRouteUrl)) {
      throw new Error(
        `Refusing route drift while returning to ${expectedRouteUrl}: Chrome landed on ${finalHref || '(unreadable URL)'}`,
      );
    }

    if (!allowCrossOriginForLogin && finalOrigin === this.targetOrigin) {
      await this.ensureScriptsMounted();
      await this.stampDocToken();
    }

    return { response: chosenDoc, finalHref };
  }

  async discoverRoutes(): Promise<DiscoveredRoute[]> {
    return (
      (await this.tabCdp
        .evaluate<DiscoveredRoute[]>(
          `window.__rattle.discoverRoutes(${JSON.stringify(this.targetOrigin)})`,
          false,
        )
        .catch(() => [])) ?? []
    );
  }

  private async ensureOnTargetUrl(): Promise<void> {
    try {
      const curHref = await this.tabCdp.evaluate<string>('location.href', false);
      if (!curHref || !urlsMatchExactRoute(curHref, this.exercisedUrl)) {
        await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
      }
    } catch {
      await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
    }
  }

  private evaluateLiveElementSafety(
    snap: LiveElementSnapshot,
    sourceKind: 'target' | 'hit-test',
  ): { allowed: boolean; reason?: string } {
    if (snap.disabled || snap.ariaDisabled) {
      return { allowed: false, reason: 'disabled' };
    }

    const urlsToCheck: string[] = [];
    if (snap.tagName === 'a' && snap.href) {
      urlsToCheck.push(snap.href);
    }
    if (snap.formAction) {
      for (const part of snap.formAction.split(/\s+/).filter(Boolean)) {
        urlsToCheck.push(part);
      }
    }
    for (const candidateUrl of urlsToCheck) {
      if (!isWithinAllowedOrigin(candidateUrl, this.targetOrigin)) {
        const prefix =
          sourceKind === 'hit-test'
            ? `Live pre-click hit-test guard (occluded by ${snap.selector})`
            : 'Live pre-click TOCTOU guard';
        this.emit({
          type: 'GuardSkipped',
          ts: Date.now(),
          route: this.currentRouteLabel,
          selector: snap.selector,
          text: snap.candidate.text || candidateUrl,
          reason: `${prefix}: external origin blocked (${candidateUrl})`,
          matchedRule: sourceKind === 'hit-test' ? 'live-hittest-origin-lock' : 'live-toctou-origin-lock',
          category: 'external-origin',
        });
        return { allowed: false, reason: 'external-origin' };
      }
    }

    if (!this.options.allowDestructive) {
      const guard = checkDestructiveControl(snap.candidate);
      if (guard.blocked) {
        const prefix =
          sourceKind === 'hit-test'
            ? `Live pre-click hit-test guard (occluded by ${snap.selector})`
            : 'Live pre-click TOCTOU guard';
        this.emit({
          type: 'GuardSkipped',
          ts: Date.now(),
          route: this.currentRouteLabel,
          selector: snap.selector,
          text:
            snap.candidate.text ||
            snap.candidate.ariaLabel ||
            snap.candidate.ariaLabelledByText ||
            snap.candidate.title ||
            snap.candidate.childIconText ||
            snap.candidate.dataAction ||
            snap.selector,
          reason: `${prefix}: ${guard.reason ?? 'Matched destructive guard'}`,
          matchedRule: guard.matchedRule ?? 'destructive',
          category: 'destructive',
        });
        return { allowed: false, reason: 'destructive' };
      }
    }

    return { allowed: true };
  }

  private async inspectAndGuardBeforeClick(
    rattleId: string,
    fallbackSelector?: string,
    opts?: { skipScrollIntoView?: boolean },
  ): Promise<
    | { allowed: true; rect: BoundingBox & { cx: number; cy: number } }
    | { allowed: false; reason: string; blockedBy?: string }
  > {
    const live = await this.tabCdp.evaluate<LivePreClickInspection | null>(
      `window.__rattle.livePreClickInspect(${JSON.stringify(rattleId)}, ${JSON.stringify(fallbackSelector ?? '')}, ${JSON.stringify(Boolean(opts?.skipScrollIntoView))})`,
      false,
    );
    if (!live) return { allowed: false, reason: 'unavailable' };

    const targetCheck = this.evaluateLiveElementSafety(live.target, 'target');
    if (!targetCheck.allowed) return { allowed: false, reason: targetCheck.reason ?? 'guarded' };

    if (live.hit) {
      this.evaluateLiveElementSafety(live.hit, 'hit-test');
      return { allowed: false, reason: 'occluded', blockedBy: live.hit.selector };
    }

    return { allowed: true, rect: live.rect };
  }

  private async waitForOverlaysToSettle(maxMs = 1_000): Promise<boolean> {
    const settleUntil = Date.now() + maxMs;
    while (Date.now() < settleUntil) {
      const settled = await this.tabCdp
        .evaluate<boolean>('window.__rattle.isOverlaySettled()', false)
        .catch(() => true);
      if (settled) return true;
      await sleep(70);
    }
    return false;
  }

  private async closeAnyOpenModals(): Promise<void> {
    try {
      const inspection = await this.tabCdp.evaluate<ModalDismissInspection>(
        'window.__rattle.inspectModalDismiss()',
        false,
      );
      if (inspection?.hadModal) {
        let clickedSafeDismiss = false;
        for (const cand of inspection.candidates ?? []) {
          const check = this.evaluateLiveElementSafety(cand.snapshot, 'target');
          if (!check.allowed) continue;
          if (!isSafeModalDismissCandidate(cand)) continue;
          const clicked = await this.tabCdp.evaluate<boolean>(
            `window.__rattle.clickModalDismiss(${JSON.stringify(cand.dismissId)}, ${JSON.stringify(cand)})`,
            false,
          );
          if (clicked) {
            clickedSafeDismiss = true;
            break;
          }
        }
        if (!clickedSafeDismiss) {
          await this.tabCdp.evaluate('window.__rattle.clearModalDismiss()', false).catch(() => {});
          await this.tabCdp.pressKey('Escape', 'Escape', 27);
        }
        const clearedFirst = await this.waitForOverlaysToSettle(550);
        if (!clearedFirst) {
          const stillOpen = await this.tabCdp
            .evaluate<ModalXrayHit[]>('window.__rattle.modalXray()', false)
            .catch(() => []);
          if (stillOpen && stillOpen.length > 0) {
            await this.tabCdp.pressKey('Escape', 'Escape', 27);
          }
          await this.waitForOverlaysToSettle(650);
        }
      }
    } catch {
      // ignore
    }
  }

  private countInFlightClickRequests(sinceTs: number): number {
    const cutoff = sinceTs - 50;
    const staleCutoff = Date.now() - 10_000;
    let count = 0;
    for (const [id, info] of this.inFlightAppRequests.entries()) {
      if (info.ts < staleCutoff) {
        this.inFlightAppRequests.delete(id);
        continue;
      }
      if (!info.isEventStream && info.ts >= cutoff) {
        count += 1;
      }
    }
    return count;
  }

  private async getAsyncStatus(): Promise<AsyncTrackerSnapshot> {
    return (
      (await this.tabCdp
        .evaluate<AsyncTrackerSnapshot>('window.__rattle.getAsyncStatus()', false)
        .catch(() => null)) ?? {
        pendingTimers: 0,
        initialPendingTimers: 0,
        pendingFetches: 0,
        pendingXhrs: 0,
        pendingRafs: 0,
        totalPending: 0,
        lastScheduledAt: 0,
      }
    );
  }

  private flushHydrationWarnings(): void {
    const slice = this.hydrationWarnings.slice(this.consumedHydrationIdx);
    this.consumedHydrationIdx = this.hydrationWarnings.length;
    for (const hw of slice) {
      this.emit({
        type: 'HydrationWarningObserved',
        ts: hw.ts,
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        frameworkLabel: hw.label,
        message: hw.message,
      });
    }
  }

  private emitModalSweep(
    modals: ModalXrayHit[],
    ignoreSelectors?: ReadonlySet<string>,
    screenshots?: Record<string, string>,
  ): ModalXrayHit[] {
    const newlyOpened = ignoreSelectors
      ? modals.filter((m) => !ignoreSelectors.has(m.selector))
      : modals;
    if (newlyOpened.length > 0) {
      for (const m of newlyOpened) {
        if (m.trapped) this.hud.overflow += 1;
      }
      const hasShots = Boolean(screenshots && Object.keys(screenshots).length > 0);
      this.emit({
        type: 'ViewportSwept',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        width: this.activeVp.width,
        height: this.activeVp.height,
        overflows: [],
        textClips: [],
        overlaps: [],
        trappedModals: newlyOpened,
        phantomTailwindZ: [],
        brokenAssets: [],
        localhostLeaks: [],
        ...(hasShots ? { screenshots } : {}),
      });
    }
    return newlyOpened;
  }

  private async inspectOpenModals(ignoreSelectors?: ReadonlySet<string>): Promise<ModalXrayHit[]> {
    const modals = (await this.tabCdp.evaluate<ModalXrayHit[]>('window.__rattle.modalXray()', false)) ?? [];
    const newlyOpened = ignoreSelectors
      ? modals.filter((m) => !ignoreSelectors.has(m.selector))
      : modals;
    const sweepShots: Record<string, string> = {};
    if (this.options.captureScreenshots && newlyOpened.length > 0) {
      for (const m of newlyOpened) {
        if (m.trapped) {
          await this.captureSweptScreenshot('TRAPPED_MODAL', m.selector, m.rect, 'TRAPPED MODAL', 'error', sweepShots);
        }
        if (m.phantomZClasses && m.phantomZClasses.length > 0) {
          await this.captureSweptScreenshot(
            'PHANTOM_TAILWIND_Z',
            m.selector,
            m.rect,
            m.phantomZClasses[0]!,
            'warn',
            sweepShots,
          );
        }
      }
    }
    return this.emitModalSweep(newlyOpened, undefined, sweepShots);
  }

  /**
   * Executes the full single-route audit (Phases A–F) and emits canonical `TraceEvent`s.
   */
  async auditRoute(spec: RouteRunSpec): Promise<RouteAuditResult> {
    const routeStartedAt = Date.now();
    this.exercisedUrl = spec.routeUrl;
    this.currentRouteLabel = spec.routeLabel;
    this.persistedNoisySelectors.clear();

    // Re-sync V8CoverageOracle on subsequent routes in the same tab so renderer-process swaps
    // (e.g. after chrome-error:// redirect loops) never collide stale scriptIds with new evals.
    if (this.coverageOracle?.enabled) {
      if (this.coverageRoutesResetCount > 0) {
        const prev = this.coverageOracle.getSummary();
        if (prev.enabled && prev.totalFunctions > 0) {
          this.completedRouteCoverages.push(prev);
        }
        await this.coverageOracle.start(this.targetOrigin);
      }
      this.coverageRoutesResetCount += 1;
    }

    const globalDeadline = this.getGlobalDeadline();
    const routeBudgetMs = Math.max(2_500, spec.routeBudgetMs);
    const routeDeadline = Math.min(globalDeadline, routeStartedAt + routeBudgetMs);
    const totalDeadline = routeDeadline;
    const clickPhaseDeadline = routeStartedAt + (routeDeadline - routeStartedAt) * 0.55;
    const fuzzPhaseDeadline = routeStartedAt + (routeDeadline - routeStartedAt) * 0.78;
    const doubleClickDeadline = routeStartedAt + (routeDeadline - routeStartedAt) * 0.88;
    const recheckFilter = spec.recheckFilter;

    let routeControlsDiscovered = 0;
    let routeClicksExecuted = 0;
    let routeFormsFuzzed = 0;
    let routeBlockedCount = 0;
    let hadInitialHttpError = false;
    let hadRouteSoft404 = false;

    const initialHttpStatus = spec.initialDocResp?.status;
    if (initialHttpStatus !== undefined && initialHttpStatus >= 400) {
      hadInitialHttpError = true;
    }

    this.emit({
      type: 'RouteEntered',
      ts: routeStartedAt,
      route: this.currentRouteLabel,
      url: this.exercisedUrl,
      ...(initialHttpStatus !== undefined ? { initialHttpStatus } : {}),
      ...(spec.initialDocResp?.url ? { initialDocUrl: spec.initialDocResp.url } : {}),
    });

    // Check entry Soft 404 when initial HTTP status < 400
    let entrySoft404: Soft404CheckResult | null = null;
    if (!hadInitialHttpError) {
      const s404 = await this.tabCdp
        .evaluate<Soft404CheckResult>('window.__rattle.checkSoft404()', false)
        .catch(() => null);
      if (s404?.isSoft404) {
        entrySoft404 = s404;
        hadRouteSoft404 = true;
      }
    }

    const initialBodyTextLen =
      (await this.tabCdp
        .evaluate<number>('(document.body ? document.body.innerText : "").trim().length', false)
        .catch(() => 0)) ?? 0;

    if (this.captureMediaFrame) {
      await this.captureMediaFrame().catch(() => {});
    }

    // =========================================================================
    // PHASE A: Broken Assets, Localhost Leaks, On-Load Modals, Hydration & Load Exceptions
    // =========================================================================
    this.progress(`Scanning assets and runtime baseline${spec.routeLabel ? ` (${spec.routeLabel})` : ''}...`);
    const domScan = await this.tabCdp
      .evaluate<{ brokenAssets: BrokenAssetHit[]; localhostLeaks: LocalhostLeakHit[] }>(
        `window.__rattle.scanAssetsAndLocalhost(${JSON.stringify(!this.targetIsLocalhost)})`,
        false,
      )
      .catch(() => ({ brokenAssets: [] as BrokenAssetHit[], localhostLeaks: [] as LocalhostLeakHit[] }));

    const phaseABroken = domScan?.brokenAssets ?? [];
    const phaseALeaks = !this.targetIsLocalhost ? (domScan?.localhostLeaks ?? []) : [];

    // Inspect on-load open modals before Phase B and dismiss if possible (AUD-11)
    const rawInitialModals =
      (await this.tabCdp.evaluate<ModalXrayHit[]>('window.__rattle.modalXray()', false).catch(() => [])) ?? [];

    if (
      phaseABroken.length > 0 ||
      phaseALeaks.length > 0 ||
      rawInitialModals.length > 0 ||
      entrySoft404 !== null
    ) {
      const phaseAShots: Record<string, string> = {};
      if (this.options.captureScreenshots) {
        for (const img of phaseABroken) {
          await this.captureSweptScreenshot('BROKEN_ASSET', img.selector, img.rect, 'BROKEN IMG', 'warn', phaseAShots);
        }
        for (const leak of phaseALeaks) {
          await this.captureSweptScreenshot(
            'HARDCODED_LOCALHOST_URL',
            leak.selector,
            leak.rect,
            'LOCALHOST',
            'warn',
            phaseAShots,
          );
        }
        for (const m of rawInitialModals) {
          if (m.trapped) {
            await this.captureSweptScreenshot(
              'TRAPPED_MODAL',
              m.selector,
              m.rect,
              'TRAPPED MODAL',
              'error',
              phaseAShots,
            );
          }
          if (m.phantomZClasses && m.phantomZClasses.length > 0) {
            await this.captureSweptScreenshot(
              'PHANTOM_TAILWIND_Z',
              m.selector,
              m.rect,
              m.phantomZClasses[0]!,
              'warn',
              phaseAShots,
            );
          }
        }
      }
      this.emit({
        type: 'ViewportSwept',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        width: this.activeVp.width,
        height: this.activeVp.height,
        overflows: [],
        textClips: [],
        overlaps: [],
        trappedModals: rawInitialModals,
        phantomTailwindZ: [],
        brokenAssets: phaseABroken,
        localhostLeaks: phaseALeaks,
        ...(entrySoft404 ? { soft404: entrySoft404 } : {}),
        ...(Object.keys(phaseAShots).length > 0 ? { screenshots: phaseAShots } : {}),
      });
    }

    if (rawInitialModals.length > 0) {
      await this.closeAnyOpenModals();
    }
    const remainingInitialModals =
      (await this.tabCdp.evaluate<ModalXrayHit[]>('window.__rattle.modalXray()', false).catch(() => [])) ?? [];
    const persistentOpenModalSelectors = new Set(remainingInitialModals.map((m) => m.selector));

    // Record load-time uncaught exceptions & hydration mismatches
    const newLoadExceptions = this.exceptions.slice(this.consumedExceptionIdx);
    this.consumedExceptionIdx = this.exceptions.length;
    for (const ex of newLoadExceptions) {
      this.hud.crashes += 1;
      this.emit({
        type: 'RuntimeExceptionObserved',
        ts: ex.ts,
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        message: ex.message,
        ...(ex.stack ? { stack: ex.stack } : {}),
        ...(ex.url ? { sourceLocation: `${ex.url}${ex.lineNumber ? `:${ex.lineNumber}` : ''}` } : {}),
        duringAction: 'initial page load',
      });
    }
    this.flushHydrationWarnings();

    // Multi-viewport Causal CSS X-Ray helper
    const runViewportXraySweep = async (
      sweepKind: 'initial' | 'post-chaos',
      ignoreModalSelectors?: ReadonlySet<string>,
    ) => {
      let resized = false;
      const phaseLabel = sweepKind === 'initial' ? 'landing view' : 'post-chaos view';

      for (let vpIdx = 0; vpIdx < this.options.viewports.length; vpIdx += 1) {
        this.throwIfHardTimedOut();
        const vp = this.options.viewports[vpIdx]!;
        if (
          recheckFilter &&
          recheckFilter.checkLayout &&
          recheckFilter.layoutViewports.size > 0 &&
          !recheckFilter.layoutViewports.has(vp.name)
        ) {
          continue;
        }
        // Always inspect first and last (mobile) viewport; skip middle viewports if budget exhausted (AUD-15)
        const isEssentialVp = vpIdx === 0 || vpIdx === this.options.viewports.length - 1;
        if (!isEssentialVp && Date.now() > totalDeadline) continue;

        this.progress(`Running Causal CSS X-Ray (${phaseLabel}) at ${vp.width}x${vp.height} (${vp.name})...`);
        const needResize =
          this.activeVp.width !== vp.width ||
          this.activeVp.height !== vp.height ||
          this.activeVp.isMobile !== vp.isMobile;
        this.activeVp = vp;
        if (needResize) {
          resized = true;
          await this.tabCdp.setViewport(vp.width, vp.height, vp.isMobile);
          await sleep(140);
        }

        const xray = await this.tabCdp
          .evaluate<LayoutXrayBundle>(`window.__rattle.layoutXray(${vp.width}, ${vp.height})`, false)
          .catch(() => null);
        await this.updateHud();

        if (!xray) continue;
        const filteredModals = ignoreModalSelectors
          ? (xray.modals ?? []).filter((m) => !ignoreModalSelectors.has(m.selector))
          : (xray.modals ?? []);

        if ((xray.overflows?.length ?? 0) > 0 || (xray.clippedText?.length ?? 0) > 0) {
          this.hud.overflow += (xray.overflows?.length ?? 0) + (xray.clippedText?.length ?? 0);
        }

        const sweepShots: Record<string, string> = {};
        if (this.options.captureScreenshots) {
          for (const hit of xray.overflows ?? []) {
            const ovKind: FindingKind = vp.width <= 480 ? 'MOBILE_OVERFLOW' : 'LAYOUT_OVERFLOW';
            await this.captureSweptScreenshot(ovKind, hit.selector, hit.rect, 'OVERFLOW', 'warn', sweepShots);
          }
          for (const clip of xray.clippedText ?? []) {
            await this.captureSweptScreenshot('TEXT_CLIPPED', clip.selector, clip.rect, 'CLIPPED', 'info', sweepShots);
          }
          if (vp.width <= 480) {
            for (const ov of xray.overlaps ?? []) {
              await this.captureSweptScreenshot(
                'OVERLAPPING_CONTROLS',
                `${ov.selectorA} / ${ov.selectorB}`,
                ov.rect,
                'OVERLAP',
                'warn',
                sweepShots,
              );
            }
          }
          for (const pz of xray.phantomZ ?? []) {
            await this.captureSweptScreenshot(
              'PHANTOM_TAILWIND_Z',
              pz.selector,
              pz.rect,
              pz.phantomClass,
              'warn',
              sweepShots,
            );
          }
          for (const m of filteredModals) {
            if (m.trapped) {
              await this.captureSweptScreenshot(
                'TRAPPED_MODAL',
                m.selector,
                m.rect,
                'TRAPPED MODAL',
                'error',
                sweepShots,
              );
            }
            if (m.phantomZClasses && m.phantomZClasses.length > 0) {
              await this.captureSweptScreenshot(
                'PHANTOM_TAILWIND_Z',
                m.selector,
                m.rect,
                m.phantomZClasses[0]!,
                'warn',
                sweepShots,
              );
            }
          }
        }

        this.emit({
          type: 'ViewportSwept',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: vp.name,
          width: vp.width,
          height: vp.height,
          overflows: xray.overflows ?? [],
          textClips: xray.clippedText ?? [],
          overlaps: vp.width <= 480 ? (xray.overlaps ?? []) : [],
          trappedModals: filteredModals,
          phantomTailwindZ: xray.phantomZ ?? [],
          brokenAssets: [],
          localhostLeaks: [],
          ...(Object.keys(sweepShots).length > 0 ? { screenshots: sweepShots } : {}),
        });
      }

      // Restore primary desktop viewport cleanly
      const restoreVp = this.options.viewports[0] ?? {
        name: 'desktop-1440',
        width: 1440,
        height: 900,
        isMobile: false,
      };
      const needRestore =
        this.activeVp.width !== restoreVp.width ||
        this.activeVp.height !== restoreVp.height ||
        this.activeVp.isMobile !== restoreVp.isMobile;
      this.activeVp = restoreVp;
      if (needRestore) {
        await this.tabCdp.setViewport(restoreVp.width, restoreVp.height, restoreVp.isMobile).catch(() => {});
        if (sweepKind === 'initial') {
          await sleep(100);
        }
      }
      if (sweepKind === 'initial' && resized) {
        await this.tabCdp.evaluate('window.scrollTo(0, 0)', false).catch(() => {});
      }
    };

    if (!recheckFilter || recheckFilter.checkLayout) {
      await runViewportXraySweep('initial', persistentOpenModalSelectors);
    }

    // Idle baseline: capture BOTH DOM churn selectors AND V8 idle ticker ranges + calibrate framework root dispatchers!
    const needsIdleSample = !recheckFilter || recheckFilter.controlSelectors.size > 0;
    const v8Enabled = Boolean(this.coverageOracle?.enabled);
    const idleSampleMs =
      !needsIdleSample || (this.options.timeoutSec !== undefined && this.options.timeoutSec <= 3)
        ? 0
        : v8Enabled
          ? Math.min(220, Math.max(120, Math.floor(routeBudgetMs * 0.025)))
          : Math.min(420, Math.max(150, Math.floor(routeBudgetMs * 0.03)));

    if (idleSampleMs > 0) {
      await this.tabCdp.evaluate('window.__rattle && window.__rattle.beginIdleSample()', false).catch(() => {});
      if (this.coverageOracle?.enabled) {
        await this.coverageOracle.recordIdleBaseline(idleSampleMs);
      } else {
        await sleep(idleSampleMs);
      }
      const noisySels =
        (await this.tabCdp
          .evaluate<string[]>('window.__rattle && window.__rattle.endIdleSample()', false)
          .catch(() => [])) ?? [];
      for (const s of noisySels) this.persistedNoisySelectors.add(s);

      if (this.coverageOracle?.enabled) {
        await this.coverageOracle.calibrateFrameworkDispatcher(
          (x, y) => this.tabCdp.clickAt(x, y),
          (expr) => this.tabCdp.evaluate(expr, false),
        );
      }
    }

    // =========================================================================
    // PHASE B: Causal Potemkin Click Prober + V8/Async Oracle + Dialog/Popover/Mobile Discovery
    // =========================================================================
    this.progress('Unleashing chaos critter across interactive controls...');
    const discoveredFormsEarly =
      (await this.tabCdp.evaluate<DiscoveredForm[]>('window.__rattle.discoverForms()', false).catch(() => [])) ?? [];
    const formSubmitIds = new Set(
      discoveredFormsEarly.map((f) => f.submitRattleId).filter((id): id is string => Boolean(id)),
    );
    const formSubmitSelectors = new Set(
      discoveredFormsEarly.map((f) => f.submitSelector).filter((s): s is string => Boolean(s)),
    );

    const MAX_CONTROLS = 256;
    let discoveryBatchSeq = 0;
    const postCandidates: DiscoveredControl[] = [];
    const clickedMutatingRattleIds = new Set<string>();
    const pendingSafetySkips: SkippedControl[] = [];
    const controlStatus = new Map<DiscoveredControl, { status: ControlDispositionStatus; reason: string }>();
    const deferredControlsById = new Map<string, DiscoveredControl[]>();
    const deferredControlsBySelector = new Map<string, DiscoveredControl[]>();
    const seenControlKeys = new Set<string>();
    const seenRattleIds = new Set<string>();
    const disabledControlsByKey = new Map<string, DiscoveredControl>();
    const revealedByMap = new Map<DiscoveredControl, DiscoveredControl>();
    const hoverTriggerMap = new Map<DiscoveredControl, HoverTriggerInfo>();
    const controlKeyOf = (c: DiscoveredControl) => `${c.source.selector}::${c.tagName}::${c.role}`;
    const labelOf = (c: DiscoveredControl) => c.text || c.ariaLabel || c.source.selector;

    const resolveDeferred = (
      submitId: string | undefined,
      status: ControlDispositionStatus,
      reason: string,
      blockedBy?: string,
      submitSelector?: string,
    ) => {
      const matched = new Set<DiscoveredControl>();
      if (submitId) {
        for (const c of deferredControlsById.get(submitId) ?? []) matched.add(c);
      }
      if (submitSelector) {
        for (const c of deferredControlsBySelector.get(submitSelector) ?? []) matched.add(c);
      }
      for (const control of matched) {
        const prior = controlStatus.get(control)?.status;
        if (prior === 'clicked' || prior === 'unsure' || prior === 'intentional-skip') continue;
        controlStatus.set(control, { status, reason });
        if (status === 'blocked' || status === 'unavailable' || status === 'unattempted') {
          routeBlockedCount += 1;
        }
        this.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: control.source.selector,
          text: labelOf(control),
          tag: control.tagName,
          disposition: status,
          reason,
          ...(blockedBy ? { blockedBy } : {}),
          ...(status === 'clicked' ? { domChanged: true } : {}),
        });
      }
    };

    const orderControlsForPersona = (controls: DiscoveredControl[]): DiscoveredControl[] => {
      const shuffled = this.prng.shuffle(controls);
      if (this.options.persona === 'gremlin') {
        const priority = (c: DiscoveredControl): number => {
          const hint = `${c.className} ${c.text} ${c.ariaLabel} ${c.dataAction}`.toLowerCase();
          if (/(modal|dialog|dropdown|menu|settings|preferences|open|upgrade)/i.test(hint)) return 0;
          if (c.tagName === 'div' || c.tagName === 'span' || c.role === 'menuitem') return 1;
          return 2;
        };
        return shuffled.sort((a, b) => priority(a) - priority(b));
      }
      if (this.options.persona === 'toddler') {
        const priority = (c: DiscoveredControl): number => {
          const hint = `${c.className} ${c.role}`.toLowerCase();
          if (/(primary|accent|cta|tab)/i.test(hint)) return 0;
          return 1;
        };
        return shuffled.sort((a, b) => priority(a) - priority(b));
      }
      return shuffled;
    };

    const emitControlSkip = (control: DiscoveredControl, reason: string) => {
      controlStatus.set(control, { status: 'intentional-skip', reason });
      this.emit({
        type: 'ControlEvaluated',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        selector: control.source.selector,
        text: labelOf(control),
        tag: control.tagName,
        disposition: 'intentional-skip',
        reason,
      });
    };

    const classifyDiscoveredControl = (
      control: DiscoveredControl,
      discoverMeta?: { inDialog?: boolean; inPopover?: boolean },
    ): boolean => {
      const key = controlKeyOf(control);
      // Re-admit a previously disabled control that has since become enabled (e.g. checkbox-gated button)
      if (seenControlKeys.has(key)) {
        const prevDisabled = disabledControlsByKey.get(key);
        if (prevDisabled && !control.disabled && !control.ariaDisabled) {
          disabledControlsByKey.delete(key);
          controlStatus.delete(prevDisabled);
          seenControlKeys.delete(key);
          seenRattleIds.delete(prevDisabled.rattleId);
        } else {
          return false;
        }
      }
      if (seenRattleIds.has(control.rattleId)) {
        return false;
      }
      if (seenControlKeys.size >= MAX_CONTROLS) {
        // Never silently drop controls past the cap: record as unattempted so coverage is honestly incomplete!
        seenControlKeys.add(key);
        seenRattleIds.add(control.rattleId);
        routeControlsDiscovered += 1;
        this.emit({
          type: 'ControlDiscovered',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: control.source.selector,
          text: labelOf(control),
          tag: control.tagName,
          ...(control.role ? { role: control.role } : {}),
          ...(control.href ? { href: control.href } : {}),
        });
        controlStatus.set(control, { status: 'unattempted', reason: `exceeded control cap (${MAX_CONTROLS})` });
        return false;
      }
      seenControlKeys.add(key);
      seenRattleIds.add(control.rattleId);
      routeControlsDiscovered += 1;

      this.emit({
        type: 'ControlDiscovered',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        selector: control.source.selector,
        text: labelOf(control),
        tag: control.tagName,
        ...(control.role ? { role: control.role } : {}),
        ...(control.href ? { href: control.href } : {}),
        ...(discoverMeta?.inDialog ? { inDialog: true } : {}),
        ...(discoverMeta?.inPopover ? { inPopover: true } : {}),
      });

      if (
        control.isSubmit &&
        (formSubmitIds.has(control.rattleId) || formSubmitSelectors.has(control.source.selector))
      ) {
        controlStatus.set(control, { status: 'deferred', reason: 'form fuzz phase' });
        this.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: control.source.selector,
          text: labelOf(control),
          tag: control.tagName,
          disposition: 'deferred',
          reason: 'form fuzz phase',
        });
        const group = deferredControlsById.get(control.rattleId) ?? [];
        group.push(control);
        deferredControlsById.set(control.rattleId, group);
        const selGroup = deferredControlsBySelector.get(control.source.selector) ?? [];
        selGroup.push(control);
        deferredControlsBySelector.set(control.source.selector, selGroup);
        return false;
      }

      if (control.disabled || control.ariaDisabled) {
        disabledControlsByKey.set(key, control);
        emitControlSkip(control, 'disabled');
        return false;
      }

      if (
        (control.role === 'tab' && control.ariaSelected === 'true') ||
        (control.type === 'radio' && control.checked)
      ) {
        emitControlSkip(control, 'already selected');
        return false;
      }

      if (control.tagName === 'a' && isCurrentPageNavLink(control.href, this.exercisedUrl, control.ariaCurrent)) {
        emitControlSkip(control, 'current-page navigation');
        return false;
      }

      if (control.tagName === 'a' && this.crawlQueuedRouteKeys.size > 0 && control.href) {
        try {
          const resolvedHref = new URL(control.href, this.exercisedUrl).toString();
          const rk = normalizeCrawlRouteKey(resolvedHref);
          if (rk !== normalizeCrawlRouteKey(this.exercisedUrl) && this.crawlQueuedRouteKeys.has(rk)) {
            emitControlSkip(control, 'queued for dedicated crawl route');
            return false;
          }
        } catch {
          // ignore malformed href
        }
      }

      if (control.tagName === 'a' && !isWithinAllowedOrigin(control.href, this.targetOrigin)) {
        pendingSafetySkips.push({
          selector: control.source.selector,
          text: control.text || control.href,
          reason: `External origin blocked by origin lock (${control.href})`,
          matchedRule: 'origin-lock',
          category: 'external-origin',
        });
        emitControlSkip(control, 'external-origin safety guard');
        return false;
      }

      if (!this.options.allowDestructive) {
        const guard = checkDestructiveControl({
          text: control.text,
          ariaLabel: control.ariaLabel,
          ariaLabelledByText: control.ariaLabelledByText,
          childIconText: control.childIconText,
          title: control.title,
          id: control.id,
          name: control.name,
          href: control.href,
          className: control.className,
          formAction: control.formAction,
          formMethod: control.formMethod,
          formId: control.formId,
          formClassName: control.formClassName,
          formTestId: control.formTestId,
          dataTestId: control.dataTestId,
          dataAction: control.dataAction,
        });
        if (guard.blocked) {
          pendingSafetySkips.push({
            selector: control.source.selector,
            text:
              control.text ||
              control.ariaLabel ||
              control.ariaLabelledByText ||
              control.childIconText ||
              control.source.selector,
            reason: guard.reason ?? 'Matched destructive guard',
            matchedRule: guard.matchedRule ?? 'destructive',
            category: 'destructive',
          });
          emitControlSkip(control, 'destructive safety guard');
          return false;
        }
      }

      controlStatus.set(control, { status: 'unattempted', reason: 'click phase deadline' });
      return true;
    };

    const probeSingleControl = async (
      control: DiscoveredControl,
      opts: { dialogDepth?: number; popoverDepth?: number } = {},
    ): Promise<{ navigated: boolean }> => {
      if (controlStatus.get(control)?.status !== 'unattempted') return { navigated: false };
      const clickStartedAt = Date.now();
      const label = labelOf(control);

      // Re-hover CSS :hover / :focus-within menu trigger before measuring/clicking revealed items
      const hoverTrigger = hoverTriggerMap.get(control);
      if (hoverTrigger) {
        const trigRect = await this.tabCdp
          .evaluate<{ cx: number; cy: number } | null>(
            `window.__rattle.focusHoverTrigger(${JSON.stringify(hoverTrigger.hoverId)}, ${JSON.stringify(hoverTrigger.hasTabIndex)})`,
            false,
          )
          .catch(() => null);
        if (trigRect) {
          await this.tabCdp.moveMouse(trigRect.cx, trigRect.cy);
          await sleep(50);
        }
      }

      let initialRect = await this.tabCdp.evaluate<{
        x: number;
        y: number;
        width: number;
        height: number;
        cx: number;
        cy: number;
      } | null>(
        `window.__rattle.scrollAndRect(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
        false,
      );
      if (!initialRect) {
        const opener = revealedByMap.get(control);
        if (opener) {
          const preOpener = await this.inspectAndGuardBeforeClick(opener.rattleId, opener.source.selector);
          if (preOpener.allowed) {
            await this.tabCdp.clickAt(preOpener.rect.cx, preOpener.rect.cy);
            await sleep(200);
            initialRect = await this.tabCdp.evaluate<{
              x: number;
              y: number;
              width: number;
              height: number;
              cx: number;
              cy: number;
            } | null>(
              `window.__rattle.scrollAndRect(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
              false,
            );
          }
        }
      }
      if (!initialRect) {
        controlStatus.set(control, { status: 'unavailable', reason: 'no live click rectangle' });
        routeBlockedCount += 1;
        this.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: control.source.selector,
          text: label,
          tag: control.tagName,
          disposition: 'unavailable',
          reason: 'no live click rectangle',
        });
        return { navigated: false };
      }

      await this.tabCdp.moveMouse(initialRect.cx, initialRect.cy);
      if (!this.isWorkerTab) {
        await this.tabCdp
          .evaluate(`window.__rattle && window.__rattle.moveOverlay(${initialRect.cx}, ${initialRect.cy})`, false)
          .catch(() => {});
      }
      await sleep(30);

      // Live pre-click TOCTOU + hit-test safety recheck
      const preClick = await this.inspectAndGuardBeforeClick(control.rattleId, control.source.selector);
      if (!preClick.allowed) {
        if (preClick.reason === 'occluded') {
          controlStatus.set(control, { status: 'blocked', reason: 'occluded at click point' });
          routeBlockedCount += 1;
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'blocked',
            reason: 'occluded at click point',
            ...(preClick.blockedBy ? { blockedBy: preClick.blockedBy } : {}),
          });
        } else if (preClick.reason === 'unavailable') {
          controlStatus.set(control, { status: 'unavailable', reason: 'missing at live pre-click check' });
          routeBlockedCount += 1;
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'unavailable',
            reason: 'missing at live pre-click check',
          });
        } else {
          emitControlSkip(control, `live ${preClick.reason} safety guard`);
        }
        return { navigated: false };
      }
      let rectInfo = preClick.rect;

      const errorUiBefore = (await this.tabCdp
        .evaluate<ErrorUiSnapshot>('window.__rattle.getErrorUiSnapshot()', false)
        .catch(() => null)) ?? { alerts: [], bodyText: '' };

      const tabDialogs = this.isWorkerTab ? this.workerDialogs : this.isolation.cdpDialogs;
      const reqIdxBefore = this.requests.length;
      const resIdxBefore = this.responses.length;
      const exIdxBefore = this.exceptions.length;
      const dlgIdxBefore = tabDialogs.length;
      const targetIdxBefore = this.isolation.createdPageTargets.length;
      const fetchBlockedBefore = this.isolation.getFetchBlockedCount(this.tabCdp.sessionId);
      const writeHeldBefore = this.isolation.getWriteHeldCount(this.tabCdp.sessionId);
      const docTokenBefore = await this.stampDocToken();

      const preOpenModals =
        (await this.tabCdp.evaluate<ModalXrayHit[]>('window.__rattle.modalXray()', false).catch(() => [])) ?? [];
      const ignoreModalsForClick = new Set<string>([
        ...persistentOpenModalSelectors,
        ...preOpenModals.map((m) => m.selector),
      ]);
      const preOpenPopovers =
        (await this.tabCdp.evaluate<string[]>('window.__rattle.listOpenPopovers()', false).catch(() => [])) ?? [];
      const preOpenPopoverSet = new Set<string>(preOpenPopovers);

      // Safe reversible precondition (scroll-down for "Back to top", seed empty search for "Clear")
      const precond = await this.tabCdp
        .evaluate<PreconditionResult>(
          `window.__rattle.applyPrecondition(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
          false,
        )
        .catch(() => ({ applied: null as PreconditionResult['applied'] }));

      if (precond?.applied) {
        await sleep(30);
        if (precond.applied === 'scroll-down') {
          const postScrollPre = await this.inspectAndGuardBeforeClick(control.rattleId, control.source.selector, {
            skipScrollIntoView: true,
          });
          if (!postScrollPre.allowed) {
            if (postScrollPre.reason === 'occluded') {
              controlStatus.set(control, { status: 'blocked', reason: 'occluded at post-scroll click point' });
              routeBlockedCount += 1;
              this.emit({
                type: 'ControlEvaluated',
                ts: Date.now(),
                route: this.currentRouteLabel,
                viewport: this.activeVp.name,
                selector: control.source.selector,
                text: label,
                tag: control.tagName,
                disposition: 'blocked',
                reason: 'occluded at post-scroll click point',
                ...(postScrollPre.blockedBy ? { blockedBy: postScrollPre.blockedBy } : {}),
              });
            } else if (postScrollPre.reason === 'unavailable') {
              controlStatus.set(control, { status: 'unavailable', reason: 'unavailable after scroll precondition' });
              routeBlockedCount += 1;
              this.emit({
                type: 'ControlEvaluated',
                ts: Date.now(),
                route: this.currentRouteLabel,
                viewport: this.activeVp.name,
                selector: control.source.selector,
                text: label,
                tag: control.tagName,
                disposition: 'unavailable',
                reason: 'unavailable after scroll precondition',
              });
            } else {
              emitControlSkip(control, `live ${postScrollPre.reason} safety guard`);
            }
            return { navigated: false };
          }
          rectInfo = postScrollPre.rect;
          await this.tabCdp.moveMouse(rectInfo.cx, rectInfo.cy);
          if (!this.isWorkerTab) {
            await this.tabCdp
              .evaluate(`window.__rattle && window.__rattle.moveOverlay(${rectInfo.cx}, ${rectInfo.cy})`, false)
              .catch(() => {});
          }
        }
      }

      // Reset V8 precise coverage delta right before click
      if (this.coverageOracle?.enabled) {
        await this.coverageOracle.resetDelta();
      }

      await this.tabCdp.evaluate(
        `window.__rattle.beginWindow(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
        false,
      );

      // Fire real CDP click + paw-tap animation
      if (!this.isWorkerTab) {
        await this.tabCdp
          .evaluate(`window.__rattle && window.__rattle.tapOverlay(${rectInfo.cx}, ${rectInfo.cy})`, false)
          .catch(() => {});
      }
      const clickDispatchedAt = Date.now();
      await this.tabCdp.clickAt(rectInfo.cx, rectInfo.cy);
      routeClicksExecuted += 1;
      this.hud.clicks += 1;
      controlStatus.set(control, { status: 'clicked', reason: 'CDP click dispatched' });

      // Wait 1–2 animation frames (35ms) for synchronous & microtask handlers, then inspect event-driven
      await sleep(35);

      // For target="_blank" links, allow Chrome up to 240ms to emit Target.attachedToTarget so child close runs reliably
      if (control.tagName === 'a' && control.target === '_blank') {
        const blankWaitUntil = Date.now() + 240;
        while (Date.now() < blankWaitUntil) {
          const foundTabs = this.isolation.createdPageTargets
            .slice(targetIdxBefore)
            .filter((t) => !t.openerId || t.openerId === this.tabTargetId);
          if (foundTabs.length > 0) {
            await sleep(60);
            break;
          }
          await sleep(30);
        }
      }

      this.isolation.throwIfChildIsolationFailed();
      const spawnedTabs = this.isolation.createdPageTargets
        .slice(targetIdxBefore)
        .filter((t) => !t.openerId || t.openerId === this.tabTargetId);
      for (const tab of spawnedTabs) {
        this.isolation.closeOwnedChildTarget(tab.targetId, this.tabCdp.client);
      }

      // Check full-document navigation / reload (or blocked cross-origin nav)
      let postNavState = await this.tabCdp
        .evaluate<{ href: string; token: string | undefined; hasProbe: boolean }>(
          '({ href: location.href, token: window.__vodrRattleDocToken, hasProbe: Boolean(window.__rattle) })',
          false,
        )
        .catch(() => ({ href: '', token: undefined, hasProbe: false }));

      // If a link triggered an in-flight Document navigation, wait briefly for commit/status
      const hasInFlightDoc = this.requests
        .slice(reqIdxBefore)
        .some((r) => r.resourceType === 'Document' && this.inFlightAppRequests.has(r.requestId));
      if (hasInFlightDoc && postNavState.token === docTokenBefore) {
        const navWaitUntil = Date.now() + 450;
        while (Date.now() < navWaitUntil) {
          await sleep(35);
          postNavState = await this.tabCdp
            .evaluate<{ href: string; token: string | undefined; hasProbe: boolean }>(
              '({ href: location.href, token: window.__vodrRattleDocToken, hasProbe: Boolean(window.__rattle) })',
              false,
            )
            .catch(() => ({ href: '', token: undefined, hasProbe: false }));
          if (postNavState.token !== docTokenBefore || !postNavState.hasProbe) break;
        }
      }

      const fullDocumentNavigated =
        postNavState.token !== docTokenBefore ||
        (Boolean(postNavState.href) && !urlsMatchExactRoute(postNavState.href, this.exercisedUrl));

      if (fullDocumentNavigated || !postNavState.hasProbe) {
        // Give destination document a moment to commit its status response if still in flight
        if (!this.responses.slice(resIdxBefore).some((r) => r.resourceType === 'Document')) {
          await sleep(180);
        }
        const navResponses = this.responses.slice(resIdxBefore);
        const badDoc = navResponses.find((r) => r.resourceType === 'Document' && r.status >= 400);
        if (badDoc) {
          const shot = await this.snapHighlight(rectInfo, `BROKEN ${badDoc.status}`, 'warn');
          await this.pinBadge(rectInfo, `BROKEN ${badDoc.status}`, 'warn');
          this.hud.potemkin += 1;
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'clicked',
            reason: `navigated to HTTP ${badDoc.status}`,
            sourceLocation: control.source,
            navigated: true,
            navStatus: badDoc.status,
            navUrl: badDoc.url,
            ...(shot ? { screenshot: shot } : {}),
            ...(precond?.applied ? { preconditionApplied: precond.applied } : {}),
            elapsedMs: Date.now() - clickStartedAt,
          });
        } else {
          // Ensure runtime mounted on destination page before Soft 404 check
          await this.ensureScriptsMounted().catch(() => {});
          const navSoft404 = await this.tabCdp
            .evaluate<Soft404CheckResult>('window.__rattle.checkSoft404()', false)
            .catch(() => null);
          const destUrl = postNavState.href || control.href || this.exercisedUrl;
          let shot: string | undefined;
          if (navSoft404?.isSoft404) {
            shot = await this.snapHighlight(rectInfo, 'SOFT 404', 'warn');
            await this.pinBadge(rectInfo, 'SOFT 404', 'warn');
            this.hud.potemkin += 1;
          }
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'clicked',
            reason: navSoft404?.isSoft404 ? 'navigated to soft 404' : 'navigated cleanly',
            sourceLocation: control.source,
            navigated: true,
            navUrl: destUrl,
            ...(navSoft404?.isSoft404 ? { soft404Dest: navSoft404 } : {}),
            ...(shot ? { screenshot: shot } : {}),
            ...(precond?.applied ? { preconditionApplied: precond.applied } : {}),
            elapsedMs: Date.now() - clickStartedAt,
          });
        }
        await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
        if (this.coverageOracle?.enabled && idleSampleMs > 0) {
          // Reload creates new V8 scriptIds for inline/app scripts — re-calibrate idle tickers & global listeners
          await this.calibrateV8Baseline(Math.min(130, idleSampleMs));
        }
        await this.updateHud();
        return { navigated: true };
      }

      let probe = await this.tabCdp.evaluate<ClickProbeResult>('window.__rattle.checkWindow()', false);
      await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
      this.isolation.drainProxyEvents();

      let openedModals = await this.inspectOpenModals(ignoreModalsForClick);

      const computeEffectSummary = (p: ClickProbeResult, modalsCount: number) => {
        const newReqs = this.requests.slice(reqIdxBefore);
        const newResps = this.responses.slice(resIdxBefore);
        const fetchBlockedNow = this.isolation.getFetchBlockedCount(this.tabCdp.sessionId) > fetchBlockedBefore;
        const writeHeldNow = this.isolation.getWriteHeldCount(this.tabCdp.sessionId) > writeHeldBefore;
        const newExs = this.exceptions.slice(exIdxBefore).filter((ex) => {
          if (fetchBlockedNow && /Failed to fetch|Load failed/i.test(ex.message)) {
            return false;
          }
          return true;
        });
        const newDlgs = tabDialogs.slice(dlgIdxBefore);
        const allDlgs = [...p.dialogs, ...newDlgs];
        const appReqs = newReqs.filter((r) => {
          try {
            return new URL(r.url).pathname !== '/favicon.ico';
          } catch {
            return !r.url.endsWith('/favicon.ico');
          }
        });
        const realNet = Math.max(appReqs.length, p.pageNetworkCalls.length);
        const rawHrefTrim = control.href.trim();
        const isRawStub =
          control.tagName === 'a' &&
          (rawHrefTrim === '' || rawHrefTrim === '#' || /^javascript:/i.test(rawHrefTrim));
        const goodScroll = p.scrollDelta > 8 && !isRawStub;
        const blankTab =
          spawnedTabs.length > 0 || (control.tagName === 'a' && control.target === '_blank' && !isRawStub);

        const nonDomEffect =
          p.inputValuesChanged ||
          p.popoverStateChanged ||
          p.detailsOrAriaChanged ||
          p.canvasChanged ||
          realNet > 0 ||
          fetchBlockedNow ||
          writeHeldNow ||
          p.urlChanged ||
          p.meaningfulHashChanged ||
          p.historyCalls > 0 ||
          goodScroll ||
          p.focusShiftedToOther ||
          p.windowOpenCalls > 0 ||
          blankTab ||
          p.storageWrites > 0 ||
          p.clipboardWrites > 0 ||
          p.downloadTriggered ||
          modalsCount > 0 ||
          newExs.length > 0;

        const hasPersistentVisual = p.visualDelta && !p.transientSelfOnly;
        const hasEffect = nonDomEffect || p.persistentDomChanged || hasPersistentVisual;

        return {
          newReqs,
          newResps,
          fetchBlockedNow,
          writeHeldNow,
          newExs,
          allDlgs,
          realNet,
          rawHrefTrim,
          isRawStub,
          nonDomEffect,
          hasEffect,
        };
      };

      let eff = computeEffectSummary(probe, openedModals.length);
      let effectiveHandler: 'none' | 'empty' | 'real' = probe.hasFrameworkHandler ?? 'none';
      const isReactOrVueManaged =
        control.source.framework === 'react' || control.source.framework === 'vue';
      let handlerInspected = false;
      let v8ExecutedFns: number | undefined;
      let v8Collected = false;
      let sawTransientSelfOnly = Boolean(probe.transientSelfOnly);
      let sawPreExistingTimer = Boolean(probe.preExistingTimerRan);
      let confirmedBackgroundTimer = false;

      const ensureHandlerInspected = async () => {
        if (handlerInspected) return;
        handlerInspected = true;
        const direct = await this.tabCdp.inspectDirectClickHandler(control.rattleId, control.source.selector);
        effectiveHandler = mergeHandlerKinds(effectiveHandler, direct);
      };

      const collectV8IfEnabled = async (): Promise<'none' | 'empty' | 'real' | null> => {
        if (!this.coverageOracle?.enabled) return null;
        if (v8Collected) return null;
        // Inspect direct & framework handlers BEFORE consulting V8 so an explicit 'empty' verdict
        // (e.g. onClick={() => {}}, onclick=";;;", Vue createInvoker wrapping null/[]/() => {})
        // or a React/Vue framework-managed 'none' is never masked by framework dispatch internals.
        await ensureHandlerInspected();
        v8Collected = true;
        const delta = await this.coverageOracle.collectClickDelta();
        v8ExecutedFns = delta.executedFns.length;
        const v8Kind = classifyClickCoverage(delta);
        const silentPreExistingTimer = sawPreExistingTimer && !eff.hasEffect && effectiveHandler === 'none';
        if (silentPreExistingTimer && delta.executedFns.length > 0) {
          this.coverageOracle.absorbClickDelta(delta);
        }
        const blockV8Promotion =
          sawTransientSelfOnly ||
          confirmedBackgroundTimer ||
          silentPreExistingTimer ||
          effectiveHandler === 'empty' ||
          (isReactOrVueManaged && effectiveHandler === 'none');
        if (!blockV8Promotion) {
          effectiveHandler = mergeHandlerKinds(effectiveHandler, v8Kind);
        }
        return v8Kind;
      };

      const refreshProbe = async () => {
        probe = await this.tabCdp.evaluate<ClickProbeResult>('window.__rattle.checkWindow()', false);
        if (probe.transientSelfOnly) {
          sawTransientSelfOnly = true;
        }
        if (probe.preExistingTimerRan) {
          sawPreExistingTimer = true;
        }
        await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
        this.isolation.drainProxyEvents();
        if (openedModals.length === 0) {
          openedModals = await this.inspectOpenModals(ignoreModalsForClick);
        }
        eff = computeEffectSummary(probe, openedModals.length);
      };

      // Drains in-flight & chained fetch/XHR requests (e.g. `await fetch('/step1'); await fetch('/step2')`)
      // with a 45ms micro-frame re-check after reaching 0 so chained responses are never misattributed.
      const drainChainedClickRequests = async () => {
        if (eff.fetchBlockedNow) return;
        const hadNetworkStart =
          this.requests.length > reqIdxBefore ||
          probe.pageNetworkCalls.length > 0 ||
          this.countInFlightClickRequests(clickDispatchedAt) > 0;
        let netAsync = await this.getAsyncStatus();
        if (!hadNetworkStart && netAsync.pendingFetches === 0 && netAsync.pendingXhrs === 0) {
          return;
        }
        const waitUntil = Math.min(clickPhaseDeadline, Date.now() + 1_200);
        while (Date.now() < waitUntil) {
          this.throwIfHardTimedOut();
          const inFlight = this.countInFlightClickRequests(clickDispatchedAt);
          netAsync = await this.getAsyncStatus();
          if (inFlight === 0 && netAsync.pendingFetches === 0 && netAsync.pendingXhrs === 0) {
            await sleep(45);
            const recheckInFlight = this.countInFlightClickRequests(clickDispatchedAt);
            const recheckAsync = await this.getAsyncStatus();
            if (
              recheckInFlight === 0 &&
              recheckAsync.pendingFetches === 0 &&
              recheckAsync.pendingXhrs === 0
            ) {
              break;
            }
            continue;
          }
          await sleep(25);
        }
        await refreshProbe();
      };

      // Event-driven wait for active async handles & in-flight requests (replaces blind sleeps!)
      const waitEventDrivenAsync = async (maxWaitMs: number) => {
        const asyncUntil = Math.min(clickPhaseDeadline, Date.now() + maxWaitMs);
        while (Date.now() < asyncUntil) {
          this.throwIfHardTimedOut();
          await sleep(30);
          await refreshProbe();
          if ((eff.hasEffect && !probe.transientSelfOnly) || eff.allDlgs.length > 0) {
            break;
          }
          const curAsync = await this.getAsyncStatus();
          const curInFlight = this.countInFlightClickRequests(clickDispatchedAt);
          if (curAsync.totalPending === 0 && curInFlight === 0) {
            // One micro-frame settle so microtask / Promise.then / chained fetch or setTimeout commits land
            await sleep(40);
            await refreshProbe();
            if ((eff.hasEffect && !probe.transientSelfOnly) || eff.allDlgs.length > 0) {
              break;
            }
            const settledAsync = await this.getAsyncStatus();
            const settledInFlight = this.countInFlightClickRequests(clickDispatchedAt);
            if (settledAsync.totalPending === 0 && settledInFlight === 0) {
              break;
            }
          }
        }
      };

      if (eff.hasEffect && !probe.transientSelfOnly) {
        // Fast path: effect already visible! Wait ONLY while:
        // (a) a non-blocked API request (or chained fetch/XHR) is still in flight, or
        // (b) a newly scheduled UI transition timer (e.g. Bootstrap 5 .modal.fade / .tab-pane.fade
        //     / .collapse.collapsing executeAfterTransition 150ms timer, HeadlessUI/MUI modal
        //     backdrop fade) or an unsettled modal backdrop is mid-animation.
        await drainChainedClickRequests();
        const postEffectAsync = await this.getAsyncStatus();
        const hasFreshTransitionTimer =
          postEffectAsync.pendingTimers > 0 && postEffectAsync.lastScheduledAt >= clickDispatchedAt - 25;
        const overlaySettledNow =
          openedModals.length > 0
            ? true
            : await this.tabCdp
                .evaluate<boolean>('window.__rattle.isOverlaySettled()', false)
                .catch(() => true);
        if (hasFreshTransitionTimer || !overlaySettledNow) {
          const settleUntil = Math.min(clickPhaseDeadline, Date.now() + 450);
          while (Date.now() < settleUntil) {
            this.throwIfHardTimedOut();
            await sleep(35);
            await refreshProbe();
            const curAsync = await this.getAsyncStatus();
            const stillTiming =
              curAsync.pendingTimers > 0 && curAsync.lastScheduledAt >= clickDispatchedAt - 25;
            const modalOrSettled =
              openedModals.length > 0 ||
              (await this.tabCdp
                .evaluate<boolean>('window.__rattle.isOverlaySettled()', false)
                .catch(() => true));
            if (!stillTiming && modalOrSettled) {
              break;
            }
          }
          // Drain any fetch/XHR launched by the transition/debounce timer (R2-ACC-2)
          await drainChainedClickRequests();
        }
      } else if (probe.transientSelfOnly) {
        // Ripple/focus-ring settle window (up to 650ms) to check if animation reverts or triggers real state
        const rippleUntil = Math.min(clickPhaseDeadline, Date.now() + 650);
        while (Date.now() < rippleUntil) {
          this.throwIfHardTimedOut();
          await sleep(45);
          await refreshProbe();
          if (eff.hasEffect && !probe.transientSelfOnly) break;
          if (!probe.transientSelfOnly && !eff.hasEffect) break;
        }
        if (eff.hasEffect && !probe.transientSelfOnly) {
          await drainChainedClickRequests();
        }
      } else if (!eff.hasEffect && eff.allDlgs.length === 0) {
        const asyncNow = await this.getAsyncStatus();
        const inFlightNow = this.countInFlightClickRequests(clickDispatchedAt);
        const hasNewAsync =
          inFlightNow > 0 ||
          (asyncNow.totalPending > 0 && asyncNow.lastScheduledAt >= clickDispatchedAt - 25);

        if (hasNewAsync) {
          // Wait event-driven up to 3,500ms until active timer/fetch/XHR/rAF settles!
          await waitEventDrivenAsync(3_500);
          if (eff.hasEffect && !probe.transientSelfOnly) {
            await drainChainedClickRequests();
          }
        } else if (this.coverageOracle?.enabled) {
          // V8 Precise Coverage fast-path causal oracle!
          await ensureHandlerInspected();
          await collectV8IfEnabled();
          if (effectiveHandler === 'real') {
            // Non-empty app function ran with 0 pending async handles: brief 140ms micro-grace
            const graceUntil = Math.min(clickPhaseDeadline, Date.now() + 140);
            while (Date.now() < graceUntil) {
              this.throwIfHardTimedOut();
              await sleep(35);
              await refreshProbe();
              if (eff.hasEffect && !probe.transientSelfOnly) break;
              const lateAsync = await this.getAsyncStatus();
              const lateInFlight = this.countInFlightClickRequests(clickDispatchedAt);
              if (
                lateInFlight > 0 ||
                (lateAsync.totalPending > 0 && lateAsync.lastScheduledAt >= clickDispatchedAt - 25)
              ) {
                await waitEventDrivenAsync(2_000);
                if (eff.hasEffect && !probe.transientSelfOnly) {
                  await drainChainedClickRequests();
                }
                break;
              }
            }
          }
          // If effectiveHandler is 'none' or 'empty' AND V8 confirms 0 non-empty app functions executed ->
          // confirmed dead in ~45-65ms without wasting 1,800ms!
        } else {
          // Legacy fallback when V8 coverage is unavailable (--attach with DevTools occupied or --no-v8-coverage)
          await ensureHandlerInspected();
          const extraBudgetMs = effectiveHandler === 'real' ? 1_850 : 220;
          const pollUntil = Math.min(clickPhaseDeadline, Date.now() + extraBudgetMs);
          while (Date.now() < pollUntil) {
            this.throwIfHardTimedOut();
            await sleep(100);
            await refreshProbe();
            if (eff.hasEffect && !probe.transientSelfOnly) break;
          }
        }
      }

      // Self-verifying periodic background-timer filter (defeats 1Hz / 1000ms clocks deterministically!)
      if (
        eff.hasEffect &&
        !eff.nonDomEffect &&
        probe.mutatedExternalSelectors.length >= 1 &&
        probe.mutatedExternalSelectors.length <= 2 &&
        Date.now() + 1_150 < clickPhaseDeadline
      ) {
        // Inspect direct/framework handler ONLY here — a 1Hz clock's V8 execution must not mask quiet-watch!
        await ensureHandlerInspected();
        if (effectiveHandler === 'none' || effectiveHandler === 'empty') {
          const watched = await this.tabCdp
            .evaluate<number>(
              `window.__rattle.beginQuietWatch(${JSON.stringify(probe.mutatedExternalSelectors)})`,
              false,
            )
            .catch(() => 0);
          if (watched > 0) {
            await sleep(1_080);
            const quietRes = await this.tabCdp
              .evaluate<{ hitCount: number; total: number; selectors?: string[] }>(
                'window.__rattle.endQuietWatch()',
                false,
              )
              .catch(() => ({ hitCount: 0, total: 0, selectors: [] as string[] }));
            for (const s of quietRes.selectors ?? []) this.persistedNoisySelectors.add(s);
            if (quietRes.hitCount > 0 && quietRes.hitCount >= quietRes.total) {
              confirmedBackgroundTimer = true;
              if (this.coverageOracle?.enabled) {
                await this.coverageOracle.absorbIntoBaseline();
              }
              await refreshProbe();
            }
          }
        }
      }

      // Finalize click window
      probe = await this.tabCdp.evaluate<ClickProbeResult>('window.__rattle.endWindow()', false);
      await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
      this.isolation.drainProxyEvents();
      if (openedModals.length === 0) {
        openedModals = await this.inspectOpenModals(ignoreModalsForClick);
      }
      eff = computeEffectSummary(probe, openedModals.length);
      this.consumedExceptionIdx = this.exceptions.length;

      // 1. Uncaught exceptions triggered by click
      for (const ex of eff.newExs) {
        this.hud.crashes += 1;
        const shot = await this.captureSweptScreenshot(
          'UNCAUGHT_EXCEPTION',
          control.source.selector,
          rectInfo,
          'CRASH!',
          'error',
        );
        this.emit({
          type: 'RuntimeExceptionObserved',
          ts: ex.ts,
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          message: ex.message,
          ...(ex.stack ? { stack: ex.stack } : {}),
          sourceLocation: control.source,
          selector: control.source.selector,
          duringAction: `clicking "${label}"`,
          ...(shot ? { screenshot: shot } : {}),
        });
      }

      // 2. Blank white-screen collapse
      if (initialBodyTextLen > 80 && probe.bodyTextLengthAfter === 0) {
        this.hud.crashes += 1;
        const wsShot = await this.snapHighlight(undefined, 'WHITE SCREEN', 'error');
        this.emit({
          type: 'ViewportSwept',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          width: this.activeVp.width,
          height: this.activeVp.height,
          overflows: [],
          textClips: [],
          overlaps: [],
          trappedModals: [],
          phantomTailwindZ: [],
          brokenAssets: [],
          localhostLeaks: [],
          whiteScreen: {
            bodyTextLengthBefore: probe.bodyTextLengthBefore,
            bodyTextLengthAfter: 0,
            detail: `after clicking "${label}" (${control.source.selector})`,
            selector: control.source.selector,
            triggerKind: 'click',
            ...(wsShot ? { screenshot: wsShot } : {}),
          },
        });
        this.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: control.source.selector,
          text: label,
          tag: control.tagName,
          disposition: 'clicked',
          reason: 'triggered white screen',
          sourceLocation: control.source,
          domChanged: true,
          elapsedMs: Date.now() - clickStartedAt,
        });
        await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
        if (this.coverageOracle?.enabled && idleSampleMs > 0) {
          await this.calibrateV8Baseline(Math.min(130, idleSampleMs));
        }
        return { navigated: true };
      }

      // 3. Probe controls INSIDE any newly opened dialog (up to depth 3) BEFORE dismissing!
      const dialogDepth = opts.dialogDepth ?? 0;
      const popoverDepth = opts.popoverDepth ?? 0;
      if (openedModals.length > 0 && dialogDepth < 3) {
        // Wait briefly for opening fade transitions (e.g. Bootstrap 5 _isTransitioning) so inner
        // controls are interactive and dismiss buttons / Escape are not ignored mid-animation.
        const modalOpenWaitUntil = Math.min(clickPhaseDeadline, Date.now() + 380);
        while (Date.now() < modalOpenWaitUntil) {
          const curAsync = await this.getAsyncStatus();
          const stillAnimating =
            curAsync.pendingTimers > 0 && curAsync.lastScheduledAt >= clickDispatchedAt - 25;
          if (!stillAnimating) break;
          await sleep(35);
        }
        const dialogControls =
          (await this.tabCdp
            .evaluate<DiscoveredControl[]>(
              `window.__rattle.discoverControls(${JSON.stringify({ insideDialogOnly: true, batchId: ++discoveryBatchSeq })})`,
              false,
            )
            .catch(() => [])) ?? [];
        for (const innerControl of orderControlsForPersona(dialogControls)) {
          if (Date.now() > clickPhaseDeadline) break;
          if (classifyDiscoveredControl(innerControl, { inDialog: true })) {
            await probeSingleControl(innerControl, { dialogDepth: dialogDepth + 1, popoverDepth });
          }
        }
        await this.closeAnyOpenModals();
      }

      // Probe controls inside newly opened native top-layer [popover]:popover-open (up to depth 3) (Acc R2-2)
      if (probe.popoverStateChanged && popoverDepth < 3) {
        const openPopoversNow =
          (await this.tabCdp.evaluate<string[]>('window.__rattle.listOpenPopovers()', false).catch(() => [])) ?? [];
        const newlyOpenedPopovers = openPopoversNow.filter((sel) => !preOpenPopoverSet.has(sel));
        if (newlyOpenedPopovers.length > 0) {
          const popControls =
            (await this.tabCdp
              .evaluate<DiscoveredControl[]>(
                `window.__rattle.discoverControls(${JSON.stringify({ insidePopoverOnly: true, batchId: ++discoveryBatchSeq })})`,
                false,
              )
              .catch(() => [])) ?? [];
          const levelPopControls: DiscoveredControl[] = [];
          for (const popControl of orderControlsForPersona(popControls)) {
            if (classifyDiscoveredControl(popControl, { inPopover: true })) {
              revealedByMap.set(popControl, control);
              levelPopControls.push(popControl);
            }
          }
          for (const popControl of levelPopControls) {
            if (Date.now() > clickPhaseDeadline) break;
            await probeSingleControl(popControl, { dialogDepth, popoverDepth: popoverDepth + 1 });
          }
          if (popoverDepth > 0) {
            await this.tabCdp
              .evaluate(
                `window.__rattle.hideSpecificPopovers(${JSON.stringify(newlyOpenedPopovers)}, ${JSON.stringify(preOpenPopovers.length)})`,
                false,
              )
              .catch(() => {});
          } else {
            await this.tabCdp.pressKey('Escape', 'Escape', 27).catch(() => {});
            await this.tabCdp.evaluate('window.__rattle.dismissOpenPopovers()', false).catch(() => {});
          }
          await sleep(50);
        }
      }

      // 4. Swallowed 4xx/5xx HTTP errors triggered by this click
      const failedApiResponses = eff.newResps.filter(
        (r) => r.status >= 400 && (r.resourceType === 'Fetch' || r.resourceType === 'XHR'),
      );
      if (failedApiResponses.length > 0) {
        await sleep(450);
        const errorUiAfter = (await this.tabCdp
          .evaluate<ErrorUiSnapshot>('window.__rattle.getErrorUiSnapshot()', false)
          .catch(() => null)) ?? { alerts: [], bodyText: '' };

        for (const badRes of failedApiResponses) {
          badRes.handledForSwallow = true;
          if (!hasNewErrorFeedback(errorUiBefore, errorUiAfter)) {
            const shot = await this.snapHighlight(rectInfo, `SWALLOWED ${badRes.status}`, 'warn');
            await this.pinBadge(rectInfo, `SWALLOWED ${badRes.status}`, 'warn');
            this.emit({
              type: 'SwallowedHttpErrorObserved',
              ts: Date.now(),
              route: this.currentRouteLabel,
              viewport: this.activeVp.name,
              method: badRes.method,
              url: badRes.url,
              status: badRes.status,
              selector: control.source.selector,
              text: label,
              sourceLocation: control.source,
              ...(shot ? { screenshot: shot } : {}),
            });
          }
        }
      }

      // 5. Track non-analytics mutating buttons for Rapid Double-Click test
      const hasControlLabel = Boolean(
        control.text || control.ariaLabel || control.ariaLabelledByText || control.title || control.childIconText,
      );
      const nonAnalyticsMutation =
        eff.newReqs.some(
          (r) => ['POST', 'PUT', 'PATCH'].includes(r.method) && !isAnalyticsOrTelemetryEndpoint(r.url),
        ) ||
        probe.pageNetworkCalls.some(
          (r) => ['POST', 'PUT', 'PATCH'].includes(r.method) && !isAnalyticsOrTelemetryEndpoint(r.url),
        );
      if (
        nonAnalyticsMutation &&
        (this.allowWrites || hasControlLabel) &&
        !clickedMutatingRattleIds.has(control.rattleId)
      ) {
        clickedMutatingRattleIds.add(control.rattleId);
        postCandidates.push(control);
      }

      // 6. Evaluate Causal Potemkin / Unsure / Keyboard A11y / SPA Soft-404 verdict -> emit ControlEvaluated
      let alertStubMessage: string | undefined;
      let consoleStubMessage: string | undefined;
      let disposition: ControlDispositionStatus = 'clicked';
      let reason = 'CDP click dispatched';
      let handlerKindForEvent: 'none' | 'empty' | 'real' | undefined;
      let keyboardInaccessible = false;
      let keyboardReason: string | undefined;
      let spaSoft404: Soft404CheckResult | null = null;
      let screenshot: string | undefined;
      let domChanged = Boolean(
        probe.persistentDomChanged ||
          (probe.visualDelta && !probe.transientSelfOnly) ||
          probe.inputValuesChanged ||
          probe.popoverStateChanged ||
          probe.detailsOrAriaChanged ||
          probe.canvasChanged ||
          probe.meaningfulHashChanged ||
          probe.historyCalls > 0 ||
          (probe.scrollDelta > 8 && !eff.isRawStub) ||
          probe.focusShiftedToOther ||
          probe.windowOpenCalls > 0 ||
          spawnedTabs.length > 0 ||
          (control.tagName === 'a' && control.target === '_blank' && !eff.isRawStub) ||
          probe.storageWrites > 0 ||
          probe.clipboardWrites > 0 ||
          probe.downloadTriggered ||
          openedModals.length > 0 ||
          eff.newExs.length > 0,
      );
      const networkChanged = eff.realNet > 0;
      const writeBlocked = eff.fetchBlockedNow || eff.writeHeldNow;

      if (eff.allDlgs.length > 0) {
        const stubDialog = eff.allDlgs.find((d) => ALERT_STUB_REGEX.test(d.message));
        const alertDialog = eff.allDlgs.find((d) => d.type === 'alert');
        const flaggedDialog = stubDialog ?? (!eff.hasEffect ? alertDialog : undefined);
        if (flaggedDialog) {
          alertStubMessage = flaggedDialog.message;
          reason = `stub ${flaggedDialog.type}()`;
          screenshot = await this.snapHighlight(rectInfo, 'POTEMKIN ALERT!', 'warn');
          await this.pinBadge(rectInfo, 'POTEMKIN ALERT!', 'warn');
          this.hud.potemkin += 1;
        } else {
          // Real non-stub confirm()/prompt() or alert with genuine effect is NOT dead
          domChanged = true;
        }
      } else if (!eff.hasEffect) {
        const stubConsole = probe.consoleCalls.find((c) => CONSOLE_STUB_REGEX.test(c.text));
        if (stubConsole) {
          consoleStubMessage = stubConsole.text;
          reason = 'console-only TODO stub';
          screenshot = await this.snapHighlight(rectInfo, 'CONSOLE TODO!', 'warn');
          await this.pinBadge(rectInfo, 'CONSOLE TODO!', 'warn');
          this.hud.potemkin += 1;
        } else if (eff.isRawStub) {
          handlerKindForEvent = 'none';
          reason = 'dead placeholder anchor';
          screenshot = await this.snapHighlight(rectInfo, 'DEAD LINK #', 'warn');
          await this.pinBadge(rectInfo, 'DEAD LINK #', 'warn');
          this.hud.potemkin += 1;
        } else {
          await ensureHandlerInspected();
          await collectV8IfEnabled();
          handlerKindForEvent = effectiveHandler;
          if (effectiveHandler === 'real') {
            disposition = 'unsure';
            reason = 'handler ran with no visible state change in current page state';
            controlStatus.set(control, { status: 'unsure', reason });
          } else {
            reason = 'no observable effect';
            screenshot = await this.snapHighlight(rectInfo, 'POTEMKIN!', 'warn');
            await this.pinBadge(rectInfo, 'POTEMKIN!', 'warn');
            this.hud.potemkin += 1;
          }
        }
      } else if (eff.hasEffect && eff.allDlgs.length === 0 && !probe.urlChanged) {
        // 7. Keyboard Accessibility Check on working non-semantic controls
        const kba = await this.tabCdp
          .evaluate<KeyboardA11yInspection>(
            `window.__rattle.inspectKeyboardA11y(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
            false,
          )
          .catch(() => null);
        if (kba?.nonSemantic) {
          if (!kba.focusable) {
            keyboardInaccessible = true;
            keyboardReason = `tabIndex=${kba.tabIndex} (missing tabindex="0" or semantic <button>/<a>)`;
            screenshot = await this.snapHighlight(kba.rect ?? rectInfo, 'NO KEYBOARD', 'info');
            await this.pinBadge(kba.rect ?? rectInfo, 'NO KEYBOARD', 'info');
          } else if (!kba.hasInlineKeyHandler) {
            const directKey = await this.tabCdp.inspectDirectKeyboardHandler(
              control.rattleId,
              control.source.selector,
            );
            if (directKey !== 'real') {
              keyboardInaccessible = true;
              keyboardReason = `has tabindex="${kba.tabIndex}" but lacks keydown/keyup/keypress Enter/Space handler`;
              screenshot = await this.snapHighlight(kba.rect ?? rectInfo, 'NO ENTER/SPACE', 'info');
              await this.pinBadge(kba.rect ?? rectInfo, 'NO ENTER/SPACE', 'info');
            }
          }
        }
      }

      // Check SPA client-router navigation for Soft 404 before returning cleanly
      if (probe.urlChanged) {
        const s404 = await this.tabCdp
          .evaluate<Soft404CheckResult>('window.__rattle.checkSoft404()', false)
          .catch(() => null);
        if (s404?.isSoft404) {
          spaSoft404 = s404;
          screenshot = await this.snapHighlight(rectInfo, 'SOFT 404', 'warn');
          await this.pinBadge(rectInfo, 'SOFT 404', 'warn');
          this.hud.potemkin += 1;
        }
      }

      this.emit({
        type: 'ControlEvaluated',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        selector: control.source.selector,
        text: label,
        tag: control.tagName,
        disposition,
        reason,
        sourceLocation: control.source,
        ...(screenshot ? { screenshot } : {}),
        ...(handlerKindForEvent ? { handlerKind: handlerKindForEvent } : {}),
        ...(v8ExecutedFns !== undefined ? { v8ExecutedFns } : {}),
        domChanged,
        networkChanged,
        navigated: probe.urlChanged,
        ...(probe.urlChanged ? { navUrl: probe.newHref || control.href || this.exercisedUrl } : {}),
        ...(spaSoft404 ? { soft404Dest: spaSoft404 } : {}),
        ...(alertStubMessage !== undefined ? { alertStubMessage } : {}),
        ...(consoleStubMessage !== undefined ? { consoleStubMessage } : {}),
        writeBlocked,
        ...(keyboardInaccessible ? { keyboardInaccessible: true, keyboardReason } : {}),
        ...(precond?.applied ? { preconditionApplied: precond.applied } : {}),
        elapsedMs: Date.now() - clickStartedAt,
      });

      if (probe.urlChanged) {
        await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
        if (this.coverageOracle?.enabled && idleSampleMs > 0) {
          await this.calibrateV8Baseline(Math.min(130, idleSampleMs));
        }
        await this.updateHud();
        return { navigated: true };
      }

      await this.updateHud();
      return { navigated: false };
    };

    const runQueueAtCurrentViewport = async (initialControls: DiscoveredControl[]) => {
      const queue: DiscoveredControl[] = [];
      for (const c of orderControlsForPersona(initialControls)) {
        if (classifyDiscoveredControl(c)) {
          queue.push(c);
        }
      }

      while (queue.length > 0) {
        if (Date.now() > clickPhaseDeadline) break;
        const control = queue.shift()!;
        const { navigated } = await probeSingleControl(control);

        // Dynamic depth-first re-discovery of newly revealed controls
        if (!navigated && Date.now() <= clickPhaseDeadline && seenControlKeys.size < MAX_CONTROLS) {
          const fresh =
            (await this.tabCdp
              .evaluate<DiscoveredControl[]>(
                `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
                false,
              )
              .catch(() => [])) ?? [];
          const newlyAdded: DiscoveredControl[] = [];
          for (const candidate of orderControlsForPersona(fresh)) {
            if (classifyDiscoveredControl(candidate)) {
              revealedByMap.set(candidate, control);
              newlyAdded.push(candidate);
            }
          }
          if (newlyAdded.length > 0) {
            queue.unshift(...newlyAdded);
          }
        }
      }
    };

    const mobileVp = this.options.viewports.find(
      (vp) => vp.width <= 480 && (vp.width !== this.activeVp.width || vp.height !== this.activeVp.height),
    );
    const probeMobileOnlyControls = async () => {
      if (!mobileVp || Date.now() > clickPhaseDeadline || seenControlKeys.size >= MAX_CONTROLS) return;
      const prevVp = this.activeVp;
      this.activeVp = mobileVp;
      await this.tabCdp.setViewport(mobileVp.width, mobileVp.height, mobileVp.isMobile);
      await sleep(140);
      const mobileControls =
        (await this.tabCdp
          .evaluate<DiscoveredControl[]>(
            `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
            false,
          )
          .catch(() => [])) ?? [];
      const mobileOnly = mobileControls.filter((c) => !seenControlKeys.has(controlKeyOf(c)));
      if (mobileOnly.length > 0) {
        await runQueueAtCurrentViewport(mobileOnly);
      }
      this.activeVp = prevVp;
      await this.tabCdp.setViewport(prevVp.width, prevVp.height, prevVp.isMobile);
      await sleep(100);
    };

    const primaryControlsRaw =
      (await this.tabCdp
        .evaluate<DiscoveredControl[]>(
          `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
          false,
        )
        .catch(() => [])) ?? [];

    let primaryControls = primaryControlsRaw;
    let runMobileProbe = true;
    if (recheckFilter) {
      if (recheckFilter.controlSelectors.size === 0) {
        primaryControls = [];
        runMobileProbe = false;
      } else {
        const directMatches = primaryControlsRaw.filter((c) =>
          recheckFilter.controlSelectors.has(c.source.selector),
        );
        const allTargetsDirectlyVisible = Array.from(recheckFilter.controlSelectors).every((sel) =>
          directMatches.some((c) => c.source.selector === sel),
        );
        if (allTargetsDirectlyVisible) {
          primaryControls = directMatches;
          runMobileProbe = false;
        }
      }
    }

    const waitForLazyControls = async () => {
      if (recheckFilter || Date.now() >= clickPhaseDeadline - 1_200) return;
      const initialAsync = await this.getAsyncStatus();
      const hasPendingLoadAsync =
        (initialAsync.initialPendingTimers ?? 0) > 0 ||
        initialAsync.pendingFetches > 0 ||
        initialAsync.pendingXhrs > 0;
      const hasLoadingUi = hasPendingLoadAsync
        ? true
        : Boolean(
            await this.tabCdp
              .evaluate<boolean>('window.__rattle.hasVisibleLoadingIndicator()', false)
              .catch(() => false),
          );
      if (!hasPendingLoadAsync && !hasLoadingUi) return;

      const waitUntil = Math.min(clickPhaseDeadline - 1_200, Date.now() + 6_500);
      while (Date.now() < waitUntil) {
        this.throwIfHardTimedOut();
        await sleep(140);
        const fresh =
          (await this.tabCdp
            .evaluate<DiscoveredControl[]>(
              `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
              false,
            )
            .catch(() => [])) ?? [];
        const unseen = fresh.filter((c) => {
          const k = controlKeyOf(c);
          return !seenControlKeys.has(k) || (disabledControlsByKey.has(k) && !c.disabled && !c.ariaDisabled);
        });
        if (unseen.length > 0) {
          await runQueueAtCurrentViewport(unseen);
          break;
        }
        const curAsync = await this.getAsyncStatus();
        const curLoadingUi = Boolean(
          await this.tabCdp
            .evaluate<boolean>('window.__rattle.hasVisibleLoadingIndicator()', false)
            .catch(() => false),
        );
        if (
          (curAsync.initialPendingTimers ?? 0) === 0 &&
          curAsync.pendingFetches === 0 &&
          curAsync.pendingXhrs === 0 &&
          !curLoadingUi
        ) {
          await sleep(80);
          const finalFresh =
            (await this.tabCdp
              .evaluate<DiscoveredControl[]>(
                `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
                false,
              )
              .catch(() => [])) ?? [];
          const finalUnseen = finalFresh.filter((c) => !seenControlKeys.has(controlKeyOf(c)));
          if (finalUnseen.length > 0) {
            await runQueueAtCurrentViewport(finalUnseen);
          }
          break;
        }
      }
    };

    const probeHoverMenus = async () => {
      if (recheckFilter || Date.now() >= clickPhaseDeadline) return;
      const triggers =
        (await this.tabCdp
          .evaluate<HoverTriggerInfo[]>('window.__rattle.discoverHoverTriggers()', false)
          .catch(() => [])) ?? [];
      if (triggers.length === 0) return;

      for (const trigger of triggers.slice(0, 12)) {
        if (Date.now() > clickPhaseDeadline) break;
        const trigRect = await this.tabCdp
          .evaluate<{ cx: number; cy: number } | null>(
            `window.__rattle.focusHoverTrigger(${JSON.stringify(trigger.hoverId)}, ${JSON.stringify(trigger.hasTabIndex)})`,
            false,
          )
          .catch(() => null);
        if (!trigRect) continue;
        await this.tabCdp.moveMouse(trigRect.cx, trigRect.cy);
        await sleep(80);
        const fresh =
          (await this.tabCdp
            .evaluate<DiscoveredControl[]>(
              `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
              false,
            )
            .catch(() => [])) ?? [];
        const revealed = fresh.filter((c) => !seenControlKeys.has(controlKeyOf(c)));
        if (revealed.length > 0) {
          for (const item of revealed) {
            hoverTriggerMap.set(item, trigger);
          }
          await runQueueAtCurrentViewport(revealed);
        }
        await this.tabCdp.moveMouse(1, 1);
        await this.tabCdp
          .evaluate('if (document.activeElement && document.activeElement.blur) document.activeElement.blur()', false)
          .catch(() => {});
        await sleep(30);
      }
    };

    const probeSameOriginIframes = async () => {
      if (recheckFilter || Date.now() >= clickPhaseDeadline) return;
      const iframeControls =
        (await this.tabCdp
          .evaluate<SameOriginIframeControl[]>('window.__rattle.discoverSameOriginIframeControls()', false)
          .catch(() => [])) ?? [];
      if (iframeControls.length === 0) return;

      for (const ic of iframeControls) {
        if (Date.now() > clickPhaseDeadline) {
          routeBlockedCount += 1;
          this.emit({
            type: 'ControlDiscovered',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: ic.selector,
            text: ic.text || ic.ariaLabel || ic.selector,
            tag: ic.tagName,
            ...(ic.role ? { role: ic.role } : {}),
            ...(ic.href ? { href: ic.href } : {}),
          });
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: ic.selector,
            text: ic.text || ic.ariaLabel || ic.selector,
            tag: ic.tagName,
            disposition: 'unattempted',
            reason: 'click phase deadline',
          });
          continue;
        }

        const label = ic.text || ic.ariaLabel || ic.selector;
        routeControlsDiscovered += 1;
        this.emit({
          type: 'ControlDiscovered',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: ic.selector,
          text: label,
          tag: ic.tagName,
          ...(ic.role ? { role: ic.role } : {}),
          ...(ic.href ? { href: ic.href } : {}),
        });

        if (ic.disabled || ic.ariaDisabled) {
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: ic.selector,
            text: label,
            tag: ic.tagName,
            disposition: 'intentional-skip',
            reason: 'disabled',
          });
          continue;
        }

        if (ic.tagName === 'a' && ic.href && !isWithinAllowedOrigin(ic.href, this.targetOrigin)) {
          pendingSafetySkips.push({
            selector: ic.selector,
            text: label,
            reason: `External origin blocked by origin lock (${ic.href})`,
            matchedRule: 'origin-lock',
            category: 'external-origin',
          });
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: ic.selector,
            text: label,
            tag: ic.tagName,
            disposition: 'intentional-skip',
            reason: 'external-origin safety guard',
          });
          continue;
        }

        if (!this.options.allowDestructive) {
          const guard = checkDestructiveControl({
            text: ic.text,
            ariaLabel: ic.ariaLabel,
            ariaLabelledByText: ic.ariaLabelledByText,
            childIconText: ic.childIconText,
            title: ic.title,
            id: ic.id,
            name: ic.name,
            href: ic.href,
            className: ic.className,
            dataTestId: ic.dataTestId,
            dataAction: ic.dataAction,
          });
          if (guard.blocked) {
            pendingSafetySkips.push({
              selector: ic.selector,
              text: label,
              reason: guard.reason ?? 'Matched destructive guard',
              matchedRule: guard.matchedRule ?? 'destructive',
              category: 'destructive',
            });
            this.emit({
              type: 'ControlEvaluated',
              ts: Date.now(),
              route: this.currentRouteLabel,
              viewport: this.activeVp.name,
              selector: ic.selector,
              text: label,
              tag: ic.tagName,
              disposition: 'intentional-skip',
              reason: 'destructive safety guard',
            });
            continue;
          }
        }

        const liveRect = await this.tabCdp
          .evaluate<(BoundingBox & { cx: number; cy: number }) | null>(
            `window.__rattle.scrollAndLocateIframeControl(${JSON.stringify(ic.iframeId)}, ${JSON.stringify(ic.rattleId)})`,
            false,
          )
          .catch(() => null);
        if (!liveRect) {
          routeBlockedCount += 1;
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: ic.selector,
            text: label,
            tag: ic.tagName,
            disposition: 'unavailable',
            reason: 'iframe control unavailable',
          });
          continue;
        }

        const startedAt = Date.now();
        const reqBefore = this.requests.length;
        const exBefore = this.exceptions.length;
        const tabDialogs = this.isWorkerTab ? this.workerDialogs : this.isolation.cdpDialogs;
        const dlgBefore = tabDialogs.length;
        const fetchBlockedBefore = this.isolation.getFetchBlockedCount(this.tabCdp.sessionId);
        const writeHeldBefore = this.isolation.getWriteHeldCount(this.tabCdp.sessionId);

        await this.tabCdp
          .evaluate(
            `window.__rattle.beginIframeClickProbe(${JSON.stringify(ic.iframeId)}, ${JSON.stringify(ic.rattleId)})`,
            false,
          )
          .catch(() => false);
        await this.tabCdp.clickAt(liveRect.cx, liveRect.cy);
        routeClicksExecuted += 1;
        this.hud.clicks += 1;
        await sleep(220);

        const iframeRes =
          (await this.tabCdp
            .evaluate<IframeClickProbeResult>('window.__rattle.endIframeClickProbe()', false)
            .catch(() => null)) ?? {
            domChanged: false,
            urlChanged: false,
            newHref: '',
            oldHref: '',
            mutations: 0,
            hasHandler: ic.hasInlineOrFrameworkHandler,
          };

        await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
        this.isolation.drainProxyEvents();

        const realNet = this.requests.slice(reqBefore).filter((r) => !isAnalyticsOrTelemetryEndpoint(r.url)).length;
        const newExs = this.exceptions.slice(exBefore);
        const newDlgs = tabDialogs.slice(dlgBefore);
        const writeBlocked =
          this.isolation.getFetchBlockedCount(this.tabCdp.sessionId) > fetchBlockedBefore ||
          this.isolation.getWriteHeldCount(this.tabCdp.sessionId) > writeHeldBefore;
        const domChanged = iframeRes.domChanged || newExs.length > 0;
        const hasEffect = domChanged || realNet > 0 || iframeRes.urlChanged || writeBlocked || newDlgs.length > 0;

        let disposition: ControlDispositionStatus = 'clicked';
        let reason = 'CDP click dispatched in same-origin iframe';
        let handlerKind: 'none' | 'empty' | 'real' | undefined;
        let screenshot: string | undefined;

        if (!hasEffect) {
          let hKind = iframeRes.hasHandler;
          if (hKind !== 'real') {
            const directKind = await this.tabCdp.inspectIframeClickHandler(ic.iframeId, ic.rattleId);
            if (directKind === 'real') hKind = 'real';
            else if (directKind === 'empty' && hKind === 'none') hKind = 'empty';
          }
          handlerKind = hKind;
          if (hKind === 'real') {
            disposition = 'unsure';
            reason = 'handler ran with no visible state change in current page state';
          } else {
            reason = 'no observable effect in same-origin iframe';
            screenshot = await this.snapHighlight(liveRect, 'POTEMKIN!', 'warn');
            this.hud.potemkin += 1;
          }
        }

        this.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: this.currentRouteLabel,
          viewport: this.activeVp.name,
          selector: ic.selector,
          text: label,
          tag: ic.tagName,
          disposition,
          reason,
          sourceLocation: ic.source,
          ...(screenshot ? { screenshot } : {}),
          ...(handlerKind ? { handlerKind } : {}),
          domChanged,
          networkChanged: realNet > 0,
          navigated: iframeRes.urlChanged,
          ...(iframeRes.urlChanged ? { navUrl: iframeRes.newHref } : {}),
          writeBlocked,
          elapsedMs: Date.now() - startedAt,
        });
      }
    };

    if (this.options.persona === 'toddler' && mobileVp && runMobileProbe) {
      await probeMobileOnlyControls();
      await runQueueAtCurrentViewport(primaryControls);
      await waitForLazyControls();
      await probeHoverMenus();
      await probeSameOriginIframes();
    } else {
      await runQueueAtCurrentViewport(primaryControls);
      await waitForLazyControls();
      await probeHoverMenus();
      await probeSameOriginIframes();
      if (runMobileProbe) {
        await probeMobileOnlyControls();
      }
    }

    if (this.captureMediaFrame) {
      await this.captureMediaFrame().catch(() => {});
    }

    // Emit unattempted deadline dispositions for any queued controls not reached before clickPhaseDeadline
    for (const [control, st] of controlStatus.entries()) {
      if (st.status !== 'unattempted') continue;
      routeBlockedCount += 1;
      this.emit({
        type: 'ControlEvaluated',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        selector: control.source.selector,
        text: labelOf(control),
        tag: control.tagName,
        disposition: 'unattempted',
        reason: st.reason,
      });
    }
    for (const item of pendingSafetySkips) {
      this.emit({
        type: 'GuardSkipped',
        ts: Date.now(),
        route: this.currentRouteLabel,
        selector: item.selector,
        text: item.text,
        reason: item.reason,
        matchedRule: item.matchedRule,
        category: item.category,
      });
    }

    // =========================================================================
    // PHASE C: Hostile Input & Crash Form Fuzzer
    // =========================================================================
    if (!recheckFilter || recheckFilter.checkForms) {
      this.progress('Fuzzing forms with hostile inputs...');
      await this.ensureOnTargetUrl();
      const formsRaw =
        (await this.tabCdp.evaluate<DiscoveredForm[]>('window.__rattle.discoverForms()', false).catch(() => [])) ?? [];
      const forms =
        recheckFilter && recheckFilter.formSelectors.size > 0
          ? formsRaw.filter(
              (f) =>
                recheckFilter.formSelectors.has(f.selector) ||
                (f.submitSelector ? recheckFilter.formSelectors.has(f.submitSelector) : false),
            )
          : formsRaw;
      const observedFormSubmitIds = new Set(
        forms.map((f) => f.submitRattleId).filter((id): id is string => Boolean(id)),
      );
      const observedFormSubmitSelectors = new Set(
        forms.map((f) => f.submitSelector).filter((s): s is string => Boolean(s)),
      );

      for (const form of forms) {
        if (Date.now() > fuzzPhaseDeadline) break;

        if (!this.options.allowDestructive) {
          const guard = checkDestructiveControl({
            text: form.submitText,
            ariaLabel: [form.submitAriaLabel, form.ariaLabel].filter(Boolean).join(' '),
            ariaLabelledByText: [form.submitAriaLabelledByText, form.ariaLabelledByText].filter(Boolean).join(' '),
            childIconText: form.submitChildIconText,
            title: form.submitTitle,
            id: form.submitId,
            name: form.submitName,
            className: form.submitClassName,
            dataTestId: form.submitDataTestId,
            dataAction: form.submitDataAction,
            formAction: [form.submitFormAction, form.action].filter(Boolean).join(' '),
            formMethod: form.submitFormMethod || form.method,
            formId: form.id,
            formClassName: form.className,
            formTestId: form.dataTestId,
          });
          if (guard.blocked) {
            this.emit({
              type: 'GuardSkipped',
              ts: Date.now(),
              route: this.currentRouteLabel,
              selector: form.submitSelector || form.selector,
              text:
                form.submitText ||
                form.submitAriaLabel ||
                form.submitChildIconText ||
                form.id ||
                form.selector,
              reason: guard.reason ?? 'Destructive form submit blocked',
              matchedRule: guard.matchedRule ?? 'destructive',
              category: 'destructive',
            });
            resolveDeferred(
              form.submitRattleId,
              'intentional-skip',
              'destructive form safety guard',
              undefined,
              form.submitSelector,
            );
            continue;
          }
        }

        const formPayloads =
          this.options.persona === 'gremlin'
            ? [...HOSTILE_PAYLOADS, ...GREMLIN_EXTRA_PAYLOADS]
            : HOSTILE_PAYLOADS;

        let formPayloadsRun = 0;
        let formHadAnyEffect = false;
        let formSubmitClickedOnce = false;
        let formSubmitRectForShot: BoundingBox | undefined;
        let formFirstCrashMsg: string | undefined;
        let formCrashScreenshot: string | undefined;
        const formExtraCrashMsgs = new Set<string>();
        let formBlockedReason: string | undefined;
        const tabDialogsForForm = this.isWorkerTab ? this.workerDialogs : this.isolation.cdpDialogs;

        for (const payload of formPayloads) {
          if (Date.now() > fuzzPhaseDeadline) break;

          const filledRect = await this.tabCdp.evaluate<BoundingBox | null>(
            `window.__rattle.fillForm(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify(payload.value)}, ${JSON.stringify(payload.numericSafe)}, ${JSON.stringify(form.selector)})`,
            false,
          );
          if (!filledRect) {
            if (formPayloadsRun === 0) {
              formBlockedReason = 'form inputs unavailable';
              resolveDeferred(
                form.submitRattleId,
                'unavailable',
                'form inputs unavailable',
                undefined,
                form.submitSelector,
              );
            }
            break;
          }

          const exBefore = this.exceptions.length;
          const reqBeforeSubmit = this.requests.length;
          const dlgBeforeSubmit = tabDialogsForForm.length;
          const targetIdxBeforeSubmit = this.isolation.createdPageTargets.length;
          const fetchBlockedBeforeSubmit = this.isolation.getFetchBlockedCount(this.tabCdp.sessionId);
          const writeHeldBeforeSubmit = this.isolation.getWriteHeldCount(this.tabCdp.sessionId);
          const docTokenBefore = await this.stampDocToken();
          const bodyBefore =
            (await this.tabCdp
              .evaluate<number>('(document.body ? document.body.innerText : "").trim().length', false)
              .catch(() => 0)) ?? 0;

          if (form.submitRattleId) {
            const preSubmit = await this.inspectAndGuardBeforeClick(form.submitRattleId, form.submitSelector);
            if (!preSubmit.allowed) {
              if (preSubmit.reason === 'occluded') {
                resolveDeferred(
                  form.submitRattleId,
                  'blocked',
                  'form submit occluded at click point',
                  preSubmit.blockedBy,
                  form.submitSelector,
                );
              } else if (preSubmit.reason === 'unavailable') {
                resolveDeferred(
                  form.submitRattleId,
                  'unavailable',
                  'form submit unavailable',
                  undefined,
                  form.submitSelector,
                );
              } else {
                resolveDeferred(
                  form.submitRattleId,
                  'intentional-skip',
                  `live ${preSubmit.reason} safety guard`,
                  undefined,
                  form.submitSelector,
                );
              }
              break;
            }
            const btnRect = preSubmit.rect;
            formSubmitRectForShot = btnRect;
            await this.tabCdp
              .evaluate(
                `window.__rattle.beginWindow(${JSON.stringify(form.submitRattleId)}, ${JSON.stringify(form.submitSelector ?? '')})`,
                false,
              )
              .catch(() => {});
            if (!this.isWorkerTab) {
              await this.tabCdp
                .evaluate(`window.__rattle && window.__rattle.tapOverlay(${btnRect.cx}, ${btnRect.cy})`, false)
                .catch(() => {});
            }
            await this.tabCdp.clickAt(btnRect.cx, btnRect.cy);
            routeClicksExecuted += 1;
            this.hud.clicks += 1;
            formSubmitClickedOnce = true;
          } else {
            const liveForm = await this.tabCdp.evaluate<LiveElementSnapshot | null>(
              `window.__rattle.liveFormInspect(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify(form.selector)})`,
              false,
            );
            if (!liveForm || !this.evaluateLiveElementSafety(liveForm, 'target').allowed) {
              break;
            }
            await this.tabCdp
              .evaluate(
                `window.__rattle.beginWindow(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify(form.selector)})`,
                false,
              )
              .catch(() => {});
            await this.tabCdp.pressKey('Enter', 'Enter', 13);
            formSubmitClickedOnce = true;
          }

          formPayloadsRun += 1;
          await sleep(240);
          this.isolation.throwIfChildIsolationFailed();
          await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
          this.isolation.drainProxyEvents();

          const formProbe = await this.tabCdp
            .evaluate<ClickProbeResult>('window.__rattle.endWindow()', false)
            .catch(() => null);

          for (const tab of this.isolation.createdPageTargets
            .slice(targetIdxBeforeSubmit)
            .filter((t) => !t.openerId || t.openerId === this.tabTargetId)) {
            this.isolation.closeOwnedChildTarget(tab.targetId, this.tabCdp.client);
          }

          const fetchBlockedDuringSubmit =
            this.isolation.getFetchBlockedCount(this.tabCdp.sessionId) > fetchBlockedBeforeSubmit;
          const writeHeldDuringSubmit =
            this.isolation.getWriteHeldCount(this.tabCdp.sessionId) > writeHeldBeforeSubmit;
          const netDuringSubmit =
            this.requests.slice(reqBeforeSubmit).filter((r) => !isAnalyticsOrTelemetryEndpoint(r.url)).length > 0;
          const dlgDuringSubmit = tabDialogsForForm.length > dlgBeforeSubmit;
          const newExs = this.exceptions.slice(exBefore).filter((ex) => {
            if (fetchBlockedDuringSubmit && /Failed to fetch|Load failed/i.test(ex.message)) {
              return false;
            }
            return true;
          });
          this.consumedExceptionIdx = this.exceptions.length;

          if (
            fetchBlockedDuringSubmit ||
            writeHeldDuringSubmit ||
            netDuringSubmit ||
            dlgDuringSubmit ||
            newExs.length > 0 ||
            Boolean(
              formProbe &&
                (formProbe.persistentDomChanged ||
                  formProbe.inputValuesChanged ||
                  formProbe.popoverStateChanged ||
                  formProbe.detailsOrAriaChanged ||
                  formProbe.canvasChanged ||
                  formProbe.urlChanged ||
                  formProbe.historyCalls > 0 ||
                  formProbe.storageWrites > 0 ||
                  formProbe.clipboardWrites > 0 ||
                  formProbe.downloadTriggered ||
                  formProbe.dialogs.length > 0),
            )
          ) {
            formHadAnyEffect = true;
          }

          for (const ex of newExs) {
            this.hud.crashes += 1;
            if (formFirstCrashMsg === undefined) {
              formFirstCrashMsg = ex.message;
              formCrashScreenshot = await this.snapHighlight(filledRect, 'CRASH!', 'error');
              await this.pinBadge(filledRect, 'CRASH!', 'error');
            } else if (ex.message !== formFirstCrashMsg && !formExtraCrashMsgs.has(ex.message)) {
              formExtraCrashMsgs.add(ex.message);
              const extraShot =
                formCrashScreenshot ?? (await this.snapHighlight(filledRect, 'CRASH!', 'error'));
              this.emit({
                type: 'RuntimeExceptionObserved',
                ts: ex.ts,
                route: this.currentRouteLabel,
                viewport: this.activeVp.name,
                message: ex.message,
                ...(ex.stack ? { stack: ex.stack } : {}),
                sourceLocation: form.source,
                selector: form.selector,
                duringAction: `submitting ${form.selector} (${payload.label})`,
                ...(extraShot ? { screenshot: extraShot } : {}),
              });
            }
          }

          const postSubmit = await this.tabCdp
            .evaluate<{ href: string; token: string | undefined; bodyLen: number }>(
              '({ href: location.href, token: window.__vodrRattleDocToken, bodyLen: (document.body ? document.body.innerText : "").trim().length })',
              false,
            )
            .catch(() => ({ href: '', token: undefined, bodyLen: 0 }));

          if (postSubmit.token !== docTokenBefore || !urlsMatchExactRoute(postSubmit.href, this.exercisedUrl)) {
            formHadAnyEffect = true;
            await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
            continue;
          }

          if (bodyBefore > 80 && postSubmit.bodyLen === 0) {
            formHadAnyEffect = true;
            this.hud.crashes += 1;
            const wsShot = await this.snapHighlight(undefined, 'WHITE SCREEN', 'error');
            this.emit({
              type: 'ViewportSwept',
              ts: Date.now(),
              route: this.currentRouteLabel,
              viewport: this.activeVp.name,
              width: this.activeVp.width,
              height: this.activeVp.height,
              overflows: [],
              textClips: [],
              overlaps: [],
              trappedModals: [],
              phantomTailwindZ: [],
              brokenAssets: [],
              localhostLeaks: [],
              whiteScreen: {
                bodyTextLengthBefore: bodyBefore,
                bodyTextLengthAfter: 0,
                detail: `submitting ${form.selector} with ${payload.label}`,
                selector: form.source.selector,
                triggerKind: 'form',
                ...(wsShot ? { screenshot: wsShot } : {}),
              },
            });
            await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
            break;
          }
        }

        // Liveness probe: if all hostile payloads produced zero observable effect (e.g. HTML5 email
        // validation blocked hostile values OR the form's submit handler is a dead e.preventDefault() stub),
        // run one silent type-valid submission without changing payloadsTested counts.
        if (
          formSubmitClickedOnce &&
          !formHadAnyEffect &&
          formFirstCrashMsg === undefined &&
          !formBlockedReason &&
          Date.now() <= fuzzPhaseDeadline + 1_500
        ) {
          const validFilled = await this.tabCdp
            .evaluate<BoundingBox | null>(
              `window.__rattle.fillForm(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify({ value: 'Rattle test', numericSafe: true, validFill: true, fallbackSelector: form.selector })})`,
              false,
            )
            .catch(() => null);
          if (validFilled) {
            const reqBeforeValid = this.requests.length;
            const exBeforeValid = this.exceptions.length;
            const dlgBeforeValid = tabDialogsForForm.length;
            const fetchBlockedBeforeValid = this.isolation.getFetchBlockedCount(this.tabCdp.sessionId);
            const writeHeldBeforeValid = this.isolation.getWriteHeldCount(this.tabCdp.sessionId);
            const docTokenBeforeValid = await this.stampDocToken();

            if (form.submitRattleId) {
              const preValid = await this.inspectAndGuardBeforeClick(form.submitRattleId, form.submitSelector);
              if (preValid.allowed) {
                formSubmitRectForShot = preValid.rect;
                await this.tabCdp
                  .evaluate(
                    `window.__rattle.beginWindow(${JSON.stringify(form.submitRattleId)}, ${JSON.stringify(form.submitSelector ?? '')})`,
                    false,
                  )
                  .catch(() => {});
                await this.tabCdp.clickAt(preValid.rect.cx, preValid.rect.cy);
              }
            } else {
              await this.tabCdp
                .evaluate(
                  `window.__rattle.beginWindow(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify(form.selector)})`,
                  false,
                )
                .catch(() => {});
              await this.tabCdp.pressKey('Enter', 'Enter', 13);
            }

            await sleep(260);
            await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
            this.isolation.drainProxyEvents();
            const validProbe = await this.tabCdp
              .evaluate<ClickProbeResult>('window.__rattle.endWindow()', false)
              .catch(() => null);
            const postValid = await this.tabCdp
              .evaluate<{ href: string; token: string | undefined }>(
                '({ href: location.href, token: window.__vodrRattleDocToken })',
                false,
              )
              .catch(() => ({ href: '', token: undefined }));

            const navValid =
              postValid.token !== docTokenBeforeValid || !urlsMatchExactRoute(postValid.href, this.exercisedUrl);
            const validNet =
              this.requests.slice(reqBeforeValid).filter((r) => !isAnalyticsOrTelemetryEndpoint(r.url)).length > 0;
            const validWriteBlocked =
              this.isolation.getFetchBlockedCount(this.tabCdp.sessionId) > fetchBlockedBeforeValid ||
              this.isolation.getWriteHeldCount(this.tabCdp.sessionId) > writeHeldBeforeValid;
            const validEffect =
              navValid ||
              validNet ||
              validWriteBlocked ||
              this.exceptions.length > exBeforeValid ||
              tabDialogsForForm.length > dlgBeforeValid ||
              Boolean(
                validProbe &&
                  (validProbe.persistentDomChanged ||
                    validProbe.inputValuesChanged ||
                    validProbe.popoverStateChanged ||
                    validProbe.detailsOrAriaChanged ||
                    validProbe.canvasChanged ||
                    validProbe.urlChanged ||
                    validProbe.historyCalls > 0 ||
                    validProbe.storageWrites > 0 ||
                    validProbe.clipboardWrites > 0 ||
                    validProbe.downloadTriggered ||
                    validProbe.dialogs.length > 0),
              );
            if (validEffect) {
              formHadAnyEffect = true;
            }
            if (navValid) {
              await this.navigateAndWait(this.exercisedUrl, this.exercisedUrl);
            }
          }
        }

        if (formSubmitClickedOnce) {
          if (formHadAnyEffect || formFirstCrashMsg !== undefined) {
            resolveDeferred(
              form.submitRattleId,
              'clicked',
              'form submit clicked during fuzz',
              undefined,
              form.submitSelector,
            );
          } else {
            const formSubmitHandler = await this.tabCdp.inspectDirectFormSubmitHandler(
              form.rattleFormId,
              form.selector,
            );
            const btnClickHandler = form.submitRattleId
              ? await this.tabCdp.inspectDirectClickHandler(form.submitRattleId, form.submitSelector)
              : 'none';
            const isRealFormHandler = formSubmitHandler === 'real' || btnClickHandler === 'real';

            const matchedControls = new Set<DiscoveredControl>();
            if (form.submitRattleId) {
              for (const c of deferredControlsById.get(form.submitRattleId) ?? []) matchedControls.add(c);
            }
            if (form.submitSelector) {
              for (const c of deferredControlsBySelector.get(form.submitSelector) ?? []) matchedControls.add(c);
            }

            const deadShot = isRealFormHandler
              ? undefined
              : await this.snapHighlight(formSubmitRectForShot ?? form.rect, 'DEAD FORM!', 'warn');
            if (!isRealFormHandler) {
              this.hud.potemkin += 1;
            }

            if (matchedControls.size > 0) {
              for (const control of matchedControls) {
                const disp: ControlDispositionStatus = isRealFormHandler ? 'unsure' : 'clicked';
                const rsn = isRealFormHandler
                  ? 'form submit handler ran with no visible state change in current page state'
                  : 'dead form submit produced no observable effect';
                controlStatus.set(control, { status: disp, reason: rsn });
                this.emit({
                  type: 'ControlEvaluated',
                  ts: Date.now(),
                  route: this.currentRouteLabel,
                  viewport: this.activeVp.name,
                  selector: control.source.selector,
                  text: labelOf(control),
                  tag: control.tagName,
                  disposition: disp,
                  reason: rsn,
                  sourceLocation: control.source,
                  ...(deadShot ? { screenshot: deadShot } : {}),
                  handlerKind: isRealFormHandler ? 'real' : 'empty',
                  domChanged: false,
                  networkChanged: false,
                  navigated: false,
                  writeBlocked: false,
                });
              }
            } else {
              const disp: ControlDispositionStatus = isRealFormHandler ? 'unsure' : 'clicked';
              const rsn = isRealFormHandler
                ? 'form submit handler ran with no visible state change in current page state'
                : 'dead form submit produced no observable effect';
              this.emit({
                type: 'ControlEvaluated',
                ts: Date.now(),
                route: this.currentRouteLabel,
                viewport: this.activeVp.name,
                selector: form.submitSelector || form.selector,
                text: form.submitText || form.selector,
                tag: form.submitSelector ? 'button' : 'form',
                disposition: disp,
                reason: rsn,
                sourceLocation: form.source,
                ...(deadShot ? { screenshot: deadShot } : {}),
                handlerKind: isRealFormHandler ? 'real' : 'empty',
                domChanged: false,
                networkChanged: false,
                navigated: false,
                writeBlocked: false,
              });
            }
          }
        }

        if (formPayloadsRun > 0 || formFirstCrashMsg !== undefined || formBlockedReason !== undefined) {
          if (formPayloadsRun > 0 || formFirstCrashMsg !== undefined) {
            routeFormsFuzzed += 1;
          }
          this.emit({
            type: 'FormEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: form.selector,
            text: form.submitText || form.selector,
            payloadsRun: formPayloadsRun,
            crashed: formFirstCrashMsg !== undefined,
            ...(formFirstCrashMsg !== undefined ? { errorMessage: formFirstCrashMsg } : {}),
            sourceLocation: form.source,
            ...(formCrashScreenshot ? { screenshot: formCrashScreenshot } : {}),
            ...(formBlockedReason ? { blockedReason: formBlockedReason } : {}),
          });
        }
        await this.updateHud();
      }

      // Resolve any deferred form submits that were never submitted in Phase C
      for (const [submitId, controls] of deferredControlsById) {
        for (const control of controls) {
          if (controlStatus.get(control)?.status !== 'deferred') continue;
          const seenInFuzzPhase =
            observedFormSubmitIds.has(submitId) || observedFormSubmitSelectors.has(control.source.selector);
          const finalStatus: ControlDispositionStatus = seenInFuzzPhase ? 'unattempted' : 'unavailable';
          const finalReason = seenInFuzzPhase
            ? 'form fuzz phase ended without submission'
            : 'form absent from fuzz phase';
          controlStatus.set(control, { status: finalStatus, reason: finalReason });
          routeBlockedCount += 1;
          this.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: control.source.selector,
            text: labelOf(control),
            tag: control.tagName,
            disposition: finalStatus,
            reason: finalReason,
          });
        }
      }
    }

    // =========================================================================
    // PHASE D: Rapid Double-Click Duplicate POST/PUT/PATCH Detector
    // =========================================================================
    if (!this.options.skipDoubleClick && (!recheckFilter || recheckFilter.checkDoubleClicks)) {
      this.progress('Testing rapid double-clicks for duplicate mutations...');
      await this.ensureOnTargetUrl();
      const doubleClickGapMs =
        this.options.persona === 'toddler' ? 20 : this.options.persona === 'gremlin' ? 30 : 35;
      const doubleClickTargets =
        recheckFilter && recheckFilter.doubleClickSelectors.size > 0
          ? postCandidates.filter((b) => recheckFilter.doubleClickSelectors.has(b.source.selector))
          : postCandidates;

      for (const btn of doubleClickTargets) {
        if (Date.now() > doubleClickDeadline) break;

        const preDouble = await this.inspectAndGuardBeforeClick(btn.rattleId, btn.source.selector);
        if (!preDouble.allowed) continue;
        const btnRect = preDouble.rect;

        const reqBefore = this.requests.length;
        const exBeforeDouble = this.exceptions.length;
        const fetchBlockedBeforeDouble = this.isolation.getFetchBlockedCount(this.tabCdp.sessionId);
        this.isolation.setRapidDoubleClickActive(true, this.tabCdp.sessionId);
        try {
          if (!this.isWorkerTab) {
            await this.tabCdp
              .evaluate(`window.__rattle && window.__rattle.tapOverlay(${btnRect.cx}, ${btnRect.cy})`, false)
              .catch(() => {});
          }
          await this.tabCdp.rapidDoubleClickAt(btnRect.cx, btnRect.cy, doubleClickGapMs);
          if (!this.isWorkerTab) {
            await this.tabCdp
              .evaluate(`window.__rattle && window.__rattle.tapOverlay(${btnRect.cx}, ${btnRect.cy})`, false)
              .catch(() => {});
          }
          routeClicksExecuted += 2;
          this.hud.clicks += 2;

          await sleep(520);
        } finally {
          this.isolation.setRapidDoubleClickActive(false, this.tabCdp.sessionId);
        }

        if (this.isolation.getFetchBlockedCount(this.tabCdp.sessionId) > fetchBlockedBeforeDouble) {
          for (let ei = exBeforeDouble; ei < this.exceptions.length; ei += 1) {
            if (/Failed to fetch|Load failed/i.test(this.exceptions[ei]!.message)) {
              this.exceptions.splice(ei, 1);
              ei -= 1;
            }
          }
        }
        this.consumedExceptionIdx = this.exceptions.length;

        const newMutations = this.requests
          .slice(reqBefore)
          .filter(
            (r) => ['POST', 'PUT', 'PATCH'].includes(r.method) && !isAnalyticsOrTelemetryEndpoint(r.url),
          );

        const byEndpoint = new Map<string, TrackedRequest[]>();
        for (const req of newMutations) {
          const k = `${req.method} ${req.url}`;
          const list = byEndpoint.get(k) ?? [];
          list.push(req);
          byEndpoint.set(k, list);
        }

        const label = labelOf(btn);
        let emittedDup = false;
        for (const [, list] of byEndpoint.entries()) {
          if (list.length >= 2) {
            const deltaMs = list[1]!.ts - list[0]!.ts;
            if (deltaMs <= 500) {
              const reqUrl = list[0]!.url;
              const pathname = (() => {
                try {
                  return new URL(reqUrl).pathname;
                } catch {
                  return reqUrl;
                }
              })();
              const shot = await this.snapHighlight(btnRect, `DUP ${list[0]!.method}!`, 'warn');
              await this.pinBadge(btnRect, `DUP ${list[0]!.method}!`, 'warn');
              this.emit({
                type: 'DoubleClickEvaluated',
                ts: Date.now(),
                route: this.currentRouteLabel,
                viewport: this.activeVp.name,
                selector: btn.source.selector,
                text: label,
                duplicateCount: list.length,
                method: list[0]!.method,
                path: pathname,
                sourceLocation: btn.source,
                ...(shot ? { screenshot: shot } : {}),
              });
              emittedDup = true;
            }
          }
        }
        if (!emittedDup) {
          const first = newMutations[0];
          const pathname = first
            ? (() => {
                try {
                  return new URL(first.url).pathname;
                } catch {
                  return first.url;
                }
              })()
            : '';
          this.emit({
            type: 'DoubleClickEvaluated',
            ts: Date.now(),
            route: this.currentRouteLabel,
            viewport: this.activeVp.name,
            selector: btn.source.selector,
            text: label,
            duplicateCount: newMutations.length > 0 ? 1 : 0,
            method: first?.method ?? 'POST',
            path: pathname,
            sourceLocation: btn.source,
          });
        }
        await this.updateHud();
      }
    }

    // =========================================================================
    // PHASE E: Post-Chaos Multi-Viewport Causal CSS X-Ray
    // =========================================================================
    const routeHadInteractions = routeClicksExecuted > 0 || routeFormsFuzzed > 0;
    if (!recheckFilter || (recheckFilter.checkLayout && routeHadInteractions)) {
      await this.ensureOnTargetUrl();
      await runViewportXraySweep('post-chaos');
      if (this.captureMediaFrame) {
        await this.captureMediaFrame().catch(() => {});
      }
    }

    // =========================================================================
    // PHASE F: Remaining Network Checks (Localhost Leaks, Failed Assets, Hydration, Incognito Empty API)
    // =========================================================================
    const routeRequests = this.requests.slice(this.consumedReqForLocalhostIdx);
    this.consumedReqForLocalhostIdx = this.requests.length;
    const netLocalhostLeaks: LocalhostLeakHit[] = [];
    if (!this.targetIsLocalhost) {
      for (const req of routeRequests) {
        if (isLocalhostUrl(req.url)) {
          const sel = `${req.method} ${req.url}`;
          netLocalhostLeaks.push({
            selector: sel,
            attr: req.method,
            url: req.url,
            rect: { x: 0, y: 0, width: 0, height: 0 },
            source: { selector: sel, tagName: 'network', text: req.url },
          });
        }
      }
    }

    const routeFailedAssets = this.failedAssets.slice(this.consumedFailedAssetIdx);
    this.consumedFailedAssetIdx = this.failedAssets.length;
    const netBrokenAssets: BrokenAssetHit[] = routeFailedAssets.map((asset) => {
      const sel = asset.resourceType.toLowerCase();
      return {
        selector: sel,
        src: asset.url,
        alt: asset.errorText,
        rect: { x: 0, y: 0, width: 0, height: 0 },
        source: { selector: sel, tagName: sel, text: asset.url },
      };
    });

    if (netLocalhostLeaks.length > 0 || netBrokenAssets.length > 0) {
      this.emit({
        type: 'ViewportSwept',
        ts: Date.now(),
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        width: this.activeVp.width,
        height: this.activeVp.height,
        overflows: [],
        textClips: [],
        overlaps: [],
        trappedModals: [],
        phantomTailwindZ: [],
        brokenAssets: netBrokenAssets,
        localhostLeaks: netLocalhostLeaks,
      });
    }

    const lateExceptions = this.exceptions.slice(this.consumedExceptionIdx);
    this.consumedExceptionIdx = this.exceptions.length;
    for (const ex of lateExceptions) {
      this.hud.crashes += 1;
      this.emit({
        type: 'RuntimeExceptionObserved',
        ts: ex.ts,
        route: this.currentRouteLabel,
        viewport: this.activeVp.name,
        message: ex.message,
        ...(ex.stack ? { stack: ex.stack } : {}),
        ...(ex.url ? { sourceLocation: `${ex.url}${ex.lineNumber ? `:${ex.lineNumber}` : ''}` } : {}),
      });
    }
    this.flushHydrationWarnings();

    // Incognito silent 200 OK [] empty data endpoint check
    const routeEmptyApis = this.emptyApiCandidates.slice(this.consumedEmptyApiIdx);
    this.consumedEmptyApiIdx = this.emptyApiCandidates.length;
    if (this.options.incognito && routeEmptyApis.length > 0) {
      for (const cand of routeEmptyApis) {
        try {
          const bodyRes = await this.tabCdp.send<{ body?: string; base64Encoded?: boolean }>(
            'Network.getResponseBody',
            { requestId: cand.requestId },
            3_000,
          );
          if (!bodyRes.body) continue;
          const raw = bodyRes.base64Encoded
            ? Buffer.from(bodyRes.body, 'base64').toString('utf8')
            : bodyRes.body;
          const parsed: unknown = JSON.parse(raw);
          const isEmptyList =
            (Array.isArray(parsed) && parsed.length === 0) ||
            (parsed !== null &&
              typeof parsed === 'object' &&
              (('data' in parsed &&
                Array.isArray((parsed as { data: unknown }).data) &&
                (parsed as { data: unknown[] }).data.length === 0) ||
                ('items' in parsed &&
                  Array.isArray((parsed as { items: unknown }).items) &&
                  (parsed as { items: unknown[] }).items.length === 0)));

          if (isEmptyList) {
            this.emit({
              type: 'EmptyApiUnauthObserved',
              ts: Date.now(),
              route: this.currentRouteLabel,
              viewport: this.activeVp.name,
              method: cand.method,
              url: cand.url,
              status: cand.status,
            });
          }
        } catch {
          // ignore non-JSON or evicted body
        }
      }
    }

    await this.isolation.drainWsBlocked(this.tabCdp, this.getTraceSink());
    this.isolation.drainProxyEvents();

    // Flush final V8 coverage counters for accurate cumulative JS coverage summary
    if (this.coverageOracle?.enabled) {
      await this.coverageOracle.resetDelta().catch(() => {});
    }

    const durationMs = Math.max(0, Date.now() - routeStartedAt);
    const routeRequestsObserved = Math.max(0, this.requests.length - this.emittedRequestsObservedCount);
    this.emittedRequestsObservedCount = this.requests.length;
    this.emit({
      type: 'RouteCompleted',
      ts: Date.now(),
      route: this.currentRouteLabel,
      url: this.exercisedUrl,
      controlsDiscovered: routeControlsDiscovered,
      clicksExecuted: routeClicksExecuted,
      formsFuzzed: routeFormsFuzzed,
      blockedCount: routeBlockedCount,
      hadInitialHttpError,
      durationMs,
      requestsObserved: routeRequestsObserved,
    });

    return {
      controlsDiscovered: routeControlsDiscovered,
      clicksExecuted: routeClicksExecuted,
      formsFuzzed: routeFormsFuzzed,
      blockedCount: routeBlockedCount,
      hadInitialHttpError,
      hadRouteSoft404,
      durationMs,
    };
  }
}
