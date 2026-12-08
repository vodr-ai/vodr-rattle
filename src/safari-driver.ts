import { spawn, type ChildProcess } from 'node:child_process';
import {
  allocateFreePort,
  destroyChildStdio,
  discoverSafariDriverBinary,
  terminateBrowserProcess,
} from './browser.js';
import { sleep } from './cdp.js';
import type {
  WebDriverBrowserAdapter,
  WebDriverConsoleErrorEvent,
  WebDriverDialogEvent,
  WebDriverExceptionEvent,
  WebDriverResponseEvent,
} from './firefox-bidi.js';
import type { LoopbackGuardProxy } from './proxy.js';
import { getRuntimeBundleSource } from './runtime-loader.js';

export interface SafariDriverLaunchOptions {
  targetOrigin: string;
  proxy: LoopbackGuardProxy;
  allowWrites: boolean;
  allowDestructive: boolean;
  timeoutMs?: number;
}

const SAFARI_ENABLE_HINT =
  'Safari Remote Automation is disabled or unauthorized. Enable it once via:\n' +
  '  safaridriver --enable\n' +
  '(or Safari -> Settings -> Developer -> Allow Remote Automation).';

function isSafariAuthorizationError(status: number, bodyText: string): boolean {
  return (
    status === 403 ||
    /Allow Remote Automation|not enabled|not allowed|must enable|Remote Automation/i.test(bodyText)
  );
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
 * Zero-dependency macOS Safari W3C WebDriver session over `safaridriver` + Node >= 22 native `fetch`.
 * Routes all same-origin HTTP & WebSocket traffic through `LoopbackGuardProxy` in reverse-proxy
 * gateway mode (`0` macOS system proxy mutations, `0` server DB writes in default read-only mode).
 */
export async function launchSafariDriverSession(
  options: SafariDriverLaunchOptions,
): Promise<WebDriverBrowserAdapter> {
  const { executablePath, browserName: baseName } = discoverSafariDriverBinary();
  const driverPort = await allocateFreePort();
  const driverBase = `http://127.0.0.1:${driverPort}`;

  let child: ChildProcess | null = spawn(executablePath, ['-p', String(driverPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  });

  let stderrTail = '';
  let spawnFailure: Error | null = null;
  let cleanedUp = false;
  let sessionId = '';
  let resolvedBrowserName = baseName;
  let closePromise: Promise<void> | null = null;

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });
  child.once('error', (err) => {
    spawnFailure = err instanceof Error ? err : new Error(String(err));
  });
  child.once('exit', (code, signal) => {
    if (!cleanedUp && !spawnFailure) {
      spawnFailure = new Error(
        `safaridriver exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
      );
    }
  });

  const dialogs: WebDriverDialogEvent[] = [];
  const exceptions: WebDriverExceptionEvent[] = [];
  const consoleErrors: WebDriverConsoleErrorEvent[] = [];
  const responses: WebDriverResponseEvent[] = [];

  const wdFetch = async <T = unknown>(
    endpoint: string,
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    body?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${driverBase}${endpoint}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // non-JSON response
      }
      if (!resp.ok) {
        if (isSafariAuthorizationError(resp.status, text)) {
          throw new Error(SAFARI_ENABLE_HINT);
        }
        const errVal = (parsed.value && typeof parsed.value === 'object'
          ? parsed.value
          : {}) as Record<string, unknown>;
        const errCode = String(errVal.error ?? `HTTP ${resp.status}`);
        const errMsg = String(errVal.message ?? text.slice(0, 300));
        throw new Error(`Safari WebDriver ${method} ${endpoint} failed (${errCode}): ${errMsg}`);
      }
      return parsed.value as T;
    } finally {
      clearTimeout(timer);
    }
  };

  const tryHandleUnexpectedAlert = async (): Promise<boolean> => {
    if (!sessionId) return false;
    try {
      const alertText = await wdFetch<string>(`/session/${sessionId}/alert/text`, 'GET', undefined, 2_000);
      dialogs.push({
        type: 'alert',
        message: typeof alertText === 'string' ? alertText : '',
        ts: Date.now(),
      });
      await wdFetch(`/session/${sessionId}/alert/dismiss`, 'POST', {}, 2_000).catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const cleanup = (): Promise<void> => {
    if (closePromise) return closePromise;
    cleanedUp = true;
    closePromise = (async () => {
      try {
        if (sessionId) {
          const sid = sessionId;
          sessionId = '';
          await wdFetch(`/session/${sid}`, 'DELETE', undefined, 4_000).catch(() => {});
        }
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          await terminateBrowserProcess(child, 2_000).catch(() => {});
        } else {
          destroyChildStdio(child);
        }
        child = null;
      }
    })();
    return closePromise;
  };

  try {
    // 1. Wait for safaridriver HTTP listener to accept connections
    const readyDeadline = Date.now() + Math.min(8_000, options.timeoutMs ?? 8_000);
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (spawnFailure) throw spawnFailure;
      try {
        const res = await fetch(`${driverBase}/status`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // still booting
      }
      await sleep(100);
    }
    if (!ready) {
      throw new Error(`Timed out waiting for safaridriver on port ${driverPort}.`);
    }

    // 2. Create WebDriver session (fail fast if Remote Automation is disabled!)
    const sessionRes = await wdFetch<{
      sessionId?: string;
      capabilities?: Record<string, unknown>;
    }>(
      '/session',
      'POST',
      {
        capabilities: {
          alwaysMatch: {
            browserName: 'safari',
            unhandledPromptBehavior: 'dismiss',
          },
        },
      },
      12_000,
    );

    if (!sessionRes?.sessionId) {
      throw new Error(SAFARI_ENABLE_HINT);
    }
    sessionId = sessionRes.sessionId;
    const caps = sessionRes.capabilities ?? {};
    if (typeof caps.browserVersion === 'string' && caps.browserVersion) {
      resolvedBrowserName = `${baseName} ${caps.browserVersion}`;
    }
  } catch (err) {
    await cleanup();
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('safaridriver --enable')) {
      throw err;
    }
    const hint = stderrTail.trim() ? `\nsafaridriver stderr:\n${stderrTail.trim()}` : '';
    throw new Error(`Failed to launch Safari via safaridriver: ${msg}${hint}`);
  }

  const proxyOrigin = options.proxy.proxyUrl;
  const targetOrigin = options.targetOrigin;

  const toBrowserUrl = (url: string): string => {
    try {
      const u = new URL(url, targetOrigin);
      if (u.origin === targetOrigin) {
        return `${proxyOrigin}${u.pathname}${u.search}${u.hash}`;
      }
      return u.toString();
    } catch {
      return url;
    }
  };

  const toTargetUrl = (url: string): string => {
    try {
      const u = new URL(url, proxyOrigin);
      if (u.origin === proxyOrigin) {
        return `${targetOrigin}${u.pathname}${u.search}${u.hash}`;
      }
      return u.toString();
    } catch {
      return url;
    }
  };

  const evaluate = async <T = unknown>(expression: string): Promise<T> => {
    const script = `try {
      const __v = (${expression});
      if (__v === undefined) return '__RATTLE_UNDEF__';
      return JSON.stringify(__v);
    } catch (e) {
      return '__RATTLE_ERR__:' + String(e && e.message ? e.message : e);
    }`;
    let raw: unknown;
    try {
      raw = await wdFetch<string>(`/session/${sessionId}/execute/sync`, 'POST', { script, args: [] }, 15_000);
    } catch (err) {
      if (await tryHandleUnexpectedAlert()) {
        raw = await wdFetch<string>(`/session/${sessionId}/execute/sync`, 'POST', { script, args: [] }, 15_000);
      } else {
        throw err;
      }
    }
    const rawStr = typeof raw === 'string' ? raw : '__RATTLE_UNDEF__';
    if (rawStr === '__RATTLE_UNDEF__') return undefined as T;
    if (rawStr.startsWith('__RATTLE_ERR__:')) {
      throw new Error(rawStr.slice('__RATTLE_ERR__:'.length));
    }
    return JSON.parse(rawStr) as T;
  };

  const evaluateStatement = async (scriptBody: string): Promise<void> => {
    const script = `${scriptBody}\nreturn 'ok';`;
    try {
      await wdFetch(`/session/${sessionId}/execute/sync`, 'POST', { script, args: [] }, 15_000);
    } catch (err) {
      if (await tryHandleUnexpectedAlert()) {
        await wdFetch(`/session/${sessionId}/execute/sync`, 'POST', { script, args: [] }, 15_000);
      } else {
        throw err;
      }
    }
  };

  const ensureRuntimeMounted = async (): Promise<void> => {
    const mounted = await evaluate<boolean>('Boolean(window.__rattle)').catch(() => false);
    if (!mounted) {
      await evaluateStatement(getRuntimeBundleSource());
    }
    await evaluateStatement(
      `window.__rattle && window.__rattle.installReverseProxyClientGuard && window.__rattle.installReverseProxyClientGuard(${JSON.stringify(proxyOrigin)});` +
        `window.__rattle && window.__rattle.installWsGuard(${JSON.stringify(proxyOrigin)}, ${JSON.stringify(options.allowWrites)}, true, ${JSON.stringify(options.allowDestructive)});`,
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
      exceptions.push(ex);
    }
    for (const ce of tel.consoleErrors ?? []) {
      consoleErrors.push(ce);
    }
  };

  const adapter: WebDriverBrowserAdapter = {
    engine: 'safari',
    browserName: resolvedBrowserName,
    isolationMode: 'reverse-loopback-proxy',
    targetOrigin,
    navigationOrigin: proxyOrigin,
    dialogs,
    exceptions,
    consoleErrors,
    responses,

    async navigate(targetUrl: string, timeoutMs = 25_000): Promise<void> {
      const navUrl = toBrowserUrl(targetUrl);
      await wdFetch(`/session/${sessionId}/url`, 'POST', { url: navUrl }, timeoutMs);
      await sleep(70);
      await ensureRuntimeMounted();
    },

    evaluate,
    evaluateStatement,

    async setViewport(width: number, height: number): Promise<void> {
      const targetW = Math.round(width);
      const targetH = Math.round(height);
      await wdFetch(`/session/${sessionId}/window/rect`, 'POST', { width: targetW, height: targetH }, 8_000).catch(
        () => {},
      );
      await sleep(80);
      // Adjust for macOS Safari window chrome delta if outerWidth > innerWidth
      const dims = await evaluate<{ iw: number; ow: number; ih: number; oh: number }>(
        '({ iw: window.innerWidth, ow: window.outerWidth, ih: window.innerHeight, oh: window.outerHeight })',
      ).catch(() => null);
      if (dims && dims.iw > 0 && Math.abs(dims.iw - targetW) > 2) {
        const frameW = Math.max(0, dims.ow - dims.iw);
        const frameH = Math.max(0, dims.oh - dims.ih);
        await wdFetch(
          `/session/${sessionId}/window/rect`,
          'POST',
          { width: targetW + frameW, height: targetH + frameH },
          8_000,
        ).catch(() => {});
        await sleep(60);
      }
    },

    async moveMouse(x: number, y: number): Promise<void> {
      await wdFetch(
        `/session/${sessionId}/actions`,
        'POST',
        {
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
      const hasFocus = await evaluate<boolean>('document.hasFocus()').catch(() => true);
      if (!hasFocus) {
        // On macOS, safaridriver silently no-ops both W3C /actions and /element/.../click
        // whenever Safari is not the frontmost application. Dispatch a coordinate-targeted
        // pointer + click sequence (descending into shadow roots and same-origin iframes)
        // without stealing OS focus from the user.
        try {
          await evaluateStatement(`(() => {
            let doc = document;
            let cx = ${ix};
            let cy = ${iy};
            let target = doc.elementFromPoint(cx, cy);
            for (let depth = 0; depth < 6 && target; depth += 1) {
              if (target.shadowRoot && typeof target.shadowRoot.elementFromPoint === 'function') {
                const inner = target.shadowRoot.elementFromPoint(cx, cy);
                if (inner && inner !== target) { target = inner; continue; }
              }
              if (target.tagName === 'IFRAME') {
                try {
                  const idoc = target.contentDocument;
                  if (idoc) {
                    const ir = target.getBoundingClientRect();
                    cx = cx - ir.left;
                    cy = cy - ir.top;
                    doc = idoc;
                    target = doc.elementFromPoint(cx, cy);
                    continue;
                  }
                } catch { break; }
              }
              break;
            }
            if (!target) return;
            const win = doc.defaultView || window;
            const PointerEv = win.PointerEvent || win.MouseEvent;
            const MouseEv = win.MouseEvent;
            const opts = { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy, button: 0 };
            try { target.dispatchEvent(new PointerEv('pointerdown', opts)); } catch {}
            try { target.dispatchEvent(new MouseEv('mousedown', opts)); } catch {}
            try { target.dispatchEvent(new PointerEv('pointerup', opts)); } catch {}
            try { target.dispatchEvent(new MouseEv('mouseup', opts)); } catch {}
            if (typeof target.click === 'function') {
              target.click();
            } else {
              target.dispatchEvent(new MouseEv('click', opts));
            }
          })()`);
        } catch (err) {
          if (!(await tryHandleUnexpectedAlert())) {
            throw err;
          }
        }
        return;
      }
      try {
        await wdFetch(
          `/session/${sessionId}/actions`,
          'POST',
          {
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
      } catch (err) {
        if (!(await tryHandleUnexpectedAlert())) {
          throw err;
        }
      }
    },

    async pressKey(key: string): Promise<void> {
      const val = mapKeyToWebDriverCode(key);
      await wdFetch(
        `/session/${sessionId}/actions`,
        'POST',
        {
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
        const b64 = await wdFetch<string>(`/session/${sessionId}/screenshot`, 'GET', undefined, 10_000);
        return typeof b64 === 'string' && b64.length > 0 ? b64 : undefined;
      } catch {
        return undefined;
      }
    },

    drainRuntimeTelemetry,
    toTargetUrl,
    toBrowserUrl,
    close: cleanup,
  };

  return adapter;
}
