import {
  buildStableSelector,
  findByRattleAttr,
  getComposedParent,
  getRattleWindow,
  querySelectorDeep,
  walkComposed,
  type RattleSourceMapApi,
  type SourceAttribution,
} from './dom.js';

interface FrameworkAttribution {
  framework: 'react' | 'vue' | 'svelte' | 'dom';
  componentName?: string;
  sourceFile?: string;
  sourceLine?: number;
}

interface DebugSourceLike {
  fileName?: string;
  lineNumber?: number;
}

interface DebugStackLike {
  stack?: string;
}

interface ReactFiberLike {
  _debugSource?: DebugSourceLike;
  _debugStack?: DebugStackLike;
  _debugOwner?: ReactFiberLike;
  name?: string;
  type?: unknown;
  return?: ReactFiberLike;
}

interface VueOptionsLike {
  name?: string;
  __name?: string;
  _componentTag?: string;
  __file?: string;
}

interface VueComponentLike {
  type?: VueOptionsLike;
  vnode?: { type?: VueOptionsLike };
  proxy?: { $options?: VueOptionsLike };
}

interface SvelteMetaLike {
  loc?: { file?: string; line?: number };
  file?: string;
}

function trimFilePath(filePath: unknown): string | undefined {
  if (!filePath || typeof filePath !== 'string') return undefined;
  const normalized = filePath.replace(/\\/g, '/');
  const markers = ['/src/', '/app/', '/pages/', '/components/', '/routes/', '/lib/'];
  for (const marker of markers) {
    const idx = normalized.lastIndexOf(marker);
    if (idx !== -1) return normalized.slice(idx + 1);
  }
  const parts = normalized.split('/');
  return parts.slice(-3).join('/');
}

function parseStackSource(stack: unknown): { sourceFile?: string; sourceLine: number } | null {
  if (!stack || typeof stack !== 'string') return null;
  const lines = stack.split(/\r?\n/);
  for (const line of lines) {
    if (/node_modules\/|react-jsx|react-dom|react\.development|scheduler/i.test(line)) continue;
    const match = line.match(
      /(?:https?:\/\/[^/\s]+|file:\/\/)?([^\s()?:]+\.(?:tsx|jsx|ts|js))(?:\?[^\s():]*)?:(\d+)/,
    );
    if (match && match[1] && match[2]) {
      return {
        sourceFile: trimFilePath(match[1]),
        sourceLine: Number(match[2]),
      };
    }
  }
  return null;
}

function unwrapReactTypeName(t: unknown): string | undefined {
  if (!t) return undefined;
  if (typeof t === 'function') {
    const fn = t as { displayName?: string; name?: string };
    return fn.displayName || fn.name || undefined;
  }
  if (typeof t === 'object') {
    const obj = t as {
      displayName?: string;
      render?: { displayName?: string; name?: string };
      type?: unknown;
    };
    if (obj.displayName) return obj.displayName;
    if (obj.render && (obj.render.displayName || obj.render.name)) {
      return obj.render.displayName || obj.render.name;
    }
    if (obj.type && obj.type !== t) return unwrapReactTypeName(obj.type);
  }
  return undefined;
}

function extractReactFiber(el: Element): FrameworkAttribution | null {
  let keys: string[];
  try {
    keys = Object.keys(el);
  } catch {
    return null;
  }
  const fiberKey = keys.find(
    (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
  );
  const propsKey = keys.find(
    (k) => k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$'),
  );
  if (!fiberKey && !propsKey) return null;

  const rec = el as unknown as Record<string, unknown>;
  let fiber = (fiberKey ? rec[fiberKey] : null) as ReactFiberLike | null | undefined;
  let componentName: string | undefined;
  let sourceFile: string | undefined;
  let sourceLine: number | undefined;
  let hops = 0;

  while (fiber && hops < 12) {
    if (!sourceFile && fiber._debugSource && fiber._debugSource.fileName) {
      sourceFile = trimFilePath(fiber._debugSource.fileName);
      sourceLine = typeof fiber._debugSource.lineNumber === 'number' ? fiber._debugSource.lineNumber : undefined;
    }
    if (!sourceFile && fiber._debugStack && typeof fiber._debugStack.stack === 'string') {
      const parsed = parseStackSource(fiber._debugStack.stack);
      if (parsed) {
        sourceFile = parsed.sourceFile;
        sourceLine = parsed.sourceLine;
      }
    }
    if (
      !sourceFile &&
      fiber._debugOwner &&
      fiber._debugOwner._debugStack &&
      typeof fiber._debugOwner._debugStack.stack === 'string'
    ) {
      const parsed = parseStackSource(fiber._debugOwner._debugStack.stack);
      if (parsed) {
        sourceFile = parsed.sourceFile;
        sourceLine = parsed.sourceLine;
      }
    }
    if (!componentName) {
      const owner = fiber._debugOwner || fiber;
      if (owner && typeof owner.name === 'string' && owner.name && !owner.type) {
        componentName = owner.name;
      } else {
        componentName = unwrapReactTypeName(owner && owner.type);
      }
    }
    if (componentName && sourceFile) break;
    fiber = fiber.return;
    hops += 1;
  }

  return { framework: 'react', componentName, sourceFile, sourceLine };
}

function extractVueSource(el: Element): FrameworkAttribution | null {
  let cur: Element | null = el;
  for (let i = 0; i < 8 && cur; i += 1) {
    const rec = cur as unknown as {
      __vueParentComponent?: VueComponentLike;
      __vue__?: { $options?: VueOptionsLike };
      __vnode?: { type?: VueOptionsLike };
      __vei?: unknown;
      _vei?: unknown;
    };
    const comp = rec.__vueParentComponent;
    if (comp) {
      const compType = comp.type || (comp.vnode && comp.vnode.type) || null;
      const componentName =
        (compType && (compType.name || compType.__name)) ||
        (comp.proxy && comp.proxy.$options && (comp.proxy.$options.name || comp.proxy.$options.__name)) ||
        undefined;
      const sourceFile = trimFilePath(
        (compType && compType.__file) ||
          (comp.proxy && comp.proxy.$options && comp.proxy.$options.__file),
      );
      return { framework: 'vue', componentName, sourceFile };
    }
    if (rec.__vue__ && rec.__vue__.$options) {
      const opts = rec.__vue__.$options;
      const componentName = opts.name || opts._componentTag || undefined;
      const sourceFile = trimFilePath(opts.__file);
      return { framework: 'vue', componentName, sourceFile };
    }
    if (rec.__vnode || rec.__vei || rec._vei) {
      const vType = rec.__vnode && rec.__vnode.type;
      const componentName =
        vType && typeof vType === 'object' ? vType.name || vType.__name : undefined;
      const sourceFile = vType && typeof vType === 'object' ? trimFilePath(vType.__file) : undefined;
      return { framework: 'vue', componentName, sourceFile };
    }
    cur = getComposedParent(cur);
  }
  return null;
}

function extractSvelteSource(el: Element): FrameworkAttribution | null {
  let cur: Element | null = el;
  for (let i = 0; i < 8 && cur; i += 1) {
    const meta = (cur as unknown as { __svelte_meta?: SvelteMetaLike }).__svelte_meta;
    if (meta) {
      if (meta.loc) {
        return {
          framework: 'svelte',
          sourceFile: trimFilePath(meta.loc.file),
          sourceLine: typeof meta.loc.line === 'number' ? meta.loc.line + 1 : undefined,
        };
      }
      return {
        framework: 'svelte',
        sourceFile: trimFilePath(meta.file),
      };
    }
    cur = getComposedParent(cur);
  }
  return null;
}

function extractAngularSource(el: Element): FrameworkAttribution | null {
  let cur: Element | null = el;
  for (let i = 0; i < 8 && cur; i += 1) {
    const ctx = (cur as unknown as { __ngContext__?: unknown }).__ngContext__;
    if (ctx !== undefined && ctx !== null) {
      let componentName: string | undefined;
      if (Array.isArray(ctx)) {
        const candidates: unknown[] = [ctx[8], ...ctx];
        for (const item of candidates) {
          if (!item || typeof item !== 'object' || item instanceof Node) continue;
          const ctor = (item as { constructor?: unknown }).constructor;
          if (!ctor || typeof ctor !== 'function') continue;
          const ctorObj = ctor as unknown as { name?: string; [key: string]: unknown };
          const name = ctorObj.name;
          if (!name || name === 'Object' || name === 'Array' || name === 'Zone' || name === 'TView') {
            continue;
          }
          if (ctorObj['\u0275cmp'] || /Component$|Directive$/i.test(name) || item === ctx[8]) {
            componentName = name;
            break;
          }
        }
      }
      return { framework: 'dom', componentName };
    }
    cur = getComposedParent(cur);
  }
  return null;
}

function extractWebComponentSource(el: Element): FrameworkAttribution | null {
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  let host: Element | null = null;
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot && root.host) {
    host = root.host;
  } else if (el.tagName && el.tagName.includes('-')) {
    host = el;
  }
  if (!host) return null;
  const ctorName = host.constructor && host.constructor.name;
  const isCustomCtor =
    Boolean(ctorName) &&
    ctorName !== 'HTMLElement' &&
    ctorName !== 'HTMLUnknownElement' &&
    ctorName !== 'Element' &&
    ctorName !== 'Object';
  const componentName = isCustomCtor ? ctorName : host.tagName.toLowerCase();
  return { framework: 'dom', componentName };
}

export function detectFramework(el: Element | null | undefined): 'react' | 'vue' | 'svelte' | 'dom' {
  if (!el || el.nodeType !== 1) return 'dom';
  const fw = extractReactFiber(el) || extractVueSource(el) || extractSvelteSource(el);
  return (fw && fw.framework) || 'dom';
}

export function getAttribution(el: Element | null | undefined): SourceAttribution {
  if (!el || el.nodeType !== 1) {
    return { selector: '', tagName: '', text: '', framework: 'dom' };
  }
  const selector = buildStableSelector(el);
  const tagName = el.tagName.toLowerCase();
  const rawText = (
    (el as Partial<HTMLElement>).innerText ||
    el.textContent ||
    el.getAttribute('aria-label') ||
    el.getAttribute('title') ||
    ''
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const testId = el.getAttribute('data-testid') || el.getAttribute('data-cy') || undefined;

  const fw =
    extractReactFiber(el) ||
    extractVueSource(el) ||
    extractSvelteSource(el) ||
    extractAngularSource(el) ||
    extractWebComponentSource(el);
  const dataSource = el.getAttribute('data-source') || undefined;
  const dataComponent = el.getAttribute('data-component') || undefined;

  let sourceFile: string | undefined = fw ? fw.sourceFile : undefined;
  let sourceLine: number | undefined = fw ? fw.sourceLine : undefined;
  if (!sourceFile && dataSource) {
    const m = dataSource.match(/^(.+?):(\d+)$/);
    if (m && m[1] && m[2]) {
      sourceFile = trimFilePath(m[1]);
      sourceLine = Number(m[2]);
    } else {
      sourceFile = trimFilePath(dataSource);
    }
  }

  return {
    selector,
    tagName,
    text: rawText,
    testId,
    componentName: (fw && fw.componentName) || dataComponent || undefined,
    sourceFile,
    sourceLine,
    framework: (fw && fw.framework) || 'dom',
  };
}

export function createSourceMapApi(): RattleSourceMapApi {
  return {
    walkDeep: walkComposed,
    walkComposed,
    querySelectorDeep,
    findByRattleAttr,
    buildUniqueSelector: buildStableSelector,
    buildStableSelector,
    detectFramework,
    getAttribution,
  };
}

export function installSourceMap(): RattleSourceMapApi {
  const win = getRattleWindow();
  if (win.__vodrRattleSourceMap) {
    return win.__vodrRattleSourceMap;
  }
  const api = createSourceMapApi();
  Object.defineProperty(win, '__vodrRattleSourceMap', {
    value: api,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  return api;
}
