import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  allocateFreePort,
  destroyChildStdio,
  discoverFirefoxBinary,
  removeBrowserProfile,
  terminateBrowserProcess,
} from './browser.js';
import { sleep } from './cdp.js';
import type { LoopbackGuardProxy, ProxyResponseEvent } from './proxy.js';
import { getRuntimeBundleSource } from './runtime-loader.js';
import type { IsolationMode } from './types.js';

export interface WebDriverDialogEvent {
  type: 'alert' | 'confirm' | 'prompt';
  message: string;
  ts: number;
}

export interface WebDriverExceptionEvent {
  message: string;
  stack?: string;
  ts: number;
}

export interface WebDriverConsoleErrorEvent {
  level: 'error' | 'warn';
  text: string;
  ts: number;
}

export interface WebDriverResponseEvent {
  method: string;
  url: string;
  status: number;
  contentType: string;
  ts: number;
}

export interface WebDriverBrowserAdapter {
  readonly engine: 'firefox' | 'safari';
  readonly browserName: string;
  readonly isolationMode: IsolationMode;
  readonly targetOrigin: string;
  readonly navigationOrigin: string;
  readonly dialogs: WebDriverDialogEvent[];
  readonly exceptions: WebDriverExceptionEvent[];
  readonly consoleErrors: WebDriverConsoleErrorEvent[];
  readonly responses: WebDriverResponseEvent[];

  navigate(targetUrl: string, timeoutMs?: number): Promise<void>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  evaluateStatement(script: string): Promise<void>;
  setViewport(width: number, height: number): Promise<void>;
  moveMouse(x: number, y: number): Promise<void>;
  clickAt(x: number, y: number): Promise<void>;
  pressKey(key: string): Promise<void>;
  captureScreenshot(): Promise<string | undefined>;
  drainRuntimeTelemetry(): Promise<void>;
  toTargetUrl(browserUrl: string): string;
  toBrowserUrl(targetUrl: string): string;
  close(): Promise<void>;
}

interface PendingBiDiCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export interface FirefoxBidiLaunchOptions {
  targetOrigin: string;
  headless: boolean;
  proxy?: LoopbackGuardProxy;
  allowWrites: boolean;
  allowDestructive: boolean;
  timeoutMs?: number;
}

function writeFirefoxProfilePrefs(profileDir: string, proxyPort?: number): void {
  const lines: string[] = [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("startup.homepage_welcome_url", "about:blank");',
    'user_pref("browser.tabs.warnOnClose", false);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("datareporting.healthreport.uploadEnabled", false);',
    'user_pref("app.update.enabled", false);',
    'user_pref("app.update.auto", false);',
    'user_pref("media.volume_scale", "0.0");',
    'user_pref("dom.disable_open_during_load", false);',
    'user_pref("network.http.http3.enabled", false);',
    'user_pref("network.dns.disableIPv6", true);',
  ];
  if (proxyPort && proxyPort > 0) {
    lines.push(
      'user_pref("network.proxy.type", 1);',
      'user_pref("network.proxy.http", "127.0.0.1");',
      `user_pref("network.proxy.http_port", ${proxyPort});`,
      'user_pref("network.proxy.ssl", "127.0.0.1");',
      `user_pref("network.proxy.ssl_port", ${proxyPort});`,
      'user_pref("network.proxy.no_proxies_on", "");',
      'user_pref("network.proxy.allow_hijacking_localhost", true);',
    );
  }
  fs.writeFileSync(path.join(profileDir, 'user.js'), `${lines.join('\n')}\n`, 'utf8');
}

function mapKeyToWebDriverCode(key: string): string {
  switch (key) {
    case 'Enter':
      return '\uE007';
    case 'Escape':
      return '\uE00C';
    case 'Tab':
      return '\uE004';
    case ' ':
    case 'Space':
      return ' ';
    default:
      return key;
  }
}

/**
 * Zero-dependency Firefox WebDriver BiDi session over Node >= 22 native WebSocket,
 * routed through `LoopbackGuardProxy` (`network.proxy.allow_hijacking_localhost = true`).
 */
export async function launchFirefoxBidiSession(
  options: FirefoxBidiLaunchOptions,
): Promise<WebDriverBrowserAdapter> {
  const { executablePath, browserName: baseName } = discoverFirefoxBinary();
  const debugPort = await allocateFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-rattle-firefox-'));
  writeFirefoxProfilePrefs(profileDir, options.proxy?.port);

  const args: string[] = [
    '--no-remote',
    '--profile',
    profileDir,
    `--remote-debugging-port=${debugPort}`,
  ];
  if (options.headless) {
    args.unshift('--headless');
  }

  let child: ChildProcess | null = spawn(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  });

  let stderrTail = '';
  let spawnFailure: Error | null = null;
  let cleanedUp = false;

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });
  child.once('error', (err) => {
    spawnFailure = err instanceof Error ? err : new Error(String(err));
  });
  child.once('exit', (code, signal) => {
    if (!cleanedUp && !spawnFailure) {
      spawnFailure = new Error(
        `Firefox exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
      );
    }
  });

  let ws: WebSocket | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingBiDiCall>();
  const dialogs: WebDriverDialogEvent[] = [];
  const exceptions: WebDriverExceptionEvent[] = [];
  const consoleErrors: WebDriverConsoleErrorEvent[] = [];
  const responses: WebDriverResponseEvent[] = [];
  let contextId = '';
  let resolvedBrowserName = baseName;
  let closePromise: Promise<void> | null = null;

  const sendBiDi = (
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20_000,
  ): Promise<Record<string, unknown>> => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Firefox BiDi socket is not open (cannot send ${method})`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Firefox BiDi command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        ws!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const cleanup = (): Promise<void> => {
    if (closePromise) return closePromise;
    cleanedUp = true;
    closePromise = (async () => {
      try {
        if (ws && ws.readyState === WebSocket.OPEN) {
          await sendBiDi('session.end', {}, 2_000).catch(() => {});
        }
      } finally {
        for (const call of pending.values()) {
          clearTimeout(call.timer);
          call.reject(new Error(`Firefox BiDi closed before ${call.method} completed`));
        }
        pending.clear();
        if (ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          ws = null;
        }
        if (child && child.exitCode === null && child.signalCode === null) {
          await terminateBrowserProcess(child, 2_500).catch(() => {});
        } else {
          destroyChildStdio(child);
        }
        child = null;
        await removeBrowserProfile(profileDir).catch(() => {});
      }
    })();
    return closePromise;
  };

  try {
    // 1. Wait for Firefox BiDi listener banner on stderr (or socket open)
    const launchDeadline = Date.now() + Math.min(20_000, options.timeoutMs ?? 20_000);
    let baseWsUrl = '';
    while (Date.now() < launchDeadline) {
      if (spawnFailure) throw spawnFailure;
      const m = stderrTail.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/);
      if (m && m[1]) {
        baseWsUrl = m[1];
        break;
      }
      await sleep(100);
    }
    if (!baseWsUrl) {
      baseWsUrl = `ws://127.0.0.1:${debugPort}`;
    }

    // 2. Connect WebSocket to /session
    const sessionWsUrl = `${baseWsUrl.replace(/\/+$/, '')}/session`;
    await new Promise<void>((resolve, reject) => {
      const sock = new WebSocket(sessionWsUrl);
      ws = sock;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            sock.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timed out connecting to Firefox WebDriver BiDi at ${sessionWsUrl}`));
        }
      }, 10_000);

      sock.addEventListener('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
      sock.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`WebSocket connection failed for Firefox BiDi (${sessionWsUrl})`));
        }
      });
      sock.addEventListener('close', () => {
        for (const call of pending.values()) {
          clearTimeout(call.timer);
          call.reject(new Error(`Firefox BiDi socket closed before ${call.method} completed`));
        }
        pending.clear();
      });
      sock.addEventListener('message', (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg.id === 'number') {
          const call = pending.get(msg.id);
          if (!call) return;
          pending.delete(msg.id);
          clearTimeout(call.timer);
          if (msg.type === 'error') {
            call.reject(
              new Error(
                `Firefox BiDi ${call.method} failed (${String(msg.error ?? 'error')}): ${String(msg.message ?? 'unknown')}`,
              ),
            );
          } else {
            call.resolve((msg.result && typeof msg.result === 'object' ? msg.result : {}) as Record<string, unknown>);
          }
          return;
        }
        if (msg.type === 'event' && typeof msg.method === 'string') {
          const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
          if (msg.method === 'browsingContext.userPromptOpened') {
            const rawType = String(params.type ?? 'alert').toLowerCase();
            const type: WebDriverDialogEvent['type'] =
              rawType === 'confirm' || rawType === 'prompt' ? rawType : 'alert';
            dialogs.push({
              type,
              message: String(params.message ?? ''),
              ts: Date.now(),
            });
            const promptCtx = typeof params.context === 'string' ? params.context : contextId;
            if (promptCtx) {
              void sendBiDi('browsingContext.handleUserPrompt', { context: promptCtx, accept: false }, 3_000).catch(
                () => {},
              );
            }
          } else if (msg.method === 'log.entryAdded') {
            const kind = String(params.type ?? '');
            const level = String(params.level ?? '').toLowerCase();
            const text = String(params.text ?? '');
            const ts = typeof params.timestamp === 'number' ? params.timestamp : Date.now();
            if (kind === 'javascript' && level === 'error') {
              exceptions.push({ message: text || 'Uncaught JavaScript error', ts });
            } else if (level === 'error' || level === 'warn' || level === 'warning') {
              consoleErrors.push({
                level: level === 'error' ? 'error' : 'warn',
                text,
                ts,
              });
            }
          } else if (msg.method === 'network.responseCompleted') {
            const req = (params.request && typeof params.request === 'object'
              ? params.request
              : {}) as Record<string, unknown>;
            const resp = (params.response && typeof params.response === 'object'
              ? params.response
              : {}) as Record<string, unknown>;
            const url = String(resp.url ?? req.url ?? '');
            const status = typeof resp.status === 'number' ? resp.status : 0;
            const method = String(req.method ?? 'GET').toUpperCase();
            const contentType = String(resp.mimeType ?? '');
            if (url && status > 0) {
              responses.push({ method, url, status, contentType, ts: Date.now() });
            }
          }
        }
      });
    });

    // 3. Create BiDi session + obtain browsing context + subscribe to events + register preload runtime
    const sessionRes = await sendBiDi('session.new', { capabilities: {} }, 10_000);
    const caps = (sessionRes.capabilities && typeof sessionRes.capabilities === 'object'
      ? sessionRes.capabilities
      : {}) as Record<string, unknown>;
    if (typeof caps.browserVersion === 'string' && caps.browserVersion) {
      resolvedBrowserName = `${baseName} ${caps.browserVersion}`;
    }

    const tree = await sendBiDi('browsingContext.getTree', {}, 10_000);
    const contexts = Array.isArray(tree.contexts) ? (tree.contexts as Array<{ context?: string }>) : [];
    if (!contexts[0]?.context) {
      throw new Error('Firefox BiDi did not return an initial browsing context.');
    }
    contextId = contexts[0].context;

    await sendBiDi(
      'session.subscribe',
      {
        events: ['log.entryAdded', 'network.responseCompleted', 'browsingContext.userPromptOpened'],
      },
      10_000,
    );

    const runtimeSrc = getRuntimeBundleSource();
    await sendBiDi(
      'script.addPreloadScript',
      {
        functionDeclaration: `() => { try { ${runtimeSrc} } catch {} }`,
      },
      10_000,
    ).catch(() => {});
  } catch (err) {
    await cleanup();
    const hint = stderrTail.trim() ? `\nFirefox stderr:\n${stderrTail.trim()}` : '';
    throw new Error(
      `Failed to launch ${baseName} via WebDriver BiDi: ${err instanceof Error ? err.message : String(err)}${hint}`,
    );
  }

  const evaluate = async <T = unknown>(expression: string): Promise<T> => {
    const wrapped = `(() => {
      try {
        const __v = (${expression});
        if (__v === undefined) return '__RATTLE_UNDEF__';
        return JSON.stringify(__v);
      } catch (e) {
        return '__RATTLE_ERR__:' + String(e && e.message ? e.message : e);
      }
    })()`;
    const res = await sendBiDi(
      'script.evaluate',
      {
        expression: wrapped,
        target: { context: contextId },
        awaitPromise: false,
      },
      15_000,
    );
    if (res.type === 'exception') {
      const details = (res.exceptionDetails && typeof res.exceptionDetails === 'object'
        ? res.exceptionDetails
        : {}) as Record<string, unknown>;
      throw new Error(`Firefox script exception: ${String(details.text ?? 'unknown')}`);
    }
    const rv = (res.result && typeof res.result === 'object' ? res.result : {}) as {
      type?: string;
      value?: unknown;
    };
    const rawStr = typeof rv.value === 'string' ? rv.value : '__RATTLE_UNDEF__';
    if (rawStr === '__RATTLE_UNDEF__') return undefined as T;
    if (rawStr.startsWith('__RATTLE_ERR__:')) {
      throw new Error(rawStr.slice('__RATTLE_ERR__:'.length));
    }
    return JSON.parse(rawStr) as T;
  };

  const evaluateStatement = async (script: string): Promise<void> => {
    const wrapped = `(() => { ${script}; return 'ok'; })()`;
    await sendBiDi(
      'script.evaluate',
      {
        expression: wrapped,
        target: { context: contextId },
        awaitPromise: false,
      },
      15_000,
    );
  };

  const ensureRuntimeMounted = async (): Promise<void> => {
    const mounted = await evaluate<boolean>('Boolean(window.__rattle)').catch(() => false);
    if (!mounted) {
      await evaluateStatement(getRuntimeBundleSource());
    }
    await evaluateStatement(
      `window.__rattle && window.__rattle.installWsGuard(${JSON.stringify(options.targetOrigin)}, ${JSON.stringify(options.allowWrites)}, true, ${JSON.stringify(options.allowDestructive)})`,
    ).catch(() => {});
  };

  const drainRuntimeTelemetry = async (): Promise<void> => {
    const tel = await evaluate<{
      exceptions: WebDriverExceptionEvent[];
      consoleErrors: WebDriverConsoleErrorEvent[];
    } | null>('window.__rattle && window.__rattle.drainRuntimeTelemetry ? window.__rattle.drainRuntimeTelemetry() : null').catch(
      () => null,
    );
    if (!tel) return;
    for (const ex of tel.exceptions ?? []) {
      if (!exceptions.some((existing) => existing.message === ex.message && Math.abs(existing.ts - ex.ts) < 500)) {
        exceptions.push(ex);
      }
    }
    for (const ce of tel.consoleErrors ?? []) {
      if (!consoleErrors.some((existing) => existing.text === ce.text && Math.abs(existing.ts - ce.ts) < 500)) {
        consoleErrors.push(ce);
      }
    }
  };

  const adapter: WebDriverBrowserAdapter = {
    engine: 'firefox',
    browserName: resolvedBrowserName,
    isolationMode: 'loopback-proxy+bidi',
    targetOrigin: options.targetOrigin,
    navigationOrigin: options.targetOrigin,
    dialogs,
    exceptions,
    consoleErrors,
    responses,

    async navigate(targetUrl: string, timeoutMs = 25_000): Promise<void> {
      await sendBiDi(
        'browsingContext.navigate',
        { context: contextId, url: targetUrl, wait: 'complete' },
        timeoutMs,
      );
      await sleep(160);
      await ensureRuntimeMounted();
    },

    evaluate,
    evaluateStatement,

    async setViewport(width: number, height: number): Promise<void> {
      await sendBiDi(
        'browsingContext.setViewport',
        {
          context: contextId,
          viewport: { width: Math.round(width), height: Math.round(height) },
        },
        10_000,
      );
      await sleep(80);
    },

    async moveMouse(x: number, y: number): Promise<void> {
      await sendBiDi(
        'input.performActions',
        {
          context: contextId,
          actions: [
            {
              type: 'pointer',
              id: 'mouse',
              parameters: { pointerType: 'mouse' },
              actions: [{ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration: 0 }],
            },
          ],
        },
        10_000,
      );
    },

    async clickAt(x: number, y: number): Promise<void> {
      const ix = Math.round(x);
      const iy = Math.round(y);
      await sendBiDi(
        'input.performActions',
        {
          context: contextId,
          actions: [
            {
              type: 'pointer',
              id: 'mouse',
              parameters: { pointerType: 'mouse' },
              actions: [
                { type: 'pointerMove', origin: 'viewport', x: ix, y: iy, duration: 0 },
                { type: 'pointerDown', button: 0 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        },
        10_000,
      );
    },

    async pressKey(key: string): Promise<void> {
      const val = mapKeyToWebDriverCode(key);
      await sendBiDi(
        'input.performActions',
        {
          context: contextId,
          actions: [
            {
              type: 'key',
              id: 'keyboard',
              actions: [
                { type: 'keyDown', value: val },
                { type: 'keyUp', value: val },
              ],
            },
          ],
        },
        10_000,
      );
    },

    async captureScreenshot(): Promise<string | undefined> {
      try {
        const res = await sendBiDi('browsingContext.captureScreenshot', { context: contextId }, 10_000);
        return typeof res.data === 'string' && res.data.length > 0 ? res.data : undefined;
      } catch {
        return undefined;
      }
    },

    drainRuntimeTelemetry,
    toTargetUrl: (u) => u,
    toBrowserUrl: (u) => u,
    close: cleanup,
  };

  return adapter;
}

export function attachProxyResponseObserver(
  responses: WebDriverResponseEvent[],
): (ev: ProxyResponseEvent) => void {
  return (ev: ProxyResponseEvent) => {
    responses.push({
      method: ev.method,
      url: ev.url,
      status: ev.status,
      contentType: ev.contentType,
      ts: ev.ts,
    });
  };
}
