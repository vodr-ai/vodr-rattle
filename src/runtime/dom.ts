/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

export type Persona = 'raccoon' | 'toddler' | 'gremlin';

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BoundingBoxWithCenter extends BoundingBox {
  cx: number;
  cy: number;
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

export interface DestructiveCandidate {
  text?: string;
  ariaLabel?: string;
  ariaLabelledByText?: string;
  title?: string;
  id?: string;
  name?: string;
  href?: string;
  className?: string;
  formAction?: string;
  formMethod?: string;
  formId?: string;
  formClassName?: string;
  formTestId?: string;
  dataTestId?: string;
  dataAction?: string;
  childIconText?: string;
}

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
  rect: BoundingBoxWithCenter;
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

export interface DiscoveredFormInput {
  rattleInputId: string;
  tagName: string;
  type: string;
  name: string;
  placeholder: string;
  selector: string;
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
  inputs: DiscoveredFormInput[];
  rect: BoundingBox;
  source: SourceAttribution;
}

export interface PageNetworkCall {
  method: string;
  url: string;
  ts: number;
}

export interface PageDialogCall {
  type: 'alert' | 'confirm' | 'prompt';
  message: string;
  ts?: number;
}

export interface PageConsoleCall {
  level: string;
  text: string;
  ts?: number;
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
  pageNetworkCalls: PageNetworkCall[];
  urlChanged: boolean;
  meaningfulHashChanged: boolean;
  historyCalls: number;
  scrollDelta: number;
  focusShiftedToOther: boolean;
  windowOpenCalls: number;
  dialogs: PageDialogCall[];
  storageWrites: number;
  clipboardWrites: number;
  downloadTriggered: boolean;
  consoleCalls: PageConsoleCall[];
  visualDelta: boolean;
  visualDeltaDetail: string;
  openedModals?: ModalXrayHit[];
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

export interface AssetAndLocalhostScanResult {
  brokenAssets: BrokenAssetHit[];
  localhostLeaks: LocalhostLeakHit[];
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

export interface HudState {
  elapsedSec: number;
  clicks: number;
  potemkin: number;
  overflow: number;
  crashes: number;
  status?: string;
}

export interface AsyncTrackerSnapshot {
  pendingTimers: number;
  initialPendingTimers: number;
  pendingFetches: number;
  pendingXhrs: number;
  pendingRafs: number;
  totalPending: number;
  lastScheduledAt: number;
}

export interface AsyncTrackerApi {
  readonly pendingTimers: number;
  readonly pendingFetches: number;
  readonly pendingXhrs: number;
  readonly pendingRafs: number;
  readonly lastScheduledAt: number;
  totalPending(): number;
  snapshot(): AsyncTrackerSnapshot;
  reset(): void;
}

export interface AppStateSnapshot {
  inputsKey: string;
  popoversKey: string;
  ariaKey: string;
  canvasesKey: string;
  externalDomKey: string;
  selfKey: string;
  inMenuContainer: boolean;
}

export interface ClickStateSnapshot extends AppStateSnapshot {
  href: string;
  hash: string;
  scrollX: number;
  scrollY: number;
  scrollHeight: number;
  storageWrites: number;
  clipboardWrites: number;
  dialogs: PageDialogCall[];
  asyncPending: number;
}

export interface ErrorUiSnapshot {
  alerts: string[];
  bodyText: string;
}

export interface QuietWatchResult {
  hitCount: number;
  total: number;
  selectors: string[];
}

export interface RattleWsBlockedEntry {
  url: string;
  crossOrigin: boolean;
  action: 'connect' | 'send';
}

export interface RattleWsGuardState {
  targetOrigin: string;
  allowWrites: boolean;
  active: boolean;
  installed: boolean;
  restore(): void;
}

export interface RattleOverlayApi {
  moveTo(x: number, y: number, text?: string): void;
  tap(x: number, y: number): void;
  updateHud(state: HudState): void;
  pinBadge(rect: BoundingBox | null | undefined, label: string, tone?: string, ttlMs?: number): HTMLDivElement | null;
  setScreenshotHighlight(rect: BoundingBox | null | undefined, label: string, tone?: string): void;
  clearScreenshotHighlight(): void;
  clearBadges(): void;
  setVisible(visible: boolean): void;
  isVisible(): boolean;
  destroy(): void;
}

export interface RattleSourceMapApi {
  walkDeep(root: Node | null | undefined, visitor: (el: Element) => boolean | void): void;
  walkComposed(root: Node | null | undefined, visitor: (el: Element) => boolean | void): void;
  querySelectorDeep(selector: string, root?: ParentNode): Element | null;
  findByRattleAttr(attrName: string, value: string): Element | null;
  buildUniqueSelector(el: Element | null | undefined): string;
  buildStableSelector(el: Element | null | undefined): string;
  detectFramework(el: Element | null | undefined): 'react' | 'vue' | 'svelte' | 'dom';
  getAttribution(el: Element | null | undefined): SourceAttribution;
}

export interface RattleProbeApi {
  ensureObserver(): void;
  observeOpenShadowRoots(startRoot?: Node): void;
  beginIdleSample(): void;
  endIdleSample(): string[];
  sampleIdleNoise(durationMs?: number): Promise<string[]>;
  markNoisySelectors(selectors: readonly string[] | null | undefined): number;
  beginQuietWatch(selectors: readonly string[] | null | undefined): number;
  endQuietWatch(): QuietWatchResult;
  beginWindow(rattleId: string, fallbackSelector?: string): void;
  checkWindow(): ClickProbeResult;
  endWindow(): ClickProbeResult;
  getBodyTextSnapshot(): string;
  getErrorUiSnapshot(): ErrorUiSnapshot;
  readonly asyncTracker: AsyncTrackerApi;
  getAsyncStatus(): AsyncTrackerSnapshot;
  teardown(): void;
}

export interface VisibleElementOptions {
  minWidth?: number;
  minHeight?: number;
  checkDetails?: boolean;
}

export interface ElementVisualSnapshot {
  bg: string;
  color: string;
  opacity: string;
  display: string;
  visibility: string;
  transform: string;
  borderColor: string;
  w: number;
  h: number;
  top: number;
  left: number;
  open: boolean;
  checked: boolean;
  ariaExpanded: string | null;
  ariaPressed: string | null;
  ariaSelected: string | null;
  dataState: string | null;
  headlessUiState: string | null;
  inlineStyle: string;
}

export interface RattleWindowGlobals {
  __rattle?: unknown;
  __vodrRattleProbe?: RattleProbeApi;
  __vodrRattleSourceMap?: RattleSourceMapApi;
  __vodrRattleOverlay?: RattleOverlayApi;
  __vodrRattleWsGuard?: RattleWsGuardState;
  __vodrRattleWsBlocked?: RattleWsBlockedEntry[];
  __vodrRattleDocToken?: string;
  __vodrRattleIdSeq?: number;
}

export function getRattleWindow(): Window & RattleWindowGlobals {
  return window as unknown as Window & RattleWindowGlobals;
}

/**
 * Escapes an identifier for CSS selector syntax (CSS Syntax Level 3).
 */
export function escapeCssIdent(str: string): string {
  const input = String(str);
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(input);
  }
  const len = input.length;
  let out = '';
  for (let i = 0; i < len; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x00) {
      out += '\uFFFD';
    } else if (
      (code >= 0x01 && code <= 0x1f) ||
      code === 0x7f ||
      (i === 0 && code >= 0x30 && code <= 0x39) ||
      (i === 1 && code >= 0x30 && code <= 0x39 && input.charCodeAt(0) === 0x2d)
    ) {
      out += '\\' + code.toString(16) + ' ';
    } else if (i === 0 && len === 1 && code === 0x2d) {
      out += '\\-';
    } else if (
      code >= 0x80 ||
      code === 0x2d ||
      code === 0x5f ||
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      out += input[i];
    } else {
      out += '\\' + input[i];
    }
  }
  return out;
}

/**
 * Escapes a string literal for CSS attribute selector syntax (CSS Syntax Level 3),
 * encoding control characters as hex escapes with a trailing space.
 */
export function escapeCssString(value: string): string {
  const str = String(value);
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 0x00) {
      out += '\uFFFD';
    } else if ((code >= 0x01 && code <= 0x1f) || code === 0x7f) {
      out += '\\' + code.toString(16) + ' ';
    } else if (code === 0x22 || code === 0x5c) {
      out += '\\' + str[i];
    } else {
      out += str[i];
    }
  }
  return '"' + out + '"';
}

export function cssAttrEqualsSelector(attrName: string, value: string): string {
  return '[' + attrName + '=' + escapeCssString(value) + ']';
}

/**
 * Returns the composed parent of a DOM node, checking assignedSlot BEFORE
 * parentElement so slotted light-DOM children traverse into their shadow slot
 * and crossing ShadowRoot -> host boundaries seamlessly.
 */
export function getComposedParent(node: Node | null | undefined): Element | null {
  if (!node) return null;
  const slot = (node as Partial<Element>).assignedSlot;
  if (slot) return slot;
  if (node.parentElement) return node.parentElement;
  if (node.parentNode && node.parentNode.nodeType === 1) {
    return node.parentNode as Element;
  }
  const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
  if (root && typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot && root.host) {
    return root.host;
  }
  return null;
}

export function isOverlayNode(node: Node | null | undefined): boolean {
  if (!node) return false;
  let cur: Element | null = node.nodeType === 1 ? (node as Element) : getComposedParent(node);
  while (cur) {
    if (
      (typeof cur.getAttribute === 'function' && cur.getAttribute('data-vodr-rattle-overlay') === 'true') ||
      cur.id === '__vodr_rattle_host__' ||
      cur.id === '__vodr-rattle-overlay-root'
    ) {
      return true;
    }
    cur = getComposedParent(cur);
  }
  return false;
}

export function closestComposed(node: Node | null | undefined, selector: string): Element | null {
  let cur: Element | null = node && node.nodeType === 1 ? (node as Element) : getComposedParent(node);
  while (cur) {
    try {
      if (typeof cur.matches === 'function' && cur.matches(selector)) {
        return cur;
      }
    } catch {
      // ignore unsupported pseudo-selectors
    }
    cur = getComposedParent(cur);
  }
  return null;
}

export function composedContains(ancestor: Node | null | undefined, descendant: Node | null | undefined): boolean {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  if (typeof ancestor.contains === 'function' && ancestor.contains(descendant)) return true;
  let cur: Node | null = descendant;
  let hops = 0;
  while (cur && hops < 48) {
    hops += 1;
    if (cur === ancestor) return true;
    const slot: HTMLSlotElement | null | undefined = (cur as Partial<Element>).assignedSlot;
    if (slot) {
      cur = slot;
      continue;
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (typeof ShadowRoot !== 'undefined' && cur instanceof ShadowRoot && cur.host) {
      cur = cur.host;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Traverses light DOM and recursively pierces open shadow roots in document order,
 * strictly skipping any subtree rooted at Rattle's own overlay.
 * Returning `false` from visitor halts traversal early.
 */
export function walkComposed(
  root: Node | null | undefined,
  visitor: (el: Element) => boolean | void,
): void {
  if (typeof visitor !== 'function') return;
  const start: Node | null = root || document.documentElement || document;
  if (!start || isOverlayNode(start)) return;

  const stack: Element[] = [];
  if (start.nodeType === 1) {
    stack.push(start as Element);
  } else if ('children' in start && (start as ParentNode).children && (start as ParentNode).children.length > 0) {
    const ch = (start as ParentNode).children;
    for (let i = ch.length - 1; i >= 0; i -= 1) {
      const child = ch[i];
      if (child) stack.push(child);
    }
  } else if (start === document && document.documentElement) {
    stack.push(document.documentElement);
  }

  while (stack.length > 0) {
    const el = stack.pop();
    if (!el || el.nodeType !== 1) continue;
    if (
      (typeof el.getAttribute === 'function' && el.getAttribute('data-vodr-rattle-overlay') === 'true') ||
      el.id === '__vodr_rattle_host__' ||
      el.id === '__vodr-rattle-overlay-root'
    ) {
      continue;
    }
    if (visitor(el) === false) return;

    if (el.children && el.children.length > 0) {
      for (let i = el.children.length - 1; i >= 0; i -= 1) {
        const child = el.children[i];
        if (child) stack.push(child);
      }
    }
    if (el.shadowRoot && el.shadowRoot.children && el.shadowRoot.children.length > 0) {
      const sCh = el.shadowRoot.children;
      for (let i = sCh.length - 1; i >= 0; i -= 1) {
        const child = sCh[i];
        if (child) stack.push(child);
      }
    }
  }
}

export function splitShadowCombinator(selector: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i] ?? '';
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < selector.length) {
        i += 1;
        current += selector[i] ?? '';
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '>' && selector[i + 1] === '>' && selector[i + 2] === '>') {
      parts.push(current.trim());
      current = '';
      i += 2;
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts;
}

/**
 * Queries a Document, ShadowRoot, or Element with support for `:host > ...`
 * selectors inside ShadowRoots (translating `:host` -> `:scope` or filtering
 * direct shadow children when the browser engine does not match `:host` in JS).
 */
export function querySelectorAllInScope(scope: ParentNode, selector: string): Element[] {
  const trimmed = selector.trim();
  if (!trimmed) return [];

  const isShadow = typeof ShadowRoot !== 'undefined' && scope instanceof ShadowRoot;
  const hostChildMatch = isShadow ? /^:host\s*>\s*(.+)$/i.exec(trimmed) : null;

  if (!hostChildMatch) {
    try {
      return Array.from(scope.querySelectorAll(trimmed));
    } catch {
      return [];
    }
  }

  // First try native :host > selector (in case engine supports it)
  try {
    const native = Array.from(scope.querySelectorAll(trimmed));
    if (native.length > 0) return native;
  } catch {
    // fallback below
  }

  // Translate `:host > rest` -> `:scope > rest` on ShadowRoot
  const rest = (hostChildMatch[1] ?? '').trim();
  if (!rest) return [];
  try {
    const scoped = Array.from(scope.querySelectorAll(':scope > ' + rest));
    if (scoped.length > 0) return scoped;
  } catch {
    // manual direct-child fallback below
  }

  // Manual fallback: split top-level `>` chain and ensure the first node is a direct child of ShadowRoot
  const segments = splitDirectChildChain(rest);
  if (segments.length === 0) return [];
  const firstSeg = segments[0] ?? '';
  let current: Element[] = Array.from(scope.children).filter((child) => {
    try {
      return child.matches(firstSeg);
    } catch {
      return false;
    }
  });
  for (let i = 1; i < segments.length && current.length > 0; i += 1) {
    const seg = segments[i] ?? '';
    const next: Element[] = [];
    for (const parentEl of current) {
      for (const child of Array.from(parentEl.children)) {
        try {
          if (child.matches(seg)) next.push(child);
        } catch {
          // ignore
        }
      }
    }
    current = next;
  }
  return current;
}

function splitDirectChildChain(selector: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i] ?? '';
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < selector.length) {
        i += 1;
        cur += selector[i] ?? '';
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;

    if (ch === '>' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/**
 * Resolves a CSS selector supporting arbitrarily nested open shadow-DOM piercing
 * via the ` >>> ` combinator and `:host > tag:nth-of-type(N)` top-level shadow specificity.
 */
export function querySelectorDeep(selector: string, root?: ParentNode): Element | null {
  if (!selector || typeof selector !== 'string') return null;
  const trimmed = selector.trim();
  if (!trimmed) return null;
  const startRoot: ParentNode = root || document;
  if (!startRoot || typeof startRoot.querySelectorAll !== 'function') return null;

  const parts = splitShadowCombinator(trimmed);
  if (parts.some((p) => !p)) return null;

  if (parts.length === 1) {
    const single = parts[0]!;
    const directList = querySelectorAllInScope(startRoot, single);
    for (const candidate of directList) {
      if (!isOverlayNode(candidate)) return candidate;
    }
    let shadowFound: Element | null = null;
    const walkStart: Node = startRoot === document ? (document.documentElement || document) : startRoot;
    walkComposed(walkStart, (el) => {
      if (!el.shadowRoot) return;
      const hits = querySelectorAllInScope(el.shadowRoot, single);
      for (const hit of hits) {
        if (!isOverlayNode(hit)) {
          shadowFound = hit;
          return false;
        }
      }
    });
    return shadowFound;
  }

  let roots: ParentNode[] = [startRoot];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    const nextRoots: ParentNode[] = [];
    for (const r of roots) {
      const hosts = querySelectorAllInScope(r, part);
      for (const host of hosts) {
        if (!isOverlayNode(host) && host.shadowRoot) {
          nextRoots.push(host.shadowRoot);
        }
      }
    }
    if (nextRoots.length === 0) return null;
    roots = nextRoots;
  }

  const leafSel = parts[parts.length - 1]!;
  for (const r of roots) {
    const matches = querySelectorAllInScope(r, leafSel);
    for (const candidate of matches) {
      if (!isOverlayNode(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Finds an element by an exact attribute value (e.g. data-vodr-rattle-id),
 * checking light DOM first with CSS Syntax Level 3 escaping and falling back
 * to recursive open shadow-root traversal via walkComposed.
 */
export function findByRattleAttr(attrName: string, value: string): Element | null {
  if (!attrName || value === undefined || value === null) return null;
  const strVal = String(value);
  try {
    const sel = cssAttrEqualsSelector(attrName, strVal);
    const light = document.querySelector(sel);
    if (light && !isOverlayNode(light)) return light;
  } catch {
    // fall through to walkComposed
  }

  let found: Element | null = null;
  walkComposed(document.documentElement || document, (el) => {
    if (typeof el.getAttribute === 'function' && el.getAttribute(attrName) === strVal) {
      found = el;
      return false;
    }
  });
  return found;
}

export function resolveDeepElement(
  attrName: string,
  attrValue: string,
  fallbackSelector?: string,
  stampOnFallback = true,
): Element | null {
  let el: Element | null = null;
  if (attrName && attrValue) {
    el = findByRattleAttr(attrName, attrValue);
  }
  if (!el && fallbackSelector) {
    el = querySelectorDeep(fallbackSelector);
    if (el && stampOnFallback && attrName && attrValue) {
      try {
        el.setAttribute(attrName, attrValue);
      } catch {
        // ignore read-only element errors
      }
    }
  }
  return el;
}

function cleanClassList(el: Element): string[] {
  if (!el.classList || el.classList.length === 0) return [];
  const out: string[] = [];
  for (const cls of el.classList) {
    if (!cls || cls.length > 40) continue;
    if (/^(hover:|focus:|active:|sm:|md:|lg:|xl:|2xl:|\[)/.test(cls)) continue;
    if (/^[a-z0-9]{1,3}-[a-f0-9]{6,}$/i.test(cls)) continue;
    out.push(cls);
    if (out.length >= 2) break;
  }
  return out;
}

function localSelector(el: Element, scopeRoot: ParentNode): string {
  if (!el || el.nodeType !== 1) return '';
  const queryScope: ParentNode =
    scopeRoot && typeof scopeRoot.querySelectorAll === 'function' ? scopeRoot : document;
  if (queryScope === document) {
    if (el === document.documentElement) return 'html';
    if (el === document.body) return 'body';
  }

  if (el.id && !/^\d/.test(el.id) && !/^:r[0-9a-z]+:$/.test(el.id)) {
    const idSel = '#' + escapeCssIdent(el.id);
    if (querySelectorAllInScope(queryScope, idSel).length === 1) return idSel;
  }

  const testId = el.getAttribute('data-testid') || el.getAttribute('data-cy');
  if (testId) {
    const attrName = el.hasAttribute('data-testid') ? 'data-testid' : 'data-cy';
    const attrSel = cssAttrEqualsSelector(attrName, testId);
    if (querySelectorAllInScope(queryScope, attrSel).length === 1) return attrSel;
  }

  const segments: string[] = [];
  let current: Element | null = el;
  let depth = 0;

  while (
    current &&
    current.nodeType === 1 &&
    current !== document.body &&
    current !== document.documentElement &&
    depth < 5
  ) {
    let seg = current.tagName.toLowerCase();
    if (current.id && !/^\d/.test(current.id) && !/^:r[0-9a-z]+:$/.test(current.id)) {
      seg = '#' + escapeCssIdent(current.id);
      segments.unshift(seg);
      break;
    }

    const classes = cleanClassList(current);
    if (classes.length > 0) {
      seg += '.' + classes.map(escapeCssIdent).join('.');
    }

    const isShadowTopChild =
      !current.parentElement &&
      typeof ShadowRoot !== 'undefined' &&
      queryScope instanceof ShadowRoot &&
      current.parentNode === queryScope;
    const parent: ParentNode | null = current.parentElement || (isShadowTopChild ? queryScope : null);
    if (parent && parent.children) {
      const currentTag = current.tagName;
      const sameTag = Array.from(parent.children).filter((c) => c.tagName === currentTag);
      if (sameTag.length > 1) {
        const idx = sameTag.indexOf(current) + 1;
        seg += ':nth-of-type(' + idx + ')';
      }
    }

    segments.unshift(seg);
    const candidate = segments.join(' > ');
    const matches = querySelectorAllInScope(queryScope, candidate);
    if (matches.length === 1 && matches[0] === el) {
      return candidate;
    }

    if (isShadowTopChild) {
      const hostCandidate = ':host > ' + candidate;
      const hostMatches = querySelectorAllInScope(queryScope, hostCandidate);
      if (hostMatches.length === 1 && hostMatches[0] === el) {
        return hostCandidate;
      }
      if (queryScope.children) {
        const childIdx = Array.from(queryScope.children).indexOf(current) + 1;
        if (childIdx > 0) {
          const nthSegs = segments.slice();
          nthSegs[0] = current.tagName.toLowerCase() + ':nth-child(' + childIdx + ')';
          const nthCandidate = ':host > ' + nthSegs.join(' > ');
          const nthMatches = querySelectorAllInScope(queryScope, nthCandidate);
          if (nthMatches.length === 1 && nthMatches[0] === el) {
            return nthCandidate;
          }
        }
      }
    }

    current = current.parentElement;
    depth += 1;
  }

  return segments.join(' > ') || el.tagName.toLowerCase();
}

/**
 * Builds a stable, unique CSS selector piercing open Shadow DOM via ` >>> `
 * and using `:host >` specificity for top-level shadow nodes without id/class.
 */
export function buildStableSelector(el: Element | null | undefined): string {
  if (!el || el.nodeType !== 1) return '';
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot && root.host) {
    return buildStableSelector(root.host) + ' >>> ' + localSelector(el, root);
  }
  return localSelector(el, document);
}

/**
 * Reads an element's CSS class list safely across HTML and SVG elements
 * (where `el.className` is an `SVGAnimatedString`).
 */
export function readClassName(el: Element | null | undefined): string {
  if (!el) return '';
  try {
    const attr = Element.prototype.getAttribute.call(el, 'class');
    if (attr) return attr;
  } catch {
    // ignore
  }
  const rawClassName = (el as { className?: unknown }).className;
  if (typeof rawClassName === 'string') return rawClassName;
  if (
    rawClassName &&
    typeof rawClassName === 'object' &&
    typeof (rawClassName as { baseVal?: unknown }).baseVal === 'string'
  ) {
    return (rawClassName as { baseVal: string }).baseVal;
  }
  return '';
}

export function readRawHref(el: Element | null | undefined): string {
  if (!el) return '';
  try {
    const h = Element.prototype.getAttribute.call(el, 'href');
    if (h) return h;
    const xh = Element.prototype.getAttribute.call(el, 'xlink:href');
    if (xh) return xh;
    if (typeof Element.prototype.getAttributeNS === 'function') {
      const ns = Element.prototype.getAttributeNS.call(el, 'http://www.w3.org/1999/xlink', 'href');
      if (ns) return ns;
    }
  } catch {
    // ignore
  }
  return '';
}

export function hasAnyHref(el: Element | null | undefined): boolean {
  if (!el) return false;
  try {
    if (Element.prototype.hasAttribute.call(el, 'href')) return true;
    if (Element.prototype.hasAttribute.call(el, 'xlink:href')) return true;
    if (
      typeof Element.prototype.hasAttributeNS === 'function' &&
      Element.prototype.hasAttributeNS.call(el, 'http://www.w3.org/1999/xlink', 'href')
    ) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function resolveUrlAgainstBase(raw: string): string {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('#') || /^(?:javascript|mailto|tel|sms|blob|data):/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const resolved = new URL(trimmed, document.baseURI || location.href);
    if (
      trimmed.startsWith('/') &&
      !trimmed.startsWith('//') &&
      resolved.origin === location.origin &&
      resolved.pathname + resolved.search + resolved.hash === trimmed
    ) {
      return trimmed;
    }
    return resolved.toString();
  } catch {
    return trimmed;
  }
}

export function readResolvedHref(el: Element | null | undefined): string {
  const raw = readRawHref(el);
  if (raw && raw.trim()) return resolveUrlAgainstBase(raw);
  try {
    if (
      el &&
      el.tagName &&
      el.tagName.toLowerCase() === 'a' &&
      hasAnyHref(el) &&
      document.querySelector('base[href]') &&
      document.baseURI &&
      document.baseURI !== location.href
    ) {
      return document.baseURI;
    }
  } catch {
    // ignore
  }
  return '';
}

export function closestAnchorWithHref(node: Node | null | undefined): Element | null {
  let cur: Element | null = node && node.nodeType === 1 ? (node as Element) : getComposedParent(node);
  while (cur) {
    if (cur.tagName && cur.tagName.toLowerCase() === 'a' && hasAnyHref(cur)) return cur;
    cur = getComposedParent(cur);
  }
  return null;
}

export function isVisibleElement(
  el: Element | null | undefined,
  opts?: VisibleElementOptions,
): boolean {
  if (!el || isOverlayNode(el)) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) {
    return false;
  }
  if (closestComposed(el, '[hidden], [aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  const minW = opts?.minWidth ?? 0;
  const minH = opts?.minHeight ?? 0;
  if (minW > 0 ? r.width < minW : r.width <= 0) return false;
  if (minH > 0 ? r.height < minH : r.height <= 0) return false;
  if (opts?.checkDetails !== false) {
    for (let ancestor = getComposedParent(el); ancestor; ancestor = getComposedParent(ancestor)) {
      if (ancestor.tagName !== 'DETAILS' || ancestor.hasAttribute('open')) continue;
      const summary = Array.from(ancestor.children).find((child) => child.tagName === 'SUMMARY');
      if (!summary || !composedContains(summary, el)) return false;
    }
  }
  return true;
}

export function resolveLabelledByDeep(node: Element | null | undefined): string {
  const raw = node && typeof node.getAttribute === 'function' ? node.getAttribute('aria-labelledby') : null;
  if (!raw) return '';
  const root = node && typeof node.getRootNode === 'function' ? node.getRootNode() : document;
  const rootGetById =
    root && 'getElementById' in root && typeof (root as Document | ShadowRoot).getElementById === 'function'
      ? (id: string) => (root as Document | ShadowRoot).getElementById(id)
      : null;
  return raw
    .trim()
    .split(/\s+/)
    .map((id) => {
      const ref = (rootGetById ? rootGetById(id) : null) || document.getElementById(id);
      if (!ref) return '';
      const txt = (ref as Partial<HTMLElement>).innerText || ref.textContent || '';
      return txt.trim();
    })
    .filter(Boolean)
    .join(' ')
    .slice(0, 160);
}

export function extractChildIconText(node: Element | null | undefined): string {
  if (!node || typeof node.querySelectorAll !== 'function') return '';
  const parts: string[] = [];
  for (const img of Array.from(node.querySelectorAll('img[alt]'))) {
    const alt = (img.getAttribute('alt') || '').trim();
    if (alt) parts.push(alt);
  }
  for (const svgTitle of Array.from(node.querySelectorAll('svg title'))) {
    const t = (svgTitle.textContent || '').trim();
    if (t) parts.push(t);
  }
  for (const svg of Array.from(node.querySelectorAll('svg[aria-label], [role="img"][aria-label]'))) {
    const a = (svg.getAttribute('aria-label') || '').trim();
    if (a) parts.push(a);
  }
  return parts.join(' ').slice(0, 160);
}

export function readAccessibleLabel(el: Element | null | undefined): string {
  if (!el) return '';
  const labelledBy = resolveLabelledByDeep(el);
  if (labelledBy) return labelledBy;
  const aria = (el.getAttribute('aria-label') || '').trim();
  if (aria) return aria;
  const visible = ((el as Partial<HTMLElement>).innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (visible) return visible.slice(0, 160);
  const iconText = extractChildIconText(el);
  if (iconText) return iconText;
  const title = (el.getAttribute('title') || '').trim();
  if (title) return title;
  return '';
}

const TRIVIAL_NOOP_STMT_RE =
  /^(?:return(?:\s+(?:undefined|null|false|true|void(?:\s+0|\s*\(\s*0\s*\))))?|undefined|null|false|true|void(?:\s+0|\s*\(\s*0\s*\))|[A-Za-z_$][\w$]*\.(?:preventDefault|stopPropagation|stopImmediatePropagation)\s*\(\s*\)|[A-Za-z_$][\w$]*\.returnValue\s*=\s*false|await\s+(?:Promise\.resolve\s*\([^()]*\)|undefined|null|false|true|0|''|""))$/i;

const TRIVIAL_NON_DOM_ASSIGN_RE =
  /^(?:(?:let|const|var)\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:=|\+=|-=|\*=|\/=|\|=|&=|\?\?=)\s*(?:true|false|null|undefined|void\s+0|-?\d+(?:\.\d+)?|'[^'\\]*'|"[^"\\]*"|`[^`\\$]*`|\[\s*\]|\{\s*\}|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/;

const TRIVIAL_NON_DOM_UPDATE_RE =
  /^(?:\+\+|--)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\+\+|--)?$/;

const DOM_OR_BROWSER_EFFECT_RE =
  /(?:^|\.)(?:document|location|history|localStorage|sessionStorage|navigator|cookieStore|indexedDB|caches|this|textContent|innerHTML|innerText|outerHTML|value|checked|selected|selectedIndex|disabled|hidden|open|className|classList|style|cssText|dataset|href|src|srcset|title|hash|search|pathname|scrollTop|scrollLeft|tabIndex|aria[A-Z]\w*|onload|onclick|onsubmit)$/i;

function isTrivialNoopStatements(body: string): boolean {
  const cleaned = body.trim();
  if (!cleaned) return true;
  if (/[{}?]|\b(?:if|else|for|while|do|switch|try|catch|throw|new|yield|delete)\b/.test(cleaned)) {
    return false;
  }
  const stmts = cleaned
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (stmts.length === 0) return true;
  for (const stmt of stmts) {
    if (TRIVIAL_NOOP_STMT_RE.test(stmt)) continue;
    const assignMatch = TRIVIAL_NON_DOM_ASSIGN_RE.exec(stmt);
    if (assignMatch) {
      const lhs = assignMatch[1] ?? '';
      if (lhs && !DOM_OR_BROWSER_EFFECT_RE.test(lhs) && !/\b(?:document|location|history|localStorage|sessionStorage|navigator)\b/.test(lhs)) {
        continue;
      }
    }
    if (/^\+\+|--|\+\+$|--$/.test(stmt)) {
      const updMatch = TRIVIAL_NON_DOM_UPDATE_RE.exec(stmt);
      const target = updMatch?.[1] ?? '';
      if (target && !DOM_OR_BROWSER_EFFECT_RE.test(target) && !/\b(?:document|location|history|localStorage|sessionStorage|navigator)\b/.test(target)) {
        continue;
      }
    }
    return false;
  }
  return true;
}

export function isEmptyHandlerText(src: string | null | undefined): boolean {
  if (!src || !src.trim()) return true;
  if (/\[native code\]/i.test(src)) return false;
  const noComments = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n\r]*/g, '')
    .trim();
  if (!noComments) return true;
  const bStart = noComments.indexOf('{');
  const bEnd = noComments.lastIndexOf('}');
  if (bStart !== -1 && bEnd > bStart) {
    const inner = noComments.slice(bStart + 1, bEnd).trim();
    return isTrivialNoopStatements(inner);
  }
  const arrow = noComments.indexOf('=>');
  if (arrow !== -1) {
    const expr = noComments.slice(arrow + 2).replace(/^\(\s*([\s\S]*?)\s*\)$/, '$1').trim();
    return isTrivialNoopStatements(expr);
  }
  return isTrivialNoopStatements(noComments);
}

export function isNonEmptyInlineAttr(rawAttr: string | null | undefined): boolean {
  if (!rawAttr) return false;
  const noComments = String(rawAttr)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n\r]*/g, '')
    .trim();
  if (!noComments) return false;
  return !isTrivialNoopStatements(noComments);
}

/**
 * Detects Blink's auto-generated empty inline handler stub
 * (e.g. `<div onkeydown="">` where `el.onkeydown.toString()` returns
 * `"function onkeydown() { [native code] }"`), as well as JS no-op functions.
 */
export function isBlinkEmptyInlineHandler(el: Element, attrName: string, fn: unknown): boolean {
  if (typeof fn !== 'function') return true;
  let src = '';
  try {
    src = Function.prototype.toString.call(fn).trim();
  } catch {
    return false;
  }
  if (isEmptyHandlerText(src)) return true;
  if (el.hasAttribute(attrName)) {
    const rawAttr = el.getAttribute(attrName) || '';
    if (!isNonEmptyInlineAttr(rawAttr)) {
      const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const blinkStubRe = new RegExp(`^function\\s+${escapedAttr}\\s*\\(\\s*\\)\\s*\\{\\s*\\[native code\\]\\s*\\}$`, 'i');
      if (blinkStubRe.test(src)) {
        return true;
      }
    }
  }
  return false;
}

export function fnv1a(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function getDeepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  let depth = 0;
  while (active && active.shadowRoot && active.shadowRoot.activeElement && depth < 12) {
    active = active.shadowRoot.activeElement;
    depth += 1;
  }
  return active;
}

export function snapshotElementVisual(el: Element | null | undefined): ElementVisualSnapshot | null {
  if (!el || !el.isConnected) return null;
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const checkedVal = (el as Partial<HTMLInputElement>).checked;
  return {
    bg: cs.backgroundColor,
    color: cs.color,
    opacity: cs.opacity,
    display: cs.display,
    visibility: cs.visibility,
    transform: cs.transform,
    borderColor: cs.borderColor,
    w: Math.round(r.width),
    h: Math.round(r.height),
    top: Math.round(r.top),
    left: Math.round(r.left),
    open: typeof el.hasAttribute === 'function' ? el.hasAttribute('open') : false,
    checked: typeof checkedVal === 'boolean' ? checkedVal : false,
    ariaExpanded: typeof el.getAttribute === 'function' ? el.getAttribute('aria-expanded') : null,
    ariaPressed: typeof el.getAttribute === 'function' ? el.getAttribute('aria-pressed') : null,
    ariaSelected: typeof el.getAttribute === 'function' ? el.getAttribute('aria-selected') : null,
    dataState: typeof el.getAttribute === 'function' ? el.getAttribute('data-state') : null,
    headlessUiState: typeof el.getAttribute === 'function' ? el.getAttribute('data-headlessui-state') : null,
    inlineStyle: typeof el.getAttribute === 'function' ? el.getAttribute('style') || '' : '',
  };
}
