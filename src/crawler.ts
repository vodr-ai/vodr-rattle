import { urlsMatchExactRoute } from './browser.js';
import {
  type CdpIsolationController,
  TabCdpAdapter,
} from './cdp-isolation.js';
import { checkDestructiveControl, isWithinAllowedOrigin } from './guards.js';
import { createPrng } from './prng.js';
import type { TabProxyEndpoint } from './proxy.js';
import { findingRecheckKey, type SavedFindingRef, type SavedRattleState } from './recheck-state.js';
import {
  RouteDriver,
  normalizeCrawlRouteKey,
  normalizeExercisedUrl,
  routePathOf,
  type RecheckRouteFilter,
  type TrackedResponse,
} from './route-driver.js';
import type { TraceEventInput, TraceLog } from './trace.js';
import type { FindingKind, JsCoverageSummary, RattleOptions } from './types.js';

const LAYOUT_KINDS = new Set<FindingKind>([
  'MOBILE_OVERFLOW',
  'LAYOUT_OVERFLOW',
  'TEXT_CLIPPED',
  'OVERLAPPING_CONTROLS',
  'PHANTOM_TAILWIND_Z',
  'TRAPPED_MODAL',
]);

const CONTROL_KINDS = new Set<FindingKind>([
  'POTEMKIN_DEAD_BUTTON',
  'POTEMKIN_DEAD_LINK',
  'POTEMKIN_ALERT_STUB',
  'POTEMKIN_CONSOLE_STUB',
  'SOFT_404',
  'SWALLOWED_HTTP_ERROR',
  'KEYBOARD_INACCESSIBLE',
  'TRAPPED_MODAL',
  'UNCAUGHT_EXCEPTION',
  'WHITE_SCREEN',
  'DOUBLE_CLICK_DUPLICATE_POST',
]);

export function buildRecheckFilterForFindings(items: readonly SavedFindingRef[]): RecheckRouteFilter {
  const controlSelectors = new Set<string>();
  const formSelectors = new Set<string>();
  const doubleClickSelectors = new Set<string>();
  const layoutViewports = new Set<string>();
  let checkForms = false;
  let checkAllForms = false;
  let checkAllControls = false;
  let checkDoubleClicks = false;
  let checkLayout = false;

  const FORM_CRASH_TITLE_RE = /^(?:Form crash|White-screen crash submitting)\b|\bsubmitting\b/i;

  for (const f of items) {
    if (LAYOUT_KINDS.has(f.kind)) {
      checkLayout = true;
      if (f.viewport) layoutViewports.add(f.viewport);
    }
    if (f.kind === 'DOUBLE_CLICK_DUPLICATE_POST') {
      checkDoubleClicks = true;
      if (f.selector) {
        doubleClickSelectors.add(f.selector);
        controlSelectors.add(f.selector);
      }
    }
    if (f.kind === 'WHITE_SCREEN') {
      if (f.selector) {
        if (FORM_CRASH_TITLE_RE.test(f.title)) {
          checkForms = true;
          formSelectors.add(f.selector);
        } else {
          controlSelectors.add(f.selector);
        }
      } else {
        // Unattributed WHITE_SCREEN without a selector: never skip clicks or forms on recheck.
        checkForms = true;
        checkAllForms = true;
        checkAllControls = true;
      }
      continue;
    }
    const isFormCrash = f.kind === 'UNCAUGHT_EXCEPTION' && FORM_CRASH_TITLE_RE.test(f.title);
    if (isFormCrash) {
      checkForms = true;
      if (f.selector) {
        formSelectors.add(f.selector);
      } else {
        checkAllForms = true;
      }
    } else if (CONTROL_KINDS.has(f.kind) && f.selector) {
      controlSelectors.add(f.selector);
    }
  }

  if (checkAllForms) {
    formSelectors.clear();
  }

  const filter: RecheckRouteFilter & { checkAllControls: boolean } = {
    controlSelectors,
    formSelectors,
    doubleClickSelectors,
    layoutViewports,
    checkForms,
    checkAllControls,
    checkDoubleClicks,
    checkLayout,
  };
  return filter;
}

export interface RecheckRunnerContext {
  options: RattleOptions;
  previousRecheckState: SavedRattleState;
  startingExercisedUrl: string;
  initialDocResponse: TrackedResponse | undefined;
  targetOrigin: string;
  parsedTarget: URL;
  attached: boolean;
  onAttachedTabNavigatedAway: () => void;
  mainDriver: RouteDriver;
  isolation: CdpIsolationController;
  traceLog: TraceLog;
  globalDeadline: number;
  throwIfHardTimedOut: () => void;
  progress: (msg: string) => void;
}

/**
 * Executes fast `--only-failed` targeted recheck across previously failing routes & selectors.
 * Preserves Life R2-3 / R2-4 / R2-6, viewport honesty, destructive route guards, and 25-route cap.
 */
export async function runRecheck(ctx: RecheckRunnerContext): Promise<void> {
  const {
    options,
    previousRecheckState,
    startingExercisedUrl,
    initialDocResponse,
    targetOrigin,
    parsedTarget,
    attached,
    onAttachedTabNavigatedAway,
    mainDriver,
    isolation,
    traceLog,
    globalDeadline,
    throwIfHardTimedOut,
    progress,
  } = ctx;

  progress(`Running fast --only-failed recheck against ${previousRecheckState.findings.length} prior finding(s)...`);
  const byRoute = new Map<string, SavedFindingRef[]>();
  const unverifiedByKey = new Map<string, string>();
  const configuredVpNames = new Set(options.viewports.map((v) => v.name));

  if (previousRecheckState.findings.length === 0) {
    byRoute.set(startingExercisedUrl, []);
  } else {
    for (const f of previousRecheckState.findings) {
      const fk = findingRecheckKey(f);
      let rUrl = startingExercisedUrl;
      if (f.route) {
        let validSameOriginRoute = false;
        try {
          const resolved = new URL(f.route, targetOrigin);
          if (
            (resolved.protocol === 'http:' || resolved.protocol === 'https:') &&
            resolved.origin === targetOrigin
          ) {
            rUrl = resolved.toString();
            validSameOriginRoute = true;
          }
        } catch {
          validSameOriginRoute = false;
        }
        if (!validSameOriginRoute) {
          unverifiedByKey.set(fk, `invalid or cross-origin route "${f.route}"`);
          continue;
        }
        if (!options.allowDestructive) {
          const routeGuard = checkDestructiveControl({ href: rUrl, text: f.route });
          if (routeGuard.blocked) {
            traceLog.emit({
              type: 'GuardSkipped',
              ts: Date.now(),
              route: routePathOf(startingExercisedUrl),
              selector: rUrl,
              text: f.route,
              reason: routeGuard.reason ?? 'Destructive recheck route blocked',
              matchedRule: routeGuard.matchedRule ?? 'destructive',
              category: 'destructive',
            });
            unverifiedByKey.set(fk, 'destructive recheck route blocked by safety guard');
            continue;
          }
        }
      }
      if (f.viewport && !configuredVpNames.has(f.viewport)) {
        unverifiedByKey.set(fk, `viewport "${f.viewport}" excluded by --viewports`);
        continue;
      }
      const list = byRoute.get(rUrl) ?? [];
      list.push(f);
      byRoute.set(rUrl, list);
    }
  }

  const MAX_RECHECK_ROUTES = 25;
  const routeEntries = Array.from(byRoute.entries());
  for (let i = 0; i < routeEntries.length; i += 1) {
    throwIfHardTimedOut();
    const [rUrl, priorItems] = routeEntries[i]!;
    if (i >= MAX_RECHECK_ROUTES || (i > 0 && Date.now() >= globalDeadline)) {
      const skipReason =
        i >= MAX_RECHECK_ROUTES
          ? `exceeded ${MAX_RECHECK_ROUTES}-route recheck cap`
          : 'duration budget exhausted before route recheck';
      for (const item of priorItems) {
        unverifiedByKey.set(findingRecheckKey(item), skipReason);
      }
      continue;
    }

    let navDocResp = i === 0 && urlsMatchExactRoute(rUrl, startingExercisedUrl) ? initialDocResponse : undefined;
    let effectiveRouteUrl = rUrl;
    if (!urlsMatchExactRoute(rUrl, mainDriver.getExercisedUrl())) {
      if (attached) onAttachedTabNavigatedAway();
      try {
        // Allow legitimate same-origin redirects (301/302) on recheck while enforcing origin lock (Life R2-6)
        const nav = await mainDriver.navigateAndWait(rUrl);
        navDocResp = nav.response;
        effectiveRouteUrl = normalizeExercisedUrl(nav.finalHref, rUrl, parsedTarget);
      } catch (navErr) {
        throwIfHardTimedOut();
        isolation.throwIfChildIsolationFailed();
        const msg = navErr instanceof Error ? navErr.message : String(navErr);
        if (
          /Rattle hard timeout|Rattle run aborted|CDP (?:client|socket) (?:is )?(?:closed|not open)|WebSocket is not open/i.test(
            msg,
          ) ||
          mainDriver.tabCdp.isClosed() ||
          Boolean(isolation.getBrowserCdp()?.isClosed())
        ) {
          throw navErr;
        }
        if (/cross-origin|outside target origin/i.test(msg)) {
          traceLog.emit({
            type: 'GuardSkipped',
            ts: Date.now(),
            route: routePathOf(rUrl),
            selector: rUrl,
            text: routePathOf(rUrl),
            reason: msg,
            matchedRule: 'cdp-origin-lock',
            category: 'external-origin',
          });
        }
        for (const item of priorItems) {
          unverifiedByKey.set(findingRecheckKey(item), `navigation failed during recheck: ${msg}`);
        }
        continue;
      }

      if (!options.allowDestructive) {
        const postRedirGuard = checkDestructiveControl({
          href: effectiveRouteUrl,
          text: routePathOf(effectiveRouteUrl),
        });
        if (postRedirGuard.blocked) {
          traceLog.emit({
            type: 'GuardSkipped',
            ts: Date.now(),
            route: routePathOf(rUrl),
            selector: effectiveRouteUrl,
            text: routePathOf(effectiveRouteUrl),
            reason: postRedirGuard.reason ?? 'Post-redirect destructive recheck destination blocked',
            matchedRule: postRedirGuard.matchedRule ?? 'destructive',
            category: 'destructive',
          });
          for (const item of priorItems) {
            unverifiedByKey.set(
              findingRecheckKey(item),
              'destructive post-redirect route blocked by safety guard',
            );
          }
          continue;
        }
      }
    }

    const remMs = globalDeadline - Date.now();
    if (i > 0 && remMs < 500) {
      for (const item of priorItems) {
        unverifiedByKey.set(findingRecheckKey(item), 'duration budget exhausted before route recheck');
      }
      continue;
    }

    const perRouteMs = Math.max(
      1_500,
      Math.floor(Math.max(1_500, remMs) / Math.max(1, Math.min(MAX_RECHECK_ROUTES, routeEntries.length) - i)),
    );

    // Keep routeLabel as the requested route path so judge.ts Pass 3 matches prior item.route across 302 redirects!
    await mainDriver.auditRoute({
      routeUrl: effectiveRouteUrl,
      routeLabel: routePathOf(rUrl),
      routeBudgetMs: perRouteMs,
      initialDocResp: navDocResp,
      recheckFilter: buildRecheckFilterForFindings(priorItems),
    });
  }

  traceLog.emit({
    type: 'RecheckContextRecorded',
    ts: Date.now(),
    sourceReportPath: options.onlyFailedFrom!,
    previousFindings: previousRecheckState.findings,
    unverifiedByKey: Object.fromEntries(unverifiedByKey.entries()),
  });
}

export interface CrawlRunnerContext {
  options: RattleOptions;
  maxRoutes: number;
  startingExercisedUrl: string;
  initialDocResponse: TrackedResponse | undefined;
  targetOrigin: string;
  targetIsLocalhost: boolean;
  parsedTarget: URL;
  allowWrites: boolean;
  attached: boolean;
  onAttachedTabNavigatedAway: () => void;
  mainDriver: RouteDriver;
  isolation: CdpIsolationController;
  traceLog: TraceLog;
  crawlQueuedRouteKeys: Set<string>;
  getChaosStartTime: () => number;
  globalDeadline: number;
  throwIfHardTimedOut: () => void;
  progress: (msg: string) => void;
}

export interface CrawlExecutionSummary {
  extraRequestsObserved: number;
  workerCoverageSummaries: JsCoverageSummary[];
  findingScreenshots: Map<string, string>;
}

interface QueuedCrawlRoute {
  orderIndex: number;
  url: string;
  canonicalKey: string;
  sourceRouteLabel: string;
}

interface DiscoveredWaveLink {
  parentOrderIndex: number;
  linkIndex: number;
  url: string;
  key: string;
  sourceRouteLabel: string;
}

interface CdpCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  session?: boolean;
  sameSite?: string;
}

interface CdpCookieParam {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
}

interface CrawlWorkerSlot {
  slotIdx: number;
  tabKey: string;
  tabEndpoint: TabProxyEndpoint | null;
  browserContextId: string | null;
  workerTargetId: string | null;
  workerSessionId: string | null;
  tabCdp: TabCdpAdapter | null;
  workerDriver: RouteDriver | null;
  started: boolean;
}

/**
 * Deterministic 32-bit FNV-1a route PRNG seed derived from `(baseSeed, canonicalRouteKey)`
 * so identical routes always receive identical seeds regardless of sibling latency.
 */
function deriveRouteSeed(baseSeed: number, canonicalRouteKey: string): number {
  let hash = (0x811c9dc5 ^ (baseSeed >>> 0)) >>> 0;
  hash = Math.imul(hash, 0x01000193) >>> 0;
  for (let i = 0; i < canonicalRouteKey.length; i += 1) {
    hash ^= canonicalRouteKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash || 1;
}

function normalizeCookieHost(host: string): string {
  return host.trim().replace(/^\.+/, '').replace(/^\[|\]$/g, '').toLowerCase();
}

async function readSameOriginRoute0Cookies(
  tabCdp: TabCdpAdapter,
  targetOrigin: string,
  startingUrl: string,
  targetHostname: string,
): Promise<CdpCookieParam[]> {
  try {
    const urls = startingUrl && startingUrl !== targetOrigin ? [targetOrigin, startingUrl] : [targetOrigin];
    const res = await tabCdp.send<{ cookies?: CdpCookie[] }>('Network.getCookies', { urls }, 5_000);
    const rawCookies = Array.isArray(res?.cookies) ? res.cookies : [];
    const expectedHost = normalizeCookieHost(targetHostname);
    const deduped = new Map<string, CdpCookieParam>();

    for (const c of rawCookies) {
      if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') continue;
      const rawDomain = typeof c.domain === 'string' ? c.domain.trim() : '';
      const normDomain = normalizeCookieHost(rawDomain);
      if (normDomain && normDomain !== expectedHost) continue;

      const cookiePath = typeof c.path === 'string' && c.path.length > 0 ? c.path : '/';
      const param: CdpCookieParam = {
        name: c.name,
        value: c.value,
        url: targetOrigin,
        path: cookiePath,
      };
      if (rawDomain.startsWith('.')) {
        param.domain = rawDomain;
      }
      if (typeof c.secure === 'boolean') param.secure = c.secure;
      if (typeof c.httpOnly === 'boolean') param.httpOnly = c.httpOnly;
      if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') {
        param.sameSite = c.sameSite;
      }
      if (!c.session && typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0) {
        param.expires = c.expires;
      }

      const key = `${rawDomain}::${cookiePath}::${c.name}`;
      deduped.set(key, param);
    }

    return Array.from(deduped.values());
  } catch {
    return [];
  }
}

/**
 * Bounded multi-tab parallel `--crawl` engine over ONE multiplexed browser WebSocket.
 *
 * - Default `concurrency = options.concurrency ?? 4`, forced to `1` for `--attach`,
 *   `--record-gif`, `--record-apng`, `--login`, or when `browserCdp` is unavailable.
 * - Executes in deterministic BFS depth waves (`Wave 0`, `Wave 1`, ...) sorted by
 *   `(parentOrderIndex, linkIndex)` with FNV-1a `(seed, canonicalRouteKey)` PRNG seeding.
 * - Shares Route 0 same-origin cookies with isolated worker `BrowserContext`s before navigation.
 * - Settles all parallel slots via `Promise.allSettled` and cleanly tears down every worker
 *   `BrowserContext` and `TabProxyEndpoint` before propagating any rejection.
 */
export async function runCrawl(ctx: CrawlRunnerContext): Promise<CrawlExecutionSummary> {
  const {
    options,
    maxRoutes,
    startingExercisedUrl,
    initialDocResponse,
    targetOrigin,
    targetIsLocalhost,
    parsedTarget,
    allowWrites,
    attached,
    onAttachedTabNavigatedAway,
    mainDriver,
    isolation,
    traceLog,
    crawlQueuedRouteKeys,
    getChaosStartTime,
    globalDeadline,
    throwIfHardTimedOut,
    progress,
  } = ctx;

  const requestedConcurrency = options.concurrency ?? 4;
  const clampedConcurrency = Math.max(1, Math.min(6, Math.floor(requestedConcurrency)));
  const browserCdp = isolation.getBrowserCdp();
  const effectiveConcurrency =
    attached ||
    Boolean(options.recordGifPath) ||
    Boolean(options.recordApngPath) ||
    Boolean(options.loginWait) ||
    !browserCdp
      ? 1
      : Math.min(clampedConcurrency, maxRoutes);

  let nextOrderIndex = 1;
  const startingRouteKey = normalizeCrawlRouteKey(startingExercisedUrl);
  const visitedRouteKeys = new Set<string>([startingRouteKey]);
  const auditedRouteKeys = new Set<string>([startingRouteKey]);
  crawlQueuedRouteKeys.add(startingRouteKey);

  const collectDiscoveredLinks = async (
    driver: RouteDriver,
    sourceRouteLabel: string,
    parentOrderIndex: number,
    emitSkip: (ev: TraceEventInput) => void,
  ): Promise<DiscoveredWaveLink[]> => {
    const discovered = await driver.discoverRoutes();
    const collected: DiscoveredWaveLink[] = [];
    const seenLocalKeys = new Set<string>();

    for (let linkIndex = 0; linkIndex < discovered.length; linkIndex += 1) {
      const cand = discovered[linkIndex]!;
      const key = normalizeCrawlRouteKey(cand.url);
      if (visitedRouteKeys.has(key) || seenLocalKeys.has(key)) continue;
      if (!isWithinAllowedOrigin(cand.url, targetOrigin)) continue;
      if (!options.allowDestructive) {
        const g = checkDestructiveControl(
          cand.candidate ?? {
            text: cand.text,
            href: cand.url,
          },
        );
        if (g.blocked) {
          emitSkip({
            type: 'GuardSkipped',
            ts: Date.now(),
            route: sourceRouteLabel,
            selector: cand.selector || cand.url,
            text: cand.text || cand.url,
            reason: g.reason ?? 'Destructive crawl route blocked',
            matchedRule: g.matchedRule ?? 'destructive',
            category: 'destructive',
          });
          continue;
        }
      }
      seenLocalKeys.add(key);
      if (visitedRouteKeys.size + collected.length < maxRoutes * 2) {
        crawlQueuedRouteKeys.add(key);
      }
      collected.push({
        parentOrderIndex,
        linkIndex,
        url: cand.url,
        key,
        sourceRouteLabel,
      });
    }
    return collected;
  };

  const promoteDiscoveredToWave = (links: DiscoveredWaveLink[]): QueuedCrawlRoute[] => {
    links.sort((a, b) => a.parentOrderIndex - b.parentOrderIndex || a.linkIndex - b.linkIndex);
    const wave: QueuedCrawlRoute[] = [];
    for (const link of links) {
      if (visitedRouteKeys.size >= maxRoutes * 2) break;
      if (visitedRouteKeys.has(link.key)) continue;
      visitedRouteKeys.add(link.key);
      crawlQueuedRouteKeys.add(link.key);
      wave.push({
        orderIndex: nextOrderIndex++,
        url: link.url,
        canonicalKey: link.key,
        sourceRouteLabel: link.sourceRouteLabel,
      });
    }
    return wave;
  };

  // Wave 0: Route 0 always runs on the main tab first (discovering links BEFORE chaos clicks!)
  const startLabel = routePathOf(startingExercisedUrl);
  const wave0Discovered = await collectDiscoveredLinks(mainDriver, startLabel, 0, (ev) => traceLog.emit(ev));
  let currentWave = promoteDiscoveredToWave(wave0Discovered);
  let nextWaveRaw: DiscoveredWaveLink[] = [];

  const initialEstimatedRoutes = Math.min(maxRoutes, 1 + currentWave.length);
  const route0BudgetMs = Math.max(
    3_000,
    Math.floor(
      (Math.max(3_000, globalDeadline - Date.now()) / Math.max(1, initialEstimatedRoutes)) *
        (effectiveConcurrency > 1 ? Math.min(effectiveConcurrency, 2) : 1),
    ),
  );
  await mainDriver.auditRoute({
    routeUrl: startingExercisedUrl,
    routeLabel: startLabel,
    routeBudgetMs: route0BudgetMs,
    initialDocResp: initialDocResponse,
  });

  // LIFE-3: Capture Route-0 same-origin cookies so parallel worker BrowserContexts share session/CSRF auth state
  let sharedRoute0Cookies: CdpCookieParam[] = [];
  if (effectiveConcurrency > 1 && browserCdp) {
    sharedRoute0Cookies = await readSameOriginRoute0Cookies(
      mainDriver.tabCdp,
      targetOrigin,
      startingExercisedUrl,
      parsedTarget.hostname,
    );
  }

  let auditedCount = 1;
  let claimedCount = 1;
  let extraRequestsObserved = 0;
  const workerCoverageSummaries: JsCoverageSummary[] = [];
  const workerFindingScreenshots = new Map<string, string>();

  /**
   * Shared per-route navigation + guard + discovery + audit routine used by both sequential and parallel slots.
   */
  const executeQueuedRoute = async (
    driver: RouteDriver,
    item: QueuedCrawlRoute,
    claimedNumber: number,
    remainingWaveCount: number,
    parallelSlots: number,
    emitEvent: (ev: TraceEventInput) => void,
    isMainTab: boolean,
  ): Promise<{ committed: boolean; discoveredLinks: DiscoveredWaveLink[]; settledKey?: string }> => {
    let nextUrl = item.url;
    const navStartedAt = Date.now();
    let navDocResp: TrackedResponse | undefined;

    progress(`Crawling route ${Math.min(claimedNumber, maxRoutes)}/${maxRoutes}: ${routePathOf(nextUrl)}...`);
    if (isMainTab && attached) onAttachedTabNavigatedAway();

    let settledKey = item.canonicalKey;
    try {
      const nav = await driver.navigateAndWait(nextUrl);
      navDocResp = nav.response;
      nextUrl = normalizeExercisedUrl(nav.finalHref, nextUrl, parsedTarget);

      // Sec R2-1: Block post-redirect destructive crawl destinations before discovering routes or clicking
      if (!options.allowDestructive) {
        const postRedirGuard = checkDestructiveControl({ href: nextUrl, text: routePathOf(nextUrl) });
        if (postRedirGuard.blocked) {
          emitEvent({
            type: 'GuardSkipped',
            ts: Date.now(),
            route: item.sourceRouteLabel,
            selector: nextUrl,
            text: routePathOf(nextUrl),
            reason: postRedirGuard.reason ?? 'Post-redirect destructive crawl destination blocked',
            matchedRule: postRedirGuard.matchedRule ?? 'destructive',
            category: 'destructive',
          });
          const blockedKey = normalizeCrawlRouteKey(nextUrl);
          visitedRouteKeys.add(blockedKey);
          crawlQueuedRouteKeys.add(blockedKey);
          return { committed: false, discoveredLinks: [] };
        }
      }

      settledKey = normalizeCrawlRouteKey(nextUrl);
      if (auditedRouteKeys.has(settledKey)) {
        return { committed: false, discoveredLinks: [], settledKey };
      }
      auditedRouteKeys.add(settledKey);
      visitedRouteKeys.add(settledKey);
      crawlQueuedRouteKeys.add(settledKey);
    } catch (navErr) {
      throwIfHardTimedOut();
      isolation.throwIfChildIsolationFailed();
      const msg = navErr instanceof Error ? navErr.message : String(navErr);
      // R2-LIFE-1: Never swallow closed CDP transport / Chrome crash / SIGINT as per-route INITIAL_HTTP_ERROR
      if (
        /Rattle hard timeout|Rattle run aborted|CDP (?:client|socket) (?:is )?(?:closed|not open)|WebSocket is not open/i.test(
          msg,
        ) ||
        driver.tabCdp.isClosed() ||
        Boolean(browserCdp?.isClosed())
      ) {
        throw navErr;
      }
      if (/cross-origin|outside target origin/i.test(msg)) {
        emitEvent({
          type: 'GuardSkipped',
          ts: Date.now(),
          route: item.sourceRouteLabel,
          selector: nextUrl,
          text: routePathOf(nextUrl),
          reason: msg,
          matchedRule: 'cdp-origin-lock',
          category: 'external-origin',
        });
        return { committed: false, discoveredLinks: [] };
      }
      // Life R2-5: Record navigation failures (e.g. ERR_TOO_MANY_REDIRECTS) as P0 INITIAL_HTTP_ERROR & continue!
      const failedRoute = routePathOf(nextUrl);
      const now = Date.now();
      emitEvent({
        type: 'RouteEntered',
        ts: navStartedAt,
        route: failedRoute,
        url: nextUrl,
        navError: msg,
      });
      emitEvent({
        type: 'RouteCompleted',
        ts: now,
        route: failedRoute,
        url: nextUrl,
        controlsDiscovered: 0,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: true,
        durationMs: Math.max(0, now - navStartedAt),
      });
      auditedRouteKeys.add(normalizeCrawlRouteKey(nextUrl));
      return { committed: true, discoveredLinks: [] };
    }

    if (settledKey !== item.canonicalKey) {
      driver.setPrng(createPrng(deriveRouteSeed(options.seed, settledKey)));
    }

    const label = routePathOf(nextUrl);
    const discoveredLinks = await collectDiscoveredLinks(driver, label, item.orderIndex, emitEvent);

    const remainingGlobalMs = Math.max(3_000, globalDeadline - Date.now());
    const remainingSlots = Math.max(1, maxRoutes - auditedCount);
    const remainingWork = Math.min(remainingSlots, Math.max(1, remainingWaveCount));
    const perRouteBudgetMs = Math.max(
      3_000,
      Math.floor((remainingGlobalMs * parallelSlots) / Math.max(1, remainingWork)),
    );

    await driver.auditRoute({
      routeUrl: nextUrl,
      routeLabel: label,
      routeBudgetMs: perRouteBudgetMs,
      initialDocResp: navDocResp,
    });
    return { committed: true, discoveredLinks, settledKey };
  };

  const teardownWorkerSlot = async (slot: CrawlWorkerSlot): Promise<void> => {
    if (slot.workerDriver) {
      extraRequestsObserved += slot.workerDriver.getRequestsObservedCount();
      const cov = slot.workerDriver.getCoverageSummary();
      if (cov && cov.enabled) {
        workerCoverageSummaries.push(cov);
      }
      for (const [k, v] of slot.workerDriver.getFindingScreenshots().entries()) {
        if (!workerFindingScreenshots.has(k)) {
          workerFindingScreenshots.set(k, v);
        }
      }
    }

    isolation.unregisterTabProxySink(slot.tabKey);
    if (slot.workerDriver) {
      await slot.workerDriver.dispose().catch(() => {});
      slot.workerDriver = null;
    }
    if (slot.workerSessionId && browserCdp) {
      await isolation.detachWorkerTabFetch(slot.workerSessionId).catch(() => {});
      await browserCdp
        .send('Target.detachFromTarget', { sessionId: slot.workerSessionId }, 2_000)
        .catch(() => {});
      slot.workerSessionId = null;
    }
    if (slot.workerTargetId && browserCdp) {
      await browserCdp
        .send('Target.closeTarget', { targetId: slot.workerTargetId }, 2_000)
        .catch(() => {});
      isolation.unregisterCrawlerWorkerTarget(slot.workerTargetId);
      slot.workerTargetId = null;
    }
    if (slot.browserContextId && browserCdp) {
      await browserCdp
        .send('Target.disposeBrowserContext', { browserContextId: slot.browserContextId }, 2_000)
        .catch(() => {});
      isolation.unregisterCrawlerWorkerContext(slot.browserContextId);
      slot.browserContextId = null;
    }
    if (slot.tabEndpoint) {
      await slot.tabEndpoint.close().catch(() => {});
      slot.tabEndpoint = null;
    }
  };

  const createWorkerSlot = async (slotIdx: number): Promise<CrawlWorkerSlot | null> => {
    if (!browserCdp) return null;
    const slot: CrawlWorkerSlot = {
      slotIdx,
      tabKey: `crawl-worker-${slotIdx}`,
      tabEndpoint: null,
      browserContextId: null,
      workerTargetId: null,
      workerSessionId: null,
      tabCdp: null,
      workerDriver: null,
      started: false,
    };

    try {
      if (isolation.proxy) {
        slot.tabEndpoint = await isolation.proxy.createTabEndpoint(slot.tabKey);
      }

      const createCtxParams: Record<string, unknown> = { disposeOnDetach: true };
      if (slot.tabEndpoint) {
        createCtxParams.proxyServer = slot.tabEndpoint.proxyUrl;
        createCtxParams.proxyBypassList = '<-loopback>';
      }
      const ctxRes = await browserCdp.send<{ browserContextId?: string }>(
        'Target.createBrowserContext',
        createCtxParams,
        5_000,
      );
      if (!ctxRes.browserContextId) {
        throw new Error('Target.createBrowserContext returned no browserContextId');
      }
      slot.browserContextId = ctxRes.browserContextId;
      isolation.registerCrawlerWorkerContext(slot.browserContextId);

      const targetRes = await browserCdp.send<{ targetId?: string }>(
        'Target.createTarget',
        { url: 'about:blank', browserContextId: slot.browserContextId },
        5_000,
      );
      if (!targetRes.targetId) {
        throw new Error('Target.createTarget returned no targetId');
      }
      slot.workerTargetId = targetRes.targetId;
      isolation.registerCrawlerWorkerTarget(slot.workerTargetId);

      const attachRes = await browserCdp.send<{ sessionId?: string }>(
        'Target.attachToTarget',
        { targetId: slot.workerTargetId, flatten: true },
        5_000,
      );
      if (!attachRes.sessionId) {
        throw new Error('Target.attachToTarget returned no sessionId');
      }
      slot.workerSessionId = attachRes.sessionId;

      const tabCdp = new TabCdpAdapter(browserCdp, slot.workerSessionId);
      slot.tabCdp = tabCdp;
      const workerDriver = new RouteDriver({
        tabCdp,
        tabTargetId: slot.workerTargetId,
        isolation,
        options,
        parsedTarget,
        targetOrigin,
        targetIsLocalhost,
        allowWrites,
        prng: createPrng(options.seed),
        isWorkerTab: true,
        crawlQueuedRouteKeys,
        getChaosStartTime,
        getGlobalDeadline: () => globalDeadline,
        throwIfHardTimedOut,
        progress,
        emitTrace: () => {},
      });
      slot.workerDriver = workerDriver;

      const workerSink = workerDriver.getTraceSink();
      isolation.registerTabProxySink(slot.tabKey, workerSink);
      await isolation.attachWorkerTabFetch(slot.workerSessionId, workerSink, () => workerDriver.getMainFrameId());
      await workerDriver.initDomains();

      // LIFE-3: Seed Route 0 same-origin cookies BEFORE navigating the worker tab to its first route
      if (sharedRoute0Cookies.length > 0) {
        await tabCdp.send('Network.setCookies', { cookies: sharedRoute0Cookies }, 5_000).catch(() => {});
      }

      await workerDriver.startV8Coverage();
      slot.started = true;
      return slot;
    } catch {
      // If a worker fails purely during setup before running routes, tear down cleanly so mainSlot handles remaining work
      await teardownWorkerSlot(slot).catch(() => {});
      return null;
    }
  };

  const workers: CrawlWorkerSlot[] = [];
  let fatalWorkerError: unknown = null;

  try {
    while (auditedCount < maxRoutes && !fatalWorkerError) {
      throwIfHardTimedOut();
      isolation.throwIfChildIsolationFailed();
      if (globalDeadline - Date.now() < 2_500) break;

      if (currentWave.length === 0) {
        if (nextWaveRaw.length === 0) break;
        currentWave = promoteDiscoveredToWave(nextWaveRaw);
        nextWaveRaw = [];
        if (currentWave.length === 0) break;
      }

      const remainingBudgetSlots = maxRoutes - auditedCount;
      const waveBatch = currentWave.splice(0, remainingBudgetSlots);
      if (waveBatch.length === 0) break;

      // Sequential path when concurrency === 1, batch has 1 route, or no browserCdp
      if (effectiveConcurrency <= 1 || waveBatch.length <= 1 || !browserCdp) {
        for (let idx = 0; idx < waveBatch.length; idx += 1) {
          throwIfHardTimedOut();
          isolation.throwIfChildIsolationFailed();
          if (globalDeadline - Date.now() < 2_500) break;
          if (auditedCount >= maxRoutes) break;

          const item = waveBatch[idx]!;
          const claimed = ++claimedCount;
          mainDriver.setPrng(createPrng(deriveRouteSeed(options.seed, item.canonicalKey)));
          const res = await executeQueuedRoute(
            mainDriver,
            item,
            claimed,
            Math.max(1, waveBatch.length - idx + currentWave.length),
            1,
            (ev) => traceLog.emit(ev),
            true,
          );
          if (res.discoveredLinks.length > 0) {
            nextWaveRaw.push(...res.discoveredLinks);
          }
          if (res.committed) {
            auditedCount += 1;
          }
        }
        continue;
      }

      // Parallel BFS Wave Execution over ONE multiplexed browser WebSocket
      const desiredWorkers = Math.min(effectiveConcurrency - 1, waveBatch.length - 1);
      if (workers.length < desiredWorkers) {
        const needed = desiredWorkers - workers.length;
        const baseIdx = workers.length + 1;
        const created = await Promise.allSettled(
          Array.from({ length: needed }, (_, i) => createWorkerSlot(baseIdx + i)),
        );
        for (const entry of created) {
          if (entry.status === 'fulfilled' && entry.value) {
            workers.push(entry.value);
          }
        }
        throwIfHardTimedOut();
        isolation.throwIfChildIsolationFailed();
      }

      const activeWorkers = workers.slice(0, Math.min(workers.length, waveBatch.length - 1));
      const totalActiveSlots = 1 + activeWorkers.length;

      let batchCursor = 0;
      const claimNextInWave = (): { item: QueuedCrawlRoute; claimed: number } | null => {
        if (fatalWorkerError) return null;
        if (batchCursor >= waveBatch.length) return null;
        const item = waveBatch[batchCursor++]!;
        const claimed = ++claimedCount;
        return { item, claimed };
      };

      const bufferedByOrderIndex = new Map<number, TraceEventInput[]>();
      const waveDiscovered: DiscoveredWaveLink[] = [];
      const minOrderIndexBySettledKey = new Map<string, number>();
      const committedOrderIndexBySettledKey = new Map<string, number>();
      let waveCommitted = 0;

      const recordWaveSettled = (settledKey: string | undefined, orderIndex: number, committed: boolean) => {
        if (!settledKey) return;
        const prevMin = minOrderIndexBySettledKey.get(settledKey);
        if (prevMin === undefined || orderIndex < prevMin) {
          minOrderIndexBySettledKey.set(settledKey, orderIndex);
        }
        if (committed) {
          committedOrderIndexBySettledKey.set(settledKey, orderIndex);
        }
      };

      const runMainSlot = async (): Promise<void> => {
        try {
          while (!fatalWorkerError) {
            throwIfHardTimedOut();
            isolation.throwIfChildIsolationFailed();
            if (globalDeadline - Date.now() < 2_500) break;

            const next = claimNextInWave();
            if (!next) break;

            const { item, claimed } = next;
            const routeEvents: TraceEventInput[] = [];
            mainDriver.setTraceEmitter((ev) => routeEvents.push(ev));
            mainDriver.setCurrentRouteLabel(routePathOf(item.url));
            mainDriver.setPrng(createPrng(deriveRouteSeed(options.seed, item.canonicalKey)));

            try {
              const res = await executeQueuedRoute(
                mainDriver,
                item,
                claimed,
                Math.max(1, waveBatch.length - batchCursor + 1 + currentWave.length),
                totalActiveSlots,
                (ev) => routeEvents.push(ev),
                true,
              );
              await isolation.drainWsBlocked(mainDriver.tabCdp, mainDriver.getTraceSink());
              isolation.drainProxyEvents();
              recordWaveSettled(res.settledKey, item.orderIndex, res.committed);
              if (res.discoveredLinks.length > 0) {
                waveDiscovered.push(...res.discoveredLinks);
              }
              if (res.committed) {
                waveCommitted += 1;
              }
            } catch (err) {
              if (!fatalWorkerError) fatalWorkerError = err;
              throw err;
            } finally {
              if (routeEvents.length > 0) {
                bufferedByOrderIndex.set(item.orderIndex, routeEvents);
              }
            }
          }
        } finally {
          mainDriver.setTraceEmitter((ev) => traceLog.emit(ev));
        }
      };

      const runWorkerSlot = async (slot: CrawlWorkerSlot): Promise<void> => {
        const workerDriver = slot.workerDriver!;
        const tabCdp = slot.tabCdp!;
        while (!fatalWorkerError) {
          throwIfHardTimedOut();
          isolation.throwIfChildIsolationFailed();
          if (globalDeadline - Date.now() < 2_500) break;

          const next = claimNextInWave();
          if (!next) break;

          const { item, claimed } = next;
          const routeEvents: TraceEventInput[] = [];
          workerDriver.setTraceEmitter((ev) => routeEvents.push(ev));
          workerDriver.setCurrentRouteLabel(routePathOf(item.url));
          workerDriver.setPrng(createPrng(deriveRouteSeed(options.seed, item.canonicalKey)));

          try {
            const res = await executeQueuedRoute(
              workerDriver,
              item,
              claimed,
              Math.max(1, waveBatch.length - batchCursor + 1 + currentWave.length),
              totalActiveSlots,
              (ev) => routeEvents.push(ev),
              false,
            );
            await isolation.drainWsBlocked(tabCdp, workerDriver.getTraceSink());
            isolation.drainProxyEvents();
            recordWaveSettled(res.settledKey, item.orderIndex, res.committed);
            if (res.discoveredLinks.length > 0) {
              waveDiscovered.push(...res.discoveredLinks);
            }
            if (res.committed) {
              waveCommitted += 1;
            }
          } catch (err) {
            if (!fatalWorkerError) fatalWorkerError = err;
            throw err;
          } finally {
            if (routeEvents.length > 0) {
              bufferedByOrderIndex.set(item.orderIndex, routeEvents);
            }
          }
        }
      };

      // LIFE-1: Settle every parallel slot before tearing down workers or propagating the first rejection
      const settled = await Promise.allSettled([
        runMainSlot(),
        ...activeWorkers.map((slot) => runWorkerSlot(slot)),
      ]);
      for (const entry of settled) {
        if (entry.status === 'rejected' && !fatalWorkerError) {
          fatalWorkerError = entry.reason;
        }
      }
      if (fatalWorkerError) {
        throw fatalWorkerError;
      }

      // R2-LIFE-2: When two non-adjacent routes in the same parallel wave redirect (302) to the
      // same settled destination, re-key both buffered trace events and discovered child links to
      // the minimum discovery orderIndex in that wave so ordering & cutoff are 100% deterministic!
      const remappedOrder = new Map<number, number>();
      for (const [settledKey, committedIdx] of committedOrderIndexBySettledKey.entries()) {
        const minIdx = minOrderIndexBySettledKey.get(settledKey);
        if (minIdx !== undefined && minIdx < committedIdx) {
          remappedOrder.set(committedIdx, minIdx);
        }
      }
      if (remappedOrder.size > 0) {
        for (const [fromIdx, toIdx] of remappedOrder.entries()) {
          const evs = bufferedByOrderIndex.get(fromIdx);
          if (evs) {
            const existingAtTarget = bufferedByOrderIndex.get(toIdx);
            bufferedByOrderIndex.delete(fromIdx);
            bufferedByOrderIndex.set(toIdx, existingAtTarget ? [...existingAtTarget, ...evs] : evs);
          }
        }
        for (let i = 0; i < waveDiscovered.length; i += 1) {
          const link = waveDiscovered[i]!;
          const remapped = remappedOrder.get(link.parentOrderIndex);
          if (remapped !== undefined) {
            waveDiscovered[i] = { ...link, parentOrderIndex: remapped };
          }
        }
      }

      auditedCount += waveCommitted;
      if (waveDiscovered.length > 0) {
        nextWaveRaw.push(...waveDiscovered);
      }

      // Merge wave buffered TraceEvents into the main TraceLog in strict discovery order (100% deterministic!)
      const orderedEntries = Array.from(bufferedByOrderIndex.entries()).sort((a, b) => a[0] - b[0]);
      for (const [, events] of orderedEntries) {
        for (const ev of events) {
          traceLog.emit(ev);
        }
      }
    }
  } finally {
    mainDriver.setTraceEmitter((ev) => traceLog.emit(ev));
    await Promise.allSettled(workers.map((slot) => teardownWorkerSlot(slot)));
    crawlQueuedRouteKeys.clear();
  }

  return {
    extraRequestsObserved,
    workerCoverageSummaries,
    findingScreenshots: workerFindingScreenshots,
  };
}
