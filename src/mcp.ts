#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WarmBrowserPool, type WarmBrowserContextLease } from './browser.js';
import { parseViewportsArg } from './cli.js';
import { RATTLE_VERSION, runRattle } from './engine.js';
import { isLocalhostUrl, validateAndNormalizeTargetUrl } from './guards.js';
import { judgeTrace } from './judge.js';
import { generateSeed } from './prng.js';
import { buildAgentRepairPrompt } from './prompt.js';
import { DEFAULT_LAST_STATE_PATH } from './recheck-state.js';
import { renderHtmlReport } from './report.js';
import { sanitizeTerminalText } from './scorecard.js';
import { readTraceJsonl } from './trace.js';
import {
  DEFAULT_VIEWPORTS,
  type CoverageSummary,
  type Finding,
  type IsolationMode,
  type JsCoverageSummary,
  type Persona,
  type RattleOptions,
  type RattleReport,
  type RecheckSummary,
  type RouteAuditSummary,
  type ScorecardSummary,
  type ViewportSpec,
  type WriteAttemptSummary,
} from './types.js';

export const DEFAULT_MCP_PROTOCOL_VERSION = '2024-11-05';
export const MAX_MCP_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_QUEUED_CALLS = 4;

const MAX_MCP_HEADER_BYTES = 16 * 1024;
const HEADER_SEP_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const HEADER_SEP_LF = Buffer.from('\n\n', 'ascii');

export type McpAuditToolName = 'rattle_audit' | 'rattle_crawl' | 'rattle_recheck';
export type McpToolName = McpAuditToolName | 'rattle_judge_trace';

export type JsonRpcId = string | number | null;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpStructuredSummary {
  tool: RattleReport['tool'];
  version: string;
  url: string;
  seed: number;
  persona: Persona;
  score: number | null;
  grade: ScorecardSummary['grade'];
  coverageStatus: CoverageSummary['status'];
  incompleteReason?: CoverageSummary['incompleteReason'];
  counts: ScorecardSummary['counts'];
  findings: Array<Omit<Finding, 'screenshotBase64'>>;
  writeAttempts?: WriteAttemptSummary[];
  routesAudited?: RouteAuditSummary[];
  recheckSummary?: RecheckSummary;
  reportHtmlPath?: string;
  gifPath?: string;
  jsCoverage?: JsCoverageSummary;
  isolationMode?: IsolationMode;
  tracePath?: string;
  apngPath?: string;
  apngFrames?: number;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: McpStructuredSummary;
  isError?: boolean;
}

export interface McpServerOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  runAudit?: typeof runRattle;
  useWarmPool?: boolean;
}

export interface McpServerHandle {
  close: () => Promise<void>;
}

const VALID_PERSONAS: readonly Persona[] = ['raccoon', 'toddler', 'gremlin'];

const SHARED_SAFE_AUDIT_PROPERTIES: Record<string, Record<string, unknown>> = {
  url: {
    type: 'string',
    description:
      'Target http:// or https:// URL to audit. Localhost/127.0.0.1 is allowed by default; non-localhost targets require allowRemote: true.',
  },
  browser: {
    type: 'string',
    enum: ['chrome', 'firefox', 'safari', 'all'],
    default: 'chrome',
    description:
      'Browser engine to audit: chrome (default), firefox (WebDriver BiDi), safari (macOS safaridriver), or all (multi-browser matrix).',
  },
  persona: {
    type: 'string',
    enum: ['raccoon', 'toddler', 'gremlin'],
    default: 'raccoon',
    description:
      'Chaos critter persona: raccoon (balanced), toddler (mobile + rapid-tap), or gremlin (modals + deep forms).',
  },
  durationSec: {
    type: 'number',
    minimum: 3,
    maximum: 600,
    default: 20,
    description: 'Target chaos duration budget in seconds (3..600).',
  },
  timeoutSec: {
    type: 'number',
    minimum: 1,
    maximum: 600,
    description: 'Hard total run time limit in seconds (1..600).',
  },
  viewports: {
    type: 'string',
    description:
      'Comma-separated WIDTHxHEIGHT viewport list (e.g. "1440x900,768x1024,375x812"). Defaults to desktop-1440, tablet-768, mobile-375.',
  },
  seed: {
    type: 'integer',
    minimum: 1,
    description: 'Deterministic positive integer PRNG seed (>= 1) for exact replay.',
  },
  headless: {
    type: 'boolean',
    default: true,
    description: 'Run Chrome in headless mode (default: true for MCP).',
  },
  incognito: {
    type: 'boolean',
    default: false,
    description: 'Launch in incognito mode and flag silent 200 OK [] endpoints.',
  },
  allowWrites: {
    type: 'boolean',
    default: false,
    description:
      'Permit same-origin POST/PUT/PATCH writes to reach the server (mutually exclusive with stubWrites200). Destructive guards remain enforced.',
  },
  stubWrites200: {
    type: 'boolean',
    default: false,
    description:
      'Intercept same-origin POST/PUT/PATCH writes at the wire and return synthetic 200 OK JSON responses (mutually exclusive with allowWrites).',
  },
  allowRemote: {
    type: 'boolean',
    default: false,
    description:
      'Allow targeting non-localhost URLs. Enable ONLY for disposable staging/preview apps you own.',
  },
  skipDoubleClick: {
    type: 'boolean',
    default: false,
    description: 'Skip Phase D rapid double-click duplicate-submission testing.',
  },
  captureScreenshots: {
    type: 'boolean',
    default: false,
    description:
      'Capture cropped PNG screenshots for HTML reports (default: false in MCP; base64 screenshots are always omitted from MCP responses).',
  },
  outPath: {
    type: 'string',
    description: 'Optional output file path for the self-contained HTML Damage Report.',
  },
  recordGifPath: {
    type: 'string',
    description: 'Optional output file path to record an animated GIF replay of the audit.',
  },
  concurrency: {
    type: 'integer',
    minimum: 1,
    maximum: 6,
    default: 1,
    description: 'Parallel tab concurrency for viewport/route execution (1..6; default 4 for rattle_crawl, 1 for others).',
  },
  saveTracePath: {
    type: 'string',
    description: 'Optional output file path (.jsonl) to save the canonical append-only Rattle trace log.',
  },
  recordApngPath: {
    type: 'string',
    description: 'Optional output file path (.png or .apng) to record a lossless 24-bit APNG replay of the audit.',
  },
};

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'rattle_audit',
    description:
      'Run a single-page visual chaos audit and Potemkin-UI inspection against a local (or explicitly allowed staging) web app. Detects dead buttons/links, 375px mobile overflows, trapped modals, hostile-input crashes, swallowed 500s, duplicate POSTs, and broken assets with zero LLM tokens.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: { ...SHARED_SAFE_AUDIT_PROPERTIES },
    },
  },
  {
    name: 'rattle_crawl',
    description:
      'Run a bounded same-origin multi-route chaos crawl (1..25 routes, default 5) across discovered in-app pages while enforcing destructive-action and origin-lock safety guards.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: SHARED_SAFE_AUDIT_PROPERTIES.url,
        maxRoutes: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          default: 5,
          description: 'Maximum number of same-origin routes to crawl and audit (1..25, default: 5).',
        },
        persona: SHARED_SAFE_AUDIT_PROPERTIES.persona,
        durationSec: SHARED_SAFE_AUDIT_PROPERTIES.durationSec,
        timeoutSec: SHARED_SAFE_AUDIT_PROPERTIES.timeoutSec,
        viewports: SHARED_SAFE_AUDIT_PROPERTIES.viewports,
        seed: SHARED_SAFE_AUDIT_PROPERTIES.seed,
        headless: SHARED_SAFE_AUDIT_PROPERTIES.headless,
        incognito: SHARED_SAFE_AUDIT_PROPERTIES.incognito,
        allowWrites: SHARED_SAFE_AUDIT_PROPERTIES.allowWrites,
        stubWrites200: SHARED_SAFE_AUDIT_PROPERTIES.stubWrites200,
        allowRemote: SHARED_SAFE_AUDIT_PROPERTIES.allowRemote,
        skipDoubleClick: SHARED_SAFE_AUDIT_PROPERTIES.skipDoubleClick,
        captureScreenshots: SHARED_SAFE_AUDIT_PROPERTIES.captureScreenshots,
        outPath: SHARED_SAFE_AUDIT_PROPERTIES.outPath,
        recordGifPath: SHARED_SAFE_AUDIT_PROPERTIES.recordGifPath,
        concurrency: {
          ...SHARED_SAFE_AUDIT_PROPERTIES.concurrency,
          default: 4,
        },
        saveTracePath: SHARED_SAFE_AUDIT_PROPERTIES.saveTracePath,
        recordApngPath: SHARED_SAFE_AUDIT_PROPERTIES.recordApngPath,
      },
    },
  },
  {
    name: 'rattle_recheck',
    description:
      'Run a fast targeted recheck of previously failing findings against a target URL, optionally loading prior failures from a saved Rattle JSON report or state file via onlyFailedFrom.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: SHARED_SAFE_AUDIT_PROPERTIES.url,
        onlyFailedFrom: {
          type: 'string',
          description:
            'Optional path to a saved Rattle JSON report or state file used to target and diff previously failing findings.',
        },
        persona: SHARED_SAFE_AUDIT_PROPERTIES.persona,
        durationSec: SHARED_SAFE_AUDIT_PROPERTIES.durationSec,
        timeoutSec: SHARED_SAFE_AUDIT_PROPERTIES.timeoutSec,
        seed: SHARED_SAFE_AUDIT_PROPERTIES.seed,
        viewports: SHARED_SAFE_AUDIT_PROPERTIES.viewports,
        headless: SHARED_SAFE_AUDIT_PROPERTIES.headless,
        allowRemote: SHARED_SAFE_AUDIT_PROPERTIES.allowRemote,
        stubWrites200: SHARED_SAFE_AUDIT_PROPERTIES.stubWrites200,
        concurrency: SHARED_SAFE_AUDIT_PROPERTIES.concurrency,
        saveTracePath: SHARED_SAFE_AUDIT_PROPERTIES.saveTracePath,
        recordApngPath: SHARED_SAFE_AUDIT_PROPERTIES.recordApngPath,
      },
    },
  },
  {
    name: 'rattle_judge_trace',
    description:
      'Deterministically replay and judge a saved canonical Rattle trace (.jsonl) offline in <1ms with zero Chrome launch, returning the compact Agent Repair Brief, structured summary, and optional HTML Damage Report.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['tracePath'],
      properties: {
        tracePath: {
          type: 'string',
          description:
            'Path to a saved Vodr Rattle canonical trace (.jsonl) file inside the current workspace or system temp directory.',
        },
        outPath: {
          type: 'string',
          description: 'Optional output file path (.html) for the self-contained HTML Damage Report.',
        },
      },
    },
  },
];

const TOOL_ALLOWED_KEYS: Record<McpToolName, ReadonlySet<string>> = {
  rattle_audit: new Set(Object.keys((MCP_TOOLS[0]!.inputSchema as { properties: Record<string, unknown> }).properties)),
  rattle_crawl: new Set(Object.keys((MCP_TOOLS[1]!.inputSchema as { properties: Record<string, unknown> }).properties)),
  rattle_recheck: new Set(
    Object.keys((MCP_TOOLS[2]!.inputSchema as { properties: Record<string, unknown> }).properties),
  ),
  rattle_judge_trace: new Set(
    Object.keys((MCP_TOOLS[3]!.inputSchema as { properties: Record<string, unknown> }).properties),
  ),
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMcpToolName(value: string): value is McpToolName {
  return (
    value === 'rattle_audit' ||
    value === 'rattle_crawl' ||
    value === 'rattle_recheck' ||
    value === 'rattle_judge_trace'
  );
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseOptionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid argument "${field}": expected a boolean.`);
  }
  return value;
}

const EXACT_SENSITIVE_ROOTS_POSIX_LOWER = new Set([
  '/etc',
  '/private/etc',
  '/usr',
  '/system',
  '/bin',
  '/sbin',
  '/var',
  '/private',
  '/private/var',
  '/proc',
  '/sys',
]);

const EXACT_SENSITIVE_ROOTS_POSIX_CASE = new Set([
  '/etc',
  '/private/etc',
  '/usr',
  '/System',
  '/bin',
  '/sbin',
  '/var',
  '/private',
  '/private/var',
  '/proc',
  '/sys',
]);

const SUBTREE_SENSITIVE_ROOTS_POSIX_LOWER = [
  '/etc',
  '/private/etc',
  '/system',
  '/bin',
  '/sbin',
  '/proc',
  '/sys',
] as const;

const SUBTREE_SENSITIVE_ROOTS_POSIX_CASE = [
  '/etc',
  '/private/etc',
  '/System',
  '/bin',
  '/sbin',
  '/proc',
  '/sys',
] as const;

const EXACT_SENSITIVE_ROOTS_WIN32 = new Set([
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
]);

function isDisallowedMcpWorkspaceDir(dirPath: string): boolean {
  const parsedRoot = path.parse(dirPath).root;
  if (parsedRoot && dirPath === parsedRoot) return true;
  const trimmed = dirPath.replace(/[\\/]+$/, '');
  if (!trimmed || (parsedRoot && trimmed === parsedRoot.replace(/[\\/]+$/, ''))) {
    return true;
  }
  if (/^[a-z]:$/i.test(trimmed)) {
    return true;
  }
  if (process.platform === 'win32') {
    const lower = trimmed.toLowerCase();
    if (EXACT_SENSITIVE_ROOTS_WIN32.has(lower)) return true;
    if (lower.startsWith('c:\\windows\\')) return true;
    for (const envKey of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
      const envVal = process.env[envKey]?.trim().replace(/[\\/]+$/, '').toLowerCase();
      if (!envVal) continue;
      if (lower === envVal) return true;
      if ((envKey === 'SystemRoot' || envKey === 'WINDIR') && lower.startsWith(`${envVal}\\`)) {
        return true;
      }
    }
    return false;
  }
  if (process.platform === 'darwin') {
    const lower = trimmed.toLowerCase();
    if (EXACT_SENSITIVE_ROOTS_POSIX_LOWER.has(lower)) return true;
    for (const root of SUBTREE_SENSITIVE_ROOTS_POSIX_LOWER) {
      if (lower.startsWith(`${root}/`)) return true;
    }
    return false;
  }
  if (EXACT_SENSITIVE_ROOTS_POSIX_CASE.has(trimmed)) return true;
  for (const root of SUBTREE_SENSITIVE_ROOTS_POSIX_CASE) {
    if (trimmed.startsWith(`${root}/`)) return true;
  }
  return false;
}

interface AllowedBaseDirEntry {
  logical: string;
  real: string;
}

function getAllowedMcpBaseDirEntries(cwd: string = process.cwd()): AllowedBaseDirEntry[] {
  const entries: AllowedBaseDirEntry[] = [];
  const seenReal = new Set<string>();

  const addDir = (raw: string | undefined, rejectDisallowedWorkspace: boolean): void => {
    if (!raw) return;
    const logical = path.resolve(raw);
    let real: string;
    try {
      real = fs.realpathSync(logical);
    } catch {
      real = logical;
    }
    if (rejectDisallowedWorkspace && (isDisallowedMcpWorkspaceDir(real) || isDisallowedMcpWorkspaceDir(logical))) {
      return;
    }
    if (!seenReal.has(real)) {
      seenReal.add(real);
      entries.push({ logical, real });
    }
  };

  addDir(cwd, true);
  addDir(os.tmpdir(), false);
  return entries;
}

export function getAllowedMcpBaseDirs(cwd: string = process.cwd()): string[] {
  return getAllowedMcpBaseDirEntries(cwd).map((entry) => entry.real);
}

function isStrictlyInsideDir(candidate: string, baseDir: string): boolean {
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const rel = path.relative(normBase, normCandidate);
  if (!rel || rel === '.') return false;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function hasAnyRequiredExtension(filePath: string, allowedExtensions: readonly string[]): boolean {
  const base = path.basename(filePath);
  const lowerBase = base.toLowerCase();
  return allowedExtensions.some(
    (ext) => base.length > ext.length && lowerBase.endsWith(ext.toLowerCase()),
  );
}

function formatExtensionRequirement(allowedExtensions: readonly string[]): string {
  if (allowedExtensions.length === 1) {
    return `"${allowedExtensions[0]!}"`;
  }
  return allowedExtensions.map((ext) => `"${ext}"`).join(' or ');
}

function makeUniformConfinementError(field: string): Error {
  return new Error(
    `Invalid argument "${field}": path must resolve strictly inside the current workspace or system temp directory.`,
  );
}

export function validateMcpFilePathWithExtensions(
  rawValue: unknown,
  field: string,
  allowedExtensions: readonly string[],
  cwd: string = process.cwd(),
): string | undefined {
  if (rawValue === undefined) return undefined;
  if (typeof rawValue !== 'string') {
    throw new Error(`Invalid argument "${field}": expected a non-empty file path string.`);
  }
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid argument "${field}": expected a non-empty file path without NUL bytes.`);
  }
  if (!hasAnyRequiredExtension(trimmed, allowedExtensions)) {
    throw new Error(
      `Invalid argument "${field}": path must end with ${formatExtensionRequirement(allowedExtensions)}.`,
    );
  }

  const allowedEntries = getAllowedMcpBaseDirEntries(cwd);
  const realAllowedDirs = allowedEntries.map((entry) => entry.real);
  const abs = path.resolve(cwd, trimmed);

  // Step 1: Confirm logical confinement inside an allowed base directory BEFORE any filesystem
  // stat calls so outside paths (symlinks, directories, file-as-parent, nonexistent) all throw
  // the single uniform confinement error with zero metadata oracle.
  let matchedBase: { baseDir: string; baseReal: string } | null = null;
  for (const entry of allowedEntries) {
    const candidates = entry.logical === entry.real ? [entry.real] : [entry.real, entry.logical];
    for (const baseDir of candidates) {
      if (isStrictlyInsideDir(abs, baseDir)) {
        if (!matchedBase || baseDir.length > matchedBase.baseDir.length) {
          matchedBase = { baseDir, baseReal: entry.real };
        }
      }
    }
  }
  if (!matchedBase) {
    throw makeUniformConfinementError(field);
  }

  // Step 2: Walk top-down from the matched real base directory so any symlinked ancestor escaping
  // allowedDirs immediately triggers the uniform confinement error without ever statting outside.
  const rel = path.relative(matchedBase.baseDir, abs);
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    throw makeUniformConfinementError(field);
  }

  let curReal = matchedBase.baseReal;
  let resolvedPath = curReal;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const nextPath = path.join(curReal, seg);

    let st: fs.Stats;
    try {
      st = fs.lstatSync(nextPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        resolvedPath = path.join(curReal, ...segments.slice(i));
        break;
      }
      throw new Error(`Invalid argument "${field}": path is not accessible inside an allowed directory.`);
    }

    if (isLast) {
      if (st.isSymbolicLink()) {
        throw new Error(`Invalid argument "${field}": symbolic links are not permitted.`);
      }
      if (!st.isFile()) {
        throw new Error(`Invalid argument "${field}": path must refer to a regular file.`);
      }
      resolvedPath = nextPath;
      break;
    }

    if (st.isSymbolicLink()) {
      let realNext: string;
      try {
        realNext = fs.realpathSync(nextPath);
      } catch {
        throw makeUniformConfinementError(field);
      }
      const staysInside = realAllowedDirs.some(
        (baseDir) => realNext === baseDir || isStrictlyInsideDir(realNext, baseDir),
      );
      if (!staysInside) {
        throw makeUniformConfinementError(field);
      }
      let targetStat: fs.Stats;
      try {
        targetStat = fs.statSync(realNext);
      } catch {
        throw makeUniformConfinementError(field);
      }
      if (!targetStat.isDirectory()) {
        throw new Error(`Invalid argument "${field}": parent path is not a directory.`);
      }
      curReal = realNext;
      continue;
    }

    if (!st.isDirectory()) {
      throw new Error(`Invalid argument "${field}": parent path is not a directory.`);
    }
    curReal = nextPath;
  }

  const isAllowed = realAllowedDirs.some((baseDir) => isStrictlyInsideDir(resolvedPath, baseDir));
  if (!isAllowed) {
    throw makeUniformConfinementError(field);
  }
  if (!hasAnyRequiredExtension(resolvedPath, allowedExtensions)) {
    throw new Error(
      `Invalid argument "${field}": resolved path must end with ${formatExtensionRequirement(allowedExtensions)}.`,
    );
  }

  return resolvedPath;
}

export function validateMcpFilePath(
  rawValue: unknown,
  field: string,
  requiredExt: '.html' | '.gif' | '.json' | '.jsonl' | '.png' | '.apng',
  cwd: string = process.cwd(),
): string | undefined {
  return validateMcpFilePathWithExtensions(rawValue, field, [requiredExt], cwd);
}

const MCP_OUTPUT_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  outPath: ['.html'],
  recordGifPath: ['.gif'],
  saveTracePath: ['.jsonl'],
  recordApngPath: ['.png', '.apng'],
  saveStatePath: ['.json'],
  onlyFailedFrom: ['.json'],
};

const ALL_MCP_OUTPUT_EXTENSIONS: readonly string[] = ['.html', '.gif', '.jsonl', '.png', '.apng', '.json'];

export function validateMcpOutputPathOnCommit(
  filePath: string,
  argName: string,
  allowedExtensions: readonly string[],
  cwd: string = process.cwd(),
): string {
  const resolved = validateMcpFilePathWithExtensions(filePath, argName, allowedExtensions, cwd);
  if (!resolved) {
    throw new Error(`Invalid argument "${argName}": expected a non-empty file path string.`);
  }
  return resolved;
}

function sanitizeMcpToolError(toolName: McpToolName, err: unknown): string {
  const message = formatError(err);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const isFsCode =
    typeof code === 'string' &&
    /^(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ELOOP|ENAMETOOLONG|EBADF)$/.test(code);

  if (message.startsWith('Invalid argument "') && !isFsCode) {
    return message;
  }

  if (toolName === 'rattle_judge_trace') {
    if (
      !isFsCode &&
      (message === 'Tool arguments must be a JSON object.' ||
        message.startsWith('Unknown argument "') ||
        message.startsWith('Missing or invalid required argument "'))
    ) {
      return message;
    }
    if (code === 'ENOENT' || /Trace file not found|not found/i.test(message)) {
      return 'Trace judgment failed: trace file was not found or is unreadable.';
    }
    if (/exceeds 32 MiB/i.test(message)) {
      return 'Trace judgment failed: trace file exceeds the 32 MiB safety limit.';
    }
    if (/symbolic link/i.test(message)) {
      return 'Trace judgment failed: symbolic links are not permitted.';
    }
    if (isFsCode) {
      return 'Trace judgment failed: trace or report file is unreadable or cannot be written.';
    }
    return 'Trace judgment failed: trace file is unreadable or not a valid Vodr Rattle JSONL trace.';
  }

  if (
    toolName === 'rattle_recheck' &&
    (isFsCode ||
      /--only-failed|onlyFailedFrom|Failed to parse|Unexpected token|is not valid JSON|JSON\.parse|not a regular file|exceeds 16 MiB|does not match target origin/i.test(
        message,
      ))
  ) {
    if (/does not match target origin/i.test(message)) {
      return 'Recheck failed: prior findings state file origin does not match target URL origin.';
    }
    if (/not found|ENOENT/i.test(message)) {
      return 'Recheck failed: prior findings state file was not found or is unreadable.';
    }
    return 'Recheck failed: prior findings state file is unreadable or not a valid Vodr Rattle JSON report.';
  }

  if (isFsCode) {
    return `${toolName} failed: filesystem operation failed (${code}).`;
  }

  return message;
}

function parseOptionalViewports(value: unknown): ViewportSpec[] {
  if (value === undefined) return DEFAULT_VIEWPORTS;
  if (typeof value !== 'string') {
    throw new Error('Invalid argument "viewports": expected a comma-separated WIDTHxHEIGHT string (e.g. "1440x900,375x812").');
  }
  return parseViewportsArg(value);
}

export interface JudgeTraceToolOptions {
  tracePath: string;
  outPath?: string;
}

export function buildJudgeTraceOptions(rawArgs: unknown): JudgeTraceToolOptions {
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  const args: Record<string, unknown> = rawArgs ?? {};
  const allowedKeys = TOOL_ALLOWED_KEYS.rattle_judge_trace;
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown argument "${key}" for tool "rattle_judge_trace".`);
    }
  }
  if (args.tracePath === undefined) {
    throw new Error('Missing or invalid required argument "tracePath": expected a ".jsonl" file path string.');
  }
  const tracePath = validateMcpFilePathWithExtensions(args.tracePath, 'tracePath', ['.jsonl']);
  if (!tracePath) {
    throw new Error('Invalid argument "tracePath": expected a non-empty file path string.');
  }
  const outPath = validateMcpFilePathWithExtensions(args.outPath, 'outPath', ['.html']);
  return { tracePath, outPath };
}

function writeHtmlReportAtomic(resolvedOutPath: string, html: string): string {
  const verifiedOutPath = validateMcpOutputPathOnCommit(resolvedOutPath, 'outPath', ['.html']);
  fs.mkdirSync(path.dirname(verifiedOutPath), { recursive: true, mode: 0o700 });
  const randSuffix = crypto.randomBytes(6).toString('hex');
  const tempPath = `${verifiedOutPath}.rattle-${process.pid}-${Date.now()}-${randSuffix}.tmp`;
  let committed = false;
  try {
    fs.writeFileSync(tempPath, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, 0o600);
    }
    validateMcpOutputPathOnCommit(verifiedOutPath, 'outPath', ['.html']);
    fs.renameSync(tempPath, verifiedOutPath);
    committed = true;
  } finally {
    if (!committed) {
      fs.rmSync(tempPath, { force: true });
    }
  }
  return verifiedOutPath;
}

export function buildRattleOptionsForTool(
  toolName: McpAuditToolName,
  rawArgs: unknown,
  onProgress?: (message: string) => void,
): RattleOptions {
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  const args: Record<string, unknown> = rawArgs ?? {};

  // Hard security boundary: never permit destructive guard bypass via autonomous MCP callers.
  if (Object.prototype.hasOwnProperty.call(args, 'allowDestructive') && args.allowDestructive !== undefined) {
    if (args.allowDestructive !== false) {
      throw new Error(
        'Security policy violation: allowDestructive is prohibited via MCP. Destructive-action guards are strictly enforced.',
      );
    }
  }

  const allowedKeys = TOOL_ALLOWED_KEYS[toolName];
  for (const key of Object.keys(args)) {
    if (key === 'allowDestructive') continue;
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown argument "${key}" for tool "${toolName}".`);
    }
  }

  if (typeof args.url !== 'string' || !args.url.trim()) {
    throw new Error('Missing or invalid required argument "url": expected an http:// or https:// URL string.');
  }
  const normalizedUrl = validateAndNormalizeTargetUrl(args.url);

  const allowRemote = parseOptionalBoolean(args.allowRemote, 'allowRemote', false);
  if (!isLocalhostUrl(normalizedUrl) && !allowRemote) {
    const host = new URL(normalizedUrl).host;
    throw new Error(
      `Refusing to target remote host "${host}" without allowRemote: true. ` +
        'Vodr Rattle clicks controls and submits forms; pass allowRemote: true ONLY for disposable staging/preview apps you own.',
    );
  }

  const allowWrites = parseOptionalBoolean(args.allowWrites, 'allowWrites', false);
  const stubWrites200 = parseOptionalBoolean(args.stubWrites200, 'stubWrites200', false);
  if (allowWrites && stubWrites200) {
    throw new Error(
      'Invalid arguments: allowWrites and stubWrites200 are mutually exclusive. Enable at most one write-handling mode.',
    );
  }

  let browser: 'chrome' | 'firefox' | 'safari' | 'all' = 'chrome';
  if (args.browser !== undefined) {
    if (
      typeof args.browser !== 'string' ||
      !['chrome', 'firefox', 'safari', 'all'].includes(args.browser)
    ) {
      throw new Error('Invalid argument "browser": expected one of chrome, firefox, safari, all.');
    }
    browser = args.browser as 'chrome' | 'firefox' | 'safari' | 'all';
  }

  let persona: Persona = 'raccoon';
  if (args.persona !== undefined) {
    if (typeof args.persona !== 'string' || !VALID_PERSONAS.includes(args.persona as Persona)) {
      throw new Error(`Invalid argument "persona": expected one of ${VALID_PERSONAS.join(', ')}.`);
    }
    persona = args.persona as Persona;
  }

  let durationSec = 20;
  if (args.durationSec !== undefined) {
    if (
      typeof args.durationSec !== 'number' ||
      !Number.isFinite(args.durationSec) ||
      args.durationSec < 3 ||
      args.durationSec > 600
    ) {
      throw new Error('Invalid argument "durationSec": expected a number between 3 and 600.');
    }
    durationSec = args.durationSec;
  }

  let timeoutSec: number | undefined;
  if (args.timeoutSec !== undefined) {
    if (
      typeof args.timeoutSec !== 'number' ||
      !Number.isFinite(args.timeoutSec) ||
      args.timeoutSec < 1 ||
      args.timeoutSec > 600
    ) {
      throw new Error('Invalid argument "timeoutSec": expected a number between 1 and 600.');
    }
    timeoutSec = args.timeoutSec;
  }

  let seed: number | undefined;
  if (args.seed !== undefined) {
    if (typeof args.seed !== 'number' || !Number.isSafeInteger(args.seed) || args.seed < 1) {
      throw new Error('Invalid argument "seed": expected a positive integer >= 1.');
    }
    seed = args.seed;
  }

  let crawlMaxRoutes: number | undefined;
  if (toolName === 'rattle_crawl') {
    if (args.maxRoutes === undefined) {
      crawlMaxRoutes = 5;
    } else if (
      typeof args.maxRoutes !== 'number' ||
      !Number.isInteger(args.maxRoutes) ||
      args.maxRoutes < 1 ||
      args.maxRoutes > 25
    ) {
      throw new Error('Invalid argument "maxRoutes": expected an integer between 1 and 25.');
    } else {
      crawlMaxRoutes = args.maxRoutes;
    }
  }

  let concurrency = toolName === 'rattle_crawl' ? 4 : 1;
  if (args.concurrency !== undefined) {
    if (
      typeof args.concurrency !== 'number' ||
      !Number.isInteger(args.concurrency) ||
      args.concurrency < 1 ||
      args.concurrency > 6
    ) {
      throw new Error('Invalid argument "concurrency": expected an integer between 1 and 6.');
    }
    concurrency = args.concurrency;
  }

  const viewports = parseOptionalViewports(args.viewports);
  const headless = parseOptionalBoolean(args.headless, 'headless', true);
  const incognito = parseOptionalBoolean(args.incognito, 'incognito', false);
  const skipDoubleClick = parseOptionalBoolean(args.skipDoubleClick, 'skipDoubleClick', false);
  const captureScreenshots = parseOptionalBoolean(args.captureScreenshots, 'captureScreenshots', false);
  const outPath = validateMcpFilePath(args.outPath, 'outPath', '.html');
  const recordGifPath = validateMcpFilePath(args.recordGifPath, 'recordGifPath', '.gif');
  const saveTracePath = validateMcpFilePathWithExtensions(args.saveTracePath, 'saveTracePath', ['.jsonl']);
  const recordApngPath = validateMcpFilePathWithExtensions(args.recordApngPath, 'recordApngPath', ['.png', '.apng']);
  const saveStatePath =
    toolName === 'rattle_audit' || toolName === 'rattle_crawl' ? DEFAULT_LAST_STATE_PATH : undefined;

  let onlyFailedFrom: string | undefined;
  if (toolName === 'rattle_recheck') {
    if (args.onlyFailedFrom === undefined) {
      validateMcpFilePath(DEFAULT_LAST_STATE_PATH, 'onlyFailedFrom', '.json');
      onlyFailedFrom = DEFAULT_LAST_STATE_PATH;
    } else {
      onlyFailedFrom = validateMcpFilePath(args.onlyFailedFrom, 'onlyFailedFrom', '.json');
    }
  }

  const callCwd = process.cwd();
  const validateOutputPathOnCommit = (outputPath: string, label: string): void => {
    const allowedExtensions = MCP_OUTPUT_EXTENSIONS[label] ?? ALL_MCP_OUTPUT_EXTENSIONS;
    validateMcpOutputPathOnCommit(outputPath, label, allowedExtensions, callCwd);
  };

  return {
    url: normalizedUrl,
    browser,
    headless,
    persona,
    durationSec,
    timeoutSec,
    viewports,
    seed: seed ?? generateSeed(),
    loginWait: false,
    incognito,
    allowWrites,
    stubWrites200,
    allowDestructive: false,
    allowRemote,
    skipDoubleClick,
    crawlMaxRoutes,
    onlyFailedFrom,
    saveStatePath,
    recordGifPath,
    outPath,
    concurrency,
    saveTracePath,
    recordApngPath,
    validateOutputPathOnCommit,
    openReport: false,
    promptMode: false,
    jsonMode: true,
    ciMode: false,
    noColor: true,
    captureScreenshots,
    onProgress,
  };
}

export function buildMcpStructuredSummary(report: RattleReport): McpStructuredSummary {
  const findings: Array<Omit<Finding, 'screenshotBase64'>> = report.findings.map((finding) => {
    const { screenshotBase64: _omitted, ...rest } = finding;
    return rest;
  });

  const summary: McpStructuredSummary = {
    tool: report.tool,
    version: report.version,
    url: report.url,
    seed: report.seed,
    persona: report.persona,
    score: report.scorecard.score,
    grade: report.scorecard.grade,
    coverageStatus: report.coverage.status,
    counts: { ...report.scorecard.counts },
    findings,
  };

  if (report.coverage.incompleteReason !== undefined) {
    summary.incompleteReason = report.coverage.incompleteReason;
  }
  if (report.writeAttempts !== undefined) {
    summary.writeAttempts = report.writeAttempts;
  }
  if (report.routesAudited !== undefined) {
    summary.routesAudited = report.routesAudited;
  }
  if (report.recheckSummary !== undefined) {
    summary.recheckSummary = report.recheckSummary;
  }
  if (report.reportHtmlPath !== undefined) {
    summary.reportHtmlPath = report.reportHtmlPath;
  }
  if (report.gifPath !== undefined) {
    summary.gifPath = report.gifPath;
  }
  if (report.jsCoverage !== undefined) {
    summary.jsCoverage = report.jsCoverage;
  }
  if (report.isolationMode !== undefined) {
    summary.isolationMode = report.isolationMode;
  }
  if (report.tracePath !== undefined) {
    summary.tracePath = report.tracePath;
  }
  if (report.apngPath !== undefined) {
    summary.apngPath = report.apngPath;
  }
  if (report.apngFrames !== undefined) {
    summary.apngFrames = report.apngFrames;
  }

  return summary;
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  if (value === null) return true;
  if (typeof value === 'string') return true;
  if (typeof value === 'number' && Number.isFinite(value)) return true;
  return false;
}

function isStreamWritable(stream: NodeJS.WritableStream): boolean {
  if (!stream.writable) return false;
  const candidate = stream as { writableEnded?: boolean; destroyed?: boolean };
  return !candidate.writableEnded && !candidate.destroyed;
}

function requestIdKey(id: JsonRpcId): string {
  if (id === null) return 'null';
  return typeof id === 'string' ? `s:${id}` : `n:${id}`;
}

export function startMcpServer(options: McpServerOptions = {}): McpServerHandle {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const runAudit = options.runAudit ?? runRattle;
  const useWarmPool = options.useWarmPool ?? (options.runAudit === undefined);

  let closed = false;
  let stderrClosed = false;
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let droppingOversizedLine = false;
  let droppingBodyBytes = 0;
  let expectedBodyBytes: number | null = null;
  let toolQueue: Promise<void> = Promise.resolve();
  let queuedCalls = 0;
  let activeAbortController: AbortController | null = null;
  let activeRequestKey: string | null = null;
  let warmPool: WarmBrowserPool | null = null;
  let pendingPoolClose: Promise<void> = Promise.resolve();
  const queuedPendingCancels = new Map<string, Array<() => void>>();
  const cancelledRequestIds = new Set<string>();

  const getOrCreateWarmPool = (): WarmBrowserPool => {
    if (!warmPool) {
      warmPool = new WarmBrowserPool();
    }
    return warmPool;
  };

  const closeWarmPool = (): Promise<void> => {
    if (!warmPool) return pendingPoolClose;
    const pool = warmPool;
    warmPool = null;
    const closing = pool.close().catch((err) => {
      logStderr(`[rattle-mcp] warm browser pool cleanup error: ${formatError(err)}`);
    });
    pendingPoolClose = pendingPoolClose.then(
      () => closing,
      () => closing,
    );
    return pendingPoolClose;
  };

  const abortActiveRun = (reason = 'MCP request cancelled or client disconnected'): void => {
    if (activeAbortController && !activeAbortController.signal.aborted) {
      activeAbortController.abort(new Error(reason));
    }
    void closeWarmPool();
  };

  const logStderr = (line: string): void => {
    if (closed || stderrClosed || !isStreamWritable(stderr)) return;
    const clean = sanitizeTerminalText(line);
    try {
      stderr.write(`${clean}\n`);
    } catch {
      stderrClosed = true;
    }
  };

  const writeResponse = (response: JsonRpcResponse): void => {
    if (closed || !isStreamWritable(output)) return;
    try {
      output.write(`${JSON.stringify(response)}\n`);
    } catch (err) {
      logStderr(`[rattle-mcp] failed writing JSON-RPC response: ${formatError(err)}`);
    }
  };

  const sendResult = (id: JsonRpcId, result: unknown): void => {
    writeResponse({ jsonrpc: '2.0', id, result });
  };

  const sendError = (id: JsonRpcId, code: number, message: string, data?: unknown): void => {
    const error: JsonRpcError = data === undefined ? { code, message } : { code, message, data };
    writeResponse({ jsonrpc: '2.0', id, error });
  };

  const enqueueToolExecution = (task: () => Promise<void>): void => {
    const next = toolQueue.then(task, task);
    toolQueue = next.then(
      () => undefined,
      () => undefined,
    );
  };

  const handleMessage = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    if (!isPlainObject(parsed)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined;
    if (hasId && !isValidJsonRpcId(parsed.id)) {
      sendError(null, -32600, 'Invalid Request: id must be a string, finite number, or null');
      return;
    }
    const id: JsonRpcId | undefined = hasId ? (parsed.id as JsonRpcId) : undefined;

    if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string' || parsed.method.length === 0) {
      sendError(id ?? null, -32600, 'Invalid Request');
      return;
    }

    const method = parsed.method;
    const params = parsed.params;

    // Notifications (no id) MUST NEVER produce a JSON-RPC response.
    if (id === undefined) {
      if (method === 'notifications/initialized') {
        logStderr('[rattle-mcp] client initialized');
      } else if (method === 'notifications/cancelled') {
        const reqId = isPlainObject(params) ? params.requestId : undefined;
        if (reqId === undefined) {
          abortActiveRun('Cancelled by client');
        } else if (isValidJsonRpcId(reqId)) {
          const reqKey = requestIdKey(reqId);
          if (activeRequestKey !== null && activeRequestKey === reqKey) {
            abortActiveRun(`Request ${String(reqId)} cancelled by client`);
          } else {
            const pendingCancels = queuedPendingCancels.get(reqKey);
            if (pendingCancels && pendingCancels.length > 0) {
              queuedPendingCancels.delete(reqKey);
              for (const cancelQueued of pendingCancels) {
                cancelQueued();
              }
            } else {
              cancelledRequestIds.add(reqKey);
              if (cancelledRequestIds.size > 64) {
                const oldest = cancelledRequestIds.values().next().value;
                if (oldest !== undefined) cancelledRequestIds.delete(oldest);
              }
            }
          }
        }
      }
      return;
    }

    if (method === 'initialize') {
      let protocolVersion = DEFAULT_MCP_PROTOCOL_VERSION;
      if (isPlainObject(params) && typeof params.protocolVersion === 'string' && params.protocolVersion.trim()) {
        protocolVersion = params.protocolVersion.trim();
      }
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: 'vodr-rattle',
          version: RATTLE_VERSION,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: MCP_TOOLS });
      return;
    }

    if (method === 'tools/call') {
      if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
        sendError(id, -32602, 'Invalid params: tools/call requires a string "name" field');
        return;
      }

      const toolName = params.name;
      if (!isMcpToolName(toolName)) {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }

      if (toolName === 'rattle_judge_trace') {
        let judgeOptions: JudgeTraceToolOptions;
        try {
          judgeOptions = buildJudgeTraceOptions(params.arguments);
        } catch (err) {
          const errMessage = sanitizeMcpToolError(toolName, err);
          const errorResult: McpToolCallResult = {
            isError: true,
            content: [{ type: 'text', text: errMessage }],
          };
          sendResult(id, errorResult);
          return;
        }

        try {
          const resolvedTracePath = validateMcpOutputPathOnCommit(judgeOptions.tracePath, 'tracePath', ['.jsonl']);
          const events = readTraceJsonl(resolvedTracePath);
          const report = judgeTrace(events);
          report.tracePath = resolvedTracePath;
          if (judgeOptions.outPath) {
            const html = renderHtmlReport(report);
            report.reportHtmlPath = writeHtmlReportAtomic(judgeOptions.outPath, html);
          }
          const repairBrief = buildAgentRepairPrompt(report);
          const structuredSummary = buildMcpStructuredSummary(report);
          const toolResult: McpToolCallResult = {
            content: [
              { type: 'text', text: repairBrief },
              { type: 'text', text: JSON.stringify(structuredSummary, null, 2) },
            ],
            structuredContent: structuredSummary,
          };
          sendResult(id, toolResult);
        } catch (err) {
          const errMessage = sanitizeMcpToolError(toolName, err);
          logStderr(`[rattle-mcp] ${toolName} error: ${errMessage}`);
          const errorResult: McpToolCallResult = {
            isError: true,
            content: [{ type: 'text', text: errMessage }],
          };
          sendResult(id, errorResult);
        }
        return;
      }

      if (queuedCalls >= MAX_QUEUED_CALLS) {
        sendError(id, -32001, 'Server busy: too many queued audit requests');
        return;
      }

      let rattleOptions: RattleOptions;
      try {
        rattleOptions = buildRattleOptionsForTool(toolName, params.arguments, (msg) => {
          logStderr(`[rattle-mcp] ${msg}`);
        });
      } catch (err) {
        const errMessage = sanitizeMcpToolError(toolName, err);
        const errorResult: McpToolCallResult = {
          isError: true,
          content: [{ type: 'text', text: errMessage }],
        };
        sendResult(id, errorResult);
        return;
      }

      const reqKey = requestIdKey(id);
      let slotReleased = false;
      let cancelledWhileQueued = false;
      const releaseSlot = (): void => {
        if (slotReleased) return;
        slotReleased = true;
        queuedCalls = Math.max(0, queuedCalls - 1);
      };
      const cancelQueuedEntry = (): void => {
        cancelledWhileQueued = true;
        releaseSlot();
      };
      const removePendingEntry = (): void => {
        const list = queuedPendingCancels.get(reqKey);
        if (!list) return;
        const idx = list.indexOf(cancelQueuedEntry);
        if (idx !== -1) list.splice(idx, 1);
        if (list.length === 0) queuedPendingCancels.delete(reqKey);
      };

      queuedCalls += 1;
      let pendingList = queuedPendingCancels.get(reqKey);
      if (!pendingList) {
        pendingList = [];
        queuedPendingCancels.set(reqKey, pendingList);
      }
      pendingList.push(cancelQueuedEntry);

      enqueueToolExecution(async () => {
        removePendingEntry();
        try {
          if (closed || cancelledWhileQueued) return;
          if (cancelledRequestIds.delete(reqKey)) {
            return;
          }
          const ac = new AbortController();
          activeAbortController = ac;
          activeRequestKey = reqKey;
          logStderr(`[rattle-mcp] running ${toolName} on ${rattleOptions.url}`);
          const acquiredLeases: WarmBrowserContextLease[] = [];
          try {
            if (rattleOptions.outPath) {
              validateMcpOutputPathOnCommit(rattleOptions.outPath, 'outPath', ['.html']);
            }
            if (rattleOptions.recordGifPath) {
              validateMcpOutputPathOnCommit(rattleOptions.recordGifPath, 'recordGifPath', ['.gif']);
            }
            if (rattleOptions.saveTracePath) {
              validateMcpOutputPathOnCommit(rattleOptions.saveTracePath, 'saveTracePath', ['.jsonl']);
            }
            if (rattleOptions.recordApngPath) {
              validateMcpOutputPathOnCommit(rattleOptions.recordApngPath, 'recordApngPath', ['.png', '.apng']);
            }
            if (rattleOptions.onlyFailedFrom) {
              validateMcpOutputPathOnCommit(rattleOptions.onlyFailedFrom, 'onlyFailedFrom', ['.json']);
            }
            let effectiveOptions: RattleOptions = { ...rattleOptions, signal: ac.signal };
            if (useWarmPool && rattleOptions.headless !== false && !rattleOptions.attachPort) {
              effectiveOptions = {
                ...effectiveOptions,
                acquireWarmContext: async (proxyOpts) => {
                  if (closed || ac.signal.aborted) {
                    throw new Error('Rattle run aborted');
                  }
                  const lease = await getOrCreateWarmPool().acquireContext(proxyOpts);
                  acquiredLeases.push(lease);
                  if (closed || ac.signal.aborted) {
                    await lease.dispose().catch(() => undefined);
                    throw new Error('Rattle run aborted');
                  }
                  return {
                    warmBrowserContext: {
                      browserWsUrl: lease.browserWsUrl,
                      browserContextId: lease.browserContextId,
                      ...(lease.proxyServer ? { proxyServer: lease.proxyServer } : {}),
                      disposeOnDone: false,
                    },
                    dispose: lease.dispose,
                  };
                },
              };
            }
            const report = await runAudit(effectiveOptions);
            if (closed || ac.signal.aborted) return;
            const repairBrief = buildAgentRepairPrompt(report);
            const structuredSummary = buildMcpStructuredSummary(report);
            const toolResult: McpToolCallResult = {
              content: [
                { type: 'text', text: repairBrief },
                { type: 'text', text: JSON.stringify(structuredSummary, null, 2) },
              ],
              structuredContent: structuredSummary,
            };
            sendResult(id, toolResult);
          } catch (err) {
            if (closed || ac.signal.aborted) return;
            const errMessage = sanitizeMcpToolError(toolName, err);
            logStderr(`[rattle-mcp] ${toolName} error: ${errMessage}`);
            const errorResult: McpToolCallResult = {
              isError: true,
              content: [{ type: 'text', text: errMessage }],
            };
            sendResult(id, errorResult);
          } finally {
            for (const lease of acquiredLeases) {
              await lease.dispose().catch(() => undefined);
            }
            if (ac.signal.aborted) {
              await closeWarmPool();
            }
            if (activeAbortController === ac) {
              activeAbortController = null;
              activeRequestKey = null;
            }
          }
        } finally {
          releaseSlot();
        }
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  };

  const processLineBuffer = (lineBuf: Buffer<ArrayBufferLike>): void => {
    const cleanBuf =
      lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
        ? lineBuf.subarray(0, lineBuf.length - 1)
        : lineBuf;
    if (cleanBuf.length === 0) return;
    handleMessage(cleanBuf.toString('utf8'));
  };

  const drainBuffer = (): void => {
    while (!closed && buffer.length > 0) {
      if (droppingBodyBytes > 0) {
        if (buffer.length >= droppingBodyBytes) {
          buffer = buffer.subarray(droppingBodyBytes);
          droppingBodyBytes = 0;
          continue;
        }
        droppingBodyBytes -= buffer.length;
        buffer = Buffer.alloc(0);
        break;
      }

      if (droppingOversizedLine) {
        const nlIndex = buffer.indexOf(0x0a);
        if (nlIndex === -1) {
          buffer = Buffer.alloc(0);
          break;
        }
        buffer = buffer.subarray(nlIndex + 1);
        droppingOversizedLine = false;
        continue;
      }

      if (expectedBodyBytes !== null) {
        if (buffer.length < expectedBodyBytes) {
          break;
        }
        const bodyBuf = buffer.subarray(0, expectedBodyBytes);
        buffer = buffer.subarray(expectedBodyBytes);
        expectedBodyBytes = null;
        handleMessage(bodyBuf.toString('utf8'));
        continue;
      }

      // Skip leading CR/LF blank lines between frames
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
        if (buffer.length === 0) break;
      }

      const nlIndex = buffer.indexOf(0x0a);
      if (nlIndex === -1) {
        if (buffer.length > MAX_MCP_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0);
          droppingOversizedLine = true;
          sendError(
            null,
            -32600,
            `Invalid Request: message exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes`,
          );
        }
        break;
      }

      const firstLineEnd = nlIndex > 0 && buffer[nlIndex - 1] === 0x0d ? nlIndex - 1 : nlIndex;
      const firstLinePreview =
        firstLineEnd <= 256 ? buffer.subarray(0, firstLineEnd).toString('ascii') : '';

      if (/^content-(?:length|type)\s*:/i.test(firstLinePreview)) {
        const crlfIdx = buffer.indexOf(HEADER_SEP_CRLF);
        const lfIdx = buffer.indexOf(HEADER_SEP_LF);
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          headerEnd = crlfIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          headerEnd = lfIdx;
          sepLen = 2;
        }

        if (headerEnd === -1) {
          if (buffer.length > MAX_MCP_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            droppingOversizedLine = true;
            sendError(null, -32600, 'Invalid Request: header block exceeds maximum size');
          }
          break;
        }

        const headerText = buffer.subarray(0, headerEnd).toString('ascii');
        buffer = buffer.subarray(headerEnd + sepLen);

        let parsedLength: number | null = null;
        for (const rawHeader of headerText.split(/\r?\n/)) {
          const m = rawHeader.match(/^content-length\s*:\s*(\d+)\s*$/i);
          if (m) {
            parsedLength = Number(m[1]);
            break;
          }
        }

        if (parsedLength === null || !Number.isSafeInteger(parsedLength) || parsedLength < 0) {
          sendError(null, -32600, 'Invalid Request: missing or invalid Content-Length header');
          continue;
        }

        if (parsedLength > MAX_MCP_MESSAGE_BYTES) {
          sendError(
            null,
            -32600,
            `Invalid Request: message exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes`,
          );
          droppingBodyBytes = parsedLength;
          continue;
        }

        if (parsedLength === 0) {
          continue;
        }

        expectedBodyBytes = parsedLength;
        continue;
      }

      if (nlIndex > MAX_MCP_MESSAGE_BYTES) {
        buffer = buffer.subarray(nlIndex + 1);
        sendError(
          null,
          -32600,
          `Invalid Request: message exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes`,
        );
        continue;
      }

      const lineBuf = buffer.subarray(0, nlIndex);
      buffer = buffer.subarray(nlIndex + 1);
      processLineBuffer(lineBuf);
    }

    if (buffer.length === 0) {
      buffer = Buffer.alloc(0);
    } else if (buffer.byteOffset > 65536) {
      buffer = Buffer.from(buffer);
    }
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    const chunkBuf: Buffer<ArrayBufferLike> = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (chunkBuf.length === 0) return;

    let piece: Buffer<ArrayBufferLike> = chunkBuf;
    if (droppingBodyBytes > 0) {
      if (piece.length <= droppingBodyBytes) {
        droppingBodyBytes -= piece.length;
        return;
      }
      piece = piece.subarray(droppingBodyBytes);
      droppingBodyBytes = 0;
    }
    if (droppingOversizedLine) {
      const nl = piece.indexOf(0x0a);
      if (nl === -1) return;
      droppingOversizedLine = false;
      piece = piece.subarray(nl + 1);
      if (piece.length === 0) return;
    }

    if (expectedBodyBytes === null && buffer.length + piece.length > MAX_MCP_MESSAGE_BYTES) {
      const nl = piece.indexOf(0x0a);
      if (nl === -1) {
        buffer = Buffer.alloc(0);
        droppingOversizedLine = true;
        sendError(
          null,
          -32600,
          `Invalid Request: message exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes`,
        );
        return;
      }
      if (buffer.length + nl > MAX_MCP_MESSAGE_BYTES) {
        buffer = Buffer.alloc(0);
        sendError(
          null,
          -32600,
          `Invalid Request: message exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes`,
        );
        piece = piece.subarray(nl + 1);
        if (piece.length === 0) return;
      }
    }

    buffer = buffer.length === 0 ? Buffer.from(piece) : Buffer.concat([buffer, piece]);
    drainBuffer();
  };

  const onEnd = (): void => {
    if (closed) return;
    if (expectedBodyBytes === null && !droppingOversizedLine && droppingBodyBytes === 0 && buffer.length > 0) {
      const trailing = buffer;
      buffer = Buffer.alloc(0);
      processLineBuffer(trailing);
    }
    droppingOversizedLine = false;
    droppingBodyBytes = 0;
    expectedBodyBytes = null;
    enqueueToolExecution(async () => {
      await close();
    });
  };

  const onInputError = (err: Error): void => {
    logStderr(`[rattle-mcp] input stream error: ${err.message}`);
  };

  const onOutputError = (err: NodeJS.ErrnoException): void => {
    abortActiveRun('MCP output stream error');
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
      void close();
      return;
    }
    logStderr(`[rattle-mcp] output stream error: ${err.message}`);
  };

  const onOutputClose = (): void => {
    abortActiveRun('MCP output stream closed');
    void close();
  };

  const onStderrError = (): void => {
    stderrClosed = true;
    abortActiveRun('MCP stderr stream closed');
  };

  const close = (): Promise<void> => {
    if (closed) return closeWarmPool();
    closed = true;
    abortActiveRun('MCP server closed');
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('error', onInputError);
    output.off('error', onOutputError);
    output.off('close', onOutputClose);
    stderr.off('error', onStderrError);
    buffer = Buffer.alloc(0);
    queuedPendingCancels.clear();
    droppingOversizedLine = false;
    droppingBodyBytes = 0;
    expectedBodyBytes = null;
    if (typeof (input as { pause?: () => void }).pause === 'function') {
      (input as { pause: () => void }).pause();
    }
    return closeWarmPool();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', onInputError);
  output.on('error', onOutputError);
  output.on('close', onOutputClose);
  stderr.on('error', onStderrError);

  return { close };
}

function isInvokedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const resolvedArg = path.resolve(entryArg);
    const candidate = fs.existsSync(resolvedArg)
      ? resolvedArg
      : fs.existsSync(`${resolvedArg}.js`)
        ? `${resolvedArg}.js`
        : resolvedArg;
    return fs.realpathSync(candidate) === selfPath;
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  startMcpServer();
}
