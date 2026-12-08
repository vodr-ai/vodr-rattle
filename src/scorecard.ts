import { shellQuote } from './guards.js';
import { PERSONA_LABELS } from './overlay.js';
import {
  SEVERITY_DEDUCTION,
  type Finding,
  type FindingKind,
  type RattleReport,
  type ScorecardSummary,
  type WriteAttemptSummary,
} from './types.js';
import { formatSourceLocation } from './source-map.js';

export type FindingCategory = keyof ScorecardSummary['categoryCounts'];

const FINDING_CATEGORY: Record<FindingKind, FindingCategory> = {
  POTEMKIN_DEAD_BUTTON: 'potemkin',
  POTEMKIN_DEAD_LINK: 'potemkin',
  POTEMKIN_ALERT_STUB: 'potemkin',
  POTEMKIN_CONSOLE_STUB: 'potemkin',
  SOFT_404: 'potemkin',
  MOBILE_OVERFLOW: 'layout',
  LAYOUT_OVERFLOW: 'layout',
  TEXT_CLIPPED: 'layout',
  OVERLAPPING_CONTROLS: 'layout',
  TRAPPED_MODAL: 'layout',
  PHANTOM_TAILWIND_Z: 'layout',
  KEYBOARD_INACCESSIBLE: 'layout',
  UNCAUGHT_EXCEPTION: 'crashes',
  WHITE_SCREEN: 'crashes',
  HYDRATION_MISMATCH: 'crashes',
  INITIAL_HTTP_ERROR: 'network',
  SWALLOWED_HTTP_ERROR: 'network',
  DOUBLE_CLICK_DUPLICATE_POST: 'network',
  BROKEN_ASSET: 'network',
  HARDCODED_LOCALHOST_URL: 'network',
  SILENT_EMPTY_API: 'network',
};

export function categoryOf(kind: FindingKind): FindingCategory {
  return FINDING_CATEGORY[kind];
}

const VALID_REPLAY_PERSONAS = new Set<string>(['raccoon', 'toddler', 'gremlin']);
const VALID_VIEWPORTS_ARG_RE = /^\d{2,4}x\d{2,4}(?:,\d{2,4}x\d{2,4})*$/;

function sanitizeReplayUrl(rawUrl: unknown): string {
  const cleaned = sanitizeTerminalText(rawUrl).trim();
  if (!cleaned || cleaned.startsWith('-') || !/^https?:\/\/\S+$/i.test(cleaned)) {
    return 'http://127.0.0.1/';
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'http://127.0.0.1/';
    }
  } catch {
    return 'http://127.0.0.1/';
  }
  return cleaned.replace(/`/g, '%60');
}

/**
 * Builds the exact copy-pasteable replay CLI command for terminal receipts,
 * HTML reports, and CI verification prompts so all three surfaces stay in parity.
 */
export function buildReplayCommand(report: RattleReport, options?: { ci?: boolean }): string {
  const safeUrl = sanitizeReplayUrl(report.url);
  const rawAttach = typeof report.attachPort === 'number' ? report.attachPort : Number.NaN;
  const validAttachPort =
    Number.isInteger(rawAttach) && rawAttach >= 1 && rawAttach <= 65535 ? rawAttach : undefined;
  const modeFlag = options?.ci
    ? validAttachPort !== undefined
      ? ` --attach ${validAttachPort}`
      : ' --headless'
    : validAttachPort !== undefined
      ? ` --attach ${validAttachPort}`
      : '';
  const cleanedViewportsArg =
    typeof report.viewportsArg === 'string' ? sanitizeTerminalText(report.viewportsArg).trim() : '';
  const vpFlag =
    cleanedViewportsArg && VALID_VIEWPORTS_ARG_RE.test(cleanedViewportsArg)
      ? ` --viewports ${shellQuote(cleanedViewportsArg)}`
      : '';
  const rawCrawl = typeof report.crawlMaxRoutes === 'number' ? report.crawlMaxRoutes : Number.NaN;
  const crawlFlag =
    Number.isInteger(rawCrawl) && rawCrawl >= 1 && rawCrawl <= 25 ? ` --crawl ${rawCrawl}` : '';
  const rawSeed = Number(report.seed);
  const safeSeed =
    Number.isFinite(rawSeed) && rawSeed >= 1 ? Math.max(1, Math.floor(rawSeed)) : 424242;
  const safePersona =
    typeof report.persona === 'string' && VALID_REPLAY_PERSONAS.has(report.persona)
      ? report.persona
      : 'raccoon';
  const validBrowserFlag =
    report.browserMatrix && report.browserMatrix.length > 0
      ? ' --browser all'
      : report.browserEngine === 'firefox' || report.browserEngine === 'safari'
        ? ` --browser ${report.browserEngine}`
        : '';
  const writeFlag = report.allowWrites === true ? ' --allow-writes' : '';
  const stubFlag = report.stubWrites200 === true ? ' --stub-writes-200' : '';
  const ciFlag = options?.ci ? ' --ci' : '';
  return `npx vodr-rattle ${shellQuote(safeUrl)}${validBrowserFlag}${modeFlag}${vpFlag}${crawlFlag}${writeFlag}${stubFlag} --seed ${safeSeed} --persona ${safePersona}${ciFlag}`;
}

export function scoreToGrade(score: number): NonNullable<ScorecardSummary['grade']> {
  if (score >= 97) return 'A+';
  if (score >= 93) return 'A';
  if (score >= 90) return 'A-';
  if (score >= 85) return 'B+';
  if (score >= 80) return 'B';
  if (score >= 75) return 'B-';
  if (score >= 70) return 'C+';
  if (score >= 65) return 'C';
  if (score >= 60) return 'C-';
  if (score >= 50) return 'D';
  return 'F';
}

/**
 * Computes the deterministic 0-100 Survival Score, letter grade, and breakdown.
 */
export function computeScorecard(findings: readonly Finding[], coverageComplete = true): ScorecardSummary {
  let score = 100;
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  let potemkin = 0;
  let layout = 0;
  let crashes = 0;
  let network = 0;

  const deductions: ScorecardSummary['deductions'] = [];

  for (const finding of findings) {
    const pts = SEVERITY_DEDUCTION[finding.severity];
    score -= pts;
    deductions.push({
      findingId: finding.id,
      kind: finding.kind,
      severity: finding.severity,
      points: pts,
    });

    if (finding.severity === 'P0') p0 += 1;
    else if (finding.severity === 'P1') p1 += 1;
    else p2 += 1;

    const category = categoryOf(finding.kind);
    if (category === 'potemkin') potemkin += 1;
    else if (category === 'layout') layout += 1;
    else if (category === 'crashes') crashes += 1;
    else if (category === 'network') network += 1;
  }

  const clampedScore = Math.max(0, Math.min(100, score));

  return {
    score: coverageComplete ? clampedScore : null,
    grade: coverageComplete ? scoreToGrade(clampedScore) : null,
    counts: {
      total: findings.length,
      p0,
      p1,
      p2,
    },
    categoryCounts: {
      potemkin,
      layout,
      crashes,
      network,
    },
    deductions,
  };
}

interface AnsiPalette {
  reset: string;
  bold: string;
  dim: string;
  red: string;
  yellow: string;
  green: string;
  cyan: string;
  magenta: string;
  gray: string;
  white: string;
}

function makePalette(useColor: boolean): AnsiPalette {
  if (!useColor) {
    return {
      reset: '',
      bold: '',
      dim: '',
      red: '',
      yellow: '',
      green: '',
      cyan: '',
      magenta: '',
      gray: '',
      white: '',
    };
  }
  return {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    green: '\x1b[32m',
    cyan: '\x1b[36m',
    magenta: '\x1b[35m',
    gray: '\x1b[90m',
    white: '\x1b[97m',
  };
}

/**
 * Strips ANSI CSI/OSC/DCS/APC/PM/SOS escape sequences, stray ESC sequences,
 * and C0/C1 control characters from untrusted dynamic text before writing to a terminal.
 */
export function sanitizeTerminalText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'string' ? value : String(value);
  if (!str) return '';
  return str
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, '')
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g, '')
    .replace(/[\x90\x98\x9e\x9f][\s\S]*?(?:\x1b\\|\x9c|\x07)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n|[\r\n\t]/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, '');
}

function padVisible(str: string, width: number): string {
  const len = stripAnsi(str).length;
  if (len >= width) return str;
  return str + ' '.repeat(width - len);
}

function truncateText(str: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  return str.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function renderScoreBar(score: number, c: AnsiPalette): string {
  const totalSlots = 20;
  const filled = Math.round((score / 100) * totalSlots);
  const barColor = score >= 85 ? c.green : score >= 60 ? c.yellow : c.red;
  return `${barColor}${'█'.repeat(filled)}${c.gray}${'░'.repeat(totalSlots - filled)}${c.reset}`;
}

function formatWriteAttemptsLine(
  writeAttempts: readonly WriteAttemptSummary[],
  inner: number,
  c: AnsiPalette,
): string {
  let heldTotal = 0;
  let stubbedTotal = 0;
  let allowedTotal = 0;
  for (const w of writeAttempts) {
    const n = Math.max(1, w.count);
    if (w.disposition === 'held') heldTotal += n;
    else if (w.disposition === 'stubbed-200') stubbedTotal += n;
    else allowedTotal += n;
  }

  const parts: string[] = [];
  if (heldTotal > 0) parts.push(`Held ${heldTotal}`);
  if (stubbedTotal > 0) parts.push(`Stubbed-200 ${stubbedTotal}`);
  if (allowedTotal > 0) parts.push(`Allowed ${allowedTotal}`);
  const summaryLabel = parts.join(' · ');

  const endpoints = writeAttempts
    .slice(0, 4)
    .map((w) => {
      const base = `${sanitizeTerminalText(w.method).toUpperCase()} ${sanitizeTerminalText(w.path)}`;
      return w.count > 1 ? `${base} ×${w.count}` : base;
    })
    .join(', ');
  const extra = writeAttempts.length > 4 ? `, +${writeAttempts.length - 4}` : '';
  const endpointsFull = `${endpoints}${extra}`;

  const suffixPlain = allowedTotal === 0 ? ') · 0 DB mutations' : ') · --allow-writes';
  const prefixPlain = `WIRE WRITES: ${summaryLabel} (`;
  const epBudget = inner - prefixPlain.length - suffixPlain.length;
  const labelColor = allowedTotal > 0 ? c.yellow : c.green;

  if (epBudget >= 8) {
    const trimmedEndpoints = truncateText(endpointsFull, epBudget);
    return (
      `${labelColor}WIRE WRITES:${c.reset} ${c.bold}${summaryLabel}${c.reset} ` +
      `${c.dim}(${trimmedEndpoints}${suffixPlain}${c.reset}`
    );
  }
  const plain = `${prefixPlain}${endpointsFull}${suffixPlain}`;
  return `${labelColor}${truncateText(plain, inner)}${c.reset}`;
}

/**
 * Renders the crisp ANSI box-drawn Terminal Survival Receipt.
 */
export function renderTerminalReceipt(report: RattleReport, useColor = true): string {
  const c = makePalette(useColor);
  const width = 80;
  const inner = width - 4;
  const persona = PERSONA_LABELS[report.persona] ?? PERSONA_LABELS.raccoon;
  const { scorecard, stats } = report;
  const incomplete = report.coverage.status === 'incomplete';

  const scoreColor =
    incomplete ? c.yellow : scorecard.score !== null && scorecard.score >= 85 ? c.green : scorecard.score !== null && scorecard.score >= 60 ? c.yellow : c.red;
  const elapsedSec = (stats.elapsedMs / 1000).toFixed(1);

  const line = (content: string) => `${c.gray}│${c.reset} ${padVisible(content, inner)} ${c.gray}│${c.reset}`;
  const sep = `${c.gray}├${'─'.repeat(width - 2)}┤${c.reset}`;

  const out: string[] = [];
  out.push(`${c.gray}╭${'─'.repeat(width - 2)}╮${c.reset}`);
  const safeVersion = sanitizeTerminalText(report.version);
  const safeUrl = sanitizeTerminalText(report.url);
  const headPrefix = `VODR RATTLE v${safeVersion}   ${persona.label} · `;
  const urlBudget = Math.max(12, inner - headPrefix.length);
  out.push(
    line(
      `${c.bold}${c.yellow}VODR RATTLE${c.reset} ${c.dim}v${safeVersion}${c.reset}   ${c.cyan}${persona.label}${c.reset} ${c.dim}·${c.reset} ${c.white}${truncateText(safeUrl, urlBudget)}${c.reset}`,
    ),
  );
  out.push(sep);

  const describeIncompleteReason = (): string => {
    if (report.browserMatrix && report.browserMatrix.length > 0) {
      const incEntries = report.browserMatrix.filter(
        (m) => m.status !== 'unavailable' && m.coverageStatus === 'incomplete',
      );
      if (incEntries.length > 0) {
        return incEntries
          .map((m) => `${m.engine} incomplete (${sanitizeTerminalText(m.incompleteDetail ?? m.incompleteReason ?? 'coverage incomplete')})`)
          .join('; ');
      }
    }
    if (report.coverage.incompleteReason === 'no-controls-tested') {
      return 'no-controls-tested (0 interactive controls tested)';
    }
    if (report.coverage.incompleteReason === 'unverified-controls') {
      return `unverified-controls (${report.coverage.counts.unsure ?? 0} unsure)`;
    }
    const counts = report.coverage.counts;
    const blockedParts: string[] = [];
    if (counts.blocked > 0) blockedParts.push(`${counts.blocked} occluded`);
    if (counts.unavailable > 0) blockedParts.push(`${counts.unavailable} unavailable`);
    if (counts.unattempted > 0) blockedParts.push(`${counts.unattempted} deadline`);
    if (blockedParts.length > 0) {
      return `${report.coverage.blockedControls.length || counts.blocked + counts.unavailable + counts.unattempted} untested (${blockedParts.join(', ')})`;
    }
    if (report.coverage.blockedControls.length > 0) {
      return `${report.coverage.blockedControls.length} untested control(s)`;
    }
    return `reason: ${sanitizeTerminalText(report.coverage.incompleteReason ?? 'incomplete coverage')}`;
  };

  const incompleteReasonText = incomplete ? describeIncompleteReason() : '';
  const incompleteHeaderPrefix = `SURVIVAL SCORE: INCOMPLETE  ${elapsedSec}s · `;
  out.push(line(incomplete
    ? `${c.bold}SURVIVAL SCORE:${c.reset} ${c.yellow}${c.bold}INCOMPLETE${c.reset}  ${c.dim}${elapsedSec}s · ${truncateText(incompleteReasonText, Math.max(12, inner - incompleteHeaderPrefix.length))}${c.reset}`
    : `${c.bold}SURVIVAL SCORE:${c.reset} ${scoreColor}${c.bold}${scorecard.score}/100${c.reset}  ` +
      `${scoreColor}${c.bold}[${scorecard.grade}]${c.reset}  ${renderScoreBar(scorecard.score!, c)}  ${c.dim}${elapsedSec}s${c.reset}`));

  out.push(
    line(
      `${c.red}${c.bold}P0 ${scorecard.counts.p0}${c.reset}  ` +
        `${c.yellow}${c.bold}P1 ${scorecard.counts.p1}${c.reset}  ` +
        `${c.cyan}${c.bold}P2 ${scorecard.counts.p2}${c.reset}  ${c.gray}│${c.reset}  ` +
        `Potemkin ${c.bold}${scorecard.categoryCounts.potemkin}${c.reset} · ` +
        `Layout ${c.bold}${scorecard.categoryCounts.layout}${c.reset} · ` +
        `Crash ${c.bold}${scorecard.categoryCounts.crashes}${c.reset} · ` +
        `Net ${c.bold}${scorecard.categoryCounts.network}${c.reset}`,
    ),
  );

  const multiRoute = Boolean(report.routesAudited && report.routesAudited.length > 1);
  const routesPart = multiRoute ? `Routes ${report.routesAudited!.length} · ` : '';
  const statsLine =
    `${routesPart}Clicks ${stats.clicksExecuted} · Forms ${stats.formsFuzzed} (${stats.payloadsTested} payloads) · ` +
    `2xClick ${stats.doubleClicksTested} · Viewports ${stats.viewportsAudited.length} · Safe ${stats.skippedSafeCount}`;
  out.push(line(`${c.dim}${truncateText(statsLine, inner)}${c.reset}`));

  if (report.recheckSummary) {
    const rc = report.recheckSummary;
    const unverifiedCount = rc.unverifiedCount ?? 0;
    const unverifiedPlain = unverifiedCount > 0 ? ` · Unverified ${unverifiedCount}` : '';
    const recheckPlain = `RECHECK: Fixed ${rc.fixedCount} · Still Failing ${rc.stillFailingCount}${unverifiedPlain} · New ${rc.newFindingsCount}`;
    if (recheckPlain.length <= inner) {
      const unverifiedPart =
        unverifiedCount > 0
          ? ` ${c.dim}·${c.reset} ${c.yellow}${c.bold}Unverified ${unverifiedCount}${c.reset}`
          : '';
      out.push(
        line(
          `${c.bold}RECHECK:${c.reset} ${c.green}${c.bold}Fixed ${rc.fixedCount}${c.reset} ${c.dim}·${c.reset} ` +
            `${rc.stillFailingCount > 0 ? c.red : c.dim}${c.bold}Still Failing ${rc.stillFailingCount}${c.reset}` +
            `${unverifiedPart} ${c.dim}·${c.reset} ` +
            `${rc.newFindingsCount > 0 ? c.yellow : c.dim}${c.bold}New ${rc.newFindingsCount}${c.reset}`,
        ),
      );
    } else {
      out.push(line(truncateText(recheckPlain, inner)));
    }
  }

  if (multiRoute) {
    out.push(sep);
    out.push(line(`${c.bold}ROUTES AUDITED${c.reset} ${c.dim}(${report.routesAudited!.length})${c.reset}`));
    for (const r of report.routesAudited!.slice(0, 8)) {
      const rIncomplete = r.coverageStatus === 'incomplete' || r.score === null;
      const safeGrade = sanitizeTerminalText(r.grade ?? '?');
      const scoreLabelPlain = rIncomplete ? 'INCOMPLETE' : `${String(r.score).padStart(3)} [${safeGrade}]`;
      const scoreCol = rIncomplete
        ? c.yellow
        : r.score !== null && r.score >= 85
          ? c.green
          : r.score !== null && r.score >= 60
            ? c.yellow
            : c.red;
      const findingsPlain = `${r.findingsCount} finding${r.findingsCount === 1 ? '' : 's'}`;
      const timePlain = `${(r.elapsedMs / 1000).toFixed(1)}s`;
      const rightPlain = `${scoreLabelPlain}  ${findingsPlain} · ${timePlain}`;
      const routeBudget = Math.max(10, inner - 4 - rightPlain.length);
      const safeRoute = sanitizeTerminalText(r.route || r.url);
      const routeStr = truncateText(safeRoute, routeBudget);
      const paddedRoute = routeStr.padEnd(routeBudget);
      const rowPlainLen = 2 + paddedRoute.length + 2 + rightPlain.length;
      if (rowPlainLen <= inner) {
        out.push(
          line(
            `  ${c.white}${paddedRoute}${c.reset}  ${scoreCol}${c.bold}${scoreLabelPlain}${c.reset}  ${c.dim}${findingsPlain} · ${timePlain}${c.reset}`,
          ),
        );
      } else {
        const compactRow = `  ${safeRoute}  ${scoreLabelPlain}  ${findingsPlain} · ${timePlain}`;
        out.push(line(truncateText(compactRow, inner)));
      }
    }
    if (report.routesAudited!.length > 8) {
      out.push(
        line(`   ${c.gray}↳ ${report.routesAudited!.length - 8} more route(s) in JSON / HTML report${c.reset}`),
      );
    }
  }

  if (report.browserMatrix && report.browserMatrix.length > 0) {
    out.push(sep);
    out.push(line(`${c.bold}CROSS-BROWSER MATRIX${c.reset} ${c.dim}(${report.browserMatrix.length} engine${report.browserMatrix.length === 1 ? '' : 's'})${c.reset}`));
    for (const entry of report.browserMatrix) {
      const nameStr = truncateText(sanitizeTerminalText(entry.browserName), 22).padEnd(22);
      const scoreStr =
        entry.status === 'unavailable'
          ? 'UNAVAILABLE'
          : entry.score === null
            ? 'INCOMPLETE'
            : `${String(entry.score).padStart(3)}/100 [${entry.grade}]`;
      const scoreCol =
        entry.status === 'unavailable' || entry.score === null
          ? c.yellow
          : entry.score >= 85
            ? c.green
            : entry.score >= 65
              ? c.yellow
              : c.red;
      const v8Str = entry.jsCoverageSupported
        ? `V8 ${entry.jsCoveragePct !== undefined ? `${entry.jsCoveragePct.toFixed(0)}%` : 'on'}`
        : 'V8 N/A';
      const detail =
        entry.status === 'unavailable'
          ? truncateText(sanitizeTerminalText(entry.error ?? 'not installed'), 34)
          : `P0:${entry.p0} P1:${entry.p1} P2:${entry.p2} · ${v8Str} · ${(entry.elapsedMs / 1000).toFixed(1)}s`;
      out.push(line(`  ${c.white}${nameStr}${c.reset} ${scoreCol}${c.bold}${scoreStr.padEnd(12)}${c.reset} ${c.dim}${detail}${c.reset}`));
    }
  }

  out.push(sep);

  if (report.findings.length === 0 && incomplete) {
    const incMsg =
      report.coverage.incompleteReason === 'unverified-controls'
        ? `INCOMPLETE — all ${report.coverage.counts.unsure ?? 0} control(s) had no visible effect; no clean verdict.`
        : `INCOMPLETE — ${report.coverage.blockedControls.length} control(s) were untested; no clean verdict.`;
    out.push(line(`${c.yellow}${c.bold}${incMsg}${c.reset}`));
  } else if (report.findings.length === 0) {
    const uCount = report.coverage.counts.unsure ?? 0;
    const passMsg =
      uCount > 0
        ? `PASS — 0 findings (${uCount} unsure control(s) had no visible diff).`
        : `PASS — 0 findings! Your app survived ${persona.label.toLowerCase()} chaos cleanly.`;
    out.push(line(`${c.green}${c.bold}${passMsg}${c.reset}`));
  } else {
    out.push(line(`${c.bold}TOP FINDINGS${c.reset} ${c.dim}(showing ${Math.min(10, report.findings.length)} of ${report.findings.length})${c.reset}`));
    const sorted = [...report.findings].sort((a, b) => {
      const order = { P0: 0, P1: 1, P2: 2 };
      return order[a.severity] - order[b.severity];
    });

    for (const f of sorted.slice(0, 10)) {
      const sevColor = f.severity === 'P0' ? c.red : f.severity === 'P1' ? c.yellow : c.cyan;
      const safeSev = sanitizeTerminalText(f.severity);
      const safeKind = sanitizeTerminalText(f.kind);
      const safeTitle = sanitizeTerminalText(f.title);
      const sourceLoc = formatSourceLocation(f.source);
      const loc = sanitizeTerminalText(sourceLoc || f.selector || '');
      const safeRoute = f.route ? sanitizeTerminalText(f.route) : '';
      const browserPrefix = f.browser ? `[${f.browser}] ` : '';
      const detailLoc =
        multiRoute && safeRoute
          ? `${browserPrefix}${loc ? `[${safeRoute}] ${loc}` : `[${safeRoute}]`}`
          : `${browserPrefix}${loc}`;
      const kindStr = truncateText(safeKind, 27);
      const titleBudget = Math.max(10, inner - 4 - kindStr.length);
      const header = `${sevColor}${c.bold}${safeSev}${c.reset} ${c.white}${kindStr}${c.reset} ${c.dim}${truncateText(safeTitle, titleBudget)}${c.reset}`;
      out.push(line(header));
      if (detailLoc) {
        out.push(line(`   ${c.gray}↳ ${truncateText(detailLoc, inner - 5)}${c.reset}`));
      }
    }
  }

  out.push(sep);

  if (incomplete) {
    const counts = report.coverage.counts;
    const totalUntested = counts.blocked + counts.unavailable + counts.unattempted;
    if (report.browserMatrix && report.browserMatrix.length > 0) {
      out.push(
        line(
          `${c.yellow}${c.bold}INCOMPLETE COVERAGE:${c.reset} ${truncateText(`Reason: ${incompleteReasonText}`, inner - 'INCOMPLETE COVERAGE: '.length)}`,
        ),
      );
      if (totalUntested > 0) {
        out.push(line(`${c.yellow}${c.bold}BLOCKED COVERAGE:${c.reset} ${counts.blocked} occluded · ${counts.unavailable} unavailable · ${counts.unattempted} deadline`));
      }
    } else if (report.coverage.incompleteReason === 'no-controls-tested') {
      out.push(line(`${c.yellow}${c.bold}INCOMPLETE COVERAGE:${c.reset} Reason: no-controls-tested (0 interactive controls or forms tested)`));
    } else if (report.coverage.incompleteReason === 'unverified-controls') {
      out.push(line(`${c.yellow}${c.bold}INCOMPLETE COVERAGE:${c.reset} Reason: unverified-controls (all ${counts.unsure ?? 0} exercised control(s) unsure)`));
    } else if (totalUntested > 0) {
      out.push(line(`${c.yellow}${c.bold}BLOCKED COVERAGE:${c.reset} ${counts.blocked} occluded · ${counts.unavailable} unavailable · ${counts.unattempted} deadline`));
    } else {
      out.push(
        line(
          `${c.yellow}${c.bold}INCOMPLETE COVERAGE:${c.reset} ${truncateText(`Reason: ${incompleteReasonText}`, inner - 'INCOMPLETE COVERAGE: '.length)}`,
        ),
      );
    }
    for (const blocked of report.coverage.blockedControls.slice(0, 4)) {
      const safeSelector = sanitizeTerminalText(blocked.selector);
      const safeReason = sanitizeTerminalText(blocked.reason);
      const safeBlockedBy = blocked.blockedBy ? sanitizeTerminalText(blocked.blockedBy) : '';
      const detail = `${safeSelector} (${safeReason}${safeBlockedBy ? ` by ${safeBlockedBy}` : ''})`;
      out.push(line(`   ${c.gray}↳ ${truncateText(detail, inner - 5)}${c.reset}`));
    }
    if (report.coverage.blockedControls.length > 4) {
      out.push(line(`   ${c.gray}↳ ${report.coverage.blockedControls.length - 4} more in JSON / HTML report${c.reset}`));
    }
    out.push(sep);
  }

  const unsureCount = report.coverage.counts.unsure ?? 0;
  if (unsureCount > 0) {
    out.push(line(`${c.cyan}UNSURE:${c.reset} ${unsureCount} control(s) ran handlers with no visible state diff (0 penalty)`));
  }

  if (report.skippedSafe.length > 0) {
    const names = report.skippedSafe
      .slice(0, 4)
      .map((s) => sanitizeTerminalText(s.text || s.selector))
      .join(', ');
    const safePrefix = `SAFE GUARD: Skipped ${report.skippedSafe.length} protected control(s): `;
    const safeBudget = Math.max(10, inner - safePrefix.length);
    out.push(
      line(
        `${c.green}SAFE GUARD:${c.reset} Skipped ${c.bold}${report.skippedSafe.length}${c.reset} protected control(s): ${c.dim}${truncateText(names, safeBudget)}${c.reset}`,
      ),
    );
  }

  if (report.writeAttempts && report.writeAttempts.length > 0) {
    out.push(line(formatWriteAttemptsLine(report.writeAttempts, inner, c)));
  }

  if (report.jsCoverage?.enabled) {
    const cov = report.jsCoverage;
    const pct = Number.isFinite(cov.coveragePct) ? cov.coveragePct.toFixed(1) : '0.0';
    const isoPart = report.isolationMode
      ? ` · isolation: ${sanitizeTerminalText(report.isolationMode)}`
      : '';
    const covSummary = `${cov.functionsExecuted}/${cov.totalFunctions} functions (${pct}%)${isoPart}`;
    const covBudget = Math.max(10, inner - 'JS COVERAGE: '.length);
    out.push(
      line(`${c.cyan}JS COVERAGE:${c.reset} ${c.dim}${truncateText(covSummary, covBudget)}${c.reset}`),
    );
  } else if (report.isolationMode) {
    const safeIso = sanitizeTerminalText(report.isolationMode);
    if (report.browserEngine && report.browserEngine !== 'chrome') {
      const covSummary = `N/A (V8 coverage is Chromium-only) · isolation: ${safeIso}`;
      out.push(
        line(`${c.cyan}JS COVERAGE:${c.reset} ${c.dim}${truncateText(covSummary, inner - 'JS COVERAGE: '.length)}${c.reset}`),
      );
    } else {
      out.push(
        line(`${c.dim}ISOLATION:${c.reset} ${c.white}${truncateText(safeIso, inner - 11)}${c.reset}`),
      );
    }
  }

  const replayCmd = sanitizeTerminalText(buildReplayCommand(report));
  out.push(line(`${c.dim}Replay:${c.reset} ${c.cyan}${truncateText(replayCmd, inner - 8)}${c.reset}`));
  if (report.reportHtmlPath) {
    const safeReportHtmlPath = sanitizeTerminalText(report.reportHtmlPath);
    out.push(line(`${c.dim}Report:${c.reset} ${c.white}${truncateText(safeReportHtmlPath, inner - 8)}${c.reset}`));
  }
  if (report.tracePath) {
    const safeTracePath = sanitizeTerminalText(report.tracePath);
    out.push(
      line(`${c.dim}TRACE SAVED:${c.reset} ${c.white}${truncateText(safeTracePath, inner - 13)}${c.reset}`),
    );
  }
  if (report.apngPath) {
    const safeApngPath = sanitizeTerminalText(report.apngPath);
    const framesSuffix = typeof report.apngFrames === 'number' ? ` (${report.apngFrames} frames)` : '';
    const pathBudget = Math.max(8, inner - 13 - framesSuffix.length);
    const apngText = `${truncateText(safeApngPath, pathBudget)}${framesSuffix}`;
    out.push(
      line(`${c.dim}APNG REPLAY:${c.reset} ${c.white}${truncateText(apngText, inner - 13)}${c.reset}`),
    );
  }
  if (report.gifPath) {
    const safeGifPath = sanitizeTerminalText(report.gifPath);
    const framesSuffix = typeof report.gifFrames === 'number' ? ` (${report.gifFrames} frames)` : '';
    const pathBudget = Math.max(8, inner - 5 - framesSuffix.length);
    const gifText = `${truncateText(safeGifPath, pathBudget)}${framesSuffix}`;
    out.push(line(`${c.dim}GIF:${c.reset} ${c.white}${truncateText(gifText, inner - 5)}${c.reset}`));
  }

  out.push(`${c.gray}╰${'─'.repeat(width - 2)}╯${c.reset}`);
  return out.join('\n');
}
