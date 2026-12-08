import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RattleApngRecorder } from './apng.js';
import {
  detectAvailableBrowsers,
  launchOrAttachBrowser,
  urlsMatchExactRoute,
  type BrowserSession,
} from './browser.js';
import { sleep } from './cdp.js';
import { CdpIsolationController, TabCdpAdapter } from './cdp-isolation.js';
import { runCrawl, runRecheck } from './crawler.js';
import { RattleGifRecorder } from './gif.js';
import { isLocalhostUrl, validateAndNormalizeTargetUrl } from './guards.js';
import { judgeTrace } from './judge.js';
import { createPrng } from './prng.js';
import { LoopbackGuardProxy } from './proxy.js';
import {
  DEFAULT_LAST_STATE_PATH,
  loadPreviousFindingsState,
  saveLastFindingsState,
  type SavedRattleState,
} from './recheck-state.js';
import { renderHtmlReport } from './report.js';
import {
  RouteDriver,
  isSafeModalDismissCandidate,
  isSafeModalDismissPhrase,
  normalizeExercisedUrl,
  routePathOf,
  safeOriginOf,
  type CdpFrameTreeNode,
  type TrackedResponse,
} from './route-driver.js';
import { computeScorecard } from './scorecard.js';
import { TraceLog, type TraceEventInput } from './trace.js';
import {
  DEFAULT_VIEWPORTS,
  type BlockedControl,
  type BrowserEngine,
  type BrowserMatrixEntry,
  type ControlDisposition,
  type CoverageSummary,
  type Finding,
  type IsolationMode,
  type JsCoverageSummary,
  type RattleOptions,
  type RattleReport,
  type SkippedControl,
  type WarmBrowserContextOptions,
  type WriteAttemptSummary,
} from './types.js';
import { runWebDriverRattle } from './webdriver-driver.js';

export type {
  BlockedControl,
  BoundingBox,
  ClippingAncestor,
  ControlDisposition,
  ControlDispositionStatus,
  CoverageSummary,
  Finding,
  FindingKind,
  IsolationMode,
  JsCoverageSummary,
  Persona,
  RattleOptions,
  RattleReport,
  RecheckSummary,
  RouteAuditSummary,
  RunStats,
  ScorecardSummary,
  Severity,
  SkippedControl,
  SourceAttribution,
  StackingContextNode,
  ViewportSpec,
  WarmBrowserContextOptions,
  WriteAttemptSummary,
} from './types.js';
export type { ModalDismissCandidate } from './detectors.js';
export { isSafeModalDismissCandidate, isSafeModalDismissPhrase };

function loadPackageVersion(): string {
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return parsed.version || '0.2.0';
  } catch {
    return '0.2.0';
  }
}

export const RATTLE_VERSION = loadPackageVersion();

function assertWritableNonSymlink(resolvedPath: string, label: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to write ${label} to symbolic link: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} output path must be a regular non-symlink file: ${resolvedPath}`);
  }
}

async function runMultiBrowserMatrix(options: RattleOptions): Promise<RattleReport> {
  const startedAt = Date.now();
  const targetUrl = validateAndNormalizeTargetUrl(options.url);
  const targetOrigin = new URL(targetUrl).origin;
  const engines: BrowserEngine[] =
    process.platform === 'darwin' ? ['chrome', 'firefox', 'safari'] : ['chrome', 'firefox'];
  const installed = new Set<BrowserEngine>(detectAvailableBrowsers());

  const matrix: BrowserMatrixEntry[] = [];
  const allFindings: Finding[] = [];
  const allSkippedSafe: SkippedControl[] = [];
  const allWriteAttempts: WriteAttemptSummary[] = [];
  const allBlockedControls: BlockedControl[] = [];
  const allDispositions: ControlDisposition[] = [];
  const viewportsAuditedSet = new Set<string>();
  let totalClicks = 0;
  let totalControls = 0;
  let totalForms = 0;
  let totalPayloads = 0;
  let totalDoubleClicks = 0;
  let totalModals = 0;
  let totalRequests = 0;
  let totalSkippedOther = 0;
  let totalUnsure = 0;
  let totalDeferred = 0;
  let totalBlocked = 0;
  let totalUnavailable = 0;
  let totalUnattempted = 0;
  let seqFinding = 1;
  let anyIncomplete = false;
  let sawNoControlsTested = false;
  let sawUnverifiedControls = false;
  let anyRan = false;
  const completedBrowserLabels: string[] = [];

  const summarizeEngineIncompleteDetail = (cov: CoverageSummary): string => {
    if (cov.incompleteReason === 'no-controls-tested') {
      return 'no-controls-tested (0 controls)';
    }
    if (cov.incompleteReason === 'unverified-controls') {
      return `unverified-controls (${cov.counts.unsure ?? 0} unsure)`;
    }
    const parts: string[] = [];
    if (cov.counts.blocked > 0) parts.push(`${cov.counts.blocked} occluded`);
    if (cov.counts.unavailable > 0) parts.push(`${cov.counts.unavailable} unavailable`);
    if (cov.counts.unattempted > 0) parts.push(`${cov.counts.unattempted} deadline`);
    if (parts.length > 0) return parts.join(', ');
    return cov.incompleteReason ?? 'incomplete';
  };

  for (const engine of engines) {
    if (!installed.has(engine)) {
      matrix.push({
        engine,
        browserName: engine === 'chrome' ? 'Chrome' : engine === 'firefox' ? 'Firefox' : 'Safari',
        status: 'unavailable',
        error: `${engine} is not installed on this host`,
        score: null,
        grade: null,
        coverageStatus: 'incomplete',
        findingsCount: 0,
        p0: 0,
        p1: 0,
        p2: 0,
        clicksExecuted: 0,
        elapsedMs: 0,
        jsCoverageSupported: engine === 'chrome',
      });
      continue;
    }

    const subOpts: RattleOptions = {
      ...options,
      browser: engine,
      outPath: undefined,
      openReport: false,
      saveTracePath: undefined,
      recordGifPath: undefined,
      recordApngPath: undefined,
      saveStatePath: undefined,
    };

    try {
      const subReport =
        engine === 'chrome'
          ? await runChromeRattle(subOpts)
          : await runWebDriverRattle(subOpts, engine);
      anyRan = true;
      completedBrowserLabels.push(subReport.browserName);

      if (subReport.coverage.status === 'incomplete') {
        anyIncomplete = true;
        if (subReport.coverage.incompleteReason === 'no-controls-tested') sawNoControlsTested = true;
        if (subReport.coverage.incompleteReason === 'unverified-controls') sawUnverifiedControls = true;
      }

      const status: BrowserMatrixEntry['status'] =
        subReport.coverage.status === 'incomplete'
          ? 'incomplete'
          : subReport.scorecard.counts.p0 > 0 || subReport.scorecard.counts.p1 > 0
            ? 'failed'
            : 'passed';

      matrix.push({
        engine,
        browserName: subReport.browserName,
        status,
        score: subReport.scorecard.score,
        grade: subReport.scorecard.grade,
        coverageStatus: subReport.coverage.status,
        ...(subReport.coverage.incompleteReason ? { incompleteReason: subReport.coverage.incompleteReason } : {}),
        ...(subReport.coverage.status === 'incomplete'
          ? { incompleteDetail: summarizeEngineIncompleteDetail(subReport.coverage) }
          : {}),
        findingsCount: subReport.findings.length,
        p0: subReport.scorecard.counts.p0,
        p1: subReport.scorecard.counts.p1,
        p2: subReport.scorecard.counts.p2,
        clicksExecuted: subReport.stats.clicksExecuted,
        elapsedMs: subReport.stats.elapsedMs,
        ...(subReport.isolationMode ? { isolationMode: subReport.isolationMode } : {}),
        jsCoverageSupported: engine === 'chrome' && Boolean(subReport.jsCoverage?.enabled),
        ...(subReport.jsCoverage?.enabled ? { jsCoveragePct: subReport.jsCoverage.coveragePct } : {}),
      });

      for (const b of subReport.coverage.blockedControls) {
        allBlockedControls.push({
          ...b,
          selector: `[${engine}] ${b.selector}`,
        });
      }
      for (const d of subReport.coverage.dispositions) {
        allDispositions.push({
          ...d,
          selector: `[${engine}] ${d.selector}`,
        });
      }
      totalUnsure += subReport.coverage.counts.unsure ?? 0;
      totalDeferred += subReport.coverage.counts.deferred ?? 0;
      totalBlocked += subReport.coverage.counts.blocked ?? 0;
      totalUnavailable += subReport.coverage.counts.unavailable ?? 0;
      totalUnattempted += subReport.coverage.counts.unattempted ?? 0;

      for (const f of subReport.findings) {
        allFindings.push({
          ...f,
          id: `R-${String(seqFinding++).padStart(3, '0')}`,
          browser: engine,
        });
      }
      for (const s of subReport.skippedSafe) {
        allSkippedSafe.push(s);
      }
      for (const w of subReport.writeAttempts ?? []) {
        allWriteAttempts.push(w);
      }
      for (const vp of subReport.stats.viewportsAudited) {
        viewportsAuditedSet.add(vp);
      }
      totalClicks += subReport.stats.clicksExecuted;
      totalControls += subReport.stats.controlsDiscovered;
      totalForms += subReport.stats.formsFuzzed;
      totalPayloads += subReport.stats.payloadsTested;
      totalDoubleClicks += subReport.stats.doubleClicksTested;
      totalModals += subReport.stats.modalsInspected;
      totalRequests += subReport.stats.requestsObserved;
      totalSkippedOther += subReport.stats.skippedOtherCount;
    } catch (err) {
      matrix.push({
        engine,
        browserName: engine === 'chrome' ? 'Chrome' : engine === 'firefox' ? 'Firefox' : 'Safari',
        status: 'unavailable',
        error: err instanceof Error ? err.message : String(err),
        score: null,
        grade: null,
        coverageStatus: 'incomplete',
        findingsCount: 0,
        p0: 0,
        p1: 0,
        p2: 0,
        clicksExecuted: 0,
        elapsedMs: 0,
        jsCoverageSupported: engine === 'chrome',
      });
    }
  }

  if (!anyRan) {
    const reasons = matrix.map((m) => `  - ${m.engine}: ${m.error ?? 'unavailable'}`).join('\n');
    throw new Error(`No supported browser could be launched for --browser all:\n${reasons}`);
  }

  const coverageComplete = !anyIncomplete;
  const aggregateIncompleteReason: CoverageSummary['incompleteReason'] | undefined = coverageComplete
    ? undefined
    : totalBlocked + totalUnavailable + totalUnattempted > 0
      ? 'blocked-controls'
      : sawUnverifiedControls
        ? 'unverified-controls'
        : sawNoControlsTested
          ? 'no-controls-tested'
          : 'blocked-controls';
  const scorecard = computeScorecard(allFindings, coverageComplete);
  const report: RattleReport = {
    tool: 'vodr-rattle',
    version: RATTLE_VERSION,
    url: targetUrl,
    origin: targetOrigin,
    timestamp: new Date(startedAt).toISOString(),
    seed: options.seed,
    persona: options.persona,
    headless: options.headless,
    incognito: options.incognito,
    ...(options.allowWrites ? { allowWrites: true } : {}),
    ...(options.stubWrites200 ? { stubWrites200: true } : {}),
    ...(options.crawlMaxRoutes ? { crawlMaxRoutes: options.crawlMaxRoutes } : {}),
    browserName: completedBrowserLabels.join(' + '),
    scorecard,
    coverage: {
      status: coverageComplete ? 'complete' : 'incomplete',
      ...(aggregateIncompleteReason ? { incompleteReason: aggregateIncompleteReason } : {}),
      blockedControls: allBlockedControls,
      dispositions: allDispositions,
      counts: {
        clicked: totalClicks,
        unsure: totalUnsure,
        deferred: totalDeferred,
        'intentional-skip': allSkippedSafe.length + totalSkippedOther,
        blocked: totalBlocked,
        unavailable: totalUnavailable,
        unattempted: totalUnattempted,
      },
    },
    stats: {
      elapsedMs: Date.now() - startedAt,
      clicksExecuted: totalClicks,
      controlsDiscovered: totalControls,
      formsFuzzed: totalForms,
      payloadsTested: totalPayloads,
      doubleClicksTested: totalDoubleClicks,
      modalsInspected: totalModals,
      viewportsAudited: Array.from(viewportsAuditedSet),
      requestsObserved: totalRequests,
      skippedSafeCount: allSkippedSafe.length,
      skippedOtherCount: totalSkippedOther,
    },
    findings: allFindings,
    skippedSafe: allSkippedSafe,
    ...(allWriteAttempts.length > 0 ? { writeAttempts: allWriteAttempts } : {}),
    browserMatrix: matrix,
  };

  const reportPath = options.outPath
    ? path.resolve(options.outPath)
    : path.join(os.tmpdir(), `vodr-rattle-matrix-${Date.now()}-${options.seed}.html`);
  assertWritableNonSymlink(reportPath, 'HTML report');
  if (options.validateOutputPathOnCommit && options.outPath) {
    options.validateOutputPathOnCommit(reportPath, 'outPath');
  }
  const html = renderHtmlReport(report);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, html, { encoding: 'utf8', mode: 0o600 });
  report.reportHtmlPath = reportPath;

  return report;
}

export async function runRattle(rawOptions: RattleOptions): Promise<RattleReport> {
  const options: RattleOptions = {
    ...rawOptions,
    browser: rawOptions.browser ?? 'chrome',
    headless: rawOptions.headless ?? true,
    persona: rawOptions.persona ?? 'raccoon',
    durationSec: rawOptions.durationSec ?? 20,
    viewports:
      Array.isArray(rawOptions.viewports) && rawOptions.viewports.length > 0
        ? rawOptions.viewports
        : DEFAULT_VIEWPORTS,
    seed: rawOptions.seed ?? 424242,
    loginWait: Boolean(rawOptions.loginWait),
    incognito: Boolean(rawOptions.incognito),
    allowDestructive: Boolean(rawOptions.allowDestructive),
    openReport: Boolean(rawOptions.openReport),
    promptMode: Boolean(rawOptions.promptMode),
    jsonMode: Boolean(rawOptions.jsonMode),
    ciMode: Boolean(rawOptions.ciMode),
    noColor: Boolean(rawOptions.noColor),
    captureScreenshots: rawOptions.captureScreenshots ?? true,
  };

  if (options.browser === 'all') {
    return runMultiBrowserMatrix(options);
  }
  if (options.browser === 'firefox' || options.browser === 'safari') {
    if (options.attachPort !== undefined) {
      throw new Error(`--attach is only supported with --browser chrome (requested --browser ${options.browser}).`);
    }
    return runWebDriverRattle(options, options.browser);
  }
  return runChromeRattle(options);
}

async function runChromeRattle(options: RattleOptions): Promise<RattleReport> {
  // Strictly validate target URL & safety boundaries BEFORE spawning Chrome (AUD-01, Blocker #1)
  const targetUrl = validateAndNormalizeTargetUrl(options.url);
  const parsedTarget = new URL(targetUrl);
  const targetOrigin = parsedTarget.origin;
  const targetIsLocalhost = isLocalhostUrl(targetUrl);
  let exercisedUrl = targetUrl;
  let initialAttachedUrl = targetUrl;

  if (!targetIsLocalhost && !options.allowRemote) {
    throw new Error(
      `Refusing to target remote host "${parsedTarget.host}" without --allow-remote.\n` +
        'Vodr Rattle actively clicks controls and submits forms (including benign same-origin mutations).\n' +
        'Target localhost/127.0.0.1 by default, or pass --allow-remote ONLY for disposable staging/preview targets you own.',
    );
  }
  if (
    options.timeoutSec !== undefined &&
    (!Number.isFinite(options.timeoutSec) || options.timeoutSec < 1 || options.timeoutSec > 600)
  ) {
    throw new Error('Invalid timeoutSec. Expected seconds between 1 and 600.');
  }
  if (options.stubWrites200 && (options.allowWrites || options.allowDestructive)) {
    throw new Error('--stub-writes-200 cannot be combined with --allow-writes or --allow-destructive.');
  }
  if (
    options.crawlMaxRoutes !== undefined &&
    (!Number.isInteger(options.crawlMaxRoutes) || options.crawlMaxRoutes < 1 || options.crawlMaxRoutes > 25)
  ) {
    throw new Error('Invalid crawlMaxRoutes. Expected an integer between 1 and 25.');
  }
  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 6)
  ) {
    throw new Error('Invalid concurrency. Expected an integer between 1 and 6.');
  }

  const previousRecheckState: SavedRattleState | null = options.onlyFailedFrom
    ? loadPreviousFindingsState(options.onlyFailedFrom)
    : null;
  if (previousRecheckState && previousRecheckState.origin !== targetOrigin) {
    throw new Error(
      `--only-failed state origin "${previousRecheckState.origin || '(missing)'}" does not match target origin "${targetOrigin}".`,
    );
  }
  if (options.signal?.aborted) {
    throw new Error('Rattle run aborted before launch');
  }

  const prng = createPrng(options.seed);
  const progress = options.onProgress ?? (() => {});
  const allowWrites = Boolean(options.allowWrites || options.allowDestructive);
  const deferForLogin = Boolean(options.loginWait && options.onLoginPrompt);

  // External LoopbackGuardProxy is primary wire wall for launched HTTP sessions;
  // --attach, https:// targets, or useProxy === false run in cdp-only fallback mode.
  const shouldUseProxy =
    options.useProxy !== false &&
    options.attachPort === undefined &&
    parsedTarget.protocol === 'http:';
  const isolationMode: IsolationMode = shouldUseProxy ? 'loopback-proxy+cdp' : 'cdp-only';

  const runStartedAt = Date.now();
  const timeoutMs = options.timeoutSec === undefined ? undefined : options.timeoutSec * 1000;

  let proxy: LoopbackGuardProxy | null = null;
  if (shouldUseProxy) {
    proxy = await LoopbackGuardProxy.start({
      targetOrigin,
      allowWrites,
      stubWrites200: Boolean(options.stubWrites200),
      allowDestructive: options.allowDestructive,
      guardsActive: !deferForLogin,
      defaultTabKey: 'main',
    });
  }

  let warmHandle: { warmBrowserContext: WarmBrowserContextOptions; dispose: () => Promise<void> } | null = null;
  let session: BrowserSession;
  try {
    let effectiveWarmContext = options.warmBrowserContext;
    if (!effectiveWarmContext && options.acquireWarmContext && options.attachPort === undefined) {
      warmHandle = await options.acquireWarmContext(
        proxy ? { proxyServer: proxy.proxyUrl, proxyBypassList: '<-loopback>' } : undefined,
      );
      if (options.signal?.aborted) {
        throw new Error('Rattle run aborted');
      }
      effectiveWarmContext = warmHandle.warmBrowserContext;
    }

    session = await launchOrAttachBrowser({
      headless: options.headless,
      incognito: options.incognito,
      attachPort: options.attachPort,
      targetUrl,
      timeoutMs,
      ...(proxy ? { proxyServer: proxy.proxyUrl, proxyBypassList: '<-loopback>', disableQuic: true } : {}),
      ...(effectiveWarmContext ? { warmBrowserContext: effectiveWarmContext } : {}),
    });
  } catch (err) {
    if (warmHandle) {
      await warmHandle.dispose().catch(() => {});
      warmHandle = null;
    }
    if (proxy) await proxy.close().catch(() => {});
    if (timeoutMs !== undefined && Date.now() - runStartedAt >= timeoutMs) {
      throw new Error(`Rattle hard timeout after ${options.timeoutSec} second(s)`);
    }
    throw err;
  }

  const remainingAfterLaunch = timeoutMs === undefined ? undefined : timeoutMs - (Date.now() - runStartedAt);
  if (remainingAfterLaunch !== undefined && remainingAfterLaunch <= 0) {
    await session.close();
    if (warmHandle) {
      await warmHandle.dispose().catch(() => {});
      warmHandle = null;
    }
    if (proxy) await proxy.close().catch(() => {});
    throw new Error(`Rattle hard timeout after ${options.timeoutSec} second(s)`);
  }

  const { cdp } = session;
  let isolationRef: CdpIsolationController | null = null;
  let hardTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimedOut = false;
  let timeoutRemainingMs = remainingAfterLaunch;
  let timeoutArmedAt = 0;
  let abortedBySignal = false;
  let attachedTabNavigatedAway = false;
  let chaosStartTime = Date.now();
  let globalDeadline = chaosStartTime + Math.max(3_000, options.durationSec * 1000);

  const closeAllCdpSessions = () => {
    cdp.close();
    // In --attach mode (always concurrency=1), keep browserCdp open until teardown()
    // so Target.closeTarget retries and browser auto-attach cleanup succeed even if
    // attached page reconnect fails (RC4-11 / RC4-12 / RC5-5).
    if (!session.attached) {
      isolationRef?.getBrowserCdp()?.close();
    }
  };

  const armHardTimeout = () => {
    if (timeoutRemainingMs === undefined) return;
    timeoutArmedAt = Date.now();
    hardTimeoutTimer = setTimeout(() => {
      hardTimedOut = true;
      closeAllCdpSessions();
    }, timeoutRemainingMs);
  };

  const pauseHardTimeout = () => {
    if (hardTimeoutTimer === undefined || timeoutRemainingMs === undefined) return;
    const elapsed = Date.now() - timeoutArmedAt;
    if (elapsed >= timeoutRemainingMs) {
      hardTimedOut = true;
      closeAllCdpSessions();
      throw new Error(`Rattle hard timeout after ${options.timeoutSec} second(s)`);
    }
    clearTimeout(hardTimeoutTimer);
    hardTimeoutTimer = undefined;
    timeoutRemainingMs -= elapsed;
  };

  const throwIfHardTimedOut = () => {
    if (abortedBySignal || options.signal?.aborted) {
      abortedBySignal = true;
      closeAllCdpSessions();
      throw new Error('Rattle run aborted');
    }
    if (
      !hardTimedOut &&
      timeoutRemainingMs !== undefined &&
      hardTimeoutTimer !== undefined &&
      Date.now() - timeoutArmedAt >= timeoutRemainingMs
    ) {
      hardTimedOut = true;
      closeAllCdpSessions();
    }
    if (hardTimedOut) {
      throw new Error(`Rattle hard timeout after ${options.timeoutSec} second(s)`);
    }
  };

  const onAbortSignal = () => {
    abortedBySignal = true;
    closeAllCdpSessions();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      abortedBySignal = true;
      closeAllCdpSessions();
    } else {
      options.signal.addEventListener('abort', onAbortSignal, { once: true });
    }
  }

  const traceLog = new TraceLog();
  let runStartedEmitted = false;
  const preStartTraceBuffer: TraceEventInput[] = [];
  const emitMainTrace = (ev: TraceEventInput): void => {
    if (!runStartedEmitted) {
      preStartTraceBuffer.push(ev);
      return;
    }
    traceLog.emit(ev);
  };

  const mainTabCdp = new TabCdpAdapter(cdp);
  const crawlQueuedRouteKeys = new Set<string>();
  let mainDriverRef: RouteDriver | null = null;
  let gifRecorder: RattleGifRecorder | null = null;
  let apngRecorder: RattleApngRecorder | null = null;
  let sharedScreencastActive = false;
  let sharedScreencastStopRequested = false;
  let offSharedScreencast: (() => void) | null = null;

  const stopSharedScreencast = async (): Promise<void> => {
    offSharedScreencast?.();
    offSharedScreencast = null;
    if (sharedScreencastActive && !sharedScreencastStopRequested) {
      sharedScreencastStopRequested = true;
      sharedScreencastActive = false;
      await cdp.send('Page.stopScreencast', {}, 3_000).catch(() => {});
    }
  };

  const isolation = new CdpIsolationController({
    cdp,
    targetOrigin,
    mainTargetId: session.targetId,
    browserWsUrl: session.browserWsUrl,
    attached: session.attached,
    allowWrites,
    stubWrites200: Boolean(options.stubWrites200),
    allowDestructive: options.allowDestructive,
    deferForLogin,
    proxy,
    getMainFrameId: () => mainDriverRef?.getMainFrameId() ?? '',
    mainSink: {
      getRoute: () => mainDriverRef?.getCurrentRouteLabel() ?? routePathOf(exercisedUrl),
      emitTrace: (ev) => (mainDriverRef ? mainDriverRef.emitTrace(ev) : emitMainTrace(ev)),
    },
  });
  isolationRef = isolation;

  const captureMediaFrame = async () => {
    if (gifRecorder) await gifRecorder.captureNow().catch(() => {});
    if (apngRecorder) await apngRecorder.captureNow().catch(() => {});
  };

  const mainDriver = new RouteDriver({
    tabCdp: mainTabCdp,
    tabTargetId: session.targetId,
    isolation,
    options,
    parsedTarget,
    targetOrigin,
    targetIsLocalhost,
    allowWrites,
    prng,
    isWorkerTab: false,
    crawlQueuedRouteKeys,
    getChaosStartTime: () => chaosStartTime,
    getGlobalDeadline: () => globalDeadline,
    throwIfHardTimedOut,
    captureMediaFrame,
    progress,
    emitTrace: emitMainTrace,
  });
  mainDriverRef = mainDriver;

  try {
    armHardTimeout();
    await mainDriver.initDomains();
    await isolation.initMainTabGuards();

    const initialVp = mainDriver.getActiveViewport();
    await cdp.setViewport(initialVp.width, initialVp.height, initialVp.isMobile);
    await isolation.armBeforeInitialNavigation(deferForLogin);

    progress(`Navigating to ${targetUrl}...`);
    let initialDocResponse: TrackedResponse | undefined;
    if (session.attached) {
      let curHref = await cdp.evaluate<string>('location.href', false).catch(() => '');
      if (!curHref || curHref === 'about:blank') {
        const settleDeadline = Date.now() + 5_000;
        while ((!curHref || curHref === 'about:blank') && Date.now() < settleDeadline) {
          throwIfHardTimedOut();
          await sleep(50);
          curHref = await cdp.evaluate<string>('location.href', false).catch(() => '');
        }
      }
      if (!curHref || !urlsMatchExactRoute(curHref, targetUrl)) {
        throw new Error(
          `Refusing --attach route mismatch: attached Chrome tab is at "${curHref || '(unreadable URL)'}", which does not match requested route "${targetUrl}". Open ${targetUrl} in that tab and retry.`,
        );
      }
      exercisedUrl = normalizeExercisedUrl(curHref, targetUrl, parsedTarget);
      initialAttachedUrl = exercisedUrl;
      mainDriver.setExercisedUrl(exercisedUrl);
      mainDriver.setCurrentRouteLabel(routePathOf(exercisedUrl));
      if (!deferForLogin) {
        await mainDriver.ensureScriptsMounted();
        await mainDriver.stampDocToken();
      }
    } else {
      const nav = await mainDriver.navigateAndWait(targetUrl, undefined, deferForLogin);
      initialDocResponse = nav.response;
      exercisedUrl = normalizeExercisedUrl(nav.finalHref, targetUrl, parsedTarget);
      mainDriver.setExercisedUrl(exercisedUrl);
      mainDriver.setCurrentRouteLabel(routePathOf(exercisedUrl));
    }

    if (options.loginWait && options.onLoginPrompt) {
      throwIfHardTimedOut();
      pauseHardTimeout();
      await options.onLoginPrompt();
      armHardTimeout();

      await isolation.activateAfterLoginHandoff();
      await sleep(200);

      const settleDeadline = Date.now() + 1_500;
      let readyState = await cdp.evaluate<string>('document.readyState', false).catch(() => '');
      while (readyState === 'loading' && Date.now() < settleDeadline) {
        await sleep(50);
        readyState = await cdp.evaluate<string>('document.readyState', false).catch(() => '');
      }

      const blockedDocAfterLogin = isolation.getBlockedDocumentUrl();
      if (blockedDocAfterLogin) {
        throw new Error(
          `Refusing cross-origin document navigation from ${targetOrigin} to ${blockedDocAfterLogin}`,
        );
      }

      const frameTreeRes = await cdp.send<{ frameTree?: CdpFrameTreeNode }>('Page.getFrameTree');
      const topFrame = frameTreeRes?.frameTree?.frame;
      const topFrameUrl = topFrame?.url || '';
      const loginHref = await cdp.evaluate<string>('location.href', false).catch(() => '');
      const topOrigin = safeOriginOf(topFrameUrl);
      const hrefOrigin = safeOriginOf(loginHref);

      if (
        !topFrame?.id ||
        topFrameUrl.startsWith('chrome-error://') ||
        loginHref.startsWith('chrome-error://') ||
        topOrigin !== targetOrigin ||
        hrefOrigin !== targetOrigin
      ) {
        throw new Error(
          `Refusing navigation outside target origin ${targetOrigin}: ${loginHref || topFrameUrl || '(unreadable URL)'}`,
        );
      }

      exercisedUrl = normalizeExercisedUrl(loginHref || topFrameUrl, exercisedUrl, parsedTarget);
      mainDriver.setExercisedUrl(exercisedUrl);
      mainDriver.setCurrentRouteLabel(routePathOf(exercisedUrl));
      initialDocResponse = mainDriver.scopeTelemetryToCommittedDoc(topFrame, frameTreeRes?.frameTree);

      // Install compiled runtime ONLY AFTER manual login handoff & origin verification (RC4/RC5)
      await isolation.installNewDocumentScripts();
      await mainDriver.ensureScriptsMounted();
      await mainDriver.stampDocToken();
    }

    await isolation.enableFocusEmulation();

    // Start V8 Precise Coverage after navigation & --login handoff so only app scripts are tracked
    await mainDriver.startV8Coverage();

    // Start chaos timer AFTER launch, navigation, and --login wait (AUD-06)
    chaosStartTime = Date.now();
    const totalBudgetMs = Math.max(3_000, options.durationSec * 1000);
    globalDeadline = chaosStartTime + totalBudgetMs;
    isolation.setTrackCreatedTargets(true);

    // Emit canonical RunStarted event FIRST, then flush any pre-start guard events (e.g. post-login blocked iframe)
    const isCrawlMode = Boolean(options.crawlMaxRoutes && options.crawlMaxRoutes > 1 && !previousRecheckState);
    traceLog.emit({
      type: 'RunStarted',
      ts: chaosStartTime,
      url: exercisedUrl,
      origin: targetOrigin,
      persona: options.persona,
      seed: prng.seed,
      version: RATTLE_VERSION,
      viewports: options.viewports,
      allowWrites: Boolean(options.allowWrites),
      stubWrites200: Boolean(options.stubWrites200),
      allowDestructive: options.allowDestructive,
      incognito: options.incognito,
      headless: options.headless,
      browserName: session.browserName,
      browserEngine: 'chrome',
      ...(options.attachPort !== undefined ? { attachPort: options.attachPort } : {}),
      ...(isCrawlMode ? { crawlMaxRoutes: options.crawlMaxRoutes } : {}),
      ...(options.onlyFailedFrom ? { onlyFailedFrom: options.onlyFailedFrom } : {}),
      isolationMode,
    });
    runStartedEmitted = true;
    for (const buffered of preStartTraceBuffer.splice(0, preStartTraceBuffer.length)) {
      traceLog.emit(buffered);
    }

    const mediaMaxFrames = 36;
    if (options.recordGifPath) {
      gifRecorder = new RattleGifRecorder(cdp, {
        maxFrames: mediaMaxFrames,
        maxWidth: 640,
        maxHeight: 400,
        defaultDelayCs: 18,
        minIntervalMs: 350,
        browserCdp: isolation.getBrowserCdp() ?? undefined,
      });
    }

    if (options.recordApngPath) {
      apngRecorder = new RattleApngRecorder(cdp, {
        maxFrames: mediaMaxFrames,
        maxWidth: 640,
        maxHeight: 400,
        defaultDelayMs: 180,
        minIntervalMs: 350,
        browserCdp: isolation.getBrowserCdp() ?? undefined,
      });
    }

    if (gifRecorder && apngRecorder) {
      // LIFE-4: Single shared CDP Page.startScreencast coordinator when BOTH GIF and APNG are active
      await gifRecorder.start({ externalScreencast: true }).catch(() => {});
      await apngRecorder.start({ externalScreencast: true }).catch(() => {});
      sharedScreencastStopRequested = false;

      const onSharedScreencastFrame = (params: Record<string, unknown>): void => {
        const sessionId = params.sessionId;
        if (typeof sessionId === 'number') {
          void cdp.send('Page.screencastFrameAck', { sessionId }, 3_000).catch(() => {});
        }
        const gifFull = !gifRecorder || gifRecorder.getFrameCount() >= mediaMaxFrames;
        const apngFull = !apngRecorder || apngRecorder.getFrameCount() >= mediaMaxFrames;
        if (gifFull && apngFull) {
          if (!sharedScreencastStopRequested) {
            sharedScreencastStopRequested = true;
            sharedScreencastActive = false;
            void cdp.send('Page.stopScreencast').catch(() => {});
          }
          return;
        }
        const data = params.data;
        if (typeof data !== 'string' || data.length === 0) return;
        const ts = Date.now();
        const pngBuf = Buffer.from(data, 'base64');
        gifRecorder?.pushPngFrame(pngBuf, ts);
        apngRecorder?.pushPngFrame(pngBuf, ts);

        if (
          (!gifRecorder || gifRecorder.getFrameCount() >= mediaMaxFrames) &&
          (!apngRecorder || apngRecorder.getFrameCount() >= mediaMaxFrames) &&
          !sharedScreencastStopRequested
        ) {
          sharedScreencastStopRequested = true;
          sharedScreencastActive = false;
          void cdp.send('Page.stopScreencast').catch(() => {});
        }
      };

      offSharedScreencast = cdp.on('Page.screencastFrame', onSharedScreencastFrame);
      try {
        await cdp.send('Page.enable', {}, 5_000).catch(() => {});
        await cdp.send('Page.startScreencast', {
          format: 'png',
          quality: 100,
          maxWidth: 640,
          maxHeight: 400,
          everyNthFrame: 2,
        });
        sharedScreencastActive = true;
      } catch {
        offSharedScreencast?.();
        offSharedScreencast = null;
      }
    } else if (gifRecorder) {
      await gifRecorder.start().catch(() => {});
    } else if (apngRecorder) {
      await apngRecorder.start().catch(() => {});
    }

    const startingExercisedUrl = exercisedUrl;
    let extraRequestsObserved = 0;
    const workerCoverageSummaries: JsCoverageSummary[] = [];
    const crawlFindingScreenshots = new Map<string, string>();

    if (previousRecheckState && options.onlyFailedFrom) {
      await runRecheck({
        options,
        previousRecheckState,
        startingExercisedUrl,
        initialDocResponse,
        targetOrigin,
        parsedTarget,
        attached: session.attached,
        onAttachedTabNavigatedAway: () => {
          attachedTabNavigatedAway = true;
        },
        mainDriver,
        isolation,
        traceLog,
        globalDeadline,
        throwIfHardTimedOut,
        progress,
      });
    } else if (isCrawlMode && options.crawlMaxRoutes) {
      const crawlRes = await runCrawl({
        options,
        maxRoutes: options.crawlMaxRoutes,
        startingExercisedUrl,
        initialDocResponse,
        targetOrigin,
        targetIsLocalhost,
        parsedTarget,
        allowWrites,
        attached: session.attached,
        onAttachedTabNavigatedAway: () => {
          attachedTabNavigatedAway = true;
        },
        mainDriver,
        isolation,
        traceLog,
        crawlQueuedRouteKeys,
        getChaosStartTime: () => chaosStartTime,
        globalDeadline,
        throwIfHardTimedOut,
        progress,
      });
      extraRequestsObserved = crawlRes.extraRequestsObserved;
      workerCoverageSummaries.push(...crawlRes.workerCoverageSummaries);
      for (const [k, v] of crawlRes.findingScreenshots.entries()) {
        if (!crawlFindingScreenshots.has(k)) {
          crawlFindingScreenshots.set(k, v);
        }
      }
    } else {
      await mainDriver.auditRoute({
        routeUrl: startingExercisedUrl,
        routeLabel: routePathOf(startingExercisedUrl),
        routeBudgetMs: totalBudgetMs,
        initialDocResp: initialDocResponse,
      });
    }

    await isolation.drainWsBlocked(mainTabCdp, mainDriver.getTraceSink());
    isolation.drainProxyEvents();

    const mainCov = mainDriver.getCoverageSummary();
    if (mainCov && mainCov.enabled) {
      traceLog.emit({
        type: 'JsCoverageRecorded',
        ts: Date.now(),
        scriptsTracked: mainCov.scriptsTracked,
        functionsExecuted: mainCov.functionsExecuted,
        totalFunctions: mainCov.totalFunctions,
        coveragePct: mainCov.coveragePct,
      });
    }
    for (const wCov of workerCoverageSummaries) {
      traceLog.emit({
        type: 'JsCoverageRecorded',
        ts: Date.now(),
        scriptsTracked: wCov.scriptsTracked,
        functionsExecuted: wCov.functionsExecuted,
        totalFunctions: wCov.totalFunctions,
        coveragePct: wCov.coveragePct,
      });
    }

    traceLog.emit({
      type: 'RunFinished',
      ts: Date.now(),
      durationMs: Math.max(0, Date.now() - chaosStartTime),
    });

    isolation.throwIfChildIsolationFailed();
    throwIfHardTimedOut();

    const assertSafeToCommit = (outputPath?: string, label?: string) => {
      isolation.throwIfChildIsolationFailed();
      throwIfHardTimedOut();
      if (outputPath && label && options.validateOutputPathOnCommit) {
        options.validateOutputPathOnCommit(outputPath, label);
      }
    };

    await stopSharedScreencast();

    let gifWritten: { path: string; frameCount: number; bytes: number } | null = null;
    if (gifRecorder && options.recordGifPath) {
      assertSafeToCommit(options.recordGifPath, 'recordGifPath');
      const rec = gifRecorder;
      gifRecorder = null;
      gifWritten = await rec.stopAndWrite(options.recordGifPath, () =>
        assertSafeToCommit(options.recordGifPath, 'recordGifPath'),
      );
    }

    let apngWritten: { path: string; frameCount: number; bytes: number } | null = null;
    if (apngRecorder && options.recordApngPath) {
      assertSafeToCommit(options.recordApngPath, 'recordApngPath');
      const rec = apngRecorder;
      apngRecorder = null;
      apngWritten = await rec.stopAndWrite(options.recordApngPath, () =>
        assertSafeToCommit(options.recordApngPath, 'recordApngPath'),
      );
    }

    let traceWrittenPath: string | undefined;
    if (options.saveTracePath) {
      assertSafeToCommit(options.saveTracePath, 'saveTracePath');
      traceWrittenPath = traceLog.writeToFile(options.saveTracePath, () =>
        assertSafeToCommit(options.saveTracePath, 'saveTracePath'),
      );
    }

    // Project final RattleReport strictly via pure functional judgeTrace(events)
    const report = judgeTrace(traceLog.events());
    const sweptShots = new Map<string, string>(mainDriver.getFindingScreenshots());
    for (const [k, v] of crawlFindingScreenshots.entries()) {
      if (!sweptShots.has(k)) {
        sweptShots.set(k, v);
      }
    }
    const defaultRouteLabel = mainDriver.getCurrentRouteLabel();
    const startingRouteLabel = routePathOf(startingExercisedUrl);
    if (sweptShots.size > 0) {
      for (const finding of report.findings) {
        if (finding.screenshotBase64) continue;
        const routeKey = finding.route ?? defaultRouteLabel;
        const shot =
          sweptShots.get(`${routeKey}::${finding.kind}::${finding.selector ?? ''}`) ??
          (finding.route === undefined && startingRouteLabel !== routeKey
            ? sweptShots.get(`${startingRouteLabel}::${finding.kind}::${finding.selector ?? ''}`)
            : undefined) ??
          sweptShots.get(`::${finding.kind}::${finding.selector ?? ''}`);
        if (shot) {
          finding.screenshotBase64 = shot;
        }
      }
    }
    report.headless = options.headless;
    report.incognito = options.incognito;
    report.browserName = session.browserName;
    if (options.attachPort !== undefined) {
      report.attachPort = options.attachPort;
    }
    report.stats.requestsObserved = Math.max(
      report.stats.requestsObserved,
      mainDriver.getRequestsObservedCount() + extraRequestsObserved,
    );
    if (gifWritten) {
      report.gifPath = gifWritten.path;
      report.gifFrames = gifWritten.frameCount;
    }
    if (apngWritten) {
      report.apngPath = apngWritten.path;
      report.apngFrames = apngWritten.frameCount;
    }
    if (traceWrittenPath) {
      report.tracePath = traceWrittenPath;
    }

    // Always write HTML when --out OR --open is specified, or in default receipt mode (AUD-16)
    const shouldWriteHtml =
      Boolean(options.outPath) || options.openReport || (!options.jsonMode && !options.promptMode);
    assertSafeToCommit();

    if (shouldWriteHtml) {
      const usingDefaultHtmlDir = !options.outPath;
      const defaultReportDir = path.dirname(DEFAULT_LAST_STATE_PATH);
      const targetHtmlPath =
        options.outPath ??
        path.join(defaultReportDir, `vodr-rattle-${Date.now()}-${prng.seed}.html`);
      const resolvedPath = path.resolve(targetHtmlPath);
      assertSafeToCommit(resolvedPath, 'outPath');
      assertWritableNonSymlink(resolvedPath, 'HTML report');
      const html = renderHtmlReport(report);
      throwIfHardTimedOut();
      if (usingDefaultHtmlDir) {
        fs.mkdirSync(defaultReportDir, { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(defaultReportDir, 0o700);
        } catch {
          // ignore chmod failures on non-POSIX filesystems
        }
      } else {
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
      }
      assertSafeToCommit(resolvedPath, 'outPath');
      const randSuffix = crypto.randomBytes(6).toString('hex');
      const tempPath = `${resolvedPath}.rattle-${process.pid}-${Date.now()}-${randSuffix}.tmp`;
      let committed = false;
      try {
        fs.writeFileSync(tempPath, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        if (process.platform !== 'win32') {
          fs.chmodSync(tempPath, 0o600);
        }
        assertSafeToCommit(resolvedPath, 'outPath');
        assertWritableNonSymlink(resolvedPath, 'HTML report');
        // Atomic rename is the success cutoff: no timeout verdict follows a committed report.
        fs.renameSync(tempPath, resolvedPath);
        committed = true;
      } finally {
        if (!committed) {
          fs.rmSync(tempPath, { force: true });
        }
      }
      report.reportHtmlPath = resolvedPath;
      if (hardTimeoutTimer) {
        clearTimeout(hardTimeoutTimer);
        hardTimeoutTimer = undefined;
      }
    } else {
      throwIfHardTimedOut();
    }

    if (options.saveStatePath) {
      try {
        assertSafeToCommit(options.saveStatePath, 'saveStatePath');
        saveLastFindingsState(options.saveStatePath, report, () =>
          assertSafeToCommit(options.saveStatePath, 'saveStatePath'),
        );
      } catch {
        // Non-fatal: failing to save optional recheck state must never fail an audit
      }
    }

    return report;
  } catch (err) {
    if (abortedBySignal) throw new Error('Rattle run aborted');
    if (hardTimedOut) throw new Error(`Rattle hard timeout after ${options.timeoutSec} second(s)`);
    throw err;
  } finally {
    if (hardTimeoutTimer) clearTimeout(hardTimeoutTimer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbortSignal);
    }
    await stopSharedScreencast().catch(() => {});
    if (gifRecorder) {
      await gifRecorder.dispose().catch(() => {});
      gifRecorder = null;
    }
    if (apngRecorder) {
      await apngRecorder.dispose().catch(() => {});
      apngRecorder = null;
    }
    try {
      await mainDriver.dispose().catch(() => {});
      await isolation.teardown({
        hardTimedOut,
        abortedBySignal,
        timeoutSec: options.timeoutSec,
        reconnectForCleanup: session.reconnectForCleanup,
        attachedTabNavigatedAway,
        initialAttachedUrl,
        urlsMatchExactRoute,
      });
    } finally {
      await session.close();
      if (warmHandle) {
        await warmHandle.dispose().catch(() => {});
        warmHandle = null;
      }
      if (proxy) {
        await proxy.close().catch(() => {});
      }
    }
  }
}
