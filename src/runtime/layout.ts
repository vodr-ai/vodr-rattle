import {
  buildStableSelector,
  closestComposed,
  composedContains,
  extractChildIconText,
  getComposedParent,
  getRattleWindow,
  hasAnyHref,
  isOverlayNode,
  isVisibleElement,
  readClassName,
  readRawHref,
  resolveDeepElement,
  resolveLabelledByDeep,
  resolveUrlAgainstBase,
  walkComposed,
  type AssetAndLocalhostScanResult,
  type BoundingBox,
  type BrokenAssetHit,
  type ClippingAncestor,
  type DiscoveredForm,
  type DiscoveredFormInput,
  type DiscoveredRoute,
  type LayoutXrayBundle,
  type LiveElementSnapshot,
  type LocalhostLeakHit,
  type ModalXrayHit,
  type OverflowHit,
  type OverlapHit,
  type PhantomZHit,
  type Soft404CheckResult,
  type StackingContextNode,
  type TextClipHit,
} from './dom.js';
import { getAttribution } from './source-map.js';

export interface FillFormPayload {
  value: string;
  numericSafe: boolean;
  validFill?: boolean;
  fallbackSelector?: string;
}

function getStackingContextReason(el: Element): { reason: string; zIndex: string } | null {
  const cs = getComputedStyle(el) as CSSStyleDeclaration & { webkitBackdropFilter?: string };
  if (cs.backdropFilter && cs.backdropFilter !== 'none') {
    return { reason: 'backdrop-filter: ' + cs.backdropFilter, zIndex: cs.zIndex };
  }
  if (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== 'none') {
    return { reason: '-webkit-backdrop-filter: ' + cs.webkitBackdropFilter, zIndex: cs.zIndex };
  }
  if (cs.transform && cs.transform !== 'none') {
    return { reason: 'transform: ' + cs.transform, zIndex: cs.zIndex };
  }
  if (cs.filter && cs.filter !== 'none') {
    return { reason: 'filter: ' + cs.filter, zIndex: cs.zIndex };
  }
  if (parseFloat(cs.opacity) < 1) {
    return { reason: 'opacity: ' + cs.opacity, zIndex: cs.zIndex };
  }
  if (cs.isolation === 'isolate') {
    return { reason: 'isolation: isolate', zIndex: cs.zIndex };
  }
  if (cs.contain && /(layout|paint|strict|content)/.test(cs.contain)) {
    return { reason: 'contain: ' + cs.contain, zIndex: cs.zIndex };
  }
  if (cs.clipPath && cs.clipPath !== 'none') {
    return { reason: 'clip-path: ' + cs.clipPath, zIndex: cs.zIndex };
  }
  if (cs.perspective && cs.perspective !== 'none') {
    return { reason: 'perspective: ' + cs.perspective, zIndex: cs.zIndex };
  }
  if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') {
    return { reason: 'mix-blend-mode: ' + cs.mixBlendMode, zIndex: cs.zIndex };
  }
  if (cs.willChange && /(transform|opacity|filter|backdrop-filter)/.test(cs.willChange)) {
    return { reason: 'will-change: ' + cs.willChange, zIndex: cs.zIndex };
  }
  if (cs.position !== 'static' && cs.zIndex !== 'auto') {
    return { reason: 'position: ' + cs.position + '; z-index: ' + cs.zIndex, zIndex: cs.zIndex };
  }
  return null;
}

function findPhantomZClasses(el: Element): string[] {
  const found: string[] = [];
  if (!el || !el.classList) return found;
  const cs = getComputedStyle(el);
  if (cs.zIndex !== 'auto') return found;
  for (const cls of el.classList) {
    if (/(?:^|:)z-(60|70|80|90|100)$/.test(cls)) {
      found.push(cls);
    }
  }
  return Array.from(new Set(found));
}

function findModalOccluderAtPoint(modal: Element, px: number, py: number): Element | null {
  function inspectStack(
    stack: Element[],
    hostEl: Element | null,
    visitedRoots: Set<ShadowRoot>,
  ): Element | null {
    for (const hit of stack) {
      if (isOverlayNode(hit)) continue;
      if (hostEl && hit === hostEl) break;
      if (hit === modal || composedContains(modal, hit)) {
        return null;
      }
      if (hit.shadowRoot && composedContains(hit, modal)) {
        if (!visitedRoots.has(hit.shadowRoot) && typeof hit.shadowRoot.elementsFromPoint === 'function') {
          visitedRoots.add(hit.shadowRoot);
          return inspectStack(hit.shadowRoot.elementsFromPoint(px, py), hit, visitedRoots);
        }
        continue;
      }
      if (composedContains(hit, modal)) continue;
      const hCs = getComputedStyle(hit);
      if (hCs.pointerEvents === 'none') continue;
      return hit;
    }
    return null;
  }
  return inspectStack(document.elementsFromPoint(px, py), null, new Set<ShadowRoot>());
}

/**
 * Inspects currently visible modals/dialogs/menus for clipping, header/sibling
 * occlusion, stacking-context traps, and phantom Tailwind v3 z-classes.
 */
export function modalXray(): ModalXrayHit[] {
  const MODAL_SEL = '[role="dialog"], [aria-modal="true"], [role="menu"], [data-modal], dialog[open], .modal.show';
  const HEADER_SEL = 'header, nav, [role="banner"]';
  const candidates: Element[] = [];
  const headers: Element[] = [];

  walkComposed(document.documentElement || document, (el) => {
    if (isOverlayNode(el)) return;
    if (
      el.matches &&
      el.matches(MODAL_SEL) &&
      isVisibleElement(el, { minWidth: 17, minHeight: 17 })
    ) {
      candidates.push(el);
    }
    if (el.matches && el.matches(HEADER_SEL)) {
      headers.push(el);
    }
  });

  const modals = candidates.filter(
    (m) => !candidates.some((other) => other !== m && composedContains(m, other)),
  );
  const results: ModalXrayHit[] = [];

  for (const modal of modals) {
    const mRect = modal.getBoundingClientRect();
    const mCs = getComputedStyle(modal);
    const mSource = getAttribution(modal);

    const phantomZClasses = findPhantomZClasses(modal);
    const clippingAncestors: ClippingAncestor[] = [];
    const stackingContexts: StackingContextNode[] = [];

    let anc = getComposedParent(modal);
    while (anc && anc !== document.documentElement) {
      if (!isOverlayNode(anc)) {
        const aCs = getComputedStyle(anc);
        const aSel = buildStableSelector(anc);

        const ox = aCs.overflowX;
        const oy = aCs.overflowY;
        const clipsX = ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll';
        const clipsY = oy === 'hidden' || oy === 'clip' || oy === 'auto' || oy === 'scroll';
        if ((clipsX || clipsY) && anc !== document.body) {
          const aRect = anc.getBoundingClientRect();
          if (clipsY && mRect.bottom > aRect.bottom + 2) {
            clippingAncestors.push({
              selector: aSel,
              overflow: oy,
              clippedPx: Math.round(mRect.bottom - aRect.bottom),
              edge: 'bottom',
            });
          } else if (clipsY && mRect.top < aRect.top - 2) {
            clippingAncestors.push({
              selector: aSel,
              overflow: oy,
              clippedPx: Math.round(aRect.top - mRect.top),
              edge: 'top',
            });
          }
          if (clipsX && mRect.right > aRect.right + 2) {
            clippingAncestors.push({
              selector: aSel,
              overflow: ox,
              clippedPx: Math.round(mRect.right - aRect.right),
              edge: 'right',
            });
          } else if (clipsX && mRect.left < aRect.left - 2) {
            clippingAncestors.push({
              selector: aSel,
              overflow: ox,
              clippedPx: Math.round(aRect.left - mRect.left),
              edge: 'left',
            });
          }
        }

        const sc = getStackingContextReason(anc);
        if (sc && anc !== document.body) {
          stackingContexts.push({
            selector: aSel,
            reason: sc.reason,
            zIndex: sc.zIndex,
          });
        }
      }
      anc = getComposedParent(anc);
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
    const samplePoints: Array<[number, number]> = [
      [mRect.left + mRect.width / 2, mRect.top + mRect.height / 2],
      [mRect.left + mRect.width / 2, mRect.top + Math.min(14, mRect.height * 0.2)],
      [mRect.left + Math.min(20, mRect.width * 0.2), mRect.top + Math.min(14, mRect.height * 0.2)],
      [mRect.right - Math.min(20, mRect.width * 0.2), mRect.top + Math.min(14, mRect.height * 0.2)],
      [mRect.left + mRect.width / 2, mRect.bottom - Math.min(14, mRect.height * 0.2)],
    ];

    for (const h of headers) {
      if (isOverlayNode(h) || composedContains(modal, h) || composedContains(h, modal)) continue;
      const hRect = h.getBoundingClientRect();
      const ix1 = Math.max(mRect.left, hRect.left);
      const iy1 = Math.max(mRect.top, hRect.top);
      const ix2 = Math.min(mRect.right, hRect.right);
      const iy2 = Math.min(mRect.bottom, hRect.bottom);
      if (ix2 - ix1 > 4 && iy2 - iy1 > 4) {
        samplePoints.push([(ix1 + ix2) / 2, (iy1 + iy2) / 2]);
      }
    }

    const occludedMap = new Map<
      string,
      { selector: string; tagName: string; zIndex: string; position: string }
    >();
    for (const [rawX, rawY] of samplePoints) {
      const px = clamp(rawX, 1, vw - 1);
      const py = clamp(rawY, 1, vh - 1);
      if (px < mRect.left || px > mRect.right || py < mRect.top || py > mRect.bottom) continue;
      const hit = findModalOccluderAtPoint(modal, px, py);
      if (hit) {
        const semantic = closestComposed(hit, HEADER_SEL) || hit;
        const sSel = buildStableSelector(semantic);
        const sCs = getComputedStyle(semantic);
        if (!occludedMap.has(sSel)) {
          occludedMap.set(sSel, {
            selector: sSel,
            tagName: semantic.tagName.toLowerCase(),
            zIndex: sCs.zIndex,
            position: sCs.position,
          });
        }
      }
    }

    const occludedBy = Array.from(occludedMap.values());
    const trapped = occludedBy.length > 0 || clippingAncestors.length > 0;

    const causalChain: string[] = [];
    const summaryParts: string[] = [];
    if (phantomZClasses.length > 0) {
      causalChain.push(
        'Modal ' +
          mSource.selector +
          ' uses phantom Tailwind class "' +
          phantomZClasses.join(' ') +
          '" -> computed z-index: ' +
          mCs.zIndex,
      );
    }
    for (const clip of clippingAncestors) {
      const msg =
        'Clipped ' +
        clip.clippedPx +
        'px on ' +
        clip.edge +
        ' edge by ancestor ' +
        clip.selector +
        ' (overflow: ' +
        clip.overflow +
        ')';
      causalChain.push(msg);
      summaryParts.push(msg);
    }
    for (const occ of occludedBy) {
      const msg =
        'Painted behind ' +
        occ.selector +
        ' (position: ' +
        occ.position +
        '; z-index: ' +
        occ.zIndex +
        ')';
      causalChain.push(msg);
      summaryParts.push(msg);
    }
    for (const sc of stackingContexts) {
      const msg = 'Ancestor ' + sc.selector + ' creates a stacking context via ' + sc.reason;
      causalChain.push(msg);
      if (trapped) summaryParts.push(msg);
    }

    results.push({
      selector: mSource.selector,
      text: mSource.text.slice(0, 80),
      trapped,
      occludedBy,
      clippingAncestors,
      stackingContexts,
      phantomZClasses,
      computedZIndex: mCs.zIndex,
      rect: { x: mRect.x, y: mRect.y, width: mRect.width, height: mRect.height },
      source: mSource,
      causalSummary: summaryParts.join('; ') || 'Modal renders cleanly at top stacking layer',
      causalChain,
    });
  }

  return results;
}

/**
 * Runs the 5-pass Causal CSS Layout X-Ray while automatically hiding Rattle's
 * visual overlay for clean measurement.
 */
export function layoutXray(vw?: number, vh?: number): LayoutXrayBundle {
  const win = getRattleWindow();
  const overlayApi = win.__vodrRattleOverlay;
  const wasOverlayVisible = overlayApi
    ? typeof overlayApi.isVisible === 'function'
      ? overlayApi.isVisible()
      : true
    : false;
  if (overlayApi && wasOverlayVisible) {
    try {
      overlayApi.setVisible(false);
    } catch {
      // ignore
    }
  }

  try {
    const effectiveVw =
      typeof vw === 'number' && vw > 0 ? Math.min(window.innerWidth, vw) : window.innerWidth;
    const effectiveVh =
      typeof vh === 'number' && vh > 0 ? Math.min(window.innerHeight, vh) : window.innerHeight;

    const bodyElements: Element[] = [];
    if (document.body) {
      walkComposed(document.body, (el) => {
        if (el === document.body) return;
        bodyElements.push(el);
      });
    }

    // 1. Horizontal Overflow Root Attribution
    const overflows: OverflowHit[] = [];
    const docScrollWidth = Math.max(
      document.documentElement.scrollWidth,
      document.body ? document.body.scrollWidth : 0,
    );

    if (docScrollWidth > effectiveVw + 1) {
      interface RawOverflowItem {
        el: Element;
        rect: DOMRect;
        overflowPx: number;
        culprits: string[];
        hasStrongCause: boolean;
      }
      const rawOverflowing: RawOverflowItem[] = [];

      for (const el of bodyElements) {
        if (!isVisibleElement(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right <= effectiveVw + 1 && r.left >= -1) continue;

        let clippedInsideViewport = false;
        let p = getComposedParent(el);
        while (p && p !== document.documentElement) {
          const pCs = getComputedStyle(p);
          if (
            pCs.overflowX === 'hidden' ||
            pCs.overflowX === 'clip' ||
            pCs.overflowX === 'auto' ||
            pCs.overflowX === 'scroll'
          ) {
            const pr = p.getBoundingClientRect();
            if (pr.right <= effectiveVw + 1 && pr.left >= -1) {
              clippedInsideViewport = true;
              break;
            }
          }
          p = getComposedParent(p);
        }
        if (clippedInsideViewport) continue;

        const cs = getComputedStyle(el);
        const culprits: string[] = [];
        const minW = parseFloat(cs.minWidth);
        const w = parseFloat(cs.width);
        if (!Number.isNaN(minW) && minW > effectiveVw) culprits.push('min-width: ' + cs.minWidth);
        if (cs.whiteSpace === 'nowrap' && el.scrollWidth > effectiveVw) {
          culprits.push('white-space: nowrap');
        }
        if (cs.display.includes('flex') && cs.flexWrap === 'nowrap' && el.scrollWidth > effectiveVw) {
          culprits.push('flex-wrap: nowrap');
        }
        if (cs.display.includes('grid') && cs.gridTemplateColumns && cs.gridTemplateColumns !== 'none') {
          const pxTracks = cs.gridTemplateColumns.match(/[\d.]+px/g) || [];
          const sumTracks = pxTracks.reduce((a, b) => a + parseFloat(b), 0);
          if (sumTracks > effectiveVw) {
            culprits.push('grid-template-columns (' + Math.round(sumTracks) + 'px)');
          }
        }
        if (culprits.length === 0 && !Number.isNaN(w) && w > effectiveVw) {
          const tag = el.tagName.toLowerCase();
          const styleObj = (el as Partial<HTMLElement>).style;
          if (
            tag === 'img' ||
            tag === 'table' ||
            tag === 'pre' ||
            tag === 'svg' ||
            Boolean(styleObj && (styleObj.width || styleObj.minWidth))
          ) {
            culprits.push('width: ' + Math.round(w) + 'px');
          }
        }

        const overflowPx = Math.round(Math.max(r.right - effectiveVw, -r.left));
        rawOverflowing.push({
          el,
          rect: r,
          overflowPx,
          culprits,
          hasStrongCause: culprits.length > 0,
        });
      }

      const filtered = rawOverflowing.filter((item) => {
        const hasBetterDescendant = rawOverflowing.some((other) => {
          if (other === item || !composedContains(item.el, other.el)) return false;
          if (other.overflowPx > item.overflowPx + 2) return true;
          if (!item.hasStrongCause && other.hasStrongCause) return true;
          if (!item.hasStrongCause && !other.hasStrongCause && other.overflowPx >= item.overflowPx - 2) {
            return true;
          }
          return false;
        });
        if (hasBetterDescendant) return false;

        const coveredByStrongAncestor = rawOverflowing.some((other) => {
          if (other === item || !composedContains(other.el, item.el)) return false;
          return other.hasStrongCause && other.overflowPx >= item.overflowPx - 2;
        });
        if (coveredByStrongAncestor) return false;

        return true;
      });

      filtered.sort((a, b) => b.overflowPx - a.overflowPx);
      for (const hit of filtered.slice(0, 5)) {
        const src = getAttribution(hit.el);
        const cs = getComputedStyle(hit.el);
        const cssCulprits =
          hit.culprits.length > 0
            ? hit.culprits
            : [
                'computed width: ' +
                  Math.round(hit.rect.width) +
                  'px (viewport: ' +
                  effectiveVw +
                  'px, display: ' +
                  cs.display +
                  ')',
              ];

        overflows.push({
          selector: src.selector,
          text: src.text.slice(0, 80),
          overflowPx: hit.overflowPx,
          viewportWidth: effectiveVw,
          scrollWidth: docScrollWidth,
          cssCulprits,
          rect: {
            x: Math.max(0, hit.rect.x),
            y: Math.max(0, hit.rect.y),
            width: Math.min(effectiveVw, hit.rect.width),
            height: Math.min(effectiveVh, hit.rect.height),
          },
          source: src,
        });
      }
    }

    // 2. Text Clipping without text-overflow: ellipsis
    const clippedText: TextClipHit[] = [];
    const TEXT_TAGS = new Set([
      'P',
      'SPAN',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'A',
      'BUTTON',
      'DIV',
      'LI',
      'TD',
      'TH',
      'LABEL',
    ]);
    const seenClipEls: Element[] = [];

    for (const el of bodyElements) {
      if (!TEXT_TAGS.has(el.tagName)) continue;
      if (!isVisibleElement(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.overflowX !== 'hidden' && cs.overflowX !== 'clip') continue;
      if (cs.textOverflow === 'ellipsis') continue;
      if (el.clientWidth < 12) continue;
      if (el.scrollWidth <= el.clientWidth + 3) continue;

      const hasBlockChild = Array.from(el.children).some((c) => {
        const d = getComputedStyle(c).display;
        return d === 'block' || d === 'flex' || d === 'grid' || d === 'table';
      });
      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => (n.textContent || '').trim())
        .join(' ')
        .trim();
      const fullText = ((el as Partial<HTMLElement>).innerText || el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!fullText) continue;
      if (hasBlockChild && !directText) continue;

      if (seenClipEls.some((prev) => composedContains(prev, el) || composedContains(el, prev))) continue;
      seenClipEls.push(el);

      const r = el.getBoundingClientRect();
      const src = getAttribution(el);
      clippedText.push({
        selector: src.selector,
        text: fullText.slice(0, 80),
        clippedPx: Math.round(el.scrollWidth - el.clientWidth),
        scrollWidth: Math.round(el.scrollWidth),
        clientWidth: Math.round(el.clientWidth),
        cssDetail:
          'overflow-x: ' +
          cs.overflowX +
          '; white-space: ' +
          cs.whiteSpace +
          '; text-overflow: ' +
          cs.textOverflow,
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
        source: src,
      });
      if (clippedText.length >= 6) break;
    }

    // 3. Overlapping Interactive Controls (mobile <= 480px only)
    const overlaps: OverlapHit[] = [];
    if (effectiveVw <= 480) {
      const INTERACTIVE_SEL =
        'button, a[href], [role="button"], [role="combobox"], input:not([type="hidden"]), select, summary';
      const interactives = bodyElements.filter((el) => {
        if (
          !(
            (el.matches && el.matches(INTERACTIVE_SEL)) ||
            (el.tagName && el.tagName.toLowerCase() === 'a' && hasAnyHref(el))
          )
        ) {
          return false;
        }
        if (!isVisibleElement(el, { minWidth: 10, minHeight: 10 })) return false;
        if (closestComposed(el, '[role="dialog"], [aria-modal="true"], [data-modal]')) return false;
        return true;
      });

      const getElementFragments = (el: Element, bounding: DOMRect): DOMRect[] => {
        const raw = typeof el.getClientRects === 'function' ? Array.from(el.getClientRects()) : [];
        const valid = raw.filter((r) => r.width >= 1 && r.height >= 1);
        return valid.length > 0 ? valid : [bounding];
      };
      const rectsArea = (rects: readonly DOMRect[], boundingArea: number): number => {
        if (rects.length === 1) return rects[0]!.width * rects[0]!.height;
        let sum = 0;
        for (const r of rects) sum += r.width * r.height;
        return Math.min(boundingArea, sum);
      };

      const interactiveBoxes = interactives.map((el) => {
        const bound = el.getBoundingClientRect();
        const rects = getElementFragments(el, bound);
        const area = rectsArea(rects, bound.width * bound.height);
        return { el, bound, rects, area };
      });

      const seenPairs = new Set<string>();
      for (let i = 0; i < interactiveBoxes.length; i += 1) {
        const itemA = interactiveBoxes[i]!;
        const a = itemA.el;
        const ra = itemA.bound;
        const areaA = itemA.area;
        for (let j = i + 1; j < interactiveBoxes.length; j += 1) {
          const itemB = interactiveBoxes[j]!;
          const b = itemB.el;
          if (composedContains(a, b) || composedContains(b, a)) continue;
          const rb = itemB.bound;
          const outerIx = Math.max(0, Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left));
          const outerIy = Math.max(0, Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top));
          if (outerIx * outerIy <= 20) continue;

          // Use exact per-fragment client rects so multi-line wrapped inline <a> links never
          // falsely collide with sibling links/buttons via their outer union bounding box.
          let interArea = 0;
          if (itemA.rects.length === 1 && itemB.rects.length === 1) {
            interArea = outerIx * outerIy;
          } else {
            for (const fa of itemA.rects) {
              for (const fb of itemB.rects) {
                const fx = Math.max(0, Math.min(fa.right, fb.right) - Math.max(fa.left, fb.left));
                const fy = Math.max(0, Math.min(fa.bottom, fb.bottom) - Math.max(fa.top, fb.top));
                if (fx > 2 && fy > 2) {
                  interArea += fx * fy;
                }
              }
            }
          }
          if (interArea <= 20) continue;

          const areaB = itemB.area;
          const unionArea = Math.max(interArea, areaA + areaB - interArea);
          const iou = unionArea > 0 ? interArea / unionArea : 0;
          if (iou <= 0.15) continue;

          const srcA = getAttribution(a);
          const srcB = getAttribution(b);
          const key = [srcA.selector, srcB.selector].sort().join('||');
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);

          const ux = Math.min(ra.left, rb.left);
          const uy = Math.min(ra.top, rb.top);
          const ur = Math.max(ra.right, rb.right);
          const ub = Math.max(ra.bottom, rb.bottom);

          overlaps.push({
            selectorA: srcA.selector,
            textA: srcA.text.slice(0, 50),
            selectorB: srcB.selector,
            textB: srcB.text.slice(0, 50),
            iou: Number(iou.toFixed(3)),
            overlapPercent: Math.round(iou * 100),
            rect: { x: ux, y: uy, width: ur - ux, height: ub - uy },
            sourceA: srcA,
            sourceB: srcB,
          });
          if (overlaps.length >= 6) break;
        }
        if (overlaps.length >= 6) break;
      }
    }

    // 4. Phantom Tailwind v3 z-classes (z-60..z-100) computing to z-index: auto
    const phantomZ: PhantomZHit[] = [];
    for (const el of bodyElements) {
      if (!el.classList || el.classList.length === 0) continue;
      if (!isVisibleElement(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.zIndex !== 'auto') continue;
      for (const cls of el.classList) {
        if (/(?:^|:)z-(60|70|80|90|100)$/.test(cls)) {
          const r = el.getBoundingClientRect();
          const src = getAttribution(el);
          phantomZ.push({
            selector: src.selector,
            text: src.text.slice(0, 60),
            phantomClass: cls,
            computedZIndex: cs.zIndex,
            rect: { x: r.x, y: r.y, width: r.width, height: r.height },
            source: src,
          });
          break;
        }
      }
    }

    // 5. Currently open modals
    const modals = modalXray();

    return { overflows, clippedText, overlaps, phantomZ, modals };
  } finally {
    if (overlayApi && wasOverlayVisible) {
      try {
        overlayApi.setVisible(true);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Evaluates whether the current HTTP 200 page is actually a Soft 404 (SPA catch-all
 * Not Found page), preserving all R1-R3 doc/monitor/question/chrome/shadow-style guards.
 */
export function checkSoft404(): Soft404CheckResult {
  const STRONG_404_RE =
    /^\s*(?:error\s+)?404(?:\s*[-:|—–]\s*(?:page\s+)?not\s+found|\s+(?:not\s+found|page\s+not\s+found)|\s*$)|^\s*(?:error\s+)?404\s+error\s*$|(?:page|route|resource)\s+(?:not\s+found|could\s+not\s+be\s+found|doesn['’]t\s+exist)|this\s+page\s+could\s+not\s+be\s+found|we\s+couldn['’]t\s+find\s+(?:that|this)\s+page|^\s*page\s+not\s+found\b/i;
  const UNAMBIGUOUS_404_RE =
    /^\s*(?:(?:error\s+)?404(?:\s*[-:|—–]\s*(?:page\s+)?not\s+found|\s+(?:not\s+found|page\s+not\s+found|error)|\s*:\s*this\s+page\s+could\s+not\s+be\s+found)?|page\s+not\s+found|this\s+page\s+could\s+not\s+be\s+found)\s*(?:[-:|—–]\s*[^-:|—–]{1,40})?$/i;
  const DOC_TITLE_GUARD_RE =
    /\b(?:how\s+to|guide|tutorial|handling|fixing|status\s+codes?|http\s+codes?|reference|explained|what\s+is|monitor|monitoring|dashboard|metrics|analytics|logs?|troubleshoot(?:ing)?|why\s+(?:am\s+i|do\s+i|is)|faq|diagnos(?:e|ing|tics?)|debug(?:ging)?)\b/i;
  const BODY_EXPLICIT_NOT_FOUND_RE =
    /this\s+page\s+could\s+not\s+be\s+found|the\s+page\s+you\s+(?:requested|are\s+looking\s+for)\s+(?:could\s+not\s+be\s+found|does\s+not\s+exist|doesn['’]t\s+exist)|we\s+couldn['’]t\s+find\s+(?:that|this)\s+page/i;
  const CHROME_SEL = 'header, nav, aside, [role="banner"], [role="navigation"], [role="complementary"]';
  const SKIP_TEXT_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE']);

  function isVisibleHeading(el: Element): boolean {
    return isVisibleElement(el, { minWidth: 2, minHeight: 2 });
  }

  function measureVisibleShadowText(sr: ShadowRoot): number {
    let total = 0;
    const visit = (node: Node): void => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (t) total += t.length;
        return;
      }
      if (node.nodeType === 1) {
        const el = node as Element;
        if (SKIP_TEXT_TAGS.has(el.tagName) || isOverlayNode(el)) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        for (const ch of Array.from(el.childNodes)) visit(ch);
      }
    };
    for (const ch of Array.from(sr.childNodes)) visit(ch);
    return total;
  }

  const title = (document.title || '').replace(/\s+/g, ' ').trim();
  const lightBodyText = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim();

  const mainH1s: string[] = [];
  const chromeH1s: string[] = [];
  const secondaryHeadings: string[] = [];
  let articleCount = 0;
  let articleParagraphs = 0;
  let articleTextLen = 0;
  let shadowOnlyTextLen = 0;

  walkComposed(document.body || document.documentElement || document, (el) => {
    if (isOverlayNode(el)) return;
    const tag = el.tagName;
    if (el.shadowRoot) {
      shadowOnlyTextLen += measureVisibleShadowText(el.shadowRoot);
    }
    if (tag === 'ARTICLE') {
      articleCount += 1;
      articleParagraphs += el.querySelectorAll('p').length;
      articleTextLen += ((el as Partial<HTMLElement>).innerText || el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim().length;
    }
    if (tag === 'H1' && isVisibleHeading(el)) {
      const txt = ((el as Partial<HTMLElement>).innerText || el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (txt) {
        if (closestComposed(el, CHROME_SEL)) {
          chromeH1s.push(txt);
        } else {
          mainH1s.push(txt);
        }
      }
    } else if (
      (tag === 'H2' || el.getAttribute('role') === 'heading') &&
      isVisibleHeading(el) &&
      !closestComposed(el, CHROME_SEL)
    ) {
      const txt = ((el as Partial<HTMLElement>).innerText || el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (txt) secondaryHeadings.push(txt);
    }
  });

  const bodyTextLen = lightBodyText.length + shadowOnlyTextLen;

  const isPrimary404Heading = (h: string): boolean =>
    STRONG_404_RE.test(h) ||
    (UNAMBIGUOUS_404_RE.test(h) &&
      !DOC_TITLE_GUARD_RE.test(h) &&
      !(/\?\s*$/.test(h) && !BODY_EXPLICIT_NOT_FOUND_RE.test(lightBodyText)));

  const mainH1Match = mainH1s.find(isPrimary404Heading);
  const secondaryMatch = secondaryHeadings.find(isPrimary404Heading);
  const chromeMatch = chromeH1s.find(isPrimary404Heading);
  let heading = '';
  if (mainH1Match) {
    heading = mainH1Match;
  } else if (secondaryMatch) {
    heading = secondaryMatch;
  } else if (mainH1s.length > 0) {
    heading = mainH1s[0]!;
  } else if (chromeMatch) {
    heading = chromeMatch;
  } else if (secondaryHeadings.length > 0) {
    heading = secondaryHeadings[0]!;
  } else if (chromeH1s.length > 0) {
    heading = chromeH1s[0]!;
  }

  const titleStrong = STRONG_404_RE.test(title);
  const headingStrong = STRONG_404_RE.test(heading);
  const titleUnambiguous = UNAMBIGUOUS_404_RE.test(title);
  const headingUnambiguous = UNAMBIGUOUS_404_RE.test(heading);

  const isQuestionHeading = /\?\s*$/.test(heading) && !BODY_EXPLICIT_NOT_FOUND_RE.test(lightBodyText);
  const isQuestionTitle = /\?\s*$/.test(title) && !BODY_EXPLICIT_NOT_FOUND_RE.test(lightBodyText);

  const effectiveTitleUnambiguous =
    titleUnambiguous && !isQuestionTitle && !DOC_TITLE_GUARD_RE.test(title);
  const effectiveHeadingUnambiguous =
    headingUnambiguous && !isQuestionHeading && !DOC_TITLE_GUARD_RE.test(heading);

  const effectiveTitleStrong =
    (titleStrong && !isQuestionTitle && !(DOC_TITLE_GUARD_RE.test(title) && !titleUnambiguous)) ||
    effectiveTitleUnambiguous;
  const effectiveHeadingStrong =
    (headingStrong && !isQuestionHeading && !(DOC_TITLE_GUARD_RE.test(heading) && !headingUnambiguous)) ||
    effectiveHeadingUnambiguous;
  const hasPrimarySignal = effectiveTitleStrong || effectiveHeadingStrong;
  const isUnambiguous = effectiveTitleUnambiguous || effectiveHeadingUnambiguous;

  const isRichArticle = articleParagraphs >= 3 || (articleCount > 0 && articleTextLen >= 600);
  const passesStandardGate = bodyTextLen < 1200 && !isRichArticle;
  const passesUnambiguousGate = isUnambiguous && bodyTextLen < 2500 && articleParagraphs < 3;

  let isSoft404 = false;
  let reason = '';
  if (hasPrimarySignal && (passesStandardGate || passesUnambiguousGate)) {
    isSoft404 = true;
    const source =
      effectiveTitleStrong && effectiveHeadingStrong
        ? 'document title and primary heading'
        : effectiveTitleStrong
          ? 'document title'
          : 'primary heading';
    reason = 'Soft 404 detected via ' + source + ' (bodyTextLen=' + bodyTextLen + ')';
  }

  return {
    isSoft404,
    reason,
    title: title.slice(0, 160),
    heading: heading.slice(0, 160),
    bodyTextLen,
  };
}

/**
 * Scans visible images for broken naturalWidth===0 and DOM attributes for
 * hardcoded localhost leaks across both light DOM and open shadow roots.
 */
export function scanAssetsAndLocalhost(checkLocalhostLeaks = true): AssetAndLocalhostScanResult {
  const brokenAssets: BrokenAssetHit[] = [];
  const localhostLeaks: LocalhostLeakHit[] = [];
  const localRe =
    /^https?:\/\/(?:(?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|\?|#|$)/i;

  walkComposed(document.documentElement || document, (el) => {
    if (isOverlayNode(el)) return;
    const tag = el.tagName;

    if (tag === 'IMG') {
      const img = el as HTMLImageElement;
      const cs = getComputedStyle(img);
      const srcAttr = img.getAttribute('src') || '';
      if (cs.display !== 'none' && cs.visibility !== 'hidden' && srcAttr && img.complete && img.naturalWidth === 0) {
        const r = img.getBoundingClientRect();
        const src = getAttribution(img);
        brokenAssets.push({
          selector: src.selector,
          src: img.currentSrc || srcAttr,
          alt: img.getAttribute('alt') || '',
          rect: { x: r.x, y: r.y, width: Math.max(r.width, 32), height: Math.max(r.height, 32) },
          source: src,
        });
      }
    }

    if (checkLocalhostLeaks) {
      let attr = '';
      let val = '';
      const tagUpper = (tag || '').toUpperCase();
      if (tagUpper === 'A' && hasAnyHref(el)) {
        attr = 'href';
        val = readRawHref(el).trim();
      } else if (tagUpper === 'IMG' && el.hasAttribute('src')) {
        attr = 'src';
        val = (el.getAttribute('src') || '').trim();
      } else if (tagUpper === 'FORM' && el.hasAttribute('action')) {
        attr = 'action';
        val = (Element.prototype.getAttribute.call(el, 'action') || '').trim();
      } else if (tagUpper === 'IFRAME' && el.hasAttribute('src')) {
        attr = 'src';
        val = (el.getAttribute('src') || '').trim();
      }

      if (attr && localRe.test(val)) {
        const r = el.getBoundingClientRect();
        const src = getAttribution(el);
        localhostLeaks.push({
          selector: src.selector,
          attr,
          url: val,
          rect: { x: r.x, y: r.y, width: r.width, height: r.height },
          source: src,
        });
      }
    }
  });

  return { brokenAssets, localhostLeaks };
}

/**
 * Discovers visible forms and their inputs + submit buttons for hostile payload fuzzing.
 */
export function discoverForms(): DiscoveredForm[] {
  const forms: Element[] = [];
  walkComposed(document.documentElement || document, (el) => {
    if (el.tagName === 'FORM' && isVisibleElement(el)) {
      forms.push(el);
    }
  });

  const results: DiscoveredForm[] = [];
  const getAttr = Element.prototype.getAttribute;
  let fSeq = 1;
  let iSeq = 1;

  for (const form of forms) {
    let fId = form.getAttribute('data-vodr-rattle-form');
    if (!fId) {
      fId = 'rf-' + fSeq++;
      form.setAttribute('data-vodr-rattle-form', fId);
    }

    const rawInputs = Array.from(form.querySelectorAll('input, textarea')).filter((inp) => {
      if (!isVisibleElement(inp)) return false;
      const htmlInp = inp as HTMLInputElement | HTMLTextAreaElement;
      if (htmlInp.disabled || htmlInp.readOnly) return false;
      const t = (inp.getAttribute('type') || 'text').toLowerCase();
      return ![
        'hidden',
        'submit',
        'button',
        'reset',
        'checkbox',
        'radio',
        'file',
        'image',
        'range',
        'color',
      ].includes(t);
    });
    if (rawInputs.length === 0) continue;

    const inputs: DiscoveredFormInput[] = rawInputs.map((inp) => {
      let iId = inp.getAttribute('data-vodr-rattle-input');
      if (!iId) {
        iId = 'ri-' + iSeq++;
        inp.setAttribute('data-vodr-rattle-input', iId);
      }
      return {
        rattleInputId: iId,
        tagName: inp.tagName.toLowerCase(),
        type: (inp.getAttribute('type') || 'text').toLowerCase(),
        name: inp.getAttribute('name') || '',
        placeholder: inp.getAttribute('placeholder') || '',
        selector: buildStableSelector(inp),
      };
    });

    const submitEl =
      form.querySelector('button[type="submit"], input[type="submit"]') ||
      Array.from(form.querySelectorAll('button')).find((b) => {
        const t = (b.getAttribute('type') || '').toLowerCase();
        return (t === '' || t === 'submit') && isVisibleElement(b);
      }) ||
      null;

    let submitRattleId: string | undefined;
    if (submitEl) {
      submitRattleId = submitEl.getAttribute('data-vodr-rattle-id') || undefined;
      if (!submitRattleId) {
        submitRattleId = 'rfs-' + fSeq;
        submitEl.setAttribute('data-vodr-rattle-id', submitRattleId);
      }
    }

    const r = form.getBoundingClientRect();
    const src = getAttribution(form);
    const submitVal = submitEl ? (submitEl as Partial<HTMLInputElement>).value || '' : '';

    results.push({
      rattleFormId: fId,
      selector: src.selector,
      action: resolveUrlAgainstBase(getAttr.call(form, 'action') || ''),
      method: (getAttr.call(form, 'method') || '').toLowerCase(),
      id: getAttr.call(form, 'id') || '',
      className: readClassName(form),
      dataTestId: getAttr.call(form, 'data-testid') || getAttr.call(form, 'data-cy') || '',
      ariaLabel: getAttr.call(form, 'aria-label') || '',
      ariaLabelledByText: resolveLabelledByDeep(form),
      submitRattleId,
      submitText: submitEl
        ? ((submitEl as Partial<HTMLElement>).innerText || submitEl.textContent || submitVal).trim()
        : '',
      submitSelector: submitEl ? buildStableSelector(submitEl) : undefined,
      submitAriaLabel: submitEl ? getAttr.call(submitEl, 'aria-label') || '' : '',
      submitAriaLabelledByText: submitEl ? resolveLabelledByDeep(submitEl) : '',
      submitChildIconText: submitEl ? extractChildIconText(submitEl) : '',
      submitTitle: submitEl ? getAttr.call(submitEl, 'title') || '' : '',
      submitName: submitEl ? getAttr.call(submitEl, 'name') || '' : '',
      submitId: submitEl ? getAttr.call(submitEl, 'id') || '' : '',
      submitClassName: submitEl ? readClassName(submitEl) : '',
      submitDataTestId: submitEl
        ? getAttr.call(submitEl, 'data-testid') || getAttr.call(submitEl, 'data-cy') || ''
        : '',
      submitDataAction: submitEl ? getAttr.call(submitEl, 'data-action') || '' : '',
      submitFormAction: submitEl ? resolveUrlAgainstBase(getAttr.call(submitEl, 'formaction') || '') : '',
      submitFormMethod: submitEl ? (getAttr.call(submitEl, 'formmethod') || '').toLowerCase() : '',
      inputs,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      source: src,
    });
  }

  return results;
}

/**
 * Live pre-submit TOCTOU inspector for forms submitted via Enter key.
 */
export function liveFormInspect(
  formRattleId: string,
  fallbackSelector?: string,
): LiveElementSnapshot | null {
  const form = resolveDeepElement('data-vodr-rattle-form', formRattleId, fallbackSelector, false);
  if (!form || !form.isConnected) return null;
  const getAttr = Element.prototype.getAttribute;
  const selector = buildStableSelector(form);
  const action = resolveUrlAgainstBase(getAttr.call(form, 'action') || '');
  const method = (getAttr.call(form, 'method') || '').toLowerCase();
  const ariaLabel = getAttr.call(form, 'aria-label') || '';
  const ariaLabelledByText = resolveLabelledByDeep(form);
  const title = getAttr.call(form, 'title') || '';
  const dataAction = getAttr.call(form, 'data-action') || '';
  const formId = getAttr.call(form, 'id') || '';
  const formName = getAttr.call(form, 'name') || '';
  const formClassName = readClassName(form);
  const formTestId = getAttr.call(form, 'data-testid') || getAttr.call(form, 'data-cy') || '';
  return {
    selector,
    tagName: 'form',
    disabled: false,
    ariaDisabled: false,
    href: '',
    formAction: action,
    candidate: {
      text: ariaLabel.trim(),
      ariaLabel,
      ariaLabelledByText,
      title,
      id: formId,
      name: formName,
      className: formClassName,
      dataTestId: formTestId,
      dataAction,
      formAction: action,
      formMethod: method,
      formId,
      formClassName,
      formTestId,
    },
  };
}

/**
 * Populates a discovered form's inputs using native HTMLInputElement/HTMLTextAreaElement
 * setters and bubbles/composed input+change events.
 */
export function fillForm(
  formRattleId: string,
  payloadOrValue: string | FillFormPayload,
  numericSafe?: boolean,
  fallbackSelector?: string,
): BoundingBox | null {
  const val = typeof payloadOrValue === 'string' ? payloadOrValue : payloadOrValue.value;
  const numSafe =
    typeof payloadOrValue === 'string' ? Boolean(numericSafe) : Boolean(payloadOrValue.numericSafe);
  const validFill = typeof payloadOrValue === 'object' && payloadOrValue !== null && Boolean(payloadOrValue.validFill);
  const fallback =
    typeof payloadOrValue === 'string' ? fallbackSelector : payloadOrValue.fallbackSelector ?? fallbackSelector;

  const form = resolveDeepElement('data-vodr-rattle-form', formRattleId, fallback);
  if (!form || !form.isConnected) return null;
  form.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });

  const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  const textareaSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;

  let inputs = Array.from(form.querySelectorAll('[data-vodr-rattle-input]')) as Array<
    HTMLInputElement | HTMLTextAreaElement
  >;
  if (inputs.length === 0) {
    inputs = (Array.from(form.querySelectorAll('input, textarea')) as Array<
      HTMLInputElement | HTMLTextAreaElement
    >).filter((inp) => {
      if (inp.disabled || inp.readOnly) return false;
      const t = (inp.getAttribute('type') || 'text').toLowerCase();
      return ![
        'hidden',
        'submit',
        'button',
        'reset',
        'checkbox',
        'radio',
        'file',
        'image',
        'range',
        'color',
      ].includes(t);
    });
  }

  for (const inp of inputs) {
    const t = (inp.getAttribute('type') || 'text').toLowerCase();
    let toWrite = t === 'number' && !numSafe ? '-999999' : val;
    if (validFill) {
      if (t === 'email') toWrite = 'rattle-test@example.test';
      else if (t === 'url') toWrite = 'https://example.test';
      else if (t === 'tel') toWrite = '5550100';
      else if (t === 'number') {
        const minAttr = Number(inp.getAttribute('min'));
        toWrite = Number.isFinite(minAttr) ? String(minAttr) : '42';
      } else if (t === 'date') toWrite = '2026-01-15';
      else if (t === 'time') toWrite = '12:00';
      else if (t === 'datetime-local') toWrite = '2026-01-15T12:00';
      else if (t === 'month') toWrite = '2026-01';
      else if (t === 'week') toWrite = '2026-W03';
      else if (t === 'password') toWrite = 'RattlePass123!';
      else toWrite = val || 'Rattle test';
    }
    inp.focus();
    if (inp.tagName === 'TEXTAREA' && textareaSetter) {
      textareaSetter.call(inp, toWrite);
    } else if (inputSetter) {
      inputSetter.call(inp, toWrite);
    } else {
      inp.value = toWrite;
    }
    inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  const r = form.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/**
 * Discovers same-origin navigable routes from visible links across light DOM and
 * open shadow roots, resolving against `<base href>`, supporting SVG `<a xlink:href>`,
 * and carrying full DestructiveCandidate metadata.
 */
export function discoverRoutes(targetOrigin: string): DiscoveredRoute[] {
  function normalizePathname(pathname: string): string {
    if (!pathname || pathname === '/') return '/';
    const trimmed = pathname.replace(/\/+$/, '');
    return trimmed || '/';
  }

  const currentNormPath = normalizePathname(location.pathname);
  const currentSearch = location.search || '';
  const routeMap = new Map<string, DiscoveredRoute>();

  walkComposed(document.documentElement || document, (el) => {
    if (!el.tagName || el.tagName.toLowerCase() !== 'a' || !hasAnyHref(el)) return;
    if (el.hasAttribute('download')) return;
    if (!isVisibleElement(el, { minWidth: 2, minHeight: 2 })) return;

    const rawHref = readRawHref(el).trim();
    if (
      !rawHref ||
      rawHref === '#' ||
      /^javascript:/i.test(rawHref) ||
      /^(?:mailto:|tel:|sms:|blob:|data:)/i.test(rawHref)
    ) {
      return;
    }

    let resolved: URL;
    try {
      resolved = new URL(rawHref, document.baseURI || location.href);
    } catch {
      return;
    }

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
    if (resolved.origin !== targetOrigin) return;

    const normPath = normalizePathname(resolved.pathname);
    const hasHashRoute = Boolean(resolved.hash && resolved.hash.startsWith('#/'));
    if (
      resolved.hash &&
      !hasHashRoute &&
      normPath === currentNormPath &&
      (resolved.search || '') === currentSearch
    ) {
      return;
    }

    const visibleText = ((el as Partial<HTMLElement>).innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    const ariaLabelledByText = resolveLabelledByDeep(el);
    const childIconText = extractChildIconText(el);
    const title = (el.getAttribute('title') || '').trim();
    const text = (visibleText || ariaLabel || ariaLabelledByText || childIconText || title || '').slice(
      0,
      100,
    );

    const route = normPath + (resolved.search || '') + (hasHashRoute ? resolved.hash : '');
    const url = resolved.origin + route;
    const isNav = Boolean(closestComposed(el, 'nav, header, aside, [role="navigation"]'));
    const selector = buildStableSelector(el);
    const candidate = {
      text: visibleText,
      ariaLabel,
      ariaLabelledByText,
      childIconText,
      title,
      id: el.id || '',
      name: el.getAttribute('name') || '',
      href: rawHref + ' ' + url,
      className: readClassName(el),
      dataTestId: el.getAttribute('data-testid') || el.getAttribute('data-cy') || '',
      dataAction: el.getAttribute('data-action') || '',
    };

    const existing = routeMap.get(route);
    if (!existing) {
      routeMap.set(route, { url, route, text, selector, isNav, candidate });
    } else if (isNav && !existing.isNav) {
      routeMap.set(route, {
        url,
        route,
        text: text || existing.text,
        selector,
        isNav: true,
        candidate,
      });
    }
  });

  const navRoutes: DiscoveredRoute[] = [];
  const bodyRoutes: DiscoveredRoute[] = [];
  for (const entry of routeMap.values()) {
    if (entry.isNav) navRoutes.push(entry);
    else bodyRoutes.push(entry);
  }

  return [...navRoutes, ...bodyRoutes].slice(0, 40);
}
