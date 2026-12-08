import {
  buildStableSelector,
  closestAnchorWithHref,
  closestComposed,
  composedContains,
  extractChildIconText,
  fnv1a,
  getComposedParent,
  getRattleWindow,
  hasAnyHref,
  isBlinkEmptyInlineHandler,
  isEmptyHandlerText,
  isNonEmptyInlineAttr,
  isOverlayNode,
  isVisibleElement,
  readClassName,
  readResolvedHref,
  resolveDeepElement,
  resolveLabelledByDeep,
  resolveUrlAgainstBase,
  snapshotElementVisual,
  walkComposed,
  type AppStateSnapshot,
  type BoundingBoxWithCenter,
  type ClickStateSnapshot,
  type DiscoveredControl,
  type KeyboardA11yInspection,
  type LiveElementSnapshot,
  type LivePreClickInspection,
  type ModalDismissCandidate,
  type ModalDismissInspection,
  type PreconditionResult,
} from './dom.js';
import { getAttribution } from './source-map.js';
import {
  getTrackerCounters,
  inspectRegisteredEventListeners,
  isDecorativeRippleNode,
  isIdleNoisyNode,
} from './tracker.js';

export interface DiscoverControlsOptions {
  insideDialogOnly?: boolean;
  insidePopoverOnly?: boolean;
  batchId?: number;
}

export interface LivePreClickOptions {
  fallbackSelector?: string;
  skipScrollIntoView?: boolean;
  cx?: number;
  cy?: number;
}

export interface PreconditionOptions {
  fallbackSelector?: string;
  label?: string;
}

export interface ExpectedDismissState {
  isFormSubmitter: boolean;
  tagName: string;
  href: string;
  formAction: string;
  candidate: LiveElementSnapshot['candidate'];
}

const DIALOG_SELECTOR = '[role="dialog"], [aria-modal="true"], [data-modal], dialog[open], .modal.show';
const POPOVER_OPEN_SELECTOR = '[popover]:popover-open';

const DISCOVER_CONTROL_SELECTOR = [
  'button',
  'a[href]',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="option"]',
  '[role="link"]',
  '[role="treeitem"]',
  '[aria-haspopup]:not([aria-haspopup="false"])',
  'input[type="button"]',
  'input[type="submit"]',
  'input[type="reset"]',
  'input[type="checkbox"]',
  'summary',
  '[onclick]',
].join(', ');

const INTERACTIVE_ANCESTOR_DESCENDANT_SEL =
  'button, a[href], input, textarea, select, summary, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="switch"], [role="combobox"], [role="option"], [role="link"], [role="treeitem"]';

const REACT_CLICK_KEYS: readonly string[] = [
  'onClick',
  'onPointerDown',
  'onMouseDown',
  'onMouseUp',
  'onPointerUp',
  'onChange',
  'onSelect',
];

const VUE_CLICK_PROP_KEYS: readonly string[] = [
  'onClick',
  'onMousedown',
  'onMouseDown',
  'onPointerdown',
  'onPointerDown',
  'onMouseup',
  'onPointerup',
];

const SVELTE5_CLICK_PROPS: readonly string[] = [
  '__click',
  '__mousedown',
  '__pointerdown',
  '__mouseup',
  '__pointerup',
];

const SVELTE5_KEY_PROPS: readonly string[] = ['__keydown', '__keyup', '__keypress'];
const FRAMEWORK_KEY_PROPS: readonly string[] = [
  'onKeyDown',
  'onKeyUp',
  'onKeyPress',
  'onKeydown',
  'onKeyup',
  'onKeypress',
];

function inspectHandlerObj(obj: unknown, keys: readonly string[]): 'none' | 'empty' | 'real' {
  let sawEmpty = false;
  if (!obj || typeof obj !== 'object') return 'none';
  const rec = obj as Record<string, unknown>;
  for (const fnKey of keys) {
    const candidate = rec[fnKey];
    if (typeof candidate === 'function') {
      const src = Function.prototype.toString.call(candidate);
      if (isEmptyHandlerText(src)) sawEmpty = true;
      else return 'real';
    }
  }
  return sawEmpty ? 'empty' : 'none';
}

function extractSvelteHandler(val: unknown): ((...args: unknown[]) => unknown) | null {
  if (typeof val === 'function') return val as (...args: unknown[]) => unknown;
  if (Array.isArray(val) && typeof val[0] === 'function') {
    return val[0] as (...args: unknown[]) => unknown;
  }
  return null;
}

function extractVueInvokerFns(inv: unknown): Array<(...args: unknown[]) => unknown> {
  if (!inv) return [];
  const hasValProp =
    (typeof inv === 'object' || typeof inv === 'function') &&
    Object.prototype.hasOwnProperty.call(inv, 'value');
  if (hasValProp) {
    const val = (inv as { value?: unknown }).value;
    if (typeof val === 'function') return [val as (...args: unknown[]) => unknown];
    if (Array.isArray(val)) {
      return val.filter((f): f is (...args: unknown[]) => unknown => typeof f === 'function');
    }
    return [];
  }
  return typeof inv === 'function' ? [inv as (...args: unknown[]) => unknown] : [];
}

/**
 * Inspects an element for real vs empty JS/framework click handlers across
 * native top-layer attrs, inline/DOM onclick (with Blink empty-attr guard),
 * React, Vue 3 (_vei / __vei / Symbol('_vei')), Svelte 5, Angular Zone.js,
 * and declarative framework attributes.
 */
export function detectFrameworkHandler(el: Element | null | undefined): 'none' | 'empty' | 'real' {
  if (!el) return 'none';
  let sawEmpty = false;

  if (el.hasAttribute('popovertarget') || el.hasAttribute('commandfor')) {
    return 'real';
  }

  if (el.hasAttribute('onclick')) {
    const rawAttr = (el.getAttribute('onclick') || '').trim();
    if (!isNonEmptyInlineAttr(rawAttr)) sawEmpty = true;
    else return 'real';
  }

  const domOnClick = (el as unknown as Record<string, unknown>).onclick;
  if (typeof domOnClick === 'function') {
    if (isBlinkEmptyInlineHandler(el, 'onclick', domOnClick)) {
      sawEmpty = true;
    } else {
      return 'real';
    }
  }

  try {
    const rec = el as unknown as Record<string | symbol, unknown>;

    for (const sProp of SVELTE5_CLICK_PROPS) {
      const fn = extractSvelteHandler(rec[sProp]);
      if (fn) {
        const src = Function.prototype.toString.call(fn);
        if (isEmptyHandlerText(src)) sawEmpty = true;
        else return 'real';
      }
    }

    const ownKeys: Array<string | symbol> = [...Object.keys(el), ...Object.getOwnPropertySymbols(el)];
    for (const k of ownKeys) {
      const kStr = typeof k === 'string' ? k : '';
      if (kStr.startsWith('__reactProps$') || kStr.startsWith('__reactEventHandlers$')) {
        const res = inspectHandlerObj(rec[k], REACT_CLICK_KEYS);
        if (res === 'real') return 'real';
        if (res === 'empty') sawEmpty = true;
      }
      if (kStr.startsWith('__reactFiber$') || kStr.startsWith('__reactInternalInstance$')) {
        const fiber = rec[k] as { memoizedProps?: unknown } | null | undefined;
        if (fiber && fiber.memoizedProps) {
          const res = inspectHandlerObj(fiber.memoizedProps, REACT_CLICK_KEYS);
          if (res === 'real') return 'real';
          if (res === 'empty') sawEmpty = true;
        }
      }
      if (
        (kStr === '__vei' ||
          kStr === '_vei' ||
          (typeof k === 'symbol' && (k.description === '_vei' || k.description === '__vei'))) &&
        rec[k] &&
        typeof rec[k] === 'object'
      ) {
        const vei = rec[k] as Record<string, unknown>;
        for (const evKey of Object.keys(vei)) {
          if (
            !/^(?:onClick|onMousedown|onMouseDown|onPointerdown|onPointerDown|onMouseup|onPointerup)(?:_|$)/i.test(
              evKey,
            )
          ) {
            continue;
          }
          const fns = extractVueInvokerFns(vei[evKey]);
          for (const fn of fns) {
            const src = Function.prototype.toString.call(fn);
            if (isEmptyHandlerText(src)) sawEmpty = true;
            else return 'real';
          }
        }
      }
      if ((kStr === '__vnode' || kStr === '_vnode') && rec[k] && typeof rec[k] === 'object') {
        const vnode = rec[k] as { props?: unknown };
        if (vnode.props) {
          const res = inspectHandlerObj(vnode.props, VUE_CLICK_PROP_KEYS);
          if (res === 'real') return 'real';
          if (res === 'empty') sawEmpty = true;
        }
      }
      if (
        (kStr === '__zone_symbol__clickfalse' ||
          kStr === '__zone_symbol__clicktrue' ||
          kStr === '__zone_symbol__mousedownfalse' ||
          kStr === '__zone_symbol__pointerdownfalse') &&
        Array.isArray(rec[k]) &&
        (rec[k] as unknown[]).length > 0
      ) {
        for (const task of rec[k] as Array<{ callback?: unknown } | ((...a: unknown[]) => unknown)>) {
          const fn =
            task && typeof (task as { callback?: unknown }).callback === 'function'
              ? ((task as { callback: (...a: unknown[]) => unknown }).callback)
              : typeof task === 'function'
                ? task
                : null;
          if (fn) {
            const src = Function.prototype.toString.call(fn);
            if (isEmptyHandlerText(src)) sawEmpty = true;
            else return 'real';
          }
        }
      }
    }

    const vueComp = rec.__vueParentComponent as
      | { vnode?: { el?: unknown; props?: unknown } }
      | null
      | undefined;
    if (vueComp && vueComp.vnode && vueComp.vnode.el === el) {
      const res = inspectHandlerObj(vueComp.vnode.props, VUE_CLICK_PROP_KEYS);
      if (res === 'real') return 'real';
      if (res === 'empty') sawEmpty = true;
    }
  } catch {
    // ignore inaccessible host properties
  }

  if (!sawEmpty) {
    const hasPopupAttr = el.getAttribute('aria-haspopup');
    if (
      el.hasAttribute('data-bs-toggle') ||
      el.hasAttribute('data-bs-dismiss') ||
      el.hasAttribute('data-toggle') ||
      el.hasAttribute('hx-get') ||
      el.hasAttribute('hx-post') ||
      el.hasAttribute('hx-put') ||
      el.hasAttribute('hx-patch') ||
      el.hasAttribute('hx-delete') ||
      el.hasAttribute('x-on:click') ||
      el.hasAttribute('@click') ||
      el.hasAttribute('data-radix-collection-item') ||
      el.hasAttribute('aria-controls') ||
      (hasPopupAttr !== null && hasPopupAttr.toLowerCase() !== 'false') ||
      el.hasAttribute('data-state') ||
      el.hasAttribute('data-headlessui-state')
    ) {
      return 'real';
    }
  }

  const regClick = inspectRegisteredEventListeners(el, ['click', 'mouseup', 'pointerup']);
  if (regClick === 'real') return 'real';
  if (regClick === 'empty') sawEmpty = true;

  return sawEmpty ? 'empty' : 'none';
}

export function inspectRegisteredHandlerByAttr(
  attrName: string,
  attrVal: string,
  eventTypes: readonly string[],
  fallbackSelector?: string,
): 'none' | 'empty' | 'real' {
  const el = resolveDeepElement(attrName, attrVal, fallbackSelector, false);
  if (!el) return 'none';
  if (eventTypes.includes('submit')) {
    if (el.hasAttribute('onsubmit') && isNonEmptyInlineAttr(el.getAttribute('onsubmit'))) return 'real';
    const domOnSubmit = (el as unknown as Record<string, unknown>).onsubmit;
    if (typeof domOnSubmit === 'function' && !isBlinkEmptyInlineHandler(el, 'onsubmit', domOnSubmit)) {
      return 'real';
    }
  }
  return inspectRegisteredEventListeners(el, eventTypes);
}

function isModalDismissControl(el: Element): boolean {
  if (
    typeof el.matches === 'function' &&
    el.matches('[data-bs-dismiss="modal"], [data-dismiss="modal"], .btn-close, .modal-close, .close-btn, [data-close]')
  ) {
    return true;
  }
  const label = (
    (el as Partial<HTMLElement>).innerText ||
    el.textContent ||
    el.getAttribute('aria-label') ||
    ''
  )
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return ['×', '✕', '✖', 'x', 'close', 'cancel', 'dismiss'].includes(label);
}

function looksClickableNonSemantic(el: Element): boolean {
  const role = (el.getAttribute('role') || '').trim().toLowerCase();
  if (role === 'listbox') return false;
  if (
    closestComposed(
      el,
      'button, a[href], label, summary, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="switch"], [role="combobox"], [role="option"], [role="link"], [role="treeitem"]',
    ) ||
    closestAnchorWithHref(el)
  ) {
    return false;
  }
  if (
    el.querySelector(INTERACTIVE_ANCESTOR_DESCENDANT_SEL) ||
    Array.from(el.querySelectorAll('a')).some((a) => hasAnyHref(a))
  ) {
    return false;
  }
  if (
    el.shadowRoot &&
    (el.shadowRoot.querySelector(INTERACTIVE_ANCESTOR_DESCENDANT_SEL) ||
      Array.from(el.shadowRoot.querySelectorAll('a')).some((a) => hasAnyHref(a)))
  ) {
    return false;
  }
  const cs = getComputedStyle(el);
  if (cs.cursor !== 'pointer') return false;
  const r = el.getBoundingClientRect();
  if (r.width < 16 || r.height < 16 || r.width > 600 || r.height > 160) return false;
  const txt = ((el as Partial<HTMLElement>).innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const aria = (el.getAttribute('aria-label') || '').trim();
  if (!aria && (txt.length === 0 || txt.length > 80)) return false;
  const cls = readClassName(el);
  if (el.hasAttribute('tabindex') || el.hasAttribute('onclick') || el.hasAttribute('data-action')) {
    return true;
  }
  if (/(?:^|[\s_-])(?:btn|button|cta|chip|pill|tab|menuitem|action|clickable)(?:$|[\s_-])/i.test(cls)) {
    return true;
  }
  const hasBorder =
    parseFloat(cs.borderTopWidth) >= 1 &&
    cs.borderTopStyle !== 'none' &&
    cs.borderTopColor !== 'rgba(0, 0, 0, 0)';
  const hasBg =
    Boolean(cs.backgroundColor) &&
    cs.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
    cs.backgroundColor !== 'transparent';
  const hasPad =
    parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) >= 6 ||
    parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) >= 4;
  return (hasBorder || hasBg) && hasPad;
}

/**
 * Discovers visible interactive controls on the current page (or inside currently
 * open dialogs/popovers) and stamps monotonic `data-vodr-rattle-id` attributes.
 */
export function discoverControls(opts?: DiscoverControlsOptions): DiscoveredControl[] {
  const insideDialogOnly = Boolean(opts?.insideDialogOnly);
  const insidePopoverOnly = Boolean(opts?.insidePopoverOnly);
  const batchId = opts?.batchId ?? 1;
  const batchPrefix = 'rc-' + batchId + '-';
  const win = getRattleWindow();

  const nodeSet = new Set<Element>();
  const nonSemanticCandidates: Element[] = [];

  walkComposed(document.documentElement || document, (el) => {
    if (isOverlayNode(el)) return;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role === 'listbox') return;
    let matched = false;
    try {
      matched = typeof el.matches === 'function' && el.matches(DISCOVER_CONTROL_SELECTOR);
    } catch {
      matched = false;
    }
    if (matched || (el.tagName && el.tagName.toLowerCase() === 'a' && hasAnyHref(el))) {
      nodeSet.add(el);
      return;
    }
    const tag = el.tagName;
    if (tag === 'DIV' || tag === 'SPAN' || tag === 'LI' || tag.includes('-')) {
      nonSemanticCandidates.push(el);
    }
  });

  for (const el of nonSemanticCandidates) {
    if (nodeSet.has(el)) continue;
    if (isOverlayNode(el) || !isVisibleElement(el, { minWidth: 4, minHeight: 4, checkDetails: true })) {
      continue;
    }
    if (el.tagName.includes('-') && el.shadowRoot) {
      try {
        if (
          el.shadowRoot.querySelector(INTERACTIVE_ANCESTOR_DESCENDANT_SEL) ||
          Array.from(el.shadowRoot.querySelectorAll('a')).some((a) => hasAnyHref(a))
        ) {
          continue;
        }
      } catch {
        // ignore
      }
    }
    if (looksClickableNonSemantic(el)) {
      nodeSet.add(el);
    }
  }

  const results: DiscoveredControl[] = [];
  const getAttr = Element.prototype.getAttribute;

  for (const el of Array.from(nodeSet)) {
    if (isOverlayNode(el)) continue;
    if (!isVisibleElement(el, { minWidth: 4, minHeight: 4, checkDetails: true })) continue;

    const inDialog = Boolean(closestComposed(el, DIALOG_SELECTOR));
    let inOpenPopover = false;
    try {
      inOpenPopover = Boolean(closestComposed(el, POPOVER_OPEN_SELECTOR));
    } catch {
      inOpenPopover = false;
    }

    if (insidePopoverOnly) {
      if (!inOpenPopover) continue;
      if (isModalDismissControl(el)) continue;
    } else if (insideDialogOnly) {
      if (!inDialog) continue;
      if (isModalDismissControl(el)) continue;
    } else if (inDialog) {
      continue;
    }

    let rattleId = el.getAttribute('data-vodr-rattle-id');
    if (!rattleId) {
      win.__vodrRattleIdSeq = (win.__vodrRattleIdSeq || 0) + 1;
      rattleId = batchPrefix + win.__vodrRattleIdSeq;
      el.setAttribute('data-vodr-rattle-id', rattleId);
    }

    const r = el.getBoundingClientRect();
    const form =
      ((el as Partial<HTMLButtonElement>).form as Element | null | undefined) ||
      closestComposed(el, 'form');
    const tagName = el.tagName.toLowerCase();
    const type = (getAttr.call(el, 'type') || '').toLowerCase();
    const isSubmit =
      (tagName === 'input' && type === 'submit') ||
      (tagName === 'button' && Boolean(form) && (type === '' || type === 'submit'));

    const btnFormAction = resolveUrlAgainstBase(getAttr.call(el, 'formaction') || '');
    const btnFormMethod = getAttr.call(el, 'formmethod') || '';
    const formAction = [
      btnFormAction,
      form ? resolveUrlAgainstBase(getAttr.call(form, 'action') || '') : '',
    ]
      .filter(Boolean)
      .join(' ');
    const formMethod = (btnFormMethod || (form ? getAttr.call(form, 'method') || '' : '')).toLowerCase();
    const valueText = (el as Partial<HTMLInputElement>).value || '';
    const text = ((el as Partial<HTMLElement>).innerText || el.textContent || valueText)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    results.push({
      rattleId,
      tagName,
      type,
      role: (getAttr.call(el, 'role') || '').toLowerCase(),
      text,
      ariaLabel: getAttr.call(el, 'aria-label') || '',
      ariaLabelledByText: resolveLabelledByDeep(el),
      childIconText: extractChildIconText(el),
      title: getAttr.call(el, 'title') || '',
      id: el.id || '',
      name: getAttr.call(el, 'name') || '',
      href: readResolvedHref(el),
      target: (getAttr.call(el, 'target') || '').toLowerCase(),
      className: readClassName(el),
      dataTestId: getAttr.call(el, 'data-testid') || getAttr.call(el, 'data-cy') || '',
      dataAction: getAttr.call(el, 'data-action') || '',
      formAction,
      formMethod,
      formId: form ? form.id || '' : '',
      formClassName: form ? readClassName(form) : '',
      formTestId: form ? getAttr.call(form, 'data-testid') || getAttr.call(form, 'data-cy') || '' : '',
      disabled: Boolean((el as Partial<HTMLButtonElement>).disabled),
      ariaDisabled: getAttr.call(el, 'aria-disabled') === 'true',
      ariaCurrent: getAttr.call(el, 'aria-current') || '',
      ariaSelected: getAttr.call(el, 'aria-selected') || '',
      checked: Boolean((el as Partial<HTMLInputElement>).checked),
      hasDownload: el.hasAttribute('download'),
      isSubmit,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      source: getAttribution(el),
    });
  }

  return results;
}

export function scrollAndRect(
  rattleId: string,
  fallbackSelectorOrSkip?: string | boolean,
  skipScrollIntoView?: boolean,
): BoundingBoxWithCenter | null {
  const fallbackSelector = typeof fallbackSelectorOrSkip === 'string' ? fallbackSelectorOrSkip : undefined;
  const shouldSkipScroll =
    typeof fallbackSelectorOrSkip === 'boolean' ? fallbackSelectorOrSkip : Boolean(skipScrollIntoView);

  const el = resolveDeepElement('data-vodr-rattle-id', rattleId, fallbackSelector);
  if (!el || !el.isConnected) return null;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return null;
  if (!shouldSkipScroll) {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  }
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return {
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    cx: r.x + r.width / 2,
    cy: r.y + r.height / 2,
  };
}

function snapshotLiveElement(node: Element): LiveElementSnapshot {
  const getAttr = Element.prototype.getAttribute;
  const form =
    node.tagName === 'FORM'
      ? node
      : ((node as Partial<HTMLButtonElement>).form as Element | null | undefined) ||
        closestComposed(node, 'form');
  const btnFormAction = resolveUrlAgainstBase(getAttr.call(node, 'formaction') || '');
  const btnFormMethod = getAttr.call(node, 'formmethod') || '';
  const formAction = [
    btnFormAction,
    form ? resolveUrlAgainstBase(getAttr.call(form, 'action') || '') : '',
  ]
    .filter(Boolean)
    .join(' ');
  const formMethod = (btnFormMethod || (form ? getAttr.call(form, 'method') || '' : '')).toLowerCase();
  const href = readResolvedHref(node);
  const selector = buildStableSelector(node);
  const valText = (node as Partial<HTMLInputElement>).value || '';
  const text = ((node as Partial<HTMLElement>).innerText || node.textContent || valText)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

  return {
    selector,
    tagName: node.tagName.toLowerCase(),
    disabled: Boolean((node as Partial<HTMLButtonElement>).disabled),
    ariaDisabled: getAttr.call(node, 'aria-disabled') === 'true',
    href,
    formAction,
    candidate: {
      text,
      ariaLabel: getAttr.call(node, 'aria-label') || '',
      ariaLabelledByText: resolveLabelledByDeep(node),
      childIconText: extractChildIconText(node),
      title: getAttr.call(node, 'title') || '',
      id: getAttr.call(node, 'id') || '',
      name: getAttr.call(node, 'name') || '',
      href,
      className: readClassName(node),
      dataTestId: getAttr.call(node, 'data-testid') || getAttr.call(node, 'data-cy') || '',
      dataAction: getAttr.call(node, 'data-action') || '',
      formAction,
      formMethod,
      formId: form ? getAttr.call(form, 'id') || '' : '',
      formClassName: form ? readClassName(form) : '',
      formTestId: form ? getAttr.call(form, 'data-testid') || getAttr.call(form, 'data-cy') || '' : '',
    },
  };
}

/**
 * Live pre-click TOCTOU + shadow-piercing hit-test inspector.
 * Supports `(rattleId, cx, cy)`, `(rattleId, fallbackSelector?, skipScrollIntoView?)`,
 * or `(rattleId, options)`.
 */
export function livePreClickInspect(
  rattleId: string,
  arg2?: string | number | LivePreClickOptions,
  arg3?: boolean | number,
): LivePreClickInspection | null {
  let fallbackSelector: string | undefined;
  let skipScrollIntoView = false;
  let explicitCx: number | undefined;
  let explicitCy: number | undefined;

  if (typeof arg2 === 'number' && typeof arg3 === 'number') {
    explicitCx = arg2;
    explicitCy = arg3;
    skipScrollIntoView = true;
  } else if (arg2 && typeof arg2 === 'object') {
    fallbackSelector = arg2.fallbackSelector;
    skipScrollIntoView = Boolean(arg2.skipScrollIntoView);
    explicitCx = arg2.cx;
    explicitCy = arg2.cy;
  } else {
    fallbackSelector = typeof arg2 === 'string' ? arg2 : undefined;
    skipScrollIntoView = Boolean(arg3);
  }

  const el = resolveDeepElement('data-vodr-rattle-id', rattleId, fallbackSelector);
  if (!el || !el.isConnected) return null;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return null;
  if (closestComposed(el, '[hidden], [aria-hidden="true"]')) return null;

  if (!skipScrollIntoView) {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  }
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (
    explicitCx === undefined &&
    explicitCy === undefined &&
    (r.bottom <= 1 || r.top >= vh - 1 || r.right <= 1 || r.left >= vw - 1)
  ) {
    return null;
  }
  const cx =
    explicitCx !== undefined
      ? Math.max(1, Math.min(vw - 1, explicitCx))
      : Math.max(1, Math.min(vw - 1, r.x + r.width / 2));
  const cy =
    explicitCy !== undefined
      ? Math.max(1, Math.min(vh - 1, explicitCy))
      : Math.max(1, Math.min(vh - 1, r.y + r.height / 2));

  const stack = document.elementsFromPoint(cx, cy);
  let rawHit: Element | null = null;
  for (const node of stack) {
    if (isOverlayNode(node)) continue;
    rawHit = node;
    break;
  }

  const visitedShadowRoots = new Set<ShadowRoot>();
  let shadowDepth = 0;
  while (rawHit && rawHit.shadowRoot && !visitedShadowRoots.has(rawHit.shadowRoot) && shadowDepth < 12) {
    const sr = rawHit.shadowRoot;
    visitedShadowRoots.add(sr);
    shadowDepth += 1;
    if (typeof sr.elementsFromPoint !== 'function') break;
    const innerStack = sr.elementsFromPoint(cx, cy);
    let innerHit: Element | null = null;
    for (const node of innerStack) {
      if (isOverlayNode(node)) continue;
      if (node === rawHit) break;
      if (typeof node.getRootNode === 'function' && node.getRootNode() === sr) {
        innerHit = node;
        break;
      }
    }
    if (!innerHit) break;
    rawHit = innerHit;
  }

  let hitSnap: LiveElementSnapshot | undefined;
  if (rawHit && rawHit !== el && !composedContains(el, rawHit)) {
    const isOwnShadowHost = Boolean(rawHit.shadowRoot && composedContains(rawHit, el));
    if (!isOwnShadowHost) {
      const HIT_INTERACTIVE_SEL =
        'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="switch"], [role="combobox"], [role="listbox"], [role="option"], [role="link"], [role="treeitem"], input, summary, form';
      let interactiveHit: Element | null = null;
      for (let cur: Element | null = rawHit; cur; cur = getComposedParent(cur)) {
        if (
          (typeof cur.matches === 'function' && cur.matches(HIT_INTERACTIVE_SEL)) ||
          (cur.tagName && cur.tagName.toLowerCase() === 'a' && hasAnyHref(cur))
        ) {
          interactiveHit = cur;
          break;
        }
      }
      const chosenHit = interactiveHit || rawHit;
      if (chosenHit !== el && !composedContains(el, chosenHit)) {
        hitSnap = snapshotLiveElement(chosenHit);
      }
    }
  }

  return {
    rect: { x: r.x, y: r.y, width: r.width, height: r.height, cx, cy },
    target: snapshotLiveElement(el),
    hit: hitSnap,
  };
}

/**
 * Inspects a discovered control for keyboard accessibility across native tags,
 * slotted native children, tabindex, inline/DOM key handlers (with Blink empty guard),
 * React, Vue 3 (_vei / Symbol('_vei')), and Svelte 5 (__keydown/__keyup/__keypress).
 */
export function inspectKeyboardA11y(
  rattleId: string,
  fallbackSelector?: string,
): KeyboardA11yInspection {
  const el = resolveDeepElement('data-vodr-rattle-id', rattleId, fallbackSelector, false);
  if (!el || !el.isConnected) {
    return {
      nonSemantic: false,
      focusable: false,
      tagName: '',
      role: '',
      tabIndex: -1,
      hasInlineKeyHandler: false,
      rect: null,
    };
  }

  const NATIVE_INTERACTIVE_TAGS = new Set([
    'button',
    'a',
    'input',
    'select',
    'textarea',
    'summary',
    'details',
    'label',
  ]);
  const NATIVE_FOCUSABLE_CHILD_SEL =
    'button:not([disabled]), a[href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), summary';

  const tagName = el.tagName.toLowerCase();
  const role = (el.getAttribute('role') || '').trim().toLowerCase();
  const rawTabIndex = (el as Partial<HTMLElement>).tabIndex;
  const tabIndex = typeof rawTabIndex === 'number' ? rawTabIndex : -1;
  const focusable = tabIndex >= 0;

  const isNativeTag = NATIVE_INTERACTIVE_TAGS.has(tagName);
  const parent = getComposedParent(el);
  const insideNative = Boolean(
    parent && (closestComposed(parent, 'button, a[href], summary') || closestAnchorWithHref(parent)),
  );

  const checkChildFocusable = (child: Element): boolean => {
    if (!child || child === el || isOverlayNode(child)) return false;
    const cs = getComputedStyle(child);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const ti = (child as Partial<HTMLElement>).tabIndex;
    return typeof ti === 'number' ? ti >= 0 : true;
  };

  const scanSubtreeForNativeFocusable = (root: ParentNode | null | undefined): boolean => {
    if (!root || typeof root.querySelectorAll !== 'function') return false;
    for (const ch of Array.from(root.querySelectorAll(NATIVE_FOCUSABLE_CHILD_SEL))) {
      if (checkChildFocusable(ch)) return true;
    }
    for (const slot of Array.from(root.querySelectorAll('slot'))) {
      if (typeof (slot as HTMLSlotElement).assignedElements !== 'function') continue;
      for (const assigned of (slot as HTMLSlotElement).assignedElements({ flatten: true })) {
        if (assigned.matches && assigned.matches(NATIVE_FOCUSABLE_CHILD_SEL) && checkChildFocusable(assigned)) {
          return true;
        }
        if (typeof assigned.querySelectorAll === 'function') {
          for (const ch of Array.from(assigned.querySelectorAll(NATIVE_FOCUSABLE_CHILD_SEL))) {
            if (checkChildFocusable(ch)) return true;
          }
        }
      }
    }
    return false;
  };

  const hasNativeFocusableChild =
    scanSubtreeForNativeFocusable(el) ||
    (Boolean(el.shadowRoot) && scanSubtreeForNativeFocusable(el.shadowRoot));

  const nonSemantic = !isNativeTag && !insideNative && !hasNativeFocusableChild;

  const isNonEmptyKeyAttr = (attrName: string): boolean => {
    if (!el.hasAttribute(attrName)) return false;
    return isNonEmptyInlineAttr(el.getAttribute(attrName));
  };

  const isNonEmptyFn = (fn: unknown): boolean => {
    if (typeof fn !== 'function') return false;
    try {
      return !isEmptyHandlerText(Function.prototype.toString.call(fn));
    } catch {
      return true;
    }
  };

  const isNonEmptyDomKeyHandler = (attrName: 'onkeydown' | 'onkeyup' | 'onkeypress'): boolean => {
    const fn = (el as unknown as Record<string, unknown>)[attrName];
    if (typeof fn !== 'function') return false;
    return !isBlinkEmptyInlineHandler(el, attrName, fn);
  };

  let hasInlineKeyHandler = Boolean(
    isNonEmptyKeyAttr('onkeydown') ||
      isNonEmptyKeyAttr('onkeyup') ||
      isNonEmptyKeyAttr('onkeypress') ||
      isNonEmptyKeyAttr('@keydown') ||
      isNonEmptyKeyAttr('@keyup') ||
      isNonEmptyKeyAttr('x-on:keydown') ||
      isNonEmptyKeyAttr('x-on:keyup') ||
      isNonEmptyDomKeyHandler('onkeydown') ||
      isNonEmptyDomKeyHandler('onkeyup') ||
      isNonEmptyDomKeyHandler('onkeypress'),
  );

  if (!hasInlineKeyHandler) {
    try {
      const rec = el as unknown as Record<string | symbol, unknown>;
      for (const sProp of SVELTE5_KEY_PROPS) {
        const fn = extractSvelteHandler(rec[sProp]);
        if (fn && isNonEmptyFn(fn)) {
          hasInlineKeyHandler = true;
          break;
        }
      }

      if (!hasInlineKeyHandler) {
        const ownKeys: Array<string | symbol> = [...Object.keys(el), ...Object.getOwnPropertySymbols(el)];
        for (const k of ownKeys) {
          const kStr = typeof k === 'string' ? k : '';
          if (kStr.startsWith('__reactProps$') || kStr.startsWith('__reactEventHandlers$')) {
            const props = rec[k] as Record<string, unknown> | null | undefined;
            if (props && FRAMEWORK_KEY_PROPS.some((pk) => isNonEmptyFn(props[pk]))) {
              hasInlineKeyHandler = true;
              break;
            }
          }
          if (kStr.startsWith('__reactFiber$') || kStr.startsWith('__reactInternalInstance$')) {
            const fiber = rec[k] as { memoizedProps?: Record<string, unknown> } | null | undefined;
            const mProps = fiber && fiber.memoizedProps;
            if (mProps && FRAMEWORK_KEY_PROPS.some((pk) => isNonEmptyFn(mProps[pk]))) {
              hasInlineKeyHandler = true;
              break;
            }
          }
          if (
            (kStr === '__vei' ||
              kStr === '_vei' ||
              (typeof k === 'symbol' && (k.description === '_vei' || k.description === '__vei'))) &&
            rec[k] &&
            typeof rec[k] === 'object'
          ) {
            const vei = rec[k] as Record<string, unknown>;
            for (const ev of Object.keys(vei)) {
              if (!/^onKey(?:down|up|press)(?:_|$)/i.test(ev)) continue;
              const fns = extractVueInvokerFns(vei[ev]);
              if (fns.some((fn) => isNonEmptyFn(fn))) {
                hasInlineKeyHandler = true;
                break;
              }
            }
            if (hasInlineKeyHandler) break;
          }
          if ((kStr === '__vnode' || kStr === '_vnode') && rec[k] && typeof rec[k] === 'object') {
            const vProps = (rec[k] as { props?: Record<string, unknown> }).props;
            if (vProps && FRAMEWORK_KEY_PROPS.some((pk) => isNonEmptyFn(vProps[pk]))) {
              hasInlineKeyHandler = true;
              break;
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const r = el.getBoundingClientRect();
  const rect =
    r && r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;

  return {
    nonSemantic,
    focusable,
    tagName,
    role,
    tabIndex,
    hasInlineKeyHandler,
    rect,
  };
}

/**
 * Safe, reversible pre-click precondition helper for state-dependent controls:
 * - "Back to top" scroll-down with sticky/fixed header clearance + post-scroll occlusion rollback
 * - Empty adjacent search "Clear" seeding checking immediateScopes for populated or disallowed inputs
 *   before ever touching outerScopes.
 */
export function applyPrecondition(
  rattleId: string,
  fallbackOrOpts?: string | PreconditionOptions,
  labelOverride?: string,
): PreconditionResult {
  let fallbackSelector: string | undefined;
  let explicitLabel = labelOverride;

  if (fallbackOrOpts && typeof fallbackOrOpts === 'object') {
    fallbackSelector = fallbackOrOpts.fallbackSelector;
    explicitLabel = fallbackOrOpts.label ?? labelOverride;
  } else if (typeof fallbackOrOpts === 'string') {
    fallbackSelector = fallbackOrOpts;
  }

  const el = resolveDeepElement('data-vodr-rattle-id', rattleId, fallbackSelector, false);
  if (!el || !el.isConnected) return { applied: null };

  const primaryText = ((el as Partial<HTMLElement>).innerText || el.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
  const ariaLabel = el.getAttribute('aria-label') || '';
  const titleAttr = el.getAttribute('title') || '';
  const domLabel = [primaryText, ariaLabel, titleAttr]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const fallbackAsLabel =
    !explicitLabel && !domLabel && fallbackSelector && !/[#.\[\]>:]/.test(fallbackSelector)
      ? fallbackSelector
      : '';
  const label = (explicitLabel || domLabel || fallbackAsLabel).replace(/\s+/g, ' ').trim().toLowerCase();

  // Case A: Back-to-top / Scroll-to-top controls when already at top of a scrollable page
  if (/\b(back\s+to\s+top|scroll\s+to\s+top|go\s+to\s+top|top\s+of\s+page)\b/i.test(label)) {
    const scrollHeight = document.documentElement.scrollHeight;
    if (window.scrollY < 20 && scrollHeight > window.innerHeight + 40) {
      let isPinned = false;
      for (let cur: Element | null = el; cur && cur.nodeType === 1; cur = getComposedParent(cur)) {
        const pos = getComputedStyle(cur).position;
        if (pos === 'fixed' || pos === 'sticky') {
          isPinned = true;
          break;
        }
      }
      const origScrollY = window.scrollY;
      const elRect = el.getBoundingClientRect();
      const maxScroll = scrollHeight - window.innerHeight;
      let targetY = Math.min(280, maxScroll);
      if (!isPinned) {
        let topHeaderBottom = 0;
        walkComposed(document.body || document.documentElement || document, (node) => {
          if (
            node === el ||
            isOverlayNode(node) ||
            composedContains(node, el) ||
            composedContains(el, node)
          ) {
            return;
          }
          const cs = getComputedStyle(node);
          if (cs.position !== 'fixed' && cs.position !== 'sticky') return;
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) {
            return;
          }
          const nr = node.getBoundingClientRect();
          if (nr.top <= 4 && nr.bottom > 0 && nr.bottom < window.innerHeight * 0.4) {
            if (nr.right > elRect.left && nr.left < elRect.right) {
              if (nr.bottom > topHeaderBottom) topHeaderBottom = nr.bottom;
            }
          }
        });
        const elDocTop = elRect.top + origScrollY;
        const maxKeepVisible = Math.max(0, Math.floor(elDocTop - topHeaderBottom - 16));
        targetY = Math.min(targetY, maxKeepVisible);
      }
      if (targetY < 24) {
        return { applied: null };
      }
      try {
        window.scrollTo({ top: targetY, left: 0, behavior: 'instant' });
      } catch {
        window.scrollTo(0, targetY);
      }
      const r2 = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let occluded =
        r2.width < 2 ||
        r2.height < 2 ||
        r2.bottom <= 1 ||
        r2.top >= vh - 1 ||
        r2.right <= 1 ||
        r2.left >= vw - 1;
      if (!occluded) {
        const cx2 = Math.max(1, Math.min(vw - 1, r2.x + r2.width / 2));
        const cy2 = Math.max(1, Math.min(vh - 1, r2.y + r2.height / 2));
        let topHit: Element | null = null;
        for (const h of document.elementsFromPoint(cx2, cy2)) {
          if (!isOverlayNode(h)) {
            topHit = h;
            break;
          }
        }
        let depth = 0;
        while (topHit && topHit.shadowRoot && topHit !== el && depth < 12) {
          depth += 1;
          if (typeof topHit.shadowRoot.elementsFromPoint !== 'function') break;
          const innerHits = topHit.shadowRoot.elementsFromPoint(cx2, cy2);
          let nextHit: Element | null = null;
          for (const h of innerHits) {
            if (!isOverlayNode(h) && h !== topHit) {
              nextHit = h;
              break;
            }
          }
          if (!nextHit) break;
          topHit = nextHit;
        }
        if (topHit && topHit !== el && !composedContains(el, topHit)) {
          occluded = true;
        }
      }
      if (occluded) {
        try {
          window.scrollTo({ top: origScrollY, left: 0, behavior: 'instant' });
        } catch {
          window.scrollTo(0, origScrollY);
        }
        return { applied: null };
      }
      return {
        applied: 'scroll-down',
        detail: 'Scrolled down to test scroll-to-top control',
      };
    }
    return { applied: null };
  }

  // Case B: Non-destructive Clear / Empty / Reset controls with adjacent empty text/search input
  const DESTRUCTIVE_CLEAR_RE =
    /\b(clear\s+all|clear\s+history|clear\s+data|empty\s+trash|factory\s+reset|delete|remove|destroy|wipe|purge)\b/i;
  if (/\b(clear|empty|reset)\b/i.test(label) && !DESTRUCTIVE_CLEAR_RE.test(label)) {
    const ALLOWED_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', '']);
    const NON_DATA_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

    const isVisibleInputNode = (node: Element | null): node is HTMLInputElement | HTMLTextAreaElement => {
      if (!node || node.nodeType !== 1 || isOverlayNode(node) || node === el) return false;
      const tag = node.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) {
        return false;
      }
      if (closestComposed(node, '[hidden], [aria-hidden="true"]')) return false;
      const r = node.getBoundingClientRect();
      return r.width >= 4 && r.height >= 4;
    };

    const isVisibleAllowedInput = (
      node: Element | null,
    ): node is HTMLInputElement | HTMLTextAreaElement => {
      if (!isVisibleInputNode(node)) return false;
      if (node.disabled || node.readOnly) return false;
      if (node.tagName === 'INPUT') {
        const t = (node.getAttribute('type') || 'text').trim().toLowerCase();
        if (!ALLOWED_INPUT_TYPES.has(t)) return false;
      }
      return true;
    };

    const isVisibleDisallowedInput = (node: Element | null): boolean => {
      if (!isVisibleInputNode(node)) return false;
      if (node.tagName === 'INPUT') {
        const t = (node.getAttribute('type') || 'text').trim().toLowerCase();
        if (NON_DATA_INPUT_TYPES.has(t)) return false;
        if (!ALLOWED_INPUT_TYPES.has(t)) return true;
      }
      return Boolean(node.disabled || node.readOnly);
    };

    const immediateScopes: Element[] = [];
    if (el.previousElementSibling) immediateScopes.push(el.previousElementSibling);
    if (el.nextElementSibling) immediateScopes.push(el.nextElementSibling);
    const searchWrap =
      typeof el.closest === 'function'
        ? el.closest('[role="search"], .search, .search-box, .input-group')
        : null;
    if (searchWrap) immediateScopes.push(searchWrap);
    if (el.parentElement) immediateScopes.push(el.parentElement);

    let targetInput: HTMLInputElement | HTMLTextAreaElement | null = null;
    let sawPopulatedImmediate = false;
    let sawDisallowedImmediate = false;

    for (const scope of immediateScopes) {
      if (isVisibleDisallowedInput(scope)) {
        sawDisallowedImmediate = true;
        break;
      }
      if (isVisibleAllowedInput(scope)) {
        if (String(scope.value || '').trim() !== '') {
          sawPopulatedImmediate = true;
          break;
        }
        targetInput = scope;
        break;
      }
      if (typeof scope.querySelectorAll === 'function') {
        for (const cand of Array.from(scope.querySelectorAll('input, textarea'))) {
          if (isVisibleDisallowedInput(cand)) {
            sawDisallowedImmediate = true;
            break;
          }
          if (!isVisibleAllowedInput(cand)) continue;
          if (String(cand.value || '').trim() !== '') {
            sawPopulatedImmediate = true;
            break;
          }
          if (!targetInput) targetInput = cand;
        }
      }
      if (sawDisallowedImmediate || sawPopulatedImmediate || targetInput) break;
    }

    if (sawDisallowedImmediate || sawPopulatedImmediate) {
      return { applied: null };
    }

    if (!targetInput) {
      const outerScopes: Element[] = [];
      const form =
        ((el as Partial<HTMLButtonElement>).form as Element | null | undefined) ||
        (typeof el.closest === 'function' ? el.closest('form') : null);
      if (form) outerScopes.push(form);
      if (
        el.parentElement &&
        el.parentElement.parentElement &&
        el.parentElement.parentElement !== document.body &&
        el.parentElement.parentElement !== document.documentElement
      ) {
        outerScopes.push(el.parentElement.parentElement);
      }
      for (const scope of outerScopes) {
        if (typeof scope.querySelectorAll === 'function') {
          for (const cand of Array.from(scope.querySelectorAll('input, textarea'))) {
            if (!isVisibleAllowedInput(cand)) continue;
            if (String(cand.value || '').trim() !== '') return { applied: null };
            if (!targetInput) targetInput = cand;
          }
        }
        if (targetInput) break;
      }
    }

    if (targetInput) {
      const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      const textareaSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      if (targetInput.tagName === 'TEXTAREA' && textareaSetter) {
        textareaSetter.call(targetInput, 'rattle-probe');
      } else if (targetInput.tagName === 'INPUT' && inputSetter) {
        inputSetter.call(targetInput, 'rattle-probe');
      } else {
        targetInput.value = 'rattle-probe';
      }
      targetInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      return {
        applied: 'seed-input',
        detail: 'Seeded empty input to test clear control',
      };
    }
  }

  return { applied: null };
}

function snapshotDismissControl(node: Element): {
  isFormSubmitter: boolean;
  snapshot: LiveElementSnapshot;
} {
  const getAttr = Element.prototype.getAttribute;
  const hasAttr = Element.prototype.hasAttribute;
  const formMethodDesc = window.HTMLFormElement
    ? Object.getOwnPropertyDescriptor(window.HTMLFormElement.prototype, 'method')
    : undefined;
  const btnFormMethodDesc = window.HTMLButtonElement
    ? Object.getOwnPropertyDescriptor(window.HTMLButtonElement.prototype, 'formMethod')
    : undefined;
  const inputFormMethodDesc = window.HTMLInputElement
    ? Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'formMethod')
    : undefined;

  const form =
    node.tagName === 'FORM'
      ? node
      : ((node as Partial<HTMLButtonElement>).form as Element | null | undefined) ||
        (typeof node.closest === 'function' ? node.closest('form') : null);
  const tagName = node.tagName.toLowerCase();
  const rawTypeAttr = (getAttr.call(node, 'type') || '').trim().toLowerCase();
  const nodeTypeProp = (node as Partial<HTMLButtonElement>).type;
  const effectiveType =
    tagName === 'button'
      ? typeof nodeTypeProp === 'string' && nodeTypeProp
        ? nodeTypeProp.toLowerCase()
        : rawTypeAttr || 'submit'
      : tagName === 'input'
        ? rawTypeAttr || 'text'
        : '';

  const btnFormAction = resolveUrlAgainstBase(getAttr.call(node, 'formaction') || '');
  const hasSubmitterMethod = Boolean(hasAttr.call(node, 'formmethod'));
  const btnFormMethod = hasSubmitterMethod ? getAttr.call(node, 'formmethod') || '' : '';
  const rawOwnerFormAction = form ? resolveUrlAgainstBase(getAttr.call(form, 'action') || '') : '';
  const rawOwnerFormMethod = form ? getAttr.call(form, 'method') || '' : '';
  const formAction = [btnFormAction, rawOwnerFormAction].filter(Boolean).join(' ');
  const formMethod = (btnFormMethod || rawOwnerFormMethod).trim().toLowerCase();

  const nativeSubmitterMethod = hasSubmitterMethod
    ? tagName === 'button' && btnFormMethodDesc?.get
      ? String(btnFormMethodDesc.get.call(node) || '')
      : tagName === 'input' && inputFormMethodDesc?.get
        ? String(inputFormMethodDesc.get.call(node) || '')
        : typeof (node as Partial<HTMLButtonElement>).formMethod === 'string'
          ? (node as Partial<HTMLButtonElement>).formMethod || ''
          : ''
    : '';
  const nativeOwnerFormMethod = form
    ? formMethodDesc?.get
      ? String(formMethodDesc.get.call(form) || '')
      : typeof (form as Partial<HTMLFormElement>).method === 'string'
        ? (form as Partial<HTMLFormElement>).method || ''
        : ''
    : '';
  const effectiveFormMethod = hasSubmitterMethod
    ? nativeSubmitterMethod
      ? nativeSubmitterMethod.toLowerCase()
      : 'get'
    : nativeOwnerFormMethod
      ? nativeOwnerFormMethod.toLowerCase()
      : 'get';

  const isFormSubmitter = Boolean(
    form &&
      effectiveFormMethod !== 'dialog' &&
      ((tagName === 'button' && effectiveType === 'submit') ||
        (tagName === 'input' && (effectiveType === 'submit' || effectiveType === 'image'))),
  );

  const href = readResolvedHref(node);
  const selector = buildStableSelector(node);
  const valText = (node as Partial<HTMLInputElement>).value || '';
  const text = ((node as Partial<HTMLElement>).innerText || node.textContent || valText)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  const formId = form ? getAttr.call(form, 'id') || '' : '';
  const formClassName = form ? readClassName(form) : '';
  const formTestId = form ? getAttr.call(form, 'data-testid') || getAttr.call(form, 'data-cy') || '' : '';

  return {
    isFormSubmitter,
    snapshot: {
      selector,
      tagName,
      disabled: Boolean((node as Partial<HTMLButtonElement>).disabled),
      ariaDisabled: getAttr.call(node, 'aria-disabled') === 'true',
      href,
      formAction,
      candidate: {
        text,
        ariaLabel: getAttr.call(node, 'aria-label') || '',
        ariaLabelledByText: resolveLabelledByDeep(node),
        childIconText: extractChildIconText(node),
        title: getAttr.call(node, 'title') || '',
        id: getAttr.call(node, 'id') || '',
        name: getAttr.call(node, 'name') || '',
        href,
        className: readClassName(node),
        dataTestId: getAttr.call(node, 'data-testid') || getAttr.call(node, 'data-cy') || '',
        dataAction: getAttr.call(node, 'data-action') || '',
        formAction,
        formMethod,
        formId,
        formClassName,
        formTestId,
      },
    },
  };
}

export function inspectModalDismiss(): ModalDismissInspection {
  const dialogs: Element[] = [];
  walkComposed(document.documentElement || document, (el) => {
    if (el.hasAttribute('data-vodr-rattle-dismiss')) {
      el.removeAttribute('data-vodr-rattle-dismiss');
    }
    if (!el.matches || !el.matches(DIALOG_SELECTOR)) return;
    if (isOverlayNode(el)) return;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 10 && r.height > 10) {
      dialogs.push(el);
    }
  });

  if (dialogs.length === 0) return { hadModal: false, candidates: [] };

  const SAFE_DISMISS_LABELS = new Set(['×', '✕', '✖', 'x', 'close', 'cancel', 'dismiss']);
  const DISMISS_ATTR_SEL =
    'button[aria-label*="close" i], button[data-close], .modal-close, .close-btn, .btn-close, [data-dismiss], [data-bs-dismiss="modal"]';
  const seen = new Set<Element>();
  const candidates: ModalDismissCandidate[] = [];
  let seq = 1;

  for (const dialog of dialogs) {
    const attrMatches: Element[] = [];
    const labelMatches: Element[] = [];
    walkComposed(dialog, (el) => {
      if (el === dialog) return;
      if (el.matches && el.matches(DISMISS_ATTR_SEL)) attrMatches.push(el);
      if (el.tagName === 'BUTTON') {
        const t = ((el as Partial<HTMLElement>).innerText || el.textContent || '').trim().toLowerCase();
        if (SAFE_DISMISS_LABELS.has(t)) labelMatches.push(el);
      }
    });
    for (const btn of [...attrMatches, ...labelMatches]) {
      if (seen.has(btn)) continue;
      seen.add(btn);
      const cs = getComputedStyle(btn);
      const r = btn.getBoundingClientRect();
      if (cs.display === 'none' || cs.visibility === 'hidden' || r.width < 2 || r.height < 2) {
        continue;
      }
      const dismissId = 'dm-' + seq++;
      btn.setAttribute('data-vodr-rattle-dismiss', dismissId);
      const info = snapshotDismissControl(btn);
      candidates.push({
        dismissId,
        isFormSubmitter: info.isFormSubmitter,
        snapshot: info.snapshot,
      });
    }
  }

  return { hadModal: true, candidates };
}

export function clickModalDismiss(
  dismissId: string,
  expected: ModalDismissCandidate | ExpectedDismissState,
): boolean {
  const expectedState: ExpectedDismissState =
    'snapshot' in expected
      ? {
          isFormSubmitter: expected.isFormSubmitter,
          tagName: expected.snapshot.tagName,
          href: expected.snapshot.href,
          formAction: expected.snapshot.formAction,
          candidate: expected.snapshot.candidate,
        }
      : expected;

  const btn = resolveDeepElement('data-vodr-rattle-dismiss', dismissId, '', false);
  clearModalDismiss();

  if (!btn || !btn.isConnected) return false;
  const cs = getComputedStyle(btn);
  const r = btn.getBoundingClientRect();
  if (cs.display === 'none' || cs.visibility === 'hidden' || r.width < 2 || r.height < 2) {
    return false;
  }
  const dialog = closestComposed(btn, DIALOG_SELECTOR);
  if (!dialog || isOverlayNode(dialog)) return false;
  const dcs = getComputedStyle(dialog);
  if (dcs.display === 'none' || dcs.visibility === 'hidden') return false;

  const live = snapshotDismissControl(btn);
  if (live.isFormSubmitter || live.snapshot.disabled || live.snapshot.ariaDisabled) return false;

  const liveState: ExpectedDismissState = {
    isFormSubmitter: live.isFormSubmitter,
    tagName: live.snapshot.tagName,
    href: live.snapshot.href,
    formAction: live.snapshot.formAction,
    candidate: live.snapshot.candidate,
  };
  if (JSON.stringify(liveState) !== JSON.stringify(expectedState)) return false;

  (btn as HTMLElement).click();
  return true;
}

export function clearModalDismiss(): void {
  walkComposed(document.documentElement || document, (prev) => {
    if (prev.hasAttribute('data-vodr-rattle-dismiss')) {
      prev.removeAttribute('data-vodr-rattle-dismiss');
    }
  });
}

export function isOverlaySettled(): boolean {
  const MODAL_SEL =
    '[role="dialog"], [aria-modal="true"], [data-modal], dialog[open], .modal.show, .modal.fade';
  const BACKDROP_SEL = '.modal-backdrop, .offcanvas-backdrop, [data-backdrop], [data-modal-backdrop]';
  let settled = true;
  walkComposed(document.documentElement || document, (el) => {
    if (isOverlayNode(el)) return;
    if (el.matches && el.matches(MODAL_SEL)) {
      if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.02) return;
      const r = el.getBoundingClientRect();
      if (r.width > 20 && r.height > 20) {
        settled = false;
        return false;
      }
    }
    if (el.matches && el.matches(BACKDROP_SEL)) {
      const cs = getComputedStyle(el);
      if (
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        cs.pointerEvents === 'none' ||
        parseFloat(cs.opacity) < 0.01
      ) {
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width > 10 && r.height > 10) {
        settled = false;
        return false;
      }
    }
  });
  return settled;
}

export function listOpenPopovers(): string[] {
  const open: string[] = [];
  walkComposed(document.documentElement || document, (node) => {
    if (isOverlayNode(node) || !node.hasAttribute('popover')) return;
    try {
      if (node.matches(':popover-open')) {
        open.push(buildStableSelector(node));
      }
    } catch {
      // ignore engines without :popover-open
    }
  });
  return open;
}

export function hideSpecificPopovers(targetSelectors: readonly string[], keepCount: number): number {
  const targets = new Set(targetSelectors || []);
  const opens: Array<{ el: HTMLElement; sel: string }> = [];
  walkComposed(document.documentElement || document, (node) => {
    if (isOverlayNode(node) || !node.hasAttribute('popover')) return;
    try {
      if (node.matches(':popover-open')) {
        opens.push({ el: node as HTMLElement, sel: buildStableSelector(node) });
      }
    } catch {
      // ignore
    }
  });

  let closed = 0;
  for (let i = opens.length - 1; i >= 0; i -= 1) {
    const entry = opens[i];
    if (entry && targets.has(entry.sel) && typeof entry.el.hidePopover === 'function') {
      try {
        entry.el.hidePopover();
        closed += 1;
      } catch {
        // ignore
      }
    }
  }
  if (closed === 0 && opens.length > keepCount) {
    for (let i = opens.length - 1; i >= keepCount; i -= 1) {
      const entry = opens[i];
      if (entry && typeof entry.el.hidePopover === 'function') {
        try {
          entry.el.hidePopover();
          closed += 1;
        } catch {
          // ignore
        }
      }
    }
  }
  return closed;
}

export function dismissOpenPopovers(): number {
  let closed = 0;
  walkComposed(document.documentElement || document, (el) => {
    if (isOverlayNode(el) || !el.hasAttribute('popover')) return;
    try {
      const htmlEl = el as HTMLElement;
      if (htmlEl.matches(':popover-open') && typeof htmlEl.hidePopover === 'function') {
        htmlEl.hidePopover();
        closed += 1;
      }
    } catch {
      // ignore
    }
  });
  return closed;
}

/**
 * Captures the canonical pre/post-click application state hash across light DOM and
 * open shadow roots (inputs, top-layer popovers/dialogs, ARIA/details, visible canvases,
 * external non-noisy DOM tree, and clicked-element persistent state).
 */
export function snapshotAppState(clickedEl: Element | null | undefined): AppStateSnapshot {
  const innerMenu = clickedEl
    ? closestComposed(
        clickedEl,
        '.dropdown-menu, [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
      )
    : null;
  const menuContainer = innerMenu
    ? closestComposed(innerMenu, '.dropdown, .btn-group, .dropup, .dropend, .dropstart') || innerMenu
    : null;

  const inputParts: string[] = [];
  const popoverParts: string[] = [];
  const canvasParts: string[] = [];
  const filteredAriaParts: string[] = [];
  let canvasCount = 0;

  const ARIA_STATE_SEL =
    'details, [aria-expanded], [aria-selected], [aria-pressed], [aria-checked], [hidden], [role="dialog"], [role="listbox"], [role="combobox"], [data-state], [data-headlessui-state], [data-radix-popper-content-wrapper], .show, .open, .active';

  walkComposed(document.documentElement || document, (el) => {
    if (isOverlayNode(el) || isIdleNoisyNode(el)) return;
    const tag = el.tagName;
    const inMenuContainer = Boolean(menuContainer && composedContains(menuContainer, el));

    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const inp = el as HTMLInputElement & HTMLSelectElement;
      inputParts.push(
        tag +
          ':' +
          (el.id || inp.name || '') +
          ':' +
          String(inp.value ?? '') +
          '|' +
          String(Boolean(inp.checked)) +
          '|' +
          String(inp.selectedIndex ?? '') +
          '|' +
          String(Boolean(inp.indeterminate)),
      );
    }

    if (el.hasAttribute('popover')) {
      try {
        if (el.matches(':popover-open')) {
          popoverParts.push('pop:' + (el.id || tag));
        }
      } catch {
        // ignore
      }
    }
    if (tag === 'DIALOG' && el.hasAttribute('open')) {
      popoverParts.push('dlg:' + (el.id || tag));
    }
    if (tag === 'DETAILS' && el.hasAttribute('open') && !inMenuContainer) {
      filteredAriaParts.push('det:' + (el.id || tag));
    }
    if (!inMenuContainer) {
      const dataState = el.getAttribute('data-state');
      const headlessState = el.getAttribute('data-headlessui-state');
      const role = el.getAttribute('role');
      if (el.hasAttribute('data-radix-popper-content-wrapper')) {
        const cs = getComputedStyle(el);
        filteredAriaParts.push(
          'radix:' + (el.id || '') + ':' + cs.display + ':' + cs.visibility + ':' + (dataState || ''),
        );
      }
      if (role === 'listbox') {
        const cs = getComputedStyle(el);
        if (cs.display !== 'none' && cs.visibility !== 'hidden' && !el.hasAttribute('hidden')) {
          filteredAriaParts.push('listbox:' + (el.id || '') + ':' + (dataState || ''));
        }
      }
      if (dataState === 'open') {
        filteredAriaParts.push('dstate:' + tag + '#' + (el.id || ''));
      }
      if (headlessState && /\bopen\b/i.test(headlessState)) {
        filteredAriaParts.push('hui:' + tag + '#' + (el.id || '') + ':' + headlessState);
      }
      if (el.getAttribute('aria-expanded') === 'true') {
        filteredAriaParts.push('exp:' + tag + '#' + (el.id || ''));
      }
    }

    if (tag === 'CANVAS' && canvasCount < 16) {
      const r = el.getBoundingClientRect();
      if (r.width >= 2 && r.height >= 2) {
        canvasCount += 1;
        try {
          canvasParts.push(fnv1a((el as HTMLCanvasElement).toDataURL('image/png')));
        } catch {
          canvasParts.push('tainted:' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
      }
    }

    if (!inMenuContainer && el.matches && el.matches(ARIA_STATE_SEL)) {
      const cs = getComputedStyle(el);
      const openVal = (el as Partial<HTMLDetailsElement>).open;
      filteredAriaParts.push(
        tag +
          '#' +
          (el.id || '') +
          ':' +
          String(Boolean(openVal)) +
          ':' +
          String(el.getAttribute('aria-expanded') || '') +
          ':' +
          String(el.getAttribute('aria-selected') || '') +
          ':' +
          String(el.getAttribute('aria-pressed') || '') +
          ':' +
          String(el.getAttribute('aria-checked') || '') +
          ':' +
          String(el.getAttribute('data-state') || '') +
          ':' +
          String(el.getAttribute('data-headlessui-state') || '') +
          ':' +
          String(el.getAttribute('role') || '') +
          ':' +
          String(el.hasAttribute('hidden')) +
          ':' +
          cs.display +
          ':' +
          cs.visibility +
          ':' +
          readClassName(el),
      );
    }
  });

  const extParts: string[] = [];
  // Capture <html> root attributes (e.g. data-theme="dark", class="dark", dir, lang),
  // document.title, and computed body theme colors so theme toggles never look like no-ops.
  const docEl = document.documentElement;
  if (docEl) {
    const rootAttrs: string[] = [];
    for (const attr of Array.from(docEl.attributes || [])) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('data-vodr-rattle')) continue;
      if (name === 'class' || name === 'style' || name === 'dir' || name === 'lang' || name.startsWith('data-')) {
        rootAttrs.push(name + '=' + attr.value);
      }
    }
    rootAttrs.sort();
    let bodyTheme = '';
    if (document.body) {
      try {
        const bcs = getComputedStyle(document.body);
        bodyTheme = bcs.backgroundColor + '|' + bcs.color;
      } catch {
        // ignore
      }
    }
    extParts.push('HTML:' + rootAttrs.join(';') + '|TITLE:' + (document.title || '') + '|BODY:' + bodyTheme);
  }
  const root = document.body || document.documentElement;
  if (root) {
    const stack: Node[] = [root];
    let steps = 0;
    while (stack.length > 0 && steps < 5000) {
      const node = stack.pop();
      if (!node) continue;
      if (isOverlayNode(node) || isIdleNoisyNode(node)) continue;
      if (clickedEl && (node === clickedEl || composedContains(clickedEl, node))) continue;
      if (menuContainer && (node === menuContainer || composedContains(menuContainer, node))) continue;
      steps += 1;
      if (node.nodeType === 1) {
        const el = node as Element;
        if (isDecorativeRippleNode(el)) continue;
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE') continue;
        const hiddenFlag = el.hasAttribute('hidden') ? 'H' : '';
        const ds = el.getAttribute('data-state');
        const cls = readClassName(el);
        extParts.push('<' + tag + hiddenFlag + (ds ? '[' + ds + ']' : '') + (cls ? '.' + cls : '') + '>');
        const cn = el.childNodes;
        if (cn && cn.length > 0) {
          for (let i = cn.length - 1; i >= 0; i -= 1) {
            const child = cn[i];
            if (child) stack.push(child);
          }
        }
        if (el.shadowRoot && el.shadowRoot.childNodes && el.shadowRoot.childNodes.length > 0) {
          const scn = el.shadowRoot.childNodes;
          for (let i = scn.length - 1; i >= 0; i -= 1) {
            const child = scn[i];
            if (child) stack.push(child);
          }
        }
      } else if (node.nodeType === 3) {
        const parent = node.parentElement;
        if (
          parent &&
          (parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE' || isDecorativeRippleNode(parent))
        ) {
          continue;
        }
        const txt = (node.nodeValue || '').trim();
        if (txt) extParts.push(txt);
      }
    }
  }

  let selfKey = '';
  if (clickedEl && clickedEl.isConnected && !menuContainer) {
    const cleanChildren = Array.from(clickedEl.children || []).filter((ch) => !isDecorativeRippleNode(ch));
    const cleanText = Array.from(clickedEl.childNodes || [])
      .filter((n) => !isDecorativeRippleNode(n))
      .map((n) => n.textContent || '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    const vis = snapshotElementVisual(clickedEl);
    selfKey = [
      cleanText,
      readClassName(clickedEl),
      clickedEl.getAttribute('style') || '',
      String(cleanChildren.length),
      clickedEl.getAttribute('aria-expanded') || '',
      clickedEl.getAttribute('aria-pressed') || '',
      clickedEl.getAttribute('aria-selected') || '',
      clickedEl.getAttribute('aria-checked') || '',
      clickedEl.getAttribute('data-state') || '',
      clickedEl.getAttribute('data-headlessui-state') || '',
      String(Boolean((clickedEl as Partial<HTMLDetailsElement>).open)),
      String(Boolean((clickedEl as Partial<HTMLInputElement>).checked)),
      vis ? vis.display + '|' + vis.visibility + '|' + vis.w + 'x' + vis.h : '',
    ].join('||');
  }

  return {
    inputsKey: fnv1a(inputParts.join('\n')),
    popoversKey: popoverParts.join('|'),
    ariaKey: fnv1a(filteredAriaParts.join('\n')),
    canvasesKey: canvasParts.join('|'),
    externalDomKey: fnv1a(extParts.join('|')),
    selfKey,
    inMenuContainer: Boolean(menuContainer),
  };
}

export interface HoverTriggerInfo {
  hoverId: string;
  selector: string;
  cx: number;
  cy: number;
  hasTabIndex: boolean;
}

export interface SameOriginIframeControl {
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
  rect: BoundingBoxWithCenter;
  source: ReturnType<typeof getAttribution>;
}

export interface IframeClickProbeResult {
  domChanged: boolean;
  urlChanged: boolean;
  newHref: string;
  oldHref: string;
  mutations: number;
  hasHandler: 'none' | 'empty' | 'real';
}

/**
 * Checks whether the current document displays a visible loading placeholder
 * (e.g. `aria-busy="true"`, `[role="progressbar"]`, or a short "Loading..." leaf node).
 */
export function hasVisibleLoadingIndicator(): boolean {
  let found = false;
  walkComposed(document.body || document.documentElement, (el) => {
    if (isOverlayNode(el)) return;
    if (!isVisibleElement(el, { minWidth: 4, minHeight: 4 })) return;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (el.getAttribute('aria-busy') === 'true' || role === 'progressbar') {
      found = true;
      return false;
    }
    if (el.children.length === 0) {
      const txt = ((el as Partial<HTMLElement>).innerText || el.textContent || '').trim();
      if (txt.length >= 4 && txt.length <= 40 && /^(?:loading|fetching|initializing)(?:\.{1,3}|…)?$/i.test(txt)) {
        found = true;
        return false;
      }
    }
  });
  return found;
}

/**
 * Finds visible hover/focus-within trigger containers that conceal hidden interactive
 * descendants (e.g. CSS `.menu:hover .sub { display: block }` dropdowns).
 */
export function discoverHoverTriggers(): HoverTriggerInfo[] {
  const win = getRattleWindow();
  const triggers: HoverTriggerInfo[] = [];
  const seen = new Set<Element>();

  walkComposed(document.body || document.documentElement, (el) => {
    if (isOverlayNode(el)) return;
    let isControl = false;
    try {
      isControl = typeof el.matches === 'function' && el.matches(DISCOVER_CONTROL_SELECTOR);
    } catch {
      isControl = false;
    }
    if (!isControl && !(el.tagName && el.tagName.toLowerCase() === 'a' && hasAnyHref(el))) return;
    if (isVisibleElement(el, { minWidth: 4, minHeight: 4, checkDetails: true })) return;
    // Skip controls hidden by [hidden], closed <details>, dialogs, or popovers (handled by click discovery)
    if (closestComposed(el, '[hidden], [aria-hidden="true"], [role="dialog"], [aria-modal="true"], dialog, [popover], details:not([open])')) {
      return;
    }

    // Walk up to find the nearest visible compact ancestor container that can be hovered
    let cur = getComposedParent(el);
    let bestTrigger: Element | null = null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isVisibleElement(cur, { minWidth: 16, minHeight: 16, checkDetails: true })) {
        const r = cur.getBoundingClientRect();
        if (r.width <= 520 && r.height <= 140) {
          // Prefer a visible focusable or direct label child inside the hover container
          let focusChild: Element | null = null;
          for (const ch of Array.from(cur.children)) {
            if (isVisibleElement(ch, { minWidth: 12, minHeight: 12, checkDetails: true })) {
              const ti = ch.getAttribute('tabindex');
              if (ti !== null && ti !== '-1') {
                focusChild = ch;
                break;
              }
              if (!focusChild) focusChild = ch;
            }
          }
          bestTrigger = focusChild || cur;
        }
        break;
      }
      cur = getComposedParent(cur);
    }

    if (!bestTrigger || seen.has(bestTrigger)) return;
    seen.add(bestTrigger);

    const r = bestTrigger.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return;
    let hoverId = bestTrigger.getAttribute('data-vodr-rattle-hover');
    if (!hoverId) {
      win.__vodrRattleIdSeq = (win.__vodrRattleIdSeq || 0) + 1;
      hoverId = 'rh-' + win.__vodrRattleIdSeq;
      bestTrigger.setAttribute('data-vodr-rattle-hover', hoverId);
    }
    const ti = bestTrigger.getAttribute('tabindex');
    triggers.push({
      hoverId,
      selector: buildStableSelector(bestTrigger),
      cx: r.x + r.width / 2,
      cy: r.y + r.height / 2,
      hasTabIndex: ti !== null && ti !== '-1',
    });
  });

  return triggers;
}

export function focusHoverTrigger(hoverId: string, focusIt: boolean): BoundingBoxWithCenter | null {
  const el = resolveDeepElement('data-vodr-rattle-hover', hoverId, undefined, false);
  if (!el || !el.isConnected) return null;
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  if (focusIt && typeof (el as HTMLElement).focus === 'function') {
    try {
      (el as HTMLElement).focus();
    } catch {
      // ignore
    }
  }
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return {
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    cx: r.x + r.width / 2,
    cy: r.y + r.height / 2,
  };
}

function splitCssSelectorList(selectorText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if ((ch === ')' || ch === ']') && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(selectorText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = selectorText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function collectHoverEmulationRules(rules: CSSRuleList, out: string[]): void {
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    const styleRule = rule as CSSStyleRule;
    if (typeof styleRule.selectorText === 'string' && styleRule.style) {
      if (/:(?:hover|focus-within)\b/i.test(styleRule.selectorText)) {
        const rewritten: string[] = [];
        for (const sel of splitCssSelectorList(styleRule.selectorText)) {
          if (/:(?:hover|focus-within)\b/i.test(sel)) {
            rewritten.push(sel.replace(/:(?:hover|focus-within)\b/gi, '[data-vodr-rattle-hover-active="1"]'));
          }
        }
        if (rewritten.length > 0 && styleRule.style.cssText) {
          out.push(`${rewritten.join(', ')} { ${styleRule.style.cssText} }`);
        }
      }
      continue;
    }
    const groupRule = rule as CSSGroupingRule & { conditionText?: string; media?: MediaList };
    if (groupRule.cssRules) {
      if (groupRule.media && groupRule.media.mediaText) {
        try {
          if (!window.matchMedia(groupRule.media.mediaText).matches) continue;
        } catch {
          // ignore invalid media query
        }
      }
      collectHoverEmulationRules(groupRule.cssRules, out);
    }
  }
}

export function clearEmulatedHoverTrigger(): void {
  try {
    walkComposed(document.documentElement, (node) => {
      if (node.hasAttribute('data-vodr-rattle-hover-active')) {
        node.removeAttribute('data-vodr-rattle-hover-active');
      }
    });
  } catch {
    // ignore
  }
  const existing = document.getElementById('__vodr-rattle-hover-emu');
  if (existing) existing.remove();
}

/**
 * Fallback for unfocused desktop browser windows (notably macOS Safari when running
 * in the background) where WebKit suppresses CSS `:hover` and `:focus-within` even
 * after WebDriver `pointerMove` and `el.focus()`. Mirrors only the page's own
 * `:hover` / `:focus-within` rules onto `[data-vodr-rattle-hover-active="1"]` for
 * the active hover trigger container and cleans up immediately after probing.
 */
export function emulateHoverTrigger(hoverId: string): boolean {
  clearEmulatedHoverTrigger();
  const el = resolveDeepElement('data-vodr-rattle-hover', hoverId, undefined, false);
  if (!el || !el.isConnected) return false;

  const rulesOut: string[] = [];
  for (let i = 0; i < document.styleSheets.length; i += 1) {
    const sheet = document.styleSheets[i];
    if (!sheet) continue;
    try {
      if (sheet.cssRules) collectHoverEmulationRules(sheet.cssRules, rulesOut);
    } catch {
      // cross-origin stylesheet
    }
  }
  if (rulesOut.length === 0) return false;

  let cur: Element | null = el;
  let hops = 0;
  while (cur && cur !== document.body && cur !== document.documentElement && hops < 4) {
    cur.setAttribute('data-vodr-rattle-hover-active', '1');
    const parent = getComposedParent(cur);
    if (!parent || parent === document.body || parent === document.documentElement) break;
    const pr = parent.getBoundingClientRect();
    if (hops >= 1 && (pr.width > 560 || pr.height > 180)) break;
    cur = parent;
    hops += 1;
  }

  const styleEl = document.createElement('style');
  styleEl.id = '__vodr-rattle-hover-emu';
  styleEl.setAttribute('data-vodr-rattle-overlay', '1');
  styleEl.textContent = rulesOut.join('\n');
  (document.head || document.documentElement).appendChild(styleEl);
  return true;
}

let activeIframeProbe: {
  iframeId: string;
  controlId: string;
  doc: Document;
  observer: MutationObserver | null;
  mutations: number;
  beforeSnap: string;
  oldHref: string;
  hasHandler: 'none' | 'empty' | 'real';
} | null = null;

function snapshotDocumentQuick(doc: Document): string {
  try {
    const bodyText = (doc.body ? doc.body.innerText : '').trim();
    const htmlLen = doc.body ? doc.body.innerHTML.length : 0;
    const inputs = Array.from(doc.querySelectorAll('input, textarea, select'))
      .map((n) => {
        const i = n as HTMLInputElement & HTMLSelectElement;
        return `${i.value}|${String(Boolean(i.checked))}|${String(i.selectedIndex ?? '')}`;
      })
      .join(';');
    const rootAttrs = doc.documentElement
      ? Array.from(doc.documentElement.attributes)
          .filter((a) => !a.name.startsWith('data-vodr-rattle'))
          .map((a) => `${a.name}=${a.value}`)
          .sort()
          .join(';')
      : '';
    return fnv1a(`${doc.title}|${rootAttrs}|${htmlLen}|${bodyText}|${inputs}`);
  } catch {
    return '';
  }
}

/**
 * Discovers visible interactive controls inside visible same-origin `<iframe>` elements,
 * returning main-viewport click coordinates and full destructive-guard metadata.
 */
export function discoverSameOriginIframeControls(): SameOriginIframeControl[] {
  const win = getRattleWindow();
  const out: SameOriginIframeControl[] = [];
  const iframes = Array.from(document.querySelectorAll('iframe'));

  for (const iframe of iframes) {
    if (isOverlayNode(iframe)) continue;
    if (!isVisibleElement(iframe, { minWidth: 16, minHeight: 16, checkDetails: true })) continue;
    let doc: Document | null = null;
    let frameWin: Window | null = null;
    try {
      doc = iframe.contentDocument;
      frameWin = iframe.contentWindow;
      if (!doc || !frameWin || !doc.body) continue;
      // Access location.origin to verify same-origin cleanly
      if (frameWin.location.origin !== window.location.origin) continue;
    } catch {
      continue;
    }

    let iframeId = iframe.getAttribute('data-vodr-rattle-iframe');
    if (!iframeId) {
      win.__vodrRattleIdSeq = (win.__vodrRattleIdSeq || 0) + 1;
      iframeId = 'rif-' + win.__vodrRattleIdSeq;
      iframe.setAttribute('data-vodr-rattle-iframe', iframeId);
    }
    const iframeSelector = buildStableSelector(iframe);
    const iframeRect = iframe.getBoundingClientRect();
    const borderLeft = iframe.clientLeft || 0;
    const borderTop = iframe.clientTop || 0;

    const nodes = Array.from(doc.querySelectorAll(DISCOVER_CONTROL_SELECTOR));
    for (const el of nodes) {
      try {
        const cs = frameWin.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
        if (el.closest('[hidden], [aria-hidden="true"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        const vpX = iframeRect.left + borderLeft + r.left;
        const vpY = iframeRect.top + borderTop + r.top;
        const cx = vpX + r.width / 2;
        const cy = vpY + r.height / 2;
        let rattleId = el.getAttribute('data-vodr-rattle-id');
        if (!rattleId) {
          win.__vodrRattleIdSeq = (win.__vodrRattleIdSeq || 0) + 1;
          rattleId = 'ric-' + win.__vodrRattleIdSeq;
          el.setAttribute('data-vodr-rattle-id', rattleId);
        }
        const innerSel = buildStableSelector(el);
        const fullSel = `${iframeSelector} >>> ${innerSel}`;
        const valText = (el as Partial<HTMLInputElement>).value || '';
        const text = ((el as Partial<HTMLElement>).innerText || el.textContent || valText)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        const src = getAttribution(el);
        src.selector = fullSel;
        out.push({
          iframeId,
          iframeSelector,
          rattleId,
          selector: fullSel,
          tagName: el.tagName.toLowerCase(),
          role: (el.getAttribute('role') || '').toLowerCase(),
          text,
          ariaLabel: el.getAttribute('aria-label') || '',
          ariaLabelledByText: resolveLabelledByDeep(el),
          childIconText: extractChildIconText(el),
          title: el.getAttribute('title') || '',
          id: el.id || '',
          name: el.getAttribute('name') || '',
          href: readResolvedHref(el),
          className: readClassName(el),
          dataTestId: el.getAttribute('data-testid') || el.getAttribute('data-cy') || '',
          dataAction: el.getAttribute('data-action') || '',
          disabled: Boolean((el as Partial<HTMLButtonElement>).disabled),
          ariaDisabled: el.getAttribute('aria-disabled') === 'true',
          hasInlineOrFrameworkHandler: detectFrameworkHandler(el),
          rect: { x: vpX, y: vpY, width: r.width, height: r.height, cx, cy },
          source: src,
        });
      } catch {
        // ignore detached or inaccessible frame child
      }
    }
  }

  return out;
}

export function scrollAndLocateIframeControl(
  iframeId: string,
  controlId: string,
): BoundingBoxWithCenter | null {
  const iframe = document.querySelector(`[data-vodr-rattle-iframe="${iframeId}"]`) as HTMLIFrameElement | null;
  if (!iframe || !iframe.isConnected) return null;
  iframe.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  let doc: Document | null = null;
  try {
    doc = iframe.contentDocument;
  } catch {
    return null;
  }
  if (!doc) return null;
  const el = doc.querySelector(`[data-vodr-rattle-id="${controlId}"]`);
  if (!el || !el.isConnected) return null;
  try {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  } catch {
    // ignore
  }
  const ir = iframe.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const vpX = ir.left + (iframe.clientLeft || 0) + r.left;
  const vpY = ir.top + (iframe.clientTop || 0) + r.top;
  return {
    x: vpX,
    y: vpY,
    width: r.width,
    height: r.height,
    cx: vpX + r.width / 2,
    cy: vpY + r.height / 2,
  };
}

export function beginIframeClickProbe(iframeId: string, controlId: string): boolean {
  if (activeIframeProbe?.observer) {
    try {
      activeIframeProbe.observer.disconnect();
    } catch {
      // ignore
    }
  }
  activeIframeProbe = null;
  const iframe = document.querySelector(`[data-vodr-rattle-iframe="${iframeId}"]`) as HTMLIFrameElement | null;
  if (!iframe || !iframe.isConnected) return false;
  let doc: Document | null = null;
  let frameWin: Window | null = null;
  try {
    doc = iframe.contentDocument;
    frameWin = iframe.contentWindow;
  } catch {
    return false;
  }
  if (!doc || !frameWin) return false;
  const el = doc.querySelector(`[data-vodr-rattle-id="${controlId}"]`);
  const probeState = {
    iframeId,
    controlId,
    doc,
    observer: null as MutationObserver | null,
    mutations: 0,
    beforeSnap: snapshotDocumentQuick(doc),
    oldHref: frameWin.location.href,
    hasHandler: detectFrameworkHandler(el),
  };
  try {
    const obs = new MutationObserver((recs) => {
      probeState.mutations += recs.length;
    });
    if (doc.documentElement) {
      obs.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      probeState.observer = obs;
    }
  } catch {
    // ignore
  }
  activeIframeProbe = probeState;
  return true;
}

export function endIframeClickProbe(): IframeClickProbeResult {
  const state = activeIframeProbe;
  activeIframeProbe = null;
  if (!state) {
    return { domChanged: false, urlChanged: false, newHref: '', oldHref: '', mutations: 0, hasHandler: 'none' };
  }
  if (state.observer) {
    try {
      state.observer.disconnect();
    } catch {
      // ignore
    }
  }
  const iframe = document.querySelector(`[data-vodr-rattle-iframe="${state.iframeId}"]`) as HTMLIFrameElement | null;
  let newHref = state.oldHref;
  let afterSnap = state.beforeSnap;
  try {
    const doc = iframe?.contentDocument ?? state.doc;
    const frameWin = iframe?.contentWindow;
    if (frameWin) newHref = frameWin.location.href;
    if (doc) afterSnap = snapshotDocumentQuick(doc);
  } catch {
    // cross-origin navigation inside iframe counts as URL change
    return {
      domChanged: true,
      urlChanged: true,
      newHref: '(cross-origin)',
      oldHref: state.oldHref,
      mutations: state.mutations,
      hasHandler: state.hasHandler,
    };
  }
  const urlChanged = newHref.split('#')[0] !== state.oldHref.split('#')[0];
  const domChanged = state.mutations > 0 || afterSnap !== state.beforeSnap;
  return {
    domChanged,
    urlChanged,
    newHref,
    oldHref: state.oldHref,
    mutations: state.mutations,
    hasHandler: state.hasHandler,
  };
}

/**
 * Full click-state snapshot combining DOM/input/popover/canvas/ARIA hashes with
 * scroll, storage, clipboard, URL, dialogs, and live async tracker counts.
 */
export function snapshotClickState(rattleId: string, fallbackSelector?: string): ClickStateSnapshot {
  const el = rattleId
    ? resolveDeepElement('data-vodr-rattle-id', rattleId, fallbackSelector, false)
    : null;
  const appState = snapshotAppState(el);
  const counters = getTrackerCounters();
  return {
    ...appState,
    href: location.href,
    hash: location.hash,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    scrollHeight: document.documentElement ? document.documentElement.scrollHeight : 0,
    storageWrites: counters.storageWrites,
    clipboardWrites: counters.clipboardWrites,
    dialogs: counters.dialogs,
    asyncPending: counters.asyncPending,
  };
}
