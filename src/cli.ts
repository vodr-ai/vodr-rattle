#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { RATTLE_VERSION, runRattle } from './engine.js';
import { isLocalhostUrl, validateAndNormalizeTargetUrl } from './guards.js';
import { judgeTrace } from './judge.js';
import { generateSeed } from './prng.js';
import { buildAgentRepairPrompt } from './prompt.js';
import { DEFAULT_LAST_STATE_PATH } from './recheck-state.js';
import { renderHtmlReport } from './report.js';
import { renderTerminalReceipt, sanitizeTerminalText } from './scorecard.js';
import { readTraceJsonl } from './trace.js';
import {
  DEFAULT_VIEWPORTS,
  type BrowserSelection,
  type Persona,
  type RattleOptions,
  type ViewportSpec,
} from './types.js';

export interface JudgeCliOptions {
  jsonMode: boolean;
  promptMode: boolean;
  ciMode: boolean;
  noColor: boolean;
  outPath?: string;
  openReport: boolean;
}

export interface ParsedCliResult {
  action: 'run' | 'help' | 'version' | 'mcp' | 'judge';
  tracePath?: string;
  options?: RattleOptions;
}

const VALID_PERSONAS: readonly Persona[] = ['raccoon', 'toddler', 'gremlin'];
const VALID_BROWSERS: readonly BrowserSelection[] = ['chrome', 'firefox', 'safari', 'all'];
export const MAX_VIEWPORTS = 10;
export const MIN_VIEWPORT_WIDTH = 200;
export const MAX_VIEWPORT_WIDTH = 3840;
export const MIN_VIEWPORT_HEIGHT = 200;
export const MAX_VIEWPORT_HEIGHT = 2160;

export function parseViewportsArg(raw: string): ViewportSpec[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--viewports requires at least one viewport (e.g. 1440x900,768x1024,375x812)');
  }
  if (parts.length > MAX_VIEWPORTS) {
    throw new Error(`--viewports supports at most ${MAX_VIEWPORTS} viewports (got ${parts.length}).`);
  }

  const seen = new Set<string>();
  const specs: ViewportSpec[] = [];

  for (const token of parts) {
    const m = token.match(/^(\d{3,4})(?:x(\d{3,4}))?$/i);
    if (!m) {
      throw new Error(`Invalid viewport "${token}". Expected WIDTHxHEIGHT (e.g. 375x812) or WIDTH (e.g. 375).`);
    }
    const width = Number(m[1]);
    const height = m[2] ? Number(m[2]) : width <= 480 ? 812 : width <= 900 ? 1024 : 900;
    if (
      !Number.isInteger(width) ||
      width < MIN_VIEWPORT_WIDTH ||
      width > MAX_VIEWPORT_WIDTH ||
      !Number.isInteger(height) ||
      height < MIN_VIEWPORT_HEIGHT ||
      height > MAX_VIEWPORT_HEIGHT
    ) {
      throw new Error(
        `Invalid viewport "${token}". Width must be ${MIN_VIEWPORT_WIDTH}..${MAX_VIEWPORT_WIDTH} and height must be ${MIN_VIEWPORT_HEIGHT}..${MAX_VIEWPORT_HEIGHT}.`,
      );
    }
    const key = `${width}x${height}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const isMobile = width <= 820;
    const prefix = width <= 480 ? 'mobile' : width <= 900 ? 'tablet' : 'desktop';
    specs.push({
      name: `${prefix}-${width}`,
      width,
      height,
      isMobile,
    });
  }

  return specs;
}

export function formatHelpText(): string {
  return `Vodr Rattle v${RATTLE_VERSION} — Visual Localhost Chaos Critter & Potemkin-App Detector

Usage:
  vodr-rattle <url> [options]
  rattle <url> [options]
  vodr-rattle judge <trace.jsonl> [options]

Examples:
  npx vodr-rattle http://localhost:3000
  npx vodr-rattle http://localhost:5173 --crawl 5 --concurrency 4 --persona gremlin --open
  npx vodr-rattle http://localhost:3000 --headless --save-trace ./trace.jsonl --prompt | pbcopy
  npx vodr-rattle http://localhost:3000 --headless --only-failed --ci
  npx vodr-rattle judge ./trace.jsonl --ci --out ./report.html
  npx vodr-rattle --mcp

Options:
  --browser <engine>          Browser engine: chrome (default), firefox (WebDriver BiDi), safari (macOS safaridriver), or all (matrix)
  --headless                  Run browser in headless mode (no visible window; Safari always uses its automation window)
  --persona <name>            Critter persona: raccoon (balanced), toddler (mobile + rapid-tap), gremlin (modals + deep forms)
  --duration <sec>            Target chaos duration budget in seconds (3..600, default: 20)
  --timeout <sec>             Hard run limit excluding manual login wait (1..600 seconds)
  --crawl [max-routes]        Crawl up to N same-origin routes in one session (1..25, default: 5)
  --concurrency <1..6>        Parallel tab workers for multi-route crawl (integer 1..6)
  --viewports <list>          Comma-separated WxH list (default: 1440x900,768x1024,375x812)
  --seed <n>                  Deterministic PRNG seed >= 1 for exact replay
  --attach [port]             Attach to running Chrome CDP port (exact origin + route + hash match; default port 9222)
  --login                     Open visible browser and wait for Enter after manual login
  --incognito                 Launch in incognito mode & flag silent 200 OK [] endpoints
  --allow-writes              Permit same-origin POST/PUT/PATCH writes to reach the server (held at wire by default)
  --stub-writes-200           Return synthetic 200 OK JSON for same-origin POST/PUT/PATCH (0 server writes)
  --allow-remote              Allow targeting non-localhost URLs (disposable staging/preview ONLY)
  --no-double-click           Skip Phase D rapid double-click mutation testing
  --no-proxy                  Disable local loopback MITM proxy isolation (force legacy CDP-only mode)
  --no-v8-coverage            Disable V8 precise coverage causal oracle
  --allow-destructive         Disable destructive-click, write-hold & HTTP DELETE guards (NOT recommended)
  --only-failed [path]        Fast recheck of previously failing findings (defaults to last run state)
  --save-trace <path>         Save append-only canonical trace.jsonl log for offline replay & judging
  --record-gif <path>         Save a zero-dependency animated GIF89a recording of the chaos run
  --record-apng <path>        Save a lossless 24-bit animated PNG (APNG) recording of the chaos run
  --mcp                       Start the stdio MCP JSON-RPC 2.0 server (rattle_audit, rattle_crawl, rattle_recheck, rattle_judge_trace)
  --out <path>                Write self-contained HTML Damage Report to custom path
  --open                      Automatically open the HTML Damage Report in your browser
  --prompt                    Print compact (<1,500 token) Agent Fix Prompt to stdout
  --json                      Print full JSON report to stdout
  --ci                        Exit 1 for P0/P1 findings or incomplete coverage
  --no-screenshots            Skip cropped PNG screenshot capture
  --no-color                  Disable ANSI colors in terminal receipt
  -v, --version               Print version and exit
  -h, --help                  Show this help text
`;
}

function readOptionValue(
  flag: string,
  arg: string,
  argv: readonly string[],
  indexRef: { i: number },
): string {
  const val = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++indexRef.i];
  if (!val || val.startsWith('-')) {
    throw new Error(`${flag} requires a value (got "${val ?? ''}")`);
  }
  return val;
}

function parseJudgeSubcommandArgs(argv: readonly string[]): ParsedCliResult {
  let tracePath: string | undefined;
  let jsonMode = false;
  let promptMode = false;
  let ciMode = false;
  let noColor = Boolean(process.env.NO_COLOR);
  let outPath: string | undefined;
  let openReport = false;

  const idx = { i: 0 };
  for (; idx.i < argv.length; idx.i += 1) {
    const arg = argv[idx.i]!;
    if (arg === '-h' || arg === '--help') {
      return { action: 'help' };
    }
    if (arg === '-v' || arg === '--version') {
      return { action: 'version' };
    }
    if (arg === '--json') {
      jsonMode = true;
    } else if (arg === '--prompt') {
      promptMode = true;
    } else if (arg === '--ci') {
      ciMode = true;
    } else if (arg === '--no-color') {
      noColor = true;
    } else if (arg === '--open') {
      openReport = true;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      outPath = readOptionValue('--out', arg, argv, idx);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option for judge: ${arg}. Run "vodr-rattle --help" for usage.`);
    } else if (!tracePath) {
      tracePath = arg;
    } else {
      throw new Error(`Unexpected extra positional argument for judge: ${arg}`);
    }
  }

  if (!tracePath) {
    throw new Error('Missing trace file path. Usage: vodr-rattle judge <trace.jsonl> [options]');
  }

  const judgeOptions: JudgeCliOptions = {
    jsonMode,
    promptMode,
    ciMode,
    noColor,
    outPath,
    openReport,
  };

  return {
    action: 'judge',
    tracePath,
    options: judgeOptions as RattleOptions,
  };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliResult {
  if (argv[0] === 'judge') {
    return parseJudgeSubcommandArgs(argv.slice(1));
  }

  let url: string | undefined;
  let browser: BrowserSelection = 'chrome';
  let headless = false;
  let persona: Persona = 'raccoon';
  let durationSec = 20;
  let timeoutSec: number | undefined;
  let viewports: ViewportSpec[] = DEFAULT_VIEWPORTS;
  let seed: number | undefined;
  let attachPort: number | undefined;
  let loginWait = false;
  let incognito = false;
  let allowWrites = false;
  let stubWrites200 = false;
  let allowDestructive = false;
  let allowRemote = false;
  let skipDoubleClick = false;
  let crawlMaxRoutes: number | undefined;
  let concurrency: number | undefined;
  let onlyFailedFrom: string | undefined;
  let saveTracePath: string | undefined;
  let recordGifPath: string | undefined;
  let recordApngPath: string | undefined;
  let useProxy = true;
  let useV8Coverage = true;
  let outPath: string | undefined;
  let openReport = false;
  let promptMode = false;
  let jsonMode = false;
  let ciMode = false;
  let captureScreenshots = true;
  let noColor = Boolean(process.env.NO_COLOR);

  const idx = { i: 0 };
  for (; idx.i < argv.length; idx.i += 1) {
    const arg = argv[idx.i]!;
    if (arg === '-h' || arg === '--help') {
      return { action: 'help' };
    }
    if (arg === '-v' || arg === '--version') {
      return { action: 'version' };
    }
    if (arg === '--mcp') {
      return { action: 'mcp' };
    }

    if (arg === '--headless') {
      headless = true;
    } else if (arg === '--login') {
      loginWait = true;
    } else if (arg === '--incognito') {
      incognito = true;
    } else if (arg === '--allow-writes') {
      allowWrites = true;
    } else if (arg === '--stub-writes-200') {
      stubWrites200 = true;
    } else if (arg === '--allow-destructive') {
      allowDestructive = true;
    } else if (arg === '--allow-remote') {
      allowRemote = true;
    } else if (arg === '--no-double-click') {
      skipDoubleClick = true;
    } else if (arg === '--no-proxy') {
      useProxy = false;
    } else if (arg === '--no-v8-coverage') {
      useV8Coverage = false;
    } else if (arg === '--open') {
      openReport = true;
    } else if (arg === '--prompt') {
      promptMode = true;
    } else if (arg === '--json') {
      jsonMode = true;
    } else if (arg === '--ci') {
      ciMode = true;
    } else if (arg === '--no-screenshots') {
      captureScreenshots = false;
    } else if (arg === '--no-color') {
      noColor = true;
    } else if (arg === '--browser' || arg.startsWith('--browser=')) {
      const val = readOptionValue('--browser', arg, argv, idx).toLowerCase();
      if (!VALID_BROWSERS.includes(val as BrowserSelection)) {
        throw new Error(`Invalid --browser "${val}". Choose one of: ${VALID_BROWSERS.join(', ')}`);
      }
      browser = val as BrowserSelection;
    } else if (arg === '--persona' || arg.startsWith('--persona=')) {
      const val = readOptionValue('--persona', arg, argv, idx);
      if (!VALID_PERSONAS.includes(val as Persona)) {
        throw new Error(`Invalid --persona "${val}". Choose one of: ${VALID_PERSONAS.join(', ')}`);
      }
      persona = val as Persona;
    } else if (arg === '--duration' || arg.startsWith('--duration=')) {
      const val = readOptionValue('--duration', arg, argv, idx);
      const num = Number(val);
      if (!Number.isFinite(num) || num < 3 || num > 600) {
        throw new Error(`Invalid --duration "${val}". Expected seconds between 3 and 600.`);
      }
      durationSec = num;
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const val = readOptionValue('--timeout', arg, argv, idx);
      const num = Number(val);
      if (!/^\d+(?:\.\d+)?$/.test(val) || !Number.isFinite(num) || num < 1 || num > 600) {
        throw new Error(`Invalid --timeout "${val}". Expected seconds between 1 and 600.`);
      }
      timeoutSec = num;
    } else if (arg === '--viewports' || arg.startsWith('--viewports=')) {
      const val = readOptionValue('--viewports', arg, argv, idx);
      viewports = parseViewportsArg(val);
    } else if (arg === '--seed' || arg.startsWith('--seed=')) {
      const val = readOptionValue('--seed', arg, argv, idx);
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1) {
        throw new Error(`Invalid --seed "${val}". Expected a positive integer >= 1.`);
      }
      seed = num;
    } else if (arg === '--attach' || arg.startsWith('--attach=')) {
      if (arg.includes('=')) {
        const val = arg.slice(arg.indexOf('=') + 1);
        const port = Number(val);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid --attach port "${val}"`);
        }
        attachPort = port;
      } else {
        const next = argv[idx.i + 1];
        if (next && /^\d+$/.test(next)) {
          const port = Number(next);
          if (port < 1 || port > 65535) throw new Error(`Invalid --attach port "${next}"`);
          attachPort = port;
          idx.i += 1;
        } else {
          attachPort = 9222;
        }
      }
    } else if (arg === '--crawl' || arg.startsWith('--crawl=')) {
      if (arg.includes('=')) {
        const val = arg.slice(arg.indexOf('=') + 1);
        const num = Number(val);
        if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1 || num > 25) {
          throw new Error(`Invalid --crawl "${val}". Expected an integer between 1 and 25.`);
        }
        crawlMaxRoutes = num;
      } else {
        const next = argv[idx.i + 1];
        if (next && /^\d+$/.test(next)) {
          const num = Number(next);
          if (!Number.isInteger(num) || num < 1 || num > 25) {
            throw new Error(`Invalid --crawl "${next}". Expected an integer between 1 and 25.`);
          }
          crawlMaxRoutes = num;
          idx.i += 1;
        } else {
          crawlMaxRoutes = 5;
        }
      }
    } else if (arg === '--only-failed' || arg.startsWith('--only-failed=')) {
      if (arg.includes('=')) {
        const val = arg.slice(arg.indexOf('=') + 1).trim();
        if (!val) throw new Error('--only-failed= requires a non-empty file path');
        onlyFailedFrom = val;
      } else {
        const next = argv[idx.i + 1];
        if (next && !next.startsWith('-') && !/^https?:\/\//i.test(next)) {
          onlyFailedFrom = next;
          idx.i += 1;
        } else {
          onlyFailedFrom = DEFAULT_LAST_STATE_PATH;
        }
      }
    } else if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const val = readOptionValue('--concurrency', arg, argv, idx);
      const num = Number(val);
      if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1 || num > 6) {
        throw new Error(`Invalid --concurrency "${val}". Expected an integer between 1 and 6.`);
      }
      concurrency = num;
    } else if (arg === '--save-trace' || arg.startsWith('--save-trace=')) {
      saveTracePath = readOptionValue('--save-trace', arg, argv, idx);
    } else if (arg === '--record-gif' || arg.startsWith('--record-gif=')) {
      recordGifPath = readOptionValue('--record-gif', arg, argv, idx);
    } else if (arg === '--record-apng' || arg.startsWith('--record-apng=')) {
      recordApngPath = readOptionValue('--record-apng', arg, argv, idx);
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      outPath = readOptionValue('--out', arg, argv, idx);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}. Run "vodr-rattle --help" for usage.`);
    } else if (!url) {
      url = arg;
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`);
    }
  }

  if (!url) {
    throw new Error('Missing target URL. Usage: vodr-rattle <url> (e.g. vodr-rattle http://localhost:3000)');
  }

  const normalizedUrl = validateAndNormalizeTargetUrl(url);

  if (!isLocalhostUrl(normalizedUrl) && !allowRemote) {
    const host = new URL(normalizedUrl).host;
    throw new Error(
      `Refusing to target remote host "${host}" without --allow-remote. ` +
        'Vodr Rattle clicks controls and submits forms; pass --allow-remote ONLY for disposable staging/preview apps you own.',
    );
  }

  if (stubWrites200 && (allowWrites || allowDestructive)) {
    throw new Error('--stub-writes-200 cannot be combined with --allow-writes or --allow-destructive.');
  }

  // --login requires a visible window so the user can sign in
  if (loginWait) {
    headless = false;
  }

  if (attachPort !== undefined && browser !== 'chrome') {
    throw new Error(`--attach is only supported with --browser chrome (got --browser ${browser}).`);
  }

  return {
    action: 'run',
    options: {
      url: normalizedUrl,
      browser,
      headless,
      persona,
      durationSec,
      timeoutSec,
      viewports,
      seed: seed ?? generateSeed(),
      attachPort,
      loginWait,
      incognito,
      allowWrites,
      stubWrites200,
      allowDestructive,
      allowRemote,
      skipDoubleClick,
      crawlMaxRoutes,
      concurrency,
      onlyFailedFrom,
      saveStatePath: onlyFailedFrom ? undefined : DEFAULT_LAST_STATE_PATH,
      saveTracePath,
      recordGifPath,
      recordApngPath,
      useProxy,
      useV8Coverage,
      outPath,
      openReport,
      promptMode,
      jsonMode,
      ciMode,
      noColor,
      captureScreenshots,
    },
  };
}

/**
 * Safely opens the generated HTML report in the OS default browser without shell interpolation.
 * On Windows uses rundll32.exe url.dll,FileProtocolHandler (never cmd.exe /c start).
 */
export function buildBrowserOpenCommand(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } {
  if (platform === 'darwin') {
    return { cmd: 'open', args: [filePath] };
  }
  if (platform === 'win32') {
    return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', filePath] };
  }
  return { cmd: 'xdg-open', args: [filePath] };
}

function openFileInDefaultBrowser(filePath: string): void {
  const { cmd, args } = buildBrowserOpenCommand(filePath);
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {
    // Gracefully ignore missing browser launcher (e.g. minimal Linux container without xdg-open)
  });
  child.unref();
}

function assertWritableNonSymlinkHtmlTarget(resolvedPath: string): void {
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing to write HTML report to symbolic link: ${resolvedPath}`);
  }
  if (stat && !stat.isFile()) {
    throw new Error(`HTML report output path must be a regular non-symlink file: ${resolvedPath}`);
  }
}

function writeJudgeHtmlReport(targetPath: string, html: string, usingDefaultDir: boolean): string {
  const resolvedPath = path.resolve(targetPath);
  assertWritableNonSymlinkHtmlTarget(resolvedPath);

  const dir = path.dirname(resolvedPath);
  if (usingDefaultDir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }

  const randSuffix = crypto.randomBytes(6).toString('hex');
  const tempPath = `${resolvedPath}.rattle-${process.pid}-${Date.now()}-${randSuffix}.tmp`;
  let committed = false;
  try {
    fs.writeFileSync(tempPath, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, 0o600);
    }
    assertWritableNonSymlinkHtmlTarget(resolvedPath);
    fs.renameSync(tempPath, resolvedPath);
    committed = true;
  } finally {
    if (!committed) {
      fs.rmSync(tempPath, { force: true });
    }
  }
  return resolvedPath;
}

async function main(): Promise<void> {
  let parsed: ParsedCliResult;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}\n`);
    process.exit(2);
  }

  if (parsed.action === 'help') {
    process.stdout.write(formatHelpText());
    return;
  }
  if (parsed.action === 'version') {
    process.stdout.write(`vodr-rattle v${RATTLE_VERSION}\n`);
    return;
  }
  if (parsed.action === 'mcp') {
    const { startMcpServer } = await import('./mcp.js');
    startMcpServer();
    return;
  }
  if (parsed.action === 'judge') {
    const judgeOpts = parsed.options as JudgeCliOptions;
    try {
      const events = readTraceJsonl(parsed.tracePath!);
      const report = judgeTrace(events);

      if (judgeOpts.outPath || judgeOpts.openReport) {
        const usingDefaultDir = !judgeOpts.outPath;
        const defaultReportDir = path.dirname(DEFAULT_LAST_STATE_PATH);
        const targetHtmlPath =
          judgeOpts.outPath ??
          path.join(defaultReportDir, `vodr-rattle-judge-${Date.now()}-${report.seed}.html`);
        const html = renderHtmlReport(report);
        report.reportHtmlPath = writeJudgeHtmlReport(targetHtmlPath, html, usingDefaultDir);
      }

      if (judgeOpts.jsonMode) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      } else if (judgeOpts.promptMode) {
        process.stdout.write(buildAgentRepairPrompt(report) + '\n');
      } else {
        process.stdout.write('\n' + renderTerminalReceipt(report, !judgeOpts.noColor) + '\n\n');
      }

      if (judgeOpts.openReport && report.reportHtmlPath) {
        openFileInDefaultBrowser(report.reportHtmlPath);
      }

      if (
        judgeOpts.ciMode &&
        (report.coverage.status === 'incomplete' ||
          report.scorecard.counts.p0 > 0 ||
          report.scorecard.counts.p1 > 0)
      ) {
        process.exitCode = 1;
      }
    } catch (err) {
      process.stderr.write(`Error: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const options = parsed.options!;
  const quiet = options.jsonMode || options.promptMode;

  options.onProgress = (msg) => {
    if (!quiet) {
      process.stderr.write(`  [rattle] ${sanitizeTerminalText(msg)}\n`);
    }
  };

  if (options.loginWait) {
    options.onLoginPrompt = async () => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        await rl.question('\n  [rattle] Log in manually in the browser window, then press Enter to unleash the critter... ');
      } finally {
        rl.close();
      }
    };
  }

  // Wire SIGINT/SIGTERM synchronously into options.signal so engine.ts blocks all file commits
  // immediately on Ctrl-C / termination before browser.ts finishes async Chrome cleanup (R2-LIFE-1).
  const cliAbortController = new AbortController();
  const onCliSignal = () => {
    cliAbortController.abort();
  };
  process.on('SIGINT', onCliSignal);
  process.on('SIGTERM', onCliSignal);
  options.signal = cliAbortController.signal;

  try {
    const report = await runRattle(options);

    if (options.jsonMode) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else if (options.promptMode) {
      process.stdout.write(buildAgentRepairPrompt(report) + '\n');
    } else {
      process.stdout.write('\n' + renderTerminalReceipt(report, !options.noColor) + '\n\n');
    }

    if (options.openReport && report.reportHtmlPath) {
      openFileInDefaultBrowser(report.reportHtmlPath);
    }

    const matrixFailed = Boolean(
      report.browserMatrix?.some((m) => m.status === 'failed' || m.status === 'incomplete'),
    );
    if (
      options.ciMode &&
      (matrixFailed ||
        report.coverage.status === 'incomplete' ||
        report.scorecard.counts.p0 > 0 ||
        report.scorecard.counts.p1 > 0)
    ) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`Error: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onCliSignal);
    process.off('SIGTERM', onCliSignal);
  }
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
  void main();
}
