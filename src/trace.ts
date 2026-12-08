import fs from 'node:fs';
import path from 'node:path';
import type {
  BrokenAssetHit,
  LocalhostLeakHit,
  ModalXrayHit,
  OverflowHit,
  OverlapHit,
  PhantomZHit,
  Soft404CheckResult,
  TextClipHit,
} from './detectors.js';
import type { SavedFindingRef } from './recheck-state.js';
import type {
  BrowserEngine,
  ControlDispositionStatus,
  CoverageSummary,
  IsolationMode,
  Persona,
  SkippedControl,
  SourceAttribution,
  ViewportSpec,
  WriteAttemptSummary,
} from './types.js';

export const TRACE_SCHEMA_VERSION = 1 as const;
export const TRACE_MAX_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB

export const TRACE_EVENT_TYPES = [
  'RunStarted',
  'RouteEntered',
  'ViewportSwept',
  'ControlDiscovered',
  'ControlEvaluated',
  'FormEvaluated',
  'DoubleClickEvaluated',
  'RuntimeExceptionObserved',
  'HydrationWarningObserved',
  'SwallowedHttpErrorObserved',
  'EmptyApiUnauthObserved',
  'GuardSkipped',
  'WriteAttemptObserved',
  'RouteCompleted',
  'JsCoverageRecorded',
  'RecheckContextRecorded',
  'RunFinished',
] as const;

export type TraceEventType = (typeof TRACE_EVENT_TYPES)[number];

export type TraceSourceLocation = SourceAttribution | string;

export type TraceWhiteScreenObservation =
  | boolean
  | {
      readonly bodyTextLengthBefore: number;
      readonly bodyTextLengthAfter: number;
      readonly detail?: string;
      readonly selector?: string;
      readonly triggerKind?: 'click' | 'form';
      readonly screenshot?: string;
    };

export type WriteAttemptVia = 'proxy' | 'cdp' | 'page' | (string & {});

export interface TraceEventBase {
  readonly schemaVersion: typeof TRACE_SCHEMA_VERSION;
  readonly type: TraceEventType;
  readonly ts: number;
}

export interface RunStartedEvent extends TraceEventBase {
  readonly type: 'RunStarted';
  readonly url: string;
  readonly origin: string;
  readonly persona: Persona;
  readonly seed: number;
  readonly version: string;
  readonly viewports: readonly ViewportSpec[];
  readonly allowWrites: boolean;
  readonly stubWrites200: boolean;
  readonly allowDestructive: boolean;
  readonly crawlMaxRoutes?: number;
  readonly onlyFailedFrom?: string;
  readonly isolationMode?: IsolationMode;
  readonly incognito?: boolean;
  readonly headless?: boolean;
  readonly browserName?: string;
  readonly browserEngine?: BrowserEngine;
  readonly attachPort?: number;
}

export interface RouteEnteredEvent extends TraceEventBase {
  readonly type: 'RouteEntered';
  readonly route: string;
  readonly url: string;
  readonly initialHttpStatus?: number;
  readonly initialDocUrl?: string;
  readonly navError?: string;
}

export interface ViewportSweptEvent extends TraceEventBase {
  readonly type: 'ViewportSwept';
  readonly route: string;
  readonly viewport: string;
  readonly width: number;
  readonly height: number;
  readonly overflows: readonly OverflowHit[];
  readonly textClips: readonly TextClipHit[];
  readonly overlaps: readonly OverlapHit[];
  readonly trappedModals: readonly ModalXrayHit[];
  readonly phantomTailwindZ: readonly PhantomZHit[];
  readonly brokenAssets: readonly BrokenAssetHit[];
  readonly localhostLeaks: readonly LocalhostLeakHit[];
  readonly whiteScreen?: TraceWhiteScreenObservation;
  readonly soft404?: Soft404CheckResult | null;
  readonly screenshots?: Readonly<Record<string, string>>;
}

export interface ControlDiscoveredEvent extends TraceEventBase {
  readonly type: 'ControlDiscovered';
  readonly route: string;
  readonly viewport: string;
  readonly selector: string;
  readonly text: string;
  readonly tag: string;
  readonly role?: string;
  readonly href?: string;
  readonly isNonSemantic?: boolean;
  readonly inDialog?: boolean;
  readonly inPopover?: boolean;
}

export interface ControlEvaluatedEvent extends TraceEventBase {
  readonly type: 'ControlEvaluated';
  readonly route: string;
  readonly viewport: string;
  readonly selector: string;
  readonly text: string;
  readonly tag: string;
  readonly disposition: ControlDispositionStatus;
  readonly reason: string;
  readonly blockedBy?: string;
  readonly reproStep?: string;
  readonly screenshot?: string;
  readonly sourceLocation?: TraceSourceLocation;
  readonly handlerKind?: 'none' | 'empty' | 'real';
  readonly v8ExecutedFns?: number;
  readonly domChanged?: boolean;
  readonly networkChanged?: boolean;
  readonly navigated?: boolean;
  readonly navStatus?: number;
  readonly navUrl?: string;
  readonly soft404Dest?: Soft404CheckResult | null;
  readonly alertStubMessage?: string;
  readonly consoleStubMessage?: string;
  readonly writeBlocked?: boolean;
  readonly keyboardInaccessible?: boolean;
  readonly keyboardReason?: string;
  readonly preconditionApplied?: 'scroll-down' | 'seed-input' | null;
  readonly elapsedMs?: number;
}

export interface FormEvaluatedEvent extends TraceEventBase {
  readonly type: 'FormEvaluated';
  readonly route: string;
  readonly viewport: string;
  readonly selector: string;
  readonly text: string;
  readonly payloadsRun: number;
  readonly crashed: boolean;
  readonly errorMessage?: string;
  readonly sourceLocation?: TraceSourceLocation;
  readonly screenshot?: string;
  readonly blockedReason?: string;
}

export interface DoubleClickEvaluatedEvent extends TraceEventBase {
  readonly type: 'DoubleClickEvaluated';
  readonly route: string;
  readonly viewport: string;
  readonly selector: string;
  readonly text: string;
  readonly duplicateCount: number;
  readonly method: string;
  readonly path: string;
  readonly sourceLocation?: TraceSourceLocation;
  readonly screenshot?: string;
}

export interface RuntimeExceptionObservedEvent extends TraceEventBase {
  readonly type: 'RuntimeExceptionObserved';
  readonly route: string;
  readonly viewport: string;
  readonly message: string;
  readonly stack?: string;
  readonly sourceLocation?: TraceSourceLocation;
  readonly selector?: string;
  readonly duringAction?: string;
  readonly screenshot?: string;
}

export interface HydrationWarningObservedEvent extends TraceEventBase {
  readonly type: 'HydrationWarningObserved';
  readonly route: string;
  readonly viewport: string;
  readonly frameworkLabel: string;
  readonly message: string;
  readonly sourceLocation?: TraceSourceLocation;
}

export interface SwallowedHttpErrorObservedEvent extends TraceEventBase {
  readonly type: 'SwallowedHttpErrorObserved';
  readonly route: string;
  readonly viewport: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly selector?: string;
  readonly text?: string;
  readonly sourceLocation?: TraceSourceLocation;
  readonly screenshot?: string;
}

export interface EmptyApiUnauthObservedEvent extends TraceEventBase {
  readonly type: 'EmptyApiUnauthObserved';
  readonly route: string;
  readonly viewport: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
}

export interface GuardSkippedEvent extends TraceEventBase {
  readonly type: 'GuardSkipped';
  readonly route: string;
  readonly selector: string;
  readonly text: string;
  readonly reason: string;
  readonly matchedRule: string;
  readonly category: SkippedControl['category'];
}

export interface WriteAttemptObservedEvent extends TraceEventBase {
  readonly type: 'WriteAttemptObserved';
  readonly route: string;
  readonly method: string;
  readonly url: string;
  readonly disposition: WriteAttemptSummary['disposition'];
  readonly via: WriteAttemptVia;
}

export interface RouteCompletedEvent extends TraceEventBase {
  readonly type: 'RouteCompleted';
  readonly route: string;
  readonly url: string;
  readonly controlsDiscovered: number;
  readonly clicksExecuted: number;
  readonly formsFuzzed: number;
  readonly blockedCount: number;
  readonly hadInitialHttpError: boolean;
  readonly durationMs: number;
  readonly requestsObserved?: number;
}

export interface JsCoverageRecordedEvent extends TraceEventBase {
  readonly type: 'JsCoverageRecorded';
  readonly scriptsTracked: number;
  readonly functionsExecuted: number;
  readonly totalFunctions: number;
  readonly coveragePct: number;
}

export interface RecheckContextRecordedEvent extends TraceEventBase {
  readonly type: 'RecheckContextRecorded';
  readonly sourceReportPath: string;
  readonly previousFindings: readonly SavedFindingRef[];
  readonly unverifiedByKey: Readonly<Record<string, string>>;
}

export interface RunFinishedEvent extends TraceEventBase {
  readonly type: 'RunFinished';
  readonly durationMs: number;
  readonly coverageIncompleteReasonOverride?: CoverageSummary['incompleteReason'];
}

export type TraceEvent =
  | RunStartedEvent
  | RouteEnteredEvent
  | ViewportSweptEvent
  | ControlDiscoveredEvent
  | ControlEvaluatedEvent
  | FormEvaluatedEvent
  | DoubleClickEvaluatedEvent
  | RuntimeExceptionObservedEvent
  | HydrationWarningObservedEvent
  | SwallowedHttpErrorObservedEvent
  | EmptyApiUnauthObservedEvent
  | GuardSkippedEvent
  | WriteAttemptObservedEvent
  | RouteCompletedEvent
  | JsCoverageRecordedEvent
  | RecheckContextRecordedEvent
  | RunFinishedEvent;

type WithOptionalSchemaVersion<E> = E extends TraceEvent
  ? Omit<E, 'schemaVersion'> & { readonly schemaVersion?: typeof TRACE_SCHEMA_VERSION }
  : never;

export type TraceEventInput = WithOptionalSchemaVersion<TraceEvent>;

const VALID_EVENT_TYPES = new Set<string>(TRACE_EVENT_TYPES);
const VALID_PERSONAS = new Set<string>(['raccoon', 'toddler', 'gremlin']);
const VALID_DISPOSITIONS = new Set<string>([
  'clicked',
  'unsure',
  'deferred',
  'intentional-skip',
  'blocked',
  'unavailable',
  'unattempted',
]);
const VALID_SKIP_CATEGORIES = new Set<string>([
  'destructive',
  'write-held',
  'write-stubbed',
  'external-origin',
  'disabled',
  'active-nav',
  'already-selected',
]);
const VALID_WRITE_DISPOSITIONS = new Set<string>(['held', 'stubbed-200', 'allowed']);
const VALID_ISOLATION_MODES = new Set<string>([
  'loopback-proxy+cdp',
  'loopback-proxy+bidi',
  'reverse-loopback-proxy',
  'cdp-only',
]);
const VALID_BROWSER_ENGINES = new Set<string>(['chrome', 'firefox', 'safari']);
const VALID_TRIGGER_KINDS = new Set<string>(['click', 'form']);
const VALID_HANDLER_KINDS = new Set<string>(['none', 'empty', 'real']);
const VALID_INCOMPLETE_REASONS = new Set<string>(['blocked-controls', 'no-controls-tested', 'unverified-controls']);
const MAX_DATE_EPOCH_MS = 8.64e15;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function isFiniteIntInRange(val: unknown, min: number, max: number): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max;
}

function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((item) => typeof item === 'string');
}

function isValidStringRecord(val: unknown): boolean {
  return isPlainObject(val) && Object.values(val).every((v) => typeof v === 'string');
}

function isValidHttpUrl(val: unknown): val is string {
  if (typeof val !== 'string' || val.length === 0 || /[\x00-\x1f\x7f\s]/.test(val)) {
    return false;
  }
  try {
    const parsed = new URL(val);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidHttpOrigin(val: unknown): val is string {
  if (typeof val !== 'string' || val.length === 0 || /[\x00-\x1f\x7f\s]/.test(val)) {
    return false;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return (
      parsed.origin === val ||
      (parsed.pathname === '/' && !parsed.search && !parsed.hash && !val.endsWith('/'))
    );
  } catch {
    return false;
  }
}

function isValidViewportSpec(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.name === 'string' &&
    isFiniteIntInRange(val.width, 100, 4096) &&
    isFiniteIntInRange(val.height, 100, 4096) &&
    typeof val.isMobile === 'boolean'
  );
}

function isValidBoundingBox(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    isFiniteNumber(val.x) &&
    isFiniteNumber(val.y) &&
    isFiniteNumber(val.width) &&
    isFiniteNumber(val.height)
  );
}

function isValidSourceAttribution(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.tagName === 'string' &&
    typeof val.text === 'string' &&
    (val.testId === undefined || typeof val.testId === 'string') &&
    (val.componentName === undefined || typeof val.componentName === 'string') &&
    (val.sourceFile === undefined || typeof val.sourceFile === 'string') &&
    (val.sourceLine === undefined || isFiniteNumber(val.sourceLine))
  );
}

function isValidSourceLocation(val: unknown): boolean {
  return typeof val === 'string' || isValidSourceAttribution(val);
}

function isValidOverflowHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.text === 'string' &&
    isFiniteNumber(val.overflowPx) &&
    isFiniteNumber(val.viewportWidth) &&
    isFiniteNumber(val.scrollWidth) &&
    isStringArray(val.cssCulprits) &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.source === undefined || isValidSourceAttribution(val.source)) &&
    (val.causalChain === undefined || isStringArray(val.causalChain))
  );
}

function isValidTextClipHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.text === 'string' &&
    isFiniteNumber(val.clippedPx) &&
    isFiniteNumber(val.scrollWidth) &&
    isFiniteNumber(val.clientWidth) &&
    typeof val.cssDetail === 'string' &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.source === undefined || isValidSourceAttribution(val.source))
  );
}

function isValidOverlapHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selectorA === 'string' &&
    typeof val.textA === 'string' &&
    typeof val.selectorB === 'string' &&
    typeof val.textB === 'string' &&
    isFiniteNumber(val.iou) &&
    isFiniteNumber(val.overlapPercent) &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.sourceA === undefined || isValidSourceAttribution(val.sourceA)) &&
    (val.sourceB === undefined || isValidSourceAttribution(val.sourceB))
  );
}

function isValidModalXrayHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.text === 'string' &&
    typeof val.trapped === 'boolean' &&
    typeof val.computedZIndex === 'string' &&
    typeof val.causalSummary === 'string' &&
    (val.causalChain === undefined || isStringArray(val.causalChain)) &&
    (val.phantomZClasses === undefined || isStringArray(val.phantomZClasses)) &&
    (val.occludedBy === undefined ||
      (Array.isArray(val.occludedBy) &&
        val.occludedBy.every(
          (o) =>
            isPlainObject(o) &&
            typeof o.selector === 'string' &&
            typeof o.tagName === 'string' &&
            typeof o.zIndex === 'string' &&
            typeof o.position === 'string',
        ))) &&
    (val.clippingAncestors === undefined ||
      (Array.isArray(val.clippingAncestors) &&
        val.clippingAncestors.every(
          (c) =>
            isPlainObject(c) &&
            typeof c.selector === 'string' &&
            typeof c.overflow === 'string' &&
            isFiniteNumber(c.clippedPx) &&
            typeof c.edge === 'string',
        ))) &&
    (val.stackingContexts === undefined ||
      (Array.isArray(val.stackingContexts) &&
        val.stackingContexts.every(
          (s) =>
            isPlainObject(s) &&
            typeof s.selector === 'string' &&
            typeof s.reason === 'string' &&
            (s.zIndex === undefined || typeof s.zIndex === 'string'),
        ))) &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.source === undefined || isValidSourceAttribution(val.source))
  );
}

function isValidPhantomZHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.text === 'string' &&
    typeof val.phantomClass === 'string' &&
    typeof val.computedZIndex === 'string' &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.source === undefined || isValidSourceAttribution(val.source))
  );
}

function isValidBrokenAssetHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.src === 'string' &&
    typeof val.alt === 'string' &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.source === undefined || isValidSourceAttribution(val.source))
  );
}

function isValidLocalhostLeakHit(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.selector === 'string' &&
    typeof val.attr === 'string' &&
    typeof val.url === 'string' &&
    (val.rect === undefined || isValidBoundingBox(val.rect)) &&
    (val.source === undefined || isValidSourceAttribution(val.source))
  );
}

function isValidWhiteScreen(val: unknown): boolean {
  if (typeof val === 'boolean') return true;
  if (!isPlainObject(val)) return false;
  return (
    isFiniteNumber(val.bodyTextLengthBefore) &&
    isFiniteNumber(val.bodyTextLengthAfter) &&
    (val.detail === undefined || typeof val.detail === 'string') &&
    (val.selector === undefined || typeof val.selector === 'string') &&
    (val.triggerKind === undefined ||
      (typeof val.triggerKind === 'string' && VALID_TRIGGER_KINDS.has(val.triggerKind))) &&
    (val.screenshot === undefined || typeof val.screenshot === 'string')
  );
}

function isValidSoft404(val: unknown): boolean {
  if (val === null) return true;
  if (!isPlainObject(val)) return false;
  return (
    typeof val.isSoft404 === 'boolean' &&
    typeof val.reason === 'string' &&
    typeof val.title === 'string' &&
    typeof val.heading === 'string' &&
    isFiniteNumber(val.bodyTextLen)
  );
}

function isValidSavedFindingRef(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    typeof val.kind === 'string' &&
    typeof val.title === 'string' &&
    (val.selector === undefined || typeof val.selector === 'string') &&
    (val.route === undefined || typeof val.route === 'string') &&
    (val.viewport === undefined || typeof val.viewport === 'string')
  );
}

function requireField(
  obj: Record<string, unknown>,
  field: string,
  check: (val: unknown) => boolean,
  expected: string,
  ctx: string,
): void {
  if (!check(obj[field])) {
    throw new Error(`Invalid trace event (${ctx}): field "${field}" must be ${expected}.`);
  }
}

function optionalField(
  obj: Record<string, unknown>,
  field: string,
  check: (val: unknown) => boolean,
  expected: string,
  ctx: string,
): void {
  if (obj[field] !== undefined && !check(obj[field])) {
    throw new Error(`Invalid trace event (${ctx}): field "${field}" must be ${expected}.`);
  }
}

export function assertValidTraceEvent(raw: unknown, context = 'trace event'): TraceEvent {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid trace event (${context}): expected a JSON object.`);
  }
  if (raw.schemaVersion !== TRACE_SCHEMA_VERSION) {
    throw new Error(
      `Invalid trace event (${context}): unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)} (expected ${TRACE_SCHEMA_VERSION}).`,
    );
  }
  if (typeof raw.type !== 'string' || !VALID_EVENT_TYPES.has(raw.type)) {
    throw new Error(`Invalid trace event (${context}): unknown event type ${JSON.stringify(raw.type)}.`);
  }
  if (!isFiniteNumber(raw.ts) || Math.abs(raw.ts) > MAX_DATE_EPOCH_MS) {
    throw new Error(
      `Invalid trace event (${context}): field "ts" must be a finite epoch timestamp within ±8.64e15.`,
    );
  }

  const isStr = (v: unknown): boolean => typeof v === 'string';
  const isBool = (v: unknown): boolean => typeof v === 'boolean';

  switch (raw.type as TraceEventType) {
    case 'RunStarted':
      requireField(raw, 'url', isValidHttpUrl, 'a valid http:// or https:// URL', context);
      requireField(raw, 'origin', isValidHttpOrigin, 'a valid http:// or https:// origin', context);
      requireField(raw, 'persona', (v) => typeof v === 'string' && VALID_PERSONAS.has(v), 'a valid persona', context);
      requireField(
        raw,
        'seed',
        (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1,
        'a finite positive integer >= 1',
        context,
      );
      requireField(raw, 'version', isStr, 'a string', context);
      requireField(
        raw,
        'viewports',
        (v) => Array.isArray(v) && v.every(isValidViewportSpec),
        'an array of valid ViewportSpec objects',
        context,
      );
      requireField(raw, 'allowWrites', isBool, 'a boolean', context);
      requireField(raw, 'stubWrites200', isBool, 'a boolean', context);
      requireField(raw, 'allowDestructive', isBool, 'a boolean', context);
      optionalField(raw, 'crawlMaxRoutes', (v) => isFiniteIntInRange(v, 1, 25), 'an integer between 1 and 25', context);
      optionalField(raw, 'onlyFailedFrom', isStr, 'a string', context);
      optionalField(
        raw,
        'isolationMode',
        (v) => typeof v === 'string' && VALID_ISOLATION_MODES.has(v),
        "'loopback-proxy+cdp', 'loopback-proxy+bidi', 'reverse-loopback-proxy', or 'cdp-only'",
        context,
      );
      optionalField(raw, 'incognito', isBool, 'a boolean', context);
      optionalField(raw, 'headless', isBool, 'a boolean', context);
      optionalField(raw, 'browserName', isStr, 'a string', context);
      optionalField(
        raw,
        'browserEngine',
        (v) => typeof v === 'string' && VALID_BROWSER_ENGINES.has(v),
        "'chrome', 'firefox', or 'safari'",
        context,
      );
      optionalField(raw, 'attachPort', (v) => isFiniteIntInRange(v, 1, 65535), 'an integer between 1 and 65535', context);
      break;
    case 'RouteEntered':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'url', isStr, 'a string', context);
      optionalField(raw, 'initialHttpStatus', isFiniteNumber, 'a finite number', context);
      optionalField(raw, 'initialDocUrl', isStr, 'a string', context);
      optionalField(raw, 'navError', isStr, 'a string', context);
      break;
    case 'ViewportSwept':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'width', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'height', isFiniteNumber, 'a finite number', context);
      requireField(
        raw,
        'overflows',
        (v) => Array.isArray(v) && v.every(isValidOverflowHit),
        'an array of valid OverflowHit objects',
        context,
      );
      requireField(
        raw,
        'textClips',
        (v) => Array.isArray(v) && v.every(isValidTextClipHit),
        'an array of valid TextClipHit objects',
        context,
      );
      requireField(
        raw,
        'overlaps',
        (v) => Array.isArray(v) && v.every(isValidOverlapHit),
        'an array of valid OverlapHit objects',
        context,
      );
      requireField(
        raw,
        'trappedModals',
        (v) => Array.isArray(v) && v.every(isValidModalXrayHit),
        'an array of valid ModalXrayHit objects',
        context,
      );
      requireField(
        raw,
        'phantomTailwindZ',
        (v) => Array.isArray(v) && v.every(isValidPhantomZHit),
        'an array of valid PhantomZHit objects',
        context,
      );
      requireField(
        raw,
        'brokenAssets',
        (v) => Array.isArray(v) && v.every(isValidBrokenAssetHit),
        'an array of valid BrokenAssetHit objects',
        context,
      );
      requireField(
        raw,
        'localhostLeaks',
        (v) => Array.isArray(v) && v.every(isValidLocalhostLeakHit),
        'an array of valid LocalhostLeakHit objects',
        context,
      );
      optionalField(raw, 'whiteScreen', isValidWhiteScreen, 'a boolean or valid TraceWhiteScreenObservation object', context);
      optionalField(raw, 'soft404', isValidSoft404, 'null or a valid Soft404CheckResult object', context);
      optionalField(raw, 'screenshots', isValidStringRecord, 'a Record<string, string>', context);
      break;
    case 'ControlDiscovered':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'selector', isStr, 'a string', context);
      requireField(raw, 'text', isStr, 'a string', context);
      requireField(raw, 'tag', isStr, 'a string', context);
      optionalField(raw, 'role', isStr, 'a string', context);
      optionalField(raw, 'href', isStr, 'a string', context);
      optionalField(raw, 'isNonSemantic', isBool, 'a boolean', context);
      optionalField(raw, 'inDialog', isBool, 'a boolean', context);
      optionalField(raw, 'inPopover', isBool, 'a boolean', context);
      break;
    case 'ControlEvaluated':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'selector', isStr, 'a string', context);
      requireField(raw, 'text', isStr, 'a string', context);
      requireField(raw, 'tag', isStr, 'a string', context);
      requireField(
        raw,
        'disposition',
        (v) => typeof v === 'string' && VALID_DISPOSITIONS.has(v),
        'a valid ControlDispositionStatus',
        context,
      );
      requireField(raw, 'reason', isStr, 'a string', context);
      optionalField(raw, 'blockedBy', isStr, 'a string', context);
      optionalField(raw, 'reproStep', isStr, 'a string', context);
      optionalField(raw, 'screenshot', isStr, 'a string', context);
      optionalField(raw, 'sourceLocation', isValidSourceLocation, 'a string or valid SourceAttribution', context);
      optionalField(
        raw,
        'handlerKind',
        (v) => typeof v === 'string' && VALID_HANDLER_KINDS.has(v),
        "'none', 'empty', or 'real'",
        context,
      );
      optionalField(raw, 'v8ExecutedFns', isFiniteNumber, 'a finite number', context);
      optionalField(raw, 'domChanged', isBool, 'a boolean', context);
      optionalField(raw, 'networkChanged', isBool, 'a boolean', context);
      optionalField(raw, 'navigated', isBool, 'a boolean', context);
      optionalField(raw, 'navStatus', isFiniteNumber, 'a finite number', context);
      optionalField(raw, 'navUrl', isStr, 'a string', context);
      optionalField(raw, 'soft404Dest', isValidSoft404, 'null or a valid Soft404CheckResult object', context);
      optionalField(raw, 'alertStubMessage', isStr, 'a string', context);
      optionalField(raw, 'consoleStubMessage', isStr, 'a string', context);
      optionalField(raw, 'writeBlocked', isBool, 'a boolean', context);
      optionalField(raw, 'keyboardInaccessible', isBool, 'a boolean', context);
      optionalField(raw, 'keyboardReason', isStr, 'a string', context);
      optionalField(
        raw,
        'preconditionApplied',
        (v) => v === null || v === 'scroll-down' || v === 'seed-input',
        "null, 'scroll-down', or 'seed-input'",
        context,
      );
      optionalField(raw, 'elapsedMs', isFiniteNumber, 'a finite number', context);
      break;
    case 'FormEvaluated':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'selector', isStr, 'a string', context);
      requireField(raw, 'text', isStr, 'a string', context);
      requireField(raw, 'payloadsRun', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'crashed', isBool, 'a boolean', context);
      optionalField(raw, 'errorMessage', isStr, 'a string', context);
      optionalField(raw, 'sourceLocation', isValidSourceLocation, 'a string or valid SourceAttribution', context);
      optionalField(raw, 'screenshot', isStr, 'a string', context);
      optionalField(raw, 'blockedReason', isStr, 'a string', context);
      break;
    case 'DoubleClickEvaluated':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'selector', isStr, 'a string', context);
      requireField(raw, 'text', isStr, 'a string', context);
      requireField(raw, 'duplicateCount', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'method', isStr, 'a string', context);
      requireField(raw, 'path', isStr, 'a string', context);
      optionalField(raw, 'sourceLocation', isValidSourceLocation, 'a string or valid SourceAttribution', context);
      optionalField(raw, 'screenshot', isStr, 'a string', context);
      break;
    case 'RuntimeExceptionObserved':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'message', isStr, 'a string', context);
      optionalField(raw, 'stack', isStr, 'a string', context);
      optionalField(raw, 'sourceLocation', isValidSourceLocation, 'a string or valid SourceAttribution', context);
      optionalField(raw, 'selector', isStr, 'a string', context);
      optionalField(raw, 'duringAction', isStr, 'a string', context);
      optionalField(raw, 'screenshot', isStr, 'a string', context);
      break;
    case 'HydrationWarningObserved':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'frameworkLabel', isStr, 'a string', context);
      requireField(raw, 'message', isStr, 'a string', context);
      optionalField(raw, 'sourceLocation', isValidSourceLocation, 'a string or valid SourceAttribution', context);
      break;
    case 'SwallowedHttpErrorObserved':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'method', isStr, 'a string', context);
      requireField(raw, 'url', isStr, 'a string', context);
      requireField(raw, 'status', isFiniteNumber, 'a finite number', context);
      optionalField(raw, 'selector', isStr, 'a string', context);
      optionalField(raw, 'text', isStr, 'a string', context);
      optionalField(raw, 'sourceLocation', isValidSourceLocation, 'a string or valid SourceAttribution', context);
      optionalField(raw, 'screenshot', isStr, 'a string', context);
      break;
    case 'EmptyApiUnauthObserved':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'viewport', isStr, 'a string', context);
      requireField(raw, 'method', isStr, 'a string', context);
      requireField(raw, 'url', isStr, 'a string', context);
      requireField(raw, 'status', isFiniteNumber, 'a finite number', context);
      break;
    case 'GuardSkipped':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'selector', isStr, 'a string', context);
      requireField(raw, 'text', isStr, 'a string', context);
      requireField(raw, 'reason', isStr, 'a string', context);
      requireField(raw, 'matchedRule', isStr, 'a string', context);
      requireField(
        raw,
        'category',
        (v) => typeof v === 'string' && VALID_SKIP_CATEGORIES.has(v),
        'a valid SkippedControl category',
        context,
      );
      break;
    case 'WriteAttemptObserved':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'method', isStr, 'a string', context);
      requireField(raw, 'url', isStr, 'a string', context);
      requireField(
        raw,
        'disposition',
        (v) => typeof v === 'string' && VALID_WRITE_DISPOSITIONS.has(v),
        'a valid WriteAttemptSummary disposition',
        context,
      );
      requireField(raw, 'via', isStr, 'a string', context);
      break;
    case 'RouteCompleted':
      requireField(raw, 'route', isStr, 'a string', context);
      requireField(raw, 'url', isStr, 'a string', context);
      requireField(raw, 'controlsDiscovered', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'clicksExecuted', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'formsFuzzed', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'blockedCount', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'hadInitialHttpError', isBool, 'a boolean', context);
      requireField(raw, 'durationMs', isFiniteNumber, 'a finite number', context);
      optionalField(
        raw,
        'requestsObserved',
        (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0,
        'a finite non-negative integer',
        context,
      );
      break;
    case 'JsCoverageRecorded':
      requireField(raw, 'scriptsTracked', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'functionsExecuted', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'totalFunctions', isFiniteNumber, 'a finite number', context);
      requireField(raw, 'coveragePct', isFiniteNumber, 'a finite number', context);
      break;
    case 'RecheckContextRecorded':
      requireField(raw, 'sourceReportPath', isStr, 'a string', context);
      requireField(
        raw,
        'previousFindings',
        (v) => Array.isArray(v) && v.every(isValidSavedFindingRef),
        'an array of valid SavedFindingRef objects',
        context,
      );
      requireField(raw, 'unverifiedByKey', isValidStringRecord, 'a Record<string, string>', context);
      break;
    case 'RunFinished':
      requireField(raw, 'durationMs', isFiniteNumber, 'a finite number', context);
      optionalField(
        raw,
        'coverageIncompleteReasonOverride',
        (v) => typeof v === 'string' && VALID_INCOMPLETE_REASONS.has(v),
        "'blocked-controls', 'no-controls-tested', or 'unverified-controls'",
        context,
      );
      break;
  }

  return raw as unknown as TraceEvent;
}

export function formatTraceJsonl(events: readonly TraceEvent[]): string {
  if (events.length === 0) return '';
  const lines: string[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const valid = assertValidTraceEvent(events[i], `event[${i}]`);
    lines.push(JSON.stringify(valid));
  }
  return `${lines.join('\n')}\n`;
}

export function parseTraceJsonl(jsonl: string, sourceLabel = 'trace.jsonl'): TraceEvent[] {
  if (Buffer.byteLength(jsonl, 'utf8') > TRACE_MAX_FILE_BYTES) {
    throw new Error(`Trace content exceeds 32 MiB safety limit: ${sourceLabel}`);
  }
  const events: TraceEvent[] = [];
  const lines = jsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    const lineNo = i + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`Invalid trace JSONL at ${sourceLabel}:${lineNo}: malformed JSON syntax.`);
    }
    events.push(assertValidTraceEvent(parsed, `${sourceLabel}:${lineNo}`));
  }
  if (events.length === 0 || !events.some((e) => e.type === 'RunStarted')) {
    throw new Error('Invalid trace JSONL: missing required RunStarted header event.');
  }
  return events;
}

function assertWritableNonSymlinkTarget(resolvedPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to write trace to symbolic link: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Trace output path must be a regular non-symlink file: ${resolvedPath}`);
  }
}

export function writeTraceJsonl(
  filePath: string,
  events: readonly TraceEvent[],
  beforeCommit?: () => void,
): string {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error('Trace output path must be a non-empty file path.');
  }
  const resolved = path.resolve(filePath);
  assertWritableNonSymlinkTarget(resolved);

  const payload = formatTraceJsonl(events);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.rattle-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  );

  let committed = false;
  try {
    fs.writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, 0o600);
    }
    if (beforeCommit) beforeCommit();
    assertWritableNonSymlinkTarget(resolved);
    fs.renameSync(tempPath, resolved);
    committed = true;
  } finally {
    if (!committed) {
      fs.rmSync(tempPath, { force: true });
    }
  }

  return resolved;
}

export function readTraceJsonl(filePath: string): TraceEvent[] {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error('Trace input path must be a non-empty file path.');
  }
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(`Trace file not found: ${resolved}`);
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read trace from symbolic link: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Trace path must be a regular non-symlink file: ${resolved}`);
  }
  if (stat.size > TRACE_MAX_FILE_BYTES) {
    throw new Error(`Trace file exceeds 32 MiB safety limit (${stat.size} bytes): ${resolved}`);
  }

  const rawBuf = fs.readFileSync(resolved);
  if (rawBuf.byteLength > TRACE_MAX_FILE_BYTES) {
    throw new Error(`Trace file exceeds 32 MiB safety limit (${rawBuf.byteLength} bytes): ${resolved}`);
  }
  return parseTraceJsonl(rawBuf.toString('utf8'), resolved);
}

/**
 * Append-only, immutable canonical trace log builder.
 */
export class TraceLog {
  private readonly items: TraceEvent[] = [];

  emit(ev: TraceEventInput): TraceEvent {
    const normalized = {
      ...ev,
      schemaVersion: ev.schemaVersion ?? TRACE_SCHEMA_VERSION,
    } as TraceEvent;
    const valid = assertValidTraceEvent(normalized, `emit(${normalized.type})`);
    const frozen = Object.freeze(structuredClone(valid));
    this.items.push(frozen);
    return frozen;
  }

  get length(): number {
    return this.items.length;
  }

  events(): readonly TraceEvent[] {
    return Object.freeze(this.items.slice());
  }

  toJsonl(): string {
    return formatTraceJsonl(this.items);
  }

  writeToFile(filePath: string, beforeCommit?: () => void): string {
    return writeTraceJsonl(filePath, this.items, beforeCommit);
  }
}
