import type { DestructiveCandidate } from './guards.js';
import { getRuntimeBundleSource, wrapRuntimeCall } from './runtime-loader.js';
import type {
  BoundingBox,
  ClippingAncestor,
  SourceAttribution,
  StackingContextNode,
} from './types.js';

export interface LiveElementSnapshot {
  selector: string;
  tagName: string;
  disabled: boolean;
  ariaDisabled: boolean;
  href: string;
  formAction: string;
  candidate: DestructiveCandidate;
}

export interface LivePreClickInspection {
  rect: BoundingBox & { cx: number; cy: number };
  target: LiveElementSnapshot;
  hit?: LiveElementSnapshot;
}

export interface DiscoveredControl {
  rattleId: string;
  tagName: string;
  type: string;
  role: string;
  text: string;
  ariaLabel: string;
  ariaLabelledByText: string;
  childIconText: string;
  title: string;
  id: string;
  name: string;
  href: string;
  target: string;
  className: string;
  dataTestId: string;
  dataAction: string;
  formAction: string;
  formMethod: string;
  formId: string;
  formClassName: string;
  formTestId: string;
  disabled: boolean;
  ariaDisabled: boolean;
  ariaCurrent: string;
  ariaSelected: string;
  checked: boolean;
  hasDownload: boolean;
  isSubmit: boolean;
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface DiscoveredForm {
  rattleFormId: string;
  selector: string;
  action: string;
  method: string;
  id: string;
  className: string;
  dataTestId: string;
  ariaLabel: string;
  ariaLabelledByText: string;
  submitRattleId?: string;
  submitText: string;
  submitSelector?: string;
  submitAriaLabel?: string;
  submitAriaLabelledByText?: string;
  submitChildIconText?: string;
  submitTitle?: string;
  submitName?: string;
  submitId?: string;
  submitClassName?: string;
  submitDataTestId?: string;
  submitDataAction?: string;
  submitFormAction?: string;
  submitFormMethod?: string;
  inputs: Array<{
    rattleInputId: string;
    tagName: string;
    type: string;
    name: string;
    placeholder: string;
    selector: string;
  }>;
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface ClickProbeResult {
  domMutations: number;
  externalDomMutations: number;
  selfDomMutations: number;
  inputValuesChanged: boolean;
  popoverStateChanged: boolean;
  detailsOrAriaChanged: boolean;
  canvasChanged: boolean;
  persistentDomChanged: boolean;
  transientSelfOnly: boolean;
  preExistingTimerRan?: boolean;
  hasFrameworkHandler: 'none' | 'empty' | 'real';
  mutatedExternalSelectors: string[];
  pageNetworkCalls: Array<{ method: string; url: string; ts: number }>;
  urlChanged: boolean;
  meaningfulHashChanged: boolean;
  historyCalls: number;
  scrollDelta: number;
  focusShiftedToOther: boolean;
  windowOpenCalls: number;
  dialogs: Array<{ type: string; message: string }>;
  storageWrites: number;
  clipboardWrites: number;
  downloadTriggered: boolean;
  consoleCalls: Array<{ level: string; text: string }>;
  visualDelta: boolean;
  visualDeltaDetail: string;
  openedModals: ModalXrayHit[];
  bodyTextLengthAfter: number;
  bodyTextLengthBefore: number;
  newHref: string;
  oldHref: string;
  targetRect: BoundingBox;
}

export interface OverflowHit {
  selector: string;
  text: string;
  overflowPx: number;
  viewportWidth: number;
  scrollWidth: number;
  cssCulprits: string[];
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface TextClipHit {
  selector: string;
  text: string;
  clippedPx: number;
  scrollWidth: number;
  clientWidth: number;
  cssDetail: string;
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface OverlapHit {
  selectorA: string;
  textA: string;
  selectorB: string;
  textB: string;
  iou: number;
  overlapPercent: number;
  rect: BoundingBox;
  sourceA: SourceAttribution;
  sourceB: SourceAttribution;
}

export interface PhantomZHit {
  selector: string;
  text: string;
  phantomClass: string;
  computedZIndex: string;
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface ModalXrayHit {
  selector: string;
  text: string;
  trapped: boolean;
  occludedBy: Array<{ selector: string; tagName: string; zIndex: string; position: string }>;
  clippingAncestors: ClippingAncestor[];
  stackingContexts: StackingContextNode[];
  phantomZClasses: string[];
  computedZIndex: string;
  rect: BoundingBox;
  source: SourceAttribution;
  causalSummary: string;
  causalChain: string[];
}

export interface BrokenAssetHit {
  selector: string;
  src: string;
  alt: string;
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface LocalhostLeakHit {
  selector: string;
  attr: string;
  url: string;
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface LayoutXrayBundle {
  overflows: OverflowHit[];
  clippedText: TextClipHit[];
  overlaps: OverlapHit[];
  phantomZ: PhantomZHit[];
  modals: ModalXrayHit[];
}

export interface ModalDismissCandidate {
  dismissId: string;
  isFormSubmitter: boolean;
  snapshot: LiveElementSnapshot;
}

export interface ModalDismissInspection {
  hadModal: boolean;
  candidates: ModalDismissCandidate[];
}

export interface Soft404CheckResult {
  isSoft404: boolean;
  reason: string;
  title: string;
  heading: string;
  bodyTextLen: number;
}

export interface PreconditionResult {
  applied: 'scroll-down' | 'seed-input' | null;
  detail?: string;
}

export interface KeyboardA11yInspection {
  nonSemantic: boolean;
  focusable: boolean;
  tagName: string;
  role: string;
  tabIndex: number;
  hasInlineKeyHandler: boolean;
  rect: BoundingBox | null;
}

export interface DiscoveredRoute {
  url: string;
  route: string;
  text: string;
  selector: string;
  isNav: boolean;
  candidate: DestructiveCandidate;
}

/**
 * Escapes a string literal for CSS attribute selector syntax (CSS Syntax Level 3),
 * encoding control characters (including \t, \n, \r) as hex escapes with a trailing
 * space rather than JS/JSON escapes like \t (which CSS parses as literal "t").
 */
export function escapeCssString(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x00) {
      out += '\uFFFD';
    } else if ((code >= 0x01 && code <= 0x1f) || code === 0x7f) {
      out += `\\${code.toString(16)} `;
    } else if (code === 0x22 || code === 0x5c) {
      out += `\\${value[i]}`;
    } else {
      out += value[i];
    }
  }
  return `"${out}"`;
}

export function attrEqualsSelector(attrName: string, value: string): string {
  return `[${attrName}=${escapeCssString(value)}]`;
}

const NEXTJS_HYDRATION_MARKER_RE = /\bnext\.?js\b|nextjs\.org\/docs\/messages\/react-hydration-error/i;

const NON_DOM_HYDRATION_STORE_RE =
  /(?:indexeddb|localstorage|sessionstorage|cache\s+hydration|user\s+store|redux|zustand|pinia|persisted\s+state)/i;

const EXPLICIT_SSR_DOM_HYDRATION_RE =
  /(?:nextjs\.org\/docs\/messages\/react-hydration-error|\bMinified\s+React\s+error\s+#(?:418|419|422|423|425)\b|\bhydration_mismatch\b|\bserver[- ]rendered\s+HTML\b|\binitial\s+UI\s+(?:does|did)\s+not\s+match\b|\bHydration\s+(?:node|text\s+content|children|class|style|attribute)\s+mismatch\b|\bExpected\s+server\s+HTML\b|\bDid\s+not\s+expect\s+server\s+HTML\b|\bText\s+content\s+(?:does|did)\s+not\s+match\b|\[Vue\s+warn\][\s\S]*\b(?:ssr|vnode|mismatch|hydrat(?:ion|ing)\s+(?:node|text|children|class|style|attribute|completed))\b|\[svelte\][\s\S]*\bhydrat(?:ion|e)\s+mismatch\b)/i;

const REACT_HYDRATION_PATTERNS: readonly RegExp[] = [
  /\bHydration\s+failed\s+because\b[\s\S]*(?:initial\s+UI|server|rendered|HTML|client|match|does\s+not)/i,
  /\bText\s+content\s+(?:does|did)\s+not\s+match\s+server-rendered\s+HTML\b/i,
  /\bText\s+content\s+did\s+not\s+match\.\s*Server:/i,
  /\bThere\s+was\s+an\s+error\s+while\s+hydrating\b/i,
  /\bA\s+tree\s+hydrated\s+but\s+some\s+attributes\s+of\s+the\s+server\s+rendered\s+HTML\s+didn['’]t\s+match\b/i,
  /\bExpected\s+server\s+HTML\s+to\s+contain\s+a\s+matching\b/i,
  /\bDid\s+not\s+expect\s+server\s+HTML\s+to\s+contain\b/i,
  /\bAn\s+error\s+occurred\s+during\s+hydration\b/i,
  /\bMinified\s+React\s+error\s+#(?:418|419|422|423|425)\b/i,
  /nextjs\.org\/docs\/messages\/react-hydration-error/i,
];

const VUE_HYDRATION_PATTERNS: readonly RegExp[] = [
  /\bHydration\s+node\s+mismatch\b/i,
  /\bHydration\s+text\s+content\s+mismatch\b/i,
  /\bHydration\s+children\s+mismatch\b/i,
  /\bHydration\s+class\s+mismatch\b/i,
  /\bHydration\s+style\s+mismatch\b/i,
  /\bHydration\s+attribute\s+mismatch\b/i,
  /\[Vue\s+warn\][\s\S]*\bhydrat(?:ion|ing)\b/i,
];

const SHARED_HYDRATION_COMPLETED_RE = /\bHydration\s+completed\s+but\s+contains\s+mismatches\b/i;

const SVELTE_HYDRATION_PATTERNS: readonly RegExp[] = [
  /\bhydration_mismatch\b/i,
  /\bFailed\s+to\s+hydrate\b[\s\S]*(?:\bsvelte\b|\bssr\b|\bdom\b|\bhtml\b|\bcomponent\b|\bnode\b|\btemplate\b|\bserver\b|\bmarkup\b|\belement\b|<[a-z][a-z0-9_-]*>)|(?:\bsvelte\b|\bssr\b|\bdom\b|\bhtml\b|\bcomponent\b)[\s\S]*\bFailed\s+to\s+hydrate\b/i,
  /\[svelte\][\s\S]*\bhydrat(?:ion|e)\s+mismatch\b/i,
];

/**
 * Classifies framework SSR/CSR hydration mismatch errors & warnings from console/exception text.
 * Returns a concise normalized label or null for ordinary application logs.
 */
export function detectHydrationMismatchText(text: string): string | null {
  if (!text || typeof text !== 'string') return null;

  if (NON_DOM_HYDRATION_STORE_RE.test(text) && !EXPLICIT_SSR_DOM_HYDRATION_RE.test(text)) {
    return null;
  }

  for (const re of VUE_HYDRATION_PATTERNS) {
    if (re.test(text)) return 'Vue hydration mismatch';
  }

  for (const re of REACT_HYDRATION_PATTERNS) {
    if (re.test(text)) {
      return NEXTJS_HYDRATION_MARKER_RE.test(text)
        ? 'Next.js hydration mismatch'
        : 'React hydration mismatch';
    }
  }

  if (SHARED_HYDRATION_COMPLETED_RE.test(text)) {
    if (NEXTJS_HYDRATION_MARKER_RE.test(text)) return 'Next.js hydration mismatch';
    if (/\breact\b/i.test(text) && !/\bvue\b/i.test(text)) return 'React hydration mismatch';
    return 'Vue hydration mismatch';
  }

  for (const re of SVELTE_HYDRATION_PATTERNS) {
    if (re.test(text)) return 'Svelte hydration mismatch';
  }

  return null;
}

export const HOSTILE_PAYLOADS: ReadonlyArray<{ label: string; value: string; numericSafe: boolean }> = [
  { label: 'empty-submit', value: '', numericSafe: true },
  { label: 'long-500-chars', value: 'A'.repeat(500), numericSafe: false },
  { label: 'emoji-rtl-unicode', value: '🔥🚀💀 مرحبا', numericSafe: false },
  { label: 'negative-boundary', value: '-999999', numericSafe: true },
  { label: 'html-injection-probe', value: '<img src=x>', numericSafe: false },
];

export const GREMLIN_EXTRA_PAYLOADS: ReadonlyArray<{ label: string; value: string; numericSafe: boolean }> = [
  { label: 'whitespace-only', value: '     \t\n  ', numericSafe: false },
  { label: 'sql-json-probe', value: `{"x":"' OR 1=1 --"}`, numericSafe: false },
];

export const ALERT_STUB_REGEX =
  /\b(coming\s+soon|todo|not\s+implemented|placeholder|wip|stub|under\s+construction|work\s+in\s+progress|demo\s+only|mock)\b/i;

export const CONSOLE_STUB_REGEX =
  /\b(todo|clicked|not\s+implemented|coming\s+soon|placeholder|stub|fixme|button\s+clicked|handler\s+not\s+wired)\b/i;

export const ERROR_UI_REGEX =
  /\b(error|failed|failure|unable|something\s+went\s+wrong|try\s+again|unavailable|server\s+error|bad\s+request|unauthorized|forbidden|not\s+found|500|502|503|504|oops|could\s+not)\b/i;

/**
 * Installs 7-channel page-level runtime instrumentation BEFORE app scripts execute
 * (via Page.addScriptToEvaluateOnNewDocument) and idempotently on existing documents.
 */
export function buildPageInstrumentationScript(): string {
  return getRuntimeBundleSource();
}

export function buildDiscoverControlsScript(options?: {
  insideDialogOnly?: boolean;
  insidePopoverOnly?: boolean;
  batchId?: number;
}): string {
  const opts = {
    insideDialogOnly: Boolean(options?.insideDialogOnly),
    insidePopoverOnly: Boolean(options?.insidePopoverOnly),
    batchId: options?.batchId ?? 1,
  };
  return wrapRuntimeCall(`discoverControls(${JSON.stringify(opts)})`);
}

export function buildLivePreClickInspectScript(
  rattleId: string,
  fallbackSelector?: string,
  skipScrollIntoView = false,
): string {
  return wrapRuntimeCall(
    `livePreClickInspect(${JSON.stringify(rattleId)}, ${JSON.stringify(fallbackSelector ?? '')}, ${JSON.stringify(skipScrollIntoView)})`,
  );
}

export function buildLiveFormInspectScript(rattleFormId: string, fallbackSelector?: string): string {
  return wrapRuntimeCall(`liveFormInspect(${JSON.stringify(rattleFormId)}, ${JSON.stringify(fallbackSelector ?? '')})`);
}

export function buildScrollAndRectScript(rattleId: string, fallbackSelector?: string): string {
  return wrapRuntimeCall(`scrollAndRect(${JSON.stringify(rattleId)}, ${JSON.stringify(fallbackSelector ?? '')})`);
}

export function buildInspectModalDismissScript(): string {
  return wrapRuntimeCall('inspectModalDismiss()');
}

export function buildClickModalDismissScript(
  dismissId: string,
  expected: ModalDismissCandidate,
): string {
  const expectedState = {
    isFormSubmitter: expected.isFormSubmitter,
    tagName: expected.snapshot.tagName,
    href: expected.snapshot.href,
    formAction: expected.snapshot.formAction,
    candidate: expected.snapshot.candidate,
  };
  return wrapRuntimeCall(`clickModalDismiss(${JSON.stringify(dismissId)}, ${JSON.stringify(expectedState)})`);
}

export function buildFillFormScript(
  rattleFormId: string,
  value: string,
  numericSafe: boolean,
  fallbackSelector?: string,
): string {
  return wrapRuntimeCall(
    `fillForm(${JSON.stringify(rattleFormId)}, ${JSON.stringify(value)}, ${JSON.stringify(numericSafe)}, ${JSON.stringify(fallbackSelector ?? '')})`,
  );
}
