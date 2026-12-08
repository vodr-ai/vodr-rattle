import path from 'node:path';
import type { ModalXrayHit } from './detectors.js';
import { computeRecheckSummary, findingRecheckKey } from './recheck-state.js';
import { computeScorecard } from './scorecard.js';
import type {
  ControlDiscoveredEvent,
  ControlEvaluatedEvent,
  DoubleClickEvaluatedEvent,
  EmptyApiUnauthObservedEvent,
  FormEvaluatedEvent,
  GuardSkippedEvent,
  HydrationWarningObservedEvent,
  JsCoverageRecordedEvent,
  RecheckContextRecordedEvent,
  RouteCompletedEvent,
  RouteEnteredEvent,
  RunFinishedEvent,
  RunStartedEvent,
  RuntimeExceptionObservedEvent,
  SwallowedHttpErrorObservedEvent,
  TraceEvent,
  TraceSourceLocation,
  ViewportSweptEvent,
  WriteAttemptObservedEvent,
} from './trace.js';
import {
  DEFAULT_VIEWPORTS,
  FINDING_SEVERITY,
  type BlockedControl,
  type BoundingBox,
  type ControlDisposition,
  type ControlDispositionStatus,
  type CoverageSummary,
  type Finding,
  type FindingKind,
  type JsCoverageSummary,
  type RattleReport,
  type RecheckSummary,
  type RouteAuditSummary,
  type SkippedControl,
  type SourceAttribution,
  type WriteAttemptSummary,
} from './types.js';

interface RouteAccumulator {
  route: string;
  url: string;
  enteredTs?: number;
  lastTs?: number;
  initialHttpStatus?: number;
  completed?: RouteCompletedEvent;
  findings: Finding[];
  uniqueControls: Set<string>;
  clicksExecuted: number;
  formsFuzzed: number;
  blockedControls: BlockedControl[];
  blockedBySelector: Map<string, BlockedControl['reason']>;
  testedSelectors: Set<string>;
  hadInitialHttpError: boolean;
  hadRouteSoft404: boolean;
}

function safeOriginOf(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

function routePathOf(rawUrl: string): string {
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

function pathnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname || '/';
  } catch {
    return rawUrl || '/';
  }
}

function pathAndSearchOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.pathname}${u.search}` || '/';
  } catch {
    return rawUrl || '/';
  }
}

function basenameOfUrl(rawUrl: string): string {
  const safe = String(rawUrl ?? '');
  const clean = safe.split('?')[0] || safe;
  return path.basename(clean) || safe;
}

function safeIsoTimestamp(ts: unknown): string {
  if (typeof ts === 'number' && Number.isFinite(ts) && Math.abs(ts) <= 8.64e15) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  return new Date(0).toISOString();
}

function lookupSweptScreenshot(
  screenshots: Readonly<Record<string, string>> | undefined,
  route: string,
  kind: FindingKind,
  selector: string,
  dedupeKey?: string,
): string | undefined {
  if (!screenshots || typeof screenshots !== 'object') return undefined;
  const candidates = [
    ...(dedupeKey ? [`${route}::${dedupeKey}`, dedupeKey] : []),
    `${route}::${kind}::${selector}`,
    `${kind}::${selector}`,
    `::${kind}::${selector}`,
    ...(selector ? [selector] : []),
  ];
  for (const key of candidates) {
    const val = screenshots[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function normalizeSourceLocation(
  loc: TraceSourceLocation | undefined,
  fallback?: { selector?: string; tagName?: string; text?: string },
): SourceAttribution | undefined {
  if (!loc) return undefined;
  if (typeof loc !== 'string') {
    return { ...loc };
  }
  const trimmed = loc.trim();
  if (!trimmed) return undefined;

  let componentName: string | undefined;
  let rest = trimmed;
  const compMatch = /^<([^>]+)>\s*(.*)$/.exec(trimmed);
  if (compMatch) {
    componentName = compMatch[1]?.trim() || undefined;
    rest = (compMatch[2] ?? '').trim();
  }

  let sourceFile: string | undefined;
  let sourceLine: number | undefined;
  if (rest) {
    const fileLineMatch = /^(.*):(\d+)$/.exec(rest);
    if (fileLineMatch && fileLineMatch[1]) {
      sourceFile = fileLineMatch[1];
      sourceLine = Number(fileLineMatch[2]);
    } else {
      sourceFile = rest;
    }
  }

  return {
    selector: fallback?.selector ?? '',
    tagName: fallback?.tagName ?? '',
    text: fallback?.text ?? '',
    ...(componentName ? { componentName } : {}),
    ...(sourceFile ? { sourceFile } : {}),
    ...(sourceLine !== undefined && Number.isFinite(sourceLine) ? { sourceLine } : {}),
  };
}

function mapDispositionToBlockedReason(status: ControlDispositionStatus): BlockedControl['reason'] | null {
  if (status === 'blocked') return 'occluded';
  if (status === 'unavailable') return 'unavailable';
  if (status === 'unattempted') return 'deadline';
  return null;
}

function mapFormBlockedReason(raw: string): BlockedControl['reason'] {
  const lower = raw.toLowerCase();
  if (lower.includes('occlud') || lower.includes('block')) return 'occluded';
  if (lower.includes('deadline') || lower.includes('timeout')) return 'deadline';
  return 'unavailable';
}

function buildRouteUrl(origin: string, fallbackUrl: string, route: string): string {
  if (!route) return fallbackUrl;
  if (/^https?:\/\//i.test(route)) return route;
  if (origin) {
    try {
      return new URL(route, origin).toString();
    } catch {
      // fall through
    }
  }
  return fallbackUrl || route;
}

function summarizeJsCoverage(events: readonly JsCoverageRecordedEvent[]): JsCoverageSummary | undefined {
  if (events.length === 0) return undefined;
  if (events.length === 1) {
    const single = events[0]!;
    return {
      enabled: true,
      scriptsTracked: single.scriptsTracked,
      functionsExecuted: single.functionsExecuted,
      totalFunctions: single.totalFunctions,
      coveragePct: single.coveragePct,
    };
  }
  let scriptsTracked = 0;
  let functionsExecuted = 0;
  let totalFunctions = 0;
  for (const ev of events) {
    scriptsTracked += ev.scriptsTracked;
    functionsExecuted += ev.functionsExecuted;
    totalFunctions += ev.totalFunctions;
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

/**
 * Pure, synchronous, deterministic verdict projection from a canonical trace log
 * (`TraceEvent[]`) to a complete `RattleReport`.
 *
 * Performs zero I/O, zero browser/CDP calls, and zero non-deterministic wall-clock
 * reads (`Date.now()` / `Math.random()`), guaranteeing identical output across replays.
 */
export function judgeTrace(events: readonly TraceEvent[]): RattleReport {
  // Pass 0: Pre-scan run metadata, mode flags, and route inventory
  let runStarted: RunStartedEvent | undefined;
  let runFinished: RunFinishedEvent | undefined;
  let recheckContext: RecheckContextRecordedEvent | undefined;
  const jsCoverageEvents: JsCoverageRecordedEvent[] = [];
  const routeBoundarySet = new Set<string>();
  const anyRouteSet = new Set<string>();
  let firstRouteUrl = '';
  let sawEmptyApiUnauth = false;

  for (const ev of events) {
    switch (ev.type) {
      case 'RunStarted':
        if (!runStarted) runStarted = ev;
        break;
      case 'RunFinished':
        runFinished = ev;
        break;
      case 'RecheckContextRecorded':
        recheckContext = ev;
        break;
      case 'JsCoverageRecorded':
        jsCoverageEvents.push(ev);
        break;
      case 'RouteEntered':
        if (!firstRouteUrl && ev.url) firstRouteUrl = ev.url;
        if (ev.route) {
          routeBoundarySet.add(ev.route);
          anyRouteSet.add(ev.route);
        }
        break;
      case 'RouteCompleted':
        if (!firstRouteUrl && ev.url) firstRouteUrl = ev.url;
        if (ev.route) {
          routeBoundarySet.add(ev.route);
          anyRouteSet.add(ev.route);
        }
        break;
      case 'EmptyApiUnauthObserved':
        sawEmptyApiUnauth = true;
        if (ev.route) anyRouteSet.add(ev.route);
        break;
      default:
        if ('route' in ev && typeof ev.route === 'string' && ev.route) {
          anyRouteSet.add(ev.route);
        }
        break;
    }
  }

  const runStartTs = runStarted?.ts ?? events[0]?.ts ?? 0;
  const lastEventTs = events.length > 0 ? events[events.length - 1]!.ts : runStartTs;
  const reportUrl = runStarted?.url || firstRouteUrl || '';
  const reportOrigin = runStarted?.origin || safeOriginOf(reportUrl);
  const validRunViewports = Array.isArray(runStarted?.viewports)
    ? runStarted.viewports.filter((v): v is NonNullable<typeof v> => Boolean(v && typeof v === 'object'))
    : [];
  const defaultViewportName = validRunViewports[0]?.name ?? DEFAULT_VIEWPORTS[0]!.name;
  const configuredVpNames = new Set(
    validRunViewports.map((v) => v.name).filter((n): n is string => typeof n === 'string'),
  );

  const isRecheckMode = Boolean(recheckContext || runStarted?.onlyFailedFrom);
  const isCrawlMode = Boolean(
    runStarted?.crawlMaxRoutes !== undefined && runStarted.crawlMaxRoutes > 1 && !isRecheckMode,
  );
  const recheckHasMultiRoute = Boolean(
    Array.isArray(recheckContext?.previousFindings) &&
      recheckContext.previousFindings.some((f) => Boolean(f && typeof f === 'object' && f.route)),
  );
  const distinctRouteCount = routeBoundarySet.size > 0 ? routeBoundarySet.size : anyRouteSet.size;
  const emitRouteTag = isCrawlMode || recheckHasMultiRoute || distinctRouteCount > 1;

  // Projection accumulators
  const findings: Finding[] = [];
  const findingByDedupeKey = new Map<string, Finding>();
  const skippedSafe: SkippedControl[] = [];
  const skippedSafeKeySet = new Set<string>();
  const skippedSafeSelectors = new Set<string>();
  const blockedControls: BlockedControl[] = [];
  const blockedControlKeySet = new Set<string>();
  const writeAttemptMap = new Map<string, WriteAttemptSummary>();
  const routeMap = new Map<string, RouteAccumulator>();
  const discoveredControls = new Map<string, ControlDiscoveredEvent>();
  const dispositionsByKey = new Map<string, ControlDisposition>();
  const viewportsAudited: string[] = [];
  const viewportsAuditedSet = new Set<string>();

  let findingSeq = 1;
  let payloadsTested = 0;
  let doubleClicksTested = 0;
  let modalsInspected = 0;
  let fallbackRequestsObserved = 0;
  let routeCompletedRequestsObserved = 0;
  let hasRouteCompletedRequestsObserved = false;

  const ensureRoute = (rawRoute: string | undefined, explicitUrl?: string, ts?: number): RouteAccumulator => {
    const routeKey = rawRoute || (explicitUrl ? routePathOf(explicitUrl) : routePathOf(reportUrl));
    let acc = routeMap.get(routeKey);
    if (!acc) {
      acc = {
        route: routeKey,
        url: explicitUrl || buildRouteUrl(reportOrigin, reportUrl, routeKey),
        enteredTs: ts,
        lastTs: ts,
        findings: [],
        uniqueControls: new Set<string>(),
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedControls: [],
        blockedBySelector: new Map<string, BlockedControl['reason']>(),
        testedSelectors: new Set<string>(),
        hadInitialHttpError: false,
        hadRouteSoft404: false,
      };
      routeMap.set(routeKey, acc);
    } else {
      if (explicitUrl) acc.url = explicitUrl;
      if (ts !== undefined) {
        if (acc.enteredTs === undefined) acc.enteredTs = ts;
        acc.lastTs = Math.max(acc.lastTs ?? ts, ts);
      }
    }
    return acc;
  };

  const addFinding = (params: {
    route: string;
    ts: number;
    kind: FindingKind;
    title: string;
    summary: string;
    viewport?: string;
    selector?: string;
    elementText?: string;
    source?: SourceAttribution;
    reproStep: string;
    evidence: Record<string, unknown>;
    causalChain?: readonly string[];
    stackingContexts?: Finding['stackingContexts'];
    clippingAncestors?: Finding['clippingAncestors'];
    screenshotBase64?: string;
    boundingBox?: BoundingBox;
    dedupeKey?: string;
  }): Finding => {
    const routeAcc = ensureRoute(params.route, undefined, params.ts);
    const vpName = params.viewport || defaultViewportName;
    const routeLabel = emitRouteTag ? routeAcc.route : undefined;
    const rawDedupeKey = params.dedupeKey ?? `${params.kind}::${params.selector ?? params.title}`;
    const dedupeKey = routeLabel ? `${routeLabel}::${rawDedupeKey}` : rawDedupeKey;

    const existing = findingByDedupeKey.get(dedupeKey);
    if (existing) {
      const vps = Array.isArray(existing.evidence.viewports)
        ? [...(existing.evidence.viewports as string[])]
        : [existing.viewport];
      if (!vps.includes(vpName)) {
        vps.push(vpName);
        existing.evidence.viewports = vps;
      }
      if (!existing.screenshotBase64 && typeof params.screenshotBase64 === 'string' && params.screenshotBase64) {
        existing.screenshotBase64 = params.screenshotBase64;
      }
      return existing;
    }

    const finding: Finding = {
      id: `R-${String(findingSeq++).padStart(3, '0')}`,
      kind: params.kind,
      severity: FINDING_SEVERITY[params.kind],
      title: params.title,
      summary: params.summary,
      viewport: vpName,
      ...(routeLabel ? { route: routeLabel } : {}),
      ...(params.selector !== undefined ? { selector: params.selector } : {}),
      ...(params.elementText !== undefined ? { elementText: params.elementText } : {}),
      ...(params.source !== undefined ? { source: { ...params.source } } : {}),
      reproStep: params.reproStep,
      evidence: { ...params.evidence },
      ...(Array.isArray(params.causalChain) ? { causalChain: [...params.causalChain] } : {}),
      ...(Array.isArray(params.stackingContexts)
        ? { stackingContexts: params.stackingContexts.map((s) => ({ ...s })) }
        : {}),
      ...(Array.isArray(params.clippingAncestors)
        ? { clippingAncestors: params.clippingAncestors.map((c) => ({ ...c })) }
        : {}),
      ...(typeof params.screenshotBase64 === 'string' && params.screenshotBase64.length > 0
        ? { screenshotBase64: params.screenshotBase64 }
        : {}),
      ...(params.boundingBox && typeof params.boundingBox === 'object'
        ? { boundingBox: { ...params.boundingBox } }
        : {}),
      timestampMs: Math.max(0, Math.round(params.ts - runStartTs)),
    };

    findings.push(finding);
    findingByDedupeKey.set(dedupeKey, finding);
    routeAcc.findings.push(finding);
    return finding;
  };

  const addBlockedControl = (
    routeAcc: RouteAccumulator,
    selector: string,
    text: string,
    reason: BlockedControl['reason'],
    blockedBy?: string,
  ): void => {
    const scopedKey = `${routeAcc.route}::${selector}`;
    if (blockedControlKeySet.has(scopedKey)) return;
    blockedControlKeySet.add(scopedKey);
    const entry: BlockedControl = {
      selector,
      text: text || selector,
      reason,
      ...(blockedBy ? { blockedBy } : {}),
      ...(emitRouteTag && routeAcc.route ? { route: routeAcc.route } : {}),
    };
    blockedControls.push(entry);
    routeAcc.blockedControls.push(entry);
    routeAcc.blockedBySelector.set(selector, reason);
  };

  const upsertDisposition = (
    routeKey: string,
    selector: string,
    text: string,
    status: ControlDispositionStatus,
    reason: string,
  ): void => {
    const key = `${routeKey}::${selector}`;
    const prior = dispositionsByKey.get(key);
    if (
      prior &&
      status === 'deferred' &&
      (prior.status === 'clicked' || prior.status === 'unsure' || prior.status === 'intentional-skip')
    ) {
      return;
    }
    dispositionsByKey.set(key, {
      selector,
      text: text || selector,
      status,
      reason,
    });
  };

  const projectModalHits = (
    modals: readonly ModalXrayHit[],
    route: string,
    viewport: string,
    width: number,
    height: number,
    ts: number,
    screenshots?: Readonly<Record<string, string>>,
  ): void => {
    for (const modal of modals) {
      if (!modal || typeof modal !== 'object') continue;
      modalsInspected += 1;

      const phantomClasses = Array.isArray(modal.phantomZClasses) ? modal.phantomZClasses : [];
      for (const cls of phantomClasses) {
        const dedupeKey = `PHANTOM_TAILWIND_Z::${modal.selector}::${cls}`;
        addFinding({
          route,
          ts,
          kind: 'PHANTOM_TAILWIND_Z',
          title: `Phantom Tailwind class "${cls}" computes to z-index: auto`,
          summary: `Element ${modal.selector} declares "${cls}", which does not exist in Tailwind v3 default scale, so computed z-index fell back to "${modal.computedZIndex}".`,
          viewport,
          selector: modal.selector,
          elementText: modal.text,
          source: modal.source,
          reproStep: `Open ${modal.selector} and inspect computed z-index at ${width}x${height}`,
          screenshotBase64: lookupSweptScreenshot(
            screenshots,
            route,
            'PHANTOM_TAILWIND_Z',
            modal.selector,
            dedupeKey,
          ),
          evidence: {
            phantomClass: cls,
            computedZIndex: modal.computedZIndex,
          },
          boundingBox: modal.rect,
          dedupeKey,
        });
      }

      if (modal.trapped) {
        const occList = Array.isArray(modal.occludedBy) ? modal.occludedBy : [];
        const clipList = Array.isArray(modal.clippingAncestors) ? modal.clippingAncestors : [];
        const scList = Array.isArray(modal.stackingContexts) ? modal.stackingContexts : [];
        const causalList = Array.isArray(modal.causalChain) ? modal.causalChain : undefined;

        const occDesc = occList
          .map((o) => `${o.selector} (z:${o.zIndex})`)
          .join(', ');
        const clipDesc = clipList
          .map((c) => `${c.selector} (${c.overflow}, -${c.clippedPx}px ${c.edge})`)
          .join(', ');
        const scDesc = scList
          .map((s) => `${s.selector} (${s.reason})`)
          .join(' → ');

        const dedupeKey = `TRAPPED_MODAL::${modal.selector}`;
        addFinding({
          route,
          ts,
          kind: 'TRAPPED_MODAL',
          title: 'Modal trapped by ancestor stacking context / clipping',
          summary: modal.causalSummary,
          viewport,
          selector: modal.selector,
          elementText: modal.text,
          source: modal.source,
          reproStep: `Open ${modal.selector} at ${width}x${height}`,
          screenshotBase64: lookupSweptScreenshot(
            screenshots,
            route,
            'TRAPPED_MODAL',
            modal.selector,
            dedupeKey,
          ),
          evidence: {
            computedZIndex: modal.computedZIndex,
            ...(occDesc ? { occludedBy: occDesc } : {}),
            ...(clipDesc ? { clippedBy: clipDesc } : {}),
            ...(scDesc ? { stackingContexts: scDesc } : {}),
            ...(phantomClasses.length > 0 ? { phantomZClasses: [...phantomClasses] } : {}),
          },
          causalChain: causalList,
          stackingContexts: scList,
          clippingAncestors: clipList,
          boundingBox: modal.rect,
          dedupeKey,
        });
      }
    }
  };

  const handleRouteEntered = (ev: RouteEnteredEvent): void => {
    const routeAcc = ensureRoute(ev.route, ev.url, ev.ts);
    if (ev.initialHttpStatus !== undefined) {
      routeAcc.initialHttpStatus = ev.initialHttpStatus;
    }

    if (ev.initialHttpStatus !== undefined && ev.initialHttpStatus >= 400) {
      routeAcc.hadInitialHttpError = true;
      const docUrl = ev.initialDocUrl || ev.url;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'INITIAL_HTTP_ERROR',
        title: `Entry URL returned HTTP ${ev.initialHttpStatus}`,
        summary: `Initial navigation to ${ev.url} responded with HTTP ${ev.initialHttpStatus} (GET ${docUrl}).`,
        reproStep: `Open ${ev.url} and check the main document HTTP status`,
        evidence: {
          status: ev.initialHttpStatus,
          method: 'GET',
          url: docUrl,
        },
        dedupeKey: `INITIAL_HTTP_ERROR::${ev.initialHttpStatus}::${ev.url}`,
      });
    } else if (ev.navError) {
      routeAcc.hadInitialHttpError = true;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'INITIAL_HTTP_ERROR',
        title: `Navigation failed on ${routeAcc.route}`,
        summary: ev.navError,
        reproStep: `Navigate to ${ev.url} and inspect the browser navigation failure`,
        evidence: {
          url: ev.url,
          error: ev.navError,
        },
        dedupeKey: `INITIAL_HTTP_ERROR::nav::${ev.url}`,
      });
    }
  };

  const handleViewportSwept = (ev: ViewportSweptEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    const vpDimKey = `${ev.width}x${ev.height}`;
    if (!viewportsAuditedSet.has(vpDimKey)) {
      viewportsAuditedSet.add(vpDimKey);
      viewportsAudited.push(vpDimKey);
    }

    for (const hit of Array.isArray(ev.overflows) ? ev.overflows : []) {
      if (!hit || typeof hit !== 'object') continue;
      const kind: FindingKind = ev.width <= 480 ? 'MOBILE_OVERFLOW' : 'LAYOUT_OVERFLOW';
      const culprits = Array.isArray(hit.cssCulprits) ? hit.cssCulprits : [];
      const selector = typeof hit.selector === 'string' ? hit.selector : '';
      const dedupeKey = `${kind}::${selector}`;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind,
        title: `Horizontal overflow (+${hit.overflowPx}px) at ${ev.width}px`,
        summary: `${selector} overflows the ${ev.width}px viewport by ${hit.overflowPx}px (document scrollWidth=${hit.scrollWidth}px). Culprit CSS: ${culprits.join(', ')}.`,
        viewport: ev.viewport,
        selector,
        elementText: typeof hit.text === 'string' ? hit.text : '',
        source: hit.source,
        reproStep: `Resize viewport to ${ev.width}x${ev.height} and inspect ${selector}`,
        screenshotBase64: lookupSweptScreenshot(ev.screenshots, routeAcc.route, kind, selector, dedupeKey),
        evidence: {
          overflowPx: hit.overflowPx,
          viewportWidth: ev.width,
          scrollWidth: hit.scrollWidth,
          cssCulprits: [...culprits],
        },
        causalChain: culprits,
        boundingBox: hit.rect,
        dedupeKey,
      });
    }

    for (const clip of Array.isArray(ev.textClips) ? ev.textClips : []) {
      if (!clip || typeof clip !== 'object') continue;
      const selector = typeof clip.selector === 'string' ? clip.selector : '';
      const clipText = typeof clip.text === 'string' ? clip.text : '';
      const cssDetail = typeof clip.cssDetail === 'string' ? clip.cssDetail : '';
      const dedupeKey = `TEXT_CLIPPED::${selector}`;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'TEXT_CLIPPED',
        title: `Text clipped by ${clip.clippedPx}px without ellipsis`,
        summary: `${selector} ("${clipText.slice(0, 48)}") overflows its container horizontally by ${clip.clippedPx}px (${clip.scrollWidth}px > ${clip.clientWidth}px) with ${cssDetail}.`,
        viewport: ev.viewport,
        selector,
        elementText: clipText,
        source: clip.source,
        reproStep: `Inspect ${selector} at ${ev.width}x${ev.height}`,
        screenshotBase64: lookupSweptScreenshot(ev.screenshots, routeAcc.route, 'TEXT_CLIPPED', selector, dedupeKey),
        evidence: {
          clippedPx: clip.clippedPx,
          scrollWidth: clip.scrollWidth,
          clientWidth: clip.clientWidth,
          cssDetail,
        },
        causalChain: cssDetail ? [cssDetail] : [],
        boundingBox: clip.rect,
        dedupeKey,
      });
    }

    if (ev.width <= 480) {
      for (const ov of Array.isArray(ev.overlaps) ? ev.overlaps : []) {
        if (!ov || typeof ov !== 'object') continue;
        const selectorA = typeof ov.selectorA === 'string' ? ov.selectorA : '';
        const selectorB = typeof ov.selectorB === 'string' ? ov.selectorB : '';
        const textA = typeof ov.textA === 'string' ? ov.textA : '';
        const textB = typeof ov.textB === 'string' ? ov.textB : '';
        const combinedSelector = `${selectorA} / ${selectorB}`;
        const dedupeKey = `OVERLAPPING_CONTROLS::${[selectorA, selectorB].sort().join('||')}`;
        addFinding({
          route: routeAcc.route,
          ts: ev.ts,
          kind: 'OVERLAPPING_CONTROLS',
          title: `Overlapping mobile controls (${ov.overlapPercent}% IoU)`,
          summary: `"${textA || selectorA}" (${selectorA}) overlaps "${textB || selectorB}" (${selectorB}) with ${ov.overlapPercent}% IoU at ${ev.width}x${ev.height}.`,
          viewport: ev.viewport,
          selector: combinedSelector,
          elementText: `${textA} ↔ ${textB}`,
          source: ov.sourceA,
          reproStep: `Resize to ${ev.width}x${ev.height} and inspect colliding controls ${selectorA} and ${selectorB}`,
          screenshotBase64: lookupSweptScreenshot(
            ev.screenshots,
            routeAcc.route,
            'OVERLAPPING_CONTROLS',
            combinedSelector,
            dedupeKey,
          ),
          evidence: {
            controlA: selectorA,
            controlB: selectorB,
            iou: ov.iou,
            overlapPercent: ov.overlapPercent,
          },
          boundingBox: ov.rect,
          dedupeKey,
        });
      }
    }

    for (const pz of Array.isArray(ev.phantomTailwindZ) ? ev.phantomTailwindZ : []) {
      if (!pz || typeof pz !== 'object') continue;
      const selector = typeof pz.selector === 'string' ? pz.selector : '';
      const phantomClass = typeof pz.phantomClass === 'string' ? pz.phantomClass : '';
      const dedupeKey = `PHANTOM_TAILWIND_Z::${selector}::${phantomClass}`;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'PHANTOM_TAILWIND_Z',
        title: `Phantom Tailwind class "${phantomClass}" computes to z-index: auto`,
        summary: `${selector} uses "${phantomClass}", which is not a valid Tailwind v3 default utility, leaving computed z-index at "${pz.computedZIndex}".`,
        viewport: ev.viewport,
        selector,
        elementText: typeof pz.text === 'string' ? pz.text : '',
        source: pz.source,
        reproStep: `Inspect class "${phantomClass}" on ${selector}`,
        screenshotBase64: lookupSweptScreenshot(
          ev.screenshots,
          routeAcc.route,
          'PHANTOM_TAILWIND_Z',
          selector,
          dedupeKey,
        ),
        evidence: {
          phantomClass,
          computedZIndex: pz.computedZIndex,
        },
        boundingBox: pz.rect,
        dedupeKey,
      });
    }

    if (Array.isArray(ev.trappedModals) && ev.trappedModals.length > 0) {
      projectModalHits(
        ev.trappedModals,
        routeAcc.route,
        ev.viewport,
        ev.width,
        ev.height,
        ev.ts,
        ev.screenshots,
      );
    }

    for (const img of Array.isArray(ev.brokenAssets) ? ev.brokenAssets : []) {
      if (!img || typeof img !== 'object') continue;
      const selector = typeof img.selector === 'string' ? img.selector : '';
      const src = typeof img.src === 'string' ? img.src : '';
      const alt = typeof img.alt === 'string' ? img.alt : '';
      const rawTag = (
        (typeof img.source?.tagName === 'string' ? img.source.tagName : '') ||
        selector
      )
        .trim()
        .toLowerCase();
      const isSubresourceAsset = rawTag === 'stylesheet' || rawTag === 'script' || rawTag === 'font';
      const shortSrc = basenameOfUrl(src);
      const dedupeKey = `BROKEN_ASSET::${src}`;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'BROKEN_ASSET',
        title: isSubresourceAsset
          ? `Broken ${rawTag} failed to load (${shortSrc})`
          : `Broken image failed to load (${shortSrc})`,
        summary: isSubresourceAsset
          ? `${rawTag} asset (${src}) failed to load${alt ? ` (${alt})` : ''}.`
          : `Visible <img> (${selector}) rendered with naturalWidth === 0 for src "${src}".`,
        viewport: ev.viewport,
        selector,
        elementText: alt || src,
        source: img.source,
        reproStep: isSubresourceAsset
          ? `Load ${routeAcc.url} and inspect failed ${rawTag} request for ${src}`
          : `Load ${routeAcc.url} and inspect ${selector}`,
        screenshotBase64: lookupSweptScreenshot(
          ev.screenshots,
          routeAcc.route,
          'BROKEN_ASSET',
          selector,
          dedupeKey,
        ),
        evidence: {
          src,
          ...(alt ? { alt } : {}),
          ...(isSubresourceAsset ? { assetType: rawTag } : {}),
        },
        boundingBox: img.rect,
        dedupeKey,
      });
    }

    for (const leak of Array.isArray(ev.localhostLeaks) ? ev.localhostLeaks : []) {
      if (!leak || typeof leak !== 'object') continue;
      const selector = typeof leak.selector === 'string' ? leak.selector : '';
      const attr = typeof leak.attr === 'string' ? leak.attr : '';
      const leakedUrl = typeof leak.url === 'string' ? leak.url : '';
      const isNetworkLeak =
        attr.toLowerCase() === 'network' ||
        leak.source?.tagName === 'network' ||
        /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/i.test(selector);
      const dedupeKey = `HARDCODED_LOCALHOST_URL::${leakedUrl}`;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'HARDCODED_LOCALHOST_URL',
        title: isNetworkLeak
          ? `Hardcoded localhost URL in runtime network request`
          : `Hardcoded localhost URL in ${attr}`,
        summary: isNetworkLeak
          ? `Runtime network request ${selector} targeted hardcoded localhost URL ${leakedUrl}`
          : `Element ${selector} points ${attr}="${leakedUrl}" while running on non-localhost host.`,
        viewport: ev.viewport,
        selector,
        source: leak.source,
        reproStep: isNetworkLeak
          ? `Load ${routeAcc.url} and inspect network request ${selector}`
          : `Inspect ${attr} on ${selector} at ${routeAcc.url}`,
        screenshotBase64: lookupSweptScreenshot(
          ev.screenshots,
          routeAcc.route,
          'HARDCODED_LOCALHOST_URL',
          selector,
          dedupeKey,
        ),
        evidence: {
          attr,
          leakedUrl,
        },
        boundingBox: leak.rect,
        dedupeKey,
      });
    }

    if (
      ev.whiteScreen === true ||
      (typeof ev.whiteScreen === 'object' && ev.whiteScreen !== null && ev.whiteScreen.bodyTextLengthAfter <= 0)
    ) {
      const wsObj = typeof ev.whiteScreen === 'object' && ev.whiteScreen !== null ? ev.whiteScreen : null;
      const wsSelector = typeof wsObj?.selector === 'string' && wsObj.selector ? wsObj.selector : undefined;
      const wsTriggerKind = wsObj?.triggerKind;
      const wsTitle =
        wsTriggerKind === 'form'
          ? `White-screen crash submitting ${wsSelector || 'form'}`
          : wsTriggerKind === 'click'
            ? `White-screen crash clicking ${wsSelector || 'control'}`
            : `White-screen crash at ${ev.viewport}`;
      const wsRepro =
        wsTriggerKind === 'form' && wsSelector
          ? `Submit ${wsSelector} on ${routeAcc.url} at ${ev.width}x${ev.height} and inspect the blank document body`
          : wsTriggerKind === 'click' && wsSelector
            ? `Click ${wsSelector} on ${routeAcc.url} at ${ev.width}x${ev.height} and inspect the blank document body`
            : `Open ${routeAcc.url} at ${ev.width}x${ev.height} and inspect the blank document body`;
      const wsDedupeKey = wsSelector
        ? `WHITE_SCREEN::${routeAcc.route}::${wsSelector}`
        : `WHITE_SCREEN::${routeAcc.route}`;
      const wsScreenshot =
        (typeof wsObj?.screenshot === 'string' && wsObj.screenshot ? wsObj.screenshot : undefined) ??
        lookupSweptScreenshot(ev.screenshots, routeAcc.route, 'WHITE_SCREEN', wsSelector ?? '', wsDedupeKey);
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'WHITE_SCREEN',
        title: wsTitle,
        summary: wsObj
          ? `Rendered document body text collapsed from ${wsObj.bodyTextLengthBefore} chars to ${wsObj.bodyTextLengthAfter}${wsObj.detail ? ` (${wsObj.detail})` : ''}.`
          : `Rendered document body collapsed to a blank white screen at ${ev.width}x${ev.height}.`,
        viewport: ev.viewport,
        ...(wsSelector ? { selector: wsSelector } : {}),
        reproStep: wsRepro,
        screenshotBase64: wsScreenshot,
        evidence: wsObj
          ? {
              bodyTextLengthBefore: wsObj.bodyTextLengthBefore,
              bodyTextLengthAfter: wsObj.bodyTextLengthAfter,
              ...(wsObj.detail ? { detail: wsObj.detail } : {}),
              ...(wsSelector ? { selector: wsSelector } : {}),
              ...(wsTriggerKind ? { triggerKind: wsTriggerKind } : {}),
            }
          : {
              whiteScreen: true,
              viewportWidth: ev.width,
              viewportHeight: ev.height,
            },
        dedupeKey: wsDedupeKey,
      });
    }

    if (ev.soft404?.isSoft404) {
      routeAcc.hadRouteSoft404 = true;
      const rPath = routeAcc.route || routePathOf(routeAcc.url);
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'SOFT_404',
        title: `Soft 404 page rendered with HTTP 200 (${rPath})`,
        summary: `Route ${routeAcc.url} responded with HTTP 200 but rendered a 404 / Not Found page (${ev.soft404.reason}).`,
        viewport: ev.viewport,
        reproStep: `Open ${routeAcc.url} and inspect the HTTP status vs rendered 404 content`,
        evidence: {
          url: routeAcc.url,
          title: ev.soft404.title,
          heading: ev.soft404.heading,
          reason: ev.soft404.reason,
          bodyTextLen: ev.soft404.bodyTextLen,
        },
        dedupeKey: `SOFT_404::route::${rPath}`,
      });
    }
  };

  const handleControlDiscovered = (ev: ControlDiscoveredEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    routeAcc.uniqueControls.add(ev.selector);
    discoveredControls.set(`${routeAcc.route}::${ev.selector}`, ev);
  };

  const handleControlEvaluated = (ev: ControlEvaluatedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    routeAcc.uniqueControls.add(ev.selector);
    const label = ev.text || ev.selector;
    const discovered = discoveredControls.get(`${routeAcc.route}::${ev.selector}`);
    const tagLower = (ev.tag || discovered?.tag || '').toLowerCase();
    const source = normalizeSourceLocation(ev.sourceLocation, {
      selector: ev.selector,
      tagName: tagLower,
      text: label,
    });

    const hasEffect = Boolean(ev.domChanged || ev.networkChanged || ev.navigated || ev.writeBlocked);
    const isRealNoOpUnsure =
      (ev.disposition === 'clicked' || ev.disposition === 'unsure') &&
      !hasEffect &&
      ev.alertStubMessage === undefined &&
      ev.consoleStubMessage === undefined &&
      (ev.disposition === 'unsure' || ev.handlerKind === 'real');

    const effectiveStatus: ControlDispositionStatus = isRealNoOpUnsure ? 'unsure' : ev.disposition;
    const effectiveReason =
      isRealNoOpUnsure && !ev.reason
        ? 'handler ran with no visible state change in current page state'
        : ev.reason;

    upsertDisposition(routeAcc.route, ev.selector, label, effectiveStatus, effectiveReason);

    const blockedReason = mapDispositionToBlockedReason(effectiveStatus);
    if (blockedReason) {
      addBlockedControl(routeAcc, ev.selector, label, blockedReason, ev.blockedBy);
      return;
    }

    if (effectiveStatus === 'clicked' || effectiveStatus === 'unsure' || effectiveStatus === 'intentional-skip') {
      routeAcc.testedSelectors.add(ev.selector);
    }

    if (effectiveStatus !== 'clicked' && effectiveStatus !== 'unsure') {
      return;
    }

    routeAcc.clicksExecuted += 1;

    // 1. Broken destination HTTP status (>= 400)
    if (ev.navigated && ev.navStatus !== undefined && ev.navStatus >= 400) {
      const destUrl = ev.navUrl || discovered?.href || routeAcc.url;
      const destPath = pathnameOf(destUrl);
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'POTEMKIN_DEAD_LINK',
        title: `Broken link "${label}" returned HTTP ${ev.navStatus} (${destPath})`,
        summary: `Clicking "${label}" (${ev.selector}) navigated to ${destUrl}, which responded with HTTP ${ev.navStatus}.`,
        viewport: ev.viewport,
        selector: ev.selector,
        elementText: label,
        source,
        reproStep:
          ev.reproStep ||
          `Click "${label}" (${ev.selector}) and inspect HTTP ${ev.navStatus} response from ${destPath}`,
        screenshotBase64: ev.screenshot,
        evidence: {
          href: discovered?.href || destUrl,
          destinationUrl: destUrl,
          status: ev.navStatus,
        },
        dedupeKey: `POTEMKIN_DEAD_LINK::${ev.selector}::${ev.navStatus}`,
      });
      return;
    }

    // 2. Soft 404 destination (HTTP 200 rendering a 404 view)
    if (ev.soft404Dest?.isSoft404) {
      const destUrl = ev.navUrl || discovered?.href || routeAcc.url;
      const destPath = routePathOf(destUrl);
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'SOFT_404',
        title: `Link "${label}" rendered a Soft 404 page with HTTP 200 (${destPath})`,
        summary: `Clicking "${label}" (${ev.selector}) navigated to ${destUrl} with HTTP 200, but rendered a 404 / Not Found page (${ev.soft404Dest.reason}).`,
        viewport: ev.viewport,
        selector: ev.selector,
        elementText: label,
        source,
        reproStep:
          ev.reproStep ||
          `Click "${label}" (${ev.selector}) and inspect HTTP 200 soft-404 response at ${destPath}`,
        screenshotBase64: ev.screenshot,
        evidence: {
          href: discovered?.href || destUrl,
          destinationUrl: destUrl,
          title: ev.soft404Dest.title,
          heading: ev.soft404Dest.heading,
          reason: ev.soft404Dest.reason,
          bodyTextLen: ev.soft404Dest.bodyTextLen,
        },
        dedupeKey: `SOFT_404::${ev.selector}::${destPath}`,
      });
      return;
    }

    // 3. Alert stub
    if (ev.alertStubMessage !== undefined) {
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'POTEMKIN_ALERT_STUB',
        title: `Stub alert() on "${label}"`,
        summary: `Clicking "${label}" only triggered window.alert(${JSON.stringify(ev.alertStubMessage)}) with no real feature behavior.`,
        viewport: ev.viewport,
        selector: ev.selector,
        elementText: label,
        source,
        reproStep: ev.reproStep || `Click "${label}" (${ev.selector})`,
        screenshotBase64: ev.screenshot,
        evidence: {
          dialogType: 'alert',
          dialogMessage: ev.alertStubMessage,
          domChanged: Boolean(ev.domChanged),
          networkChanged: Boolean(ev.networkChanged),
        },
        dedupeKey: `POTEMKIN_ALERT_STUB::${ev.selector}`,
      });
      return;
    }

    // 4. Zero-effect controls: console stub / unsure real handler / dead link / dead button
    if (!hasEffect) {
      if (ev.consoleStubMessage !== undefined) {
        addFinding({
          route: routeAcc.route,
          ts: ev.ts,
          kind: 'POTEMKIN_CONSOLE_STUB',
          title: `Console-only TODO stub on "${label}"`,
          summary: `Clicking "${label}" logged console message (${JSON.stringify(ev.consoleStubMessage)}) with zero DOM, network, storage, or navigation effect.`,
          viewport: ev.viewport,
          selector: ev.selector,
          elementText: label,
          source,
          reproStep: ev.reproStep || `Click "${label}" (${ev.selector}) and inspect DevTools console`,
          screenshotBase64: ev.screenshot,
          evidence: {
            consoleMessage: ev.consoleStubMessage,
            channelsTriggered: 0,
          },
          dedupeKey: `POTEMKIN_CONSOLE_STUB::${ev.selector}`,
        });
        return;
      }

      // 3rd verdict ("unsure"): real handler ran cleanly with 0 errors -> 0 score penalty
      if (isRealNoOpUnsure) {
        return;
      }

      const rawHrefTrim = (discovered?.href ?? '').trim();
      const isDeadAnchor =
        tagLower === 'a' ||
        rawHrefTrim === '#' ||
        /^javascript:/i.test(rawHrefTrim);

      if (isDeadAnchor) {
        addFinding({
          route: routeAcc.route,
          ts: ev.ts,
          kind: 'POTEMKIN_DEAD_LINK',
          title: `Dead placeholder link "${label}" (${rawHrefTrim || 'empty href'})`,
          summary: `Anchor "${label}" (${ev.selector}) uses href="${rawHrefTrim}" and triggered zero signals across all effect channels.`,
          viewport: ev.viewport,
          selector: ev.selector,
          elementText: label,
          source,
          reproStep: ev.reproStep || `Click link "${label}" (${ev.selector})`,
          screenshotBase64: ev.screenshot,
          evidence: {
            href: rawHrefTrim,
            channelsTriggered: 0,
            ...(ev.handlerKind ? { handlerKind: ev.handlerKind } : {}),
            ...(ev.v8ExecutedFns !== undefined ? { v8ExecutedFns: ev.v8ExecutedFns } : {}),
          },
          dedupeKey: `POTEMKIN_DEAD_LINK::${ev.selector}`,
        });
      } else {
        addFinding({
          route: routeAcc.route,
          ts: ev.ts,
          kind: 'POTEMKIN_DEAD_BUTTON',
          title: `Dead no-op control "${label}"`,
          summary: `Clicking "${label}" (${ev.selector}) produced zero persistent state, DOM, input, popover, canvas, network, or navigation effect.`,
          viewport: ev.viewport,
          selector: ev.selector,
          elementText: label,
          source,
          reproStep: ev.reproStep || `Click "${label}" (${ev.selector})`,
          screenshotBase64: ev.screenshot,
          evidence: {
            domMutations: 0,
            networkCalls: 0,
            visualDelta: false,
            handlerKind: ev.handlerKind ?? 'none',
            ...(ev.v8ExecutedFns !== undefined ? { v8ExecutedFns: ev.v8ExecutedFns } : {}),
            channelsTriggered: 0,
          },
          dedupeKey: `POTEMKIN_DEAD_BUTTON::${ev.selector}`,
        });
      }
      return;
    }

    // 5. Working non-semantic mouse-only control lacking keyboard accessibility
    if (ev.keyboardInaccessible) {
      const displayTag = tagLower || 'div';
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'KEYBOARD_INACCESSIBLE',
        title: `Mouse-only <${displayTag}> "${label}" is not keyboard accessible`,
        summary: `Interactive <${displayTag}> (${ev.selector}) responded to a mouse click but is keyboard inaccessible${ev.keyboardReason ? `: ${ev.keyboardReason}` : ''}.`,
        viewport: ev.viewport,
        selector: ev.selector,
        elementText: label,
        source,
        reproStep:
          ev.reproStep ||
          `Press Tab to navigate to "${label}" (${ev.selector}) and activate with Enter or Space`,
        screenshotBase64: ev.screenshot,
        evidence: {
          tagName: displayTag,
          ...(discovered?.role ? { role: discovered.role } : {}),
          ...(ev.keyboardReason ? { keyboardReason: ev.keyboardReason } : {}),
        },
        dedupeKey: `KEYBOARD_INACCESSIBLE::${ev.selector}`,
      });
    }
  };

  const handleFormEvaluated = (ev: FormEvaluatedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    payloadsTested += Math.max(0, ev.payloadsRun);

    if (ev.blockedReason) {
      addBlockedControl(routeAcc, ev.selector, ev.text || ev.selector, mapFormBlockedReason(ev.blockedReason));
    }
    if (ev.payloadsRun > 0 || ev.crashed) {
      routeAcc.formsFuzzed += 1;
      routeAcc.testedSelectors.add(ev.selector);
    }

    if (ev.crashed) {
      const message = ev.errorMessage || 'Uncaught form submission crash';
      const label = ev.text || ev.selector;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'UNCAUGHT_EXCEPTION',
        title: `Form crash on ${ev.selector}`,
        summary: `Submitting ${ev.selector} with hostile payloads threw an uncaught exception: ${message}`,
        viewport: ev.viewport,
        selector: ev.selector,
        elementText: label,
        source: normalizeSourceLocation(ev.sourceLocation, {
          selector: ev.selector,
          tagName: 'form',
          text: label,
        }),
        reproStep: `Fill ${ev.selector} with hostile payloads (${ev.payloadsRun} payload(s)) and submit`,
        screenshotBase64: ev.screenshot,
        evidence: {
          payloadsRun: ev.payloadsRun,
          message,
        },
        dedupeKey: `UNCAUGHT_EXCEPTION::${ev.selector}::${message}`,
      });
    }
  };

  const handleDoubleClickEvaluated = (ev: DoubleClickEvaluatedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    doubleClicksTested += 1;
    routeAcc.clicksExecuted += 2;
    routeAcc.testedSelectors.add(ev.selector);

    if (ev.duplicateCount >= 2) {
      const method = String(ev.method ?? '').toUpperCase();
      const label = ev.text || ev.selector;
      addFinding({
        route: routeAcc.route,
        ts: ev.ts,
        kind: 'DOUBLE_CLICK_DUPLICATE_POST',
        title: `Duplicate ${method} ${ev.path} on rapid double-click`,
        summary: `Rapid double-clicking "${label}" dispatched ${ev.duplicateCount} concurrent ${method} requests to ${ev.path} without disabling or debouncing.`,
        viewport: ev.viewport,
        selector: ev.selector,
        elementText: label,
        source: normalizeSourceLocation(ev.sourceLocation, {
          selector: ev.selector,
          text: label,
        }),
        reproStep: `Double-click "${label}" (${ev.selector}) rapidly (2 clicks within 50ms)`,
        screenshotBase64: ev.screenshot,
        evidence: {
          method,
          path: ev.path,
          requestCount: ev.duplicateCount,
        },
        dedupeKey: `DOUBLE_CLICK_DUPLICATE_POST::${ev.selector}::${ev.path}`,
      });
    }
  };

  const handleRuntimeException = (ev: RuntimeExceptionObservedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    const msg = String(ev.message ?? '');
    const title = ev.duringAction
      ? `Uncaught JS error during ${ev.duringAction}: ${msg.slice(0, 72)}`
      : ev.selector
        ? `Uncaught JS error on ${ev.selector}: ${msg.slice(0, 72)}`
        : `Uncaught runtime exception: ${msg.slice(0, 72)}`;

    addFinding({
      route: routeAcc.route,
      ts: ev.ts,
      kind: 'UNCAUGHT_EXCEPTION',
      title,
      summary: ev.duringAction
        ? `Unhandled runtime error during ${ev.duringAction}: ${msg}`
        : msg,
      viewport: ev.viewport,
      selector: ev.selector,
      source: normalizeSourceLocation(ev.sourceLocation, { selector: ev.selector }),
      reproStep: ev.duringAction
        ? `Perform "${ev.duringAction}" on ${routeAcc.url}`
        : `Open ${routeAcc.url} and inspect DevTools console`,
      screenshotBase64: ev.screenshot,
      evidence: {
        message: msg,
        ...(ev.stack ? { stack: ev.stack } : {}),
        ...(ev.duringAction ? { duringAction: ev.duringAction } : {}),
      },
      dedupeKey: `UNCAUGHT_EXCEPTION::${ev.selector ?? ev.duringAction ?? 'runtime'}::${msg}`,
    });
  };

  const handleHydrationWarning = (ev: HydrationWarningObservedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    const msg = String(ev.message ?? '');
    addFinding({
      route: routeAcc.route,
      ts: ev.ts,
      kind: 'HYDRATION_MISMATCH',
      title: `${ev.frameworkLabel}: ${msg.slice(0, 72)}`,
      summary: `Console logged a ${ev.frameworkLabel} on ${routeAcc.url}: ${msg}`,
      viewport: ev.viewport,
      source: normalizeSourceLocation(ev.sourceLocation),
      reproStep: `Open ${routeAcc.url} and inspect DevTools console errors/warnings`,
      evidence: {
        frameworkLabel: ev.frameworkLabel,
        message: msg,
      },
      dedupeKey: `HYDRATION_MISMATCH::${ev.frameworkLabel}::${msg.slice(0, 80)}`,
    });
  };

  const handleSwallowedHttpError = (ev: SwallowedHttpErrorObservedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    fallbackRequestsObserved += 1;
    const method = String(ev.method ?? '').toUpperCase();
    const urlPath = pathnameOf(ev.url);
    const label = ev.text || ev.selector || urlPath;

    addFinding({
      route: routeAcc.route,
      ts: ev.ts,
      kind: 'SWALLOWED_HTTP_ERROR',
      title: `Swallowed HTTP ${ev.status} on ${method} ${urlPath}`,
      summary: `Action "${label}" triggered ${method} ${urlPath} which returned HTTP ${ev.status}, but the UI rendered zero error toast, alert, or status feedback.`,
      viewport: ev.viewport,
      selector: ev.selector,
      elementText: ev.text,
      source: normalizeSourceLocation(ev.sourceLocation, {
        selector: ev.selector,
        text: ev.text,
      }),
      reproStep: ev.selector
        ? `Click "${label}" (${ev.selector}) and observe silent HTTP ${ev.status} from ${urlPath}`
        : `Observe silent HTTP ${ev.status} from ${method} ${urlPath} on ${routeAcc.url}`,
      screenshotBase64: ev.screenshot,
      evidence: {
        status: ev.status,
        method,
        url: ev.url,
      },
      dedupeKey: `SWALLOWED_HTTP_ERROR::${method}::${urlPath}::${ev.status}`,
    });
  };

  const handleEmptyApiUnauth = (ev: EmptyApiUnauthObservedEvent): void => {
    const routeAcc = ensureRoute(ev.route, undefined, ev.ts);
    fallbackRequestsObserved += 1;
    const method = String(ev.method ?? '').toUpperCase();
    const urlPath = pathnameOf(ev.url);

    addFinding({
      route: routeAcc.route,
      ts: ev.ts,
      kind: 'SILENT_EMPTY_API',
      title: `Silent HTTP ${ev.status} empty array in incognito (${method} ${urlPath})`,
      summary: `Under --incognito, ${method} ${ev.url} returned HTTP ${ev.status} with an empty array payload, which can mask broken unauthenticated / RLS data queries.`,
      viewport: ev.viewport,
      reproStep: `Open ${routeAcc.url} in an incognito session and inspect ${ev.url}`,
      evidence: {
        method,
        url: ev.url,
        status: ev.status,
      },
      dedupeKey: `SILENT_EMPTY_API::${ev.url}`,
    });
  };

  const handleGuardSkipped = (ev: GuardSkippedEvent): void => {
    ensureRoute(ev.route, undefined, ev.ts);
    const key = `${ev.category}::${ev.selector}::${ev.text}`;
    if (skippedSafeKeySet.has(key)) return;
    skippedSafeKeySet.add(key);
    skippedSafeSelectors.add(ev.selector);
    skippedSafe.push({
      selector: ev.selector,
      text: ev.text,
      reason: ev.reason,
      matchedRule: ev.matchedRule,
      category: ev.category,
    });
  };

  const handleWriteAttempt = (ev: WriteAttemptObservedEvent): void => {
    ensureRoute(ev.route, undefined, ev.ts);
    fallbackRequestsObserved += 1;
    const method = String(ev.method ?? '').toUpperCase();
    const reqPath = pathAndSearchOf(ev.url);
    const key = `${ev.disposition}::${method}::${reqPath}`;
    const existing = writeAttemptMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      writeAttemptMap.set(key, {
        method,
        url: ev.url,
        path: reqPath,
        count: 1,
        disposition: ev.disposition,
      });
    }
  };

  const handleRouteCompleted = (ev: RouteCompletedEvent): void => {
    const routeAcc = ensureRoute(ev.route, ev.url, ev.ts);
    routeAcc.completed = ev;
    if (ev.hadInitialHttpError) {
      routeAcc.hadInitialHttpError = true;
    }
    if (
      typeof ev.requestsObserved === 'number' &&
      Number.isFinite(ev.requestsObserved) &&
      ev.requestsObserved >= 0
    ) {
      hasRouteCompletedRequestsObserved = true;
      routeCompletedRequestsObserved += Math.round(ev.requestsObserved);
    }
  };

  // Pass 1: Replay all trace events deterministically
  for (const ev of events) {
    switch (ev.type) {
      case 'RunStarted':
      case 'JsCoverageRecorded':
      case 'RecheckContextRecorded':
      case 'RunFinished':
        break;
      case 'RouteEntered':
        handleRouteEntered(ev);
        break;
      case 'ViewportSwept':
        handleViewportSwept(ev);
        break;
      case 'ControlDiscovered':
        handleControlDiscovered(ev);
        break;
      case 'ControlEvaluated':
        handleControlEvaluated(ev);
        break;
      case 'FormEvaluated':
        handleFormEvaluated(ev);
        break;
      case 'DoubleClickEvaluated':
        handleDoubleClickEvaluated(ev);
        break;
      case 'RuntimeExceptionObserved':
        handleRuntimeException(ev);
        break;
      case 'HydrationWarningObserved':
        handleHydrationWarning(ev);
        break;
      case 'SwallowedHttpErrorObserved':
        handleSwallowedHttpError(ev);
        break;
      case 'EmptyApiUnauthObserved':
        handleEmptyApiUnauth(ev);
        break;
      case 'GuardSkipped':
        handleGuardSkipped(ev);
        break;
      case 'WriteAttemptObserved':
        handleWriteAttempt(ev);
        break;
      case 'RouteCompleted':
        handleRouteCompleted(ev);
        break;
    }
  }

  // Pass 2: Per-route summaries & aggregate coverage honesty
  const routesAudited: RouteAuditSummary[] = [];
  let totalControlsDiscovered = 0;
  let totalClicksExecuted = 0;
  let totalFormsFuzzed = 0;
  let anyRouteHadBlockedControls = false;
  let anyRouteZeroControls = false;

  for (const acc of routeMap.values()) {
    const routeControls = Math.max(acc.uniqueControls.size, acc.completed?.controlsDiscovered ?? 0);
    const routeClicks = Math.max(acc.clicksExecuted, acc.completed?.clicksExecuted ?? 0);
    const routeForms = Math.max(acc.formsFuzzed, acc.completed?.formsFuzzed ?? 0);
    const routeBlocked = Math.max(acc.blockedControls.length, acc.completed?.blockedCount ?? 0);
    const routeHasInitialHttpError =
      acc.hadInitialHttpError ||
      Boolean(acc.completed?.hadInitialHttpError) ||
      acc.findings.some((f) => f.kind === 'INITIAL_HTTP_ERROR');

    totalControlsDiscovered += routeControls;
    totalClicksExecuted += routeClicks;
    totalFormsFuzzed += routeForms;

    const routeZeroControls =
      !isRecheckMode && !routeHasInitialHttpError && routeControls === 0 && routeForms === 0;
    const routeCoverageComplete = routeBlocked === 0 && (isCrawlMode || !routeZeroControls);

    if (routeBlocked > 0) anyRouteHadBlockedControls = true;
    if (routeZeroControls) anyRouteZeroControls = true;

    const routeScorecard = computeScorecard(acc.findings, routeCoverageComplete);
    const routeElapsedMs =
      acc.completed?.durationMs ??
      (acc.enteredTs !== undefined && acc.lastTs !== undefined
        ? Math.max(0, Math.round(acc.lastTs - acc.enteredTs))
        : 0);

    routesAudited.push({
      url: acc.url,
      route: acc.route,
      score: routeScorecard.score,
      grade: routeScorecard.grade,
      coverageStatus: routeCoverageComplete ? 'complete' : 'incomplete',
      findingsCount: acc.findings.length,
      p0: routeScorecard.counts.p0,
      p1: routeScorecard.counts.p1,
      p2: routeScorecard.counts.p2,
      clicksExecuted: routeClicks,
      elapsedMs: routeElapsedMs,
    });
  }

  // Pass 3: Recheck summary (--only-failed) with full Life R2-3 / R2-4 / viewport honesty
  let recheckSummary: RecheckSummary | undefined;
  if (recheckContext) {
    const rawUnverified =
      recheckContext.unverifiedByKey && typeof recheckContext.unverifiedByKey === 'object'
        ? Object.entries(recheckContext.unverifiedByKey)
        : [];
    const unverifiedByKey = new Map<string, string>(rawUnverified);
    const singleRouteAcc = routeMap.size === 1 ? routeMap.values().next().value : undefined;
    const prevFindings = Array.isArray(recheckContext.previousFindings)
      ? recheckContext.previousFindings
      : [];

    for (const item of prevFindings) {
      if (!item || typeof item !== 'object') continue;
      const fk = findingRecheckKey(item);
      if (unverifiedByKey.has(fk)) continue;

      if (item.viewport && configuredVpNames.size > 0 && !configuredVpNames.has(item.viewport)) {
        unverifiedByKey.set(fk, `viewport "${item.viewport}" excluded by --viewports`);
        continue;
      }

      const routeAcc = item.route ? routeMap.get(item.route) : singleRouteAcc;
      if (item.route && routeMap.size > 0 && !routeAcc) {
        unverifiedByKey.set(fk, `route "${item.route}" was not audited during recheck`);
        continue;
      }
      if (!routeAcc) continue;

      const routeHasHttpErr =
        routeAcc.hadInitialHttpError ||
        (routeAcc.initialHttpStatus !== undefined && routeAcc.initialHttpStatus >= 400);
      if (routeHasHttpErr && item.kind !== 'INITIAL_HTTP_ERROR') {
        unverifiedByKey.set(
          fk,
          `route returned HTTP ${routeAcc.initialHttpStatus || 'error'} during recheck`,
        );
        continue;
      }

      if (routeAcc.hadRouteSoft404 && item.kind !== 'SOFT_404') {
        unverifiedByKey.set(fk, 'route rendered a soft 404 during recheck');
        continue;
      }

      if (item.selector && routeAcc.blockedBySelector.size > 0) {
        if (routeAcc.blockedBySelector.has(item.selector)) {
          unverifiedByKey.set(
            fk,
            `control ${routeAcc.blockedBySelector.get(item.selector)} during recheck`,
          );
        } else if (!routeAcc.testedSelectors.has(item.selector)) {
          unverifiedByKey.set(
            fk,
            `route had blocked controls while searching for "${item.selector}"`,
          );
        }
      }
    }

    recheckSummary = computeRecheckSummary(
      recheckContext.sourceReportPath,
      recheckContext.previousFindings,
      findings,
      unverifiedByKey,
    );
  }

  // Pass 4: Aggregate dispositions, coverage status, scorecard, and final report
  const dispositions = Array.from(dispositionsByKey.values());
  const coverageCounts: Record<ControlDispositionStatus, number> = {
    clicked: 0,
    unsure: 0,
    deferred: 0,
    'intentional-skip': 0,
    blocked: 0,
    unavailable: 0,
    unattempted: 0,
  };
  let skippedOtherCount = 0;
  for (const disp of dispositions) {
    coverageCounts[disp.status] += 1;
    if (disp.status === 'intentional-skip' && !skippedSafeSelectors.has(disp.selector)) {
      skippedOtherCount += 1;
    }
  }

  const anyRouteHadInitialHttpError = findings.some((f) => f.kind === 'INITIAL_HTTP_ERROR');
  const aggregateZeroControls = totalControlsDiscovered === 0 && totalFormsFuzzed === 0;
  const noControlsTested =
    !isRecheckMode &&
    !anyRouteHadInitialHttpError &&
    (isCrawlMode ? aggregateZeroControls : anyRouteZeroControls || aggregateZeroControls);
  const hasBlocked = blockedControls.length > 0 || anyRouteHadBlockedControls;
  const hasUnverifiedRecheck = Boolean(recheckSummary && recheckSummary.unverifiedCount > 0);
  const allExercisedUnsure =
    !isRecheckMode &&
    !anyRouteHadInitialHttpError &&
    findings.length === 0 &&
    coverageCounts.unsure > 0 &&
    coverageCounts.clicked === 0 &&
    totalFormsFuzzed === 0;

  let coverageComplete = !hasBlocked && !noControlsTested && !hasUnverifiedRecheck && !allExercisedUnsure;
  let incompleteReason: CoverageSummary['incompleteReason'] =
    hasBlocked || hasUnverifiedRecheck
      ? 'blocked-controls'
      : noControlsTested
        ? 'no-controls-tested'
        : allExercisedUnsure
          ? 'unverified-controls'
          : undefined;

  if (runFinished?.coverageIncompleteReasonOverride) {
    coverageComplete = false;
    incompleteReason = runFinished.coverageIncompleteReasonOverride;
  }

  const defaultVpSig = DEFAULT_VIEWPORTS.map((v) => `${v.width}x${v.height}`).join(',');
  const actualVpSig = validRunViewports.map((v) => `${v.width}x${v.height}`).join(',');
  const viewportsArg = actualVpSig && actualVpSig !== defaultVpSig ? actualVpSig : undefined;

  const writeAttempts = Array.from(writeAttemptMap.values());
  const jsCoverage = summarizeJsCoverage(jsCoverageEvents);
  const scorecard = computeScorecard(findings, coverageComplete);
  const elapsedMs =
    runFinished?.durationMs !== undefined
      ? Math.max(0, Math.round(runFinished.durationMs))
      : Math.max(0, Math.round(lastEventTs - runStartTs));
  const totalRequestsObserved = hasRouteCompletedRequestsObserved
    ? routeCompletedRequestsObserved
    : fallbackRequestsObserved;

  return {
    tool: 'vodr-rattle',
    version: runStarted?.version ?? '0.2.0',
    url: reportUrl,
    origin: reportOrigin,
    timestamp: safeIsoTimestamp(runStartTs),
    seed: runStarted?.seed ?? 0,
    persona: runStarted?.persona ?? 'raccoon',
    headless: runStarted?.headless ?? true,
    incognito: runStarted?.incognito !== undefined ? runStarted.incognito : sawEmptyApiUnauth,
    ...(runStarted?.attachPort !== undefined ? { attachPort: runStarted.attachPort } : {}),
    ...(runStarted?.allowWrites ? { allowWrites: true } : {}),
    ...(runStarted?.stubWrites200 ? { stubWrites200: true } : {}),
    ...(isCrawlMode ? { crawlMaxRoutes: runStarted?.crawlMaxRoutes } : {}),
    ...(viewportsArg ? { viewportsArg } : {}),
    browserName: runStarted?.browserName || 'trace-replay',
    ...(runStarted?.browserEngine ? { browserEngine: runStarted.browserEngine } : {}),
    scorecard,
    coverage: {
      status: coverageComplete ? 'complete' : 'incomplete',
      ...(incompleteReason ? { incompleteReason } : {}),
      blockedControls,
      dispositions,
      counts: coverageCounts,
    },
    stats: {
      elapsedMs,
      clicksExecuted: totalClicksExecuted,
      controlsDiscovered: totalControlsDiscovered,
      formsFuzzed: totalFormsFuzzed,
      payloadsTested,
      doubleClicksTested,
      modalsInspected,
      viewportsAudited,
      requestsObserved: totalRequestsObserved,
      skippedSafeCount: skippedSafe.length,
      skippedOtherCount,
    },
    findings,
    skippedSafe,
    ...(writeAttempts.length > 0 ? { writeAttempts } : {}),
    ...(isCrawlMode || routesAudited.length > 1 ? { routesAudited } : {}),
    ...(recheckSummary ? { recheckSummary } : {}),
    ...(jsCoverage ? { jsCoverage } : {}),
    ...(runStarted?.isolationMode ? { isolationMode: runStarted.isolationMode } : {}),
  };
}
