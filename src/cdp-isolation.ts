import { CdpClient, sleep } from './cdp.js';
import { checkDestructiveControl, DESTRUCTIVE_TERMS } from './guards.js';
import {
  isLoopbackOrPrivateHost,
  resolveEffectiveHttpMethod,
  STUBBABLE_WRITE_METHODS,
  type LoopbackGuardProxy,
  type ProxyEvent,
} from './proxy.js';
import { getRuntimeBundleSource } from './runtime-loader.js';
import type { TraceEventInput } from './trace.js';
import type { BoundingBox, IsolationMode, SkippedControl, WriteAttemptSummary } from './types.js';

export const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CreatedPageTarget {
  targetId: string;
  url: string;
  openerId: string;
  ts: number;
}

export interface CdpDialogRecord {
  type: string;
  message: string;
  ts: number;
}

export interface TabTraceSink {
  getRoute: () => string;
  emitTrace: (ev: TraceEventInput) => void;
}

function safeOriginOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * Self-contained Window & Worker WebSocket + WebSocketStream wire guard (Sec R2-2, FA1-2).
 * Used for dedicated/shared/service workers (which lack `window`/`document`)
 * and as the minimal pre-login guard during `--login` before `dist/runtime.bundle.js` mounts.
 */
export function buildWorkerWsGuardScript(
  targetOrigin: string,
  allowWrites: boolean,
  initiallyActive: boolean,
  allowDestructive = false,
): string {
  return `(() => {
  const cfgOrigin = ${JSON.stringify(targetOrigin)};
  const cfgAllowWrites = ${JSON.stringify(allowWrites)};
  const cfgActive = ${JSON.stringify(initiallyActive)};
  const cfgAllowDestructive = ${JSON.stringify(allowDestructive)};
  const DESTRUCTIVE_TERMS = ${JSON.stringify(DESTRUCTIVE_TERMS)};
  const CJK_DESTRUCTIVE_TERMS = ['削除', '删除'];

  if (globalThis.__vodrRattleWsGuard && globalThis.__vodrRattleWsGuard.installed) {
    globalThis.__vodrRattleWsGuard.targetOrigin = cfgOrigin;
    globalThis.__vodrRattleWsGuard.allowWrites = cfgAllowWrites;
    globalThis.__vodrRattleWsGuard.active = cfgActive;
    globalThis.__vodrRattleWsGuard.allowDestructive = cfgAllowDestructive;
    return;
  }

  const RealWebSocket = typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : null;
  const RealWebSocketStream = typeof globalThis.WebSocketStream === 'function' ? globalThis.WebSocketStream : null;
  const RealWritableStream = typeof globalThis.WritableStream === 'function' ? globalThis.WritableStream : null;
  if (!RealWebSocket && !RealWebSocketStream) return;

  const origProtoSend =
    RealWebSocket && RealWebSocket.prototype && typeof RealWebSocket.prototype.send === 'function'
      ? RealWebSocket.prototype.send
      : null;
  const origStreamOpenedDesc =
    RealWebSocketStream && RealWebSocketStream.prototype
      ? Object.getOwnPropertyDescriptor(RealWebSocketStream.prototype, 'opened') || null
      : null;
  const origStreamOpenedGet =
    origStreamOpenedDesc && typeof origStreamOpenedDesc.get === 'function'
      ? origStreamOpenedDesc.get
      : null;

  const passiveSockets = new WeakMap();
  const passiveStreams = new WeakMap();
  const inertStreams = new WeakMap();

  const blocked = Array.isArray(globalThis.__vodrRattleWsBlocked)
    ? globalThis.__vodrRattleWsBlocked
    : [];
  globalThis.__vodrRattleWsBlocked = blocked;

  const compiledDestructiveRules = DESTRUCTIVE_TERMS.map((term) => {
    const escaped = term.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\s+/g, '\\\\s+');
    return new RegExp('(?:^|\\\\s)' + escaped + '(?:$|\\\\s)', 'iu');
  });

  function safePercentDecode(raw) {
    let current = String(raw || '');
    for (let pass = 0; pass < 4; pass += 1) {
      let next;
      try {
        next = decodeURIComponent(current);
      } catch {
        next = current.replace(/%([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
      if (next === current) break;
      current = next;
    }
    return current;
  }

  function isDestructiveWsUrl(urlStr) {
    const decoded = safePercentDecode(urlStr);
    if (!decoded) return false;
    for (let i = 0; i < CJK_DESTRUCTIVE_TERMS.length; i += 1) {
      if (decoded.indexOf(CJK_DESTRUCTIVE_TERMS[i]) !== -1) return true;
    }
    const normalized = decoded
      .normalize('NFKC')
      .replace(/[\\u200B-\\u200D\\uFEFF\\u00AD]/g, '')
      .replace(/dropdown/gi, 'dropdownmenu')
      .replace(/drop[\\s_-]*shadow/gi, 'dropshadowcss')
      .replace(/drag[\\s_-]*and[\\s_-]*drop/gi, 'draganddropui')
      .replace(/drop[\\s_-]*zone/gi, 'dropzoneui')
      .replace(/backdrop/gi, 'backdropcss')
      .replace(/([\\p{Ll}\\p{N}])([\\p{Lu}])/gu, '$1 $2')
      .replace(/[^\\p{L}\\p{N}\\s]+/gu, ' ')
      .replace(/\\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (!normalized) return false;
    for (let i = 0; i < compiledDestructiveRules.length; i += 1) {
      if (compiledDestructiveRules[i].test(normalized)) return true;
    }
    return false;
  }

  const state = {
    targetOrigin: cfgOrigin,
    allowWrites: cfgAllowWrites,
    active: cfgActive,
    allowDestructive: cfgAllowDestructive,
    installed: true,
    restore() {
      if (RealWebSocket) {
        if (origProtoSend && RealWebSocket.prototype) {
          try {
            Object.defineProperty(RealWebSocket.prototype, 'send', {
              value: origProtoSend,
              writable: true,
              configurable: true,
            });
          } catch {
            try { RealWebSocket.prototype.send = origProtoSend; } catch {}
          }
        }
        try {
          Object.defineProperty(globalThis, 'WebSocket', {
            value: RealWebSocket,
            writable: true,
            configurable: true,
          });
        } catch {
          try { globalThis.WebSocket = RealWebSocket; } catch {}
        }
      }
      if (RealWebSocketStream) {
        if (origStreamOpenedDesc && RealWebSocketStream.prototype) {
          try {
            Object.defineProperty(RealWebSocketStream.prototype, 'opened', origStreamOpenedDesc);
          } catch {}
        }
        try {
          Object.defineProperty(globalThis, 'WebSocketStream', {
            value: RealWebSocketStream,
            writable: true,
            configurable: true,
          });
        } catch {
          try { globalThis.WebSocketStream = RealWebSocketStream; } catch {}
        }
      }
      try { delete globalThis.__vodrRattleWsGuard; } catch {}
      try { delete globalThis.__vodrRattleWsBlocked; } catch {}
    },
  };
  globalThis.__vodrRattleWsGuard = state;

  function recordBlocked(urlStr, crossOrigin, action, destructive) {
    if (blocked.length < 100) {
      blocked.push({
        url: String(urlStr),
        crossOrigin: Boolean(crossOrigin),
        action: action,
        destructive: Boolean(destructive),
      });
    }
  }

  function evaluateWsPolicy(rawUrl, protoList) {
    const baseHref = (typeof location !== 'undefined' && location && location.href)
      ? location.href
      : state.targetOrigin;
    let wsUrl = null;
    let isCrossOrigin = true;
    try {
      wsUrl = new URL(rawUrl, baseHref);
      const proto = wsUrl.protocol.toLowerCase();
      const httpProto =
        (proto === 'wss:' || proto === 'https:')
          ? 'https:'
          : (proto === 'ws:' || proto === 'http:')
            ? 'http:'
            : '';
      if (httpProto) {
        const equivOrigin = new URL(httpProto + '//' + wsUrl.host).origin;
        isCrossOrigin = equivOrigin !== state.targetOrigin;
      }
    } catch {
      wsUrl = null;
      isCrossOrigin = true;
    }

    const resolvedUrlStr = wsUrl ? wsUrl.toString() : rawUrl;
    const isDestructive = !state.allowDestructive && isDestructiveWsUrl(resolvedUrlStr);
    const isKnownHmrPath = Boolean(
      wsUrl &&
      /^\\/(?:__vite_hmr|vite(?:\\/|$)|_next\\/webpack-hmr(?:\\/|$)|sockjs-node(?:\\/|$)|webpack-dev-server(?:\\/|$))/i.test(wsUrl.pathname),
    );
    const isRootWithHmrProto = Boolean(
      wsUrl &&
      (wsUrl.pathname === '/' || wsUrl.pathname === '/ws') &&
      protoList.some((p) => /^(?:vite-hmr|webpack-hmr)$/i.test(p.trim())),
    );
    const isHmrDevSocket = Boolean(wsUrl && !isCrossOrigin && !isDestructive && (isKnownHmrPath || isRootWithHmrProto));
    const isBlocked = isCrossOrigin || isDestructive || (!state.allowWrites && !isHmrDevSocket);

    return {
      resolvedUrlStr,
      isCrossOrigin,
      isDestructive,
      isHmrDevSocket,
      isBlocked,
    };
  }

  if (RealWebSocket) {
    if (origProtoSend && RealWebSocket.prototype) {
      try {
        Object.defineProperty(RealWebSocket.prototype, 'send', {
          value: function send(data) {
            if (state.active && !state.allowWrites && passiveSockets.has(this)) {
              recordBlocked(passiveSockets.get(this), false, 'send', false);
              return;
            }
            return origProtoSend.call(this, data);
          },
          writable: true,
          configurable: true,
        });
      } catch {}
    }

    function createInertWebSocket(urlStr, isCrossOrigin, isDestructive) {
      const listeners = new Map();
      let _onopen = null;
      let _onmessage = null;
      let _onerror = null;
      let _onclose = null;
      let _binaryType = 'blob';

      const stub = Object.create(RealWebSocket.prototype);

      function addEventListener(type, listener, options) {
        if (typeof listener !== 'function' && (!listener || typeof listener.handleEvent !== 'function')) return;
        const key = String(type);
        let list = listeners.get(key);
        if (!list) {
          list = [];
          listeners.set(key, list);
        }
        const once = Boolean(options && typeof options === 'object' && options.once);
        if (!list.some((entry) => entry.listener === listener)) {
          list.push({ listener, once });
        }
      }

      function removeEventListener(type, listener) {
        const list = listeners.get(String(type));
        if (!list) return;
        const idx = list.findIndex((entry) => entry.listener === listener);
        if (idx !== -1) list.splice(idx, 1);
      }

      function dispatchEvent(ev) {
        if (!ev || typeof ev.type !== 'string') return true;
        const type = ev.type;
        const propHandler =
          type === 'open' ? _onopen
          : type === 'message' ? _onmessage
          : type === 'error' ? _onerror
          : type === 'close' ? _onclose
          : null;
        if (typeof propHandler === 'function') {
          try { propHandler.call(stub, ev); } catch {}
        }
        const list = listeners.get(type);
        if (list && list.length > 0) {
          const snapshot = list.slice();
          for (const entry of snapshot) {
            if (entry.once) removeEventListener(type, entry.listener);
            try {
              if (typeof entry.listener === 'function') entry.listener.call(stub, ev);
              else if (entry.listener && typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(ev);
            } catch {}
          }
        }
        return !ev.defaultPrevented;
      }

      Object.defineProperties(stub, {
        url: { value: urlStr, enumerable: true, configurable: true },
        readyState: { value: 3, enumerable: true, configurable: true },
        bufferedAmount: { value: 0, enumerable: true, configurable: true },
        extensions: { value: '', enumerable: true, configurable: true },
        protocol: { value: '', enumerable: true, configurable: true },
        CONNECTING: { value: 0, enumerable: true },
        OPEN: { value: 1, enumerable: true },
        CLOSING: { value: 2, enumerable: true },
        CLOSED: { value: 3, enumerable: true },
        binaryType: {
          get() { return _binaryType; },
          set(v) { _binaryType = String(v); },
          enumerable: true,
          configurable: true,
        },
        onopen: {
          get() { return _onopen; },
          set(v) { _onopen = typeof v === 'function' ? v : null; },
          enumerable: true,
          configurable: true,
        },
        onmessage: {
          get() { return _onmessage; },
          set(v) { _onmessage = typeof v === 'function' ? v : null; },
          enumerable: true,
          configurable: true,
        },
        onerror: {
          get() { return _onerror; },
          set(v) { _onerror = typeof v === 'function' ? v : null; },
          enumerable: true,
          configurable: true,
        },
        onclose: {
          get() { return _onclose; },
          set(v) { _onclose = typeof v === 'function' ? v : null; },
          enumerable: true,
          configurable: true,
        },
        addEventListener: { value: addEventListener, enumerable: true, configurable: true },
        removeEventListener: { value: removeEventListener, enumerable: true, configurable: true },
        dispatchEvent: { value: dispatchEvent, enumerable: true, configurable: true },
        close: { value: function close() {}, enumerable: true, configurable: true },
        send: {
          value: function send() {
            recordBlocked(urlStr, isCrossOrigin, 'send', isDestructive);
          },
          enumerable: true,
          configurable: true,
        },
      });

      setTimeout(() => {
        try {
          const ev = typeof CloseEvent === 'function'
            ? new CloseEvent('close', { code: 1000, reason: 'Blocked by Vodr Rattle wire guard', wasClean: false })
            : new Event('close');
          dispatchEvent(ev);
        } catch {}
      }, 0);

      return stub;
    }

    function GuardedWebSocket(url, protocols) {
      if (!new.target) {
        throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
      }
      if (!state.active) {
        return protocols !== undefined ? new RealWebSocket(url, protocols) : new RealWebSocket(url);
      }

      const rawUrl = String(url);
      const protoList = Array.isArray(protocols)
        ? protocols.map((p) => String(p))
        : typeof protocols === 'string'
          ? [protocols]
          : [];
      const policy = evaluateWsPolicy(rawUrl, protoList);

      if (policy.isBlocked) {
        recordBlocked(policy.resolvedUrlStr, policy.isCrossOrigin, 'connect', policy.isDestructive);
        return createInertWebSocket(policy.resolvedUrlStr, policy.isCrossOrigin, policy.isDestructive);
      }

      const realWs = protocols !== undefined ? new RealWebSocket(url, protocols) : new RealWebSocket(url);
      if (policy.isHmrDevSocket && !state.allowWrites) {
        passiveSockets.set(realWs, policy.resolvedUrlStr);
        try {
          Object.defineProperty(realWs, 'send', {
            value: function send() {
              recordBlocked(policy.resolvedUrlStr, false, 'send', false);
            },
            writable: true,
            configurable: true,
          });
        } catch {}
      }
      return realWs;
    }

    GuardedWebSocket.CONNECTING = 0;
    GuardedWebSocket.OPEN = 1;
    GuardedWebSocket.CLOSING = 2;
    GuardedWebSocket.CLOSED = 3;
    GuardedWebSocket.prototype = RealWebSocket.prototype;

    try {
      Object.defineProperty(globalThis, 'WebSocket', {
        value: GuardedWebSocket,
        writable: true,
        configurable: true,
      });
    } catch {
      globalThis.WebSocket = GuardedWebSocket;
    }
  }

  if (RealWebSocketStream) {
    if (origStreamOpenedDesc && origStreamOpenedGet && RealWebSocketStream.prototype) {
      try {
        Object.defineProperty(RealWebSocketStream.prototype, 'opened', {
          get() {
            if (inertStreams.has(this)) {
              return inertStreams.get(this);
            }
            if (state.active && !state.allowWrites && passiveStreams.has(this)) {
              return passiveStreams.get(this);
            }
            return origStreamOpenedGet.call(this);
          },
          enumerable: origStreamOpenedDesc.enumerable !== false,
          configurable: true,
        });
      } catch {}
    }

    function createInertWebSocketStream(urlStr) {
      const stub = Object.create(RealWebSocketStream.prototype);
      const err = typeof DOMException === 'function'
        ? new DOMException('Blocked by Vodr Rattle read-only WebSocketStream guard', 'SecurityError')
        : new Error('Blocked by Vodr Rattle read-only WebSocketStream guard');
      const opened = Promise.reject(err);
      const closed = Promise.reject(err);
      opened.catch(() => {});
      closed.catch(() => {});
      inertStreams.set(stub, opened);

      Object.defineProperties(stub, {
        url: { value: urlStr, enumerable: true, configurable: true },
        opened: { value: opened, enumerable: true, configurable: true },
        closed: { value: closed, enumerable: true, configurable: true },
        close: { value: function close() {}, enumerable: true, configurable: true },
      });
      return stub;
    }

    function GuardedWebSocketStream(url, options) {
      if (!new.target) {
        throw new TypeError("Failed to construct 'WebSocketStream': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
      }
      if (!state.active) {
        return options !== undefined ? new RealWebSocketStream(url, options) : new RealWebSocketStream(url);
      }

      const rawUrl = String(url);
      const rawProtocols = options && typeof options === 'object' ? options.protocols : undefined;
      const protoList = Array.isArray(rawProtocols)
        ? rawProtocols.map((p) => String(p))
        : rawProtocols && typeof rawProtocols !== 'string' && typeof rawProtocols[Symbol.iterator] === 'function'
          ? Array.from(rawProtocols, (p) => String(p))
          : typeof rawProtocols === 'string'
            ? [rawProtocols]
            : [];
      const policy = evaluateWsPolicy(rawUrl, protoList);

      if (policy.isBlocked) {
        recordBlocked(policy.resolvedUrlStr, policy.isCrossOrigin, 'connect', policy.isDestructive);
        return createInertWebSocketStream(policy.resolvedUrlStr);
      }

      const realStream = options !== undefined ? new RealWebSocketStream(url, options) : new RealWebSocketStream(url);
      if (policy.isHmrDevSocket && !state.allowWrites) {
        const rawOpened = origStreamOpenedGet ? origStreamOpenedGet.call(realStream) : realStream.opened;
        const wrappedOpened = rawOpened.then((conn) => {
          let inertWritable;
          if (RealWritableStream) {
            inertWritable = new RealWritableStream({
              write() {
                if (state.active && !state.allowWrites) {
                  recordBlocked(policy.resolvedUrlStr, false, 'send', false);
                }
              },
            });
          } else {
            // Never fall back to live conn.writable even if host deleted globalThis.WritableStream (R2-SEC-2)
            inertWritable = Object.freeze({
              locked: false,
              abort() { return Promise.resolve(); },
              close() { return Promise.resolve(); },
              getWriter() {
                return Object.freeze({
                  closed: Promise.resolve(),
                  desiredSize: 1,
                  ready: Promise.resolve(),
                  abort() { return Promise.resolve(); },
                  close() { return Promise.resolve(); },
                  releaseLock() {},
                  write() {
                    if (state.active && !state.allowWrites) {
                      recordBlocked(policy.resolvedUrlStr, false, 'send', false);
                    }
                    return Promise.resolve();
                  },
                });
              },
            });
          }
          return {
            readable: conn.readable,
            writable: inertWritable,
            extensions: conn.extensions,
            protocol: conn.protocol,
          };
        });
        passiveStreams.set(realStream, wrappedOpened);
        try {
          Object.defineProperty(realStream, 'opened', {
            value: wrappedOpened,
            enumerable: true,
            configurable: false,
          });
        } catch {}
      }
      return realStream;
    }

    GuardedWebSocketStream.prototype = RealWebSocketStream.prototype;

    try {
      Object.defineProperty(globalThis, 'WebSocketStream', {
        value: GuardedWebSocketStream,
        writable: true,
        configurable: true,
      });
    } catch {
      globalThis.WebSocketStream = GuardedWebSocketStream;
    }
  }
})();`;
}

/**
 * Session-scoped CDP transport adapter.
 * Delegates all CDP operations to `CdpClient` with optional `sessionId`,
 * while tracking session-filtered listeners and cancelling all pending `once()`
 * waiters immediately on client close, `Target.detachedFromTarget`, or `dispose()`.
 */
export class TabCdpAdapter {
  readonly client: CdpClient;
  readonly sessionId?: string;
  private readonly unsubs: Array<() => void> = [];
  private readonly pendingOnce = new Set<{ cancel: (err: Error) => void }>();
  private disposed = false;
  private detached = false;

  constructor(client: CdpClient, sessionId?: string) {
    this.client = client;
    this.sessionId = sessionId;

    const offClose = client.onClose((err) => {
      this.rejectAllPendingOnce(err);
    });
    this.unsubs.push(offClose);

    if (sessionId !== undefined) {
      const offDetach = client.on('Target.detachedFromTarget', (params) => {
        if (params.sessionId === this.sessionId) {
          this.detached = true;
          this.rejectAllPendingOnce(new Error(`CDP target session ${this.sessionId} detached`));
        }
      });
      this.unsubs.push(offDetach);
    }
  }

  isClosed(): boolean {
    return this.disposed || this.detached || this.client.isClosed();
  }

  private rejectAllPendingOnce(err: Error): void {
    if (this.pendingOnce.size === 0) return;
    const snapshot = Array.from(this.pendingOnce);
    this.pendingOnce.clear();
    for (const waiter of snapshot) {
      waiter.cancel(err);
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    return this.client.send<T>(method, params, timeoutMs, this.sessionId);
  }

  on(event: string, handler: (params: Record<string, unknown>) => void): () => void {
    const off = this.client.on(event, (params, evSessionId) => {
      if (evSessionId !== this.sessionId) return;
      handler(params);
    });
    this.unsubs.push(off);
    return () => {
      off();
      const idx = this.unsubs.indexOf(off);
      if (idx !== -1) this.unsubs.splice(idx, 1);
    };
  }

  once(
    event: string,
    predicate?: (params: Record<string, unknown>) => boolean,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (this.disposed || this.detached || this.client.isClosed()) {
      return Promise.reject(new Error(`CDP session is closed (cannot wait for ${event})`));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        off();
        this.pendingOnce.delete(waiter);
      };
      const waiter = {
        cancel: (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for CDP event ${event}`));
      }, timeoutMs);
      timer.unref?.();

      const off = this.on(event, (params) => {
        if (settled) return;
        if (predicate && !predicate(params)) return;
        settled = true;
        cleanup();
        resolve(params);
      });

      this.pendingOnce.add(waiter);
    });
  }

  evaluate<T = unknown>(expression: string, awaitPromise = true, timeoutMs = 15_000): Promise<T> {
    return this.client.evaluate<T>(expression, awaitPromise, timeoutMs, this.sessionId);
  }

  setViewport(width: number, height: number, isMobile: boolean): Promise<void> {
    return this.client.setViewport(width, height, isMobile, this.sessionId);
  }

  moveMouse(x: number, y: number): Promise<void> {
    return this.client.moveMouse(x, y, this.sessionId);
  }

  clickAt(x: number, y: number, clickCount = 1): Promise<void> {
    return this.client.clickAt(x, y, clickCount, this.sessionId);
  }

  rapidDoubleClickAt(x: number, y: number, gapMs = 35): Promise<void> {
    return this.client.rapidDoubleClickAt(x, y, gapMs, this.sessionId);
  }

  insertText(text: string): Promise<void> {
    return this.client.insertText(text, this.sessionId);
  }

  pressKey(key: string, code: string, windowsVirtualKeyCode: number): Promise<void> {
    return this.client.pressKey(key, code, windowsVirtualKeyCode, this.sessionId);
  }

  captureClip(
    rect: BoundingBox | undefined,
    viewportWidth: number,
    viewportHeight: number,
    padding = 40,
  ): Promise<string | undefined> {
    return this.client.captureClip(rect, viewportWidth, viewportHeight, padding, this.sessionId);
  }

  inspectDirectClickHandler(
    rattleId: string,
    fallbackSelector?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    return this.client.inspectDirectClickHandler(rattleId, fallbackSelector, this.sessionId);
  }

  inspectDirectFormSubmitHandler(
    formRattleId: string,
    fallbackSelector?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    return this.client.inspectDirectFormSubmitHandler(formRattleId, fallbackSelector, this.sessionId);
  }

  inspectIframeClickHandler(
    iframeId: string,
    controlId: string,
  ): Promise<'none' | 'empty' | 'real'> {
    return this.client.inspectIframeClickHandler(iframeId, controlId, this.sessionId);
  }

  inspectDirectKeyboardHandler(
    rattleId: string,
    fallbackSelector?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    return this.client.inspectDirectKeyboardHandler(rattleId, fallbackSelector, this.sessionId);
  }

  dispose(): void {
    this.disposed = true;
    this.rejectAllPendingOnce(new Error('TabCdpAdapter disposed before event arrived'));
    for (const off of this.unsubs.splice(0, this.unsubs.length)) {
      off();
    }
  }
}

export interface CdpIsolationOptions {
  cdp: CdpClient;
  targetOrigin: string;
  mainTargetId: string;
  browserWsUrl?: string;
  attached: boolean;
  allowWrites: boolean;
  stubWrites200: boolean;
  allowDestructive: boolean;
  deferForLogin: boolean;
  proxy?: LoopbackGuardProxy | null;
  getMainFrameId: () => string;
  mainSink: TabTraceSink;
}

const WS_DRAIN_EXPR = `(() => {
  const arr = globalThis.__vodrRattleWsBlocked;
  if (!Array.isArray(arr) || arr.length === 0) return [];
  return arr.splice(0, arr.length);
})()`;

/**
 * Defense-in-depth browser & wire isolation controller (`loopback-proxy+cdp` or `cdp-only`).
 *
 * Coordinates `LoopbackGuardProxy` (OS-level TCP/WS/CONNECT wall) with CDP `Fetch.enable`,
 * browser-level `Target.setAutoAttach` (child-tab + worker guards + `Response`-stage CSP),
 * `--login` pass-through pre-arming and post-login handoff sequencing (`RC3`–`RC7`),
 * per-worker-tab session isolation for parallel `--crawl`, and fail-closed teardown.
 */
export class CdpIsolationController {
  readonly targetOrigin: string;
  readonly isolationMode: IsolationMode;
  readonly proxy: LoopbackGuardProxy | null;

  private readonly cdp: CdpClient;
  private readonly mainTargetId: string;
  private readonly browserWsUrl?: string;
  private readonly attached: boolean;
  private readonly allowWrites: boolean;
  private readonly stubWrites200: boolean;
  private readonly allowDestructive: boolean;
  private readonly getMainFrameId: () => string;
  private readonly mainSink: TabTraceSink;

  private browserCdp: CdpClient | null = null;
  private browserAutoAttachEnabled = false;
  private pageWorkerAutoAttachListenersBound = false;
  private pageWorkerAutoAttachEnabled = false;
  private fetchInterceptionEnabled = false;
  private serviceWorkerBypassed = false;
  private cspBypassed = false;
  private focusEmulationEnabled = false;
  private newDocScriptsInstalled = false;
  private wsLoginNewDocScriptId: string | null = null;
  private readonly registeredNewDocScriptIds = new Set<string>();

  private enforceRequestGuards: boolean;
  private suppressNativeDialogs: boolean;
  private pendingNativeDialog: { type: string; message: string } | null = null;
  private trackCreatedTargets = false;
  private isTearingDown = false;
  private childIsolationError: Error | null = null;
  private stubWriteSeq = 0;

  private readonly preExistingTargetIds = new Set<string>();
  private readonly crawlerWorkerContextIds = new Set<string>();
  private readonly crawlerWorkerTargetIds = new Set<string>();
  private readonly crawlerParentTargetIds = new Set<string>();
  private readonly ownedChildTargetIds = new Set<string>();
  private readonly closingChildTargetIds = new Set<string>();
  private readonly confirmedClosedChildTargetIds = new Set<string>();
  private readonly createdPageTargetIds = new Set<string>();
  readonly createdPageTargets: CreatedPageTarget[] = [];
  readonly cdpDialogs: CdpDialogRecord[] = [];

  private readonly guardedWorkerSessions = new Set<string>();
  private readonly guardedPageWorkerSessions = new Set<string>();
  private readonly guardedChildPageSessions = new Set<string>();
  private readonly workerTabFetchSinks = new Map<string, TabTraceSink>();
  private readonly workerTabMainFrameIds = new Map<string, () => string>();
  private readonly workerTabDedicatedWorkerSessions = new Map<string, Set<string>>();
  private readonly dedicatedWorkerParentTab = new Map<string, string>();
  private readonly tabProxySinks = new Map<string, TabTraceSink>();

  private readonly blockedDocumentBySession = new Map<string, string>();
  private readonly fetchBlockedBySession = new Map<string, number>();
  private readonly writeHeldBySession = new Map<string, number>();
  private readonly rapidDoubleClickSessions = new Set<string>();
  private drainedProxyEventIdx = 0;

  constructor(options: CdpIsolationOptions) {
    this.cdp = options.cdp;
    this.targetOrigin = options.targetOrigin;
    this.mainTargetId = options.mainTargetId;
    this.browserWsUrl = options.browserWsUrl;
    this.attached = options.attached;
    this.allowWrites = options.allowWrites;
    this.stubWrites200 = options.stubWrites200;
    this.allowDestructive = options.allowDestructive;
    this.proxy = options.proxy ?? null;
    this.isolationMode = this.proxy ? 'loopback-proxy+cdp' : 'cdp-only';
    this.getMainFrameId = options.getMainFrameId;
    this.mainSink = options.mainSink;

    this.enforceRequestGuards = !options.deferForLogin;
    this.suppressNativeDialogs = !options.deferForLogin;

    if (this.mainTargetId) {
      this.preExistingTargetIds.add(this.mainTargetId);
    }
  }

  getBrowserCdp(): CdpClient | null {
    return this.browserCdp;
  }

  isEnforcingGuards(): boolean {
    return this.enforceRequestGuards;
  }

  setTrackCreatedTargets(active: boolean): void {
    this.trackCreatedTargets = active;
  }

  throwIfChildIsolationFailed(): void {
    if (this.childIsolationError) {
      throw this.childIsolationError;
    }
  }

  private sessionKey(sessionId?: string): string {
    return sessionId ?? '__main__';
  }

  getBlockedDocumentUrl(sessionId?: string): string {
    return this.blockedDocumentBySession.get(this.sessionKey(sessionId)) ?? '';
  }

  clearBlockedDocumentUrl(sessionId?: string): void {
    this.blockedDocumentBySession.delete(this.sessionKey(sessionId));
  }

  getFetchBlockedCount(sessionId?: string): number {
    return this.fetchBlockedBySession.get(this.sessionKey(sessionId)) ?? 0;
  }

  getWriteHeldCount(sessionId?: string): number {
    return this.writeHeldBySession.get(this.sessionKey(sessionId)) ?? 0;
  }

  private incrementBlockedCounters(sessionId: string | undefined, isWriteHold: boolean): void {
    const key = this.sessionKey(sessionId);
    this.fetchBlockedBySession.set(key, (this.fetchBlockedBySession.get(key) ?? 0) + 1);
    if (isWriteHold) {
      this.writeHeldBySession.set(key, (this.writeHeldBySession.get(key) ?? 0) + 1);
    }
  }

  setRapidDoubleClickActive(active: boolean, sessionId?: string): void {
    const key = this.sessionKey(sessionId);
    if (active) {
      this.rapidDoubleClickSessions.add(key);
    } else {
      this.rapidDoubleClickSessions.delete(key);
    }
    if (this.proxy) {
      this.proxy.setHoldDelayMs(this.rapidDoubleClickSessions.size > 0 ? 120 : 0);
    }
  }

  registerTabProxySink(tabKey: string, sink: TabTraceSink): void {
    this.tabProxySinks.set(tabKey, sink);
  }

  unregisterTabProxySink(tabKey: string): void {
    this.tabProxySinks.delete(tabKey);
  }

  registerCrawlerWorkerContext(browserContextId: string): void {
    if (!browserContextId) return;
    this.crawlerWorkerContextIds.add(browserContextId);
  }

  unregisterCrawlerWorkerContext(browserContextId: string): void {
    if (!browserContextId) return;
    this.crawlerWorkerContextIds.delete(browserContextId);
  }

  registerCrawlerWorkerTarget(targetId: string): void {
    if (!targetId) return;
    this.crawlerWorkerTargetIds.add(targetId);
    this.crawlerParentTargetIds.add(targetId);
  }

  unregisterCrawlerWorkerTarget(targetId: string): void {
    if (!targetId) return;
    this.crawlerWorkerTargetIds.delete(targetId);
    this.crawlerParentTargetIds.delete(targetId);
  }

  async attachWorkerTabFetch(
    workerSessionId: string,
    sink: TabTraceSink,
    getWorkerMainFrameId: () => string,
  ): Promise<void> {
    if (!this.browserCdp) {
      throw new Error('Browser CDP connection required for parallel worker tab isolation');
    }
    this.workerTabFetchSinks.set(workerSessionId, sink);
    this.workerTabMainFrameIds.set(workerSessionId, getWorkerMainFrameId);
    this.workerTabDedicatedWorkerSessions.set(workerSessionId, new Set());
    await this.browserCdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, 15_000, workerSessionId);
    // Arm page-level dedicated/blob worker auto-attach on EVERY parallel crawl worker tab (FA1-3)
    await this.browserCdp.send(
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'worker', exclude: false }],
      },
      15_000,
      workerSessionId,
    );
  }

  async detachWorkerTabFetch(workerSessionId: string): Promise<void> {
    this.workerTabFetchSinks.delete(workerSessionId);
    this.workerTabMainFrameIds.delete(workerSessionId);
    const childWorkers = this.workerTabDedicatedWorkerSessions.get(workerSessionId);
    if (childWorkers) {
      for (const childSid of childWorkers) {
        this.dedicatedWorkerParentTab.delete(childSid);
        this.guardedWorkerSessions.delete(childSid);
      }
      this.workerTabDedicatedWorkerSessions.delete(workerSessionId);
    }
    this.blockedDocumentBySession.delete(workerSessionId);
    this.fetchBlockedBySession.delete(workerSessionId);
    this.writeHeldBySession.delete(workerSessionId);
    this.rapidDoubleClickSessions.delete(workerSessionId);
    if (this.browserCdp) {
      await Promise.all([
        this.browserCdp
          .send(
            'Target.setAutoAttach',
            { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
            3_000,
            workerSessionId,
          )
          .catch(() => {}),
        this.browserCdp.send('Fetch.disable', {}, 3_000, workerSessionId).catch(() => {}),
      ]);
    }
  }

  /**
   * Initializes page-level bypassCSP, target discovery, dialog interception, and Fetch listener.
   */
  async initMainTabGuards(): Promise<void> {
    // Bypass strict CSP / Trusted Types only during active inspection; restored in teardown (AUD-07)
    try {
      await this.cdp.send('Page.setBypassCSP', { enabled: true });
      this.cspBypassed = true;
    } catch {
      // ignore if unsupported by older browser build
    }

    try {
      await this.snapshotPreExistingTargets(this.cdp);
      await this.cdp.send('Target.setDiscoverTargets', { discover: true });
      this.cdp.on('Target.targetCreated', (params) => {
        if (!this.trackCreatedTargets) return;
        const info = params.targetInfo as Record<string, unknown> | undefined;
        if (!info || info.type !== 'page') return;
        const targetId = String(info.targetId ?? '');
        const openerId = typeof info.openerId === 'string' ? info.openerId : '';
        if (!this.isOwnedChildTarget(targetId, openerId)) return;
        this.recordCreatedChildTarget(targetId, String(info.url ?? ''), openerId);
      });
      this.cdp.on('Target.targetDestroyed', (params) => {
        const targetId = String(params.targetId ?? '');
        if (!targetId) return;
        this.confirmedClosedChildTargetIds.add(targetId);
        this.closingChildTargetIds.delete(targetId);
      });
    } catch {
      // ignore if browser target domain restricts page-level discovery
    }

    // Handle native dialogs cleanly once active; leave interactive during manual --login wait (AUD-10, RC4/RC5)
    this.cdp.on('Page.javascriptDialogOpening', (params, evSid) => {
      if (evSid !== undefined) return;
      const msg = String(params.message ?? '');
      const type = String(params.type ?? 'alert');
      if (!this.suppressNativeDialogs) {
        this.pendingNativeDialog = { type, message: msg };
        return;
      }
      this.pendingNativeDialog = null;
      if (type === 'beforeunload') {
        void this.cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        return;
      }
      this.cdpDialogs.push({ type, message: msg, ts: Date.now() });
      void this.cdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    });

    this.cdp.on('Page.javascriptDialogClosed', (_params, evSid) => {
      if (evSid !== undefined) return;
      this.pendingNativeDialog = null;
    });

    this.cdp.on('Fetch.requestPaused', (params, sessionId) => {
      this.handleFetchRequestPaused(this.cdp, params, sessionId);
    });
  }

  /**
   * Arms pre-navigation scripts & Fetch interception.
   * During `--login` (`deferForLogin`), installs ONLY the inactive WS guard + pass-through `Fetch.enable`
   * so Chrome's renderer URLLoaderFactory is pre-wired without altering IdP `window.open`/`confirm` (RC4/RC6).
   */
  async armBeforeInitialNavigation(deferForLogin: boolean): Promise<void> {
    if (!deferForLogin) {
      await this.installNewDocumentScripts();
      await this.enableChaosInterception();
      return;
    }

    if (!this.wsLoginNewDocScriptId) {
      const wsRes = await this.cdp
        .send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
          source: buildWorkerWsGuardScript(this.targetOrigin, this.allowWrites, false, this.allowDestructive),
        })
        .catch(() => null);
      if (wsRes?.identifier) {
        this.wsLoginNewDocScriptId = wsRes.identifier;
        this.registeredNewDocScriptIds.add(wsRes.identifier);
      }
    }

    if (!this.fetchInterceptionEnabled) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      this.fetchInterceptionEnabled = true;
    }
  }

  /**
   * Installs the compiled runtime bundle + WS guard on every new document of the main tab.
   */
  async installNewDocumentScripts(): Promise<void> {
    if (this.newDocScriptsInstalled) return;
    if (this.wsLoginNewDocScriptId) {
      const oldId = this.wsLoginNewDocScriptId;
      this.wsLoginNewDocScriptId = null;
      this.registeredNewDocScriptIds.delete(oldId);
      await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: oldId }).catch(() => {});
    }
    const source =
      getRuntimeBundleSource() +
      `\n;window.__rattle && window.__rattle.installWsGuard(${JSON.stringify(this.targetOrigin)}, ${JSON.stringify(this.allowWrites)}, ${JSON.stringify(this.enforceRequestGuards)});`;
    const res = await this.cdp.send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
      source,
    });
    if (res?.identifier) {
      this.registeredNewDocScriptIds.add(res.identifier);
    }
    this.newDocScriptsInstalled = true;
  }

  /**
   * Synchronously flips proxy + CDP guards active and arms browser-level child isolation
   * BEFORE releasing any still-open native `--login` dialog, then enables renderer-thread
   * ServiceWorker bypass and dedicated-worker auto-attach AFTER dialog dismissal (RC5/RC6).
   */
  async activateAfterLoginHandoff(): Promise<void> {
    this.clearBlockedDocumentUrl();
    this.enforceRequestGuards = true;
    this.proxy?.setGuardsActive(true);

    // Browser-process Target.setAutoAttach & pre-wired Fetch.enable complete BEFORE releasing open dialog (RC6)
    await this.enableChaosInterception({ deferServiceWorkerBypass: true });

    this.suppressNativeDialogs = true;
    const openDialog = this.pendingNativeDialog;
    if (openDialog) {
      const accept = openDialog.type === 'beforeunload';
      this.pendingNativeDialog = null;
      await this.cdp.send('Page.handleJavaScriptDialog', { accept }).catch(() => {});
    }

    // Flip WebSocket + WebSocketStream wire guard active immediately after dialog release (Sec R2-2, FA1-2)
    await this.cdp
      .evaluate(buildWorkerWsGuardScript(this.targetOrigin, this.allowWrites, true, this.allowDestructive), false)
      .catch(() => {});

    await this.enableServiceWorkerBypass();
    await this.enablePageWorkerAutoAttach();
  }

  async enableFocusEmulation(): Promise<void> {
    try {
      await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      this.focusEmulationEnabled = true;
    } catch {
      // Non-fatal on targets that do not implement focus emulation
    }
  }

  async enableServiceWorkerBypass(): Promise<void> {
    if (!this.serviceWorkerBypassed) {
      await this.cdp
        .send('Network.setBypassServiceWorker', { bypass: true })
        .then(() => {
          this.serviceWorkerBypassed = true;
        })
        .catch(() => {});
    }
  }

  private armDedicatedWorkerSession(
    client: CdpClient,
    workerSessionId: string,
    workerTargetId: string,
    waiting: boolean,
    sessionSet: Set<string>,
    onArmed?: () => void,
  ): void {
    const wsGuardSource = buildWorkerWsGuardScript(
      this.targetOrigin,
      this.allowWrites,
      true,
      this.allowDestructive,
    );
    void client
      .send(
        'Runtime.evaluate',
        { expression: wsGuardSource, returnByValue: true },
        15_000,
        workerSessionId,
      )
      .then(async () => {
        sessionSet.add(workerSessionId);
        onArmed?.();
        await client
          .send(
            'Target.setAutoAttach',
            {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
              filter: [{ type: 'worker', exclude: false }],
            },
            15_000,
            workerSessionId,
          )
          .catch(() => {});
      })
      .then(
        () => {
          if (waiting) {
            void client.send('Runtime.runIfWaitingForDebugger', {}, 15_000, workerSessionId).catch(() => {});
          }
        },
        (err) => {
          const alreadyClosing = this.isTearingDown || this.confirmedClosedChildTargetIds.has(workerTargetId);
          if (!alreadyClosing && !this.childIsolationError) {
            const msg = err instanceof Error ? err.message : String(err);
            this.childIsolationError = new Error(
              `Refusing unguarded worker ${workerTargetId}: failed to install WebSocket guard (${msg})`,
            );
          }
        },
      );
  }

  async enablePageWorkerAutoAttach(): Promise<void> {
    if (!this.pageWorkerAutoAttachListenersBound) {
      this.pageWorkerAutoAttachListenersBound = true;
      this.cdp.on('Target.detachedFromTarget', (params) => {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
        if (sid) this.guardedPageWorkerSessions.delete(sid);
      });
      this.cdp.on('Target.attachedToTarget', (params) => {
        const info = params.targetInfo as Record<string, unknown> | undefined;
        const workerSessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const waiting = Boolean(params.waitingForDebugger);
        if (!workerSessionId) return;
        const workerTargetId = String(info?.targetId ?? '');
        const targetType = String(info?.type ?? '');
        if (targetType !== 'worker') {
          if (waiting) {
            void this.cdp.send('Runtime.runIfWaitingForDebugger', {}, 15_000, workerSessionId).catch(() => {});
          }
          return;
        }
        this.armDedicatedWorkerSession(
          this.cdp,
          workerSessionId,
          workerTargetId,
          waiting,
          this.guardedPageWorkerSessions,
        );
      });
    }
    if (!this.pageWorkerAutoAttachEnabled) {
      await this.cdp
        .send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: 'worker', exclude: false }],
        })
        .then(() => {
          this.pageWorkerAutoAttachEnabled = true;
        })
        .catch(() => {});
    }
  }

  async enableChaosInterception(opts?: { deferServiceWorkerBypass?: boolean }): Promise<void> {
    if (!this.fetchInterceptionEnabled) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      this.fetchInterceptionEnabled = true;
    }
    if (!opts?.deferServiceWorkerBypass) {
      await this.enableServiceWorkerBypass();
      await this.enablePageWorkerAutoAttach();
    }
    if (!this.browserCdp) {
      if (!this.browserWsUrl || !this.mainTargetId) {
        throw new Error(
          'Cannot enforce child-tab safety isolation: browser WebSocket endpoint unavailable (missing /json/version webSocketDebuggerUrl)',
        );
      }
      const bCdp = new CdpClient();
      try {
        await bCdp.connect(this.browserWsUrl, 5_000);
        this.browserCdp = bCdp;
        // Snapshot ALL pre-existing targets on the browser socket BEFORE Target.setAutoAttach (RC4)
        await this.snapshotPreExistingTargets(bCdp);
        bCdp.on('Fetch.requestPaused', (params, sessionId) => {
          this.handleFetchRequestPaused(bCdp, params, sessionId);
        });
        bCdp.on('Target.targetDestroyed', (params) => {
          const targetId = String(params.targetId ?? '');
          if (!targetId) return;
          this.confirmedClosedChildTargetIds.add(targetId);
          this.closingChildTargetIds.delete(targetId);
        });
        bCdp.on('Target.detachedFromTarget', (params) => {
          const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
          if (sid) {
            this.guardedWorkerSessions.delete(sid);
            this.guardedChildPageSessions.delete(sid);
            const parentTabSid = this.dedicatedWorkerParentTab.get(sid);
            if (parentTabSid) {
              this.dedicatedWorkerParentTab.delete(sid);
              this.workerTabDedicatedWorkerSessions.get(parentTabSid)?.delete(sid);
            }
          }
        });
        bCdp.on('Target.attachedToTarget', (params, evSessionId) => {
          this.handleBrowserAttachedToTarget(bCdp, params, evSessionId);
        });
        await bCdp.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [
            { type: 'page', exclude: false },
            { type: 'service_worker', exclude: false },
            { type: 'shared_worker', exclude: false },
            { type: 'worker', exclude: false },
          ],
        });
        this.browserAutoAttachEnabled = true;
      } catch (err) {
        bCdp.close();
        if (this.browserCdp === bCdp) this.browserCdp = null;
        throw new Error(
          `Cannot enforce child-tab safety isolation: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!opts?.deferServiceWorkerBypass) {
      await this.enablePageWorkerAutoAttach();
    }
  }

  private async snapshotPreExistingTargets(client: CdpClient): Promise<void> {
    const res = await client.send<{ targetInfos?: Array<{ targetId?: string }> }>('Target.getTargets');
    for (const info of res?.targetInfos ?? []) {
      if (info?.targetId) this.preExistingTargetIds.add(info.targetId);
    }
    if (this.mainTargetId) this.preExistingTargetIds.add(this.mainTargetId);
  }

  private isOwnedChildTarget(targetId: string, openerId: string): boolean {
    return (
      Boolean(targetId) &&
      Boolean(this.mainTargetId) &&
      targetId !== this.mainTargetId &&
      !this.preExistingTargetIds.has(targetId) &&
      !this.crawlerWorkerTargetIds.has(targetId) &&
      (openerId === this.mainTargetId ||
        this.crawlerParentTargetIds.has(openerId) ||
        this.ownedChildTargetIds.has(openerId))
    );
  }

  private recordCreatedChildTarget(targetId: string, url: string, openerId: string): void {
    if (
      !targetId ||
      targetId === this.mainTargetId ||
      this.preExistingTargetIds.has(targetId) ||
      this.crawlerWorkerTargetIds.has(targetId)
    ) {
      return;
    }
    this.ownedChildTargetIds.add(targetId);
    if (!this.trackCreatedTargets || this.createdPageTargetIds.has(targetId)) return;
    this.createdPageTargetIds.add(targetId);
    this.createdPageTargets.push({ targetId, url, openerId, ts: Date.now() });
  }

  closeOwnedChildTarget(targetId: string, client: CdpClient = this.cdp): void {
    if (
      !targetId ||
      targetId === this.mainTargetId ||
      this.preExistingTargetIds.has(targetId) ||
      this.crawlerWorkerTargetIds.has(targetId) ||
      this.confirmedClosedChildTargetIds.has(targetId) ||
      this.closingChildTargetIds.has(targetId)
    ) {
      return;
    }
    this.closingChildTargetIds.add(targetId);
    void client
      .send<{ success?: boolean }>('Target.closeTarget', { targetId })
      .then((res) => {
        if (res && res.success !== false) {
          this.confirmedClosedChildTargetIds.add(targetId);
        }
      })
      .catch(() => {
        // Leave unconfirmed so teardown retries on a live socket
      })
      .finally(() => {
        this.closingChildTargetIds.delete(targetId);
      });
  }

  async closeOwnedChildTargets(client: CdpClient, timeoutMs = 1_500): Promise<void> {
    if (timeoutMs <= 50) return;
    const pending: Array<Promise<void>> = [];
    for (const childId of this.ownedChildTargetIds) {
      if (!this.confirmedClosedChildTargetIds.has(childId)) {
        pending.push(
          client
            .send<{ success?: boolean }>('Target.closeTarget', { targetId: childId }, timeoutMs)
            .then((res) => {
              if (res && res.success !== false) {
                this.confirmedClosedChildTargetIds.add(childId);
              }
            })
            .catch(() => {}),
        );
      }
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  private handleBrowserAttachedToTarget(
    bCdp: CdpClient,
    params: Record<string, unknown>,
    evSessionId?: string,
  ): void {
    const info = params.targetInfo as Record<string, unknown> | undefined;
    const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const waiting = Boolean(params.waitingForDebugger);
    if (!childSessionId) return;

    const childTargetId = String(info?.targetId ?? '');
    const targetType = String(info?.type ?? '');
    const targetUrlStr = String(info?.url ?? '');
    const openerId = typeof info?.openerId === 'string' ? info.openerId : '';
    const targetCtxId = typeof info?.browserContextId === 'string' ? info.browserContextId : '';

    // Dedicated / blob / nested workers spawned from a parallel --crawl worker tab (FA1-3)
    const ownerWorkerTabSid =
      evSessionId && this.workerTabFetchSinks.has(evSessionId)
        ? evSessionId
        : evSessionId
          ? this.dedicatedWorkerParentTab.get(evSessionId)
          : undefined;
    if (ownerWorkerTabSid) {
      if (targetType !== 'worker') {
        if (waiting) {
          void bCdp.send('Runtime.runIfWaitingForDebugger', {}, 15_000, childSessionId).catch(() => {});
        }
        return;
      }
      this.armDedicatedWorkerSession(
        bCdp,
        childSessionId,
        childTargetId,
        waiting,
        this.guardedWorkerSessions,
        () => {
          let set = this.workerTabDedicatedWorkerSessions.get(ownerWorkerTabSid);
          if (!set) {
            set = new Set();
            this.workerTabDedicatedWorkerSessions.set(ownerWorkerTabSid, set);
          }
          set.add(childSessionId);
          this.dedicatedWorkerParentTab.set(childSessionId, ownerWorkerTabSid);
        },
      );
      return;
    }

    // Never interfere with our own parallel crawl worker tabs!
    // Auto-attach sessions arrive with waiting=true (resume & detach);
    // Crawler's explicit Target.attachToTarget arrives with waiting=false (leave attached!).
    const isCrawlerWorkerPage =
      targetType === 'page' &&
      (this.crawlerWorkerTargetIds.has(childTargetId) ||
        (Boolean(targetCtxId) && this.crawlerWorkerContextIds.has(targetCtxId) && !openerId));
    if (isCrawlerWorkerPage) {
      if (waiting) {
        void bCdp
          .send('Runtime.runIfWaitingForDebugger', {}, 15_000, childSessionId)
          .then(() => bCdp.send('Target.detachFromTarget', { sessionId: childSessionId }))
          .catch(() => {});
      }
      return;
    }

    const isChildPageOfMain = targetType === 'page' && this.isOwnedChildTarget(childTargetId, openerId);
    const isWorkerTarget =
      targetType === 'service_worker' || targetType === 'shared_worker' || targetType === 'worker';
    const isBrowserInternalUrl =
      /^(?:chrome|chrome-extension|chrome-untrusted|devtools|edge|brave|vivaldi|about):/i.test(targetUrlStr);
    const workerOrigin = safeOriginOf(targetUrlStr);
    const isGuardedWorker =
      isWorkerTarget &&
      !isBrowserInternalUrl &&
      (workerOrigin === this.targetOrigin ||
        (!this.preExistingTargetIds.has(childTargetId) &&
          (!this.attached || targetUrlStr === '' || targetUrlStr.startsWith('data:'))));

    if (isChildPageOfMain || isGuardedWorker) {
      if (isChildPageOfMain) {
        this.recordCreatedChildTarget(childTargetId, targetUrlStr, openerId);
      }
      const wsGuardSource = buildWorkerWsGuardScript(
        this.targetOrigin,
        this.allowWrites,
        true,
        this.allowDestructive,
      );
      const isDedicatedWorker = targetType === 'worker';
      if (isDedicatedWorker) {
        this.armDedicatedWorkerSession(
          bCdp,
          childSessionId,
          childTargetId,
          waiting,
          this.guardedWorkerSessions,
        );
        return;
      }
      const fetchPatterns = isChildPageOfMain
        ? [
            { urlPattern: '*', requestStage: 'Request' },
            { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
          ]
        : [{ urlPattern: '*' }];
      if (isChildPageOfMain) {
        this.guardedChildPageSessions.add(childSessionId);
      }
      const armTargetPromise = bCdp
        .send('Fetch.enable', { patterns: fetchPatterns }, 15_000, childSessionId)
        .then(async () => {
          if (isGuardedWorker) {
            this.guardedWorkerSessions.add(childSessionId);
            await bCdp
              .send(
                'Runtime.evaluate',
                { expression: wsGuardSource, returnByValue: true },
                15_000,
                childSessionId,
              )
              .catch(() => {});
          }
        });

      void armTargetPromise.then(
        () => {
          if (waiting) {
            void bCdp.send('Runtime.runIfWaitingForDebugger', {}, 15_000, childSessionId).catch(() => {});
          }
        },
        (err) => {
          this.guardedChildPageSessions.delete(childSessionId);
          // NEVER resume a paused child tab or worker whose Fetch interceptor failed to arm (RC4).
          const alreadyClosing =
            this.isTearingDown ||
            this.closingChildTargetIds.has(childTargetId) ||
            this.confirmedClosedChildTargetIds.has(childTargetId);
          if (isChildPageOfMain) {
            void bCdp
              .send<{ success?: boolean }>('Target.closeTarget', { targetId: childTargetId })
              .then((res) => {
                if (res && res.success !== false) {
                  this.confirmedClosedChildTargetIds.add(childTargetId);
                }
              })
              .catch(() => {});
          }
          if (!alreadyClosing && !this.childIsolationError) {
            const msg = err instanceof Error ? err.message : String(err);
            const targetLabel = targetType === 'page' ? 'child tab' : targetType;
            this.childIsolationError = new Error(
              `Refusing unguarded ${targetLabel} ${childTargetId}: failed to enable CDP Fetch interception (${msg})`,
            );
          }
        },
      );
    } else {
      // Pre-existing or unrelated tab/target: resume immediately without intercepting and detach
      void (waiting
        ? bCdp.send('Runtime.runIfWaitingForDebugger', {}, 15_000, childSessionId)
        : Promise.resolve({}))
        .then(() => bCdp.send('Target.detachFromTarget', { sessionId: childSessionId }))
        .catch(() => {});
    }
  }

  private resolveSinkForSession(sessionId?: string): TabTraceSink {
    if (sessionId && this.workerTabFetchSinks.has(sessionId)) {
      return this.workerTabFetchSinks.get(sessionId)!;
    }
    return this.mainSink;
  }

  private handleFetchRequestPaused(
    client: CdpClient,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    const requestId = String(params.requestId ?? '');
    if (!requestId) return;

    // Response-stage interception is enabled ONLY on owned target="_blank" child pages
    // for Document responses, appending additive CSP BEFORE child HTML executes.
    if (typeof params.responseStatusCode === 'number' || typeof params.responseErrorReason === 'string') {
      const statusCode = typeof params.responseStatusCode === 'number' ? params.responseStatusCode : 0;
      if (
        sessionId &&
        this.guardedChildPageSessions.has(sessionId) &&
        !params.responseErrorReason &&
        statusCode >= 200 &&
        (statusCode < 300 || statusCode >= 400)
      ) {
        const existingHeaders = Array.isArray(params.responseHeaders)
          ? (params.responseHeaders as Array<{ name: string; value: string }>)
          : [];
        let childCsp = "connect-src 'none'; worker-src 'none'";
        if (this.allowWrites) {
          try {
            const targetHost = new URL(this.targetOrigin).host;
            childCsp = `connect-src ${this.targetOrigin} ws://${targetHost} wss://${targetHost}; worker-src 'none'`;
          } catch {
            childCsp = "connect-src 'none'; worker-src 'none'";
          }
        }
        void client
          .send(
            'Fetch.continueResponse',
            {
              requestId,
              responseHeaders: [...existingHeaders, { name: 'Content-Security-Policy', value: childCsp }],
            },
            15_000,
            sessionId,
          )
          .catch(() => {});
        return;
      }
      void client.send('Fetch.continueResponse', { requestId }, 15_000, sessionId).catch(() => {});
      return;
    }

    // Pass-through mode during manual --login wait (RC6)
    if (!this.enforceRequestGuards && !sessionId) {
      void client.send('Fetch.continueRequest', { requestId }, 15_000, sessionId).catch(() => {});
      return;
    }

    const sink = this.resolveSinkForSession(sessionId);
    const isWorkerTab = Boolean(sessionId && this.workerTabFetchSinks.has(sessionId));
    const counterSessionId = isWorkerTab ? sessionId : undefined;
    let methodForFallback = 'GET';

    try {
      const req = params.request as Record<string, unknown> | undefined;
      const reqUrl = String(req?.url ?? '');
      const method = String(req?.method ?? 'GET').toUpperCase();
      methodForFallback = method;
      const resourceType = String(params.resourceType ?? 'Other');

      let blockRule: {
        category: 'external-origin' | 'destructive' | 'write-held' | 'write-stubbed';
        matchedRule: string;
        reason: string;
        holdBriefly?: boolean;
        fulfillStub200?: boolean;
        fulfillPreflight204?: boolean;
      } | null = null;

      let sameOriginAllowedWrite = false;
      let effectiveMethodForTrace = method;
      let isMutatingForTrace = !SAFE_HTTP_METHODS.has(method);

      if (/^https?:\/\//i.test(reqUrl)) {
        let parsedReqUrl: URL | null = null;
        let reqOrigin = '';
        let urlParseFailed = false;
        try {
          parsedReqUrl = new URL(reqUrl);
          reqOrigin = parsedReqUrl.origin;
        } catch {
          urlParseFailed = true;
          reqOrigin = '';
        }

        const isCrossOrigin = urlParseFailed || (Boolean(reqOrigin) && reqOrigin !== this.targetOrigin);

        const resolvedMethod = resolveEffectiveHttpMethod(
          method,
          req?.headers && typeof req.headers === 'object' ? (req.headers as Record<string, unknown>) : undefined,
        );
        const preflightMethod = resolvedMethod.preflightMethod;
        const isMutatingMethod = resolvedMethod.isMutating;
        const isMutatingPreflight = resolvedMethod.isMutatingPreflight;
        const effectiveMethod = resolvedMethod.effectiveMethod;
        effectiveMethodForTrace = effectiveMethod;
        isMutatingForTrace = isMutatingMethod;
        methodForFallback = effectiveMethod;
        const rapidDcActive = this.rapidDoubleClickSessions.has(this.sessionKey(counterSessionId));

        if (resourceType === 'Document' && isCrossOrigin) {
          blockRule = {
            category: 'external-origin',
            matchedRule: 'cdp-origin-lock',
            reason: `CDP Fetch blocked cross-origin document navigation to ${reqUrl}`,
          };
        } else if (isCrossOrigin && (isMutatingMethod || isMutatingPreflight)) {
          blockRule = {
            category: 'external-origin',
            matchedRule: 'cdp-cross-origin-mutation',
            reason: `CDP Fetch blocked cross-origin ${effectiveMethod} mutation to ${reqUrl}`,
          };
        } else if (isCrossOrigin && (!parsedReqUrl || isLoopbackOrPrivateHost(parsedReqUrl.hostname))) {
          blockRule = {
            category: 'external-origin',
            matchedRule: 'cdp-local-origin-lock',
            reason: `CDP Fetch blocked cross-origin local/private ${method} to ${reqUrl}`,
          };
        } else if (!this.allowDestructive && effectiveMethod === 'DELETE') {
          blockRule = {
            category: 'destructive',
            matchedRule: 'cdp-http-delete',
            reason: `CDP Fetch blocked HTTP DELETE request to ${reqUrl}`,
          };
        } else if (
          !this.allowDestructive &&
          (isMutatingMethod || isMutatingPreflight) &&
          checkDestructiveControl({
            href: reqUrl,
            formAction: reqUrl,
            formMethod: effectiveMethod,
          }).blocked
        ) {
          const urlGuard = checkDestructiveControl({
            href: reqUrl,
            formAction: reqUrl,
            formMethod: effectiveMethod,
          });
          blockRule = {
            category: 'destructive',
            matchedRule: urlGuard.matchedRule ?? 'cdp-destructive-url',
            reason: `CDP Fetch blocked destructive ${effectiveMethod} to ${reqUrl}`,
          };
        } else if (
          this.stubWrites200 &&
          (isMutatingMethod || isMutatingPreflight) &&
          STUBBABLE_WRITE_METHODS.has(effectiveMethod)
        ) {
          if (isMutatingPreflight) {
            blockRule = {
              category: 'write-stubbed',
              matchedRule: 'cdp-write-stub-preflight',
              reason: `Sandboxed write stub handled same-origin OPTIONS preflight for ${preflightMethod} ${reqUrl} (0 server hits)`,
              fulfillPreflight204: true,
            };
          } else {
            blockRule = {
              category: 'write-stubbed',
              matchedRule: 'cdp-write-stub-200',
              reason: `Sandboxed write stub returned synthetic 200 OK for same-origin ${effectiveMethod} ${reqUrl} (0 server hits)`,
              holdBriefly: rapidDcActive && (resourceType === 'Fetch' || resourceType === 'XHR'),
              fulfillStub200: true,
            };
          }
        } else if (!this.allowWrites && (isMutatingMethod || isMutatingPreflight)) {
          blockRule = {
            category: 'write-held',
            matchedRule: 'cdp-write-hold',
            reason: `Safe read-only wire guard held same-origin ${effectiveMethod} to ${reqUrl} (pass --allow-writes to permit mutations)`,
            holdBriefly: rapidDcActive && (resourceType === 'Fetch' || resourceType === 'XHR'),
          };
        } else if (!isCrossOrigin && isMutatingMethod) {
          sameOriginAllowedWrite = true;
        }
      }

      if (sameOriginAllowedWrite && !this.proxy) {
        // When LoopbackGuardProxy is active, proxy records the forwarded allowed-write once (no double count).
        sink.emitTrace({
          type: 'WriteAttemptObserved',
          ts: Date.now(),
          route: sink.getRoute(),
          method: effectiveMethodForTrace,
          url: reqUrl,
          disposition: 'allowed',
          via: 'cdp',
        });
      }

      if (blockRule) {
        const reqFrameId = typeof params.frameId === 'string' ? params.frameId : '';
        const sessionMainFrameId = isWorkerTab
          ? (this.workerTabMainFrameIds.get(sessionId!)?.() ?? '')
          : this.getMainFrameId();
        const isTopDoc =
          (!sessionId || isWorkerTab) &&
          resourceType === 'Document' &&
          blockRule.matchedRule === 'cdp-origin-lock' &&
          (!sessionMainFrameId || !reqFrameId || reqFrameId === sessionMainFrameId);
        if (isTopDoc) {
          this.blockedDocumentBySession.set(this.sessionKey(counterSessionId), reqUrl);
        }

        const isWriteHold = blockRule.category === 'write-held' || blockRule.category === 'write-stubbed';
        this.incrementBlockedCounters(counterSessionId, isWriteHold);

        const now = Date.now();
        const route = sink.getRoute();
        if (isMutatingForTrace) {
          if (blockRule.category === 'write-stubbed') {
            sink.emitTrace({
              type: 'WriteAttemptObserved',
              ts: now,
              route,
              method: effectiveMethodForTrace,
              url: reqUrl,
              disposition: 'stubbed-200',
              via: 'cdp',
            });
          } else if (blockRule.category === 'write-held' || blockRule.category === 'destructive') {
            sink.emitTrace({
              type: 'WriteAttemptObserved',
              ts: now,
              route,
              method: effectiveMethodForTrace,
              url: reqUrl,
              disposition: 'held',
              via: 'cdp',
            });
          }
        }
        sink.emitTrace({
          type: 'GuardSkipped',
          ts: now,
          route,
          selector: reqUrl,
          text: `${effectiveMethodForTrace} ${reqUrl}`,
          reason: blockRule.reason,
          matchedRule: blockRule.matchedRule,
          category: blockRule.category,
        });

        const completeIntercept = () => {
          if (blockRule!.fulfillPreflight204) {
            void client
              .send(
                'Fetch.fulfillRequest',
                {
                  requestId,
                  responseCode: 204,
                  responseHeaders: [
                    { name: 'Access-Control-Allow-Origin', value: this.targetOrigin },
                    { name: 'Access-Control-Allow-Methods', value: 'GET, POST, PUT, PATCH, OPTIONS' },
                    { name: 'Access-Control-Allow-Headers', value: '*' },
                  ],
                },
                15_000,
                sessionId,
              )
              .catch(() => {});
          } else if (blockRule!.fulfillStub200) {
            const stubId = `rattle-stub-${++this.stubWriteSeq}`;
            const body = Buffer.from(
              JSON.stringify({ ok: true, id: stubId, rattleStubbed: true }),
              'utf8',
            ).toString('base64');
            void client
              .send(
                'Fetch.fulfillRequest',
                {
                  requestId,
                  responseCode: 200,
                  responseHeaders: [
                    { name: 'Content-Type', value: 'application/json; charset=utf-8' },
                    { name: 'Cache-Control', value: 'no-store' },
                    { name: 'X-Vodr-Rattle-Stub', value: '1' },
                  ],
                  body,
                },
                15_000,
                sessionId,
              )
              .catch(() => {});
          } else {
            void client
              .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, 15_000, sessionId)
              .catch(() => {});
          }
        };

        if (blockRule.holdBriefly) {
          setTimeout(completeIntercept, 120);
        } else {
          completeIntercept();
        }
        return;
      }
    } catch {
      if (!SAFE_HTTP_METHODS.has(methodForFallback)) {
        void client
          .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, 15_000, sessionId)
          .catch(() => {});
        return;
      }
    }

    void client.send('Fetch.continueRequest', { requestId }, 15_000, sessionId).catch(() => {});
  }

  private drainWsBlockedItems(
    items: Array<{ url?: string; crossOrigin?: boolean; action?: string; destructive?: boolean }> | null | undefined,
    sink: TabTraceSink,
    counterSessionId?: string,
  ): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    let drained = 0;
    const now = Date.now();
    const route = sink.getRoute();
    for (const item of items) {
      const wsUrl = String(item?.url ?? '');
      if (!wsUrl) continue;
      drained += 1;
      const isCrossOrigin = Boolean(item?.crossOrigin);
      const isDestructive = Boolean(item?.destructive);
      const action = item?.action === 'send' ? 'send' : 'connect';
      this.incrementBlockedCounters(counterSessionId, !isCrossOrigin);
      if (isCrossOrigin) {
        sink.emitTrace({
          type: 'GuardSkipped',
          ts: now,
          route,
          selector: wsUrl,
          text: `WS ${wsUrl}`,
          reason: `WebSocket guard blocked cross-origin ${action} to ${wsUrl}`,
          matchedRule: 'ws-origin-lock',
          category: 'external-origin',
        });
      } else if (isDestructive) {
        sink.emitTrace({
          type: 'WriteAttemptObserved',
          ts: now,
          route,
          method: 'WS',
          url: wsUrl,
          disposition: 'held',
          via: 'page',
        });
        sink.emitTrace({
          type: 'GuardSkipped',
          ts: now,
          route,
          selector: wsUrl,
          text: `WS ${wsUrl}`,
          reason: `WebSocket guard blocked destructive ${action} to ${wsUrl}`,
          matchedRule: 'ws-destructive',
          category: 'destructive',
        });
      } else {
        sink.emitTrace({
          type: 'WriteAttemptObserved',
          ts: now,
          route,
          method: 'WS',
          url: wsUrl,
          disposition: 'held',
          via: 'page',
        });
        sink.emitTrace({
          type: 'GuardSkipped',
          ts: now,
          route,
          selector: wsUrl,
          text: `WS ${wsUrl}`,
          reason: `Safe read-only WebSocket guard held same-origin ${action} to ${wsUrl} (pass --allow-writes to permit mutations)`,
          matchedRule: 'ws-write-hold',
          category: 'write-held',
        });
      }
    }
    return drained;
  }

  /**
   * Drains blocked WebSocket & WebSocketStream records from the tab page
   * (and all dedicated/shared/service workers owned by that tab).
   */
  async drainWsBlocked(tabCdp?: TabCdpAdapter, sink?: TabTraceSink): Promise<number> {
    const activeSink = sink ?? this.mainSink;
    const counterSid = tabCdp?.sessionId;
    let total = 0;

    try {
      const pageItems = tabCdp
        ? await tabCdp.evaluate<Array<{ url?: string; crossOrigin?: boolean; action?: string; destructive?: boolean }>>(
            WS_DRAIN_EXPR,
            false,
            3_000,
          )
        : await this.cdp.evaluate<Array<{ url?: string; crossOrigin?: boolean; action?: string; destructive?: boolean }>>(
            WS_DRAIN_EXPR,
            false,
            3_000,
          );
      total += this.drainWsBlockedItems(pageItems, activeSink, counterSid);
    } catch {
      // page may be navigating or closed
    }

    if (counterSid) {
      const tabWorkers = this.workerTabDedicatedWorkerSessions.get(counterSid);
      if (this.browserCdp && tabWorkers && tabWorkers.size > 0) {
        for (const sid of Array.from(tabWorkers)) {
          try {
            const res = await this.browserCdp.send<{
              result?: { value?: Array<{ url?: string; crossOrigin?: boolean; action?: string; destructive?: boolean }> };
            }>('Runtime.evaluate', { expression: WS_DRAIN_EXPR, returnByValue: true }, 2_000, sid);
            total += this.drainWsBlockedItems(res?.result?.value, activeSink, counterSid);
          } catch {
            // dedicated worker session may have exited
          }
        }
      }
    } else {
      if (this.guardedPageWorkerSessions.size > 0) {
        for (const sid of Array.from(this.guardedPageWorkerSessions)) {
          try {
            const res = await this.cdp.send<{
              result?: { value?: Array<{ url?: string; crossOrigin?: boolean; action?: string; destructive?: boolean }> };
            }>('Runtime.evaluate', { expression: WS_DRAIN_EXPR, returnByValue: true }, 2_000, sid);
            total += this.drainWsBlockedItems(res?.result?.value, this.mainSink, undefined);
          } catch {
            // dedicated worker session may have exited
          }
        }
      }
      if (this.browserCdp && this.guardedWorkerSessions.size > 0) {
        for (const sid of Array.from(this.guardedWorkerSessions)) {
          if (this.dedicatedWorkerParentTab.has(sid)) continue;
          try {
            const res = await this.browserCdp.send<{
              result?: { value?: Array<{ url?: string; crossOrigin?: boolean; action?: string; destructive?: boolean }> };
            }>('Runtime.evaluate', { expression: WS_DRAIN_EXPR, returnByValue: true }, 2_000, sid);
            total += this.drainWsBlockedItems(res?.result?.value, this.mainSink, undefined);
          } catch {
            // worker session may have exited
          }
        }
      }
    }

    return total;
  }

  /**
   * Drains new events from `LoopbackGuardProxy` into the matching tab trace sink.
   */
  drainProxyEvents(): number {
    if (!this.proxy) return 0;
    const fresh: ProxyEvent[] = this.proxy.getEvents(this.drainedProxyEventIdx);
    if (fresh.length === 0) return 0;
    this.drainedProxyEventIdx = fresh[fresh.length - 1]!.index + 1;

    let emitted = 0;
    for (const ev of fresh) {
      const sink = this.tabProxySinks.get(ev.tabKey) ?? this.mainSink;
      const route = sink.getRoute();
      const ts = ev.timestampMs;

      switch (ev.kind) {
        case 'allowed-write':
        case 'ws-allowed':
          sink.emitTrace({
            type: 'WriteAttemptObserved',
            ts,
            route,
            method: ev.method,
            url: ev.url,
            disposition: 'allowed',
            via: 'proxy',
          });
          emitted += 1;
          break;
        case 'write-held':
        case 'ws-write-held':
        case 'ws-hmr-send-dropped':
        case 'destructive':
        case 'ws-destructive': {
          const disp: WriteAttemptSummary['disposition'] = ev.disposition ?? 'held';
          const cat: SkippedControl['category'] =
            ev.category ?? (ev.kind.includes('destructive') ? 'destructive' : 'write-held');
          sink.emitTrace({
            type: 'WriteAttemptObserved',
            ts,
            route,
            method: ev.method,
            url: ev.url,
            disposition: disp,
            via: 'proxy',
          });
          sink.emitTrace({
            type: 'GuardSkipped',
            ts,
            route,
            selector: ev.url,
            text: `${ev.method} ${ev.url}`,
            reason: ev.reason ?? `Loopback guard proxy held ${ev.method} ${ev.url}`,
            matchedRule: ev.matchedRule ?? 'proxy-write-hold',
            category: cat,
          });
          emitted += 1;
          break;
        }
        case 'write-stubbed':
          sink.emitTrace({
            type: 'WriteAttemptObserved',
            ts,
            route,
            method: ev.method,
            url: ev.url,
            disposition: 'stubbed-200',
            via: 'proxy',
          });
          sink.emitTrace({
            type: 'GuardSkipped',
            ts,
            route,
            selector: ev.url,
            text: `${ev.method} ${ev.url}`,
            reason: ev.reason ?? `Sandboxed proxy stubbed ${ev.method} ${ev.url}`,
            matchedRule: ev.matchedRule ?? 'proxy-write-stub-200',
            category: 'write-stubbed',
          });
          emitted += 1;
          break;
        case 'write-stub-preflight':
          sink.emitTrace({
            type: 'GuardSkipped',
            ts,
            route,
            selector: ev.url,
            text: `OPTIONS ${ev.url}`,
            reason: ev.reason ?? `Sandboxed proxy handled preflight for ${ev.url}`,
            matchedRule: ev.matchedRule ?? 'proxy-write-stub-preflight',
            category: 'write-stubbed',
          });
          emitted += 1;
          break;
        case 'external-origin':
        case 'ws-external-origin':
        case 'connect-blocked':
          sink.emitTrace({
            type: 'GuardSkipped',
            ts,
            route,
            selector: ev.url,
            text: `${ev.method} ${ev.url}`,
            reason: ev.reason ?? `Loopback guard proxy blocked ${ev.method} ${ev.url}`,
            matchedRule: ev.matchedRule ?? 'proxy-origin-lock',
            category: ev.category ?? 'external-origin',
          });
          emitted += 1;
          break;
        default:
          break;
      }
    }
    return emitted;
  }

  /**
   * Full page, child-target, and browser-level CDP hygiene teardown (AUD-13, RC4).
   * Releases `browserCdp` and retries closing unconfirmed child tabs unconditionally,
   * even if attached page reconnect throws on hard timeout.
   */
  async teardown(opts: {
    hardTimedOut: boolean;
    abortedBySignal: boolean;
    timeoutSec?: number;
    reconnectForCleanup?: () => Promise<CdpClient>;
    attachedTabNavigatedAway: boolean;
    initialAttachedUrl?: string;
    urlsMatchExactRoute: (actual: string, target: string) => boolean;
  }): Promise<void> {
    this.isTearingDown = true;
    const teardownDeadline = Date.now() + 3_500;
    const remainingBudget = (capMs: number): number => Math.min(capMs, Math.max(0, teardownDeadline - Date.now()));
    const sendBounded = async (
      client: CdpClient,
      method: string,
      params: Record<string, unknown> = {},
      capMs = 1_000,
    ): Promise<void> => {
      const budget = remainingBudget(capMs);
      if (budget <= 50 || client.isClosed()) return;
      await client.send(method, params, budget).catch(() => {});
    };

    try {
      let teardownCdp = this.cdp;
      if ((opts.hardTimedOut || opts.abortedBySignal) && opts.reconnectForCleanup) {
        try {
          teardownCdp = await opts.reconnectForCleanup();
        } catch (err) {
          if (opts.hardTimedOut) {
            throw new Error(
              `Rattle hard timeout after ${opts.timeoutSec} second(s); attached tab cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      // Immediately abort any in-flight hanging navigation (e.g. 35s stalled route on --attach --crawl) (LIFE-2)
      await sendBounded(teardownCdp, 'Page.stopLoading', {}, 1_000);

      await this.closeOwnedChildTargets(teardownCdp, remainingBudget(1_000));

      const scriptIds = Array.from(this.registeredNewDocScriptIds);
      this.registeredNewDocScriptIds.clear();

      const disableTasks: Array<Promise<void>> = [];
      if (this.pageWorkerAutoAttachEnabled) {
        disableTasks.push(
          sendBounded(
            teardownCdp,
            'Target.setAutoAttach',
            { autoAttach: false, waitForDebuggerOnStart: false },
            1_000,
          ),
        );
      }
      if (this.fetchInterceptionEnabled) {
        disableTasks.push(sendBounded(teardownCdp, 'Fetch.disable', {}, 1_000));
      }
      if (this.serviceWorkerBypassed) {
        disableTasks.push(sendBounded(teardownCdp, 'Network.setBypassServiceWorker', { bypass: false }, 1_000));
      }
      for (const scriptId of scriptIds) {
        disableTasks.push(
          sendBounded(teardownCdp, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }, 1_000),
        );
      }
      if (disableTasks.length > 0) {
        await Promise.all(disableTasks);
      }

      if (this.attached && opts.attachedTabNavigatedAway && opts.initialAttachedUrl) {
        await sendBounded(teardownCdp, 'Page.navigate', { url: opts.initialAttachedUrl }, 1_500);
        const restoreDeadline = Math.min(teardownDeadline - 400, Date.now() + 800);
        while (Date.now() < restoreDeadline && !teardownCdp.isClosed()) {
          await sleep(80);
          const evalBudget = Math.min(1_000, Math.max(0, restoreDeadline - Date.now()));
          if (evalBudget <= 50) break;
          const cur = await teardownCdp.evaluate<string>('location.href', false, evalBudget).catch(() => '');
          if (cur && opts.urlsMatchExactRoute(cur, opts.initialAttachedUrl)) break;
        }
      }

      // Unified runtime teardown restores all 13 patched globals, destroys overlay, and strips data-vodr-rattle-* attrs
      const evalBudget = remainingBudget(1_200);
      if (evalBudget > 50 && !teardownCdp.isClosed()) {
        await teardownCdp
          .evaluate(
            'if (window.__rattle && window.__rattle.teardown) { window.__rattle.teardown(); } else { if (globalThis.__vodrRattleWsGuard) globalThis.__vodrRattleWsGuard.restore(); if (window.__vodrRattleProbe) window.__vodrRattleProbe.teardown(); if (window.__vodrRattleOverlay) window.__vodrRattleOverlay.destroy(); }',
            false,
            evalBudget,
          )
          .catch(() => {});
      }

      const restoreTasks: Array<Promise<void>> = [
        sendBounded(teardownCdp, 'Emulation.clearDeviceMetricsOverride', {}, 1_000),
      ];
      if (this.focusEmulationEnabled) {
        restoreTasks.push(
          sendBounded(teardownCdp, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 1_000),
        );
      }
      if (this.cspBypassed) {
        restoreTasks.push(sendBounded(teardownCdp, 'Page.setBypassCSP', { enabled: false }, 1_000));
      }
      await Promise.all(restoreTasks);
    } finally {
      if (this.browserCdp) {
        const bCdp = this.browserCdp;
        this.browserCdp = null;
        const browserBudget = Math.min(1_000, Math.max(250, teardownDeadline - Date.now()));
        await this.closeOwnedChildTargets(bCdp, browserBudget);
        if (this.browserAutoAttachEnabled) {
          this.browserAutoAttachEnabled = false;
          const autoAttachBudget = Math.min(1_000, Math.max(250, teardownDeadline - Date.now()));
          await bCdp
            .send(
              'Target.setAutoAttach',
              {
                autoAttach: false,
                waitForDebuggerOnStart: false,
                flatten: true,
              },
              autoAttachBudget,
            )
            .catch(() => {});
        }
        bCdp.close();
      }
    }
  }
}
