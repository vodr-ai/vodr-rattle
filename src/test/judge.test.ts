import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { launchOrAttachBrowser } from '../browser.js';
import { CdpClient, sleep } from '../cdp.js';
import {
  V8CoverageOracle,
  classifyClickCoverage,
  isVueInvokerWrapperSource,
} from '../coverage-oracle.js';
import type {
  BrokenAssetHit,
  LocalhostLeakHit,
  ModalXrayHit,
  OverflowHit,
  OverlapHit,
  PhantomZHit,
  TextClipHit,
} from '../detectors.js';
import { judgeTrace } from '../judge.js';
import {
  TRACE_SCHEMA_VERSION,
  TraceLog,
  formatTraceJsonl,
  parseTraceJsonl,
  type RunStartedEvent,
  type TraceEvent,
} from '../trace.js';
import {
  DEFAULT_VIEWPORTS,
  FINDING_SEVERITY,
  type BoundingBox,
  type FindingKind,
  type SourceAttribution,
} from '../types.js';

const BASE_TS = 1_730_000_000_000;
const BASE_RECT: BoundingBox = { x: 10, y: 20, width: 120, height: 36 };

function makeSource(selector: string, tagName = 'button', text = 'Label'): SourceAttribution {
  return {
    selector,
    tagName,
    text,
    componentName: 'TestWidget',
    sourceFile: 'src/TestWidget.tsx',
    sourceLine: 42,
    framework: 'react',
  };
}

function makeRunStarted(
  overrides: Partial<Omit<RunStartedEvent, 'schemaVersion' | 'type'>> = {},
): Omit<RunStartedEvent, 'schemaVersion'> {
  return {
    type: 'RunStarted',
    ts: BASE_TS,
    url: 'http://127.0.0.1:4173/',
    origin: 'http://127.0.0.1:4173',
    persona: 'raccoon',
    seed: 1337,
    version: '0.3.0',
    viewports: DEFAULT_VIEWPORTS,
    allowWrites: false,
    stubWrites200: false,
    allowDestructive: false,
    isolationMode: 'loopback-proxy+cdp',
    ...overrides,
  };
}

describe('judgeTrace — pure deterministic verdict projection', () => {
  it('projects ALL 21 FindingKinds with exact severity, sequential IDs, source, reproStep, screenshot, evidence, and dedup', () => {
    const log = new TraceLog();
    let t = BASE_TS;
    const nextTs = () => (t += 10);

    log.emit(makeRunStarted({ ts: t }));

    // 1. INITIAL_HTTP_ERROR (P0) on entry
    log.emit({
      type: 'RouteEntered',
      ts: nextTs(),
      route: '/',
      url: 'http://127.0.0.1:4173/',
      initialHttpStatus: 503,
      initialDocUrl: 'http://127.0.0.1:4173/',
    });

    const overflowDesktop: OverflowHit = {
      selector: '#wide-table',
      text: 'Pricing Table',
      overflowPx: 140,
      viewportWidth: 1440,
      scrollWidth: 1580,
      cssCulprits: ['width: 1580px', 'white-space: nowrap'],
      rect: BASE_RECT,
      source: makeSource('#wide-table', 'table', 'Pricing Table'),
    };
    const overflowMobile: OverflowHit = {
      selector: '#hero-banner',
      text: 'Hero',
      overflowPx: 88,
      viewportWidth: 375,
      scrollWidth: 463,
      cssCulprits: ['min-width: 460px'],
      rect: BASE_RECT,
      source: makeSource('#hero-banner', 'section', 'Hero'),
    };
    const textClip: TextClipHit = {
      selector: '.card-title',
      text: 'Enterprise Annual Subscription Summary Title',
      clippedPx: 64,
      scrollWidth: 264,
      clientWidth: 200,
      cssDetail: 'overflow-x: hidden without text-overflow: ellipsis',
      rect: BASE_RECT,
      source: makeSource('.card-title', 'h3', 'Enterprise Annual Subscription Summary Title'),
    };
    const overlapMobile: OverlapHit = {
      selectorA: '#buy-btn',
      textA: 'Buy Now',
      selectorB: '#chat-fab',
      textB: 'Chat',
      iou: 0.42,
      overlapPercent: 42,
      rect: BASE_RECT,
      sourceA: makeSource('#buy-btn', 'button', 'Buy Now'),
      sourceB: makeSource('#chat-fab', 'button', 'Chat'),
    };
    const trappedModal: ModalXrayHit = {
      selector: '#billing-modal',
      text: 'Upgrade Plan',
      trapped: true,
      occludedBy: [{ selector: '#top-nav', tagName: 'header', zIndex: '50', position: 'fixed' }],
      clippingAncestors: [
        { selector: '.shell-main', overflow: 'hidden', clippedPx: 48, edge: 'top' },
      ],
      stackingContexts: [
        { selector: '.shell-main', reason: 'transform: translateZ(0)', zIndex: '1' },
      ],
      phantomZClasses: [],
      computedZIndex: 'auto',
      rect: BASE_RECT,
      source: makeSource('#billing-modal', 'div', 'Upgrade Plan'),
      causalSummary: 'Modal #billing-modal is trapped inside .shell-main stacking context (z:1)',
      causalChain: ['.shell-main creates stacking context via transform', '#top-nav (z:50) occludes modal'],
    };
    const phantomZ: PhantomZHit = {
      selector: '#toast-banner',
      text: 'Saved',
      phantomClass: 'z-9999',
      computedZIndex: 'auto',
      rect: BASE_RECT,
      source: makeSource('#toast-banner', 'div', 'Saved'),
    };
    const brokenAsset: BrokenAssetHit = {
      selector: 'img#hero-logo',
      src: 'http://127.0.0.1:4173/assets/missing-logo.png?v=2',
      alt: 'Brand Logo',
      rect: BASE_RECT,
      source: makeSource('img#hero-logo', 'img', 'Brand Logo'),
    };
    const localhostLeak: LocalhostLeakHit = {
      selector: 'a#dev-docs',
      attr: 'href',
      url: 'http://localhost:3001/internal-docs',
      rect: BASE_RECT,
      source: makeSource('a#dev-docs', 'a', 'Internal Docs'),
    };

    // Desktop ViewportSwept:
    // 2. LAYOUT_OVERFLOW, 3. TEXT_CLIPPED, 4. PHANTOM_TAILWIND_Z, 5. TRAPPED_MODAL,
    // 6. BROKEN_ASSET, 7. HARDCODED_LOCALHOST_URL, 8. WHITE_SCREEN, 9. SOFT_404
    // (Overlap on desktop must NOT emit OVERLAPPING_CONTROLS since width > 480)
    log.emit({
      type: 'ViewportSwept',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      width: 1440,
      height: 900,
      overflows: [overflowDesktop],
      textClips: [textClip],
      overlaps: [overlapMobile],
      trappedModals: [trappedModal],
      phantomTailwindZ: [phantomZ],
      brokenAssets: [brokenAsset],
      localhostLeaks: [localhostLeak],
      whiteScreen: { bodyTextLengthBefore: 420, bodyTextLengthAfter: 0, detail: 'post-error render' },
      soft404: {
        isSoft404: true,
        reason: 'h1 says "404 Not Found"',
        title: '404 - Page Not Found',
        heading: '404 Not Found',
        bodyTextLen: 38,
      },
    });

    // Mobile ViewportSwept:
    // 10. MOBILE_OVERFLOW, 11. OVERLAPPING_CONTROLS
    // + duplicate TEXT_CLIPPED on same selector -> MUST dedup and record both viewports!
    log.emit({
      type: 'ViewportSwept',
      ts: nextTs(),
      route: '/',
      viewport: 'mobile-375',
      width: 375,
      height: 812,
      overflows: [overflowMobile],
      textClips: [textClip],
      overlaps: [overlapMobile],
      trappedModals: [],
      phantomTailwindZ: [],
      brokenAssets: [],
      localhostLeaks: [],
    });

    // 12. POTEMKIN_DEAD_BUTTON
    log.emit({
      type: 'ControlDiscovered',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#dead-btn',
      text: 'Export CSV',
      tag: 'button',
    });
    log.emit({
      type: 'ControlEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#dead-btn',
      text: 'Export CSV',
      tag: 'button',
      disposition: 'clicked',
      reason: 'CDP click dispatched',
      handlerKind: 'empty',
      v8ExecutedFns: 1,
      domChanged: false,
      networkChanged: false,
      navigated: false,
      writeBlocked: false,
      screenshot: 'iVBORw0KGgoAAAANSUhEUg==',
      sourceLocation: '<ExportButton> src/ExportButton.tsx:18',
    });

    // Real handler no-op -> 3rd verdict 'unsure' (MUST NOT emit POTEMKIN_DEAD_BUTTON!)
    log.emit({
      type: 'ControlEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#back-to-top',
      text: 'Back to top',
      tag: 'button',
      disposition: 'clicked',
      reason: 'handler ran cleanly at scrollY=0',
      handlerKind: 'real',
      v8ExecutedFns: 1,
      domChanged: false,
      networkChanged: false,
      navigated: false,
    });

    // 13. POTEMKIN_DEAD_LINK (placeholder #)
    log.emit({
      type: 'ControlDiscovered',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: 'a#dead-anchor',
      text: 'Changelog',
      tag: 'a',
      href: '#',
    });
    log.emit({
      type: 'ControlEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: 'a#dead-anchor',
      text: 'Changelog',
      tag: 'a',
      disposition: 'clicked',
      reason: 'CDP click dispatched',
      handlerKind: 'none',
      domChanged: false,
      navigated: false,
    });

    // 14. POTEMKIN_ALERT_STUB
    log.emit({
      type: 'ControlEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#alert-btn',
      text: 'Invite Team',
      tag: 'button',
      disposition: 'clicked',
      reason: 'CDP click dispatched',
      alertStubMessage: 'Coming soon!',
      domChanged: false,
    });

    // 15. POTEMKIN_CONSOLE_STUB
    log.emit({
      type: 'ControlEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#console-btn',
      text: 'Sync Calendar',
      tag: 'button',
      disposition: 'clicked',
      reason: 'CDP click dispatched',
      consoleStubMessage: 'TODO: wire up sync',
      domChanged: false,
    });

    // 16. KEYBOARD_INACCESSIBLE
    log.emit({
      type: 'ControlDiscovered',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: 'div#mouse-only-card',
      text: 'Open Details',
      tag: 'div',
      role: 'button',
      isNonSemantic: true,
    });
    log.emit({
      type: 'ControlEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: 'div#mouse-only-card',
      text: 'Open Details',
      tag: 'div',
      disposition: 'clicked',
      reason: 'CDP click dispatched',
      domChanged: true,
      keyboardInaccessible: true,
      keyboardReason: 'tabIndex=-1 (not focusable via Tab)',
    });

    // 17. UNCAUGHT_EXCEPTION (from RuntimeExceptionObserved + FormEvaluated dedup test)
    log.emit({
      type: 'RuntimeExceptionObserved',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      message: 'TypeError: Cannot read properties of null (reading "price")',
      stack: 'TypeError: Cannot read properties of null\n  at Checkout.tsx:91',
      selector: '#checkout-form',
      duringAction: 'form submit',
      sourceLocation: 'src/Checkout.tsx:91',
    });
    log.emit({
      type: 'FormEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#checkout-form',
      text: 'Submit Order',
      payloadsRun: 5,
      crashed: true,
      errorMessage: 'TypeError: Cannot read properties of null (reading "price")',
    });

    // 18. HYDRATION_MISMATCH
    log.emit({
      type: 'HydrationWarningObserved',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      frameworkLabel: 'React hydration mismatch',
      message: 'Hydration failed because the server rendered HTML did not match the client.',
    });

    // 19. SWALLOWED_HTTP_ERROR
    log.emit({
      type: 'SwallowedHttpErrorObserved',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      method: 'POST',
      url: 'http://127.0.0.1:4173/api/save',
      status: 500,
      selector: '#save-btn',
      text: 'Save Profile',
    });

    // 20. DOUBLE_CLICK_DUPLICATE_POST (duplicateCount >= 2 emits; duplicateCount === 1 does NOT)
    log.emit({
      type: 'DoubleClickEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#pay-btn',
      text: 'Pay Now',
      duplicateCount: 2,
      method: 'POST',
      path: '/api/charge',
    });
    log.emit({
      type: 'DoubleClickEvaluated',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      selector: '#debounced-btn',
      text: 'Debounced Save',
      duplicateCount: 1,
      method: 'POST',
      path: '/api/debounced',
    });

    // 21. SILENT_EMPTY_API
    log.emit({
      type: 'EmptyApiUnauthObserved',
      ts: nextTs(),
      route: '/',
      viewport: 'desktop-1440',
      method: 'GET',
      url: 'http://127.0.0.1:4173/api/projects',
      status: 200,
    });

    log.emit({
      type: 'JsCoverageRecorded',
      ts: nextTs(),
      scriptsTracked: 3,
      functionsExecuted: 18,
      totalFunctions: 24,
      coveragePct: 75,
    });

    log.emit({
      type: 'RouteCompleted',
      ts: nextTs(),
      route: '/',
      url: 'http://127.0.0.1:4173/',
      controlsDiscovered: 6,
      clicksExecuted: 10,
      formsFuzzed: 1,
      blockedCount: 0,
      hadInitialHttpError: true,
      durationMs: 1200,
    });

    log.emit({
      type: 'RunFinished',
      ts: nextTs(),
      durationMs: 1250,
    });

    // Round-trip through canonical JSONL serialization before judging!
    const roundTripped = parseTraceJsonl(formatTraceJsonl(log.events()));
    const report = judgeTrace(roundTripped);

    const all21Kinds = Object.keys(FINDING_SEVERITY) as FindingKind[];
    assert.equal(all21Kinds.length, 21);

    const foundKinds = new Set(report.findings.map((f) => f.kind));
    for (const kind of all21Kinds) {
      assert.ok(foundKinds.has(kind), `Expected FindingKind "${kind}" to be projected`);
    }
    assert.equal(report.findings.length, 21, `Expected exactly 21 deduplicated findings, got ${report.findings.length}`);

    // Verify sequential IDs R-001..R-021 and exact severities
    for (let i = 0; i < report.findings.length; i += 1) {
      const f = report.findings[i]!;
      assert.equal(f.id, `R-${String(i + 1).padStart(3, '0')}`);
      assert.equal(f.severity, FINDING_SEVERITY[f.kind]);
      assert.ok(f.reproStep.length > 0, `Missing reproStep on ${f.kind}`);
    }

    // Verify sourceLocation string parsing, screenshotBase64, and viewport dedup
    const deadBtn = report.findings.find((f) => f.kind === 'POTEMKIN_DEAD_BUTTON')!;
    assert.equal(deadBtn.selector, '#dead-btn');
    assert.equal(deadBtn.screenshotBase64, 'iVBORw0KGgoAAAANSUhEUg==');
    assert.equal(deadBtn.source?.componentName, 'ExportButton');
    assert.equal(deadBtn.source?.sourceFile, 'src/ExportButton.tsx');
    assert.equal(deadBtn.source?.sourceLine, 18);

    const clipped = report.findings.find((f) => f.kind === 'TEXT_CLIPPED')!;
    assert.deepEqual(clipped.evidence.viewports, ['desktop-1440', 'mobile-375']);

    // Verify 3rd verdict 'unsure' was counted without emitting a finding
    assert.equal(report.coverage.counts.unsure, 1);
    assert.ok(!report.findings.some((f) => f.selector === '#back-to-top'));

    // Verify jsCoverage & isolationMode & incognito & stats
    assert.deepEqual(report.jsCoverage, {
      enabled: true,
      scriptsTracked: 3,
      functionsExecuted: 18,
      totalFunctions: 24,
      coveragePct: 75,
    });
    assert.equal(report.isolationMode, 'loopback-proxy+cdp');
    assert.equal(report.incognito, true);
    assert.equal(report.stats.elapsedMs, 1250);
    assert.equal(report.stats.formsFuzzed, 1);
    assert.equal(report.stats.payloadsTested, 5);
    assert.equal(report.stats.doubleClicksTested, 2);
    assert.deepEqual(report.stats.viewportsAudited, ['1440x900', '375x812']);
    assert.equal(report.coverage.status, 'complete');
    assert.equal(report.scorecard.counts.total, 21);
    assert.equal(report.scorecard.counts.p0, 4);
    assert.equal(report.scorecard.counts.p1, 11);
    assert.equal(report.scorecard.counts.p2, 6);
  });

  it('enforces the exact Coverage Honesty matrix across single-route, multi-route crawl, occluded, and HTTP 500 cases', () => {
    // Case 1: Single-route 0-control page (no INITIAL_HTTP_ERROR) -> incomplete / no-controls-tested
    const zeroSingle = judgeTrace([
      { ...makeRunStarted(), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 100,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 0,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 90,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 110, durationMs: 110 },
    ]);
    assert.equal(zeroSingle.coverage.status, 'incomplete');
    assert.equal(zeroSingle.coverage.incompleteReason, 'no-controls-tested');
    assert.equal(zeroSingle.scorecard.score, null);
    assert.equal(zeroSingle.scorecard.grade, null);
    assert.equal(zeroSingle.routesAudited, undefined);

    // Case 2: Multi-route --crawl where static /about has 0 controls & 0 blocked while / has controls -> COMPLETE!
    const staticCrawl = judgeTrace([
      { ...makeRunStarted({ crawlMaxRoutes: 5 }), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 30,
        route: '/',
        viewport: 'desktop-1440',
        selector: '#cta',
        text: 'Start',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        domChanged: true,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 50,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 1,
        clicksExecuted: 1,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 40,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 60,
        route: '/about',
        url: 'http://127.0.0.1:4173/about',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 100,
        route: '/about',
        url: 'http://127.0.0.1:4173/about',
        controlsDiscovered: 0,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 40,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 120, durationMs: 120 },
    ]);
    assert.equal(staticCrawl.coverage.status, 'complete');
    assert.equal(staticCrawl.coverage.incompleteReason, undefined);
    assert.equal(staticCrawl.scorecard.score, 100);
    assert.equal(staticCrawl.scorecard.grade, 'A+');
    assert.equal(staticCrawl.routesAudited?.length, 2);
    assert.equal(staticCrawl.routesAudited?.[0]?.coverageStatus, 'complete');
    assert.equal(staticCrawl.routesAudited?.[1]?.coverageStatus, 'complete');

    // Case 3: Multi-route --crawl where ALL routes have 0 controls -> incomplete / no-controls-tested
    const allZeroCrawl = judgeTrace([
      { ...makeRunStarted({ crawlMaxRoutes: 5 }), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 40,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 0,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 30,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 50,
        route: '/terms',
        url: 'http://127.0.0.1:4173/terms',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 80,
        route: '/terms',
        url: 'http://127.0.0.1:4173/terms',
        controlsDiscovered: 0,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 30,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 90, durationMs: 90 },
    ]);
    assert.equal(allZeroCrawl.coverage.status, 'incomplete');
    assert.equal(allZeroCrawl.coverage.incompleteReason, 'no-controls-tested');
    assert.equal(allZeroCrawl.scorecard.score, null);
    assert.equal(allZeroCrawl.scorecard.grade, null);

    // Case 4: Multi-route --crawl where 1 route has an occluded control -> incomplete / blocked-controls
    const occludedCrawl = judgeTrace([
      { ...makeRunStarted({ crawlMaxRoutes: 5 }), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 20,
        route: '/',
        viewport: 'desktop-1440',
        selector: '#ok-btn',
        text: 'OK',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        domChanged: true,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 40,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 1,
        clicksExecuted: 1,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 30,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 50,
        route: '/settings',
        url: 'http://127.0.0.1:4173/settings',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 60,
        route: '/settings',
        viewport: 'desktop-1440',
        selector: '#hidden-save',
        text: 'Save',
        tag: 'button',
        disposition: 'blocked',
        reason: 'occluded at click point',
        blockedBy: '#cookie-wall',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 80,
        route: '/settings',
        url: 'http://127.0.0.1:4173/settings',
        controlsDiscovered: 1,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 1,
        hadInitialHttpError: false,
        durationMs: 30,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 90, durationMs: 90 },
    ]);
    assert.equal(occludedCrawl.coverage.status, 'incomplete');
    assert.equal(occludedCrawl.coverage.incompleteReason, 'blocked-controls');
    assert.equal(occludedCrawl.coverage.blockedControls.length, 1);
    assert.equal(occludedCrawl.coverage.blockedControls[0]?.route, '/settings');
    assert.equal(occludedCrawl.coverage.blockedControls[0]?.blockedBy, '#cookie-wall');
    assert.equal(occludedCrawl.scorecard.score, null);
    assert.equal(occludedCrawl.routesAudited?.[0]?.coverageStatus, 'complete');
    assert.equal(occludedCrawl.routesAudited?.[1]?.coverageStatus, 'incomplete');

    // Case 5: Single-route HTTP 500 entry page -> COMPLETE with P0 INITIAL_HTTP_ERROR
    const http500Entry = judgeTrace([
      { ...makeRunStarted(), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        initialHttpStatus: 500,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 50,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 0,
        clicksExecuted: 0,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: true,
        durationMs: 40,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 60, durationMs: 60 },
    ]);
    assert.equal(http500Entry.coverage.status, 'complete');
    assert.equal(http500Entry.findings.length, 1);
    assert.equal(http500Entry.findings[0]?.kind, 'INITIAL_HTTP_ERROR');
    assert.equal(http500Entry.findings[0]?.severity, 'P0');
    assert.equal(http500Entry.scorecard.score, 82);
    assert.equal(http500Entry.scorecard.grade, 'B');
  });

  it('projects --only-failed recheck summaries accurately (fixed, stillFailing, unverified on excluded viewport/HTTP 500/occluded opener, newFindings)', () => {
    const desktopOnly = [DEFAULT_VIEWPORTS[0]!];
    const events: TraceEvent[] = [
      {
        ...makeRunStarted({
          viewports: desktopOnly,
          onlyFailedFrom: '/tmp/prev-report.json',
        }),
        schemaVersion: TRACE_SCHEMA_VERSION,
      },
      // Route /ok: #fixed-btn now works; #still-dead still dead; #new-bug newly discovered
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/ok',
        url: 'http://127.0.0.1:4173/ok',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 20,
        route: '/ok',
        viewport: 'desktop-1440',
        selector: '#fixed-btn',
        text: 'Fixed Button',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        domChanged: true,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 30,
        route: '/ok',
        viewport: 'desktop-1440',
        selector: '#still-dead',
        text: 'Still Dead',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        handlerKind: 'none',
        domChanged: false,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 40,
        route: '/ok',
        viewport: 'desktop-1440',
        selector: '#new-bug',
        text: 'New Alert Stub',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        alertStubMessage: 'Not implemented yet',
      },
      // Route /err500: returns HTTP 500 during recheck -> prior finding MUST be unverified!
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 60,
        route: '/err500',
        url: 'http://127.0.0.1:4173/err500',
        initialHttpStatus: 500,
      },
      // Route /modal: modal opener is occluded -> prior #modal-inner-dead MUST be unverified!
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 80,
        route: '/modal',
        url: 'http://127.0.0.1:4173/modal',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 90,
        route: '/modal',
        viewport: 'desktop-1440',
        selector: '#open-modal-btn',
        text: 'Open Modal',
        tag: 'button',
        disposition: 'blocked',
        reason: 'occluded at click point',
        blockedBy: '#promo-banner',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RecheckContextRecorded',
        ts: BASE_TS + 120,
        sourceReportPath: '/tmp/prev-report.json',
        previousFindings: [
          { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#fixed-btn', route: '/ok', viewport: 'desktop-1440', title: 'Dead #fixed-btn' },
          { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#still-dead', route: '/ok', viewport: 'desktop-1440', title: 'Dead #still-dead' },
          { kind: 'MOBILE_OVERFLOW', selector: '#mobile-bar', route: '/ok', viewport: 'mobile-375', title: 'Mobile overflow' },
          { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#err500-btn', route: '/err500', viewport: 'desktop-1440', title: 'Dead on /err500' },
          { kind: 'POTEMKIN_DEAD_BUTTON', selector: '#modal-inner-dead', route: '/modal', viewport: 'desktop-1440', title: 'Dead inside modal' },
        ],
        unverifiedByKey: {},
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 140, durationMs: 140 },
    ];

    const report = judgeTrace(events);
    assert.ok(report.recheckSummary);
    assert.equal(report.recheckSummary.previousFindingsCount, 5);
    assert.equal(report.recheckSummary.fixedCount, 1);
    assert.equal(report.recheckSummary.fixed[0]?.selector, '#fixed-btn');
    assert.equal(report.recheckSummary.stillFailingCount, 1);
    assert.equal(report.recheckSummary.stillFailing[0]?.selector, '#still-dead');
    assert.equal(report.recheckSummary.unverifiedCount, 3);

    const unverifiedSelectors = new Set(report.recheckSummary.unverified.map((u) => u.selector));
    assert.ok(unverifiedSelectors.has('#mobile-bar'), 'Excluded viewport finding must be unverified');
    assert.ok(unverifiedSelectors.has('#err500-btn'), 'HTTP 500 route finding must be unverified');
    assert.ok(unverifiedSelectors.has('#modal-inner-dead'), 'Occluded opener inner finding must be unverified');

    // New findings: #new-bug (POTEMKIN_ALERT_STUB) + INITIAL_HTTP_ERROR on /err500
    assert.equal(report.recheckSummary.newFindingsCount, 2);
    assert.equal(report.coverage.status, 'incomplete');
    assert.equal(report.coverage.incompleteReason, 'blocked-controls');
    assert.equal(report.scorecard.score, null);
    assert.equal(report.viewportsArg, '1440x900');
  });

  it('aggregates writeAttempts (held/stubbed-200/allowed), deduplicates skippedSafe, and always emits routesAudited in crawl mode even for 1 route', () => {
    const events: TraceEvent[] = [
      { ...makeRunStarted({ crawlMaxRoutes: 5, stubWrites200: true }), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 20,
        route: '/',
        viewport: 'desktop-1440',
        selector: '#save-item',
        text: 'Save Item',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        writeBlocked: true,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'WriteAttemptObserved',
        ts: BASE_TS + 22,
        route: '/',
        method: 'post',
        url: 'http://127.0.0.1:4173/api/items?draft=1',
        disposition: 'held',
        via: 'proxy',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'WriteAttemptObserved',
        ts: BASE_TS + 24,
        route: '/',
        method: 'POST',
        url: 'http://127.0.0.1:4173/api/items?draft=1',
        disposition: 'held',
        via: 'proxy',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'WriteAttemptObserved',
        ts: BASE_TS + 26,
        route: '/',
        method: 'PUT',
        url: 'http://127.0.0.1:4173/api/profile',
        disposition: 'stubbed-200',
        via: 'proxy',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'WriteAttemptObserved',
        ts: BASE_TS + 28,
        route: '/',
        method: 'PATCH',
        url: 'http://127.0.0.1:4173/api/prefs',
        disposition: 'allowed',
        via: 'cdp',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'GuardSkipped',
        ts: BASE_TS + 30,
        route: '/',
        selector: '#delete-account',
        text: 'Delete Account',
        reason: 'Destructive keyword',
        matchedRule: 'destructive-text',
        category: 'destructive',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'GuardSkipped',
        ts: BASE_TS + 32,
        route: '/',
        selector: '#delete-account',
        text: 'Delete Account',
        reason: 'Destructive keyword duplicate',
        matchedRule: 'destructive-text',
        category: 'destructive',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 50,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 1,
        clicksExecuted: 1,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 40,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 60, durationMs: 60 },
    ];

    const report = judgeTrace(events);
    assert.deepEqual(report.writeAttempts, [
      {
        method: 'POST',
        url: 'http://127.0.0.1:4173/api/items?draft=1',
        path: '/api/items?draft=1',
        count: 2,
        disposition: 'held',
      },
      {
        method: 'PUT',
        url: 'http://127.0.0.1:4173/api/profile',
        path: '/api/profile',
        count: 1,
        disposition: 'stubbed-200',
      },
      {
        method: 'PATCH',
        url: 'http://127.0.0.1:4173/api/prefs',
        path: '/api/prefs',
        count: 1,
        disposition: 'allowed',
      },
    ]);
    assert.equal(report.skippedSafe.length, 1);
    assert.equal(report.stats.skippedSafeCount, 1);
    assert.equal(report.routesAudited?.length, 1, 'Crawl mode MUST emit routesAudited even when only 1 route discovered');
    assert.equal(report.routesAudited?.[0]?.route, '/');
    assert.equal(report.crawlMaxRoutes, 5);
    assert.equal(report.stubWrites200, true);
  });

  it('is 100% deterministic across repeated projections and replays in < 1 ms', () => {
    const events: TraceEvent[] = [
      { ...makeRunStarted({ crawlMaxRoutes: 3 }), schemaVersion: TRACE_SCHEMA_VERSION },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteEntered',
        ts: BASE_TS + 10,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        initialHttpStatus: 200,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 20,
        route: '/',
        viewport: 'desktop-1440',
        selector: '#dead-1',
        text: 'Dead 1',
        tag: 'button',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        handlerKind: 'none',
        domChanged: false,
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'ControlEvaluated',
        ts: BASE_TS + 30,
        route: '/',
        viewport: 'desktop-1440',
        selector: '#broken-link',
        text: 'Broken Link',
        tag: 'a',
        disposition: 'clicked',
        reason: 'CDP click dispatched',
        navigated: true,
        navStatus: 404,
        navUrl: 'http://127.0.0.1:4173/nope',
      },
      {
        schemaVersion: TRACE_SCHEMA_VERSION,
        type: 'RouteCompleted',
        ts: BASE_TS + 60,
        route: '/',
        url: 'http://127.0.0.1:4173/',
        controlsDiscovered: 2,
        clicksExecuted: 2,
        formsFuzzed: 0,
        blockedCount: 0,
        hadInitialHttpError: false,
        durationMs: 50,
      },
      { schemaVersion: TRACE_SCHEMA_VERSION, type: 'RunFinished', ts: BASE_TS + 70, durationMs: 70 },
    ];

    // Warm JIT then measure exact replay time & deep equality
    const first = judgeTrace(events);
    const second = judgeTrace(events);
    assert.deepEqual(first, second);

    const iterations = 200;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const out = judgeTrace(events);
      assert.equal(out.findings.length, 2);
    }
    const perReplayMs = (performance.now() - t0) / iterations;
    assert.ok(perReplayMs < 1, `Expected judgeTrace replay < 1 ms, got ${perReplayMs.toFixed(4)} ms`);
  });
});

describe('V8CoverageOracle — graceful degradation, sessionId scoping, Vue invoker detection & live Chrome verification', () => {
  it('gracefully degrades when Debugger.enable fails and enforces strict sessionId scoping', async () => {
    const fakeCdp = {
      on: () => () => {},
      send: async (method: string) => {
        if (method === 'Debugger.enable') {
          throw new Error('Debugger already attached');
        }
        return {};
      },
    } as unknown as CdpClient;

    const oracle = new V8CoverageOracle(fakeCdp, 'sess-A');
    const started = await oracle.start('http://127.0.0.1:4173');
    assert.equal(started, false);
    assert.equal(oracle.enabled, false);
    assert.deepEqual(await oracle.collectClickDelta(), { executedFns: [] });
    assert.deepEqual(oracle.getSummary(), {
      enabled: false,
      scriptsTracked: 0,
      functionsExecuted: 0,
      totalFunctions: 0,
      coveragePct: 0,
    });
    await oracle.dispose();

    // Unit-check Vue 3 createInvoker detection (unminified + minified)
    assert.equal(
      isVueInvokerWrapperSource('(e) => { if (invoker.value) invoker.value(e); }'),
      true,
    );
    assert.equal(
      isVueInvokerWrapperSource('t=>{if(!t._vts)t._vts=Date.now();else if(t._vts<=n.attached)return;De(n.value,r,5,[t])}'),
      true,
    );
    assert.equal(isVueInvokerWrapperSource('() => { state.count += 1; }'), false);
    assert.equal(
      classifyClickCoverage({
        executedFns: [
          { key: '1:0:40', count: 1, empty: false, snippet: '(e) => { if (invoker.value) invoker.value(e); }', isVueInvokerWrapper: true },
          { key: '1:45:53', count: 1, empty: true, snippet: '() => {}', isVueInvokerWrapper: false },
        ],
      }),
      'empty',
    );
  });

  it('subtracts 60ms idle tickers & framework root dispatchers and distinguishes dead vs empty vs stateful no-op in live Chrome', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="font:16px system-ui;padding:24px">
        <div id="ticker">0</div>
        <div id="root">
          <button id="dead-plain" type="button">Dead Plain</button>
          <button id="dead-empty-attr" type="button" onclick="">Dead Empty Attr</button>
          <button id="dead-empty-fn" type="button">Dead Empty Fn</button>
          <button id="noop-vanilla" type="button">Noop Vanilla</button>
          <button id="vue-empty" type="button">Vue Empty</button>
          <button id="vue-noop" type="button">Vue Noop</button>
          <button id="sv5-dead" type="button">Svelte5 Dead</button>
          <button id="sv5-noop" type="button">Svelte5 Noop</button>
          <button id="react-dead" type="button">React Dead</button>
          <button id="react-noop" type="button">React Noop</button>
          <button id="ok-btn" type="button">Working</button>
          <p id="out">idle</p>
        </div>
        <script>
          let tick = 0;
          setInterval(() => {
            document.getElementById('ticker').textContent = String(++tick);
          }, 60);

          let flag = false;
          document.getElementById('dead-empty-fn').addEventListener('click', () => {});
          document.getElementById('noop-vanilla').addEventListener('click', () => {
            if (!flag) return;
            document.getElementById('out').textContent = 'vanilla-on';
          });

          // Single-file Vue 3 createInvoker pattern
          function attachVue(el, fn) {
            const invoker = (e) => { if (invoker.value) invoker.value(e); };
            invoker.value = fn;
            invoker.attached = Date.now();
            el.addEventListener('click', invoker);
          }
          attachVue(document.getElementById('vue-empty'), () => {});
          attachVue(document.getElementById('vue-noop'), () => {
            if (!flag) return;
            document.getElementById('out').textContent = 'vue-on';
          });

          // Svelte 5 document-delegated pattern
          document.addEventListener('click', (e) => {
            let cur = e.target;
            while (cur && cur !== document) {
              if (typeof cur.__click === 'function') cur.__click(e);
              cur = cur.parentNode;
            }
          });
          document.getElementById('sv5-dead').__click = () => {};
          document.getElementById('sv5-noop').__click = () => {
            if (!flag) return;
            document.getElementById('out').textContent = 'sv5-on';
          };

          // React-style #root delegated dispatcher
          const reactHandlers = new WeakMap();
          document.getElementById('root').addEventListener('click', (e) => {
            const h = reactHandlers.get(e.target);
            if (h) h(e);
          });
          reactHandlers.set(document.getElementById('react-noop'), () => {
            if (!flag) return;
            document.getElementById('out').textContent = 'react-on';
          });
          reactHandlers.set(document.getElementById('ok-btn'), () => {
            document.getElementById('out').textContent = 'clicked-ok';
          });
        </script>
      </body></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const origin = `http://127.0.0.1:${addr.port}`;
    const url = `${origin}/`;

    const session = await launchOrAttachBrowser({
      headless: true,
      incognito: false,
      targetUrl: url,
    });
    const { cdp } = session;
    const oracle = new V8CoverageOracle(cdp);

    try {
      await cdp.send('Page.enable');
      const started = await oracle.start(origin);
      assert.equal(started, true);
      assert.equal(oracle.enabled, true);

      const loadDone = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url });
      await loadDone;
      await sleep(80);

      // 1. Subtract 60ms idle ticker
      const idleAdded = await oracle.recordIdleBaseline(160);
      assert.ok(idleAdded >= 1, `Expected >= 1 idle ticker range captured, got ${idleAdded}`);

      // 2. Calibrate delegated root dispatchers (#root + document) & ensure calibration span is cleaned up
      const calAdded = await oracle.calibrateFrameworkDispatcher(
        (x, y) => cdp.clickAt(x, y),
        <T>(expr: string) => cdp.evaluate<T>(expr, false),
      );
      assert.ok(calAdded >= 1, `Expected >= 1 framework root-dispatcher range captured, got ${calAdded}`);
      const remainingCalSpans = await cdp.evaluate<number>(
        'document.querySelectorAll("[data-vodr-rattle-cal]").length',
        false,
      );
      assert.equal(remainingCalSpans, 0, 'Calibration span MUST be removed immediately');

      const clickAndMeasure = async (id: string) => {
        const pt = await cdp.evaluate<{ x: number; y: number }>(
          `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
          false,
        );
        await oracle.resetDelta();
        await cdp.clickAt(pt.x, pt.y);
        await sleep(25);
        return oracle.collectClickDelta();
      };

      // Dead buttons (no listener or empty stub or calibrated-out root dispatcher)
      const deadPlain = await clickAndMeasure('dead-plain');
      assert.equal(classifyClickCoverage(deadPlain), 'none');

      const deadEmptyAttr = await clickAndMeasure('dead-empty-attr');
      assert.notEqual(classifyClickCoverage(deadEmptyAttr), 'real');

      const deadEmptyFn = await clickAndMeasure('dead-empty-fn');
      assert.equal(classifyClickCoverage(deadEmptyFn), 'empty');

      const reactDead = await clickAndMeasure('react-dead');
      assert.equal(classifyClickCoverage(reactDead), 'none');

      const sv5Dead = await clickAndMeasure('sv5-dead');
      assert.equal(classifyClickCoverage(sv5Dead), 'empty');

      // Single-file Vue 3 createInvoker + empty () => {} MUST still classify as 'empty' (wrapper does not mask stub!)
      const vueEmpty = await clickAndMeasure('vue-empty');
      assert.ok(
        vueEmpty.executedFns.some((f) => f.isVueInvokerWrapper),
        `Expected Vue invoker wrapper detected in ${JSON.stringify(vueEmpty)}`,
      );
      assert.equal(classifyClickCoverage(vueEmpty), 'empty');

      // Stateful no-ops MUST classify as 'real' (so judge emits 'unsure', NOT false-positive DEAD!)
      const noopVanilla = await clickAndMeasure('noop-vanilla');
      assert.equal(classifyClickCoverage(noopVanilla), 'real');

      const vueNoop = await clickAndMeasure('vue-noop');
      assert.equal(classifyClickCoverage(vueNoop), 'real');

      const sv5Noop = await clickAndMeasure('sv5-noop');
      assert.equal(classifyClickCoverage(sv5Noop), 'real');

      const reactNoop = await clickAndMeasure('react-noop');
      assert.equal(classifyClickCoverage(reactNoop), 'real');

      // Working button
      const okDelta = await clickAndMeasure('ok-btn');
      assert.equal(classifyClickCoverage(okDelta), 'real');
      const outText = await cdp.evaluate<string>('document.getElementById("out").textContent', false);
      assert.equal(outText, 'clicked-ok');

      // Verify JS Coverage summary
      const summary = oracle.getSummary();
      assert.equal(summary.enabled, true);
      assert.ok(summary.scriptsTracked >= 1);
      assert.ok(summary.functionsExecuted > 0);
      assert.ok(summary.totalFunctions >= summary.functionsExecuted);
      assert.ok(summary.coveragePct > 0, `Expected coveragePct > 0, got ${summary.coveragePct}`);

      await oracle.dispose();
      assert.equal(oracle.enabled, false);
      // Idempotent second dispose
      await oracle.dispose();
    } finally {
      try {
        await oracle.dispose().catch(() => {});
        await session.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});
