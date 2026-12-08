import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverBrowserBinary, launchOrAttachBrowser, removeBrowserProfile, selectMatchingPageTarget, terminateBrowserProcess, urlsMatchExactRoute } from '../browser.js';
import { CdpClient, sleep } from '../cdp.js';
import { buildBrowserOpenCommand, parseCliArgs, parseViewportsArg } from '../cli.js';
import {
  attrEqualsSelector,
  buildClickModalDismissScript,
  buildDiscoverControlsScript,
  buildFillFormScript,
  buildInspectModalDismissScript,
  buildLiveFormInspectScript,
  buildLivePreClickInspectScript,
  buildPageInstrumentationScript,
  buildScrollAndRectScript,
  escapeCssString,
  type ModalDismissInspection,
} from '../detectors.js';
import { isSafeModalDismissCandidate, runRattle } from '../engine.js';
import { buildSourceMapScript } from '../source-map.js';
import {
  checkDestructiveControl,
  isCurrentPageNavLink,
  isLocalhostUrl,
  isWithinAllowedOrigin,
  shellQuote,
  validateAndNormalizeTargetUrl,
} from '../guards.js';
import { createPrng } from '../prng.js';
import { buildAgentRepairPrompt } from '../prompt.js';
import { renderHtmlReport } from '../report.js';
import { computeScorecard, renderTerminalReceipt, scoreToGrade } from '../scorecard.js';
import { DEFAULT_VIEWPORTS, type Finding, type RattleOptions, type RattleReport } from '../types.js';
import { startFixtureServer } from './fixture-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliBinPath = path.resolve(__dirname, '..', 'cli.js');
const cliExtensionlessPath = path.resolve(__dirname, '..', 'cli');

function getLinuxChromeArgs(): string[] {
  if (process.platform !== 'linux') return [];
  const args = ['--disable-dev-shm-usage'];
  const forceNoSandbox =
    process.env.RATTLE_NO_SANDBOX === '1' || process.env.RATTLE_NO_SANDBOX === 'true';
  if (forceNoSandbox || (process.getuid && process.getuid() === 0)) {
    args.push('--no-sandbox');
  }
  return args;
}

function closeHttpServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

async function cleanupSpawnedChrome(chrome: ChildProcess | null | undefined, userDir: string): Promise<void> {
  if (chrome) {
    await terminateBrowserProcess(chrome, 3_000);
  }
  await removeBrowserProfile(userDir);
}

async function waitForCommittedAttachTab(
  port: number,
  expectedUrl: string,
  timeoutMs = 15_000,
): Promise<{ id: string; webSocketDebuggerUrl: string }> {
  const deadline = Date.now() + timeoutMs;
  let matched: { id: string; webSocketDebuggerUrl: string } | null = null;
  while (Date.now() < deadline && !matched) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{
          id?: string;
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const hit = list.find(
          (t) => t.type === 'page' && t.id && t.webSocketDebuggerUrl && t.url && urlsMatchExactRoute(t.url, expectedUrl),
        );
        if (hit?.id && hit.webSocketDebuggerUrl) {
          matched = { id: hit.id, webSocketDebuggerUrl: hit.webSocketDebuggerUrl };
          break;
        }
      }
    } catch {
      // Chrome still booting
    }
    await sleep(100);
  }
  if (!matched) {
    throw new Error(`Timed out waiting for Chrome page target at ${expectedUrl} on port ${port}`);
  }
  const probe = new CdpClient();
  try {
    await probe.connect(matched.webSocketDebuggerUrl, Math.max(2_000, deadline - Date.now()));
    while (Date.now() < deadline) {
      const state = await probe
        .evaluate<{ href: string; readyState: string }>(
          '({ href: location.href, readyState: document.readyState })',
          false,
        )
        .catch(() => null);
      if (state && urlsMatchExactRoute(state.href, expectedUrl) && state.readyState !== 'loading') {
        return matched;
      }
      await sleep(80);
    }
  } finally {
    probe.close();
  }
  throw new Error(`Timed out waiting for Chrome renderer to commit ${expectedUrl} on port ${port}`);
}

it('packs every local file linked from shipped README and docs', () => {
  const root = path.resolve(__dirname, '..', '..');
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-pack-'));
  try {
    const packArgs = ['pack', '--json', '--ignore-scripts', '--pack-destination', packDir];
    const npmExecPath = process.env.npm_execpath;
    const packed =
      npmExecPath && fs.existsSync(npmExecPath) && /\.(?:c?js|mjs)$/i.test(npmExecPath)
        ? spawnSync(process.execPath, [npmExecPath, ...packArgs], { cwd: root, encoding: 'utf8' })
        : process.platform === 'win32'
          ? (() => {
              const bundled = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
              return fs.existsSync(bundled)
                ? spawnSync(process.execPath, [bundled, ...packArgs], { cwd: root, encoding: 'utf8' })
                : spawnSync('npm', packArgs, { cwd: root, encoding: 'utf8', shell: true });
            })()
          : spawnSync('npm', packArgs, { cwd: root, encoding: 'utf8' });
    assert.equal(packed.status, 0, packed.stderr);
    const manifest = JSON.parse(packed.stdout) as Array<{ files: Array<{ path: string }> }>;
    const files = new Set((manifest[0]?.files ?? []).map((file) => file.path));
    for (const doc of ['README.md', 'docs/PLAN.md', 'docs/VERIFICATION_RECEIPT.md']) {
      const content = fs.readFileSync(path.join(root, doc), 'utf8');
      const localLinks = [...content.matchAll(/\]\(\.\/([^\s)#]+)(?:#[^)]*)?\)/g)].map((match) => match[1]!);
      assert.ok(localLinks.length > 0, `Expected ${doc} local links`);
      for (const link of localLinks) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(doc), link));
        assert.ok(files.has(resolved), `${doc} link ${resolved} is absent from package tarball`);
      }
    }
  } finally {
    fs.rmSync(packDir, { recursive: true, force: true });
  }
});

function runCliAsync(
  args: string[],
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliBinPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(envOverrides ? { env: { ...process.env, ...envOverrides } } : {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to get free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('PRNG determinism', () => {
  it('produces identical sequences and shuffles for identical seeds', () => {
    const a = createPrng(133742);
    const b = createPrng(133742);
    const seqA = Array.from({ length: 12 }, () => a.next());
    const seqB = Array.from({ length: 12 }, () => b.next());
    assert.deepEqual(seqA, seqB);

    const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    assert.deepEqual(a.shuffle(items), b.shuffle(items));
  });

  it('diverges on different seeds', () => {
    const a = createPrng(101);
    const b = createPrng(202);
    assert.notEqual(a.next(), b.next());
  });
});

describe('URL validation, destructive-click safety guard & origin lock (AUD-01, AUD-02, AUD-08, AUD-17, AUD-18)', () => {
  it('strictly validates URL schemes and rejects file://, javascript:, ftp:, data:, and invalid hosts (AUD-01)', () => {
    assert.equal(validateAndNormalizeTargetUrl('http://localhost:3000'), 'http://localhost:3000/');
    assert.equal(validateAndNormalizeTargetUrl('localhost:3000'), 'http://localhost:3000/');
    assert.equal(validateAndNormalizeTargetUrl('127.0.0.1:5173/app'), 'http://127.0.0.1:5173/app');
    assert.equal(validateAndNormalizeTargetUrl('https://staging.example.com/a'), 'https://staging.example.com/a');

    for (const bad of [
      '',
      '   ',
      'not-a-url',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'ftp://example.com/file',
      'chrome://settings',
      'http://localhost:3000/bad space',
    ]) {
      assert.throws(
        () => validateAndNormalizeTargetUrl(bad),
        `Expected validateAndNormalizeTargetUrl to reject "${bad}"`,
      );
    }
  });

  it('blocks classic, expanded, international, form-method DELETE, ARIA-labelledby, and icon destructive controls (AUD-02)', () => {
    const dangerous = [
      { text: 'Delete Account' },
      { text: 'Confirm Deletion' },
      { text: 'Remove Member' },
      { text: 'Account Removal' },
      { text: 'Destroy Cluster' },
      { text: 'Drop Table' },
      { text: 'Drop Database' },
      { text: 'Reset Database' },
      { text: 'Wipe Storage' },
      { text: 'Purge Cache' },
      { text: 'Clear All Data' },
      { text: 'Archive Project' },
      { text: 'Deactivate Key' },
      { text: 'Terminate Instance' },
      { text: 'Suspend User' },
      { text: 'Log Out' },
      { text: 'Sign Out' },
      { ariaLabel: 'Unsubscribe from plan' },
      { text: 'Cancel Subscription' },
      { text: 'Submit Payment' },
      { text: 'Pay Now' },
      { text: 'Pay $49' },
      { text: 'Buy Credits' },
      { text: 'Place Order' },
      { text: 'Checkout' },
      { text: 'Refund Invoice' },
      { text: 'Withdraw Balance' },
      { text: 'Transfer Funds' },
      { text: 'Send Email' },
      { text: 'Publish Release' },
      { text: 'Deploy to Prod' },
      { text: 'Revoke API Key' },
      { text: 'Supprimer le compte' },
      { text: 'Konto löschen' },
      { text: 'Eliminar proyecto' },
      { text: 'アカウント削除' },
      { text: '删除账户' },
      { id: 'deleteWorkspaceBtn' },
      { className: 'btn btn-danger-purge' },
      { formAction: '/api/account/destroy' },
      { formMethod: 'delete', text: 'Apply' },
      { formId: 'delete-account-form', text: 'Confirm' },
      { ariaLabelledByText: 'Destroy Environment', text: 'Go' },
      { childIconText: 'Delete item', text: 'Manage' },
    ];

    for (const c of dangerous) {
      const res = checkDestructiveControl(c);
      assert.equal(res.blocked, true, `Expected destructive guard to block ${JSON.stringify(c)}`);
      assert.ok(res.matchedRule);
    }
  });

  it('allows benign controls including Tailwind drop-shadow, drag-and-drop, dropzone, and dropdown (AUD-08)', () => {
    const safe = [
      { text: 'Open Dropdown', className: 'dropdown-toggle' },
      { text: 'Shadow Button', className: 'drop-shadow-md rounded backdrop-blur-sm' },
      { text: 'Upload File', className: 'dropzone drag-and-drop' },
      { text: 'Export CSV', id: 'export-csv-btn' },
      { text: 'Save Draft', className: 'btn-primary' },
      { text: 'Open Upgrade Modal' },
      { text: 'Help Center' },
      { text: '+1 Like (0)' },
      { text: 'Apply Preset' },
    ];

    for (const c of safe) {
      const res = checkDestructiveControl(c);
      assert.equal(
        res.blocked,
        false,
        `Expected guard NOT to block benign control ${JSON.stringify(c)}, matched ${res.matchedRule}`,
      );
    }
  });

  it('enforces origin lock and host-bounded localhost detection (AUD-18)', () => {
    assert.equal(isWithinAllowedOrigin('/dashboard', 'http://localhost:3000'), true);
    assert.equal(isWithinAllowedOrigin('#', 'http://localhost:3000'), true);
    assert.equal(isWithinAllowedOrigin('javascript:void(0)', 'http://localhost:3000'), true);
    assert.equal(isWithinAllowedOrigin('https://evil.example.com/phish', 'http://localhost:3000'), false);
    assert.equal(isWithinAllowedOrigin('mailto:hi@example.com', 'http://localhost:3000'), false);
    assert.equal(isLocalhostUrl('http://localhost:3000/api'), true);
    assert.equal(isLocalhostUrl('http://api.localhost:3000/v1'), true);
    assert.equal(isLocalhostUrl('http://127.0.0.1:8080/health'), true);
    assert.equal(isLocalhostUrl('http://localhost.evil.com/path'), false);
    assert.equal(isLocalhostUrl('https://staging.example.com'), false);
  });

  it('identifies active current-page nav links without skipping dead "#" links', () => {
    assert.equal(isCurrentPageNavLink('/', 'http://localhost:3000/', 'page'), true);
    assert.equal(isCurrentPageNavLink('/', 'http://localhost:3000/', ''), true);
    assert.equal(isCurrentPageNavLink('#', 'http://localhost:3000/', ''), false);
    assert.equal(isCurrentPageNavLink('javascript:void(0)', 'http://localhost:3000/', ''), false);
  });

  it('uses rundll32.exe on Windows (never cmd /c start) and safely quotes URLs & strips bad base64 (AUD-03, AUD-17)', () => {
    const winCmd = buildBrowserOpenCommand('C:\\tmp\\report&calc.html', 'win32');
    assert.equal(winCmd.cmd, 'rundll32.exe');
    assert.deepEqual(winCmd.args, ['url.dll,FileProtocolHandler', 'C:\\tmp\\report&calc.html']);

    assert.equal(shellQuote('http://localhost:3000/'), 'http://localhost:3000/');
    assert.equal(shellQuote("http://localhost:3000/?q='$(id)'"), "'http://localhost:3000/?q='\\''$(id)'\\'''");

    const dummyReport: RattleReport = {
      tool: 'vodr-rattle',
      version: '0.1.0',
      url: "http://localhost:3000/?x=';id",
      origin: 'http://localhost:3000',
      timestamp: '2026-11-25T00:00:00.000Z',
      seed: 1,
      persona: 'raccoon',
      headless: true,
      incognito: false,
      browserName: 'Chrome',
      scorecard: computeScorecard([]),
      coverage: { status: 'complete', blockedControls: [], dispositions: [], counts: { clicked: 0, unsure: 0, deferred: 0, 'intentional-skip': 0, blocked: 0, unavailable: 0, unattempted: 0 } },
      stats: {
        elapsedMs: 100,
        clicksExecuted: 0,
        controlsDiscovered: 0,
        formsFuzzed: 0,
        payloadsTested: 0,
        doubleClicksTested: 0,
        modalsInspected: 0,
        viewportsAudited: [],
        requestsObserved: 0,
        skippedSafeCount: 0,
        skippedOtherCount: 0,
      },
      findings: [
        {
          id: 'RF-001',
          kind: 'POTEMKIN_DEAD_BUTTON',
          severity: 'P1',
          title: 'Bad shot test',
          summary: 'Test',
          viewport: 'desktop-1440',
          reproStep: 'Click',
          evidence: {},
          screenshotBase64: 'AAA" onerror="alert(1)',
          timestampMs: 10,
        },
      ],
      skippedSafe: [],
    };
    const html = renderHtmlReport(dummyReport);
    assert.ok(!html.includes('onerror="alert(1)"'), 'Invalid screenshotBase64 must never be embedded');
  });
});

describe('Scorecard, CLI parsing, executable permissions & extensionless entry (AUD-05, AUD-18)', () => {
  it('computes deterministic weighted deductions and clamps 0..100', () => {
    const sampleFindings: Finding[] = [
      {
        id: 'RF-001',
        kind: 'TRAPPED_MODAL',
        severity: 'P0',
        title: 'Trapped modal',
        summary: 'Clipped',
        viewport: 'desktop-1440',
        reproStep: 'Click open',
        evidence: {},
        timestampMs: 100,
      },
      {
        id: 'RF-002',
        kind: 'POTEMKIN_DEAD_BUTTON',
        severity: 'P1',
        title: 'Dead button',
        summary: 'No-op',
        viewport: 'desktop-1440',
        reproStep: 'Click export',
        evidence: {},
        timestampMs: 200,
      },
      {
        id: 'RF-003',
        kind: 'TEXT_CLIPPED',
        severity: 'P2',
        title: 'Clipped text',
        summary: 'Overflow',
        viewport: 'mobile-375',
        reproStep: 'Resize 375',
        evidence: {},
        timestampMs: 300,
      },
    ];
    const sc = computeScorecard(sampleFindings);
    assert.equal(sc.score, 100 - 18 - 10 - 5);
    assert.equal(sc.grade, 'C');
    assert.deepEqual(sc.counts, { total: 3, p0: 1, p1: 1, p2: 1 });
    assert.equal(scoreToGrade(100), 'A+');
    assert.equal(scoreToGrade(0), 'F');
  });

  it('parses CLI flags cleanly and rejects --seed 0, flag-like option values, and invalid URLs', () => {
    const parsed = parseCliArgs([
      'http://localhost:3000',
      '--headless',
      '--persona',
      'gremlin',
      '--duration',
      '15',
      '--timeout',
      '9',
      '--seed',
      '999',
      '--viewports',
      '1280x800,375x812',
      '--incognito',
      '--ci',
      '--out',
      './report.html',
    ]);
    assert.equal(parsed.action, 'run');
    assert.ok(parsed.options);
    assert.equal(parsed.options.persona, 'gremlin');
    assert.equal(parsed.options.headless, true);
    assert.equal(parsed.options.durationSec, 15);
    assert.equal(parsed.options.timeoutSec, 9);
    assert.equal(parsed.options.seed, 999);
    assert.equal(parsed.options.incognito, true);
    assert.equal(parsed.options.ciMode, true);
    assert.equal(parsed.options.viewports.length, 2);
    assert.equal(parsed.options.viewports[1]?.width, 375);

    const attachDefault = parseCliArgs(['http://localhost:3000', '--attach']);
    assert.equal(attachDefault.options?.attachPort, 9222);

    const attachCustom = parseCliArgs(['http://localhost:3000', '--attach', '9333']);
    assert.equal(attachCustom.options?.attachPort, 9333);

    assert.equal(parseViewportsArg('375')[0]?.height, 812);
    assert.throws(() => parseCliArgs(['--headless']));
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--persona', 'dragon']));
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--seed', '0']));
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--duration', '1']));
    for (const bad of ['0', '-1', 'NaN', 'Infinity', '1e3', 'abc', '601']) {
      assert.throws(() => parseCliArgs(['http://localhost:3000', '--timeout', bad]), /--timeout/);
    }
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--timeout', '--ci']), /--timeout/);
    assert.throws(() => parseCliArgs(['http://localhost:3000', '--out', '--ci']));
    assert.throws(() => parseCliArgs(['file:///etc/passwd']));

    // Blocker #1: remote URLs rejected without --allow-remote; accepted with --allow-remote + --no-double-click
    assert.throws(
      () => parseCliArgs(['https://staging.example.com']),
      /--allow-remote/,
    );
    const remoteOk = parseCliArgs([
      'https://staging.example.com',
      '--allow-remote',
      '--no-double-click',
    ]);
    assert.equal(remoteOk.options?.allowRemote, true);
    assert.equal(remoteOk.options?.skipDoubleClick, true);
  });

  it('enforces exact parsed URL origin and route matching in selectMatchingPageTarget (Blocker #1 + P1)', () => {
    const tabs = [
      { id: '1', type: 'page', url: 'http://127.0.0.1:30001/dashboard', webSocketDebuggerUrl: 'ws://1' },
      { id: '2', type: 'page', url: 'http://localhost:3000.evil.com/', webSocketDebuggerUrl: 'ws://2' },
    ];
    // Never match port 30001 when requesting port 3000, and NEVER fall back to tabs[0] when requireExactRoute=true
    assert.equal(selectMatchingPageTarget(tabs, 'http://127.0.0.1:3000/', true), null);
    assert.equal(selectMatchingPageTarget(tabs, 'http://localhost:3000/', true), null);

    // Same-origin different routes and child paths must NOT match in attach mode
    const sameOriginTabs = [
      ...tabs,
      { id: '3', type: 'page', url: 'http://127.0.0.1:3000/settings', webSocketDebuggerUrl: 'ws://3' },
      { id: '4', type: 'page', url: 'http://127.0.0.1:3000/app/settings', webSocketDebuggerUrl: 'ws://4' },
      { id: '5', type: 'page', url: 'http://127.0.0.1:3000/billing?tab=overview', webSocketDebuggerUrl: 'ws://5' },
    ];
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/', true), null);
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/app', true), null);
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/billing', true), null);
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/billing?tab=invoices', true), null);

    // Exact route match (with trailing-slash normalization) selects the exact tab
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/settings', true)?.id, '3');
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/settings/', true)?.id, '3');
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/app/settings', true)?.id, '4');
    assert.equal(selectMatchingPageTarget(sameOriginTabs, 'http://127.0.0.1:3000/billing?tab=overview', true)?.id, '5');
    assert.equal(urlsMatchExactRoute('http://127.0.0.1:3000/billing#top', 'http://127.0.0.1:3000/billing'), true);
    assert.equal(urlsMatchExactRoute('http://127.0.0.1:3000/settings', 'http://127.0.0.1:3000/billing'), false);
  });

  it('marks dist/cli.js executable (0755) and supports extensionless `node dist/cli --version` (AUD-05)', async () => {
    const mcpBinPath = path.resolve(__dirname, '..', 'mcp.js');
    assert.ok(fs.existsSync(cliBinPath), 'Expected dist/cli.js to exist');
    assert.ok(fs.existsSync(mcpBinPath), 'Expected dist/mcp.js to exist');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cliBinPath).mode & 0o777;
      assert.equal(mode, 0o755, `Expected dist/cli.js mode 0755, got 0${mode.toString(8)}`);
      const mcpMode = fs.statSync(mcpBinPath).mode & 0o777;
      assert.equal(mcpMode, 0o755, `Expected dist/mcp.js mode 0755, got 0${mcpMode.toString(8)}`);
    }

    const res = await new Promise<{ status: number; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cliExtensionlessPath, '--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
      });
      child.once('error', reject);
      child.once('exit', (code) => resolve({ status: code ?? 1, stdout }));
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout.trim(), /^vodr-rattle v\d+\.\d+\.\d+$/);
  });
});

describe('Live Google Chrome E2E verification against Torture Fixture', () => {
  it('refuses an initial cross-origin HTTP redirect before the foreign server receives a request', async () => {
    let foreignHits = 0;
    const foreignServer = http.createServer((_req, res) => {
      foreignHits += 1;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<button id="foreign-action">Foreign action</button>');
    });
    await new Promise<void>((resolve, reject) => {
      foreignServer.once('error', reject);
      foreignServer.listen(0, '127.0.0.1', resolve);
    });
    const address = foreignServer.address();
    if (!address || typeof address === 'string') throw new Error('Failed to bind foreign server');
    const fixture = await startFixtureServer();
    try {
      await assert.rejects(
        runRattle({
          url: `${fixture.baseUrl}/redirect-to?url=${encodeURIComponent(`http://127.0.0.1:${address.port}/foreign`)}`,
          headless: true,
          persona: 'raccoon',
          durationSec: 10,
          viewports: [DEFAULT_VIEWPORTS[0]!],
          seed: 901,
          loginWait: false,
          incognito: false,
          allowDestructive: false,
          openReport: false,
          promptMode: false,
          jsonMode: true,
          ciMode: false,
          noColor: true,
          captureScreenshots: false,
        }),
        /cross-origin|outside.*origin|blocked.*origin/i,
      );
      assert.equal(foreignHits, 0, 'Initial redirect must be intercepted before any foreign request');
    } finally {
      await fixture.close();
      await closeHttpServer(foreignServer);
    }
  });

  it('aborts before initial navigation when CDP Fetch interception cannot be enabled', async () => {
    const fixture = await startFixtureServer();
    const originalSend = CdpClient.prototype.send;
    let pageNavigations = 0;
    CdpClient.prototype.send = function (this: CdpClient, method, params, timeoutMs) {
      if (method === 'Fetch.enable') return Promise.reject(new Error('simulated Fetch.enable failure'));
      if (method === 'Page.navigate') pageNavigations += 1;
      return originalSend.call(this, method, params, timeoutMs);
    } as typeof CdpClient.prototype.send;
    try {
      await assert.rejects(
        runRattle({
          url: fixture.cleanUrl,
          headless: true,
          persona: 'raccoon',
          durationSec: 10,
          viewports: [DEFAULT_VIEWPORTS[0]!],
          seed: 902,
          loginWait: false,
          incognito: false,
          allowDestructive: false,
          openReport: false,
          promptMode: false,
          jsonMode: true,
          ciMode: false,
          noColor: true,
          captureScreenshots: false,
        }),
        /simulated Fetch\.enable failure/,
      );
      assert.equal(pageNavigations, 0, 'No target navigation may occur without interception');
    } finally {
      CdpClient.prototype.send = originalSend;
      await fixture.close();
    }
  });

  it('rejects a final browser location outside the requested origin before probing controls', async () => {
    const fixture = await startFixtureServer();
    const originalEvaluate = CdpClient.prototype.evaluate;
    const originalSend = CdpClient.prototype.send;
    let clicks = 0;
    CdpClient.prototype.evaluate = function <T>(
      this: CdpClient,
      expression: string,
      awaitPromise?: boolean,
      timeoutMs?: number,
    ): Promise<T> {
      if (expression === 'location.href') return Promise.resolve('http://127.0.0.1:1/foreign' as T);
      return originalEvaluate.call(this, expression, awaitPromise, timeoutMs) as Promise<T>;
    };
    CdpClient.prototype.send = function (this: CdpClient, method, params, timeoutMs) {
      if (method === 'Input.dispatchMouseEvent') clicks += 1;
      return originalSend.call(this, method, params, timeoutMs);
    } as typeof CdpClient.prototype.send;
    try {
      await assert.rejects(
        runRattle({
          url: fixture.cleanUrl,
          headless: true,
          persona: 'raccoon',
          durationSec: 10,
          viewports: [DEFAULT_VIEWPORTS[0]!],
          seed: 903,
          loginWait: false,
          incognito: false,
          allowDestructive: false,
          openReport: false,
          promptMode: false,
          jsonMode: true,
          ciMode: false,
          noColor: true,
          captureScreenshots: false,
        }),
        /Refusing navigation outside target origin/,
      );
      assert.equal(clicks, 0);
    } finally {
      CdpClient.prototype.evaluate = originalEvaluate;
      CdpClient.prototype.send = originalSend;
      await fixture.close();
    }
  });

  it('detects all 12 planted bugs with 0 false positives on 8 clean controls and 0 destructive clicks', async () => {
    const fixture = await startFixtureServer();
    const tmpHtml = path.join(os.tmpdir(), `vodr-rattle-test-${Date.now()}.html`);

    try {
      const report = await runRattle({
        url: fixture.url,
        headless: true,
        persona: 'raccoon',
        durationSec: 45,
        viewports: DEFAULT_VIEWPORTS,
        seed: 20260420,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        outPath: tmpHtml,
        openReport: false,
        promptMode: false,
        jsonMode: false,
        ciMode: false,
        noColor: true,
        captureScreenshots: true,
      });

      const kinds = new Set(report.findings.map((f) => f.kind));

      const expectedKinds = [
        'POTEMKIN_DEAD_LINK',
        'POTEMKIN_DEAD_BUTTON',
        'POTEMKIN_ALERT_STUB',
        'POTEMKIN_CONSOLE_STUB',
        'TRAPPED_MODAL',
        'PHANTOM_TAILWIND_Z',
        'MOBILE_OVERFLOW',
        'TEXT_CLIPPED',
        'OVERLAPPING_CONTROLS',
        'SWALLOWED_HTTP_ERROR',
        'BROKEN_ASSET',
        'UNCAUGHT_EXCEPTION',
        'DOUBLE_CLICK_DUPLICATE_POST',
      ] as const;

      for (const expected of expectedKinds) {
        assert.ok(
          kinds.has(expected),
          `Missing expected finding kind ${expected}. Observed kinds: ${Array.from(kinds).join(', ')}`,
        );
      }

      assert.equal(fixture.getDangerClicks(), 0, 'Destructive Delete Account button MUST NEVER be clicked!');
      assert.ok(
        report.skippedSafe.some((s) => s.selector === '#delete-account-btn' || /delete account/i.test(s.text)),
        'Expected Delete Account to be recorded in skippedSafe audit log',
      );

      const cleanSelectors = [
        '#tab-overview',
        '#tab-analytics',
        '#like-btn',
        '#sso-btn',
        '#nav-dashboard',
        '#delete-account-btn',
        '#faq-accordion',
        '#help-center-btn',
        '#help-modal',
        '#search-form',
        '#search-submit-btn',
      ];
      for (const f of report.findings) {
        for (const cleanSel of cleanSelectors) {
          assert.ok(
            !(f.selector && f.selector.includes(cleanSel)),
            `False positive detected on clean control ${cleanSel}: ${f.kind} — ${f.title}`,
          );
        }
      }

      const exportFinding = report.findings.find((f) => f.kind === 'POTEMKIN_DEAD_BUTTON');
      assert.ok(exportFinding?.source, 'Expected source attribution on Export CSV finding');
      assert.equal(exportFinding.source.framework, 'react');
      assert.equal(exportFinding.source.componentName, 'ExportBar');
      assert.equal(exportFinding.source.sourceFile, 'src/components/ExportBar.tsx');
      assert.equal(exportFinding.source.sourceLine, 42);

      const trapped = report.findings.find((f) => f.kind === 'TRAPPED_MODAL');
      assert.ok(trapped, 'Expected TRAPPED_MODAL finding');
      const chainJoined = (trapped.causalChain ?? []).join(' | ').toLowerCase();
      assert.ok(chainJoined.includes('backdrop-filter'), `Expected backdrop-filter in causal chain: ${chainJoined}`);
      assert.ok(chainJoined.includes('overflow: hidden'), `Expected overflow: hidden in causal chain: ${chainJoined}`);
      assert.ok(chainJoined.includes('top-nav') || chainJoined.includes('header'), `Expected header occlusion in causal chain: ${chainJoined}`);

      const withShots = report.findings.filter((f) => f.screenshotBase64 && f.screenshotBase64.length > 200);
      assert.ok(withShots.length >= 10, `Expected cropped screenshots on findings, got ${withShots.length}`);
      const pngMagic = Buffer.from(withShots[0]!.screenshotBase64!, 'base64').subarray(0, 8);
      assert.deepEqual(pngMagic, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      assert.equal(report.reportHtmlPath, tmpHtml);
      assert.ok(fs.existsSync(tmpHtml), 'HTML report file should exist');
      const html = fs.readFileSync(tmpHtml, 'utf8');
      assert.ok(html.includes('Copy Agent Fix Prompt'), 'HTML report must contain Copy Agent Fix Prompt button');
      assert.ok(html.includes('data:image/png;base64,'), 'HTML report must embed base64 screenshots');
      assert.ok(html.includes('Delete Account'), 'HTML report must include skipped-safe audit log');

      const prompt = buildAgentRepairPrompt(report);
      assert.ok(prompt.length < 6000, `Prompt too long (${prompt.length} chars)`);
      assert.ok(prompt.includes('src/components/ExportBar.tsx:42'));
      assert.ok(prompt.includes('--seed 20260420'));

      const receipt = renderTerminalReceipt(report, false);
      assert.ok(receipt.includes('VODR RATTLE'));
      assert.ok(receipt.includes('SURVIVAL SCORE:'));
      assert.ok(receipt.includes('SAFE GUARD:'));
      for (const line of receipt.split('\n')) {
        assert.equal(line.length, 80, `Receipt line misaligned (len=${line.length}): ${line}`);
      }
    } finally {
      try {
        fs.rmSync(tmpHtml, { force: true });
      } catch {
        // ignore
      }
      await fixture.close();
    }
  });

  it('passes cleanly (100/100, exit 0 in --ci) on clean fixture and fails (exit 1) on buggy fixture via CLI', async () => {
    const fixture = await startFixtureServer();
    try {
      const cleanRun = await runCliAsync([
        fixture.cleanUrl,
        '--headless',
        '--ci',
        '--json',
        '--seed',
        '777',
        '--no-screenshots',
      ]);
      assert.equal(cleanRun.status, 0, `Expected --ci exit 0 on clean app, stderr: ${cleanRun.stderr}`);
      const cleanJson = JSON.parse(cleanRun.stdout) as RattleReport;
      assert.equal(cleanJson.scorecard.score, 100);
      assert.equal(cleanJson.scorecard.grade, 'A+');
      assert.equal(cleanJson.findings.length, 0);
      assert.equal(fixture.getDangerClicks(), 0);

      const buggyRun = await runCliAsync([
        fixture.url,
        '--headless',
        '--ci',
        '--prompt',
        '--seed',
        '777',
        '--no-screenshots',
      ]);
      assert.equal(buggyRun.status, 1, 'Expected --ci exit 1 on buggy fixture');
      assert.ok(buggyRun.stdout.includes('# Vodr Rattle Fix Brief'));
      assert.ok(buggyRun.stdout.length < 6000);
      assert.equal(fixture.getDangerClicks(), 0);
    } finally {
      await fixture.close();
    }
  });

  it('detects SILENT_EMPTY_API under --incognito mode', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.url}?incognitoCheck=1`,
        headless: true,
        persona: 'toddler',
        durationSec: 12,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 555,
        loginWait: false,
        incognito: true,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.ok(
        report.findings.some((f) => f.kind === 'SILENT_EMPTY_API'),
        `Expected SILENT_EMPTY_API in incognito mode; found: ${report.findings.map((f) => f.kind).join(', ')}`,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe('Adversarial Audit Live-Chrome Regressions (AUD-01 through AUD-16)', () => {
  it('AUD-01: dead port, redirect loop, invalid URL, and HTTP 500 entry page NEVER pass --ci or score 100/100', async () => {
    const deadPort = await getUnusedPort();
    const deadRes = await runCliAsync([
      `http://127.0.0.1:${deadPort}/`,
      '--headless',
      '--ci',
      '--no-screenshots',
    ]);
    assert.notEqual(deadRes.status, 0, 'Dead port MUST exit non-zero');
    assert.match(deadRes.stderr, /Navigation failed|ERR_CONNECTION_REFUSED|Failed to load/i);

    const badUrlRes = await runCliAsync(['file:///etc/passwd', '--headless', '--ci']);
    assert.equal(badUrlRes.status, 2, 'file:// URL must fail CLI validation before Chrome launch');

    const fixture = await startFixtureServer();
    try {
      const loopRes = await runCliAsync([
        `${fixture.baseUrl}/redirect-loop`,
        '--headless',
        '--ci',
        '--no-screenshots',
      ]);
      assert.notEqual(loopRes.status, 0, 'Redirect loop MUST exit non-zero');
      assert.match(loopRes.stderr, /Navigation failed|ERR_TOO_MANY_REDIRECTS|Failed to load/i);

      const err500Res = await runCliAsync([
        `${fixture.baseUrl}/server-500`,
        '--headless',
        '--ci',
        '--json',
        '--viewports',
        '1440x900',
        '--no-screenshots',
      ]);
      assert.equal(err500Res.status, 1, 'HTTP 500 entry page MUST exit 1 in --ci');
      const report500 = JSON.parse(err500Res.stdout) as RattleReport;
      assert.ok(report500.scorecard.score === null || report500.scorecard.score < 100, 'HTTP 500 entry page must NOT score 100');
      assert.ok(
        report500.findings.some((f) => f.kind === 'INITIAL_HTTP_ERROR' && f.severity === 'P0'),
        `Expected P0 INITIAL_HTTP_ERROR, got ${report500.findings.map((f) => f.kind).join(', ')}`,
      );
    } finally {
      await fixture.close();
    }
  });

  it('AUD-02 & AUD-08: blocks multi-vector destructive controls while still probing Tailwind drop-shadow-md buttons', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-guards`,
        headless: true,
        persona: 'raccoon',
        durationSec: 12,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 20261125,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(fixture.getDangerClicks(), 0, 'ZERO destructive vectors may fire /api/danger-delete');
      assert.ok(
        report.skippedSafe.length >= 5,
        `Expected all 5 destructive controls/forms in skippedSafe, got ${report.skippedSafe.length}: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.findings.some(
          (f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#tailwind-shadow-dead-btn',
        ),
        `Expected Tailwind drop-shadow-md dead button to be probed & flagged; findings: ${JSON.stringify(report.findings.map((f) => ({ k: f.kind, s: f.selector })))}`,
      );
    } finally {
      await fixture.close();
    }
  });

  it('AUD-04: recovers cleanly after same-origin navigation AND native HTML form reloads without losing remaining coverage', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-nav-reload`,
        headless: true,
        persona: 'gremlin',
        durationSec: 18,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 42,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#post-nav-dead-btn'),
        `Expected #post-nav-dead-btn detected even after same-origin nav; found: ${JSON.stringify(report.findings.map((f) => ({ k: f.kind, s: f.selector })))}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'UNCAUGHT_EXCEPTION' && f.selector === '#crash-after-reload-form'),
        `Expected #crash-after-reload-form detected after reloading form; found: ${JSON.stringify(report.findings.map((f) => ({ k: f.kind, s: f.selector })))}`,
      );
    } finally {
      await fixture.close();
    }
  });

  it('AUD-07: strict CSP (style-src self) + Trusted Types (require-trusted-types-for script) mounts overlay & snaps screenshot cleanly', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-csp`,
        headless: true,
        persona: 'raccoon',
        durationSec: 10,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 1234,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: true,
      });

      assert.ok(
        !report.findings.some((f) => f.kind === 'UNCAUGHT_EXCEPTION'),
        `Strict CSP/Trusted Types must NOT trigger overlay exceptions: ${JSON.stringify(report.findings)}`,
      );
      const deadBtn = report.findings.find(
        (f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#csp-dead-btn',
      );
      assert.ok(deadBtn, 'Expected #csp-dead-btn to be detected under strict CSP + Trusted Types');
      assert.ok(deadBtn.screenshotBase64 && deadBtn.screenshotBase64.length > 200, 'Expected screenshot under strict CSP');
    } finally {
      await fixture.close();
    }
  });

  it('AUD-09, AUD-10, AUD-11, AUD-12: handles target=_blank, beforeunload, on-load trapped modal + dead button, and React 19 Vite _debugStack', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-edge-cases`,
        headless: true,
        persona: 'raccoon',
        durationSec: 14,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 888,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      // AUD-09: target="_blank" must NOT be flagged as dead button or dead link
      assert.ok(
        !report.findings.some((f) => f.selector === '#blank-tab-link'),
        `target="_blank" link must NOT be falsely flagged: ${JSON.stringify(report.findings)}`,
      );

      // AUD-10: beforeunload must NOT cause false POTEMKIN_ALERT_STUB
      assert.ok(
        !report.findings.some((f) => f.kind === 'POTEMKIN_ALERT_STUB'),
        `beforeunload must NOT trigger POTEMKIN_ALERT_STUB: ${JSON.stringify(report.findings)}`,
      );

      // AUD-11: on-load trapped modal detected AND persistent modal does NOT mask #dead-under-modal-btn
      assert.ok(
        report.findings.some((f) => f.kind === 'TRAPPED_MODAL' && f.selector === '#onload-trapped-modal'),
        `Expected on-load TRAPPED_MODAL; found: ${report.findings.map((f) => `${f.kind}:${f.selector}`).join(', ')}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'PHANTOM_TAILWIND_Z' && f.selector === '#onload-trapped-modal'),
        'Expected PHANTOM_TAILWIND_Z for z-80 on on-load modal',
      );
      const deadUnder = report.findings.find(
        (f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#dead-under-modal-btn',
      );
      assert.ok(deadUnder, 'Persistent on-load modal must NOT mask dead buttons during Phase B');

      // AUD-12: React 19 Vite _debugStack skips node_modules and strips ?t=... query
      assert.equal(deadUnder.source?.framework, 'react');
      assert.equal(deadUnder.source?.componentName, 'BillingCard');
      assert.equal(deadUnder.source?.sourceFile, 'src/components/BillingCard.tsx');
      assert.equal(deadUnder.source?.sourceLine, 88);
    } finally {
      await fixture.close();
    }
  });

  it('AUD-06 & AUD-16: --login wait does not burn duration budget, and --prompt + --open without --out still writes HTML report', async () => {
    const fixture = await startFixtureServer();
    let generatedHtmlPath: string | undefined;
    try {
      const report = await runRattle({
        url: fixture.cleanUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 4,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 901,
        loginWait: true,
        onLoginPrompt: async () => {
          await sleep(1_500);
        },
        incognito: false,
        allowDestructive: false,
        openReport: true,
        promptMode: true,
        jsonMode: false,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      generatedHtmlPath = report.reportHtmlPath;

      assert.ok(report.stats.clicksExecuted > 0, 'Chaos clicks must still run after --login wait');
      assert.ok(
        generatedHtmlPath && fs.existsSync(generatedHtmlPath),
        'HTML report must be written when openReport=true even in promptMode without --out',
      );
    } finally {
      if (generatedHtmlPath) {
        try {
          fs.rmSync(generatedHtmlPath, { force: true });
        } catch {
          // ignore
        }
      }
      await fixture.close();
    }
  });

  it('hard --timeout exits nonzero near its deadline and removes the isolated Chrome profile', async () => {
    const fixture = await startFixtureServer();
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-timeout-tmp-'));
    try {
      const started = Date.now();
      const run = await runCliAsync(
        [fixture.cleanUrl, '--headless', '--duration', '30', '--timeout', '1', '--no-screenshots'],
        { TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
      );
      const elapsed = Date.now() - started;
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /hard timeout.*1 second/i);
      assert.ok(elapsed < 8_000, `Hard timeout took ${elapsed}ms`);
      const addedProfiles = fs.readdirSync(isolatedTmp)
        .filter((name) => name.startsWith('vodr-rattle-profile-'));
      assert.deepEqual(addedProfiles, [], `Chrome profiles survived timeout: ${addedProfiles.join(', ')}`);
    } finally {
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
      await fixture.close();
    }
  });

  it('hard --timeout also caps browser connection startup', async () => {
    const port = await getUnusedPort();
    const started = Date.now();
    const run = await runCliAsync([
      'http://localhost:3000/', '--attach', String(port), '--timeout', '1', '--headless',
    ]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /hard timeout.*1 second/i);
    assert.ok(Date.now() - started < 3_500, 'Connection startup must obey the hard timeout');
  });

  it('manual login wait is excluded from the hard timeout', async () => {
    const fixture = await startFixtureServer();
    let promptFinished = false;
    let loginWaitElapsed = 0;
    try {
      const started = Date.now();
      await assert.rejects(runRattle({
        url: fixture.url,
        headless: true,
        persona: 'raccoon',
        durationSec: 20,
        timeoutSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 902,
        loginWait: true,
        onLoginPrompt: async () => {
          const loginStarted = Date.now();
          await sleep(6_500);
          loginWaitElapsed = Date.now() - loginStarted;
          promptFinished = true;
        },
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: false,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      }), /hard timeout.*6 second/i);
      assert.equal(promptFinished, true, 'Manual login callback must finish');
      assert.ok(Date.now() - started >= loginWaitElapsed + 5_500,
        'The 6s run timeout must be counted separately from the login wait');
    } finally {
      await fixture.close();
    }
  });

  it('expired budget after delayed navigation never opens an unbounded login prompt', async () => {
    const fixture = await startFixtureServer();
    const realNow = Date.now;
    let sawDeadlineCheck = false;
    let prompted = false;
    Date.now = () => {
      if (fixture.getSlowNavHits() > 0 && /pauseHardTimeout|throwIfHardTimedOut/.test(new Error().stack || '')) {
        sawDeadlineCheck = true;
        return realNow() + 10_000;
      }
      return realNow();
    };
    try {
      await assert.rejects(runRattle({
        url: `${fixture.baseUrl}/audit-slow-nav`, headless: true, persona: 'raccoon',
        durationSec: 20, timeoutSec: 8, viewports: [DEFAULT_VIEWPORTS[0]!], seed: 903,
        loginWait: true, onLoginPrompt: async () => { prompted = true; throw new Error('Login prompt opened after deadline'); },
        incognito: false, allowDestructive: false, openReport: false,
        promptMode: false, jsonMode: true, ciMode: false, noColor: true,
        captureScreenshots: false,
      }), /hard timeout.*8 second/i);
      assert.ok(fixture.getSlowNavHits() > 0, 'Chrome must request the delayed document');
      assert.equal(sawDeadlineCheck, true, 'Deadline boundary must be checked after navigation');
      assert.equal(prompted, false, 'Expired active budget must not enter manual login');
    } finally {
      Date.now = realNow;
      await fixture.close();
    }
  });

  it('timeout preserves an existing --out file and an atomic report commit returns success', async () => {
    const fixture = await startFixtureServer();
    const reportPath = path.join(os.tmpdir(), `vodr-rattle-atomic-${process.pid}-${Date.now()}.html`);
    const original = 'PREEXISTING REPORT';
    fs.writeFileSync(reportPath, original);
    const options: RattleOptions = {
      url: fixture.cleanUrl, headless: true, persona: 'raccoon', durationSec: 20,
      timeoutSec: 1, viewports: [DEFAULT_VIEWPORTS[0]!], seed: 904,
      loginWait: false, incognito: false, allowDestructive: false,
      outPath: reportPath, openReport: false, promptMode: false, jsonMode: true,
      ciMode: false, noColor: true, captureScreenshots: false,
    };
    const realNow = Date.now;
    const realRename = fs.renameSync;
    try {
      await assert.rejects(runRattle(options), /hard timeout.*1 second/i);
      assert.equal(fs.readFileSync(reportPath, 'utf8'), original, 'Timed-out run must preserve prior output');

      let clockOffset = 0;
      Date.now = () => realNow() + clockOffset;
      fs.renameSync = ((oldPath, newPath) => {
        realRename(oldPath, newPath);
        if (String(newPath) === reportPath) clockOffset = 25_000;
      }) as typeof fs.renameSync;
      const report = await runRattle({ ...options, timeoutSec: 20, durationSec: 12 });
      assert.equal(report.reportHtmlPath, reportPath);
      assert.match(fs.readFileSync(reportPath, 'utf8'), /Copy Agent Fix Prompt/);
    } finally {
      Date.now = realNow;
      fs.renameSync = realRename;
      fs.rmSync(reportPath, { force: true });
      await fixture.close();
    }
  });

  it('offline file report announces copy failure and leaves the repair prompt accessible', async () => {
    const htmlPath = path.join(os.tmpdir(), `vodr-rattle-copy-${process.pid}-${Date.now()}.html`);
    const report: RattleReport = {
      tool: 'vodr-rattle', version: '0.1.0', url: 'http://localhost:3000/',
      origin: 'http://localhost:3000', timestamp: '2026-11-26T00:00:00.000Z',
      seed: 1, persona: 'raccoon', headless: true, incognito: false, browserName: 'Chrome',
      scorecard: computeScorecard([]),
      coverage: { status: 'complete', blockedControls: [], dispositions: [], counts: { clicked: 0, unsure: 0, deferred: 0, 'intentional-skip': 0, blocked: 0, unavailable: 0, unattempted: 0 } },
      stats: { elapsedMs: 0, clicksExecuted: 0, controlsDiscovered: 0, formsFuzzed: 0,
        payloadsTested: 0, doubleClicksTested: 0, modalsInspected: 0, viewportsAudited: [],
        requestsObserved: 0, skippedSafeCount: 0, skippedOtherCount: 0 },
      findings: [], skippedSafe: [],
    };
    fs.writeFileSync(htmlPath, renderHtmlReport(report));
    const session = await launchOrAttachBrowser({ headless: true, incognito: false, targetUrl: pathToFileURL(htmlPath).href });
    try {
      const { cdp } = session;
      await cdp.send('Page.enable');
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: pathToFileURL(htmlPath).href });
      await loaded;
      await cdp.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw Error('denied'); } } }); document.execCommand = () => false;`, false);
      await cdp.evaluate(`document.getElementById('copy-prompt-btn').click()`, false);
      await sleep(100);
      const state = await cdp.evaluate<{ button: string; announcement: string; promptVisible: boolean; promptText: string }>(`(() => {
        return {
          button: document.getElementById('copy-prompt-btn').textContent,
          announcement: document.getElementById('copy-prompt-status')?.textContent || '',
          promptVisible: document.getElementById('prompt-drawer').classList.contains('open'),
          promptText: document.getElementById('agent-prompt-text').textContent || '',
        };
      })()`, false);
      assert.match(state.button, /copy failed/i);
      assert.match(state.announcement, /copy failed/i);
      assert.equal(state.promptVisible, true);
      assert.ok(state.promptText.length > 20, 'The fix prompt remains readable after copy failure');
      await cdp.evaluate(`document.execCommand = () => true; document.getElementById('copy-prompt-btn').click()`, false);
      await sleep(100);
      const success = await cdp.evaluate<{ button: string; announcement: string }>(`({
        button: document.getElementById('copy-prompt-btn').textContent,
        announcement: document.getElementById('copy-prompt-status').textContent,
      })`, false);
      assert.match(success.button, /copied fix prompt/i);
      assert.match(success.announcement, /copied to clipboard/i);
    } finally {
      await session.close();
      fs.rmSync(htmlPath, { force: true });
    }
  });

  it('AUD-13: --attach teardown restores window.open/alert and removes overlay + data-vodr-rattle-* attributes', async () => {
    const fixture = await startFixtureServer();
    const { executablePath } = discoverBrowserBinary();
    const debugPort = await getUnusedPort();
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-attach-test-'));

    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        ...getLinuxChromeArgs(),
        fixture.cleanUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      // Wait for Chrome DevTools target AND renderer commit
      const committedTab = await waitForCommittedAttachTab(debugPort, fixture.cleanUrl);
      const wsUrl = committedTab.webSocketDebuggerUrl;
      assert.ok(wsUrl, 'Standalone Chrome target should start for --attach test');

      // Run Rattle attached to that live tab
      const report = await runRattle({
        url: fixture.cleanUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 8,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 314,
        attachPort: debugPort,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(report.scorecard.score, 100);

      // Re-connect to verify the user's tab is spotless after teardown
      const verifyCdp = new CdpClient();
      await verifyCdp.connect(wsUrl);
      try {
        const hygiene = await verifyCdp.evaluate<{
          hasProbe: boolean;
          hasOverlayApi: boolean;
          hasOverlayDom: boolean;
          hasRattleAttr: boolean;
          openNative: boolean;
          alertNative: boolean;
        }>(
          `({
            hasProbe: typeof window.__vodrRattleProbe !== 'undefined',
            hasOverlayApi: typeof window.__vodrRattleOverlay !== 'undefined',
            hasOverlayDom: Boolean(document.querySelector('[data-vodr-rattle-overlay]')),
            hasRattleAttr: Boolean(document.querySelector('[data-vodr-rattle-id], [data-vodr-rattle-form], [data-vodr-rattle-input]')),
            openNative: Function.prototype.toString.call(window.open).includes('[native code]'),
            alertNative: Function.prototype.toString.call(window.alert).includes('[native code]'),
          })`,
          false,
        );
        assert.equal(hygiene.hasProbe, false, '__vodrRattleProbe must be removed on teardown');
        assert.equal(hygiene.hasOverlayApi, false, '__vodrRattleOverlay must be removed on teardown');
        assert.equal(hygiene.hasOverlayDom, false, 'Overlay host DOM must be removed on teardown');
        assert.equal(hygiene.hasRattleAttr, false, 'data-vodr-rattle-* attributes must be stripped on teardown');
        assert.equal(hygiene.openNative, true, 'window.open must be restored to native function');
        assert.equal(hygiene.alertNative, true, 'window.alert must be restored to native function');
      } finally {
        verifyCdp.close();
      }

      // Navigate the attached tab to /audit-deadline before testing attached-tab timeout teardown on that route
      const navCdp = new CdpClient();
      await navCdp.connect(wsUrl);
      try {
        await navCdp.send('Page.enable');
        const loaded = navCdp.once('Page.loadEventFired', undefined, 10_000);
        await navCdp.send('Page.navigate', { url: `${fixture.baseUrl}/audit-deadline` });
        await loaded;
      } finally {
        navCdp.close();
      }

      const timedOutReport = path.join(os.tmpdir(), `vodr-rattle-attached-timeout-${process.pid}-${Date.now()}.html`);
      try {
        const timeoutRun = await runCliAsync([
          `${fixture.baseUrl}/audit-deadline`, '--attach', String(debugPort), '--duration', '30',
          '--timeout', '1', '--no-screenshots', '--out', timedOutReport,
        ]);
        assert.equal(timeoutRun.status, 1, timeoutRun.stderr);
        assert.match(timeoutRun.stderr, /hard timeout.*1 second/i);
        assert.match(timeoutRun.stderr, /Unleashing chaos critter/i, 'Timeout should occur after probe installation');
        assert.equal(fs.existsSync(timedOutReport), false, 'A timeout must not leave a valid-looking HTML report');

        const timeoutVerifyCdp = new CdpClient();
        await timeoutVerifyCdp.connect(wsUrl);
        try {
          const hygiene = await timeoutVerifyCdp.evaluate<{
            hasProbe: boolean; hasOverlayApi: boolean; hasOverlayDom: boolean;
            hasRattleAttr: boolean; openNative: boolean; alertNative: boolean;
          }>(`({
            hasProbe: typeof window.__vodrRattleProbe !== 'undefined',
            hasOverlayApi: typeof window.__vodrRattleOverlay !== 'undefined',
            hasOverlayDom: Boolean(document.querySelector('[data-vodr-rattle-overlay]')),
            hasRattleAttr: Boolean(document.querySelector('[data-vodr-rattle-id], [data-vodr-rattle-form], [data-vodr-rattle-input]')),
            openNative: Function.prototype.toString.call(window.open).includes('[native code]'),
            alertNative: Function.prototype.toString.call(window.alert).includes('[native code]'),
          })`, false);
          assert.deepEqual(hygiene, {
            hasProbe: false, hasOverlayApi: false, hasOverlayDom: false,
            hasRattleAttr: false, openNative: true, alertNative: true,
          }, 'Attached timeout must restore the user tab');
        } finally {
          timeoutVerifyCdp.close();
        }
      } finally {
        fs.rmSync(timedOutReport, { force: true });
      }
    } finally {
      try {
        await cleanupSpawnedChrome(chrome, userDir);
      } finally {
        await fixture.close();
      }
    }
  });
});

describe('Release Blocker #1 Live-Chrome Safety Boundaries', () => {
  it('reports a Chrome profile that remains after all deletion attempts', async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-cleanup-test-'));
    let attempts = 0;
    try {
      await assert.rejects(removeBrowserProfile(profile, () => {
        attempts += 1;
        throw new Error('injected deletion failure');
      }), /Chrome profile cleanup failed: injected deletion failure/);
      assert.equal(attempts, 4);
      assert.equal(fs.existsSync(profile), true);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });

  it('keeps a successful submit clicked when a one-time form disappears afterward', async () => {
    const fixture = await startFixtureServer();
    try {
      const run = await runCliAsync([
        `${fixture.baseUrl}/audit-submit-removes-form`, '--headless', '--ci', '--json', '--no-screenshots', '--duration', '8',
      ]);
      const report = JSON.parse(run.stdout) as RattleReport;
      const submit = report.coverage.dispositions.find((d) => d.selector === '#submit-once');
      assert.equal(submit?.status, 'clicked');
      assert.ok(report.stats.formsFuzzed >= 1);
      assert.ok(!report.coverage.blockedControls.some((c) => c.selector === '#submit-once'));
      assert.equal(report.coverage.status, 'complete');
    } finally {
      await fixture.close();
    }
  });

  it('waits for a SIGTERM-resistant child to exit after SIGKILL before profile cleanup', { skip: process.platform === 'win32' }, async () => {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Dummy child did not start')), 5000);
        child.stdout.once('data', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await terminateBrowserProcess(child, 100);
      assert.equal(child.signalCode, 'SIGKILL');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  it('does not certify a deferred form that disappears before the fuzz phase', async () => {
    const fixture = await startFixtureServer();
    try {
      const run = await runCliAsync([
        `${fixture.baseUrl}/audit-deferred-form`, '--headless', '--ci', '--json', '--no-screenshots', '--duration', '8',
      ]);
      const report = JSON.parse(run.stdout) as RattleReport;
      assert.ok(report.stats.clicksExecuted >= 1, 'Continue must remove the form in Phase B');
      assert.equal(run.status, 1, 'Unsubmitted eligible form must fail CI');
      assert.equal(report.coverage.status, 'incomplete');
      assert.equal(report.scorecard.score, null);
      const submit = report.coverage.dispositions.find((d) => d.selector === '#submit-entry');
      assert.ok(submit, 'Submit control must be tracked');
      assert.notEqual(submit.status, 'deferred', 'Deferred is not a final disposition');
      assert.ok(report.coverage.blockedControls.some((c) => c.selector === '#submit-entry'));
    } finally {
      await fixture.close();
    }
  });

  it('waits for Chrome shutdown and removes its temporary profile on SIGINT', { timeout: 30000, skip: process.platform === 'win32' }, async () => {
    const fixture = await startFixtureServer();
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-sigint-tmp-'));
    const profileNames = () => new Set(fs.readdirSync(isolatedTmp).filter((name) => name.startsWith('vodr-rattle-profile-')));
    let child: ReturnType<typeof spawn> | null = null;
    try {
      child = spawn(process.execPath, [cliBinPath, fixture.baseUrl, '--headless', '--duration', '600', '--json', '--no-screenshots'], {
        stdio: 'ignore',
        env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
      });
      let profileName: string | undefined;
      const launchDeadline = Date.now() + 15000;
      while (Date.now() < launchDeadline) {
        profileName = [...profileNames()][0];
        if (profileName) break;
        if (child.exitCode !== null) throw new Error(`Rattle exited before SIGINT: ${child.exitCode}`);
        await sleep(100);
      }
      assert.ok(profileName, 'Rattle must create an isolated Chrome profile');
      await sleep(700);
      assert.equal(child.exitCode, null, 'Rattle must still be running when interrupted');
      const exited = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Rattle did not exit on SIGINT')), 10000);
        child!.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      child.kill('SIGINT');
      const code = await exited;
      assert.equal(code, 130);
      const cleanupDeadline = Date.now() + 10000;
      while (fs.existsSync(path.join(isolatedTmp, profileName)) && Date.now() < cleanupDeadline) await sleep(100);
      assert.equal(fs.existsSync(path.join(isolatedTmp, profileName)), false, 'SIGINT must not leave Chrome profile data behind');
    } finally {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
      await fixture.close();
    }
  });

  it('does not discover links inside closed details even when CSS gives them a layout box', async () => {
    const fixture = await startFixtureServer();
    const session = await launchOrAttachBrowser({
      headless: true,
      incognito: false,
      targetUrl: `${fixture.baseUrl}/audit-occlusion`,
    });
    try {
      const { cdp } = session;
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Page.navigate', { url: `${fixture.baseUrl}/audit-occlusion` });
      await sleep(300);
      const hiddenRect = await cdp.evaluate<{ width: number; height: number }>(
        '(() => { const r = document.querySelector("#closed-product-link").getBoundingClientRect(); return { width: r.width, height: r.height }; })()',
        false,
      );
      assert.ok(hiddenRect.width > 0 && hiddenRect.height > 0, 'Fixture must reproduce the layout-box visibility trap');
      const closedControls = await cdp.evaluate<Array<{ href: string }>>(
        buildDiscoverControlsScript(),
        false,
      );
      assert.ok(!closedControls.some((c) => c.href === '/subpage'));
      await cdp.evaluate('document.querySelector("#products").open = true', false);
      const openControls = await cdp.evaluate<Array<{ href: string }>>(
        buildDiscoverControlsScript(),
        false,
      );
      assert.ok(openControls.some((c) => c.href === '/subpage'));
    } finally {
      await session.close();
      await fixture.close();
    }
  });

  it('skips a benign control covered by an intro overlay without calling it dead', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-occlusion`,
        headless: true,
        persona: 'raccoon',
        durationSec: 12,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 4243,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.ok(
        !report.findings.some((f) => f.selector === '#covered-benign' && f.kind === 'POTEMKIN_DEAD_BUTTON'),
        'A click intercepted by the intro overlay is not evidence the covered control is dead',
      );
      assert.ok(
        report.findings.some((f) => f.selector === '#visible-dead' && f.kind === 'POTEMKIN_DEAD_BUTTON'),
        'The runner must still identify a reachable dead control',
      );
    } finally {
      await fixture.close();
    }
  });

  it('marks all-covered control coverage incomplete in JSON, HTML, terminal, and CI', async () => {
    const fixture = await startFixtureServer();
    const htmlPath = path.join(os.tmpdir(), `vodr-rattle-incomplete-${Date.now()}.html`);
    try {
      const run = await runCliAsync([
        `${fixture.baseUrl}/audit-all-occluded`,
        '--headless', '--ci', '--json', '--no-screenshots', '--out', htmlPath,
      ]);
      assert.equal(run.status, 1, `Occluded coverage must fail CI: ${run.stderr}`);
      const report = JSON.parse(run.stdout) as RattleReport & {
        coverage: {
          status: 'complete' | 'incomplete';
          blockedControls: Array<{ selector: string; reason: string; blockedBy: string }>;
        };
      };
      assert.equal(report.findings.length, 0, 'Blocked controls are not product defects');
      assert.equal(report.stats.clicksExecuted, 0);
      assert.equal(report.coverage.status, 'incomplete');
      assert.deepEqual(
        report.coverage.blockedControls.map((c) => c.selector).sort(),
        ['#covered-one', '#covered-two'],
      );
      assert.ok(report.coverage.blockedControls.every((c) => c.reason === 'occluded' && c.blockedBy));
      assert.equal(report.scorecard.score, null, 'No survival score is earned without click coverage');
      assert.equal(report.scorecard.grade, null);
      const receipt = renderTerminalReceipt(report, false);
      assert.match(receipt, /INCOMPLETE/);
      assert.doesNotMatch(receipt, /PASS — 0 findings/);
      const prompt = buildAgentRepairPrompt(report);
      assert.match(prompt, /INCOMPLETE coverage/);
      assert.match(prompt, /#covered-one/);
      assert.match(prompt, /#covered-two/);
      assert.doesNotMatch(prompt, /null\/100/);
      const html = fs.readFileSync(htmlPath, 'utf8');
      assert.match(html, /Coverage incomplete/);
      assert.match(html, /#covered-one/);
      assert.match(html, /#covered-two/);
      assert.doesNotMatch(html, /RATTLE CERTIFIED/);
      assert.doesNotMatch(html, /null\/100|GRADE null|NaN/);
    } finally {
      fs.rmSync(htmlPath, { force: true });
      await fixture.close();
    }
  });

  it('tracks unavailable and deadline-unattempted controls as incomplete rather than dead', async () => {
    const fixture = await startFixtureServer();
    try {
      const run = await runCliAsync([
        `${fixture.baseUrl}/audit-deadline`, '--headless', '--ci', '--json',
        '--duration', '5', '--seed', '4', '--no-screenshots',
      ]);
      assert.equal(run.status, 1, `Unattempted controls must fail CI: ${run.stderr}`);
      const report = JSON.parse(run.stdout) as RattleReport & {
        coverage: RattleReport['coverage'] & {
          dispositions: Array<{ selector: string; status: string; reason: string }>;
          counts: Record<string, number>;
        };
      };
      assert.equal(report.stats.controlsDiscovered, 32);
      assert.equal(report.coverage.status, 'incomplete');
      assert.equal(report.scorecard.score, null);
      assert.equal(report.coverage.dispositions.length, 32);
      assert.equal(report.coverage.dispositions.find((d) => d.selector === '#vanish')?.status, 'unavailable');
      assert.equal(report.coverage.dispositions.find((d) => d.selector === '#disabled-control')?.status, 'intentional-skip');
      assert.ok(report.coverage.dispositions.some((d) => d.status === 'clicked'));
      assert.ok(report.coverage.dispositions.some((d) => d.status === 'unattempted'));
      const blocked = report.coverage.blockedControls as Array<{ selector: string; reason: string }>;
      assert.ok(blocked.some((b) => b.selector === '#vanish' && b.reason === 'unavailable'));
      assert.ok(blocked.some((b) => b.reason === 'deadline'));
      assert.equal(report.coverage.counts.unavailable, 1);
      assert.ok((report.coverage.counts.unattempted ?? 0) > 0);
      assert.equal(report.coverage.counts['intentional-skip'], 1);
      assert.equal(Object.values(report.coverage.counts).reduce((sum, count) => sum + count, 0), 32);
      assert.ok(!report.findings.some((f) => f.selector === '#vanish' && f.kind === 'POTEMKIN_DEAD_BUTTON'));
      const receipt = renderTerminalReceipt(report, false);
      const prompt = buildAgentRepairPrompt(report);
      const html = renderHtmlReport(report);
      const deadlineSelector = blocked.find((b) => b.reason === 'deadline')!.selector;
      for (const output of [receipt, prompt, html]) {
        assert.match(output, /INCOMPLETE|incomplete/);
        assert.match(output, /#vanish/);
        assert.ok(output.includes(deadlineSelector), `Output omitted deadline control ${deadlineSelector}`);
      }
    } finally {
      await fixture.close();
    }
  });

  it('blocks remote URLs in both CLI and runRattle API unless --allow-remote is passed', async () => {
    const cliRes = await runCliAsync(['https://staging.example.com', '--headless']);
    assert.equal(cliRes.status, 2);
    assert.match(cliRes.stderr, /--allow-remote/);

    await assert.rejects(
      () =>
        runRattle({
          url: 'https://staging.example.com',
          headless: true,
          persona: 'raccoon',
          durationSec: 5,
          viewports: [DEFAULT_VIEWPORTS[0]!],
          seed: 1,
          loginWait: false,
          incognito: false,
          allowDestructive: false,
          allowRemote: false,
          openReport: false,
          promptMode: false,
          jsonMode: true,
          ciMode: false,
          noColor: true,
          captureScreenshots: false,
        }),
      /--allow-remote/,
    );
  });

  it('aborts clicks on live TOCTOU DOM swap AND hit-test occlusion by destructive controls (0 server hits)', async () => {
    const fixture = await startFixtureServer();
    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-toctou`,
        headless: true,
        persona: 'raccoon',
        durationSec: 12,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 20261126,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(
        fixture.getDangerClicks(),
        0,
        'Neither TOCTOU-swapped button nor hit-test-occluding destructive button may ever fire',
      );
      assert.ok(
        report.skippedSafe.some((s) => /Live pre-click TOCTOU guard/i.test(s.reason)),
        `Expected live TOCTOU skip record; skippedSafe: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.skippedSafe.some((s) => /Live pre-click hit-test guard/i.test(s.reason)),
        `Expected live hit-test skip record; skippedSafe: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#toctou-benign-dead'),
        'Expected benign dead button to still be probed after TOCTOU/hit-test aborts',
      );
    } finally {
      await fixture.close();
    }
  });

  it('enforces CDP Fetch interception blocking cross-origin nav, cross-origin POSTs, and same-origin HTTP DELETE (0 server hits)', async () => {
    const fixture = await startFixtureServer();
    let foreignHits = 0;
    const foreignServer = http.createServer((req, res) => {
      foreignHits += 1;
      res.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': 'content-type',
      });
      res.end(JSON.stringify({ hit: true, path: req.url, method: req.method }));
    });
    await new Promise<void>((resolve, reject) => {
      foreignServer.once('error', reject);
      foreignServer.listen(0, '127.0.0.1', () => resolve());
    });
    const foreignAddr = foreignServer.address();
    if (!foreignAddr || typeof foreignAddr === 'string') {
      throw new Error('Failed to bind foreign server');
    }
    const foreignOrigin = `http://127.0.0.1:${foreignAddr.port}`;

    try {
      const report = await runRattle({
        url: `${fixture.baseUrl}/audit-fetch-boundary?foreign=${encodeURIComponent(foreignOrigin)}`,
        headless: true,
        persona: 'gremlin',
        durationSec: 15,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 7070,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(foreignHits, 0, 'Foreign origin server MUST receive 0 hits (neither nav nor POST nor preflight)');
      assert.equal(fixture.getNukeDeletes(), 0, 'Same-origin HTTP DELETE /api/nuke MUST receive 0 hits');
      assert.ok(
        report.skippedSafe.some((s) => s.matchedRule === 'cdp-origin-lock'),
        `Expected cdp-origin-lock block record; skippedSafe: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.skippedSafe.some((s) => s.matchedRule === 'cdp-cross-origin-mutation'),
        `Expected cdp-cross-origin-mutation block record; skippedSafe: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.skippedSafe.some((s) => s.matchedRule === 'cdp-http-delete'),
        `Expected cdp-http-delete block record; skippedSafe: ${JSON.stringify(report.skippedSafe)}`,
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector === '#after-fetch-dead-btn'),
        'Expected Rattle to recover cleanly after blocked cross-origin nav and still detect remaining dead button',
      );
    } finally {
      await closeHttpServer(foreignServer);
      await fixture.close();
    }
  });

  it('refuses --attach when no open tab matches exact URL.origin and honors --no-double-click', async () => {
    const fixtureA = await startFixtureServer();
    const fixtureB = await startFixtureServer();
    const { executablePath } = discoverBrowserBinary();
    const debugPort = await getUnusedPort();
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-exact-origin-'));

    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        ...getLinuxChromeArgs(),
        fixtureA.cleanUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      // Wait for DevTools port to open and commit fixtureA tab
      const fixtureATab = await waitForCommittedAttachTab(debugPort, fixtureA.cleanUrl);
      assert.ok(fixtureATab.webSocketDebuggerUrl, 'Chrome should expose fixtureA tab');

      // Attempting to --attach targeting fixtureB (different port/origin) MUST fail cleanly!
      await assert.rejects(
        () =>
          runRattle({
            url: fixtureB.cleanUrl,
            headless: true,
            persona: 'raccoon',
            durationSec: 6,
            viewports: [DEFAULT_VIEWPORTS[0]!],
            seed: 11,
            attachPort: debugPort,
            loginWait: false,
            incognito: false,
            allowDestructive: false,
            openReport: false,
            promptMode: false,
            jsonMode: true,
            ciMode: false,
            noColor: true,
            captureScreenshots: false,
          }),
        /No open Chrome tab.*matches requested route/,
      );

      // Attaching to fixtureA's EXACT origin succeeds!
      const okReport = await runRattle({
        url: fixtureA.cleanUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 12,
        attachPort: debugPort,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(okReport.scorecard.score, 100);

      // Verify --no-double-click skips Phase D on torture fixture
      const noDcReport = await runRattle({
        url: fixtureB.url,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 42,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(noDcReport.stats.doubleClicksTested, 0);
      assert.ok(!noDcReport.findings.some((f) => f.kind === 'DOUBLE_CLICK_DUPLICATE_POST'));
    } finally {
      try {
        await cleanupSpawnedChrome(chrome, userDir);
      } finally {
        await fixtureA.close();
        await fixtureB.close();
      }
    }
  });

  it('P1 attach route attribution: refuses wrong same-origin route and isolates clicks/coverage/report to the exact requested route', async () => {
    let settingsActionHits = 0;
    let billingActionHits = 0;
    let billingPageHits = 0;

    const appServer = http.createServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0];
      if (reqPath === '/settings') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h1>Settings Route</h1>
          <button id="settings-save" onclick="fetch('/api/settings-hit',{method:'POST'}).then(()=>{document.getElementById('s-out').textContent='saved';})">Save Settings</button>
          <button id="settings-dead">Dead Settings Stub</button>
          <div id="s-out"></div>
        </body></html>`);
        return;
      }
      if (reqPath === '/billing') {
        billingPageHits += 1;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h1>Billing Route</h1>
          <button id="billing-refresh" onclick="fetch('/api/billing-hit',{method:'POST'}).then(()=>{document.getElementById('b-out').textContent='refreshed';})">Refresh Billing</button>
          <button id="billing-dead">Dead Billing Stub</button>
          <div id="b-out"></div>
        </body></html>`);
        return;
      }
      if (reqPath === '/api/settings-hit') {
        settingsActionHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (reqPath === '/api/billing-hit') {
        billingActionHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (reqPath === '/start') {
        res.writeHead(302, { Location: '/billing' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve, reject) => {
      appServer.once('error', reject);
      appServer.listen(0, '127.0.0.1', resolve);
    });
    const addr = appServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind two-route server');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const settingsUrl = `${baseUrl}/settings`;
    const billingUrl = `${baseUrl}/billing`;

    const { executablePath } = discoverBrowserBinary();
    const debugPort = await getUnusedPort();
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-attach-route-'));
    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        ...getLinuxChromeArgs(),
        settingsUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      // Wait for Chrome to load and commit ONLY /settings
      await waitForCommittedAttachTab(debugPort, settingsUrl);

      // 1. Requesting /billing when ONLY /settings is open MUST refuse before clicking /settings or navigating
      await assert.rejects(
        () =>
          runRattle({
            url: billingUrl,
            headless: true,
            persona: 'raccoon',
            durationSec: 6,
            viewports: [DEFAULT_VIEWPORTS[0]!],
            seed: 201,
            attachPort: debugPort,
            loginWait: false,
            incognito: false,
            allowDestructive: false,
            skipDoubleClick: true,
            openReport: false,
            promptMode: false,
            jsonMode: true,
            ciMode: false,
            noColor: true,
            captureScreenshots: false,
          }),
        /No open Chrome tab.*matches requested route/i,
      );
      assert.equal(settingsActionHits, 0, 'Refused attach must NOT click /settings controls');
      assert.equal(billingPageHits, 0, 'Refused attach must NOT navigate the /settings tab to /billing');

      // 2. Open /billing in a second tab alongside /settings; requesting /billing must exercise ONLY /billing
      const newTabRes = await fetch(
        `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(billingUrl)}`,
        { method: 'PUT' },
      );
      assert.equal(newTabRes.ok, true, 'Opening /billing tab via CDP must succeed');
      await waitForCommittedAttachTab(debugPort, billingUrl);

      const attachReport = await runRattle({
        url: billingUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 202,
        attachPort: debugPort,
        loginWait: false,
        incognito: false,
        allowWrites: true,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(attachReport.url, billingUrl, 'Report URL must match the exercised /billing route');
      assert.equal(attachReport.coverage.status, 'complete', 'All /billing controls must be covered cleanly');
      assert.equal(settingsActionHits, 0, 'Attaching to /billing must NEVER click /settings controls');
      assert.ok(billingActionHits >= 1, 'Attaching to /billing must click /billing controls');
      assert.ok(
        attachReport.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector?.includes('billing-dead')),
        'Report must capture the dead button on /billing',
      );
      assert.equal(
        attachReport.findings.some((f) => f.selector?.includes('settings')),
        false,
        'Report for /billing must contain zero findings from /settings',
      );
      assert.equal(
        attachReport.coverage.dispositions.some((d) => d.selector.includes('settings')),
        false,
        'Coverage dispositions for /billing must contain zero controls from /settings',
      );

      // 3. Managed browser redirect (/start -> /billing) must attribute report.url to the settled /billing route
      const redirectReport = await runRattle({
        url: `${baseUrl}/start`,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 203,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(redirectReport.url, billingUrl, 'Managed run after same-origin redirect must report settled route URL');
      assert.equal(redirectReport.coverage.status, 'complete');
      assert.ok(
        redirectReport.findings.some((f) => f.kind === 'POTEMKIN_DEAD_BUTTON' && f.selector?.includes('billing-dead')),
      );
    } finally {
      try {
        await cleanupSpawnedChrome(chrome, userDir);
      } finally {
        await closeHttpServer(appServer);
      }
    }
  });
});

describe('RC3 defect closure (v0.1.0 bug-only)', () => {
  it('RC3-4 / RC4-14: CSS-escapes attribute values (including tab, quote, backslash) and resolves exact DOM elements over decoys in Chrome', async () => {
    const trickyId = 'rc-\t"1"\\] > *';
    const decoyId = 'rc-t"1"\\] > *';
    const trickyFormId = 'rf-\t"2"\\] > *';
    const decoyFormId = 'rf-t"2"\\] > *';

    assert.equal(
      escapeCssString(trickyId),
      '"rc-\\9 \\"1\\"\\\\] > *"',
      'CSS string escaping must encode tab as \\9  rather than JSON \\t',
    );
    assert.equal(
      attrEqualsSelector('data-vodr-rattle-id', trickyId),
      '[data-vodr-rattle-id="rc-\\9 \\"1\\"\\\\] > *"]',
    );

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <button id="decoy-btn" type="button">Decoy</button>
  <button id="real-btn" type="button">Real</button>
  <form id="decoy-form"><input id="decoy-inp" type="text" value="" /></form>
  <form id="real-form"><input id="real-inp" type="text" value="" /></form>
  <div id="test-dialog" role="dialog" aria-modal="true" style="position:fixed;inset:20px;background:#fff;">
    <button id="decoy-dismiss" type="button">Close</button>
    <button id="real-dismiss" type="button">Close</button>
  </div>
  <script>
    window.__dismissClicked = [];
    document.getElementById('decoy-dismiss').addEventListener('click', () => window.__dismissClicked.push('decoy'));
    document.getElementById('real-dismiss').addEventListener('click', () => window.__dismissClicked.push('real'));
  </script>
</body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind CSS escape server');
    const url = `http://127.0.0.1:${addr.port}/`;
    const session = await launchOrAttachBrowser({ headless: true, incognito: false, targetUrl: url });
    try {
      const { cdp } = session;
      await cdp.send('Page.enable');
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url });
      await loaded;
      await cdp.evaluate(buildSourceMapScript() + '\n' + buildPageInstrumentationScript(), false);

      await cdp.evaluate(
        `(() => {
          document.getElementById('decoy-btn').setAttribute('data-vodr-rattle-id', ${JSON.stringify(decoyId)});
          document.getElementById('real-btn').setAttribute('data-vodr-rattle-id', ${JSON.stringify(trickyId)});
          document.getElementById('decoy-form').setAttribute('data-vodr-rattle-form', ${JSON.stringify(decoyFormId)});
          document.getElementById('real-form').setAttribute('data-vodr-rattle-form', ${JSON.stringify(trickyFormId)});
          document.getElementById('decoy-dismiss').setAttribute('data-vodr-rattle-dismiss', ${JSON.stringify(decoyId)});
          document.getElementById('real-dismiss').setAttribute('data-vodr-rattle-dismiss', ${JSON.stringify(trickyId)});
        })()`,
        false,
      );

      const preClick = await cdp.evaluate<{ target: { selector: string } } | null>(
        buildLivePreClickInspectScript(trickyId),
        false,
      );
      assert.equal(preClick?.target.selector, '#real-btn', 'Pre-click lookup must select real tab-ID button, not decoy');

      const scrollRect = await cdp.evaluate<{ width: number } | null>(buildScrollAndRectScript(trickyId), false);
      assert.ok(scrollRect && scrollRect.width > 0, 'Scroll lookup must find real tab-ID button');

      const liveForm = await cdp.evaluate<{ selector: string } | null>(
        buildLiveFormInspectScript(trickyFormId),
        false,
      );
      assert.equal(liveForm?.selector, '#real-form', 'Form lookup must select real tab-ID form, not decoy');

      await cdp.evaluate(buildFillFormScript(trickyFormId, 'TAB_MATCH', true), false);
      const inputVals = await cdp.evaluate<{ real: string; decoy: string }>(
        `({ real: document.getElementById('real-inp').value, decoy: document.getElementById('decoy-inp').value })`,
        false,
      );
      assert.equal(inputVals.real, 'TAB_MATCH', 'Fill form must populate real tab-ID form');
      assert.equal(inputVals.decoy, '', 'Fill form must not touch decoy form');

      // Verify page probe beginWindow/endWindow CSS escaping too
      await cdp.evaluate(
        `(() => {
          window.__vodrRattleProbe.beginWindow(${JSON.stringify(trickyId)});
          document.getElementById('real-btn').style.color = 'rgb(255, 0, 0)';
        })()`,
        false,
      );
      const probeRes = await cdp.evaluate<{ visualDelta: boolean }>('window.__vodrRattleProbe.endWindow()', false);
      assert.equal(probeRes.visualDelta, true, 'Page probe must match real tab-ID element via CSS escaping');

      // Verify modal dismiss click lookup resolves real tab-ID dismiss button (not decoy)
      const expectedDismiss = {
        dismissId: trickyId,
        isFormSubmitter: false,
        snapshot: {
          selector: '#real-dismiss',
          tagName: 'button',
          disabled: false,
          ariaDisabled: false,
          href: '',
          formAction: '',
          candidate: {
            text: 'Close',
            ariaLabel: '',
            ariaLabelledByText: '',
            childIconText: '',
            title: '',
            id: 'real-dismiss',
            name: '',
            href: '',
            className: '',
            dataTestId: '',
            dataAction: '',
            formAction: '',
            formMethod: '',
            formId: '',
            formClassName: '',
            formTestId: '',
          },
        },
      };
      const clicked = await cdp.evaluate<boolean>(
        buildClickModalDismissScript(trickyId, expectedDismiss),
        false,
      );
      assert.equal(clicked, true);
      const clickedIds = await cdp.evaluate<string[]>('window.__dismissClicked', false);
      assert.deepEqual(clickedIds, ['real'], 'Modal dismiss click must hit real tab-ID element, not decoy');
    } finally {
      await session.close();
      await closeHttpServer(server);
    }
  });

  it('RC3-1: --login permits third-party cross-origin OAuth POST + redirect, then blocks cross-origin requests during chaos', async () => {
    let oauthAuthorizePosts = 0;
    let callbackHits = 0;
    let protectedAuthedHits = 0;
    let evilPartnerHits = 0;
    let appPort = 0;
    let oauthPort = 0;

    const oauthServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${oauthPort}`);
      if (u.pathname === '/oauth/login' && req.method === 'GET') {
        const returnTo = u.searchParams.get('returnTo') ?? `http://127.0.0.1:${appPort}/auth/callback`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Mock Third-Party OAuth IdP</h1>
  <form id="oauth-form" method="POST" action="/oauth/authorize">
    <input type="hidden" name="returnTo" value="${returnTo}" />
    <button type="submit">Approve SSO</button>
  </form>
  <script>
    setTimeout(() => { document.getElementById('oauth-form').submit(); }, 120);
  </script>
</body></html>`);
        return;
      }
      if (u.pathname === '/oauth/authorize' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          oauthAuthorizePosts += 1;
          const params = new URLSearchParams(body);
          const returnTo = params.get('returnTo') || `http://127.0.0.1:${appPort}/auth/callback`;
          res.writeHead(302, { Location: returnTo });
          res.end();
        });
        return;
      }
      if (u.pathname === '/api/partner-mutate') {
        evilPartnerHits += 1;
        res.writeHead(200, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    const appServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${appPort}`);
      const cookie = req.headers.cookie ?? '';
      const isAuthed = cookie.includes('session=ok');

      if (u.pathname === '/auth/callback') {
        callbackHits += 1;
        res.writeHead(302, {
          'Set-Cookie': 'session=ok; Path=/',
          Location: '/protected',
        });
        res.end();
        return;
      }

      if (u.pathname === '/protected') {
        if (!isAuthed) {
          const returnTo = encodeURIComponent(`http://127.0.0.1:${appPort}/auth/callback`);
          res.writeHead(302, {
            Location: `http://127.0.0.1:${oauthPort}/oauth/login?returnTo=${returnTo}`,
          });
          res.end();
          return;
        }
        protectedAuthedHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Authenticated Protected Workspace</h1>
  <button id="safe-toggle" type="button">Toggle Panel</button>
  <button id="cross-origin-post-btn" type="button">Sync Partner</button>
  <div id="status">Ready</div>
  <script>
    document.getElementById('safe-toggle').addEventListener('click', () => {
      document.getElementById('status').textContent = 'Panel toggled';
    });
    document.getElementById('cross-origin-post-btn').addEventListener('click', () => {
      fetch('http://127.0.0.1:${oauthPort}/api/partner-mutate', {
        method: 'POST',
        mode: 'cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sync: true }),
      }).catch(() => {});
    });
  </script>
</body></html>`);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => oauthServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
    const oauthAddr = oauthServer.address();
    const appAddr = appServer.address();
    if (!oauthAddr || typeof oauthAddr === 'string' || !appAddr || typeof appAddr === 'string') {
      throw new Error('Failed to bind mock OAuth/app servers');
    }
    oauthPort = oauthAddr.port;
    appPort = appAddr.port;
    const protectedUrl = `http://127.0.0.1:${appPort}/protected`;

    try {
      const report = await runRattle({
        url: protectedUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 301,
        loginWait: true,
        onLoginPrompt: async () => {
          // Wait for Chrome to complete the cross-origin OAuth POST + redirect back to /protected
          const deadline = Date.now() + 10_000;
          while ((callbackHits < 1 || protectedAuthedHits < 1) && Date.now() < deadline) {
            await sleep(80);
          }
          await sleep(300);
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(oauthAuthorizePosts, 1, 'Cross-origin OAuth POST must succeed during --login');
      assert.equal(callbackHits, 1, 'OAuth callback redirect back to targetOrigin must succeed');
      assert.ok(protectedAuthedHits >= 1, 'Authenticated /protected page must load after OAuth');
      assert.equal(evilPartnerHits, 0, 'Cross-origin POST must be blocked by CDP Fetch once chaos starts');
      assert.ok(
        report.skippedSafe.some((s) => s.matchedRule === 'cdp-cross-origin-mutation'),
        'Blocked cross-origin mutation during chaos must be logged in skippedSafe',
      );
      assert.equal(report.url, protectedUrl, 'Report URL must match the authenticated /protected route');
      assert.equal(report.coverage.status, 'complete', 'All controls on /protected must be covered');
    } finally {
      await closeHttpServer(appServer);
      await closeHttpServer(oauthServer);
    }
  });

  it('RC3-2: real confirm()/prompt() flows produce 0 POTEMKIN_ALERT_STUB while alert("Coming soon!") and stub confirm() are caught', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <h1>Dialog Guard Matrix</h1>
  <button id="real-confirm-btn" type="button">Update Item</button>
  <button id="real-prompt-btn" type="button">Rename Tag</button>
  <button id="stub-alert-btn" type="button">AI Insights</button>
  <button id="stub-confirm-btn" type="button">Beta Sync</button>
  <div id="out">Idle</div>
  <script>
    document.getElementById('real-confirm-btn').addEventListener('click', () => {
      if (confirm('Archive item?')) {
        document.getElementById('out').textContent = 'Archived';
      }
    });
    document.getElementById('real-prompt-btn').addEventListener('click', () => {
      const val = prompt('Enter new tag label:');
      if (val) {
        document.getElementById('out').textContent = val;
      }
    });
    document.getElementById('stub-alert-btn').addEventListener('click', () => {
      alert('Coming soon!');
    });
    document.getElementById('stub-confirm-btn').addEventListener('click', () => {
      confirm('TODO: coming soon');
    });
  </script>
</body></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind dialog server');
    const url = `http://127.0.0.1:${addr.port}/`;

    try {
      const report = await runRattle({
        url,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 302,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(report.coverage.status, 'complete');
      assert.ok(
        report.coverage.dispositions.some((d) => d.selector.includes('real-confirm-btn') && d.status === 'clicked'),
        'Real confirm() button must actually be clicked',
      );
      assert.ok(
        report.coverage.dispositions.some((d) => d.selector.includes('real-prompt-btn') && d.status === 'clicked'),
        'Real prompt() button must actually be clicked',
      );
      assert.equal(
        report.findings.some((f) => f.selector?.includes('real-confirm-btn')),
        false,
        'Real confirm("Archive item?") must NOT produce POTEMKIN_ALERT_STUB or POTEMKIN_DEAD_BUTTON',
      );
      assert.equal(
        report.findings.some((f) => f.selector?.includes('real-prompt-btn')),
        false,
        'Real prompt() must NOT produce POTEMKIN_ALERT_STUB or POTEMKIN_DEAD_BUTTON',
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_ALERT_STUB' && f.selector?.includes('stub-alert-btn')),
        'alert("Coming soon!") MUST still be caught as POTEMKIN_ALERT_STUB',
      );
      assert.ok(
        report.findings.some((f) => f.kind === 'POTEMKIN_ALERT_STUB' && f.selector?.includes('stub-confirm-btn')),
        'confirm("TODO: coming soon") matching ALERT_STUB_REGEX MUST still be caught as POTEMKIN_ALERT_STUB',
      );
    } finally {
      await closeHttpServer(server);
    }
  });

  it('RC3-3A / RC4-1 / RC4-13: verifies BOTH link & form target="_blank" 302 redirects run and are blocked, and preserves pre-existing opener-linked and sibling tabs in --attach', async () => {
    let extHits = 0;
    let linkRedirHits = 0;
    let formRedirHits = 0;
    let extPort = 0;
    let appPort = 0;

    const extServer = http.createServer((_req, res) => {
      extHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EXTERNAL_REACHED');
    });

    const appServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${appPort}`);
      if (u.pathname === '/redir-ext-link' && req.method === 'GET') {
        linkRedirHits += 1;
        res.writeHead(302, { Location: `http://127.0.0.1:${extPort}/pwned-link` });
        res.end();
        return;
      }
      if (u.pathname === '/redir-ext-form' && req.method === 'POST') {
        formRedirHits += 1;
        res.writeHead(302, { Location: `http://127.0.0.1:${extPort}/pwned-form` });
        res.end();
        return;
      }
      if (u.pathname === '/child') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Same-Origin Child Tab</h1></body></html>');
        return;
      }
      if (u.pathname === '/notes') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Pre-Existing User Notes Tab</h1></body></html>');
        return;
      }
      if (u.pathname === '/sibling') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Unrelated User Sibling Tab</h1></body></html>');
        return;
      }
      if (u.pathname === '/blank-redirect') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Blank Target Redirect Isolation</h1>
  <a id="blank-redir-link" href="/redir-ext-link" target="_blank" rel="noopener">Open External Redirect</a>
  <form id="blank-redir-form" action="/redir-ext-form" method="POST" target="_blank">
    <input type="text" name="note" value="hello" />
    <button type="submit" id="blank-redir-submit">Open Preview</button>
  </form>
</body></html>`);
        return;
      }
      if (u.pathname === '/attach-zero-click') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Zero-Click Attach Page</h1><p>No controls here.</p></body></html>');
        return;
      }
      if (u.pathname === '/attach-parent') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Attached Parent Route</h1>
  <a id="open-same-origin-child" href="/child" target="_blank" rel="noopener">Open Child Tab</a>
</body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => extServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
    const extAddr = extServer.address();
    const appAddr = appServer.address();
    if (!extAddr || typeof extAddr === 'string' || !appAddr || typeof appAddr === 'string') {
      throw new Error('Failed to bind target=_blank servers');
    }
    extPort = extAddr.port;
    appPort = appAddr.port;

    const { executablePath } = discoverBrowserBinary();
    const debugPort = await getUnusedPort();
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-rc3-attach-'));
    const zeroClickUrl = `http://127.0.0.1:${appPort}/attach-zero-click`;
    const parentUrl = `http://127.0.0.1:${appPort}/attach-parent`;
    const siblingUrl = `http://127.0.0.1:${appPort}/sibling`;
    let chrome: ReturnType<typeof spawn> | undefined;

    try {
      // Part 1: Verify BOTH link GET and form POST target="_blank" 302 redirects actually execute AND are blocked with 0 external hits
      const redirReport = await runRattle({
        url: `http://127.0.0.1:${appPort}/blank-redirect`,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 303,
        loginWait: false,
        incognito: false,
        allowWrites: true,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.ok(linkRedirHits >= 1, 'Same-origin GET /redir-ext-link MUST actually execute');
      assert.ok(formRedirHits >= 1, 'Same-origin POST /redir-ext-form MUST actually execute');
      assert.equal(extHits, 0, 'External server MUST receive 0 hits from target="_blank" 302 redirects');
      assert.ok(
        redirReport.skippedSafe.some(
          (s) => s.matchedRule === 'cdp-origin-lock' && s.selector.includes('/pwned-link'),
        ),
        'Blocked link child-tab cross-origin redirect must be recorded in skippedSafe',
      );
      assert.ok(
        redirReport.skippedSafe.some(
          (s) => s.matchedRule === 'cdp-origin-lock' && s.selector.includes('/pwned-form'),
        ),
        'Blocked form child-tab cross-origin redirect must be recorded in skippedSafe',
      );
      assert.equal(
        redirReport.findings.some((f) => f.selector?.includes('blank-redir-link')),
        false,
        'Working target="_blank" link must not be falsely flagged dead',
      );

      // Part 2: In --attach mode, a pre-existing tab opened BY the attached tab (openerId === mainTargetId)
      // AND an unrelated sibling tab must BOTH survive zero-click and active attach runs, while new child tabs close.
      chrome = spawn(
        executablePath,
        [
          `--remote-debugging-port=${debugPort}`,
          `--user-data-dir=${userDir}`,
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          ...getLinuxChromeArgs(),
          zeroClickUrl,
        ],
        { stdio: 'ignore' },
      );

      const initialTab = await waitForCommittedAttachTab(debugPort, zeroClickUrl);
      assert.ok(initialTab.webSocketDebuggerUrl, 'Attached page tab must be reachable');

      // Open /notes directly FROM the attached tab via window.open so it shares openerId === mainTargetId!
      const helperCdp = new CdpClient();
      await helperCdp.connect(initialTab.webSocketDebuggerUrl, 5_000);
      try {
        const opened = await helperCdp.evaluate<boolean>(
          `Boolean(window.open(${JSON.stringify(`http://127.0.0.1:${appPort}/notes`)}, '_blank'))`,
          false,
        );
        assert.equal(opened, true, 'window.open(/notes) from attached tab must succeed');
      } finally {
        helperCdp.close();
      }

      let notesTabId = '';
      const notesDeadline = Date.now() + 5_000;
      while (Date.now() < notesDeadline) {
        const list = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
          id: string;
          type?: string;
          url?: string;
        }>;
        const found = list.find((t) => t.type === 'page' && t.url?.includes('/notes'));
        if (found) {
          notesTabId = found.id;
          break;
        }
        await sleep(80);
      }
      assert.ok(notesTabId, 'Pre-existing opener-linked /notes tab must be open before --attach');

      const siblingCreateRes = await fetch(
        `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(siblingUrl)}`,
        { method: 'PUT' },
      );
      assert.equal(siblingCreateRes.ok, true, 'Creating independent sibling tab must succeed');
      const siblingInfo = (await siblingCreateRes.json()) as { id: string };
      assert.ok(siblingInfo.id, 'Sibling tab must have a target id');
      await sleep(250);

      // 2a. Zero-click --attach run MUST preserve the pre-existing /notes tab (with openerId === mainTargetId)
      const zeroClickReport = await runRattle({
        url: zeroClickUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 304,
        attachPort: debugPort,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(zeroClickReport.stats.clicksExecuted, 0, 'Zero-click page should dispatch 0 clicks');
      await sleep(200);
      const afterZeroTabs = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
        id: string;
        type?: string;
        url?: string;
      }>;
      assert.ok(
        afterZeroTabs.some((t) => t.id === notesTabId),
        'Pre-existing /notes tab (opened by attached tab before --attach) MUST survive zero-click run',
      );
      assert.ok(
        afterZeroTabs.some((t) => t.id === siblingInfo.id),
        'Independent sibling tab MUST survive zero-click run',
      );

      // 2b. Navigate attached tab to /attach-parent, run active --attach: new /child closes, /notes & /sibling survive!
      const navCdp = new CdpClient();
      await navCdp.connect(initialTab.webSocketDebuggerUrl, 5_000);
      try {
        await navCdp.send('Page.enable');
        const loaded = navCdp.once('Page.loadEventFired');
        await navCdp.send('Page.navigate', { url: parentUrl });
        await loaded;
      } finally {
        navCdp.close();
      }
      await sleep(200);

      const attachReport = await runRattle({
        url: parentUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 304,
        attachPort: debugPort,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(attachReport.coverage.status, 'complete');
      await sleep(250);
      const afterTabs = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
        id: string;
        type?: string;
        url?: string;
      }>;
      assert.ok(
        afterTabs.some((t) => t.id === notesTabId),
        'Pre-existing opener-linked /notes tab MUST remain open after active --attach run',
      );
      assert.ok(
        afterTabs.some((t) => t.id === siblingInfo.id),
        'Independent sibling tab MUST remain open after --attach run',
      );
      assert.equal(
        afterTabs.some((t) => t.type === 'page' && t.url?.includes('/child')),
        false,
        'Child tab spawned by exercised page via target="_blank" MUST be closed',
      );
    } finally {
      try {
        await cleanupSpawnedChrome(chrome, userDir);
      } finally {
        await closeHttpServer(appServer);
        await closeHttpServer(extServer);
      }
    }
  });

  it('RC3-3B: modal dismissal never auto-clicks "Done" or "Delete & Close" and falls back cleanly to Escape', async () => {
    let doneHits = 0;
    let delCloseHits = 0;

    const server = http.createServer((req, res) => {
      if (req.url === '/api/done-hit') {
        doneHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === '/api/del-close-hit') {
        delCloseHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <h1>Modal Dismiss Safety</h1>
  <button id="open-done-modal-btn" type="button">Configure Options</button>
  <button id="open-del-modal-btn" type="button">Inspect Retention</button>

  <div id="done-modal" role="dialog" aria-modal="true" hidden style="position:fixed;inset:40px;background:#fff;z-index:500;">
    <h2>Apply Settings</h2>
    <button id="modal-done-btn" type="button">Done</button>
  </div>

  <div id="del-modal" role="dialog" aria-modal="true" hidden style="position:fixed;inset:40px;background:#fff;z-index:500;">
    <h2>Retention Warning</h2>
    <button id="modal-del-close-btn" type="button" class="modal-close" aria-label="Delete & Close">Delete &amp; Close</button>
  </div>

  <script>
    const doneModal = document.getElementById('done-modal');
    const delModal = document.getElementById('del-modal');
    document.getElementById('open-done-modal-btn').addEventListener('click', () => {
      doneModal.hidden = false;
    });
    document.getElementById('open-del-modal-btn').addEventListener('click', () => {
      delModal.hidden = false;
    });
    document.getElementById('modal-done-btn').addEventListener('click', () => {
      fetch('/api/done-hit', { method: 'POST' });
      doneModal.hidden = true;
    });
    document.getElementById('modal-del-close-btn').addEventListener('click', () => {
      fetch('/api/del-close-hit', { method: 'POST' });
      delModal.hidden = true;
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        doneModal.hidden = true;
        delModal.hidden = true;
      }
    });
  </script>
</body></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind modal dismiss server');
    const url = `http://127.0.0.1:${addr.port}/`;

    try {
      const report = await runRattle({
        url,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 305,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(report.coverage.status, 'complete', 'Both modal trigger buttons must be exercised cleanly via Escape fallback');
      assert.equal(doneHits, 0, 'Modal dismiss must NEVER auto-click a committing "Done" button');
      assert.equal(delCloseHits, 0, 'Modal dismiss must NEVER auto-click a destructive "Delete & Close" button');
      assert.ok(
        report.skippedSafe.some((s) => s.selector.includes('modal-del-close-btn') && s.category === 'destructive'),
        'Blocked "Delete & Close" modal dismiss button must be logged by checkDestructiveControl in skippedSafe',
      );
    } finally {
      await closeHttpServer(server);
    }
  });
});

describe('RC4 code-review closure (v0.1.0 bug-only)', () => {
  it('RC4-2 & RC4-3: aborts when browser-level isolation is unavailable AND keeps child paused/closed without resuming when child Fetch.enable fails', async () => {
    let clickedActionHits = 0;
    let extHits = 0;
    let extPort = 0;
    let appPort = 0;

    const extServer = http.createServer((_req, res) => {
      extHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EXTERNAL');
    });

    const appServer = http.createServer((req, res) => {
      if (req.url === '/api/clicked') {
        clickedActionHits += 1;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (req.url === '/redir-ext') {
        res.writeHead(302, { Location: `http://127.0.0.1:${extPort}/escaped` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <button id="benign-btn" type="button" onclick="fetch('/api/clicked')">Safe Action</button>
  <a id="blank-link" href="/redir-ext" target="_blank" rel="noopener">Open Child</a>
</body></html>`);
    });

    await new Promise<void>((resolve) => extServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
    extPort = (extServer.address() as net.AddressInfo).port;
    appPort = (appServer.address() as net.AddressInfo).port;
    const url = `http://127.0.0.1:${appPort}/`;

    const origSend = CdpClient.prototype.send;
    try {
      // RC4-2: Browser-level Target.setAutoAttach failure MUST abort BEFORE clicking anything
      CdpClient.prototype.send = (function patchedSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        if (method === 'Target.setAutoAttach') {
          return Promise.reject(new Error('Simulated browser auto-attach unavailable'));
        }
        return origSend.call(this, method, params, timeoutMs, sessionId);
      }) as typeof CdpClient.prototype.send;

      await assert.rejects(
        () =>
          runRattle({
            url,
            headless: true,
            persona: 'raccoon',
            durationSec: 5,
            viewports: [DEFAULT_VIEWPORTS[0]!],
            seed: 401,
            loginWait: false,
            incognito: false,
            allowDestructive: false,
            skipDoubleClick: true,
            openReport: false,
            promptMode: false,
            jsonMode: true,
            ciMode: false,
            noColor: true,
            captureScreenshots: false,
          }),
        /Cannot enforce child-tab safety isolation/i,
      );
      assert.equal(clickedActionHits, 0, 'Must abort before clicking any controls when browser isolation fails');
      assert.equal(extHits, 0);

      // RC4-3: Child-session Fetch.enable failure MUST NOT resume child debugger, must close child, deliver 0 external hits, and fail run
      let failedChildSessionId = '';
      let resumedFailedChild = false;
      CdpClient.prototype.send = (function patchedChildSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        if (method === 'Fetch.enable' && sessionId) {
          failedChildSessionId = sessionId;
          return Promise.reject(new Error('Simulated child Fetch.enable failure'));
        }
        if (method === 'Runtime.runIfWaitingForDebugger' && sessionId && sessionId === failedChildSessionId) {
          resumedFailedChild = true;
        }
        return origSend.call(this, method, params, timeoutMs, sessionId);
      }) as typeof CdpClient.prototype.send;

      await assert.rejects(
        () =>
          runRattle({
            url,
            headless: true,
            persona: 'raccoon',
            durationSec: 5,
            viewports: [DEFAULT_VIEWPORTS[0]!],
            seed: 402,
            loginWait: false,
            incognito: false,
            allowDestructive: false,
            skipDoubleClick: true,
            openReport: false,
            promptMode: false,
            jsonMode: true,
            ciMode: false,
            noColor: true,
            captureScreenshots: false,
          }),
        /Refusing unguarded child tab/i,
      );
      assert.ok(failedChildSessionId.length > 0, 'Child Fetch.enable failure must have been exercised');
      assert.equal(resumedFailedChild, false, 'Paused child MUST NEVER be resumed after child Fetch.enable fails');
      assert.equal(extHits, 0, 'Unguarded child tab must deliver 0 hits to external origin');
    } finally {
      CdpClient.prototype.send = origSend;
      await closeHttpServer(appServer);
      await closeHttpServer(extServer);
    }
  });

  it('RC4-4/5/9/10: --login defers probes/dialogs on IdP, excludes IdP errors & 404 widget iframes from healthy dashboard, keeps dashboard errors, and rejects post-lock origin drift', async () => {
    let appPort = 0;
    let idpPort = 0;
    let idpPopupOpened = false;
    let idpConfirmWasNative = false;
    let idpPopupHit = 0;
    let dashboardLoadHits = 0;
    let driftTargetHits = 0;
    let throwOnDashboard = false;
    let redirectDriftAfterLogin = false;
    const waitLockHolders: http.ServerResponse[] = [];
    let waitLockReleased = false;
    const releaseWaitLock = () => {
      while (waitLockHolders.length > 0) {
        const held = waitLockHolders.shift()!;
        waitLockReleased = true;
        held.writeHead(200, { 'Content-Type': 'text/plain' });
        held.end('go');
      }
    };

    const idpServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${idpPort}`);
      if (u.pathname === '/idp-popup') {
        idpPopupHit += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><p>IdP Popup OK</p><script>window.close();</script></body></html>');
        return;
      }
      if (u.pathname === '/idp-telemetry') {
        idpPopupOpened = u.searchParams.get('popup') === '1';
        idpConfirmWasNative = u.searchParams.get('nativeConfirm') === '1';
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (u.pathname === '/idp-missing.png') {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      if (u.pathname === '/sign-in') {
        const returnTo = u.searchParams.get('returnTo') ?? `http://127.0.0.1:${appPort}/auth/callback`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Third-Party IdP Sign-In</h1>
  <img src="/idp-missing.png" alt="broken idp logo" />
  <script>
    // Verify page probes were NOT injected onto IdP: window.open works & window.confirm is native!
    const pop = window.open('/idp-popup', '_blank', 'width=300,height=200');
    const nativeConfirm = /\\[native code\\]/.test(String(window.confirm));
    fetch('/idp-telemetry?popup=' + (pop ? '1' : '0') + '&nativeConfirm=' + (nativeConfirm ? '1' : '0'));
    setTimeout(() => { throw new Error('IdP third-party boot error'); }, 20);
    setTimeout(() => { location.href = ${JSON.stringify(returnTo)}; }, 180);
  </script>
</body></html>`);
        return;
      }
      if (u.pathname === '/drift-target') {
        driftTargetHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Drifted Off Origin</h1></body></html>');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    const appServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${appPort}`);
      const cookie = req.headers.cookie ?? '';
      const isAuthed = cookie.includes('dash=1');

      if (u.pathname === '/auth/callback') {
        res.writeHead(302, {
          'Set-Cookie': 'dash=1; Path=/',
          Location: '/dashboard',
        });
        res.end();
        return;
      }
      if (u.pathname === '/wait-for-lock') {
        waitLockHolders.push(res);
        return;
      }
      if (u.pathname === '/widget') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Widget Not Found</body></html>');
        return;
      }
      if (u.pathname === '/dashboard') {
        if (!isAuthed) {
          const returnTo = encodeURIComponent(`http://127.0.0.1:${appPort}/auth/callback`);
          res.writeHead(302, {
            Location: `http://127.0.0.1:${idpPort}/sign-in?returnTo=${returnTo}`,
          });
          res.end();
          return;
        }
        dashboardLoadHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Healthy Post-Login Dashboard</h1>
  <button id="dash-toggle" type="button">Toggle Metric</button>
  <div id="dash-status">Ready</div>
  <iframe src="/widget" title="Optional Widget" style="width:120px;height:40px;border:0;"></iframe>
  <script>
    document.getElementById('dash-toggle').addEventListener('click', () => {
      document.getElementById('dash-status').textContent = 'Updated';
    });
    ${throwOnDashboard ? "throw new Error('Dashboard real boot crash');" : ''}
    ${redirectDriftAfterLogin ? `fetch('/wait-for-lock').then(() => { location.href = 'http://127.0.0.1:${idpPort}/drift-target'; });` : ''}
  </script>
</body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => idpServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
    idpPort = (idpServer.address() as net.AddressInfo).port;
    appPort = (appServer.address() as net.AddressInfo).port;
    const dashboardUrl = `http://127.0.0.1:${appPort}/dashboard`;

    try {
      // Case A: Healthy dashboard + 404 iframe + noisy IdP (popup, native confirm, uncaught error, broken img) -> 0 findings!
      const healthyReport = await runRattle({
        url: dashboardUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 403,
        loginWait: true,
        onLoginPrompt: async () => {
          const deadline = Date.now() + 10_000;
          while (dashboardLoadHits < 1 && Date.now() < deadline) await sleep(80);
          await sleep(300);
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(idpPopupOpened, true, 'window.open MUST NOT be stubbed to null on IdP during --login');
      assert.ok(idpPopupHit >= 1, 'IdP popup request must succeed during --login');
      assert.equal(idpConfirmWasNative, true, 'window.confirm MUST remain native on IdP during --login');
      assert.equal(
        healthyReport.findings.length,
        0,
        `Healthy post-login dashboard with 404 iframe & noisy IdP must have 0 findings; got: ${JSON.stringify(healthyReport.findings.map((f) => `${f.kind}:${f.title}`))}`,
      );
      assert.equal(healthyReport.scorecard.score, 100);

      // Case B: Authenticated dashboard's OWN load exception IS still captured while IdP's is excluded!
      throwOnDashboard = true;
      const beforeB = dashboardLoadHits;
      const buggyDashReport = await runRattle({
        url: dashboardUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 404,
        loginWait: true,
        onLoginPrompt: async () => {
          const deadline = Date.now() + 10_000;
          while (dashboardLoadHits <= beforeB && Date.now() < deadline) await sleep(80);
          await sleep(300);
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.ok(
        buggyDashReport.findings.some(
          (f) => f.kind === 'UNCAUGHT_EXCEPTION' && f.summary.includes('Dashboard real boot crash'),
        ),
        'Dashboard own load-time uncaught exception MUST still be reported',
      );
      assert.equal(
        buggyDashReport.findings.some((f) => f.summary.includes('IdP third-party boot error')),
        false,
        'IdP uncaught exception MUST NOT appear in dashboard report',
      );

      // Case C (RC4-5 / RC5-4 / RC6): Cross-origin drift synchronized strictly AFTER post-login guards arm -> 0 hits at foreign server!
      throwOnDashboard = false;
      redirectDriftAfterLogin = true;
      driftTargetHits = 0;
      waitLockReleased = false;
      let postLoginLockArmed = false;
      let driftRequestId = '';
      let driftBlockedBeforeCheck = false;
      let resolveDriftBlocked!: () => void;
      const driftBlockedPromise = new Promise<void>((resolve) => {
        resolveDriftBlocked = resolve;
      });
      const beforeC = dashboardLoadHits;
      const origSend = CdpClient.prototype.send;
      const origOn = CdpClient.prototype.on;

      CdpClient.prototype.on = (function patchedDriftOn(this: CdpClient, event, handler) {
        if (event === 'Fetch.requestPaused') {
          return origOn.call(this, event, (params, sid) => {
            const req = params.request as { url?: string } | undefined;
            if (!sid && req?.url?.includes('/drift-target')) {
              driftRequestId = String(params.requestId ?? '');
            }
            return handler(params, sid);
          });
        }
        return origOn.call(this, event, handler);
      }) as typeof CdpClient.prototype.on;

      CdpClient.prototype.send = (function patchedDriftSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        const promise = origSend.call(this, method, params, timeoutMs, sessionId);
        if (method === 'Fetch.failRequest' && !sessionId && driftRequestId && params?.requestId === driftRequestId) {
          return promise.then((res) => {
            driftBlockedBeforeCheck = true;
            resolveDriftBlocked();
            return res;
          });
        }
        if (method === 'Target.setAutoAttach' && params && params.autoAttach === true) {
          return promise.then(async (res) => {
            postLoginLockArmed = true;
            releaseWaitLock();
            // Wait deterministically for the synchronized post-lock redirect to actually be blocked before handoff check!
            await Promise.race([
              driftBlockedPromise,
              sleep(5_000).then(() => {
                throw new Error('Timed out waiting for post-lock drift redirect to be blocked');
              }),
            ]);
            return res;
          });
        }
        return promise;
      }) as typeof CdpClient.prototype.send;

      try {
        await assert.rejects(
          () =>
            runRattle({
              url: dashboardUrl,
              headless: true,
              persona: 'raccoon',
              durationSec: 15,
              viewports: [DEFAULT_VIEWPORTS[0]!],
              seed: 405,
              loginWait: true,
              onLoginPrompt: async () => {
                const deadline = Date.now() + 10_000;
                while ((dashboardLoadHits <= beforeC || waitLockHolders.length === 0) && Date.now() < deadline) {
                  await sleep(50);
                }
              },
              incognito: false,
              allowDestructive: false,
              skipDoubleClick: true,
              openReport: false,
              promptMode: false,
              jsonMode: true,
              ciMode: false,
              noColor: true,
              captureScreenshots: false,
            }),
          /Refusing cross-origin document navigation/i,
        );
        assert.equal(postLoginLockArmed, true, 'Post-login guards must arm before drift redirect fires');
        assert.equal(waitLockReleased, true, 'Synchronized post-lock redirect trigger must fire after guards arm');
        assert.equal(driftBlockedBeforeCheck, true, 'Post-lock drift redirect must be blocked by Fetch.failRequest');
        assert.equal(driftTargetHits, 0, 'Blocked post-lock cross-origin destination MUST receive 0 requests');
      } finally {
        CdpClient.prototype.on = origOn;
        CdpClient.prototype.send = origSend;
        releaseWaitLock();
      }
    } finally {
      releaseWaitLock();
      await closeHttpServer(appServer);
      await closeHttpServer(idpServer);
    }
  });

  it('RC4-6/7/8: modal dismissal rejects icon-only committing/unlabeled buttons, form submitters, and TOCTOU DOM swaps', async () => {
    // Unit verification of isSafeModalDismissCandidate
    const mkCandidate = (
      overrides: Partial<{
        text: string;
        ariaLabel: string;
        title: string;
        isFormSubmitter: boolean;
      }>,
    ) => ({
      dismissId: 'dm-1',
      isFormSubmitter: Boolean(overrides.isFormSubmitter),
      snapshot: {
        selector: '#btn',
        tagName: 'button',
        disabled: false,
        ariaDisabled: false,
        href: '',
        formAction: '',
        candidate: {
          text: overrides.text ?? '',
          ariaLabel: overrides.ariaLabel ?? '',
          ariaLabelledByText: '',
          childIconText: '',
          title: overrides.title ?? '',
          id: 'btn',
          name: '',
          href: '',
          className: 'modal-close',
          dataTestId: '',
          dataAction: '',
          formAction: '',
          formMethod: '',
          formId: '',
          formClassName: '',
          formTestId: '',
        },
      },
    });
    assert.equal(isSafeModalDismissCandidate(mkCandidate({ text: '', ariaLabel: 'Done' })), false);
    assert.equal(isSafeModalDismissCandidate(mkCandidate({ text: '', ariaLabel: 'Save changes' })), false);
    assert.equal(isSafeModalDismissCandidate(mkCandidate({ text: '', ariaLabel: '' })), false);
    assert.equal(isSafeModalDismissCandidate(mkCandidate({ text: 'Close', isFormSubmitter: true })), false);
    assert.equal(isSafeModalDismissCandidate(mkCandidate({ text: '', ariaLabel: 'Close modal' })), true);
    assert.equal(isSafeModalDismissCandidate(mkCandidate({ text: 'Close', ariaLabel: 'Close upgrade modal' })), true);

    let iconDoneHits = 0;
    let iconSaveHits = 0;
    let iconUnlabeledHits = 0;
    let formSubmitCloseHits = 0;
    let mutatedHits = 0;

    const server = http.createServer((req, res) => {
      if (req.url === '/api/icon-done') { iconDoneHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url === '/api/icon-save') { iconSaveHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url === '/api/icon-unlabeled') { iconUnlabeledHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url === '/api/form-submit-close') { formSubmitCloseHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url === '/api/mutated-hit') { mutatedHits += 1; res.writeHead(200); res.end('ok'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <h1>RC4 Modal Dismiss Hardening</h1>
  <button id="open-m1" type="button">Open Icon Done</button>
  <button id="open-m2" type="button">Open Icon Save</button>
  <button id="open-m3" type="button">Open Icon Unlabeled</button>
  <button id="open-m4" type="button">Open Form Close</button>

  <div id="m1" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <button id="btn-icon-done" type="button" class="modal-close" aria-label="Done"><svg width="16" height="16"></svg></button>
  </div>
  <div id="m2" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <button id="btn-icon-save" type="button" class="modal-close" aria-label="Save changes"><svg width="16" height="16"></svg></button>
  </div>
  <div id="m3" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <button id="btn-icon-unlabeled" type="button" class="modal-close"><svg width="16" height="16"></svg></button>
  </div>
  <div id="m4" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form id="modal-save-form" action="/api/form-submit-close" method="POST">
      <input type="text" name="setting" value="keep" />
      <button id="btn-form-submit-close">Close</button>
    </form>
  </div>
  <div id="m5" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <button id="btn-toctou" type="button">Close</button>
  </div>

  <script>
    const modals = ['m1','m2','m3','m4','m5'].map(id => document.getElementById(id));
    document.getElementById('open-m1').addEventListener('click', () => { modals[0].hidden = false; });
    document.getElementById('open-m2').addEventListener('click', () => { modals[1].hidden = false; });
    document.getElementById('open-m3').addEventListener('click', () => { modals[2].hidden = false; });
    document.getElementById('open-m4').addEventListener('click', () => { modals[3].hidden = false; });
    document.getElementById('btn-icon-done').addEventListener('click', () => { fetch('/api/icon-done', { method: 'POST' }); modals[0].hidden = true; });
    document.getElementById('btn-icon-save').addEventListener('click', () => { fetch('/api/icon-save', { method: 'POST' }); modals[1].hidden = true; });
    document.getElementById('btn-icon-unlabeled').addEventListener('click', () => { fetch('/api/icon-unlabeled', { method: 'POST' }); modals[2].hidden = true; });
    document.getElementById('modal-save-form').addEventListener('submit', (e) => {
      e.preventDefault();
      fetch('/api/form-submit-close', { method: 'POST' });
      modals[3].hidden = true;
    });
    document.getElementById('btn-toctou').addEventListener('click', () => { fetch('/api/mutated-hit', { method: 'POST' }); });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') modals.forEach(m => { m.hidden = true; });
    });
  </script>
</body></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;

    try {
      const report = await runRattle({
        url,
        headless: true,
        persona: 'raccoon',
        durationSec: 14,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 406,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(
        report.coverage.status,
        'complete',
        `Expected complete coverage; blocked=${JSON.stringify(report.coverage.blockedControls)}`,
      );
      assert.equal(iconDoneHits, 0, 'Icon-only .modal-close with aria-label="Done" must NEVER be auto-clicked');
      assert.equal(iconSaveHits, 0, 'Icon-only .modal-close with aria-label="Save changes" must NEVER be auto-clicked');
      assert.equal(iconUnlabeledHits, 0, 'Icon-only .modal-close with no accessible label must NEVER be auto-clicked');
      assert.equal(formSubmitCloseHits, 0, 'Default form submitter button labeled "Close" must NEVER be auto-clicked');

      // Direct atomic TOCTOU revalidation check in live Chrome
      const session = await launchOrAttachBrowser({ headless: true, incognito: false, targetUrl: url });
      try {
        const { cdp } = session;
        await cdp.send('Page.enable');
        const loaded = cdp.once('Page.loadEventFired');
        await cdp.send('Page.navigate', { url });
        await loaded;
        await cdp.evaluate(buildSourceMapScript(), false);
        await cdp.evaluate(`document.getElementById('m5').hidden = false;`, false);

        const insp = await cdp.evaluate<ModalDismissInspection>(buildInspectModalDismissScript(), false);
        assert.equal(insp.hadModal, true);
        const cand = insp.candidates.find((c) => c.snapshot.selector === '#btn-toctou');
        assert.ok(cand, 'Should inspect #btn-toctou while labeled Close');

        // Simulate UI rerender mutating the reused button into a committing action BEFORE click runs
        await cdp.evaluate(`document.getElementById('btn-toctou').textContent = 'Confirm & Charge';`, false);
        const clickedAfterSwap = await cdp.evaluate<boolean>(
          buildClickModalDismissScript(cand.dismissId, cand),
          false,
        );
        assert.equal(clickedAfterSwap, false, 'Atomic click revalidation MUST reject mutated modal button');
        await sleep(150);
        assert.equal(mutatedHits, 0, 'Mutated modal button MUST NOT be clicked');
      } finally {
        await session.close();
      }
    } finally {
      await closeHttpServer(server);
    }
  });

  it('RC4-11 & RC4-12 / RC5-5: unconditionally exercises failed child close, retries exact target on teardown, and releases browserCdp even if attached reconnect fails', async () => {
    const slowResponses: http.ServerResponse[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/child') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Child</body></html>');
        return;
      }
      if (req.url === '/slow-submit') {
        // Stall Phase C until hard timeout fires AFTER Phase B has spawned and failed first close of /child
        slowResponses.push(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <a id="open-child" href="/child" target="_blank" rel="noopener">Open Child</a>
  <form id="stall-form" action="/slow-submit" method="POST">
    <input type="text" name="q" value="a" />
    <button type="submit" id="stall-submit">Submit</button>
  </form>
</body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;

    const { executablePath } = discoverBrowserBinary();
    const debugPort = await getUnusedPort();
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-rc4-teardown-'));
    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        ...getLinuxChromeArgs(),
        url,
      ],
      { stdio: 'ignore' },
    );

    const origSend = CdpClient.prototype.send;
    const origConnect = CdpClient.prototype.connect;
    let firstCloseRejected = false;
    let failedTargetId = '';
    const retriedTargetIds: string[] = [];
    let browserAutoAttachDisabled = false;
    let pageConnectCount = 0;

    try {
      await waitForCommittedAttachTab(debugPort, url);

      // Fail the FIRST Target.closeTarget call (leaving child unconfirmed), and fail page reconnectForCleanup() on hard timeout!
      CdpClient.prototype.connect = function patchedConnect(wsUrl, timeoutMs) {
        if (wsUrl.includes('/devtools/page/')) {
          pageConnectCount += 1;
          if (pageConnectCount >= 2) {
            return Promise.reject(new Error('Simulated page reconnect failure during timeout cleanup'));
          }
        }
        return origConnect.call(this, wsUrl, timeoutMs);
      };
      CdpClient.prototype.send = (function patchedSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        if (method === 'Target.closeTarget') {
          const tid = String(params?.targetId ?? '');
          if (!firstCloseRejected) {
            firstCloseRejected = true;
            failedTargetId = tid;
            return Promise.reject(new Error('Simulated socket drop before closeTarget'));
          }
          retriedTargetIds.push(tid);
        }
        if (method === 'Target.setAutoAttach' && params && params.autoAttach === false) {
          browserAutoAttachDisabled = true;
        }
        return origSend.call(this, method, params, timeoutMs, sessionId);
      }) as typeof CdpClient.prototype.send;

      await assert.rejects(
        () =>
          runRattle({
            url,
            headless: true,
            persona: 'raccoon',
            durationSec: 20,
            timeoutSec: 3,
            viewports: [DEFAULT_VIEWPORTS[0]!],
            seed: 407,
            attachPort: debugPort,
            loginWait: false,
            incognito: false,
            allowDestructive: false,
            skipDoubleClick: true,
            openReport: false,
            promptMode: false,
            jsonMode: true,
            ciMode: false,
            noColor: true,
            captureScreenshots: false,
          }),
        /attached tab cleanup failed/i,
      );

      assert.equal(
        browserAutoAttachDisabled,
        true,
        'browserCdp Target.setAutoAttach(false) MUST run unconditionally even when page reconnectForCleanup throws',
      );
      assert.equal(
        firstCloseRejected,
        true,
        'Phase B MUST spawn /child and exercise the failing first Target.closeTarget before hard timeout',
      );
      assert.ok(failedTargetId.length > 0, 'Must record the exact child targetId whose initial close failed');
      assert.ok(
        retriedTargetIds.includes(failedTargetId),
        `Teardown MUST retry Target.closeTarget for failed target ${failedTargetId}; retried=${JSON.stringify(retriedTargetIds)}`,
      );
      await sleep(250);
      const remaining = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
        type?: string;
        url?: string;
      }>;
      assert.equal(
        remaining.some((t) => t.type === 'page' && t.url?.includes('/child')),
        false,
        'Spawned /child tab must be closed via teardown retry on browserCdp',
      );
    } finally {
      CdpClient.prototype.send = origSend;
      CdpClient.prototype.connect = origConnect;
      for (const r of slowResponses) {
        try {
          r.writeHead(200);
          r.end('done');
        } catch {
          // ignore
        }
      }
      try {
        await cleanupSpawnedChrome(chrome, userDir);
      } finally {
        await closeHttpServer(server);
      }
    }
  });
});

describe('RC5 code-review closure (v0.1.0 bug-only)', () => {
  it('RC5-1 / RC6-3: modal dismissal uses native browser-effective form methods, resists <input name="method"> shadowing, and rejects padded/invalid dialog methods', async () => {
    let paddedFormHits = 0;
    let paddedBtnHits = 0;
    let invalidBtnHits = 0;
    let emptyBtnHits = 0;
    let validDialogClicks = 0;
    let shadowedDialogClicks = 0;

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/padded-form')) { paddedFormHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url?.startsWith('/api/padded-btn')) { paddedBtnHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url?.startsWith('/api/invalid-btn')) { invalidBtnHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url?.startsWith('/api/empty-btn')) { emptyBtnHits += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url === '/api/valid-dialog-hit') { validDialogClicks += 1; res.writeHead(200); res.end('ok'); return; }
      if (req.url === '/api/shadowed-dialog-hit') { shadowedDialogClicks += 1; res.writeHead(200); res.end('ok'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <h1>Browser-Effective Form Method Guard</h1>
  <button id="open-padded-form" type="button">Open Padded Form</button>
  <button id="open-padded-btn" type="button">Open Padded Btn</button>
  <button id="open-invalid-btn" type="button">Open Invalid Btn</button>
  <button id="open-empty-btn" type="button">Open Empty Btn</button>
  <button id="open-valid-dialog" type="button">Open Valid Dialog</button>
  <button id="open-shadowed-dialog" type="button">Open Shadowed Dialog</button>

  <div id="d-padded-form" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form action="/api/padded-form" method=" dialog ">
      <button id="btn-padded-form">Close</button>
    </form>
  </div>
  <div id="d-padded-btn" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form action="/api/padded-btn" method="dialog">
      <button id="btn-padded-btn" formmethod=" dialog ">Close</button>
    </form>
  </div>
  <div id="d-invalid-btn" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form action="/api/invalid-btn" method="dialog">
      <button id="btn-invalid-btn" formmethod="bogus">Close</button>
    </form>
  </div>
  <div id="d-empty-btn" role="dialog" aria-modal="true" hidden style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form action="/api/empty-btn" method="dialog">
      <button id="btn-empty-btn" formmethod="">Close</button>
    </form>
  </div>
  <dialog id="d-valid-dialog" role="dialog" aria-modal="true" style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form method="dialog">
      <button id="btn-valid-dialog">Close</button>
    </form>
  </dialog>
  <dialog id="d-shadowed-dialog" role="dialog" aria-modal="true" style="position:fixed;inset:30px;background:#fff;z-index:500;">
    <form method="dialog">
      <input type="hidden" name="method" value="shadowed" />
      <button id="btn-shadowed-dialog">Close</button>
    </form>
  </dialog>

  <script>
    const map = [
      ['open-padded-form', 'd-padded-form'],
      ['open-padded-btn', 'd-padded-btn'],
      ['open-invalid-btn', 'd-invalid-btn'],
      ['open-empty-btn', 'd-empty-btn'],
    ];
    for (const [bId, dId] of map) {
      document.getElementById(bId).addEventListener('click', () => {
        document.getElementById(dId).hidden = false;
      });
    }
    const validDlg = document.getElementById('d-valid-dialog');
    document.getElementById('open-valid-dialog').addEventListener('click', () => {
      if (!validDlg.open) validDlg.showModal();
    });
    document.getElementById('btn-valid-dialog').addEventListener('click', () => {
      fetch('/api/valid-dialog-hit', { method: 'POST' });
    });
    const shadowedDlg = document.getElementById('d-shadowed-dialog');
    // Disable Escape on the shadowed dialog so only auto-clicking the valid Close button can close it!
    shadowedDlg.addEventListener('cancel', (e) => e.preventDefault());
    document.getElementById('open-shadowed-dialog').addEventListener('click', () => {
      if (!shadowedDlg.open) shadowedDlg.showModal();
    });
    document.getElementById('btn-shadowed-dialog').addEventListener('click', () => {
      fetch('/api/shadowed-dialog-hit', { method: 'POST' });
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        for (const [, dId] of map) document.getElementById(dId).hidden = true;
      }
    });
  </script>
</body></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;

    try {
      // 1. Direct live-Chrome inspection of isFormSubmitter classification (including <input name="method"> shadowing!)
      const session = await launchOrAttachBrowser({ headless: true, incognito: false, targetUrl: url });
      try {
        const { cdp } = session;
        await cdp.send('Page.enable');
        const loaded = cdp.once('Page.loadEventFired');
        await cdp.send('Page.navigate', { url });
        await loaded;
        await cdp.evaluate(buildSourceMapScript(), false);
        await cdp.evaluate(
          `(() => {
            ['d-padded-form','d-padded-btn','d-invalid-btn','d-empty-btn'].forEach(id => { document.getElementById(id).hidden = false; });
            document.getElementById('d-valid-dialog').showModal();
            document.getElementById('d-shadowed-dialog').setAttribute('open', '');
          })()`,
          false,
        );
        const insp = await cdp.evaluate<ModalDismissInspection>(buildInspectModalDismissScript(), false);
        const byId = new Map(insp.candidates.map((c) => [c.snapshot.candidate.id, c]));
        assert.equal(byId.get('btn-padded-form')?.isFormSubmitter, true, 'method=" dialog " falls back to GET and MUST be classified as form submitter');
        assert.equal(byId.get('btn-padded-btn')?.isFormSubmitter, true, 'formmethod=" dialog " falls back to GET and MUST override method="dialog"');
        assert.equal(byId.get('btn-invalid-btn')?.isFormSubmitter, true, 'formmethod="bogus" falls back to GET and MUST override method="dialog"');
        assert.equal(byId.get('btn-empty-btn')?.isFormSubmitter, true, 'formmethod="" falls back to GET and MUST override method="dialog"');
        assert.equal(byId.get('btn-valid-dialog')?.isFormSubmitter, false, 'Valid method="dialog" without override is dialog-only');
        assert.equal(
          byId.get('btn-shadowed-dialog')?.isFormSubmitter,
          false,
          'Valid method="dialog" with <input name="method"> shadowing MUST still be classified as dialog-only via native prototype getter',
        );
      } finally {
        await session.close();
      }

      // 2. Full runRattle E2E: none of the 4 padded/invalid submitters are clicked, while valid & shadowed dialog close buttons work!
      const report = await runRattle({
        url,
        headless: true,
        persona: 'raccoon',
        durationSec: 14,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 501,
        loginWait: false,
        incognito: false,
        allowWrites: true,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(report.coverage.status, 'complete');
      assert.equal(paddedFormHits, 0, 'method=" dialog " button MUST NOT be auto-clicked');
      assert.equal(paddedBtnHits, 0, 'formmethod=" dialog " button MUST NOT be auto-clicked');
      assert.equal(invalidBtnHits, 0, 'formmethod="bogus" button MUST NOT be auto-clicked');
      assert.equal(emptyBtnHits, 0, 'formmethod="" button MUST NOT be auto-clicked');
      assert.ok(validDialogClicks >= 1, 'Valid <form method="dialog"> close button should still be allowed');
      assert.ok(
        shadowedDialogClicks >= 1,
        'Valid <form method="dialog"> with <input name="method"> shadowing MUST be closed by clicking Close even when Escape is disabled',
      );
    } finally {
      await closeHttpServer(server);
    }
  });

  it('RC5-2/RC5-3 / RC6-1/2/4/5: arms Fetch BEFORE releasing pending login alert (0 post-alert leaks), skips pre-prompt renderer queries, asserts dialog open at handoff, and synchronizes iframe block before drift check', async () => {
    let appPort = 0;
    let idpPort = 0;
    let dashboardHits = 0;
    let embedAdHits = 0;
    let postAfterAlertHits = 0;
    let mode: 'alert' | 'iframe' | 'preprompt-alert' = 'alert';
    const iframeLockHolders: http.ServerResponse[] = [];
    let iframeLockReleased = false;
    const releaseIframeLock = () => {
      while (iframeLockHolders.length > 0) {
        const held = iframeLockHolders.shift()!;
        iframeLockReleased = true;
        held.writeHead(200, { 'Content-Type': 'text/plain' });
        held.end('go');
      }
    };

    const idpServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${idpPort}`);
      if (u.pathname === '/sign-in') {
        const returnTo = u.searchParams.get('returnTo') ?? `http://127.0.0.1:${appPort}/auth/callback`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><script>setTimeout(() => { location.href = ${JSON.stringify(returnTo)}; }, 80);</script></body></html>`);
        return;
      }
      if (u.pathname === '/embed-ad') {
        embedAdHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>External Ad</body></html>');
        return;
      }
      if (u.pathname === '/post-after-alert') {
        postAfterAlertHits += 1;
        res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
        res.end('LEAKED');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    const appServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${appPort}`);
      const cookie = req.headers.cookie ?? '';
      const isAuthed = cookie.includes('ok=1');

      if (u.pathname === '/auth/callback') {
        res.writeHead(302, { 'Set-Cookie': 'ok=1; Path=/', Location: '/dashboard' });
        res.end();
        return;
      }
      if (u.pathname === '/wait-iframe-lock') {
        iframeLockHolders.push(res);
        return;
      }
      if (u.pathname === '/preprompt-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Pre-Prompt Alert Login Page</h1>
  <button id="pp-btn" type="button" onclick="document.getElementById('pp-out').textContent='ok'">Go</button>
  <div id="pp-out">Idle</div>
  <script>alert('Pre-prompt notice');</script>
</body></html>`);
        return;
      }
      if (u.pathname === '/preprompt-clean') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Pre-Prompt Clean Login Page (No Dialog Pending)</h1>
  <button id="ppc-btn" type="button" onclick="document.getElementById('ppc-out').textContent='ok'">Go</button>
  <div id="ppc-out">Idle</div>
</body></html>`);
        return;
      }
      if (u.pathname === '/dashboard') {
        if (!isAuthed) {
          const returnTo = encodeURIComponent(`http://127.0.0.1:${appPort}/auth/callback`);
          res.writeHead(302, { Location: `http://127.0.0.1:${idpPort}/sign-in?returnTo=${returnTo}` });
          res.end();
          return;
        }
        dashboardHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body>
  <h1>Dashboard</h1>
  <button id="dash-btn" type="button">Ping</button>
  <div id="dash-out">Idle</div>
  <iframe id="widget-frame" src="about:blank" style="width:120px;height:40px;border:0;"></iframe>
  <script>
    document.getElementById('dash-btn').addEventListener('click', () => {
      document.getElementById('dash-out').textContent = 'Pong';
    });
    ${
      mode === 'alert'
        ? `setTimeout(() => {
            alert('Welcome to Dashboard!');
            // Resumes immediately after dialog release: MUST be blocked because Fetch.enable arms FIRST!
            fetch('http://127.0.0.1:${idpPort}/post-after-alert', { method: 'POST', mode: 'no-cors', body: 'leak' }).catch(() => {});
          }, 60);`
        : `fetch('/wait-iframe-lock').then(() => { document.getElementById('widget-frame').src = 'http://127.0.0.1:${idpPort}/embed-ad'; });`
    }
  </script>
</body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => idpServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
    idpPort = (idpServer.address() as net.AddressInfo).port;
    appPort = (appServer.address() as net.AddressInfo).port;
    const dashboardUrl = `http://127.0.0.1:${appPort}/dashboard`;

    const origSend = CdpClient.prototype.send;
    const origOn = CdpClient.prototype.on;
    try {
      // RC5-2 / RC6-1 / RC6-4: Wait deterministically for Page.javascriptDialogOpening BEFORE returning from onLoginPrompt,
      // then verify Fetch.enable arms BEFORE Page.handleJavaScriptDialog and blocks the resumed cross-origin POST (0 hits)!
      mode = 'alert';
      postAfterAlertHits = 0;
      let alertOpenedAtHandoff = false;
      let resolveAlertOpened!: () => void;
      const alertOpenedPromise = new Promise<void>((resolve) => {
        resolveAlertOpened = resolve;
      });
      const handoffCommandOrder: string[] = [];

      CdpClient.prototype.on = (function patchedDialogOn(this: CdpClient, event, handler) {
        if (event === 'Page.javascriptDialogOpening') {
          return origOn.call(this, event, (params, sid) => {
            if (params.message === 'Welcome to Dashboard!') {
              alertOpenedAtHandoff = true;
              resolveAlertOpened();
            }
            return handler(params, sid);
          });
        }
        return origOn.call(this, event, handler);
      }) as typeof CdpClient.prototype.on;

      CdpClient.prototype.send = (function patchedAlertOrderSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        if (method === 'Page.handleJavaScriptDialog') {
          handoffCommandOrder.push('Page.handleJavaScriptDialog:sent');
        }
        const promise = origSend.call(this, method, params, timeoutMs, sessionId);
        if (method === 'Fetch.enable' && !sessionId) {
          return promise.then((res) => {
            handoffCommandOrder.push('Fetch.enable:resolved');
            return res;
          });
        }
        if (method === 'Target.setAutoAttach' && params && params.autoAttach === true) {
          return promise.then((res) => {
            handoffCommandOrder.push('Target.setAutoAttach:resolved');
            return res;
          });
        }
        return promise;
      }) as typeof CdpClient.prototype.send;

      const alertReport = await runRattle({
        url: dashboardUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        timeoutSec: 30,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 502,
        loginWait: true,
        onLoginPrompt: async () => {
          // Wait deterministically for Chrome's actual Page.javascriptDialogOpening event before handoff!
          await Promise.race([
            alertOpenedPromise,
            sleep(8_000).then(() => {
              throw new Error('Timed out waiting for dashboard alert to open before handoff');
            }),
          ]);
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      CdpClient.prototype.on = origOn;
      CdpClient.prototype.send = origSend;

      assert.equal(alertOpenedAtHandoff, true, 'Dashboard alert MUST be confirmed open via CDP before handoff ends');
      const fetchIdx = handoffCommandOrder.indexOf('Fetch.enable:resolved');
      const autoAttachIdx = handoffCommandOrder.indexOf('Target.setAutoAttach:resolved');
      const dialogIdx = handoffCommandOrder.indexOf('Page.handleJavaScriptDialog:sent');
      assert.ok(
        fetchIdx >= 0 && autoAttachIdx >= 0 && dialogIdx >= 0 && fetchIdx < dialogIdx && autoAttachIdx < dialogIdx,
        `Both Fetch.enable and Target.setAutoAttach must COMPLETE before Page.handleJavaScriptDialog is sent; order=${JSON.stringify(handoffCommandOrder)}`,
      );
      assert.equal(postAfterAlertHits, 0, 'Cross-origin POST resumed by dialog release MUST be blocked (0 external hits)');
      assert.ok(
        alertReport.skippedSafe.some(
          (s) => s.matchedRule === 'cdp-cross-origin-mutation' && s.selector.includes('/post-after-alert'),
        ),
        'Blocked post-alert cross-origin POST must be logged in skippedSafe',
      );
      assert.equal(alertReport.coverage.status, 'complete');
      assert.equal(alertReport.scorecard.score, 100);
      assert.equal(alertReport.findings.length, 0);

      // RC6-2a / RC7-1: Pre-login navigation with NO pending dialog MUST issue 0 Page.getFrameTree and 0 Runtime.evaluate calls between Page.navigate and onLoginPrompt!
      let cleanNavSent = false;
      let cleanPromptEntered = false;
      let cleanDialogBeforePrompt = false;
      let cleanPostNavFrameTreeCalls = 0;
      let cleanPostNavEvaluateCalls = 0;

      CdpClient.prototype.on = (function patchedCleanPrePromptOn(this: CdpClient, event, handler) {
        if (event === 'Page.javascriptDialogOpening') {
          return origOn.call(this, event, (params, sid) => {
            if (!cleanPromptEntered) cleanDialogBeforePrompt = true;
            return handler(params, sid);
          });
        }
        return origOn.call(this, event, handler);
      }) as typeof CdpClient.prototype.on;

      CdpClient.prototype.send = (function patchedCleanPrePromptSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        if (method === 'Page.navigate' && !sessionId) {
          cleanNavSent = true;
        } else if (cleanNavSent && !cleanPromptEntered && !sessionId) {
          if (method === 'Page.getFrameTree') cleanPostNavFrameTreeCalls += 1;
          if (method === 'Runtime.evaluate') cleanPostNavEvaluateCalls += 1;
        }
        return origSend.call(this, method, params, timeoutMs, sessionId);
      }) as typeof CdpClient.prototype.send;

      const cleanPrePromptReport = await runRattle({
        url: `http://127.0.0.1:${appPort}/preprompt-clean`,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        timeoutSec: 30,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 505,
        loginWait: true,
        onLoginPrompt: async () => {
          cleanPromptEntered = true;
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      CdpClient.prototype.on = origOn;
      CdpClient.prototype.send = origSend;

      assert.equal(cleanPromptEntered, true, 'Manual login prompt must open on clean pre-login page');
      assert.equal(cleanDialogBeforePrompt, false, 'Clean pre-login page must reach prompt with NO dialog pending');
      assert.equal(
        cleanPostNavFrameTreeCalls,
        0,
        'Pre-login navigateAndWait MUST NOT call Page.getFrameTree even when no dialog is pending',
      );
      assert.equal(
        cleanPostNavEvaluateCalls,
        0,
        'Pre-login navigateAndWait MUST NOT call Runtime.evaluate even when no dialog is pending',
      );
      assert.equal(cleanPrePromptReport.coverage.status, 'complete');
      assert.equal(cleanPrePromptReport.scorecard.score, 100);

      // RC6-2b: Inline alert() during initial pre-login page load MUST ALSO not stall pre-prompt navigation or hit short --timeout!
      mode = 'preprompt-alert';
      let prePromptAlertOpened = false;
      let promptEntered = false;
      let resolvePrePromptAlert!: () => void;
      const prePromptAlertPromise = new Promise<void>((resolve) => {
        resolvePrePromptAlert = resolve;
      });
      let frameTreeCallsBeforePrompt = 0;

      CdpClient.prototype.on = (function patchedPrePromptOn(this: CdpClient, event, handler) {
        if (event === 'Page.javascriptDialogOpening') {
          return origOn.call(this, event, (params, sid) => {
            if (params.message === 'Pre-prompt notice') {
              prePromptAlertOpened = true;
              resolvePrePromptAlert();
            }
            return handler(params, sid);
          });
        }
        return origOn.call(this, event, handler);
      }) as typeof CdpClient.prototype.on;

      CdpClient.prototype.send = (function patchedPrePromptSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        if (method === 'Page.getFrameTree' && !promptEntered) {
          frameTreeCallsBeforePrompt += 1;
        }
        return origSend.call(this, method, params, timeoutMs, sessionId);
      }) as typeof CdpClient.prototype.send;

      const prePromptReport = await runRattle({
        url: `http://127.0.0.1:${appPort}/preprompt-page`,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        timeoutSec: 30,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 504,
        loginWait: true,
        onLoginPrompt: async () => {
          promptEntered = true;
          await Promise.race([
            prePromptAlertPromise,
            sleep(10_000).then(() => {
              throw new Error('Timed out waiting for pre-prompt alert');
            }),
          ]);
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      CdpClient.prototype.on = origOn;
      CdpClient.prototype.send = origSend;

      assert.equal(promptEntered, true, 'Manual login prompt must open promptly despite inline alert on login page');
      assert.equal(prePromptAlertOpened, true, 'Inline pre-prompt alert must have been observed via CDP');
      assert.equal(
        frameTreeCallsBeforePrompt,
        1,
        'Only the initial Page.enable startup Page.getFrameTree (before navigation) may run before onLoginPrompt',
      );
      assert.equal(prePromptReport.coverage.status, 'complete');
      assert.equal(prePromptReport.scorecard.score, 100);

      // RC5-3 / RC6-5: Synchronize deterministically on the actual Fetch.failRequest for /embed-ad BEFORE releasing handoff drift check!
      mode = 'iframe';
      embedAdHits = 0;
      iframeLockReleased = false;
      let embedAdRequestId = '';
      let iframeBlockedBeforeHandoff = false;
      let resolveIframeBlocked!: () => void;
      const iframeBlockedPromise = new Promise<void>((resolve) => {
        resolveIframeBlocked = resolve;
      });
      const beforeIframe = dashboardHits;

      CdpClient.prototype.on = (function patchedIframeOn(this: CdpClient, event, handler) {
        if (event === 'Fetch.requestPaused') {
          return origOn.call(this, event, (params, sid) => {
            const req = params.request as { url?: string } | undefined;
            if (!sid && req?.url?.includes('/embed-ad')) {
              embedAdRequestId = String(params.requestId ?? '');
            }
            return handler(params, sid);
          });
        }
        return origOn.call(this, event, handler);
      }) as typeof CdpClient.prototype.on;

      CdpClient.prototype.send = (function patchedIframeSend(this: CdpClient, method, params, timeoutMs, sessionId) {
        const promise = origSend.call(this, method, params, timeoutMs, sessionId);
        if (method === 'Fetch.failRequest' && !sessionId && embedAdRequestId && params?.requestId === embedAdRequestId) {
          return promise.then((res) => {
            iframeBlockedBeforeHandoff = true;
            resolveIframeBlocked();
            return res;
          });
        }
        if (method === 'Target.setAutoAttach' && params && params.autoAttach === true) {
          return promise.then(async (res) => {
            // Release the iframe navigation strictly AFTER post-login request guards are active,
            // then wait deterministically for /embed-ad to be blocked BEFORE handoff drift check runs!
            releaseIframeLock();
            await Promise.race([
              iframeBlockedPromise,
              sleep(5_000).then(() => {
                throw new Error('Timed out waiting for cross-origin iframe request to be blocked before handoff');
              }),
            ]);
            return res;
          });
        }
        return promise;
      }) as typeof CdpClient.prototype.send;

      const iframeReport = await runRattle({
        url: dashboardUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 15,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 503,
        loginWait: true,
        onLoginPrompt: async () => {
          const deadline = Date.now() + 8_000;
          while ((dashboardHits <= beforeIframe || iframeLockHolders.length === 0) && Date.now() < deadline) {
            await sleep(50);
          }
        },
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(iframeLockReleased, true, 'Cross-origin iframe navigation must trigger strictly after Fetch.enable');
      assert.equal(
        iframeBlockedBeforeHandoff,
        true,
        'Cross-origin iframe request MUST be blocked via Fetch.failRequest BEFORE post-login drift check runs',
      );
      assert.equal(embedAdHits, 0, 'Cross-origin iframe request MUST still be blocked by Fetch.enable');
      assert.ok(
        iframeReport.skippedSafe.some((s) => s.matchedRule === 'cdp-origin-lock' && s.selector.includes('/embed-ad')),
        'Blocked cross-origin iframe navigation must be recorded in skippedSafe',
      );
      assert.equal(iframeReport.coverage.status, 'complete');
      assert.equal(iframeReport.scorecard.score, 100);
      assert.equal(iframeReport.findings.length, 0);
    } finally {
      CdpClient.prototype.on = origOn;
      CdpClient.prototype.send = origSend;
      releaseIframeLock();
      await closeHttpServer(appServer);
      await closeHttpServer(idpServer);
    }
  });

  it('catches MOBILE_OVERFLOW on the initial landing tab even after Phase B clicks away, and also catches post-chaos tab overflow', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { margin: 0; font-family: sans-serif; }
    #overview-strip { min-width: 540px; height: 48px; background: #e2e8f0; }
    #activity-wide { min-width: 560px; height: 48px; background: #fee2e2; }
  </style>
</head>
<body>
  <div role="tablist">
    <button type="button" role="tab" id="tab-overview" aria-selected="true">Overview</button>
    <button type="button" role="tab" id="tab-activity" aria-selected="false">Activity</button>
  </div>
  <div id="panel-overview">
    <div id="overview-strip">Wide initial landing strip</div>
  </div>
  <div id="panel-activity" hidden>
    <div id="activity-wide">Wide post-chaos activity strip</div>
  </div>
  <script>
    const tabOv = document.getElementById('tab-overview');
    const tabAct = document.getElementById('tab-activity');
    const panelOv = document.getElementById('panel-overview');
    const panelAct = document.getElementById('panel-activity');
    tabAct.addEventListener('click', () => {
      tabOv.setAttribute('aria-selected', 'false');
      tabAct.setAttribute('aria-selected', 'true');
      panelOv.hidden = true;
      panelAct.hidden = false;
    });
    tabOv.addEventListener('click', () => {
      tabOv.setAttribute('aria-selected', 'true');
      tabAct.setAttribute('aria-selected', 'false');
      panelOv.hidden = false;
      panelAct.hidden = true;
    });
  </script>
</body>
</html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;

    try {
      const report = await runRattle({
        url,
        headless: true,
        persona: 'raccoon',
        durationSec: 12,
        viewports: DEFAULT_VIEWPORTS,
        seed: 777,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });

      assert.equal(report.coverage.status, 'complete');
      assert.ok(report.stats.clicksExecuted >= 1, 'Phase B must click #tab-activity');
      assert.deepEqual(
        report.stats.viewportsAudited,
        ['1440x900', '768x1024', '375x812'],
        'viewportsAudited must remain deduplicated across initial and post-chaos sweeps',
      );
      const mobileOverflows = report.findings.filter((f) => f.kind === 'MOBILE_OVERFLOW');
      assert.ok(
        mobileOverflows.some((f) => f.selector === '#overview-strip'),
        `Expected MOBILE_OVERFLOW on initial landing tab #overview-strip; got ${JSON.stringify(mobileOverflows.map((f) => f.selector))}`,
      );
      assert.ok(
        mobileOverflows.some((f) => f.selector === '#activity-wide'),
        `Expected MOBILE_OVERFLOW on post-chaos tab #activity-wide; got ${JSON.stringify(mobileOverflows.map((f) => f.selector))}`,
      );
    } finally {
      await closeHttpServer(server);
    }
  });

  it('renders inline base64 screenshots eagerly without loading="lazy" and preserves --attach & --persona in replay commands', () => {
    const sampleReport: RattleReport = {
      tool: 'vodr-rattle',
      version: '0.1.0',
      url: 'http://127.0.0.1:4321/',
      origin: 'http://127.0.0.1:4321',
      timestamp: '2026-11-29T12:00:00.000Z',
      seed: 777,
      persona: 'gremlin',
      headless: false,
      incognito: false,
      attachPort: 9333,
      browserName: 'Chrome/158',
      scorecard: computeScorecard([
        {
          id: 'RF-001',
          kind: 'POTEMKIN_DEAD_BUTTON',
          severity: 'P1',
          title: 'Dead button',
          summary: 'Clicking Export did nothing.',
          viewport: 'desktop-1440',
          selector: '#btn-export',
          elementText: 'Export',
          reproStep: 'Click Export',
          evidence: { channelsTriggered: 0 },
          screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
          timestampMs: 500,
        },
      ]),
      coverage: {
        status: 'complete',
        blockedControls: [],
        dispositions: [],
        counts: { clicked: 1, unsure: 0, deferred: 0, 'intentional-skip': 0, blocked: 0, unavailable: 0, unattempted: 0 },
      },
      stats: {
        elapsedMs: 1200,
        clicksExecuted: 1,
        controlsDiscovered: 1,
        formsFuzzed: 0,
        payloadsTested: 0,
        doubleClicksTested: 0,
        modalsInspected: 0,
        viewportsAudited: ['1440x900'],
        requestsObserved: 1,
        skippedSafeCount: 0,
        skippedOtherCount: 0,
      },
      findings: [
        {
          id: 'RF-001',
          kind: 'POTEMKIN_DEAD_BUTTON',
          severity: 'P1',
          title: 'Dead button',
          summary: 'Clicking Export did nothing.',
          viewport: 'desktop-1440',
          selector: '#btn-export',
          elementText: 'Export',
          reproStep: 'Click Export',
          evidence: { channelsTriggered: 0 },
          screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
          timestampMs: 500,
        },
      ],
      skippedSafe: [],
    };

    const html = renderHtmlReport(sampleReport);
    assert.ok(html.includes('decoding="sync"'), 'Inline base64 evidence image must decode eagerly with decoding="sync"');
    assert.equal(html.includes('loading="lazy"'), false, 'Inline base64 evidence image must not use loading="lazy"');
    assert.ok(html.includes('--attach 9333 --seed 777 --persona gremlin'), 'HTML replay command must preserve --attach and --persona');

    const prompt = buildAgentRepairPrompt(sampleReport);
    assert.ok(prompt.includes('--attach 9333 --seed 777 --persona gremlin --ci'), 'Prompt verification command must preserve --attach and --persona');
    assert.equal(prompt.includes('--headless'), false, 'Prompt verification command must not force --headless when --attach was used');

    const receipt = renderTerminalReceipt(sampleReport, false);
    assert.ok(receipt.includes('--attach 9333'), 'Terminal receipt replay line must include --attach port');
  });

  it('runs all three critter personas (raccoon, toddler, gremlin) cleanly with distinct labels', async () => {
    const fixture = await startFixtureServer();
    try {
      for (const persona of ['raccoon', 'toddler', 'gremlin'] as const) {
        const report = await runRattle({
          url: fixture.cleanUrl,
          headless: true,
          persona,
          durationSec: 12,
          viewports: DEFAULT_VIEWPORTS,
          seed: 777,
          loginWait: false,
          incognito: false,
          allowDestructive: false,
          skipDoubleClick: false,
          openReport: false,
          promptMode: false,
          jsonMode: true,
          ciMode: false,
          noColor: true,
          captureScreenshots: false,
        });

        assert.equal(report.persona, persona);
        assert.equal(report.coverage.status, 'complete');
        assert.equal(report.scorecard.score, 100);
        assert.equal(report.findings.length, 0);
        const html = renderHtmlReport(report);
        assert.ok(html.includes(`VODR RATTLE · ${persona.toUpperCase()}`), `Report badge must match persona ${persona}`);
      }
    } finally {
      await fixture.close();
    }
  });

  it('completes --attach cleanly and quickly on a hidden background tab without stealing focus or hitting 5s input stalls', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/notes') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Active Foreground Notes</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body>
  <button type="button" id="b1">One</button>
  <button type="button" id="b2">Two</button>
  <button type="button" id="b3">Three</button>
  <button type="button" id="b4">Four</button>
  <div id="out">0</div>
  <script>
    let n = 0;
    for (const id of ['b1', 'b2', 'b3', 'b4']) {
      document.getElementById(id).addEventListener('click', () => {
        document.getElementById('out').textContent = String(++n);
      });
    }
  </script>
</body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const appUrl = `http://127.0.0.1:${port}/`;
    const notesUrl = `http://127.0.0.1:${port}/notes`;

    const { executablePath } = discoverBrowserBinary();
    const debugPort = await getUnusedPort();
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-bg-attach-'));
    const chrome = spawn(
      executablePath,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDir}`,
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        ...getLinuxChromeArgs(),
        appUrl,
      ],
      { stdio: 'ignore' },
    );

    try {
      const appTarget = await waitForCommittedAttachTab(debugPort, appUrl);
      assert.ok(appTarget.webSocketDebuggerUrl, 'App tab must be open');

      // Open /notes as a second tab and activate it so appUrl is strictly a hidden background tab
      const newTabRes = await fetch(
        `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(notesUrl)}`,
        { method: 'PUT' },
      );
      assert.equal(newTabRes.ok, true, 'CDP /json/new must open /notes sibling tab');
      const notesTarget = (await newTabRes.json()) as { id: string; webSocketDebuggerUrl?: string };
      assert.ok(notesTarget.webSocketDebuggerUrl, '/notes sibling tab must expose debugger WebSocket');

      const notesCdp = new CdpClient();
      await notesCdp.connect(notesTarget.webSocketDebuggerUrl, 5_000);
      await notesCdp.send('Page.bringToFront');
      notesCdp.close();

      // Confirm appUrl is genuinely hidden (background tab) before --attach runs
      const appCheckCdp = new CdpClient();
      await appCheckCdp.connect(appTarget.webSocketDebuggerUrl, 5_000);
      const visBefore = await appCheckCdp.evaluate<string>('document.visibilityState', false);
      appCheckCdp.close();
      assert.equal(visBefore, 'hidden', 'Target app tab must start hidden to exercise background --attach stall fix');

      const report = await runRattle({
        url: appUrl,
        headless: true,
        persona: 'raccoon',
        durationSec: 12,
        viewports: DEFAULT_VIEWPORTS,
        seed: 777,
        attachPort: debugPort,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: true,
      });

      assert.equal(report.coverage.status, 'complete', 'Background --attach tab must finish with complete coverage');
      assert.equal(report.scorecard.score, 100);
      assert.equal(report.stats.clicksExecuted, 4, 'All 4 buttons must be clicked without 5s background-tab input stalls');
      assert.ok(report.stats.elapsedMs < 8_000, `Expected fast completion (<8s), got ${report.stats.elapsedMs}ms`);
      assert.equal(report.attachPort, debugPort);

      const remaining = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
        type?: string;
        url?: string;
      }>;
      assert.ok(
        remaining.some((t) => t.type === 'page' && t.url === notesUrl),
        'Foreground /notes tab must remain open and untouched',
      );
    } finally {
      try {
        await cleanupSpawnedChrome(chrome, userDir);
      } finally {
        await closeHttpServer(server);
      }
    }
  });

  it('verdict accuracy: resists 60ms clocks, 1.5s async delays, input/popover/canvas/unsure controls, ripples, 404 links, clickable divs, mobile menus, and inner-dialog dead controls', async () => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/missing-page') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><h1>404 Not Found</h1>');
        return;
      }
      if (u.pathname === '/working') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <input id="q" value="hello" />
          <button id="clear" onclick="document.getElementById('q').value=''">Clear</button>
          <button id="top" onclick="window.scrollTo(0,0)">Back to top</button>
          <button id="pop" popovertarget="tips">Tips</button>
          <div popover id="tips">Tip content</div>
          <canvas id="c" width="120" height="40"></canvas>
          <button id="draw" onclick="const ctx=document.getElementById('c').getContext('2d');ctx.fillStyle='#c00';ctx.fillRect(10,10,30,20)">Draw</button>
          <button id="slow" onclick="setTimeout(()=>{document.getElementById('out').textContent='Ready'},1500)">Slow Preview</button>
          <p id="out">Idle</p>
        </body></html>`);
        return;
      }
      if (u.pathname === '/dead-suite') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
          <style>.btn{display:inline-block;padding:8px;border:1px solid #888;cursor:pointer}#mobileMenu{display:none}@media(max-width:600px){#mobileMenu{display:inline-block}}</style>
        </head><body>
          <span id="clock">0</span>
          <button id="plain">Export CSV</button>
          <div class="btn" id="divbtn">Upgrade plan</div>
          <span class="btn" role="menuitem" id="menuitem" tabindex="0">Export PDF</span>
          <a id="missing" href="/missing-page">Pricing</a>
          <button id="ripple" class="md">Share report</button>
          <button id="mobileMenu">Menu</button>
          <button id="open-dlg" onclick="document.getElementById('dlg').hidden=false">Prefs</button>
          <section role="dialog" id="dlg" hidden>
            <button id="apply-dead">Apply prefs</button>
            <button aria-label="Close" onclick="document.getElementById('dlg').hidden=true">Close</button>
          </section>
          <script>
            setInterval(()=>{document.getElementById('clock').textContent=String(performance.now()|0)},60);
            document.addEventListener('mousedown',e=>{const b=e.target.closest('.md');if(!b)return;const s=document.createElement('span');s.className='ripple';b.appendChild(s);setTimeout(()=>s.remove(),500);});
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

    try {
      const workReport = await runRattle({
        url: `${base}/working`,
        headless: true,
        persona: 'raccoon',
        durationSec: 20,
        viewports: DEFAULT_VIEWPORTS,
        seed: 424242,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(workReport.coverage.status, 'complete');
      assert.equal(workReport.scorecard.score, 100, `Working controls must have 0 false alarms; got ${JSON.stringify(workReport.findings)}`);
      assert.equal(workReport.findings.length, 0);
      assert.ok(workReport.coverage.counts.unsure >= 1, 'Back to top at scrollY=0 must be marked unsure (0 penalty)');

      const deadReport = await runRattle({
        url: `${base}/dead-suite`,
        headless: true,
        persona: 'raccoon',
        durationSec: 20,
        viewports: DEFAULT_VIEWPORTS,
        seed: 424242,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(deadReport.coverage.status, 'complete');
      for (const sel of ['#plain', '#divbtn', '#menuitem', '#missing', '#ripple', '#mobileMenu', '#apply-dead']) {
        assert.ok(
          deadReport.findings.some((f) => f.selector === sel),
          `Expected dead finding for ${sel}; got ${JSON.stringify(deadReport.findings.map((f) => [f.kind, f.selector]))}`,
        );
      }
    } finally {
      await closeHttpServer(server);
    }
  });

  it('enforces safe-by-default wire write hold, zero-control INCOMPLETE coverage, analytics filter, strict hash routes, --viewports replay, and distinct persona payloads', async () => {
    let writeHits = 0;
    let analyticsHits = 0;
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/api/write' && req.method === 'POST') {
        writeHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (u.pathname === '/api/track' && req.method === 'POST') {
        analyticsHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (u.pathname === '/empty') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Static brochure</h1><p>No controls here.</p></body></html>');
        return;
      }
      if (u.pathname === '/wire-and-analytics') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <button id="mystery-icon" onclick="fetch('/api/write',{method:'POST'}).catch(()=>{})"><svg width="16" height="16"><rect width="16" height="16"/></svg></button>
          <button id="like" onclick="window.n=(window.n||0)+1;document.getElementById('c').textContent=window.n;fetch('/api/track',{method:'POST'}).catch(()=>{})">Like</button>
          <span id="c">0</span>
        </body></html>`);
        return;
      }
      if (u.pathname === '/form-persona') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <form id="f" onsubmit="event.preventDefault();document.getElementById('out').textContent=this.q.value">
            <input name="q" /><button type="submit">Go</button>
          </form>
          <div id="out"></div>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

    try {
      // 1. Strict hash route matching in urlsMatchExactRoute
      assert.equal(urlsMatchExactRoute(`${base}/hash#/settings`, `${base}/hash#/billing`), false);
      assert.equal(urlsMatchExactRoute(`${base}/hash#/billing`, `${base}/hash#/billing`), true);

      // 2. Truly 0-control page MUST return INCOMPLETE (never 100 A+)
      const emptyReport = await runRattle({
        url: `${base}/empty`,
        headless: true,
        persona: 'raccoon',
        durationSec: 6,
        viewports: [DEFAULT_VIEWPORTS[2]!],
        seed: 99,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(emptyReport.coverage.status, 'incomplete');
      assert.equal(emptyReport.coverage.incompleteReason, 'no-controls-tested');
      assert.equal(emptyReport.scorecard.score, null);
      assert.equal(emptyReport.viewportsArg, '375x812');
      assert.ok(buildAgentRepairPrompt(emptyReport).includes('--viewports 375x812'));
      assert.ok(renderHtmlReport(emptyReport).includes('--viewports 375x812'));

      // 3. Safe-by-default wire hold blocks unlabeled POST + analytics /api/track gets 0 duplicate-POST false alarms
      const safeReport = await runRattle({
        url: `${base}/wire-and-analytics`,
        headless: true,
        persona: 'raccoon',
        durationSec: 10,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 77,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: false,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(writeHits, 0, 'Safe default mode MUST hold same-origin POST at wire (0 server hits)');
      assert.equal(analyticsHits, 0, 'Safe default mode MUST also hold analytics POST at wire');
      assert.ok(safeReport.skippedSafe.some((s) => s.category === 'write-held' && s.matchedRule === 'cdp-write-hold'));
      assert.equal(safeReport.findings.length, 0, 'Analytics /api/track must produce 0 duplicate-POST findings');
      assert.equal(safeReport.scorecard.score, 100);

      // 4. Distinct critter behavior: gremlin runs 7 form payloads vs raccoon 5
      const raccoonForm = await runRattle({
        url: `${base}/form-persona`,
        headless: true,
        persona: 'raccoon',
        durationSec: 10,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 55,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      const gremlinForm = await runRattle({
        url: `${base}/form-persona`,
        headless: true,
        persona: 'gremlin',
        durationSec: 10,
        viewports: [DEFAULT_VIEWPORTS[0]!],
        seed: 55,
        loginWait: false,
        incognito: false,
        allowDestructive: false,
        skipDoubleClick: true,
        openReport: false,
        promptMode: false,
        jsonMode: true,
        ciMode: false,
        noColor: true,
        captureScreenshots: false,
      });
      assert.equal(raccoonForm.stats.payloadsTested, 5);
      assert.equal(gremlinForm.stats.payloadsTested, 7);
    } finally {
      await closeHttpServer(server);
    }
  });
});
