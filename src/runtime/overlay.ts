import {
  getRattleWindow,
  type BoundingBox,
  type HudState,
  type Persona,
  type RattleOverlayApi,
} from './dom.js';
import { untrackedSetTimeout } from './tracker.js';

type PixelRect = readonly [x: number, y: number, w: number, h: number, fill: string];

const RUNTIME_PERSONA_RECTS: Record<Persona, readonly PixelRect[]> = {
  raccoon: [
    [2, 1, 3, 3, '#4b5563'],
    [11, 1, 3, 3, '#4b5563'],
    [3, 2, 1, 1, '#e5e7eb'],
    [12, 2, 1, 1, '#e5e7eb'],
    [3, 3, 10, 8, '#9ca3af'],
    [2, 5, 12, 5, '#9ca3af'],
    [2, 5, 5, 3, '#111827'],
    [9, 5, 5, 3, '#111827'],
    [4, 6, 2, 1, '#f9fafb'],
    [10, 6, 2, 1, '#f9fafb'],
    [5, 6, 1, 1, '#fbbf24'],
    [11, 6, 1, 1, '#fbbf24'],
    [6, 8, 4, 3, '#f3f4f6'],
    [7, 8, 2, 1, '#111827'],
    [4, 11, 8, 4, '#6b7280'],
    [3, 12, 2, 2, '#1f2937'],
    [11, 12, 2, 2, '#1f2937'],
    [12, 11, 3, 2, '#9ca3af'],
    [13, 11, 1, 2, '#111827'],
  ],
  toddler: [
    [6, 1, 4, 2, '#92400e'],
    [5, 2, 2, 1, '#b45309'],
    [4, 3, 8, 7, '#fde68a'],
    [3, 5, 1, 3, '#fcd34d'],
    [12, 5, 1, 3, '#fcd34d'],
    [5, 5, 2, 2, '#111827'],
    [9, 5, 2, 2, '#111827'],
    [5, 5, 1, 1, '#ffffff'],
    [9, 5, 1, 1, '#ffffff'],
    [4, 7, 2, 1, '#fb7185'],
    [10, 7, 2, 1, '#fb7185'],
    [7, 8, 2, 1, '#be123c'],
    [4, 10, 8, 5, '#38bdf8'],
    [4, 12, 8, 1, '#f8fafc'],
    [2, 10, 2, 2, '#fde68a'],
    [12, 10, 2, 2, '#fde68a'],
  ],
  gremlin: [
    [0, 4, 4, 3, '#4ade80'],
    [12, 4, 4, 3, '#4ade80'],
    [1, 5, 2, 1, '#166534'],
    [13, 5, 2, 1, '#166534'],
    [4, 3, 8, 8, '#22c55e'],
    [5, 5, 2, 2, '#fef08a'],
    [9, 5, 2, 2, '#fef08a'],
    [6, 5, 1, 2, '#dc2626'],
    [10, 5, 1, 2, '#dc2626'],
    [5, 9, 6, 1, '#052e16'],
    [6, 9, 1, 1, '#ffffff'],
    [9, 9, 1, 1, '#ffffff'],
    [5, 11, 6, 4, '#16a34a'],
    [3, 12, 2, 2, '#4ade80'],
    [11, 12, 2, 2, '#4ade80'],
  ],
};

const RUNTIME_PERSONA_META: Record<Persona, { label: string; emoji: string; accent: string }> = {
  raccoon: { label: 'RACCOON', emoji: '🦝', accent: '#f59e0b' },
  toddler: { label: 'TODDLER', emoji: '👶', accent: '#38bdf8' },
  gremlin: { label: 'GREMLIN', emoji: '👾', accent: '#4ade80' },
};

function buildOverlayCss(accent: string): string {
  return `
    :host { all: initial; }
    * { box-sizing: border-box; pointer-events: none; }
    .layer {
      position: fixed;
      inset: 0;
      overflow: hidden;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .critter {
      position: fixed;
      top: 0;
      left: 0;
      width: 44px;
      height: 44px;
      transform: translate3d(48px, 48px, 0);
      transition: transform 210ms cubic-bezier(0.22, 1, 0.36, 1);
      filter: drop-shadow(0 4px 10px rgba(0, 0, 0, 0.45));
      will-change: transform;
      z-index: 50;
    }
    .critter.tapping svg {
      transform: scale(1.22) rotate(-9deg);
      transition: transform 90ms ease-out;
    }
    .critter svg {
      display: block;
      transition: transform 140ms ease;
    }
    .critter-caption {
      position: absolute;
      left: 44px;
      top: 6px;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(11, 13, 18, 0.88);
      border: 1px solid rgba(255, 255, 255, 0.16);
      color: #f8fafc;
      font-size: 10px;
      font-weight: 700;
      white-space: nowrap;
      display: none;
    }
    .ripple {
      position: fixed;
      width: 14px;
      height: 14px;
      margin-left: -7px;
      margin-top: -7px;
      border-radius: 999px;
      border: 2.5px solid ${accent};
      background: rgba(245, 158, 11, 0.18);
      transform: scale(0.4);
      opacity: 0.95;
      animation: rattle-ripple 440ms ease-out forwards;
      z-index: 40;
    }
    @keyframes rattle-ripple {
      to {
        transform: scale(3.4);
        opacity: 0;
      }
    }
    .hud {
      position: fixed;
      right: 14px;
      bottom: 14px;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 14px;
      border-radius: 999px;
      background: rgba(11, 13, 18, 0.88);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(245, 158, 11, 0.25);
      color: #f8fafc;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      z-index: 60;
      white-space: nowrap;
    }
    .hud-brand { color: ${accent}; }
    .hud-sep { opacity: 0.35; }
    .hud-stat { color: #cbd5e1; }
    .hud-stat b { color: #ffffff; }
    .hud-potemkin b { color: #fbbf24; }
    .hud-overflow b { color: #38bdf8; }
    .hud-crash b { color: #fb7185; }
    .badge-box {
      position: fixed;
      border: 2.5px solid #f43f5e;
      border-radius: 6px;
      background: rgba(244, 63, 94, 0.11);
      box-shadow: 0 0 0 2px rgba(11, 13, 18, 0.65), 0 0 18px rgba(244, 63, 94, 0.45);
      z-index: 30;
    }
    .badge-box.warn {
      border-color: #f59e0b;
      background: rgba(245, 158, 11, 0.11);
      box-shadow: 0 0 0 2px rgba(11, 13, 18, 0.65), 0 0 16px rgba(245, 158, 11, 0.4);
    }
    .badge-box.info {
      border-color: #38bdf8;
      background: rgba(56, 189, 248, 0.11);
      box-shadow: 0 0 0 2px rgba(11, 13, 18, 0.65), 0 0 16px rgba(56, 189, 248, 0.4);
    }
    .badge-pill {
      position: absolute;
      top: -22px;
      left: 0;
      padding: 2px 7px;
      border-radius: 4px;
      background: #f43f5e;
      color: #ffffff;
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 0.05em;
      white-space: nowrap;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
    }
    .badge-box.warn .badge-pill {
      background: #f59e0b;
      color: #0b0d12;
    }
    .badge-box.info .badge-pill {
      background: #38bdf8;
      color: #0b0d12;
    }
  `;
}

/**
 * Installs the closed Shadow-DOM visual critter + HUD overlay using pure DOM APIs
 * and constructable stylesheets (ZERO innerHTML, Trusted Types + strict CSP safe).
 */
export function installOverlay(persona: Persona = 'raccoon'): RattleOverlayApi {
  const win = getRattleWindow();
  if (win.__vodrRattleOverlay) {
    return win.__vodrRattleOverlay;
  }

  const existing = document.querySelector('[data-vodr-rattle-overlay="true"]');
  if (existing) existing.remove();

  const resolvedPersona: Persona =
    persona === 'toddler' || persona === 'gremlin' || persona === 'raccoon' ? persona : 'raccoon';
  const rects = RUNTIME_PERSONA_RECTS[resolvedPersona];
  const meta = RUNTIME_PERSONA_META[resolvedPersona];

  const host = document.createElement('div');
  host.id = '__vodr_rattle_host__';
  host.setAttribute('data-vodr-rattle-overlay', 'true');
  host.setAttribute('aria-hidden', 'true');
  host.style.setProperty('position', 'fixed', 'important');
  host.style.setProperty('inset', '0', 'important');
  host.style.setProperty('width', '100vw', 'important');
  host.style.setProperty('height', '100vh', 'important');
  host.style.setProperty('pointer-events', 'none', 'important');
  host.style.setProperty('z-index', '2147483647', 'important');
  host.style.setProperty('overflow', 'hidden', 'important');
  host.style.setProperty('contain', 'layout style', 'important');
  host.style.setProperty('margin', '0', 'important');
  host.style.setProperty('padding', '0', 'important');
  host.style.setProperty('border', '0', 'important');
  host.style.setProperty('background', 'transparent', 'important');

  const shadow = host.attachShadow({ mode: 'closed' });
  const cssText = buildOverlayCss(meta.accent);

  let styled = false;
  try {
    if (typeof CSSStyleSheet !== 'undefined' && 'adoptedStyleSheets' in shadow) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
      shadow.adoptedStyleSheets = [sheet];
      styled = true;
    }
  } catch {
    // fallback below
  }
  if (!styled) {
    try {
      const style = document.createElement('style');
      style.textContent = cssText;
      shadow.appendChild(style);
    } catch {
      // ignore
    }
  }

  const layer = document.createElement('div');
  layer.className = 'layer';

  const badgesLayer = document.createElement('div');
  const critter = document.createElement('div');
  critter.className = 'critter';

  const svgNs = 'http://www.w3.org/2000/svg';
  const svgEl = document.createElementNS(svgNs, 'svg');
  svgEl.setAttribute('viewBox', '0 0 16 16');
  svgEl.setAttribute('width', '40');
  svgEl.setAttribute('height', '40');
  svgEl.setAttribute('shape-rendering', 'crispEdges');
  for (const [x, y, w, h, fill] of rects) {
    const r = document.createElementNS(svgNs, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('fill', fill);
    svgEl.appendChild(r);
  }
  critter.appendChild(svgEl);

  const caption = document.createElement('div');
  caption.className = 'critter-caption';
  critter.appendChild(caption);

  const hud = document.createElement('div');
  hud.className = 'hud';

  const addSep = (): void => {
    const s = document.createElement('span');
    s.className = 'hud-sep';
    s.textContent = '|';
    hud.appendChild(s);
  };

  const brand = document.createElement('span');
  brand.className = 'hud-brand';
  brand.textContent = 'VODR RATTLE · ' + meta.label;
  hud.appendChild(brand);

  addSep();
  const timeSpan = document.createElement('span');
  timeSpan.className = 'hud-stat';
  timeSpan.textContent = '0.0s';
  hud.appendChild(timeSpan);

  const makeStat = (prefix: string, cls: string): HTMLElement => {
    addSep();
    const wrap = document.createElement('span');
    wrap.className = cls;
    wrap.appendChild(document.createTextNode(prefix));
    const b = document.createElement('b');
    b.textContent = '0';
    wrap.appendChild(b);
    hud.appendChild(wrap);
    return b;
  };

  const clicksEl = makeStat('CLICKS ', 'hud-stat');
  const potemkinEl = makeStat('POTEMKIN ', 'hud-stat hud-potemkin');
  const overflowEl = makeStat('OVERFLOW ', 'hud-stat hud-overflow');
  const crashesEl = makeStat('CRASH ', 'hud-stat hud-crash');

  layer.appendChild(badgesLayer);
  layer.appendChild(critter);
  layer.appendChild(hud);
  shadow.appendChild(layer);

  (document.documentElement || document.body).appendChild(host);

  let activeScreenshotBox: HTMLDivElement | null = null;
  let visible = true;

  const api: RattleOverlayApi = {
    moveTo(x: number, y: number, text?: string): void {
      const cx = Math.max(0, Math.min(window.innerWidth - 44, x - 20));
      const cy = Math.max(0, Math.min(window.innerHeight - 44, y - 20));
      critter.style.transform = 'translate3d(' + Math.round(cx) + 'px,' + Math.round(cy) + 'px,0)';
      if (text !== undefined) {
        const clean = String(text).trim();
        if (clean) {
          caption.textContent = clean.slice(0, 60);
          caption.style.display = 'block';
        } else {
          caption.textContent = '';
          caption.style.display = 'none';
        }
      }
    },
    tap(x: number, y: number): void {
      api.moveTo(x, y);
      critter.classList.add('tapping');
      untrackedSetTimeout(() => critter.classList.remove('tapping'), 130);
      const r = document.createElement('div');
      r.className = 'ripple';
      r.style.left = Math.round(x) + 'px';
      r.style.top = Math.round(y) + 'px';
      layer.appendChild(r);
      untrackedSetTimeout(() => r.remove(), 460);
    },
    updateHud(state: HudState): void {
      timeSpan.textContent = (state.elapsedSec || 0).toFixed(1) + 's';
      clicksEl.textContent = String(state.clicks || 0);
      potemkinEl.textContent = String(state.potemkin || 0);
      overflowEl.textContent = String(state.overflow || 0);
      crashesEl.textContent = String(state.crashes || 0);
    },
    pinBadge(
      rect: BoundingBox | null | undefined,
      label: string,
      tone?: string,
      ttlMs?: number,
    ): HTMLDivElement | null {
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      const box = document.createElement('div');
      box.className = 'badge-box ' + (tone || 'error');
      box.style.left = Math.max(2, Math.round(rect.x - 2)) + 'px';
      box.style.top = Math.max(2, Math.round(rect.y - 2)) + 'px';
      box.style.width = Math.max(12, Math.round(rect.width + 4)) + 'px';
      box.style.height = Math.max(12, Math.round(rect.height + 4)) + 'px';
      const pill = document.createElement('div');
      pill.className = 'badge-pill';
      pill.textContent = String(label);
      if (rect.y < 28) {
        pill.style.top = 'auto';
        pill.style.bottom = '-22px';
      }
      box.appendChild(pill);
      badgesLayer.appendChild(box);
      if (ttlMs && ttlMs > 0) {
        untrackedSetTimeout(() => box.remove(), ttlMs);
      }
      return box;
    },
    setScreenshotHighlight(
      rect: BoundingBox | null | undefined,
      label: string,
      tone?: string,
    ): void {
      if (activeScreenshotBox) {
        activeScreenshotBox.remove();
        activeScreenshotBox = null;
      }
      if (!rect) return;
      activeScreenshotBox = api.pinBadge(rect, label, tone || 'error', 0);
    },
    clearScreenshotHighlight(): void {
      if (activeScreenshotBox) {
        activeScreenshotBox.remove();
        activeScreenshotBox = null;
      }
    },
    clearBadges(): void {
      badgesLayer.replaceChildren();
      activeScreenshotBox = null;
    },
    setVisible(nextVisible: boolean): void {
      visible = Boolean(nextVisible);
      host.style.display = visible ? 'block' : 'none';
    },
    isVisible(): boolean {
      return visible;
    },
    destroy(): void {
      host.remove();
      try {
        delete win.__vodrRattleOverlay;
      } catch {
        // ignore
      }
    },
  };

  Object.defineProperty(win, '__vodrRattleOverlay', {
    value: api,
    configurable: true,
    enumerable: false,
    writable: false,
  });

  return api;
}

export function moveOverlay(x: number, y: number, text?: string): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.moveTo(x, y, text);
}

export function tapOverlay(x: number, y: number): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.tap(x, y);
}

export function updateHud(state: HudState): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.updateHud(state);
}

export function pinOverlayBadge(
  rect: BoundingBox | null | undefined,
  label: string,
  tone?: string,
  ttlMs?: number,
): HTMLDivElement | null {
  const api = getRattleWindow().__vodrRattleOverlay;
  return api ? api.pinBadge(rect, label, tone, ttlMs) : null;
}

export function setOverlayScreenshotHighlight(
  rect: BoundingBox | null | undefined,
  label: string,
  tone?: string,
): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.setScreenshotHighlight(rect, label, tone);
}

export function clearOverlayScreenshotHighlight(): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.clearScreenshotHighlight();
}

export function clearOverlayBadges(): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.clearBadges();
}

export function setOverlayVisible(visible: boolean): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) api.setVisible(visible);
}

export function isOverlayVisible(): boolean {
  const api = getRattleWindow().__vodrRattleOverlay;
  return api ? api.isVisible() : false;
}

export function destroyOverlay(): void {
  const api = getRattleWindow().__vodrRattleOverlay;
  if (api) {
    api.destroy();
    return;
  }
  const existing = document.querySelector('[data-vodr-rattle-overlay="true"]');
  if (existing) existing.remove();
}
