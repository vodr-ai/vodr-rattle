import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FINDING_SEVERITY,
  type Finding,
  type FindingKind,
  type RattleReport,
  type RecheckSummary,
} from './types.js';

export const DEFAULT_LAST_STATE_PATH = path.join(
  os.tmpdir(),
  'vodr-rattle-' + (typeof process.getuid === 'function' ? String(process.getuid()) : 'user'),
  'last-state.json',
);

export interface SavedFindingRef {
  kind: FindingKind;
  selector?: string;
  route?: string;
  viewport?: string;
  title: string;
}

export interface SavedRattleState {
  tool: 'vodr-rattle';
  version: string;
  url: string;
  origin: string;
  timestamp: string;
  findings: SavedFindingRef[];
}

function isValidFindingKind(raw: unknown): raw is FindingKind {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(FINDING_SEVERITY, raw);
}

export function findingRecheckKey(item: {
  kind: FindingKind;
  selector?: string;
  route?: string;
  title?: string;
}): string {
  return `${item.route ?? ''}::${item.kind}::${item.selector ?? item.title ?? ''}`;
}

export function loadPreviousFindingsState(filePath: string): SavedRattleState {
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(`--only-failed state/report file not found: ${resolved}`);
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`--only-failed path must be a regular non-symlink file: ${resolved}`);
  }
  if (stat.size > 16 * 1024 * 1024) {
    throw new Error(`--only-failed file exceeds 16 MiB safety limit: ${resolved}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error(`Failed to parse --only-failed JSON "${resolved}": invalid JSON syntax.`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid --only-failed JSON "${resolved}": expected a Vodr Rattle report/state object.`);
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.tool !== 'vodr-rattle' || !Array.isArray(obj.findings)) {
    throw new Error(
      `Invalid --only-failed JSON "${resolved}": expected { tool: "vodr-rattle", findings: [...] }.`,
    );
  }

  const findings: SavedFindingRef[] = [];
  for (const rawItem of obj.findings) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    if (!isValidFindingKind(item.kind)) continue;
    findings.push({
      kind: item.kind,
      selector: typeof item.selector === 'string' && item.selector ? item.selector : undefined,
      route: typeof item.route === 'string' && item.route ? item.route : undefined,
      viewport: typeof item.viewport === 'string' && item.viewport ? item.viewport : undefined,
      title: typeof item.title === 'string' && item.title ? item.title : item.kind,
    });
  }

  return {
    tool: 'vodr-rattle',
    version: typeof obj.version === 'string' ? obj.version : '0.2.0',
    url: typeof obj.url === 'string' ? obj.url : '',
    origin: typeof obj.origin === 'string' ? obj.origin : '',
    timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : '',
    findings,
  };
}

function assertWritableNonSymlinkStateTarget(resolvedPath: string): void {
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
    throw new Error(`Refusing to write recheck state to symbolic link: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Recheck state output path must be a regular non-symlink file: ${resolvedPath}`);
  }
}

export function saveLastFindingsState(
  filePath: string,
  report: RattleReport,
  beforeCommit?: () => void,
): void {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error('Recheck state output path must be a non-empty file path.');
  }
  const resolved = path.resolve(filePath);
  assertWritableNonSymlinkStateTarget(resolved);

  const payload: SavedRattleState = {
    tool: 'vodr-rattle',
    version: report.version,
    url: report.url,
    origin: report.origin,
    timestamp: report.timestamp,
    findings: report.findings.map((f) => ({
      kind: f.kind,
      ...(f.selector ? { selector: f.selector } : {}),
      ...(f.route ? { route: f.route } : {}),
      ...(f.viewport ? { viewport: f.viewport } : {}),
      title: f.title,
    })),
  };
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.rattle-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  let committed = false;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, 0o600);
    }
    if (beforeCommit) beforeCommit();
    assertWritableNonSymlinkStateTarget(resolved);
    fs.renameSync(tempPath, resolved);
    committed = true;
  } finally {
    if (!committed) {
      fs.rmSync(tempPath, { force: true });
    }
  }
}

export function computeRecheckSummary(
  sourceReportPath: string,
  previous: readonly SavedFindingRef[],
  current: readonly Finding[],
  unverifiedByKey?: ReadonlyMap<string, string>,
): RecheckSummary {
  const prevByKey = new Map<string, SavedFindingRef>();
  for (const p of previous) {
    const k = findingRecheckKey(p);
    if (!prevByKey.has(k)) prevByKey.set(k, p);
  }

  const currByKey = new Map<string, Finding>();
  for (const c of current) {
    const k = findingRecheckKey(c);
    if (!currByKey.has(k)) currByKey.set(k, c);
  }

  const fixed: RecheckSummary['fixed'] = [];
  const stillFailing: RecheckSummary['stillFailing'] = [];
  const unverified: RecheckSummary['unverified'] = [];
  const newFindings: RecheckSummary['newFindings'] = [];

  for (const [k, p] of prevByKey.entries()) {
    if (currByKey.has(k)) {
      const c = currByKey.get(k)!;
      stillFailing.push({
        kind: c.kind,
        ...(c.selector ? { selector: c.selector } : {}),
        ...(c.route ? { route: c.route } : {}),
        title: c.title,
      });
    } else if (unverifiedByKey?.has(k)) {
      unverified.push({
        kind: p.kind,
        ...(p.selector ? { selector: p.selector } : {}),
        ...(p.route ? { route: p.route } : {}),
        title: p.title,
        reason: unverifiedByKey.get(k)!,
      });
    } else {
      fixed.push({
        kind: p.kind,
        ...(p.selector ? { selector: p.selector } : {}),
        ...(p.route ? { route: p.route } : {}),
        title: p.title,
      });
    }
  }

  for (const [k, c] of currByKey.entries()) {
    if (!prevByKey.has(k)) {
      newFindings.push({
        kind: c.kind,
        ...(c.selector ? { selector: c.selector } : {}),
        ...(c.route ? { route: c.route } : {}),
        title: c.title,
      });
    }
  }

  return {
    sourceReportPath: path.resolve(sourceReportPath),
    previousFindingsCount: prevByKey.size,
    fixedCount: fixed.length,
    stillFailingCount: stillFailing.length,
    unverifiedCount: unverified.length,
    newFindingsCount: newFindings.length,
    fixed,
    stillFailing,
    unverified,
    newFindings,
  };
}
