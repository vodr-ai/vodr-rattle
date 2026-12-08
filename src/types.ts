export type Persona = 'raccoon' | 'toddler' | 'gremlin';

export type BrowserEngine = 'chrome' | 'firefox' | 'safari';

export type BrowserSelection = BrowserEngine | 'all';

export type Severity = 'P0' | 'P1' | 'P2';

export type FindingKind =
  | 'INITIAL_HTTP_ERROR'
  | 'UNCAUGHT_EXCEPTION'
  | 'WHITE_SCREEN'
  | 'TRAPPED_MODAL'
  | 'HYDRATION_MISMATCH'
  | 'SOFT_404'
  | 'POTEMKIN_DEAD_BUTTON'
  | 'POTEMKIN_DEAD_LINK'
  | 'POTEMKIN_ALERT_STUB'
  | 'POTEMKIN_CONSOLE_STUB'
  | 'SWALLOWED_HTTP_ERROR'
  | 'DOUBLE_CLICK_DUPLICATE_POST'
  | 'MOBILE_OVERFLOW'
  | 'LAYOUT_OVERFLOW'
  | 'HARDCODED_LOCALHOST_URL'
  | 'TEXT_CLIPPED'
  | 'BROKEN_ASSET'
  | 'PHANTOM_TAILWIND_Z'
  | 'OVERLAPPING_CONTROLS'
  | 'SILENT_EMPTY_API'
  | 'KEYBOARD_INACCESSIBLE';

export interface ViewportSpec {
  name: string;
  width: number;
  height: number;
  isMobile: boolean;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SourceAttribution {
  selector: string;
  tagName: string;
  text: string;
  testId?: string;
  componentName?: string;
  sourceFile?: string;
  sourceLine?: number;
  framework?: 'react' | 'vue' | 'svelte' | 'dom';
}

export interface StackingContextNode {
  selector: string;
  reason: string;
  zIndex?: string;
}

export interface ClippingAncestor {
  selector: string;
  overflow: string;
  clippedPx: number;
  edge: 'top' | 'right' | 'bottom' | 'left';
}

export interface Finding {
  id: string;
  kind: FindingKind;
  severity: Severity;
  title: string;
  summary: string;
  viewport: string;
  route?: string;
  browser?: BrowserEngine;
  selector?: string;
  elementText?: string;
  source?: SourceAttribution;
  reproStep: string;
  evidence: Record<string, unknown>;
  causalChain?: string[];
  stackingContexts?: StackingContextNode[];
  clippingAncestors?: ClippingAncestor[];
  screenshotBase64?: string;
  boundingBox?: BoundingBox;
  timestampMs: number;
}

export interface SkippedControl {
  selector: string;
  text: string;
  reason: string;
  matchedRule: string;
  category:
    | 'destructive'
    | 'write-held'
    | 'write-stubbed'
    | 'external-origin'
    | 'disabled'
    | 'active-nav'
    | 'already-selected';
}

export interface WriteAttemptSummary {
  method: string;
  url: string;
  path: string;
  count: number;
  disposition: 'held' | 'stubbed-200' | 'allowed';
}

export interface RouteAuditSummary {
  url: string;
  route: string;
  score: number | null;
  grade: ScorecardSummary['grade'];
  coverageStatus: CoverageSummary['status'];
  findingsCount: number;
  p0: number;
  p1: number;
  p2: number;
  clicksExecuted: number;
  elapsedMs: number;
}

export interface RecheckSummary {
  sourceReportPath: string;
  previousFindingsCount: number;
  fixedCount: number;
  stillFailingCount: number;
  unverifiedCount: number;
  newFindingsCount: number;
  fixed: Array<{ kind: FindingKind; selector?: string; route?: string; title: string }>;
  stillFailing: Array<{ kind: FindingKind; selector?: string; route?: string; title: string }>;
  unverified: Array<{ kind: FindingKind; selector?: string; route?: string; title: string; reason: string }>;
  newFindings: Array<{ kind: FindingKind; selector?: string; route?: string; title: string }>;
}

export interface ScorecardSummary {
  score: number | null;
  grade: 'A+' | 'A' | 'A-' | 'B+' | 'B' | 'B-' | 'C+' | 'C' | 'C-' | 'D' | 'F' | null;
  counts: {
    total: number;
    p0: number;
    p1: number;
    p2: number;
  };
  categoryCounts: {
    potemkin: number;
    layout: number;
    crashes: number;
    network: number;
  };
  deductions: Array<{
    findingId: string;
    kind: FindingKind;
    severity: Severity;
    points: number;
  }>;
}

export interface BlockedControl {
  selector: string;
  text: string;
  reason: 'occluded' | 'unavailable' | 'deadline';
  blockedBy?: string;
  route?: string;
}

export type ControlDispositionStatus =
  | 'clicked'
  | 'unsure'
  | 'deferred'
  | 'intentional-skip'
  | 'blocked'
  | 'unavailable'
  | 'unattempted';

export interface ControlDisposition {
  selector: string;
  text: string;
  status: ControlDispositionStatus;
  reason: string;
}

export interface CoverageSummary {
  status: 'complete' | 'incomplete';
  incompleteReason?: 'blocked-controls' | 'no-controls-tested' | 'unverified-controls';
  blockedControls: BlockedControl[];
  dispositions: ControlDisposition[];
  counts: Record<ControlDispositionStatus, number>;
}

export interface RunStats {
  elapsedMs: number;
  clicksExecuted: number;
  controlsDiscovered: number;
  formsFuzzed: number;
  payloadsTested: number;
  doubleClicksTested: number;
  modalsInspected: number;
  viewportsAudited: string[];
  requestsObserved: number;
  skippedSafeCount: number;
  skippedOtherCount: number;
}

export type IsolationMode =
  | 'loopback-proxy+cdp'
  | 'loopback-proxy+bidi'
  | 'reverse-loopback-proxy'
  | 'cdp-only';

export interface BrowserMatrixEntry {
  engine: BrowserEngine;
  browserName: string;
  status: 'passed' | 'failed' | 'incomplete' | 'unavailable';
  error?: string;
  score: number | null;
  grade: ScorecardSummary['grade'];
  coverageStatus: CoverageSummary['status'];
  incompleteReason?: CoverageSummary['incompleteReason'];
  incompleteDetail?: string;
  findingsCount: number;
  p0: number;
  p1: number;
  p2: number;
  clicksExecuted: number;
  elapsedMs: number;
  isolationMode?: IsolationMode;
  jsCoverageSupported: boolean;
  jsCoveragePct?: number;
  report?: RattleReport;
}

export interface JsCoverageSummary {
  enabled: boolean;
  scriptsTracked: number;
  functionsExecuted: number;
  totalFunctions: number;
  coveragePct: number;
}

export interface WarmBrowserContextOptions {
  browserWsUrl: string;
  browserContextId?: string;
  proxyServer?: string;
  disposeOnDone?: boolean;
}

export interface RattleReport {
  tool: 'vodr-rattle';
  version: string;
  url: string;
  origin: string;
  timestamp: string;
  seed: number;
  persona: Persona;
  headless: boolean;
  incognito: boolean;
  attachPort?: number;
  allowWrites?: boolean;
  stubWrites200?: boolean;
  crawlMaxRoutes?: number;
  viewportsArg?: string;
  browserName: string;
  browserEngine?: BrowserEngine;
  scorecard: ScorecardSummary;
  coverage: CoverageSummary;
  stats: RunStats;
  findings: Finding[];
  skippedSafe: SkippedControl[];
  writeAttempts?: WriteAttemptSummary[];
  routesAudited?: RouteAuditSummary[];
  browserMatrix?: BrowserMatrixEntry[];
  recheckSummary?: RecheckSummary;
  reportHtmlPath?: string;
  gifPath?: string;
  gifFrames?: number;
  tracePath?: string;
  apngPath?: string;
  apngFrames?: number;
  jsCoverage?: JsCoverageSummary;
  isolationMode?: IsolationMode;
}

export interface RattleOptions {
  url: string;
  browser?: BrowserSelection;
  headless: boolean;
  persona: Persona;
  durationSec: number;
  /** Maximum total run time, excluding time spent at the manual login prompt. */
  timeoutSec?: number;
  viewports: ViewportSpec[];
  seed: number;
  attachPort?: number;
  loginWait: boolean;
  incognito: boolean;
  allowWrites?: boolean;
  stubWrites200?: boolean;
  allowDestructive: boolean;
  allowRemote?: boolean;
  skipDoubleClick?: boolean;
  crawlMaxRoutes?: number;
  onlyFailedFrom?: string;
  saveStatePath?: string;
  recordGifPath?: string;
  outPath?: string;
  openReport: boolean;
  promptMode: boolean;
  jsonMode: boolean;
  ciMode: boolean;
  noColor: boolean;
  captureScreenshots: boolean;
  /** Parallel tab concurrency (1..6; default 4 for --crawl, 1 for --attach/--record-gif). */
  concurrency?: number;
  /** Optional path to save the append-only canonical trace.jsonl log. */
  saveTracePath?: string;
  /** Optional path to record a lossless 24-bit APNG replay. */
  recordApngPath?: string;
  /** Default true for launched HTTP sessions; false forces legacy CDP-only mode. */
  useProxy?: boolean;
  /** Default true; enables V8 Profiler.startPreciseCoverage causal oracle. */
  useV8Coverage?: boolean;
  /** Optional internal hook for reusing a warm MCP browser context. */
  warmBrowserContext?: WarmBrowserContextOptions;
  /** Optional lazy warm-context factory so LoopbackGuardProxy binds before context creation. */
  acquireWarmContext?: (proxyOpts?: {
    proxyServer?: string;
    proxyBypassList?: string;
  }) => Promise<{ warmBrowserContext: WarmBrowserContextOptions; dispose: () => Promise<void> }>;
  /** Optional commit-time output-path validator (e.g. MCP confinement re-check right before renameSync). */
  validateOutputPathOnCommit?: (outputPath: string, label: string) => void;
  signal?: AbortSignal;
  onLoginPrompt?: () => Promise<void>;
  onProgress?: (message: string) => void;
}

export const DEFAULT_VIEWPORTS: ViewportSpec[] = [
  { name: 'desktop-1440', width: 1440, height: 900, isMobile: false },
  { name: 'tablet-768', width: 768, height: 1024, isMobile: true },
  { name: 'mobile-375', width: 375, height: 812, isMobile: true },
];

export const FINDING_SEVERITY: Record<FindingKind, Severity> = {
  INITIAL_HTTP_ERROR: 'P0',
  UNCAUGHT_EXCEPTION: 'P0',
  WHITE_SCREEN: 'P0',
  TRAPPED_MODAL: 'P0',
  HYDRATION_MISMATCH: 'P1',
  SOFT_404: 'P1',
  POTEMKIN_DEAD_BUTTON: 'P1',
  POTEMKIN_DEAD_LINK: 'P1',
  POTEMKIN_ALERT_STUB: 'P1',
  POTEMKIN_CONSOLE_STUB: 'P1',
  SWALLOWED_HTTP_ERROR: 'P1',
  DOUBLE_CLICK_DUPLICATE_POST: 'P1',
  MOBILE_OVERFLOW: 'P1',
  LAYOUT_OVERFLOW: 'P1',
  HARDCODED_LOCALHOST_URL: 'P1',
  TEXT_CLIPPED: 'P2',
  BROKEN_ASSET: 'P2',
  PHANTOM_TAILWIND_Z: 'P2',
  OVERLAPPING_CONTROLS: 'P2',
  SILENT_EMPTY_API: 'P2',
  KEYBOARD_INACCESSIBLE: 'P2',
};

export const SEVERITY_DEDUCTION: Record<Severity, number> = {
  P0: 18,
  P1: 10,
  P2: 5,
};
