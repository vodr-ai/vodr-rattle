import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CdpClient, sleep } from './cdp.js';
import type { WarmBrowserContextOptions } from './types.js';

export type { WarmBrowserContextOptions } from './types.js';

export interface BrowserLaunchOptions {
  headless: boolean;
  incognito: boolean;
  attachPort?: number;
  targetUrl: string;
  /** Upper bound for browser discovery and CDP connection. */
  timeoutMs?: number;
  proxyServer?: string;
  proxyBypassList?: string;
  disableQuic?: boolean;
  warmBrowserContext?: WarmBrowserContextOptions;
}

export interface BrowserSession {
  cdp: CdpClient;
  browserName: string;
  executablePath?: string;
  attached: boolean;
  targetId: string;
  browserWsUrl?: string;
  browserContextId?: string;
  reconnectForCleanup?(): Promise<CdpClient>;
  close(): Promise<void>;
}

export interface WarmBrowserPoolOptions {
  idleTtlMs?: number;
  launchTimeoutMs?: number;
}

export interface WarmContextAcquireOptions {
  proxyServer?: string;
  proxyBypassList?: string;
  timeoutMs?: number;
}

export interface WarmBrowserContextLease {
  browserWsUrl: string;
  browserContextId: string;
  proxyServer?: string;
  dispose: () => Promise<void>;
}

export interface CdpTargetInfo {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

function normalizeRoutePathname(pathname: string): string {
  if (pathname.length > 1) {
    return pathname.replace(/\/+$/, '') || '/';
  }
  return pathname || '/';
}

/**
 * Compares two HTTP(S) URLs for exact origin, normalized pathname, query string,
 * and hash route (when the target specifies a non-empty fragment or the actual URL
 * uses a hash-router path like `#/billing`).
 * Trailing slashes on non-root paths are normalized (`/billing/` === `/billing`),
 * while distinct routes (`/` vs `/settings`, `/app#/settings` vs `/app#/billing`,
 * `/billing?a=1` vs `/billing?a=2`) never match.
 */
export function urlsMatchExactRoute(actualUrl: string, targetUrl: string): boolean {
  try {
    const actual = new URL(actualUrl);
    const target = new URL(targetUrl);
    if (
      actual.origin !== target.origin ||
      normalizeRoutePathname(actual.pathname) !== normalizeRoutePathname(target.pathname) ||
      actual.search !== target.search
    ) {
      return false;
    }
    const targetHash = target.hash.length > 1 ? target.hash : '';
    const actualHash = actual.hash.length > 1 ? actual.hash : '';
    if (targetHash) {
      return actualHash === targetHash;
    }
    if (actualHash.startsWith('#/')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Selects a Chrome page target using exact parsed URL origin + route matching.
 * When requireExactRoute is true (--attach mode), returns null instead of falling back
 * to a different route on the same origin or an unrelated tab.
 */
export function selectMatchingPageTarget(
  pageTargets: readonly CdpTargetInfo[],
  preferredUrl: string | undefined,
  requireExactRoute: boolean,
): CdpTargetInfo | null {
  if (pageTargets.length === 0) return null;
  if (!preferredUrl) {
    return requireExactRoute ? null : (pageTargets[0] ?? null);
  }

  let pref: URL;
  try {
    pref = new URL(preferredUrl);
  } catch {
    return requireExactRoute ? null : (pageTargets[0] ?? null);
  }

  // 1. Exact origin + exact route (normalized pathname + query string) match
  for (const t of pageTargets) {
    if (!t.url) continue;
    if (urlsMatchExactRoute(t.url, pref.toString())) {
      return t;
    }
  }

  // In --attach mode, NEVER silently attach to a different route on the same origin
  if (requireExactRoute) {
    return null;
  }

  // 2. Non-attach fallback: same origin, then first page target
  for (const t of pageTargets) {
    if (!t.url) continue;
    try {
      const u = new URL(t.url);
      if (u.origin === pref.origin) {
        return t;
      }
    } catch {
      // ignore non-URL targets
    }
  }

  return pageTargets[0] ?? null;
}

function fileExistsExecutable(candidatePath: string): boolean {
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidatePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findPlaywrightChromium(platform: NodeJS.Platform): string | undefined {
  const home = os.homedir();
  const cacheDirs: string[] = [];

  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    cacheDirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  if (platform === 'darwin') {
    cacheDirs.push(path.join(home, 'Library', 'Caches', 'ms-playwright'));
  } else if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    cacheDirs.push(path.join(localAppData, 'ms-playwright'));
  } else {
    cacheDirs.push(path.join(home, '.cache', 'ms-playwright'));
  }

  for (const dir of cacheDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).filter((name) => name.startsWith('chromium-')).sort().reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const base = path.join(dir, entry);
      const candidates =
        platform === 'darwin'
          ? [
              path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              path.join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
              path.join(base, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            ]
          : platform === 'win32'
            ? [path.join(base, 'chrome-win', 'chrome.exe'), path.join(base, 'chrome-win64', 'chrome.exe')]
            : [path.join(base, 'chrome-linux', 'chrome'), path.join(base, 'chrome-linux64', 'chrome')];

      for (const candidate of candidates) {
        if (fileExistsExecutable(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

/**
 * Auto-discovers an installed Chromium-based browser across macOS, Linux, and Windows.
 */
export function discoverBrowserBinary(platform: NodeJS.Platform = process.platform): {
  executablePath: string;
  browserName: string;
} {
  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath && fileExistsExecutable(envPath)) {
    return { executablePath: envPath, browserName: path.basename(envPath) };
  }

  const candidates: Array<{ path: string; name: string }> = [];
  const home = os.homedir();

  if (platform === 'darwin') {
    candidates.push(
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', name: 'Google Chrome' },
      { path: path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), name: 'Google Chrome' },
      { path: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary', name: 'Google Chrome Canary' },
      { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', name: 'Chromium' },
      { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', name: 'Brave Browser' },
      { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', name: 'Microsoft Edge' },
    );
  } else if (platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local');
    candidates.push(
      { path: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
      { path: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
      { path: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
      { path: path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), name: 'Brave Browser' },
      { path: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
      { path: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    );
  } else {
    const linuxBins: Array<{ bin: string; name: string }> = [
      { bin: 'google-chrome', name: 'Google Chrome' },
      { bin: 'google-chrome-stable', name: 'Google Chrome' },
      { bin: 'chromium', name: 'Chromium' },
      { bin: 'chromium-browser', name: 'Chromium' },
      { bin: 'brave-browser', name: 'Brave Browser' },
      { bin: 'microsoft-edge', name: 'Microsoft Edge' },
    ];
    const searchDirs = ['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/google/chrome', '/opt/brave.com/brave'];
    const pathEnvDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const allDirs = Array.from(new Set([...pathEnvDirs, ...searchDirs]));

    for (const { bin, name } of linuxBins) {
      for (const dir of allDirs) {
        candidates.push({ path: path.join(dir, bin), name });
      }
    }
  }

  for (const item of candidates) {
    if (fileExistsExecutable(item.path)) {
      return { executablePath: item.path, browserName: item.name };
    }
  }

  const playwrightBin = findPlaywrightChromium(platform);
  if (playwrightBin) {
    return { executablePath: playwrightBin, browserName: 'Playwright Chromium' };
  }

  throw new Error(
    'No Chrome, Chromium, Brave, or Edge browser found.\n' +
      'Install Google Chrome or set CHROME_PATH=/path/to/chrome and re-run vodr-rattle.',
  );
}

/**
 * Discovers a local Firefox binary across macOS, Windows, and Linux.
 */
export function discoverFirefoxBinary(): { executablePath: string; browserName: string } {
  const envPath = process.env.FIREFOX_PATH || process.env.RATTLE_FIREFOX_PATH;
  if (envPath && fileExistsExecutable(envPath)) {
    return { executablePath: envPath, browserName: 'Firefox' };
  }

  const platform = process.platform;
  const candidates: Array<{ path: string; name: string }> = [];

  if (platform === 'darwin') {
    candidates.push(
      { path: '/Applications/Firefox.app/Contents/MacOS/firefox', name: 'Firefox' },
      { path: '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox', name: 'Firefox Developer Edition' },
      { path: '/Applications/Firefox Nightly.app/Contents/MacOS/firefox', name: 'Firefox Nightly' },
      { path: path.join(os.homedir(), 'Applications/Firefox.app/Contents/MacOS/firefox'), name: 'Firefox' },
    );
  } else if (platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      { path: path.join(pf, 'Mozilla Firefox', 'firefox.exe'), name: 'Firefox' },
      { path: path.join(pf86, 'Mozilla Firefox', 'firefox.exe'), name: 'Firefox' },
      { path: path.join(localAppData, 'Mozilla Firefox', 'firefox.exe'), name: 'Firefox' },
    );
  } else {
    const searchDirs = ['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/firefox'];
    const pathEnvDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of Array.from(new Set([...pathEnvDirs, ...searchDirs]))) {
      candidates.push(
        { path: path.join(dir, 'firefox'), name: 'Firefox' },
        { path: path.join(dir, 'firefox-esr'), name: 'Firefox ESR' },
      );
    }
  }

  for (const item of candidates) {
    if (fileExistsExecutable(item.path)) {
      return { executablePath: item.path, browserName: item.name };
    }
  }

  throw new Error(
    'No Firefox binary found.\n' +
      'Install Mozilla Firefox or set FIREFOX_PATH=/path/to/firefox and re-run vodr-rattle --browser firefox.',
  );
}

/**
 * Discovers Apple's built-in `safaridriver` binary on macOS.
 */
export function discoverSafariDriverBinary(): { executablePath: string; browserName: string } {
  if (process.platform !== 'darwin') {
    throw new Error('Safari auditing is only supported on macOS (safaridriver is unavailable on this OS).');
  }
  const envPath = process.env.SAFARIDRIVER_PATH;
  if (envPath && fileExistsExecutable(envPath)) {
    return { executablePath: envPath, browserName: 'Safari' };
  }
  const candidates = [
    '/System/Cryptexes/App/usr/bin/safaridriver',
    '/usr/bin/safaridriver',
  ];
  for (const candidate of candidates) {
    if (fileExistsExecutable(candidate)) {
      return { executablePath: candidate, browserName: 'Safari' };
    }
  }
  throw new Error(
    'safaridriver was not found on this Mac. Ensure Safari is installed and run: safaridriver --enable',
  );
}

/**
 * Detects which browser engines (`chrome`, `firefox`, `safari`) are installed on this host.
 */
export function detectAvailableBrowsers(): Array<'chrome' | 'firefox' | 'safari'> {
  const found: Array<'chrome' | 'firefox' | 'safari'> = [];
  try {
    discoverBrowserBinary();
    found.push('chrome');
  } catch {
    // not installed
  }
  try {
    discoverFirefoxBinary();
    found.push('firefox');
  } catch {
    // not installed
  }
  if (process.platform === 'darwin') {
    try {
      discoverSafariDriverBinary();
      found.push('safari');
    } catch {
      // not installed
    }
  }
  return found;
}

export async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function fetchJson<T>(url: string, timeoutMs = 2_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForPageTarget(
  port: number,
  timeoutMs = 12_000,
  preferredUrl?: string,
  checkAbort?: () => Error | null,
  requireExactOrigin = false,
): Promise<CdpTargetInfo> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let sawTabsWithoutOriginMatch = 0;
  let lastSeenTabUrls: string[] = [];

  while (Date.now() < deadline) {
    if (checkAbort) {
      const abortErr = checkAbort();
      if (abortErr) throw abortErr;
    }
    try {
      const targets = await fetchJson<CdpTargetInfo[]>(`http://127.0.0.1:${port}/json/list`, Math.max(1, Math.min(1_500, deadline - Date.now())));
      const pageTargets = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pageTargets.length > 0) {
        const matched = selectMatchingPageTarget(pageTargets, preferredUrl, requireExactOrigin);
        if (matched) return matched;

        if (requireExactOrigin) {
          lastSeenTabUrls = pageTargets.map((t) => t.url || '(empty)');
          sawTabsWithoutOriginMatch += 1;
          // Fail fast once we have confirmed open tabs do not match the requested route
          if (sawTabsWithoutOriginMatch >= 4) {
            const tabList = lastSeenTabUrls.map((u) => `  - ${u}`).join('\n');
            throw new Error(
              `No open Chrome tab on debugging port ${port} matches requested route "${preferredUrl ?? ''}".\n` +
                `Open tabs:\n${tabList}\n` +
                `Open ${preferredUrl} in that Chrome window before using --attach (Rattle refuses to attach to a different origin or route).`,
            );
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('No open Chrome tab')) {
        throw err;
      }
      lastError = err;
    }
    await sleep(120);
  }

  throw new Error(
    `Timed out waiting for Chrome DevTools endpoint on port ${port}${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  );
}

/**
 * Launches a clean, isolated local Chromium browser or attaches to an existing
 * Chrome remote-debugging port via native CDP WebSocket.
 */
function waitForChildExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      proc.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    proc.once('exit', onExit);
  });
}

export function destroyChildStdio(proc: ChildProcess | null | undefined): void {
  if (!proc) return;
  try {
    proc.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    proc.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    proc.stderr?.destroy();
  } catch {
    // ignore
  }
  try {
    proc.unref();
  } catch {
    // ignore
  }
}

function killWindowsProcessTree(pid: number | undefined, timeoutMs = 3_000): Promise<void> {
  if (process.platform !== 'win32' || !pid || pid <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const killer = execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: timeoutMs },
        () => resolve(),
      );
      killer.once('error', () => resolve());
    } catch {
      resolve();
    }
  });
}

function killWindowsProcessTreeSync(pid: number | undefined): void {
  if (process.platform !== 'win32' || !pid || pid <= 0) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 2_000,
    });
  } catch {
    // ignore
  }
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but we lack signal permission; ESRCH means it is gone.
    return code === 'EPERM';
  }
}

/** Waits for the browser child even when graceful shutdown needs SIGKILL (or Windows tree-kill). */
export async function terminateBrowserProcess(proc: ChildProcess, graceMs = 2_000): Promise<void> {
  try {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    if (process.platform === 'win32') {
      const firstBudget = Math.max(graceMs, 5_000);
      const treeExit = waitForChildExit(proc, firstBudget);
      await killWindowsProcessTree(proc.pid, firstBudget);
      if ((await treeExit) || !isPidAlive(proc.pid)) return;

      const retryBudget = Math.max(graceMs, 4_000);
      const forcedExit = waitForChildExit(proc, retryBudget);
      await killWindowsProcessTree(proc.pid, retryBudget);
      try {
        proc.kill('SIGKILL');
      } catch {
        /* Report the failed shutdown below if still alive. */
      }
      if ((await forcedExit) || !isPidAlive(proc.pid)) return;
      throw new Error('Chrome did not exit after taskkill/SIGKILL; profile retained for safety.');
    }
    const gracefulExit = waitForChildExit(proc, graceMs);
    try { proc.kill('SIGTERM'); } catch { /* Try the force path below. */ }
    if (await gracefulExit) return;
    const forcedExit = waitForChildExit(proc, graceMs);
    try { proc.kill('SIGKILL'); } catch { /* Report the failed shutdown below. */ }
    if (!(await forcedExit)) throw new Error('Chrome did not exit after SIGKILL; profile retained for safety.');
  } finally {
    // Always detach/destroy inherited stdio pipes and unref so a stalled child process
    // on Windows can NEVER pin the Node.js event loop indefinitely.
    destroyChildStdio(proc);
  }
}

function isTransientProfileCleanupError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === 'EBUSY' ||
    code === 'EPERM' ||
    code === 'ENOTEMPTY' ||
    code === 'EACCES' ||
    code === 'EMFILE' ||
    code === 'ENFILE'
  );
}

/** Remove an isolated Chrome profile, reporting persistent cleanup failures. */
export async function removeBrowserProfile(
  profileDir: string,
  remove?: (dir: string) => void,
): Promise<void> {
  const useDefaultRemove = remove === undefined;
  const doRemove =
    remove ??
    ((dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const maxAttempts = useDefaultRemove ? 12 : 4;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      doRemove(profileDir);
      if (!fs.existsSync(profileDir)) return;
      lastError = new Error('profile directory still exists');
    } catch (err) {
      lastError = err;
    }
    if (attempt < maxAttempts - 1) {
      const delayMs = useDefaultRemove
        ? (isTransientProfileCleanupError(lastError) ? Math.min(500, 80 + attempt * 45) : 80)
        : 80;
      await sleep(delayMs);
    }
  }
  throw new Error(`Chrome profile cleanup failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function waitForBrowserVersion(
  port: number,
  timeoutMs = 12_000,
  checkAbort?: () => Error | null,
): Promise<{ browserName: string; browserWsUrl: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (checkAbort) {
      const abortErr = checkAbort();
      if (abortErr) throw abortErr;
    }
    try {
      const ver = await fetchJson<{ Browser?: string; webSocketDebuggerUrl?: string }>(
        `http://127.0.0.1:${port}/json/version`,
        Math.max(1, Math.min(1_500, deadline - Date.now())),
      );
      if (ver.webSocketDebuggerUrl) {
        return {
          browserName: ver.Browser || 'Warm Chrome',
          browserWsUrl: ver.webSocketDebuggerUrl,
        };
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(80);
  }

  throw new Error(
    `Timed out waiting for Chrome DevTools /json/version on port ${port}${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  );
}

async function waitForTargetWsUrl(
  httpBase: string,
  parsedBrowserWs: URL,
  targetId: string,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let listSucceededMisses = 0;

  while (Date.now() < deadline) {
    try {
      const targets = await fetchJson<CdpTargetInfo[]>(
        `${httpBase}/json/list`,
        Math.max(1, Math.min(1_500, deadline - Date.now())),
      );
      const match = targets.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
      if (match?.webSocketDebuggerUrl) {
        return match.webSocketDebuggerUrl;
      }
      listSucceededMisses += 1;
      if (listSucceededMisses >= 4) {
        break;
      }
    } catch {
      // retry until deadline
    }
    await sleep(40);
  }

  return `${parsedBrowserWs.protocol}//${parsedBrowserWs.host}/devtools/page/${targetId}`;
}

interface WarmBrowserInstance {
  child: ChildProcess;
  userDataDir: string;
  browserWsUrl: string;
  browserCdp: CdpClient;
  browserName: string;
  alive: boolean;
  closing: boolean;
  closePromise: Promise<void> | null;
}

/**
 * Maintains a single lazily-spawned warm headless Chrome instance and hands out
 * isolated CDP BrowserContexts for fast, leak-free audit reuse.
 */
export class WarmBrowserPool {
  private readonly idleTtlMs: number;
  private readonly launchTimeoutMs: number;
  private instance: WarmBrowserInstance | null = null;
  private spawnPromise: Promise<WarmBrowserInstance> | null = null;
  private pendingTeardowns = new Set<Promise<void>>();
  private activeContexts = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private signalHandlersAttached = false;
  private readonly onSigInt: () => void;
  private readonly onSigTerm: () => void;
  private readonly onProcessExit: () => void;

  constructor(options: WarmBrowserPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? 120_000;
    this.launchTimeoutMs = options.launchTimeoutMs ?? 12_000;
    this.onSigInt = () => {
      this.handleSignal('SIGINT');
    };
    this.onSigTerm = () => {
      this.handleSignal('SIGTERM');
    };
    this.onProcessExit = () => {
      this.cleanupSync();
    };
  }

  get activeCount(): number {
    return this.activeContexts;
  }

  get isRunning(): boolean {
    const inst = this.instance;
    return Boolean(inst && inst.alive && !inst.closing && inst.child.exitCode === null && inst.child.signalCode === null);
  }

  get pid(): number | undefined {
    return this.instance?.child.pid;
  }

  get profileDir(): string | undefined {
    return this.instance?.userDataDir;
  }

  private attachSignalHandlers(): void {
    if (this.signalHandlersAttached) return;
    this.signalHandlersAttached = true;
    process.on('SIGINT', this.onSigInt);
    process.on('SIGTERM', this.onSigTerm);
    process.on('exit', this.onProcessExit);
  }

  private detachSignalHandlers(): void {
    if (!this.signalHandlersAttached) return;
    this.signalHandlersAttached = false;
    process.off('SIGINT', this.onSigInt);
    process.off('SIGTERM', this.onSigTerm);
    process.off('exit', this.onProcessExit);
  }

  private handleSignal(sig: NodeJS.Signals): void {
    const exitCode = sig === 'SIGINT' ? 130 : 143;
    void this.close().then(
      () => process.exit(exitCode),
      (err) => {
        process.stderr.write(`Warm Chrome cleanup failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(exitCode);
      },
    );
  }

  private cleanupSync(): void {
    this.clearIdleTimer();
    const inst = this.instance;
    if (!inst) return;
    inst.closing = true;
    inst.alive = false;
    this.instance = null;
    inst.browserCdp.close();
    if (inst.child.exitCode === null && inst.child.signalCode === null && !inst.child.killed) {
      killWindowsProcessTreeSync(inst.child.pid);
      try {
        inst.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    destroyChildStdio(inst.child);
    try {
      fs.rmSync(inst.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleReap(): void {
    this.clearIdleTimer();
    if (this.closed || this.activeContexts > 0 || !this.instance) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.closed || this.activeContexts > 0) return;
      const current = this.instance;
      if (!current) return;
      void this.teardownInstance(current).catch(() => undefined);
    }, this.idleTtlMs);
    this.idleTimer.unref();
  }

  private teardownInstance(inst: WarmBrowserInstance): Promise<void> {
    if (inst.closePromise) return inst.closePromise;
    inst.closing = true;
    inst.alive = false;
    if (this.instance === inst) {
      this.instance = null;
      this.clearIdleTimer();
    }
    const work = (async () => {
      try {
        const gracefulCloseAck = await inst.browserCdp
          .send('Browser.close', {}, 1_500)
          .then(() => true)
          .catch(() => false);
        inst.browserCdp.close();
        if (inst.child.exitCode === null && inst.child.signalCode === null) {
          const exitedGracefully = gracefulCloseAck ? await waitForChildExit(inst.child, 2_500) : false;
          if (!exitedGracefully) {
            await terminateBrowserProcess(inst.child);
          } else {
            destroyChildStdio(inst.child);
          }
        } else {
          destroyChildStdio(inst.child);
        }
        await removeBrowserProfile(inst.userDataDir);
      } finally {
        if (!this.instance && !this.spawnPromise) {
          this.detachSignalHandlers();
        }
      }
    })();
    inst.closePromise = work;
    this.pendingTeardowns.add(work);
    void work.then(
      () => {
        this.pendingTeardowns.delete(work);
      },
      () => {
        this.pendingTeardowns.delete(work);
      },
    );
    return work;
  }

  private async spawnInstance(timeoutMs?: number): Promise<WarmBrowserInstance> {
    try {
      return await this.spawnInstanceOnce(timeoutMs);
    } catch (err) {
      if (!this.closed && isMacChromeDyldCloneRace(err)) {
        await sleep(250);
        return this.spawnInstanceOnce(timeoutMs);
      }
      throw err;
    }
  }

  private async spawnInstanceOnce(timeoutMs?: number): Promise<WarmBrowserInstance> {
    const deadline = Date.now() + (timeoutMs ?? this.launchTimeoutMs);
    const remainingMs = (fallback: number): number => Math.max(1, Math.min(fallback, deadline - Date.now()));

    const { executablePath, browserName } = discoverBrowserBinary();
    const debugPort = await allocateFreePort();
    if (this.closed) {
      throw new Error('WarmBrowserPool is closed');
    }

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-profile-warm-'));
    const args: string[] = [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--disable-gpu',
      '--disable-quic',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--disable-translate',
      '--disable-popup-blocking',
      '--disable-infobars',
      '--metrics-recording-only',
      '--mute-audio',
      '--window-size=1440,900',
    ];
    if (process.platform === 'linux') {
      args.push('--disable-dev-shm-usage');
      const forceNoSandbox =
        process.env.RATTLE_NO_SANDBOX === '1' || process.env.RATTLE_NO_SANDBOX === 'true';
      if (forceNoSandbox || (process.getuid && process.getuid() === 0)) {
        args.push('--no-sandbox');
      }
    }
    args.push('about:blank');

    this.attachSignalHandlers();
    const child = spawn(executablePath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: false,
    });

    let stderrTail = '';
    let spawnFailure: Error | null = null;
    let instanceRef: WarmBrowserInstance | null = null;

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
    });
    child.once('error', (err) => {
      spawnFailure = err instanceof Error ? err : new Error(String(err));
    });
    child.once('exit', (code, signal) => {
      if (instanceRef && !instanceRef.closing) {
        instanceRef.alive = false;
        void this.teardownInstance(instanceRef).catch(() => undefined);
      } else if (!spawnFailure) {
        spawnFailure = new Error(
          `Warm browser process exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
        );
      }
    });

    const browserCdp = new CdpClient();
    try {
      const { browserWsUrl, browserName: resolvedName } = await waitForBrowserVersion(
        debugPort,
        remainingMs(12_000),
        () => (this.closed ? new Error('WarmBrowserPool closed during launch') : spawnFailure),
      );
      await browserCdp.connect(browserWsUrl, remainingMs(10_000));
      if (this.closed || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(this.closed ? 'WarmBrowserPool closed during launch' : 'Warm browser exited during startup');
      }

      const inst: WarmBrowserInstance = {
        child,
        userDataDir,
        browserWsUrl,
        browserCdp,
        browserName: resolvedName || browserName,
        alive: true,
        closing: false,
        closePromise: null,
      };
      instanceRef = inst;
      this.instance = inst;
      return inst;
    } catch (err) {
      browserCdp.close();
      if (child.exitCode === null && child.signalCode === null) {
        await terminateBrowserProcess(child).catch(() => undefined);
      }
      await removeBrowserProfile(userDataDir).catch(() => undefined);
      if (!this.instance) {
        this.detachSignalHandlers();
      }
      const hint = stderrTail.trim() ? `\nBrowser stderr:\n${stderrTail.trim()}` : '';
      throw new Error(
        `Failed to launch warm ${browserName}: ${err instanceof Error ? err.message : String(err)}${hint}`,
      );
    }
  }

  private async ensureInstance(timeoutMs?: number): Promise<WarmBrowserInstance> {
    if (this.closed) {
      throw new Error('WarmBrowserPool is closed');
    }
    const existing = this.instance;
    if (
      existing &&
      existing.alive &&
      !existing.closing &&
      existing.child.exitCode === null &&
      existing.child.signalCode === null
    ) {
      return existing;
    }
    if (existing) {
      await this.teardownInstance(existing).catch(() => undefined);
    }
    if (!this.spawnPromise) {
      const pending = this.spawnInstance(timeoutMs);
      this.spawnPromise = pending;
      void pending.then(
        () => {
          if (this.spawnPromise === pending) {
            this.spawnPromise = null;
          }
        },
        () => {
          if (this.spawnPromise === pending) {
            this.spawnPromise = null;
          }
        },
      );
    }
    return this.spawnPromise;
  }

  async acquireContext(options: WarmContextAcquireOptions = {}): Promise<WarmBrowserContextLease> {
    if (this.closed) {
      throw new Error('WarmBrowserPool is closed');
    }
    this.clearIdleTimer();
    this.activeContexts += 1;

    const createCtxParams: Record<string, unknown> = { disposeOnDetach: true };
    if (options.proxyServer) {
      createCtxParams.proxyServer = options.proxyServer;
      createCtxParams.proxyBypassList = options.proxyBypassList ?? '<-loopback>';
    }

    try {
      let inst = await this.ensureInstance(options.timeoutMs);
      let browserContextId: string | undefined;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const res = await inst.browserCdp.send<{ browserContextId?: string }>(
            'Target.createBrowserContext',
            createCtxParams,
            Math.min(5_000, options.timeoutMs ?? 5_000),
          );
          if (!res.browserContextId) {
            throw new Error('Target.createBrowserContext did not return a browserContextId');
          }
          browserContextId = res.browserContextId;
          break;
        } catch (err) {
          const canRespawn =
            attempt === 0 &&
            !this.closed &&
            (!inst.alive ||
              inst.child.exitCode !== null ||
              inst.child.signalCode !== null ||
              /CDP socket|closed/i.test(err instanceof Error ? err.message : String(err)));
          if (!canRespawn) {
            throw err;
          }
          await this.teardownInstance(inst).catch(() => undefined);
          inst = await this.ensureInstance(options.timeoutMs);
        }
      }

      if (!browserContextId) {
        throw new Error('Failed to acquire warm browser context');
      }

      const leasedInstance = inst;
      const finalContextId = browserContextId;
      let disposed = false;

      const dispose = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        try {
          if (leasedInstance.alive && !leasedInstance.closing) {
            await leasedInstance.browserCdp
              .send('Target.disposeBrowserContext', { browserContextId: finalContextId }, 5_000)
              .catch(() => undefined);
          }
        } finally {
          this.activeContexts = Math.max(0, this.activeContexts - 1);
          if (this.activeContexts === 0 && !this.closed && this.instance) {
            this.scheduleIdleReap();
          }
        }
      };

      return {
        browserWsUrl: leasedInstance.browserWsUrl,
        browserContextId: finalContextId,
        ...(options.proxyServer ? { proxyServer: options.proxyServer } : {}),
        dispose,
      };
    } catch (err) {
      this.activeContexts = Math.max(0, this.activeContexts - 1);
      if (this.activeContexts === 0 && !this.closed && this.instance) {
        this.scheduleIdleReap();
      }
      throw err;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.clearIdleTimer();
    this.closePromise = (async () => {
      try {
        if (this.spawnPromise) {
          await this.spawnPromise.catch(() => undefined);
        }
        const inst = this.instance;
        if (inst) {
          await this.teardownInstance(inst);
        }
        if (this.pendingTeardowns.size > 0) {
          await Promise.allSettled(Array.from(this.pendingTeardowns));
        }
      } finally {
        this.detachSignalHandlers();
      }
    })();
    return this.closePromise;
  }
}

function isMacChromeDyldCloneRace(err: unknown): boolean {
  if (process.platform !== 'darwin') return false;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /code_sign_clone|Library not loaded:.*Google Chrome Framework|signal=SIGABRT/i.test(msg);
}

export async function launchOrAttachBrowser(options: BrowserLaunchOptions): Promise<BrowserSession> {
  try {
    return await launchOrAttachBrowserOnce(options);
  } catch (err) {
    if (!options.attachPort && !options.warmBrowserContext && isMacChromeDyldCloneRace(err)) {
      await sleep(250);
      return launchOrAttachBrowserOnce(options);
    }
    throw err;
  }
}

async function launchOrAttachBrowserOnce(options: BrowserLaunchOptions): Promise<BrowserSession> {
  const startupDeadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const remainingMs = (fallback: number): number => {
    if (startupDeadline === undefined) return fallback;
    return Math.max(1, Math.min(fallback, startupDeadline - Date.now()));
  };
  if (options.attachPort !== undefined) {
    const port = options.attachPort;
    let browserName = 'Attached Chrome';
    let browserWsUrl: string | undefined;
    try {
      const ver = await fetchJson<{ Browser?: string; webSocketDebuggerUrl?: string }>(
        `http://127.0.0.1:${port}/json/version`,
        remainingMs(2_000),
      );
      if (ver.Browser) browserName = ver.Browser;
      if (ver.webSocketDebuggerUrl) browserWsUrl = ver.webSocketDebuggerUrl;
    } catch {
      // fall through; waitForPageTarget will report clear error
    }

    const target = await waitForPageTarget(port, remainingMs(8_000), options.targetUrl, undefined, true);
    if (!browserWsUrl) {
      try {
        const ver = await fetchJson<{ Browser?: string; webSocketDebuggerUrl?: string }>(
          `http://127.0.0.1:${port}/json/version`,
          remainingMs(2_000),
        );
        if (ver.Browser) browserName = ver.Browser;
        if (ver.webSocketDebuggerUrl) browserWsUrl = ver.webSocketDebuggerUrl;
      } catch {
        // engine will surface fail-closed browser isolation error if still unavailable
      }
    }
    const cdp = new CdpClient();
    let activeCdp = cdp;
    try {
      await cdp.connect(target.webSocketDebuggerUrl!, remainingMs(10_000));
    } catch (err) {
      cdp.close();
      throw err;
    }

    return {
      cdp,
      browserName,
      attached: true,
      targetId: target.id,
      browserWsUrl,
      async reconnectForCleanup() {
        const replacement = new CdpClient();
        await replacement.connect(target.webSocketDebuggerUrl!, 3_000);
        activeCdp = replacement;
        return replacement;
      },
      async close() {
        cdp.close();
        activeCdp.close();
      },
    };
  }

  if (options.warmBrowserContext) {
    const warm = options.warmBrowserContext;
    const effectiveProxyServer = warm.proxyServer ?? options.proxyServer;
    const effectiveProxyBypass = options.proxyBypassList ?? '<-loopback>';
    let parsedWs: URL;
    try {
      parsedWs = new URL(warm.browserWsUrl);
    } catch {
      throw new Error(`Invalid warmBrowserContext.browserWsUrl: "${warm.browserWsUrl}"`);
    }
    const httpProtocol = parsedWs.protocol === 'wss:' ? 'https:' : 'http:';
    const httpBase = `${httpProtocol}//${parsedWs.host}`;

    const browserCdp = new CdpClient();
    const pageCdp = new CdpClient();
    let browserName = 'Warm Chrome';
    let createdOwnContext = false;
    let browserContextId: string | undefined;
    let targetId: string | undefined;

    try {
      await browserCdp.connect(warm.browserWsUrl, remainingMs(10_000));
      try {
        const ver = await fetchJson<{ Browser?: string }>(`${httpBase}/json/version`, remainingMs(2_000));
        if (ver.Browser) browserName = ver.Browser;
      } catch {
        // fallback to 'Warm Chrome'
      }

      const canReuseProvidedContext =
        Boolean(warm.browserContextId) &&
        (!effectiveProxyServer || warm.proxyServer === effectiveProxyServer);

      if (canReuseProvidedContext) {
        browserContextId = warm.browserContextId!;
      } else {
        const createCtxParams: Record<string, unknown> = { disposeOnDetach: true };
        if (effectiveProxyServer) {
          createCtxParams.proxyServer = effectiveProxyServer;
          createCtxParams.proxyBypassList = effectiveProxyBypass;
        }
        const ctxRes = await browserCdp.send<{ browserContextId?: string }>(
          'Target.createBrowserContext',
          createCtxParams,
          remainingMs(5_000),
        );
        if (!ctxRes.browserContextId) {
          throw new Error('Target.createBrowserContext did not return a browserContextId');
        }
        browserContextId = ctxRes.browserContextId;
        createdOwnContext = true;
      }

      const targetRes = await browserCdp.send<{ targetId?: string }>(
        'Target.createTarget',
        {
          url: 'about:blank',
          browserContextId,
        },
        remainingMs(5_000),
      );
      if (!targetRes.targetId) {
        throw new Error('Target.createTarget did not return a targetId');
      }
      targetId = targetRes.targetId;

      const pageWsUrl = await waitForTargetWsUrl(httpBase, parsedWs, targetId, remainingMs(5_000));
      await pageCdp.connect(pageWsUrl, remainingMs(10_000));
    } catch (err) {
      pageCdp.close();
      if (targetId) {
        await browserCdp.send('Target.closeTarget', { targetId }, 2_000).catch(() => undefined);
      }
      if (createdOwnContext && browserContextId) {
        await browserCdp
          .send('Target.disposeBrowserContext', { browserContextId }, 2_000)
          .catch(() => undefined);
      }
      browserCdp.close();
      throw err;
    }

    const shouldDisposeContext = createdOwnContext || warm.disposeOnDone !== false;
    const finalContextId = browserContextId;
    const finalTargetId = targetId;
    let closePromise: Promise<void> | null = null;

    return {
      cdp: pageCdp,
      browserName,
      attached: false,
      targetId: finalTargetId,
      browserWsUrl: warm.browserWsUrl,
      browserContextId: finalContextId,
      close(): Promise<void> {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          try {
            pageCdp.close();
            if (shouldDisposeContext) {
              const disposed = await browserCdp
                .send('Target.disposeBrowserContext', { browserContextId: finalContextId }, 5_000)
                .then(() => true)
                .catch(() => false);
              if (!disposed) {
                await browserCdp
                  .send('Target.closeTarget', { targetId: finalTargetId }, 5_000)
                  .catch(() => undefined);
              }
            } else {
              await browserCdp
                .send('Target.closeTarget', { targetId: finalTargetId }, 5_000)
                .catch(() => undefined);
            }
          } finally {
            browserCdp.close();
          }
        })();
        return closePromise;
      },
    };
  }

  const { executablePath, browserName } = discoverBrowserBinary();
  const debugPort = await allocateFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-profile-'));

  const args: string[] = [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-translate',
    '--disable-popup-blocking',
    '--disable-infobars',
    '--metrics-recording-only',
    '--mute-audio',
    '--window-size=1440,900',
  ];

  if (options.headless) {
    args.push('--headless=new');
    args.push('--disable-gpu');
  }
  if (options.incognito) {
    args.push('--incognito');
  }
  if (options.proxyServer) {
    args.push(`--proxy-server=${options.proxyServer}`);
    args.push(`--proxy-bypass-list=${options.proxyBypassList ?? '<-loopback>'}`);
  }
  if (options.disableQuic === true || (options.disableQuic !== false && Boolean(options.proxyServer))) {
    args.push('--disable-quic');
  }
  if (process.platform === 'linux') {
    args.push('--disable-dev-shm-usage');
    const forceNoSandbox =
      process.env.RATTLE_NO_SANDBOX === '1' || process.env.RATTLE_NO_SANDBOX === 'true';
    if (forceNoSandbox || (process.getuid && process.getuid() === 0)) {
      args.push('--no-sandbox');
    }
  }
  args.push('about:blank');

  let child: ChildProcess | null = spawn(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  });

  let stderrTail = '';
  let spawnFailure: Error | null = null;
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
  });
  child.once('error', (err) => {
    spawnFailure = err instanceof Error ? err : new Error(String(err));
  });
  child.once('exit', (code, signal) => {
    if (!cleanedUp && !spawnFailure) {
      spawnFailure = new Error(
        `Browser process exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
      );
    }
  });

  let cleanedUp = false;
  let cleanupDone = false;
  let cleanupPromise: Promise<void> | null = null;
  const cdp = new CdpClient();

  const cleanupSync = () => {
    if (cleanupDone) return;
    cleanedUp = true;
    cleanupDone = true;
    cdp.close();
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
      killWindowsProcessTreeSync(child.pid);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    destroyChildStdio(child);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  const cleanupAsync = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanedUp = true;
    cleanupPromise = (async () => {
      try {
        const gracefulCloseAck =
          child && child.exitCode === null && child.signalCode === null
            ? await cdp
                .send('Browser.close', {}, 1_200)
                .then(() => true)
                .catch(() => false)
            : false;
        cdp.close();

        if (child && child.exitCode === null && child.signalCode === null) {
          const gracefulWaitMs = process.platform === 'win32' ? 3_500 : 2_000;
          const exitedGracefully = gracefulCloseAck ? await waitForChildExit(child, gracefulWaitMs) : false;
          if (!exitedGracefully) {
            await terminateBrowserProcess(child);
          } else {
            destroyChildStdio(child);
          }
        } else {
          destroyChildStdio(child);
        }
        child = null;

        await removeBrowserProfile(userDataDir);
        cleanupDone = true;
      } finally {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        process.off('exit', cleanupSync);
      }
    })();
    return cleanupPromise;
  };

  const onSignal = (sig: NodeJS.Signals) => {
    // Chrome may recreate profile files while it is still shutting down.
    // Wait for the child to exit before removing the profile and exiting.
    void cleanupAsync().then(
      () => process.exit(sig === 'SIGINT' ? 130 : 143),
      (err) => {
        process.stderr.write(`Chrome cleanup failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(sig === 'SIGINT' ? 130 : 143);
      },
    );
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('exit', cleanupSync);

  let target: CdpTargetInfo;
  let browserWsUrl: string | undefined;
  try {
    target = await waitForPageTarget(debugPort, remainingMs(12_000), undefined, () => spawnFailure);
    await Promise.all([
      cdp.connect(target.webSocketDebuggerUrl!, remainingMs(10_000)),
      fetchJson<{ webSocketDebuggerUrl?: string }>(
        `http://127.0.0.1:${debugPort}/json/version`,
        remainingMs(2_000),
      )
        .then((ver) => {
          if (ver.webSocketDebuggerUrl) browserWsUrl = ver.webSocketDebuggerUrl;
        })
        .catch(() => {
          // retry once below if initial concurrent probe raced
        }),
    ]);
    if (!browserWsUrl) {
      try {
        const ver = await fetchJson<{ webSocketDebuggerUrl?: string }>(
          `http://127.0.0.1:${debugPort}/json/version`,
          remainingMs(2_000),
        );
        if (ver.webSocketDebuggerUrl) browserWsUrl = ver.webSocketDebuggerUrl;
      } catch {
        // engine will surface fail-closed browser isolation error if still unavailable
      }
    }
  } catch (err) {
    await cleanupAsync();
    const hint = stderrTail.trim() ? `\nBrowser stderr:\n${stderrTail.trim()}` : '';
    throw new Error(
      `Failed to launch ${browserName}: ${err instanceof Error ? err.message : String(err)}${hint}`,
    );
  }

  return {
    cdp,
    browserName,
    executablePath,
    attached: false,
    targetId: target.id,
    browserWsUrl,
    close: cleanupAsync,
  };
}
