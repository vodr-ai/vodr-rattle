import type { BoundingBox } from './types.js';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

type EventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

export interface CdpEvalResult<T = unknown> {
  value: T;
}

/**
 * Zero-dependency Chrome DevTools Protocol client over Node's native WebSocket.
 */
export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private pendingOnce = new Set<{ cancel: (err: Error) => void }>();
  private closeListeners = new Set<(err: Error) => void>();
  private listeners = new Map<string, Set<EventHandler>>();
  private closed = false;

  isClosed(): boolean {
    return (
      this.closed ||
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSING ||
      this.ws.readyState === WebSocket.CLOSED
    );
  }

  onClose(handler: (err: Error) => void): () => void {
    if (this.closed) {
      return () => {};
    }
    this.closeListeners.add(handler);
    return () => {
      this.closeListeners.delete(handler);
    };
  }

  private notifyCloseListeners(err: Error): void {
    if (this.closeListeners.size === 0) return;
    const snapshot = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const fn of snapshot) {
      try {
        fn(err);
      } catch {
        // ignore close listener errors
      }
    }
  }

  async connect(wsUrl: string, timeoutMs = 10_000): Promise<void> {
    if (typeof WebSocket === 'undefined') {
      throw new Error('Global WebSocket is unavailable. Vodr Rattle requires Node.js >= 22.');
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timed out connecting to Chrome CDP at ${wsUrl}`));
        }
      }, timeoutMs);

      ws.addEventListener('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`WebSocket connection error connecting to ${wsUrl}`));
        }
      });

      ws.addEventListener('message', (event) => {
        void this.handleMessage(event.data);
      });

      ws.addEventListener('close', () => {
        this.closed = true;
        const closeErr = new Error('CDP socket closed while waiting for event');
        for (const [id, call] of this.pending.entries()) {
          clearTimeout(call.timer);
          call.reject(new Error(`CDP socket closed while waiting for ${call.method} (#${id})`));
        }
        this.pending.clear();
        for (const waiter of Array.from(this.pendingOnce)) {
          waiter.cancel(closeErr);
        }
        this.pendingOnce.clear();
        this.notifyCloseListeners(closeErr);
      });
    });
  }

  private async handleMessage(rawData: unknown): Promise<void> {
    let text: string;
    if (typeof rawData === 'string') {
      text = rawData;
    } else if (rawData instanceof ArrayBuffer) {
      text = Buffer.from(rawData).toString('utf8');
    } else if (rawData && typeof (rawData as Blob).text === 'function') {
      text = await (rawData as Blob).text();
    } else {
      text = String(rawData);
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const call = this.pending.get(msg.id);
      if (!call) return;
      this.pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: number; data?: string };
        call.reject(
          new Error(
            `CDP ${call.method} failed (${errObj.code ?? 'err'}): ${errObj.message ?? 'unknown'}${errObj.data ? ` — ${errObj.data}` : ''}`,
          ),
        );
      } else {
        call.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === 'string') {
      const handlers = this.listeners.get(msg.method);
      if (!handlers || handlers.size === 0) return;
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
      for (const handler of handlers) {
        try {
          handler(params, sessionId);
        } catch {
          // Never allow an event listener error to break the CDP loop
        }
      }
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
    sessionId?: string,
  ): Promise<T> {
    if (!this.ws || this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket is not open (cannot send ${method})`));
    }

    const id = this.nextId++;
    const payload = sessionId
      ? JSON.stringify({ id, method, params, sessionId })
      : JSON.stringify({ id, method, params });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      });

      try {
        this.ws!.send(payload);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(event: string, handler: EventHandler): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  once(
    event: string,
    predicate?: (params: Record<string, unknown>) => boolean,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (this.isClosed()) {
      return Promise.reject(new Error(`CDP socket is closed (cannot wait for ${event})`));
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

  async evaluate<T = unknown>(
    expression: string,
    awaitPromise = true,
    timeoutMs = 15_000,
    sessionId?: string,
  ): Promise<T> {
    const res = await this.send<{
      result?: { type?: string; value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
      },
      timeoutMs,
      sessionId,
    );

    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown evaluation exception';
      throw new Error(`Page evaluation error: ${detail}`);
    }

    return res.result?.value as T;
  }

  async setViewport(width: number, height: number, _isMobile: boolean, sessionId?: string): Promise<void> {
    await this.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: width,
        screenHeight: height,
      },
      15_000,
      sessionId,
    );
  }

  async moveMouse(x: number, y: number, sessionId?: string): Promise<void> {
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        clickCount: 0,
      },
      15_000,
      sessionId,
    );
  }

  async clickAt(x: number, y: number, clickCount = 1, sessionId?: string): Promise<void> {
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount,
      },
      15_000,
      sessionId,
    );
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount,
      },
      15_000,
      sessionId,
    );
  }

  async rapidDoubleClickAt(x: number, y: number, gapMs = 35, sessionId?: string): Promise<void> {
    await this.clickAt(x, y, 1, sessionId);
    await sleep(gapMs);
    await this.clickAt(x, y, 2, sessionId);
  }

  async insertText(text: string, sessionId?: string): Promise<void> {
    await this.send('Input.insertText', { text }, 15_000, sessionId);
  }

  async pressKey(key: string, code: string, windowsVirtualKeyCode: number, sessionId?: string): Promise<void> {
    await this.send(
      'Input.dispatchKeyEvent',
      {
        type: 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode,
      },
      15_000,
      sessionId,
    );
    await this.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode,
      },
      15_000,
      sessionId,
    );
  }

  async captureClip(
    rect: BoundingBox | undefined,
    viewportWidth: number,
    viewportHeight: number,
    padding = 40,
    sessionId?: string,
  ): Promise<string | undefined> {
    try {
      const vpW = Math.max(100, viewportWidth);
      const vpH = Math.max(100, viewportHeight);

      if (!rect || rect.width <= 0 || rect.height <= 0) {
        const full = await this.send<{ data?: string }>(
          'Page.captureScreenshot',
          {
            format: 'png',
            fromSurface: true,
          },
          15_000,
          sessionId,
        );
        return full.data;
      }

      const x = Math.max(0, Math.floor(rect.x - padding));
      const y = Math.max(0, Math.floor(rect.y - padding));
      const right = Math.min(vpW, Math.ceil(rect.x + rect.width + padding));
      const bottom = Math.min(vpH, Math.ceil(rect.y + rect.height + padding));
      const width = Math.max(80, Math.min(vpW - x, right - x));
      const height = Math.max(60, Math.min(vpH - y, bottom - y));

      if (width < 2 || height < 2) {
        const full = await this.send<{ data?: string }>(
          'Page.captureScreenshot',
          {
            format: 'png',
            fromSurface: true,
          },
          15_000,
          sessionId,
        );
        return full.data;
      }

      const shot = await this.send<{ data?: string }>(
        'Page.captureScreenshot',
        {
          format: 'png',
          fromSurface: true,
          clip: {
            x,
            y,
            width,
            height,
            scale: 1,
          },
        },
        15_000,
        sessionId,
      );
      return shot.data;
    } catch {
      return undefined;
    }
  }

  private makeInspectObjectGroup(): string {
    return `rattle-inspect-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  /**
   * Classifies listeners of the requested event types on a resolved CDP RemoteObject
   * (Element, ShadowRoot, etc.) using DOMDebugger.getEventListeners.
   * CRITICAL: If a matched listener has no inspectable handler source (e.g. missing handler
   * object, opaque bound/native listener, or toString failure), treat it as 'real' — never
   * classify as 'empty' unless source code was actually retrieved and confirmed empty.
   */
  async classifyObjectEventListeners(
    objectId: string,
    eventTypes: readonly string[],
    depth = 1,
    objectGroup?: string,
    sessionId?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    const listenerRes = await this.send<{
      listeners?: Array<{
        type?: string;
        handler?: { objectId?: string; description?: string };
        originalHandler?: { objectId?: string; description?: string };
        backendNodeId?: number;
      }>;
    }>(
      'DOMDebugger.getEventListeners',
      {
        objectId,
        depth,
        pierce: false,
      },
      15_000,
      sessionId,
    );

    const wanted = new Set(eventTypes);
    const matchedListeners = (listenerRes.listeners ?? []).filter((l) =>
      wanted.has(String(l.type ?? '').toLowerCase()),
    );
    if (matchedListeners.length === 0) return 'none';

    let sawEmpty = false;
    for (const l of matchedListeners) {
      const fnObj = l.handler ?? l.originalHandler;
      let src = '';
      let hasSource = false;

      if (fnObj?.description && fnObj.description.trim().length > 0) {
        src = fnObj.description;
        hasSource = true;
      }

      if (!hasSource && fnObj?.objectId) {
        try {
          const fnRes = await this.send<{ result?: { value?: string } }>(
            'Runtime.callFunctionOn',
            {
              objectId: fnObj.objectId,
              functionDeclaration: 'function() { return Function.prototype.toString.call(this); }',
              returnByValue: true,
            },
            15_000,
            sessionId,
          );
          if (typeof fnRes.result?.value === 'string' && fnRes.result.value.trim().length > 0) {
            src = fnRes.result.value;
            hasSource = true;
          }
        } catch {
          // ignore — treat as 'real' below when source cannot be retrieved
        }
      }

      if (!hasSource) {
        return 'real';
      }

      const listenerType = String(l.type ?? '').toLowerCase();
      let isEmpty = isEmptyFunctionSource(src);
      if (
        !isEmpty &&
        listenerType &&
        new RegExp(`^function\\s+on${listenerType}\\s*\\(\\s*\\)\\s*\\{\\s*\\[native code\\]\\s*\\}$`, 'i').test(
          src.trim(),
        )
      ) {
        // Blink compiles literally empty inline attributes like onclick="" or onkeydown=""
        // into `function onclick() { [native code] }`. Verify the DOM attribute is empty.
        try {
          let attrTargetObjectId = objectId;
          if (depth !== 1 && typeof l.backendNodeId === 'number') {
            const resolved = await this.send<{ object?: { objectId?: string } }>(
              'DOM.resolveNode',
              {
                backendNodeId: l.backendNodeId,
                ...(objectGroup ? { objectGroup } : {}),
              },
              15_000,
              sessionId,
            );
            if (resolved.object?.objectId) {
              attrTargetObjectId = resolved.object.objectId;
            }
          }
          const attrRes = await this.send<{ result?: { value?: boolean } }>(
            'Runtime.callFunctionOn',
            {
              objectId: attrTargetObjectId,
              functionDeclaration: `function(attrName) {
              return Boolean(this && typeof this.hasAttribute === 'function' && this.hasAttribute(attrName) && (this.getAttribute(attrName) || '').trim() === '');
            }`,
              arguments: [{ value: `on${listenerType}` }],
              returnByValue: true,
            },
            15_000,
            sessionId,
          );
          if (attrRes.result?.value === true) {
            isEmpty = true;
          }
        } catch {
          // keep isEmpty = false ('real') on failure
        }
      }

      if (!isEmpty && fnObj?.objectId && /(?:\.value\b|\[['"]value['"]\])/.test(src)) {
        // Vue 3 createInvoker registers a generic wrapper function on addEventListener
        // whose own `.value` property holds the actual user handler (or array of handlers).
        try {
          const invokerRes = await this.send<{
            result?: { value?: { isInvoker: boolean; sources: string[] } | null };
          }>(
            'Runtime.callFunctionOn',
            {
              objectId: fnObj.objectId,
              functionDeclaration: `function() {
              if (!this || typeof this !== 'function') return null;
              if (!Object.prototype.hasOwnProperty.call(this, 'value')) return null;
              const v = this.value;
              if (v === null || v === undefined) {
                return Object.prototype.hasOwnProperty.call(this, 'attached')
                  ? { isInvoker: true, sources: [] }
                  : null;
              }
              const list = Array.isArray(v) ? v : [v];
              return {
                isInvoker: true,
                sources: list.map((item) => (typeof item === 'function' ? Function.prototype.toString.call(item) : '__non_fn__')),
              };
            }`,
              returnByValue: true,
            },
            15_000,
            sessionId,
          );
          const invData = invokerRes.result?.value;
          if (invData && invData.isInvoker) {
            if (
              invData.sources.length === 0 ||
              invData.sources.every((s) => s !== '__non_fn__' && isEmptyFunctionSource(s))
            ) {
              isEmpty = true;
            }
          }
        } catch {
          // keep isEmpty = false ('real') on failure
        }
      }

      if (isEmpty) {
        sawEmpty = true;
      } else {
        return 'real';
      }
    }
    return sawEmpty ? 'empty' : 'none';
  }

  /**
   * Inspects direct DOM listeners of the requested event types attached to an element
   * via CDP DOMDebugger.getEventListeners (piercing open shadow DOM via source-map helpers),
   * distinguishing no handler ('none'), empty/comment-only stub handlers ('empty'),
   * and real non-empty handlers ('real').
   */
  async inspectDirectEventListeners(
    rattleId: string,
    eventTypes: readonly string[],
    fallbackSelector?: string,
    sessionId?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    const expr = `(() => {
      ${buildFindElementJs(rattleId, fallbackSelector)}
      return el;
    })()`;
    const objectGroup = this.makeInspectObjectGroup();
    try {
      const evalRes = await this.send<{
        result?: { objectId?: string; subtype?: string };
      }>(
        'Runtime.evaluate',
        {
          expression: expr,
          returnByValue: false,
          objectGroup,
        },
        15_000,
        sessionId,
      );
      const objectId = evalRes.result?.objectId;
      if (!objectId || evalRes.result?.subtype === 'null') return 'none';

      return await this.classifyObjectEventListeners(objectId, eventTypes, 1, objectGroup, sessionId);
    } catch {
      return 'none';
    } finally {
      await this.send('Runtime.releaseObjectGroup', { objectGroup }, 15_000, sessionId).catch(() => {});
    }
  }

  /**
   * Inspects direct DOM click/activation listeners attached to an element via CDP
   * DOMDebugger.getEventListeners, distinguishing no handler ('none'), empty/comment-only
   * stub handlers like `() => {}` or `onclick=""` ('empty'), and real non-empty handlers ('real').
   */
  async inspectDirectClickHandler(
    rattleId: string,
    fallbackSelector?: string,
    sessionId?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    return this.inspectDirectEventListeners(
      rattleId,
      ['click', 'mouseup', 'pointerup'],
      fallbackSelector,
      sessionId,
    );
  }

  /**
   * Inspects direct `submit` event listeners attached to a `<form>` element via CDP
   * DOMDebugger.getEventListeners.
   */
  async inspectDirectFormSubmitHandler(
    formRattleId: string,
    fallbackSelector?: string,
    sessionId?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    const expr = `(() => {
      const id = ${JSON.stringify(formRattleId)};
      const fb = ${JSON.stringify(fallbackSelector ?? '')};
      const sm = window.__vodrRattleSourceMap;
      let el = sm && sm.findByRattleAttr ? sm.findByRattleAttr('data-vodr-rattle-form', id) : null;
      if (!el && id) el = document.querySelector('[data-vodr-rattle-form=' + JSON.stringify(id) + ']');
      if (!el && fb) {
        try {
          el = sm && sm.querySelectorDeep ? sm.querySelectorDeep(fb) : document.querySelector(fb);
        } catch {}
      }
      return el;
    })()`;
    const objectGroup = this.makeInspectObjectGroup();
    try {
      const evalRes = await this.send<{ result?: { objectId?: string; subtype?: string } }>(
        'Runtime.evaluate',
        { expression: expr, returnByValue: false, objectGroup },
        15_000,
        sessionId,
      );
      const objectId = evalRes.result?.objectId;
      if (!objectId || evalRes.result?.subtype === 'null') return 'none';
      return await this.classifyObjectEventListeners(objectId, ['submit'], 1, objectGroup, sessionId);
    } catch {
      return 'none';
    } finally {
      await this.send('Runtime.releaseObjectGroup', { objectGroup }, 15_000, sessionId).catch(() => {});
    }
  }

  /**
   * Inspects direct click listeners on an element inside a same-origin `<iframe>`.
   */
  async inspectIframeClickHandler(
    iframeId: string,
    controlId: string,
    sessionId?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    const expr = `(() => {
      const iframe = document.querySelector('[data-vodr-rattle-iframe=' + JSON.stringify(${JSON.stringify(iframeId)}) + ']');
      if (!iframe || !iframe.contentDocument) return null;
      return iframe.contentDocument.querySelector('[data-vodr-rattle-id=' + JSON.stringify(${JSON.stringify(controlId)}) + ']');
    })()`;
    const objectGroup = this.makeInspectObjectGroup();
    try {
      const evalRes = await this.send<{ result?: { objectId?: string; subtype?: string } }>(
        'Runtime.evaluate',
        { expression: expr, returnByValue: false, objectGroup },
        15_000,
        sessionId,
      );
      const objectId = evalRes.result?.objectId;
      if (!objectId || evalRes.result?.subtype === 'null') return 'none';
      return await this.classifyObjectEventListeners(
        objectId,
        ['click', 'mouseup', 'pointerup'],
        1,
        objectGroup,
        sessionId,
      );
    } catch {
      return 'none';
    } finally {
      await this.send('Runtime.releaseObjectGroup', { objectGroup }, 15_000, sessionId).catch(() => {});
    }
  }

  /**
   * Inspects direct DOM keyboard activation listeners (keydown/keyup/keypress) attached
   * to an element via CDP DOMDebugger.getEventListeners. When the element itself has no
   * direct keyboard listener ('none'), also inspects its open shadowRoot subtree (depth: -1
   * for custom elements such as Lit/Shoelace), any enclosing ShadowRoot (depth: 1 for
   * ShadowRoot-delegated handlers), and composed ancestor WAI-ARIA widget containers.
   */
  async inspectDirectKeyboardHandler(
    rattleId: string,
    fallbackSelector?: string,
    sessionId?: string,
  ): Promise<'none' | 'empty' | 'real'> {
    const keyboardEvents = ['keydown', 'keyup', 'keypress'] as const;
    const direct = await this.inspectDirectEventListeners(
      rattleId,
      keyboardEvents,
      fallbackSelector,
      sessionId,
    );
    if (direct !== 'none') return direct;

    const ariaWidgetSelector =
      '[role="menubar"], [role="menu"], [role="toolbar"], [role="tablist"], [role="listbox"], [role="radiogroup"], [role="group"], [role="tree"]';
    const expr = `(() => {
      ${buildFindElementJs(rattleId, fallbackSelector)}
      if (!el) return null;
      const ownShadow = el.shadowRoot || null;
      const ancestors = [];
      const seen = new Set([el]);
      if (ownShadow) {
        seen.add(ownShadow);
      }
      const elRoot = el.getRootNode ? el.getRootNode() : null;
      if (elRoot && typeof ShadowRoot !== 'undefined' && elRoot instanceof ShadowRoot && !seen.has(elRoot)) {
        seen.add(elRoot);
        ancestors.push(elRoot);
      }
      const roleSelector = ${JSON.stringify(ariaWidgetSelector)};
      const getComposedParent = (node) => {
        if (!node) return null;
        if (node.assignedSlot) return node.assignedSlot;
        if (node.parentElement) return node.parentElement;
        const root = node.getRootNode ? node.getRootNode() : null;
        if (root && typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
          if (!seen.has(root)) {
            seen.add(root);
            ancestors.push(root);
          }
          if (root.host) {
            return root.host;
          }
        }
        return null;
      };
      let cur = getComposedParent(el);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        try {
          if (typeof cur.matches === 'function' && cur.matches(roleSelector)) {
            ancestors.push(cur);
            if (cur.shadowRoot && !seen.has(cur.shadowRoot)) {
              seen.add(cur.shadowRoot);
              ancestors.push(cur.shadowRoot);
            }
          }
        } catch {}
        cur = getComposedParent(cur);
      }
      if (!ownShadow && ancestors.length === 0) return null;
      return { ownShadow, ancestors };
    })()`;

    const objectGroup = this.makeInspectObjectGroup();
    try {
      const evalRes = await this.send<{
        result?: { objectId?: string; subtype?: string };
      }>(
        'Runtime.evaluate',
        {
          expression: expr,
          returnByValue: false,
          objectGroup,
        },
        15_000,
        sessionId,
      );
      const wrapperObjectId = evalRes.result?.objectId;
      if (!wrapperObjectId || evalRes.result?.subtype === 'null') return 'none';

      const wrapperPropsRes = await this.send<{
        result?: Array<{
          name: string;
          value?: { objectId?: string; subtype?: string; className?: string };
        }>;
      }>(
        'Runtime.getProperties',
        {
          objectId: wrapperObjectId,
          ownProperties: true,
        },
        15_000,
        sessionId,
      );

      const ownShadowObjectId = wrapperPropsRes.result?.find(
        (p) => p.name === 'ownShadow' && p.value?.subtype !== 'null',
      )?.value?.objectId;
      const ancestorsArrayObjectId = wrapperPropsRes.result?.find((p) => p.name === 'ancestors')?.value?.objectId;

      let sawOwnShadowEmpty = false;
      if (ownShadowObjectId) {
        const verdict = await this.classifyObjectEventListeners(
          ownShadowObjectId,
          keyboardEvents,
          -1,
          objectGroup,
          sessionId,
        );
        if (verdict === 'real') return 'real';
        if (verdict === 'empty') {
          sawOwnShadowEmpty = true;
        }
      }

      if (ancestorsArrayObjectId) {
        const ancestorPropsRes = await this.send<{
          result?: Array<{
            name: string;
            value?: { objectId?: string; subtype?: string; className?: string };
          }>;
        }>(
          'Runtime.getProperties',
          {
            objectId: ancestorsArrayObjectId,
            ownProperties: true,
          },
          15_000,
          sessionId,
        );

        const indexedProps = (ancestorPropsRes.result ?? [])
          .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId)
          .sort((a, b) => Number(a.name) - Number(b.name));

        for (const prop of indexedProps) {
          const targetObjectId = prop.value?.objectId;
          if (!targetObjectId) continue;
          const verdict = await this.classifyObjectEventListeners(
            targetObjectId,
            keyboardEvents,
            1,
            objectGroup,
            sessionId,
          );
          if (verdict === 'real') return 'real';
        }
      }
      return sawOwnShadowEmpty ? 'empty' : 'none';
    } catch {
      return 'none';
    } finally {
      await this.send('Runtime.releaseObjectGroup', { objectGroup }, 15_000, sessionId).catch(() => {});
    }
  }

  close(): void {
    this.closed = true;
    const closeErr = new Error('CDP client closed before event arrived');
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error(`CDP client closed before ${call.method} completed`));
    }
    this.pending.clear();
    for (const waiter of Array.from(this.pendingOnce)) {
      waiter.cancel(closeErr);
    }
    this.pendingOnce.clear();
    this.notifyCloseListeners(closeErr);
    this.listeners.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

export function buildFindElementJs(rattleId: string, fallbackSelector?: string): string {
  return `
      const id = ${JSON.stringify(rattleId)};
      const fb = ${JSON.stringify(fallbackSelector ?? '')};
      const sm = window.__vodrRattleSourceMap;
      let el = sm && sm.findByRattleAttr ? sm.findByRattleAttr('data-vodr-rattle-id', id) : null;
      if (!el) {
        for (const n of document.querySelectorAll('[data-vodr-rattle-id]')) {
          if (n.getAttribute('data-vodr-rattle-id') === id) { el = n; break; }
        }
      }
      if (!el && fb) {
        try {
          el = sm && sm.querySelectorDeep ? sm.querySelectorDeep(fb) : document.querySelector(fb);
        } catch {}
      }
    `;
}

const TRIVIAL_NOOP_STMT_RE =
  /^(?:return(?:\s+(?:undefined|null|false|true|void(?:\s+0|\s*\(\s*0\s*\))))?|undefined|null|false|true|void(?:\s+0|\s*\(\s*0\s*\))|[A-Za-z_$][\w$]*\.(?:preventDefault|stopPropagation|stopImmediatePropagation)\s*\(\s*\)|[A-Za-z_$][\w$]*\.returnValue\s*=\s*false|await\s+(?:Promise\.resolve\s*\([^()]*\)|undefined|null|false|true|0|''|""))$/i;

const TRIVIAL_NON_DOM_ASSIGN_RE =
  /^(?:(?:let|const|var)\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:=|\+=|-=|\*=|\/=|\|=|&=|\?\?=)\s*(?:true|false|null|undefined|void\s+0|-?\d+(?:\.\d+)?|'[^'\\]*'|"[^"\\]*"|`[^`\\$]*`|\[\s*\]|\{\s*\}|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/;

const TRIVIAL_NON_DOM_UPDATE_RE =
  /^(?:\+\+|--)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\+\+|--)?$/;

const DOM_OR_BROWSER_EFFECT_RE =
  /(?:^|\.)(?:document|location|history|localStorage|sessionStorage|navigator|cookieStore|indexedDB|caches|this|textContent|innerHTML|innerText|outerHTML|value|checked|selected|selectedIndex|disabled|hidden|open|className|classList|style|cssText|dataset|href|src|srcset|title|hash|search|pathname|scrollTop|scrollLeft|tabIndex|aria[A-Z]\w*|onload|onclick|onsubmit)$/i;

function isTrivialNoopStatements(body: string): boolean {
  const cleaned = body.trim();
  if (!cleaned) return true;
  // Control flow, blocks, try/catch, or arbitrary calls disqualify trivial stub classification
  if (/[{}?]|\b(?:if|else|for|while|do|switch|try|catch|throw|new|yield|delete)\b/.test(cleaned)) {
    return false;
  }
  const stmts = cleaned
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (stmts.length === 0) return true;
  for (const stmt of stmts) {
    if (TRIVIAL_NOOP_STMT_RE.test(stmt)) continue;
    const assignMatch = TRIVIAL_NON_DOM_ASSIGN_RE.exec(stmt);
    if (assignMatch) {
      const lhs = assignMatch[1] ?? '';
      if (lhs && !DOM_OR_BROWSER_EFFECT_RE.test(lhs) && !/\b(?:document|location|history|localStorage|sessionStorage|navigator)\b/.test(lhs)) {
        continue;
      }
    }
    if (/^\+\+|--|\+\+$|--$/.test(stmt)) {
      const updMatch = TRIVIAL_NON_DOM_UPDATE_RE.exec(stmt);
      const target = updMatch?.[1] ?? '';
      if (target && !DOM_OR_BROWSER_EFFECT_RE.test(target) && !/\b(?:document|location|history|localStorage|sessionStorage|navigator)\b/.test(target)) {
        continue;
      }
    }
    return false;
  }
  return true;
}

export function isEmptyFunctionSource(raw: string): boolean {
  if (!raw || !raw.trim()) return true;
  if (/\[native code\]/i.test(raw)) return false;
  // Strip /* ... */ and // ... comments
  const noComments = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n\r]*/g, '')
    .trim();
  if (!noComments) return true;
  // Check block body `{ ... }`
  const braceStart = noComments.indexOf('{');
  const braceEnd = noComments.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    const inner = noComments.slice(braceStart + 1, braceEnd).trim();
    return isTrivialNoopStatements(inner);
  }
  // Check concise arrow expression `() => undefined` / `() => e.preventDefault()` / `() => (window.__x = 1)`
  const arrowIdx = noComments.indexOf('=>');
  if (arrowIdx !== -1) {
    const expr = noComments.slice(arrowIdx + 2).replace(/^\(\s*([\s\S]*?)\s*\)$/, '$1').trim();
    return isTrivialNoopStatements(expr);
  }
  // Bare inline HTML attribute script body without `{...}` or `=>` (e.g. `";;;"`, `"return false;"`, `"event.preventDefault()"`)
  return isTrivialNoopStatements(noComments);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
