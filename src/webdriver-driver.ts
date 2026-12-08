import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sleep } from './cdp.js';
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
  type LivePreClickInspection,
  type LocalhostLeakHit,
  type ModalXrayHit,
  type PreconditionResult,
  type Soft404CheckResult,
} from './detectors.js';
import {
  attachProxyResponseObserver,
  launchFirefoxBidiSession,
  type WebDriverBrowserAdapter,
} from './firefox-bidi.js';
import {
  checkDestructiveControl,
  isAnalyticsOrTelemetryEndpoint,
  isCurrentPageNavLink,
  isLocalhostUrl,
  isWithinAllowedOrigin,
  validateAndNormalizeTargetUrl,
} from './guards.js';
import { judgeTrace } from './judge.js';
import { createPrng } from './prng.js';
import { LoopbackGuardProxy, type ProxyResponseEvent } from './proxy.js';
import { loadPreviousFindingsState, saveLastFindingsState } from './recheck-state.js';
import { renderHtmlReport } from './report.js';
import { launchSafariDriverSession } from './safari-driver.js';
import { TraceLog, writeTraceJsonl } from './trace.js';
import {
  DEFAULT_VIEWPORTS,
  type BoundingBox,
  type ControlDispositionStatus,
  type FindingKind,
  type RattleOptions,
  type RattleReport,
  type SkippedControl,
  type ViewportSpec,
} from './types.js';

const PACKAGE_VERSION = '0.2.0';
const MAX_CONTROLS = 256;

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

interface AsyncTrackerSnapshot {
  pendingTimers: number;
  initialPendingTimers?: number;
  pendingFetches: number;
  pendingXhrs: number;
  pendingRafs: number;
  totalPending: number;
  lastScheduledAt: number;
}

function normalizeRouteLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hash && u.hash.startsWith('#/')) {
      return `${u.pathname}${u.search}${u.hash}`;
    }
    return `${u.pathname || '/'}${u.search}`;
  } catch {
    return '/';
  }
}

function defaultReportPath(seed: number, engine: string): string {
  return path.join(os.tmpdir(), `vodr-rattle-${engine}-${Date.now()}-${seed}.html`);
}

function writeReportFileAtomic(filePath: string, html: string): void {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, html, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, abs);
}

/**
 * Runs a full write-safe Vodr Rattle audit on **Firefox** (WebDriver BiDi) or **Safari**
 * (`safaridriver` W3C WebDriver + reverse-proxy wire guard), emitting canonical `TraceEvent`s
 * projected through `judgeTrace()`.
 */
export async function runWebDriverRattle(
  options: RattleOptions,
  engine: 'firefox' | 'safari',
): Promise<RattleReport> {
  const normalizedUrl = validateAndNormalizeTargetUrl(options.url);
  const parsedTarget = new URL(normalizedUrl);
  const targetOrigin = parsedTarget.origin;

  if (!options.allowRemote && !isLocalhostUrl(normalizedUrl)) {
    throw new Error(
      `Refusing to audit remote URL "${normalizedUrl}" without --allow-remote.\n` +
        'Vodr Rattle is localhost-only by default. Pass --allow-remote only on disposable staging/preview apps.',
    );
  }
  if (options.allowWrites && options.stubWrites200) {
    throw new Error('--stub-writes-200 cannot be combined with --allow-writes.');
  }

  const allowWrites = Boolean(options.allowWrites || options.allowDestructive);
  const stubWrites200 = Boolean(options.stubWrites200 && !allowWrites);
  const viewports: ViewportSpec[] =
    options.viewports && options.viewports.length > 0 ? options.viewports : DEFAULT_VIEWPORTS;
  const prng = createPrng(options.seed);
  const startedAt = Date.now();
  const hardTimeoutMs = options.timeoutSec !== undefined ? options.timeoutSec * 1_000 : undefined;
  const hardDeadline = hardTimeoutMs !== undefined ? startedAt + hardTimeoutMs : undefined;
  const throwIfTimedOut = () => {
    if (options.signal?.aborted) {
      throw new Error('Audit aborted');
    }
    if (hardDeadline !== undefined && Date.now() > hardDeadline) {
      throw new Error(`Audit exceeded hard --timeout of ${options.timeoutSec}s`);
    }
  };
  const progress = (msg: string) => {
    options.onProgress?.(`[${engine}] ${msg}`);
  };

  const proxyResponses: ProxyResponseEvent[] = [];
  let proxy: LoopbackGuardProxy | null = null;
  let browser: WebDriverBrowserAdapter | null = null;

  try {
    progress(`Starting wire-safe loopback guard proxy (${engine === 'safari' ? 'reverse gateway' : 'forward proxy'})...`);
    proxy = await LoopbackGuardProxy.start({
      targetOrigin,
      allowWrites,
      stubWrites200,
      allowDestructive: Boolean(options.allowDestructive),
      guardsActive: true,
      reverseProxyMode: engine === 'safari',
      holdDelayMs: 90,
      onResponse: (ev) => {
        proxyResponses.push(ev);
      },
    });

    progress(`Launching ${engine === 'firefox' ? 'Firefox (WebDriver BiDi)' : 'Safari (safaridriver)'}...`);
    if (engine === 'firefox') {
      browser = await launchFirefoxBidiSession({
        targetOrigin,
        headless: options.headless,
        proxy,
        allowWrites,
        allowDestructive: Boolean(options.allowDestructive),
        timeoutMs: hardTimeoutMs,
      });
    } else {
      browser = await launchSafariDriverSession({
        targetOrigin,
        proxy,
        allowWrites,
        allowDestructive: Boolean(options.allowDestructive),
        timeoutMs: hardTimeoutMs,
      });
    }
    const wireObserver = attachProxyResponseObserver(browser.responses);
    // Sync any responses already captured during launch
    for (const r of proxyResponses) wireObserver(r);
    let syncedProxyRespIdx = proxyResponses.length;
    const syncProxyResponses = () => {
      while (syncedProxyRespIdx < proxyResponses.length) {
        wireObserver(proxyResponses[syncedProxyRespIdx++]!);
      }
    };

    const traceLog = new TraceLog();
    traceLog.emit({
      type: 'RunStarted',
      ts: startedAt,
      url: normalizedUrl,
      origin: targetOrigin,
      persona: options.persona,
      seed: options.seed,
      version: PACKAGE_VERSION,
      viewports,
      allowWrites,
      stubWrites200,
      allowDestructive: Boolean(options.allowDestructive),
      ...(options.crawlMaxRoutes ? { crawlMaxRoutes: options.crawlMaxRoutes } : {}),
      ...(options.onlyFailedFrom ? { onlyFailedFrom: options.onlyFailedFrom } : {}),
      isolationMode: browser.isolationMode,
      incognito: Boolean(options.incognito),
      headless: engine === 'firefox' ? options.headless : false,
      browserName: browser.browserName,
      browserEngine: engine,
    });

    if (options.onlyFailedFrom) {
      const prevState = loadPreviousFindingsState(options.onlyFailedFrom);
      if (prevState.origin !== targetOrigin) {
        throw new Error(
          `--only-failed state origin "${prevState.origin || '(missing)'}" does not match target origin "${targetOrigin}".`,
        );
      }
      traceLog.emit({
        type: 'RecheckContextRecorded',
        ts: Date.now(),
        sourceReportPath: options.onlyFailedFrom,
        previousFindings: prevState.findings,
        unverifiedByKey: {},
      });
    }

    const maxRoutes = Math.max(1, options.crawlMaxRoutes ?? 1);
    const routeQueue: string[] = [normalizedUrl];
    const visitedRoutes = new Set<string>([normalizeRouteLabel(normalizedUrl)]);
    const perRouteBudgetMs = Math.max(
      4_000,
      Math.floor((options.durationSec * 1_000) / Math.min(maxRoutes, 3)),
    );

    let consumedExIdx = 0;
    let consumedConsoleIdx = 0;
    let consumedRespIdx = 0;
    let consumedProxyEventIdx = 0;

    const drainTelemetryEvents = async (routeLabel: string, viewportName: string) => {
      syncProxyResponses();
      await browser!.drainRuntimeTelemetry();
      while (consumedConsoleIdx < browser!.consoleErrors.length) {
        const ce = browser!.consoleErrors[consumedConsoleIdx++]!;
        const framework = detectHydrationMismatchText(ce.text);
        if (framework) {
          traceLog.emit({
            type: 'HydrationWarningObserved',
            ts: ce.ts,
            route: routeLabel,
            viewport: viewportName,
            frameworkLabel: framework,
            message: ce.text,
          });
        }
      }
    };

    const drainProxyEventsToTrace = (routeLabel: string) => {
      const evs = proxy!.getEvents();
      while (consumedProxyEventIdx < evs.length) {
        const ev = evs[consumedProxyEventIdx++]!;
        if (ev.disposition) {
          traceLog.emit({
            type: 'WriteAttemptObserved',
            ts: ev.timestampMs,
            route: routeLabel,
            method: ev.method,
            url: ev.url,
            disposition: ev.disposition,
            via: 'proxy',
          });
        }
        if (ev.category && ev.matchedRule) {
          traceLog.emit({
            type: 'GuardSkipped',
            ts: ev.timestampMs,
            route: routeLabel,
            selector: ev.url,
            text: `${ev.method} ${ev.url}`,
            reason: ev.reason ?? `Blocked by ${ev.matchedRule}`,
            matchedRule: ev.matchedRule,
            category: ev.category,
          });
        }
      }
    };

    for (let routeIdx = 0; routeIdx < routeQueue.length && routeIdx < maxRoutes; routeIdx += 1) {
      throwIfTimedOut();
      const routeUrl = routeQueue[routeIdx]!;
      const routeLabel = normalizeRouteLabel(routeUrl);
      const routeStartTs = Date.now();
      const routeDeadline = Math.min(
        routeStartTs + perRouteBudgetMs,
        hardDeadline ?? Number.POSITIVE_INFINITY,
      );
      const clickDeadline = routeStartTs + Math.floor((routeDeadline - routeStartTs) * 0.8);
      const fuzzDeadline = routeStartTs + Math.floor((routeDeadline - routeStartTs) * 0.92);

      const primaryVp = viewports[0]!;
      let activeVp = primaryVp;

      const respIdxBeforeNav = browser.responses.length;
      let navError: string | undefined;
      try {
        progress(`Navigating to ${routeUrl}...`);
        await browser.navigate(routeUrl, Math.min(25_000, Math.max(5_000, routeDeadline - Date.now())));
      } catch (err) {
        navError = err instanceof Error ? err.message : String(err);
      }
      if (!navError) {
        await browser.setViewport(primaryVp.width, primaryVp.height).catch(() => {});
      }
      syncProxyResponses();

      const navResps = browser.responses.slice(respIdxBeforeNav);
      const mainDocResp = navResps.find(
        (r) =>
          r.method === 'GET' &&
          (r.contentType.includes('text/html') || normalizeRouteLabel(r.url) === routeLabel),
      );
      const initialStatus = mainDocResp?.status;
      traceLog.emit({
        type: 'RouteEntered',
        ts: Date.now(),
        route: routeLabel,
        url: routeUrl,
        ...(initialStatus !== undefined ? { initialHttpStatus: initialStatus } : {}),
        ...(mainDocResp?.url ? { initialDocUrl: mainDocResp.url } : {}),
        ...(navError ? { navError } : {}),
      });

      if (navError) {
        traceLog.emit({
          type: 'RouteCompleted',
          ts: Date.now(),
          route: routeLabel,
          url: routeUrl,
          durationMs: Date.now() - routeStartTs,
          controlsDiscovered: 0,
          clicksExecuted: 0,
          formsFuzzed: 0,
          blockedCount: 0,
          requestsObserved: navResps.length,
          hadInitialHttpError: true,
        });
        continue;
      }

      await drainTelemetryEvents(routeLabel, activeVp.name);
      // Emit any load-time uncaught exceptions
      while (consumedExIdx < browser.exceptions.length) {
        const ex = browser.exceptions[consumedExIdx++]!;
        traceLog.emit({
          type: 'RuntimeExceptionObserved',
          ts: ex.ts,
          route: routeLabel,
          viewport: activeVp.name,
          message: ex.message,
          ...(ex.stack ? { stack: ex.stack } : {}),
          duringAction: 'initial page load',
        });
      }

      // Discover crawl routes before mutating page state
      if (maxRoutes > 1 && routeQueue.length < maxRoutes) {
        const discoveredRoutes =
          (await browser
            .evaluate<DiscoveredRoute[]>(
              `window.__rattle.discoverRoutes(${JSON.stringify(browser.navigationOrigin)})`,
            )
            .catch(() => [])) ?? [];
        for (const r of discoveredRoutes) {
          if (routeQueue.length >= maxRoutes) break;
          const mappedUrl = browser.toTargetUrl(r.url);
          if (!isWithinAllowedOrigin(mappedUrl, targetOrigin)) continue;
          if (!options.allowDestructive && checkDestructiveControl(r.candidate).blocked) continue;
          const rk = normalizeRouteLabel(mappedUrl);
          if (!visitedRoutes.has(rk)) {
            visitedRoutes.add(rk);
            routeQueue.push(mappedUrl);
          }
        }
      }

      // Phase A: Multi-viewport Causal CSS X-Ray (landing)
      const sweepViewports = async (checkSoft404OnFirst: boolean) => {
        for (let vi = 0; vi < viewports.length; vi += 1) {
          throwIfTimedOut();
          const vp = viewports[vi]!;
          activeVp = vp;
          await browser!.setViewport(vp.width, vp.height);
          const xray = await browser!
            .evaluate<LayoutXrayBundle>(`window.__rattle.layoutXray(${vp.width}, ${vp.height})`)
            .catch(() => null);
          const assets =
            vi === 0
              ? await browser!
                  .evaluate<{ brokenAssets: BrokenAssetHit[]; localhostLeaks: LocalhostLeakHit[] }>(
                    `window.__rattle.scanAssetsAndLocalhost(${JSON.stringify(isLocalhostUrl(routeUrl))})`,
                  )
                  .catch(() => ({ brokenAssets: [], localhostLeaks: [] }))
              : { brokenAssets: [], localhostLeaks: [] };
          const soft404 =
            checkSoft404OnFirst && vi === 0
              ? await browser!.evaluate<Soft404CheckResult>('window.__rattle.checkSoft404()').catch(() => null)
              : null;

          const hasVisualFinding = Boolean(
            xray &&
              (xray.overflows.length > 0 ||
                xray.clippedText.length > 0 ||
                xray.overlaps.length > 0 ||
                xray.modals.some((m) => m.trapped)),
          );
          let sweepShot: string | undefined;
          if (options.captureScreenshots && hasVisualFinding) {
            sweepShot = await browser!.captureScreenshot();
          }
          const screenshots: Record<string, string> = {};
          if (sweepShot && xray) {
            for (const ov of xray.overflows) {
              const kind: FindingKind = vp.width <= 480 ? 'MOBILE_OVERFLOW' : 'LAYOUT_OVERFLOW';
              screenshots[`${kind}::${ov.selector}`] = sweepShot;
            }
            for (const m of xray.modals.filter((x) => x.trapped)) {
              screenshots[`TRAPPED_MODAL::${m.selector}`] = sweepShot;
            }
          }

          traceLog.emit({
            type: 'ViewportSwept',
            ts: Date.now(),
            route: routeLabel,
            viewport: vp.name,
            width: vp.width,
            height: vp.height,
            overflows: xray?.overflows ?? [],
            textClips: xray?.clippedText ?? [],
            overlaps: xray?.overlaps ?? [],
            trappedModals: (xray?.modals ?? []).filter((m) => m.trapped),
            phantomTailwindZ: xray?.phantomZ ?? [],
            brokenAssets: assets.brokenAssets,
            localhostLeaks: assets.localhostLeaks,
            ...(soft404?.isSoft404 ? { soft404 } : {}),
            ...(Object.keys(screenshots).length > 0 ? { screenshots } : {}),
          });
        }
        activeVp = primaryVp;
        await browser!.setViewport(primaryVp.width, primaryVp.height);
        await browser!.evaluateStatement('window.scrollTo(0, 0)').catch(() => {});
      };

      await sweepViewports(true);

      // Idle noise sampling (defeats 60ms / 1Hz live clocks)
      await browser.evaluateStatement('window.__rattle && window.__rattle.beginIdleSample()').catch(() => {});
      await sleep(220);
      await browser.evaluate('window.__rattle && window.__rattle.endIdleSample()').catch(() => []);

      // Phase B: Causal Potemkin Click Prober
      const discoveredFormsEarly =
        (await browser.evaluate<DiscoveredForm[]>('window.__rattle.discoverForms()').catch(() => [])) ?? [];
      const formSubmitIds = new Set(
        discoveredFormsEarly.map((f) => f.submitRattleId).filter((id): id is string => Boolean(id)),
      );
      const formSubmitSelectors = new Set(
        discoveredFormsEarly.map((f) => f.submitSelector).filter((s): s is string => Boolean(s)),
      );

      let discoveryBatchSeq = 0;
      let routeControlsDiscovered = 0;
      let routeClicksExecuted = 0;
      let routeFormsFuzzed = 0;
      let routeBlockedCount = 0;

      const controlStatus = new Map<DiscoveredControl, { status: ControlDispositionStatus; reason: string }>();
      const deferredById = new Map<string, DiscoveredControl[]>();
      const deferredBySel = new Map<string, DiscoveredControl[]>();
      const seenKeys = new Set<string>();
      const seenRattleIds = new Set<string>();
      const disabledByKey = new Map<string, DiscoveredControl>();
      const hoverTriggerMap = new Map<DiscoveredControl, HoverTriggerInfo & { emulated?: boolean }>();
      const postCandidates: DiscoveredControl[] = [];
      const clickedMutatingIds = new Set<string>();

      const controlKeyOf = (c: DiscoveredControl) => `${c.source.selector}::${c.tagName}::${c.role}`;
      const labelOf = (c: DiscoveredControl) => c.text || c.ariaLabel || c.source.selector;

      const emitSkip = (c: DiscoveredControl, reason: string) => {
        controlStatus.set(c, { status: 'intentional-skip', reason });
        traceLog.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: routeLabel,
          viewport: activeVp.name,
          selector: c.source.selector,
          text: labelOf(c),
          tag: c.tagName,
          disposition: 'intentional-skip',
          reason,
        });
      };

      const classifyControl = (control: DiscoveredControl): boolean => {
        const key = controlKeyOf(control);
        if (seenKeys.has(key)) {
          const prevDis = disabledByKey.get(key);
          if (prevDis && !control.disabled && !control.ariaDisabled) {
            disabledByKey.delete(key);
            controlStatus.delete(prevDis);
            seenKeys.delete(key);
            seenRattleIds.delete(prevDis.rattleId);
          } else {
            return false;
          }
        }
        if (seenRattleIds.has(control.rattleId)) return false;

        if (seenKeys.size >= MAX_CONTROLS) {
          seenKeys.add(key);
          seenRattleIds.add(control.rattleId);
          routeControlsDiscovered += 1;
          traceLog.emit({
            type: 'ControlDiscovered',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: control.source.selector,
            text: labelOf(control),
            tag: control.tagName,
          });
          controlStatus.set(control, {
            status: 'unattempted',
            reason: `exceeded control cap (${MAX_CONTROLS})`,
          });
          return false;
        }

        seenKeys.add(key);
        seenRattleIds.add(control.rattleId);
        routeControlsDiscovered += 1;
        traceLog.emit({
          type: 'ControlDiscovered',
          ts: Date.now(),
          route: routeLabel,
          viewport: activeVp.name,
          selector: control.source.selector,
          text: labelOf(control),
          tag: control.tagName,
          ...(control.role ? { role: control.role } : {}),
          ...(control.href ? { href: browser!.toTargetUrl(control.href) } : {}),
        });

        if (
          control.isSubmit &&
          (formSubmitIds.has(control.rattleId) || formSubmitSelectors.has(control.source.selector))
        ) {
          controlStatus.set(control, { status: 'deferred', reason: 'form fuzz phase' });
          traceLog.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: control.source.selector,
            text: labelOf(control),
            tag: control.tagName,
            disposition: 'deferred',
            reason: 'form fuzz phase',
          });
          const g1 = deferredById.get(control.rattleId) ?? [];
          g1.push(control);
          deferredById.set(control.rattleId, g1);
          const g2 = deferredBySel.get(control.source.selector) ?? [];
          g2.push(control);
          deferredBySel.set(control.source.selector, g2);
          return false;
        }

        if (control.disabled || control.ariaDisabled) {
          disabledByKey.set(key, control);
          emitSkip(control, 'disabled');
          return false;
        }

        if (
          (control.role === 'tab' && control.ariaSelected === 'true') ||
          (control.type === 'radio' && control.checked)
        ) {
          emitSkip(control, 'already selected');
          return false;
        }

        const targetHref = control.href ? browser!.toTargetUrl(control.href) : '';
        if (control.tagName === 'a' && isCurrentPageNavLink(targetHref, routeUrl, control.ariaCurrent)) {
          emitSkip(control, 'current-page navigation');
          return false;
        }
        if (control.tagName === 'a' && targetHref && !isWithinAllowedOrigin(targetHref, targetOrigin)) {
          traceLog.emit({
            type: 'GuardSkipped',
            ts: Date.now(),
            route: routeLabel,
            selector: control.source.selector,
            text: control.text || targetHref,
            reason: `External origin blocked by origin lock (${targetHref})`,
            matchedRule: 'origin-lock',
            category: 'external-origin',
          });
          emitSkip(control, 'external-origin safety guard');
          return false;
        }

        if (!options.allowDestructive) {
          const guard = checkDestructiveControl({
            text: control.text,
            ariaLabel: control.ariaLabel,
            ariaLabelledByText: control.ariaLabelledByText,
            childIconText: control.childIconText,
            title: control.title,
            id: control.id,
            name: control.name,
            href: targetHref,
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
            traceLog.emit({
              type: 'GuardSkipped',
              ts: Date.now(),
              route: routeLabel,
              selector: control.source.selector,
              text: labelOf(control),
              reason: guard.reason ?? 'Matched destructive guard',
              matchedRule: guard.matchedRule ?? 'destructive',
              category: 'destructive',
            });
            emitSkip(control, 'destructive safety guard');
            return false;
          }
        }

        controlStatus.set(control, { status: 'unattempted', reason: 'click phase deadline' });
        return true;
      };

      const getAsyncStatus = async (): Promise<AsyncTrackerSnapshot> =>
        (await browser!
          .evaluate<AsyncTrackerSnapshot>('window.__rattle.getAsyncStatus()')
          .catch(() => null)) ?? {
          pendingTimers: 0,
          initialPendingTimers: 0,
          pendingFetches: 0,
          pendingXhrs: 0,
          pendingRafs: 0,
          totalPending: 0,
          lastScheduledAt: 0,
        };

      const probeControl = async (control: DiscoveredControl): Promise<{ navigated: boolean }> => {
        if (controlStatus.get(control)?.status !== 'unattempted') return { navigated: false };
        const clickStartTs = Date.now();
        const label = labelOf(control);

        const hoverTrigger = hoverTriggerMap.get(control);
        const activateHoverTrigger = async (): Promise<void> => {
          if (!hoverTrigger) return;
          const trigRect = await browser!
            .evaluate<{ cx: number; cy: number } | null>(
              `window.__rattle.focusHoverTrigger(${JSON.stringify(hoverTrigger.hoverId)}, ${JSON.stringify(hoverTrigger.hasTabIndex)})`,
            )
            .catch(() => null);
          if (hoverTrigger.emulated) {
            await browser!
              .evaluate<boolean>(`window.__rattle.emulateHoverTrigger(${JSON.stringify(hoverTrigger.hoverId)})`)
              .catch(() => false);
          }
          if (trigRect) {
            await browser!.moveMouse(trigRect.cx, trigRect.cy);
            await sleep(70);
          }
        };
        if (hoverTrigger) {
          await activateHoverTrigger();
        }

        const inspectArg = hoverTrigger
          ? JSON.stringify({ fallbackSelector: control.source.selector, skipScrollIntoView: true })
          : JSON.stringify(control.source.selector);
        let preInspect = await browser!
          .evaluate<LivePreClickInspection | null>(
            `window.__rattle.livePreClickInspect(${JSON.stringify(control.rattleId)}, ${inspectArg})`,
          )
          .catch(() => null);
        if (!preInspect && hoverTrigger) {
          hoverTrigger.emulated = true;
          await activateHoverTrigger();
          preInspect = await browser!
            .evaluate<LivePreClickInspection | null>(
              `window.__rattle.livePreClickInspect(${JSON.stringify(control.rattleId)}, ${inspectArg})`,
            )
            .catch(() => null);
        }

        if (!preInspect) {
          controlStatus.set(control, { status: 'unavailable', reason: 'no live click rectangle' });
          routeBlockedCount += 1;
          traceLog.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'unavailable',
            reason: 'no live click rectangle',
          });
          return { navigated: false };
        }

        if (preInspect.hit) {
          controlStatus.set(control, { status: 'blocked', reason: 'occluded at click point' });
          routeBlockedCount += 1;
          traceLog.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'blocked',
            reason: 'occluded at click point',
            blockedBy: preInspect.hit.selector,
          });
          return { navigated: false };
        }

        const precond = await browser!
          .evaluate<PreconditionResult>(
            `window.__rattle.applyPrecondition(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
          )
          .catch(() => ({ applied: null as PreconditionResult['applied'] }));

        let rect = preInspect.rect;
        if (precond?.applied === 'scroll-down') {
          await sleep(40);
          const refreshed = await browser!
            .evaluate<LivePreClickInspection | null>(
              `window.__rattle.livePreClickInspect(${JSON.stringify(control.rattleId)}, ${JSON.stringify({ fallbackSelector: control.source.selector, skipScrollIntoView: true })})`,
            )
            .catch(() => null);
          if (refreshed?.rect) rect = refreshed.rect;
        }

        const exIdxBefore = browser!.exceptions.length;
        const dlgIdxBefore = browser!.dialogs.length;
        const respIdxBefore = browser!.responses.length;
        const proxyEvBefore = proxy!.getEvents().length;
        const hrefBefore = await browser!.evaluate<string>('location.href').catch(() => browser!.toBrowserUrl(routeUrl));

        await browser!
          .evaluateStatement(
            `window.__rattle.beginWindow(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
          )
          .catch(() => {});

        const clickDispatchedAt = Date.now();
        await browser!.clickAt(rect.cx, rect.cy);
        routeClicksExecuted += 1;

        await sleep(100);
        syncProxyResponses();
        await drainTelemetryEvents(routeLabel, activeVp.name);

        let probe = await browser!
          .evaluate<ClickProbeResult>('window.__rattle.checkWindow()')
          .catch(() => null);
        const hrefAfterQuick = await browser!.evaluate<string>('location.href').catch(() => '');

        // Full-page navigation detected (either runtime disappeared on Safari or preload script
        // remounted a fresh runtime on a new document URL on Firefox BiDi).
        if (!probe || (Boolean(hrefAfterQuick) && hrefAfterQuick.split('#')[0] !== hrefBefore.split('#')[0])) {
          const waitNavUntil = Date.now() + 450;
          syncProxyResponses();
          let navResp = browser!.responses
            .slice(respIdxBefore)
            .find((r) => r.method === 'GET' && r.status >= 400);
          while (
            !navResp &&
            Date.now() < waitNavUntil &&
            !browser!.responses
              .slice(respIdxBefore)
              .some((r) => r.method === 'GET' && r.contentType.includes('text/html'))
          ) {
            await sleep(40);
            syncProxyResponses();
            navResp = browser!.responses
              .slice(respIdxBefore)
              .find((r) => r.method === 'GET' && r.status >= 400);
          }
          const newHrefRaw =
            (await browser!.evaluate<string>('location.href').catch(() => '')) || hrefAfterQuick;
          const destTargetUrl = browser!.toTargetUrl(newHrefRaw || control.href || routeUrl);
          let soft404Dest: Soft404CheckResult | null = null;
          if (!navResp) {
            soft404Dest = await browser!
              .evaluate<Soft404CheckResult>('window.__rattle ? window.__rattle.checkSoft404() : null')
              .catch(() => null);
          }
          let navShot: string | undefined;
          if (options.captureScreenshots && (navResp || soft404Dest?.isSoft404)) {
            navShot = await browser!.captureScreenshot();
          }
          controlStatus.set(control, {
            status: 'clicked',
            reason: navResp ? `broken link HTTP ${navResp.status}` : 'navigated cleanly',
          });
          traceLog.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: control.source.selector,
            text: label,
            tag: control.tagName,
            disposition: 'clicked',
            reason: navResp ? `broken link HTTP ${navResp.status}` : 'navigated cleanly',
            sourceLocation: control.source,
            navigated: true,
            navUrl: destTargetUrl,
            ...(navResp ? { navStatus: navResp.status } : {}),
            ...(soft404Dest?.isSoft404 ? { soft404Dest } : {}),
            ...(navShot ? { screenshot: navShot } : {}),
            elapsedMs: Date.now() - clickStartTs,
          });
          await browser!.navigate(routeUrl);
          return { navigated: true };
        }

        const hasImmediateEffect = (p: ClickProbeResult): boolean =>
          Boolean(
            p.persistentDomChanged ||
              (p.visualDelta && !p.transientSelfOnly) ||
              p.inputValuesChanged ||
              p.popoverStateChanged ||
              p.detailsOrAriaChanged ||
              p.canvasChanged ||
              p.urlChanged ||
              p.meaningfulHashChanged ||
              p.historyCalls > 0 ||
              p.scrollDelta > 8 ||
              p.focusShiftedToOther ||
              p.windowOpenCalls > 0 ||
              p.storageWrites > 0 ||
              p.clipboardWrites > 0 ||
              p.downloadTriggered ||
              p.dialogs.length > 0 ||
              p.pageNetworkCalls.some((c) => !isAnalyticsOrTelemetryEndpoint(c.url)) ||
              browser!.dialogs.length > dlgIdxBefore ||
              browser!.exceptions.length > exIdxBefore ||
              proxy!.getEvents().slice(proxyEvBefore).some((e) => e.disposition !== undefined),
          );

        if (!hasImmediateEffect(probe)) {
          const asyncSt = await getAsyncStatus();
          const hasFreshAsync =
            asyncSt.totalPending > 0 && asyncSt.lastScheduledAt >= clickDispatchedAt - 50;
          if (hasFreshAsync) {
            const waitUntil = Math.min(clickDeadline, Date.now() + 3_500);
            while (Date.now() < waitUntil) {
              throwIfTimedOut();
              await sleep(60);
              const nextProbe = await browser!
                .evaluate<ClickProbeResult>('window.__rattle.checkWindow()')
                .catch(() => null);
              if (!nextProbe) break;
              probe = nextProbe;
              if (hasImmediateEffect(probe)) break;
              const st = await getAsyncStatus();
              if (st.totalPending === 0) {
                await sleep(50);
                const finalP = await browser!
                  .evaluate<ClickProbeResult>('window.__rattle.checkWindow()')
                  .catch(() => null);
                if (finalP) probe = finalP;
                break;
              }
            }
          }
        }

        let finalProbe =
          (await browser!.evaluate<ClickProbeResult>('window.__rattle.endWindow()').catch(() => null)) ?? probe;

        // If a pre-existing load-time timer fired during this click window on a control with no real
        // handler, re-probe once so coincidental lazy DOM renders never mask a dead button.
        if (
          finalProbe.preExistingTimerRan &&
          finalProbe.hasFrameworkHandler !== 'real' &&
          !finalProbe.urlChanged &&
          finalProbe.pageNetworkCalls.length === 0
        ) {
          await sleep(60);
          await browser!
            .evaluateStatement(
              `window.__rattle.beginWindow(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
            )
            .catch(() => {});
          await browser!.clickAt(rect.cx, rect.cy);
          await sleep(140);
          const retryProbe = await browser!
            .evaluate<ClickProbeResult>('window.__rattle.endWindow()')
            .catch(() => null);
          if (retryProbe) {
            finalProbe = retryProbe;
          }
        }
        syncProxyResponses();
        await drainTelemetryEvents(routeLabel, activeVp.name);

        // If the click kicked off an in-flight fetch/XHR, wait briefly for its HTTP
        // response to land so 4xx/5xx swallowed-error checks never race slow responses.
        const netSt = await getAsyncStatus();
        if (netSt.pendingFetches > 0 || netSt.pendingXhrs > 0) {
          const netWaitUntil = Math.min(clickDeadline, Date.now() + 1_200);
          while (Date.now() < netWaitUntil) {
            await sleep(40);
            syncProxyResponses();
            const curNet = await getAsyncStatus();
            if (curNet.pendingFetches === 0 && curNet.pendingXhrs === 0) break;
          }
          syncProxyResponses();
          await drainTelemetryEvents(routeLabel, activeVp.name);
        }

        const newExs = browser!.exceptions.slice(exIdxBefore);
        consumedExIdx = browser!.exceptions.length;
        for (const ex of newExs) {
          traceLog.emit({
            type: 'RuntimeExceptionObserved',
            ts: ex.ts,
            route: routeLabel,
            viewport: activeVp.name,
            message: ex.message,
            ...(ex.stack ? { stack: ex.stack } : {}),
            sourceLocation: control.source,
            selector: control.source.selector,
            duringAction: `clicking "${label}"`,
          });
        }

        // Check swallowed 4xx/5xx API errors (ignore synthetic 403s emitted by our own write-safe guard proxy)
        const clickResps = browser!.responses.slice(respIdxBefore);
        const proxySlice = proxy!.getEvents().slice(proxyEvBefore);
        const heldGuardKeys = new Set(
          proxySlice
            .filter((e) => e.disposition === 'held' || e.category === 'write-held' || e.category === 'destructive')
            .map((e) => `${e.method.toUpperCase()} ${browser!.toTargetUrl(e.url)}`),
        );
        const failedApi = clickResps.find(
          (r) =>
            r.status >= 400 &&
            !isAnalyticsOrTelemetryEndpoint(r.url) &&
            !r.contentType.includes('text/html') &&
            !(r.status === 403 && heldGuardKeys.has(`${r.method.toUpperCase()} ${browser!.toTargetUrl(r.url)}`)),
        );
        if (failedApi) {
          await sleep(320);
          const bodyAfter = await browser!
            .evaluate<string>('window.__rattle.getBodyTextSnapshot()')
            .catch(() => '');
          if (!ERROR_UI_REGEX.test(bodyAfter)) {
            traceLog.emit({
              type: 'SwallowedHttpErrorObserved',
              ts: Date.now(),
              route: routeLabel,
              viewport: activeVp.name,
              method: failedApi.method,
              url: failedApi.url,
              status: failedApi.status,
              selector: control.source.selector,
              text: label,
              sourceLocation: control.source,
            });
          }
        }

        // Track mutating candidates for Phase D rapid double-click
        const writeBlocked = proxySlice.some(
          (e) => e.disposition === 'held' || e.disposition === 'stubbed-200' || e.category === 'write-held',
        );
        const triggeredMutation = proxySlice.some(
          (e) =>
            (e.disposition === 'held' || e.disposition === 'stubbed-200' || e.disposition === 'allowed') &&
            !isAnalyticsOrTelemetryEndpoint(e.url),
        );
        if (triggeredMutation && !clickedMutatingIds.has(control.rattleId)) {
          clickedMutatingIds.add(control.rattleId);
          postCandidates.push(control);
        }

        const allDialogs = [...finalProbe.dialogs, ...browser!.dialogs.slice(dlgIdxBefore)];
        const realNet =
          finalProbe.pageNetworkCalls.filter((c) => !isAnalyticsOrTelemetryEndpoint(c.url)).length +
          clickResps.filter((r) => !isAnalyticsOrTelemetryEndpoint(r.url)).length;
        const rawHref = (control.href || '').trim();
        const isRawStub = control.tagName === 'a' && (rawHref === '#' || /^javascript:/i.test(rawHref));

        const domChanged = Boolean(
          finalProbe.persistentDomChanged ||
            (finalProbe.visualDelta && !finalProbe.transientSelfOnly) ||
            finalProbe.inputValuesChanged ||
            finalProbe.popoverStateChanged ||
            finalProbe.detailsOrAriaChanged ||
            finalProbe.canvasChanged ||
            finalProbe.meaningfulHashChanged ||
            finalProbe.historyCalls > 0 ||
            (finalProbe.scrollDelta > 8 && !isRawStub) ||
            finalProbe.focusShiftedToOther ||
            finalProbe.windowOpenCalls > 0 ||
            finalProbe.storageWrites > 0 ||
            finalProbe.clipboardWrites > 0 ||
            finalProbe.downloadTriggered ||
            newExs.length > 0,
        );
        const navigated = finalProbe.urlChanged || (finalProbe.newHref && finalProbe.newHref.split('#')[0] !== hrefBefore.split('#')[0]);
        const hasEffect = domChanged || realNet > 0 || navigated || writeBlocked;

        let delayedNavStatus: number | undefined;
        let delayedSoft404: Soft404CheckResult | null = null;
        if (navigated) {
          const delayedNavResp = clickResps.find((r) => r.method === 'GET' && r.status >= 400);
          if (delayedNavResp) {
            delayedNavStatus = delayedNavResp.status;
          } else {
            delayedSoft404 = await browser!
              .evaluate<Soft404CheckResult>('window.__rattle ? window.__rattle.checkSoft404() : null')
              .catch(() => null);
          }
        }

        let disposition: ControlDispositionStatus = 'clicked';
        let reason =
          delayedNavStatus !== undefined
            ? `broken link HTTP ${delayedNavStatus}`
            : 'WebDriver click dispatched';
        let alertStubMessage: string | undefined;
        let consoleStubMessage: string | undefined;
        let handlerKind: 'none' | 'empty' | 'real' | undefined;
        let keyboardInaccessible = false;
        let keyboardReason: string | undefined;
        let screenshot: string | undefined;
        if (options.captureScreenshots && (delayedNavStatus !== undefined || delayedSoft404?.isSoft404)) {
          screenshot = await browser!.captureScreenshot();
        }

        if (allDialogs.length > 0) {
          const stubDlg = allDialogs.find((d) => ALERT_STUB_REGEX.test(d.message));
          const alertDlg = allDialogs.find((d) => d.type === 'alert');
          const flagged = stubDlg ?? (!hasEffect ? alertDlg : undefined);
          if (flagged) {
            alertStubMessage = flagged.message;
            reason = `stub ${flagged.type}()`;
            if (options.captureScreenshots) screenshot = await browser!.captureScreenshot();
          }
        } else if (!hasEffect) {
          const stubConsole = finalProbe.consoleCalls.find((c) => CONSOLE_STUB_REGEX.test(c.text));
          if (stubConsole) {
            consoleStubMessage = stubConsole.text;
            reason = 'console-only TODO stub';
            if (options.captureScreenshots) screenshot = await browser!.captureScreenshot();
          } else if (isRawStub) {
            handlerKind = 'none';
            reason = 'dead placeholder anchor';
            if (options.captureScreenshots) screenshot = await browser!.captureScreenshot();
          } else {
            handlerKind = finalProbe.hasFrameworkHandler;
            if (handlerKind === 'real') {
              disposition = 'unsure';
              reason = 'handler ran with no visible state change in current page state';
            } else {
              reason = 'no observable effect';
              if (options.captureScreenshots) screenshot = await browser!.captureScreenshot();
            }
          }
        } else if (hasEffect && !navigated) {
          const kba = await browser!
            .evaluate<KeyboardA11yInspection>(
              `window.__rattle.inspectKeyboardA11y(${JSON.stringify(control.rattleId)}, ${JSON.stringify(control.source.selector)})`,
            )
            .catch(() => null);
          if (kba?.nonSemantic) {
            if (!kba.focusable) {
              keyboardInaccessible = true;
              keyboardReason = `tabIndex=${kba.tabIndex} (missing tabindex="0" or semantic <button>/<a>)`;
            } else if (!kba.hasInlineKeyHandler) {
              const directKey = await browser!
                .evaluate<'none' | 'empty' | 'real'>(
                  `window.__rattle.inspectRegisteredHandlerByAttr('data-vodr-rattle-id', ${JSON.stringify(control.rattleId)}, ['keydown','keyup','keypress'], ${JSON.stringify(control.source.selector)})`,
                )
                .catch(() => 'none');
              if (directKey !== 'real') {
                keyboardInaccessible = true;
                keyboardReason = `has tabindex="${kba.tabIndex}" but lacks keydown/keyup/keypress handler`;
              }
            }
          }
        }

        controlStatus.set(control, { status: disposition, reason });
        traceLog.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: routeLabel,
          viewport: activeVp.name,
          selector: control.source.selector,
          text: label,
          tag: control.tagName,
          disposition,
          reason,
          sourceLocation: control.source,
          ...(screenshot ? { screenshot } : {}),
          ...(handlerKind ? { handlerKind } : {}),
          domChanged: domChanged || (allDialogs.length > 0 && !alertStubMessage),
          networkChanged: realNet > 0,
          navigated: Boolean(navigated),
          ...(navigated ? { navUrl: browser!.toTargetUrl(finalProbe.newHref || routeUrl) } : {}),
          ...(delayedNavStatus !== undefined ? { navStatus: delayedNavStatus } : {}),
          ...(delayedSoft404?.isSoft404 ? { soft404Dest: delayedSoft404 } : {}),
          ...(alertStubMessage !== undefined ? { alertStubMessage } : {}),
          ...(consoleStubMessage !== undefined ? { consoleStubMessage } : {}),
          writeBlocked,
          ...(keyboardInaccessible ? { keyboardInaccessible: true, keyboardReason } : {}),
          elapsedMs: Date.now() - clickStartTs,
        });

        // Probe newly opened dialogs/modals and dismiss
        const modalsNow =
          (await browser!.evaluate<ModalXrayHit[]>('window.__rattle.modalXray()').catch(() => [])) ?? [];
        if (modalsNow.length > 0) {
          const dialogControls =
            (await browser!
              .evaluate<DiscoveredControl[]>(
                `window.__rattle.discoverControls(${JSON.stringify({ insideDialogOnly: true, batchId: ++discoveryBatchSeq })})`,
              )
              .catch(() => [])) ?? [];
          for (const dc of dialogControls) {
            if (Date.now() > clickDeadline) break;
            if (classifyControl(dc)) {
              await probeControl(dc);
            }
          }
          await browser!.pressKey('Escape').catch(() => {});
          await sleep(100);
        }

        if (navigated) {
          await browser!.navigate(routeUrl);
          return { navigated: true };
        }
        return { navigated: false };
      };

      const runQueue = async (initial: DiscoveredControl[]) => {
        const queue: DiscoveredControl[] = [];
        for (const c of prng.shuffle(initial)) {
          if (classifyControl(c)) queue.push(c);
        }
        while (queue.length > 0) {
          if (Date.now() > clickDeadline) break;
          const control = queue.shift()!;
          const { navigated } = await probeControl(control);
          if (!navigated && Date.now() <= clickDeadline) {
            const fresh =
              (await browser!
                .evaluate<DiscoveredControl[]>(
                  `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
                )
                .catch(() => [])) ?? [];
            const added: DiscoveredControl[] = [];
            for (const cand of prng.shuffle(fresh)) {
              if (classifyControl(cand)) added.push(cand);
            }
            if (added.length > 0) queue.unshift(...added);
          }
        }
      };

      const primaryControls =
        (await browser
          .evaluate<DiscoveredControl[]>(
            `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
          )
          .catch(() => [])) ?? [];
      await runQueue(primaryControls);

      // Late-rendering UI pass (lazy-2500ms / lazy-5000ms)
      if (Date.now() < clickDeadline - 1_200) {
        const st = await getAsyncStatus();
        const pendingLoad =
          (st.initialPendingTimers ?? 0) > 0 || st.pendingFetches > 0 || st.pendingXhrs > 0;
        const hasLoading = pendingLoad
          ? true
          : Boolean(await browser.evaluate<boolean>('window.__rattle.hasVisibleLoadingIndicator()').catch(() => false));
        if (pendingLoad || hasLoading) {
          const waitUntil = Math.min(clickDeadline - 1_000, Date.now() + 6_500);
          while (Date.now() < waitUntil) {
            throwIfTimedOut();
            await sleep(160);
            const fresh =
              (await browser
                .evaluate<DiscoveredControl[]>(
                  `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
                )
                .catch(() => [])) ?? [];
            const unseen = fresh.filter((c) => !seenKeys.has(controlKeyOf(c)));
            if (unseen.length > 0) {
              await runQueue(unseen);
              break;
            }
            const cur = await getAsyncStatus();
            const stillLoading = Boolean(
              await browser.evaluate<boolean>('window.__rattle.hasVisibleLoadingIndicator()').catch(() => false),
            );
            if ((cur.initialPendingTimers ?? 0) === 0 && cur.pendingFetches === 0 && cur.pendingXhrs === 0 && !stillLoading) {
              break;
            }
          }
        }
      }

      // CSS :hover / :focus-within menus pass
      if (Date.now() < clickDeadline) {
        const triggers =
          (await browser
            .evaluate<HoverTriggerInfo[]>('window.__rattle.discoverHoverTriggers()')
            .catch(() => [])) ?? [];
        for (const trig of triggers.slice(0, 10)) {
          if (Date.now() > clickDeadline) break;
          let emulated = false;
          try {
            const tRect = await browser
              .evaluate<{ cx: number; cy: number } | null>(
                `window.__rattle.focusHoverTrigger(${JSON.stringify(trig.hoverId)}, ${JSON.stringify(trig.hasTabIndex)})`,
              )
              .catch(() => null);
            if (!tRect) continue;
            await browser.moveMouse(tRect.cx, tRect.cy);
            await sleep(80);
            let fresh =
              (await browser
                .evaluate<DiscoveredControl[]>(
                  `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
                )
                .catch(() => [])) ?? [];
            let revealed = fresh.filter((c) => !seenKeys.has(controlKeyOf(c)));
            // Fallback for unfocused desktop browser windows (notably macOS Safari in background)
            // where WebKit suppresses CSS :hover and :focus-within despite real pointerMove + focus().
            if (revealed.length === 0) {
              const hasWinFocus = await browser.evaluate<boolean>('document.hasFocus()').catch(() => true);
              if (!hasWinFocus) {
                emulated = Boolean(
                  await browser
                    .evaluate<boolean>(`window.__rattle.emulateHoverTrigger(${JSON.stringify(trig.hoverId)})`)
                    .catch(() => false),
                );
                if (emulated) {
                  await sleep(40);
                  fresh =
                    (await browser
                      .evaluate<DiscoveredControl[]>(
                        `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
                      )
                      .catch(() => [])) ?? [];
                  revealed = fresh.filter((c) => !seenKeys.has(controlKeyOf(c)));
                }
              }
            }
            if (revealed.length > 0) {
              const trigEntry = { ...trig, emulated };
              for (const item of revealed) hoverTriggerMap.set(item, trigEntry);
              await runQueue(revealed);
            }
          } finally {
            if (emulated) {
              await browser.evaluateStatement('window.__rattle && window.__rattle.clearEmulatedHoverTrigger()').catch(() => {});
            }
            await browser.moveMouse(1, 1).catch(() => {});
            await browser
              .evaluateStatement('if (document.activeElement && document.activeElement.blur) document.activeElement.blur()')
              .catch(() => {});
          }
        }
      }

      // Same-origin <iframe> controls pass
      if (Date.now() < clickDeadline) {
        const iframeControls =
          (await browser
            .evaluate<SameOriginIframeControl[]>('window.__rattle.discoverSameOriginIframeControls()')
            .catch(() => [])) ?? [];
        for (const ic of iframeControls) {
          if (Date.now() > clickDeadline) break;
          const label = ic.text || ic.ariaLabel || ic.selector;
          routeControlsDiscovered += 1;
          traceLog.emit({
            type: 'ControlDiscovered',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: ic.selector,
            text: label,
            tag: ic.tagName,
          });
          if (ic.disabled || ic.ariaDisabled) {
            traceLog.emit({
              type: 'ControlEvaluated',
              ts: Date.now(),
              route: routeLabel,
              viewport: activeVp.name,
              selector: ic.selector,
              text: label,
              tag: ic.tagName,
              disposition: 'intentional-skip',
              reason: 'disabled',
            });
            continue;
          }
          if (!options.allowDestructive && checkDestructiveControl({ text: ic.text, ariaLabel: ic.ariaLabel, title: ic.title, id: ic.id }).blocked) {
            traceLog.emit({
              type: 'ControlEvaluated',
              ts: Date.now(),
              route: routeLabel,
              viewport: activeVp.name,
              selector: ic.selector,
              text: label,
              tag: ic.tagName,
              disposition: 'intentional-skip',
              reason: 'destructive safety guard',
            });
            continue;
          }
          const liveRect = await browser
            .evaluate<(BoundingBox & { cx: number; cy: number }) | null>(
              `window.__rattle.scrollAndLocateIframeControl(${JSON.stringify(ic.iframeId)}, ${JSON.stringify(ic.rattleId)})`,
            )
            .catch(() => null);
          if (!liveRect) {
            routeBlockedCount += 1;
            traceLog.emit({
              type: 'ControlEvaluated',
              ts: Date.now(),
              route: routeLabel,
              viewport: activeVp.name,
              selector: ic.selector,
              text: label,
              tag: ic.tagName,
              disposition: 'unavailable',
              reason: 'iframe control unavailable',
            });
            continue;
          }
          const respBefore = browser.responses.length;
          const proxyBefore = proxy.getEvents().length;
          await browser
            .evaluate(
              `window.__rattle.beginIframeClickProbe(${JSON.stringify(ic.iframeId)}, ${JSON.stringify(ic.rattleId)})`,
            )
            .catch(() => false);
          await browser.clickAt(liveRect.cx, liveRect.cy);
          routeClicksExecuted += 1;
          await sleep(160);
          syncProxyResponses();
          const res =
            (await browser.evaluate<IframeClickProbeResult>('window.__rattle.endIframeClickProbe()').catch(() => null)) ?? {
              domChanged: false,
              urlChanged: false,
              newHref: '',
              oldHref: '',
              mutations: 0,
              hasHandler: ic.hasInlineOrFrameworkHandler,
            };
          const writeBlocked = proxy.getEvents().slice(proxyBefore).some((e) => e.disposition !== undefined);
          const net = browser.responses.slice(respBefore).filter((r) => !isAnalyticsOrTelemetryEndpoint(r.url)).length > 0;
          const hasEffect = res.domChanged || res.urlChanged || net || writeBlocked;
          const disp: ControlDispositionStatus = !hasEffect && res.hasHandler === 'real' ? 'unsure' : 'clicked';
          traceLog.emit({
            type: 'ControlEvaluated',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: ic.selector,
            text: label,
            tag: ic.tagName,
            disposition: disp,
            reason: hasEffect
              ? 'WebDriver click dispatched in same-origin iframe'
              : disp === 'unsure'
                ? 'handler ran with no visible state change in current page state'
                : 'no observable effect in same-origin iframe',
            sourceLocation: ic.source,
            handlerKind: hasEffect ? undefined : res.hasHandler,
            domChanged: res.domChanged,
            networkChanged: net,
            navigated: res.urlChanged,
            writeBlocked,
          });
        }
      }

      // Mobile-only controls pass (375px)
      const mobileVp = viewports.find((vp) => vp.width <= 480 && vp.width !== primaryVp.width);
      if (mobileVp && Date.now() < clickDeadline) {
        activeVp = mobileVp;
        await browser.setViewport(mobileVp.width, mobileVp.height);
        await sleep(120);
        const mobileRaw =
          (await browser
            .evaluate<DiscoveredControl[]>(
              `window.__rattle.discoverControls(${JSON.stringify({ batchId: ++discoveryBatchSeq })})`,
            )
            .catch(() => [])) ?? [];
        const mobileOnly = mobileRaw.filter((c) => !seenKeys.has(controlKeyOf(c)));
        if (mobileOnly.length > 0) {
          await runQueue(mobileOnly);
        }
        activeVp = primaryVp;
        await browser.setViewport(primaryVp.width, primaryVp.height);
      }

      // Emit unattempted controls (deadline or MAX_CONTROLS overflow)
      for (const [control, st] of controlStatus.entries()) {
        if (st.status !== 'unattempted') continue;
        routeBlockedCount += 1;
        traceLog.emit({
          type: 'ControlEvaluated',
          ts: Date.now(),
          route: routeLabel,
          viewport: activeVp.name,
          selector: control.source.selector,
          text: labelOf(control),
          tag: control.tagName,
          disposition: 'unattempted',
          reason: st.reason,
        });
      }

      // Phase C: Hostile Form Fuzzer + Dead-Form Valid-Submit Liveness Probe
      const forms =
        (await browser.evaluate<DiscoveredForm[]>('window.__rattle.discoverForms()').catch(() => [])) ?? [];
      for (const form of forms) {
        if (Date.now() > fuzzDeadline) break;
        if (
          !options.allowDestructive &&
          checkDestructiveControl({
            text: form.submitText,
            ariaLabel: form.submitAriaLabel || form.ariaLabel,
            formAction: form.action,
            formMethod: form.method,
            formId: form.id,
          }).blocked
        ) {
          continue;
        }

        const payloads =
          options.persona === 'gremlin' ? [...HOSTILE_PAYLOADS, ...GREMLIN_EXTRA_PAYLOADS] : HOSTILE_PAYLOADS;
        let payloadsRun = 0;
        let formHadEffect = false;
        let formCrashMsg: string | undefined;

        for (const payload of payloads) {
          if (Date.now() > fuzzDeadline) break;
          const rect = await browser
            .evaluate<BoundingBox | null>(
              `window.__rattle.fillForm(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify(payload.value)}, ${JSON.stringify(payload.numericSafe)}, ${JSON.stringify(form.selector)})`,
            )
            .catch(() => null);
          if (!rect) break;

          const exBefore = browser.exceptions.length;
          const respBefore = browser.responses.length;
          const proxyBefore = proxy.getEvents().length;
          const hrefBefore = await browser.evaluate<string>('location.href').catch(() => '');

          await browser
            .evaluateStatement(
              `window.__rattle.beginWindow(${JSON.stringify(form.submitRattleId ?? form.rattleFormId)}, ${JSON.stringify(form.submitSelector ?? form.selector)})`,
            )
            .catch(() => {});

          if (form.submitRattleId) {
            const sub = await browser
              .evaluate<LivePreClickInspection | null>(
                `window.__rattle.livePreClickInspect(${JSON.stringify(form.submitRattleId)}, ${JSON.stringify(form.submitSelector ?? '')})`,
              )
              .catch(() => null);
            if (!sub || sub.hit) break;
            await browser.clickAt(sub.rect.cx, sub.rect.cy);
            routeClicksExecuted += 1;
          } else {
            await browser.pressKey('Enter');
          }

          payloadsRun += 1;
          await sleep(220);
          syncProxyResponses();
          await drainTelemetryEvents(routeLabel, activeVp.name);
          const fProbe = await browser.evaluate<ClickProbeResult>('window.__rattle.endWindow()').catch(() => null);
          const newExs = browser.exceptions.slice(exBefore);
          consumedExIdx = browser.exceptions.length;
          if (newExs.length > 0 && formCrashMsg === undefined) {
            formCrashMsg = newExs[0]!.message;
          }
          const hrefAfter = await browser.evaluate<string>('location.href').catch(() => '');
          const navChanged = !fProbe || (hrefAfter && hrefAfter !== hrefBefore);
          if (
            navChanged ||
            newExs.length > 0 ||
            browser.responses.slice(respBefore).length > 0 ||
            proxy.getEvents().slice(proxyBefore).some((e) => e.disposition !== undefined) ||
            Boolean(fProbe && (fProbe.persistentDomChanged || fProbe.inputValuesChanged || fProbe.dialogs.length > 0))
          ) {
            formHadEffect = true;
          }
          if (navChanged) {
            await browser.navigate(routeUrl);
          }
        }

        // Valid-fill liveness probe if all hostile payloads had zero effect
        if (payloadsRun > 0 && !formHadEffect && formCrashMsg === undefined) {
          const validRect = await browser
            .evaluate<BoundingBox | null>(
              `window.__rattle.fillForm(${JSON.stringify(form.rattleFormId)}, ${JSON.stringify({ value: 'Rattle test', numericSafe: true, validFill: true, fallbackSelector: form.selector })})`,
            )
            .catch(() => null);
          if (validRect) {
            const exBefore = browser.exceptions.length;
            const respBefore = browser.responses.length;
            const proxyBefore = proxy.getEvents().length;
            await browser
              .evaluateStatement(
                `window.__rattle.beginWindow(${JSON.stringify(form.submitRattleId ?? form.rattleFormId)}, ${JSON.stringify(form.submitSelector ?? form.selector)})`,
              )
              .catch(() => {});
            if (form.submitRattleId) {
              const sub = await browser
                .evaluate<LivePreClickInspection | null>(
                  `window.__rattle.livePreClickInspect(${JSON.stringify(form.submitRattleId)}, ${JSON.stringify(form.submitSelector ?? '')})`,
                )
                .catch(() => null);
              if (sub && !sub.hit) await browser.clickAt(sub.rect.cx, sub.rect.cy);
            } else {
              await browser.pressKey('Enter');
            }
            await sleep(240);
            syncProxyResponses();
            const vProbe = await browser.evaluate<ClickProbeResult>('window.__rattle.endWindow()').catch(() => null);
            if (
              !vProbe ||
              browser.exceptions.length > exBefore ||
              browser.responses.slice(respBefore).length > 0 ||
              proxy.getEvents().slice(proxyBefore).some((e) => e.disposition !== undefined) ||
              vProbe.persistentDomChanged ||
              vProbe.inputValuesChanged ||
              vProbe.dialogs.length > 0
            ) {
              formHadEffect = true;
            }
            if (!vProbe) await browser.navigate(routeUrl);
          }
        }

        if (payloadsRun > 0 || formCrashMsg !== undefined) {
          routeFormsFuzzed += 1;
          traceLog.emit({
            type: 'FormEvaluated',
            ts: Date.now(),
            route: routeLabel,
            viewport: activeVp.name,
            selector: form.selector,
            text: form.submitText || form.selector,
            payloadsRun,
            crashed: formCrashMsg !== undefined,
            ...(formCrashMsg ? { errorMessage: formCrashMsg } : {}),
            sourceLocation: form.source,
          });

          const matched = new Set<DiscoveredControl>();
          if (form.submitRattleId) for (const c of deferredById.get(form.submitRattleId) ?? []) matched.add(c);
          if (form.submitSelector) for (const c of deferredBySel.get(form.submitSelector) ?? []) matched.add(c);

          if (formHadEffect || formCrashMsg !== undefined) {
            for (const c of matched) {
              controlStatus.set(c, { status: 'clicked', reason: 'form submit clicked during fuzz' });
              traceLog.emit({
                type: 'ControlEvaluated',
                ts: Date.now(),
                route: routeLabel,
                viewport: activeVp.name,
                selector: c.source.selector,
                text: labelOf(c),
                tag: c.tagName,
                disposition: 'clicked',
                reason: 'form submit clicked during fuzz',
                domChanged: true,
              });
            }
          } else {
            const formHandler = await browser
              .evaluate<'none' | 'empty' | 'real'>(
                `window.__rattle.inspectRegisteredHandlerByAttr('data-vodr-rattle-form', ${JSON.stringify(form.rattleFormId)}, ['submit'], ${JSON.stringify(form.selector)})`,
              )
              .catch(() => 'none');
            const isReal = formHandler === 'real';
            const shot = !isReal && options.captureScreenshots ? await browser.captureScreenshot() : undefined;
            const targets = matched.size > 0 ? Array.from(matched) : [];
            if (targets.length > 0) {
              for (const c of targets) {
                controlStatus.set(c, {
                  status: isReal ? 'unsure' : 'clicked',
                  reason: isReal ? 'form submit handler ran with no visible state change' : 'dead form submit produced no observable effect',
                });
                traceLog.emit({
                  type: 'ControlEvaluated',
                  ts: Date.now(),
                  route: routeLabel,
                  viewport: activeVp.name,
                  selector: c.source.selector,
                  text: labelOf(c),
                  tag: c.tagName,
                  disposition: isReal ? 'unsure' : 'clicked',
                  reason: isReal ? 'form submit handler ran with no visible state change' : 'dead form submit produced no observable effect',
                  sourceLocation: c.source,
                  ...(shot ? { screenshot: shot } : {}),
                  handlerKind: isReal ? 'real' : 'empty',
                  domChanged: false,
                  networkChanged: false,
                  navigated: false,
                  writeBlocked: false,
                });
              }
            } else {
              traceLog.emit({
                type: 'ControlEvaluated',
                ts: Date.now(),
                route: routeLabel,
                viewport: activeVp.name,
                selector: form.submitSelector || form.selector,
                text: form.submitText || form.selector,
                tag: form.submitSelector ? 'button' : 'form',
                disposition: isReal ? 'unsure' : 'clicked',
                reason: isReal ? 'form submit handler ran with no visible state change' : 'dead form submit produced no observable effect',
                sourceLocation: form.source,
                ...(shot ? { screenshot: shot } : {}),
                handlerKind: isReal ? 'real' : 'empty',
                domChanged: false,
                networkChanged: false,
                navigated: false,
                writeBlocked: false,
              });
            }
          }
        }
      }

      // Phase D: Rapid Double-Click Duplicate-Mutation check
      if (!options.skipDoubleClick && postCandidates.length > 0 && Date.now() < routeDeadline - 1_500) {
        for (const cand of postCandidates.slice(0, 6)) {
          if (Date.now() > routeDeadline - 1_000) break;
          const pre = await browser
            .evaluate<LivePreClickInspection | null>(
              `window.__rattle.livePreClickInspect(${JSON.stringify(cand.rattleId)}, ${JSON.stringify(cand.source.selector)})`,
            )
            .catch(() => null);
          if (!pre || pre.hit) continue;
          const pIdxBefore = proxy.getEvents().length;
          await browser.clickAt(pre.rect.cx, pre.rect.cy);
          await sleep(30);
          await browser.clickAt(pre.rect.cx, pre.rect.cy);
          await sleep(260);
          const muts = proxy
            .getEvents()
            .slice(pIdxBefore)
            .filter(
              (e) =>
                (e.disposition === 'held' || e.disposition === 'stubbed-200' || e.disposition === 'allowed') &&
                !isAnalyticsOrTelemetryEndpoint(e.url),
            );
          if (muts.length >= 2) {
            const first = muts[0]!;
            let mutPath = '/';
            try {
              mutPath = new URL(first.url).pathname || '/';
            } catch {
              // ignore
            }
            traceLog.emit({
              type: 'DoubleClickEvaluated',
              ts: Date.now(),
              route: routeLabel,
              viewport: activeVp.name,
              selector: cand.source.selector,
              text: labelOf(cand),
              duplicateCount: muts.length,
              method: first.method,
              path: mutPath,
              sourceLocation: cand.source,
            });
          }
        }
      }

      // Phase E: Post-chaos multi-viewport X-Ray sweep
      if (Date.now() < routeDeadline - 600) {
        await sweepViewports(false);
      }

      drainProxyEventsToTrace(routeLabel);
      const routeReqs = browser.responses.length - consumedRespIdx;
      consumedRespIdx = browser.responses.length;

      traceLog.emit({
        type: 'RouteCompleted',
        ts: Date.now(),
        route: routeLabel,
        url: routeUrl,
        durationMs: Date.now() - routeStartTs,
        controlsDiscovered: routeControlsDiscovered,
        clicksExecuted: routeClicksExecuted,
        formsFuzzed: routeFormsFuzzed,
        blockedCount: routeBlockedCount,
        requestsObserved: Math.max(0, routeReqs),
        hadInitialHttpError: Boolean(initialStatus && initialStatus >= 400),
      });
    }

    traceLog.emit({
      type: 'RunFinished',
      ts: Date.now(),
      durationMs: Date.now() - startedAt,
    });

    const events = traceLog.events();
    if (options.saveTracePath) {
      const resolvedTracePath = path.resolve(options.saveTracePath);
      writeTraceJsonl(
        resolvedTracePath,
        events,
        options.validateOutputPathOnCommit
          ? () => options.validateOutputPathOnCommit!(resolvedTracePath, 'saveTracePath')
          : undefined,
      );
    }

    const report = judgeTrace(events);
    if (options.saveTracePath) {
      report.tracePath = path.resolve(options.saveTracePath);
    }

    const reportPath = options.outPath ? path.resolve(options.outPath) : defaultReportPath(options.seed, engine);
    if (options.validateOutputPathOnCommit && options.outPath) {
      options.validateOutputPathOnCommit(reportPath, 'outPath');
    }
    const html = renderHtmlReport(report);
    writeReportFileAtomic(reportPath, html);
    report.reportHtmlPath = reportPath;

    if (options.saveStatePath) {
      try {
        saveLastFindingsState(options.saveStatePath, report);
      } catch {
        // non-fatal
      }
    }

    return report;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (proxy) {
      await proxy.close().catch(() => {});
    }
  }
}
