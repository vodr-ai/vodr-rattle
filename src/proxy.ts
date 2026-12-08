import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { checkDestructiveControl } from './guards.js';
import type { SkippedControl, WriteAttemptSummary } from './types.js';

export const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
export const STUBBABLE_WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH']);

const KNOWN_HMR_PATH_RE =
  /^\/(?:__vite_hmr|vite(?:\/|$)|_next\/webpack-hmr(?:\/|$)|sockjs-node(?:\/|$)|webpack-dev-server(?:\/|$))/i;
const HMR_SUBPROTOCOL_RE = /^(?:vite-hmr|webpack-hmr)$/i;

const NON_DOCUMENT_FETCH_DESTS: ReadonlySet<string> = new Set([
  'image',
  'style',
  'script',
  'font',
  'audio',
  'video',
  'track',
  'manifest',
]);

const MAX_TUNNEL_HANDSHAKE_BYTES = 64 * 1024;
const MAX_WS_UPSTREAM_RESPONSE_HEAD_BYTES = 16 * 1024;
const TUNNEL_HANDSHAKE_TIMEOUT_MS = 5_000;
const MAX_WS_CONTROL_PAYLOAD_BYTES = 125;

export interface ProxyResponseEvent {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly ts: number;
}

export interface LoopbackGuardProxyOptions {
  /** Target application origin or URL (e.g. `http://127.0.0.1:3000`). */
  targetOrigin: string;
  /** Permit non-destructive same-origin HTTP writes and WebSockets. Default `false`. */
  allowWrites?: boolean;
  /** Return synthetic 200 OK JSON for same-origin POST/PUT/PATCH (and 204 CORS preflight) with 0 server hits. Default `false`. */
  stubWrites200?: boolean;
  /** Permit DELETE and destructive-matched URLs. Default `false`. */
  allowDestructive?: boolean;
  /** Initial enforcement state. Set `false` during manual `--login` OAuth wait, then flip `setGuardsActive(true)`. Default `true`. */
  guardsActive?: boolean;
  /** Permit read-only GET/HEAD/OPTIONS subresources to public (non-loopback/non-private) HTTP hosts. Default `true`. */
  allowReadOnlyCdnSubresources?: boolean;
  /** Permit HTTPS CONNECT tunnels to public external hosts on port 443 only. Default `true`. */
  allowExternalHttpsConnect?: boolean;
  /** Optional hold delay (ms) before replying to held/stubbed non-preflight writes (e.g. 120ms for double-click detection). Default `0`. */
  holdDelayMs?: number;
  /** Fallback tabKey for root-endpoint requests without a same-origin Referer header. Default `'default'`. */
  defaultTabKey?: string;
  /**
   * When `true`, accept origin-form HTTP/WS requests directly (`GET /foo`) and reverse-proxy
   * them to `targetOrigin` through the exact same write-safe wire guard engine (used for Safari
   * where per-session forward proxy capabilities are unsupported by safaridriver).
   */
  reverseProxyMode?: boolean;
  /** Optional wire-level upstream HTTP response observer. */
  onResponse?: (ev: ProxyResponseEvent) => void;
}

export interface TabProxyEndpoint {
  readonly tabKey: string;
  readonly proxyUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

export type ProxyEventKind =
  | 'passthrough'
  | 'allowed-read'
  | 'allowed-write'
  | 'write-held'
  | 'write-stubbed'
  | 'write-stub-preflight'
  | 'destructive'
  | 'external-origin'
  | 'ws-allowed'
  | 'ws-hmr-passive'
  | 'ws-hmr-send-dropped'
  | 'ws-write-held'
  | 'ws-external-origin'
  | 'ws-destructive'
  | 'connect-allowed'
  | 'connect-blocked';

export interface ProxyEvent {
  readonly index: number;
  readonly timestampMs: number;
  readonly tabKey: string;
  readonly kind: ProxyEventKind;
  readonly method: string;
  readonly url: string;
  readonly disposition?: WriteAttemptSummary['disposition'];
  readonly category?: SkippedControl['category'];
  readonly matchedRule?: string;
  readonly reason?: string;
  readonly statusCode?: number;
}

interface ParsedConnectAuthority {
  host: string;
  normalizedHost: string;
  port: number;
}

interface ParsedInnerUpgrade {
  method: string;
  requestTarget: string;
  headers: Record<string, string>;
  rawHeadersList: Array<[string, string]>;
  trailingBytes: Buffer;
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return unbracketed.replace(/\.+$/, '');
}

function normalizeRoutePathname(pathname: string): string {
  if (pathname.length > 1) {
    return pathname.replace(/\/+$/, '') || '/';
  }
  return pathname || '/';
}

function defaultPortForProtocol(protocol: string): number {
  return protocol === 'https:' || protocol === 'wss:' ? 443 : 80;
}

function isPrivateOrLoopbackIPv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const a = nums[0]!;
  const b = nums[1]!;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT (RFC 6598)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 Benchmark (RFC 2544)
  if (a >= 224) return true; // 224.0.0.0/4 Multicast & 240.0.0.0/4 Reserved
  return false;
}

function hextetsToIPv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function parseIPv6Hextets(rawIp: string): [number, number, number, number, number, number, number, number] | null {
  const pctIdx = rawIp.indexOf('%');
  let ip = (pctIdx === -1 ? rawIp : rawIp.slice(0, pctIdx)).trim().toLowerCase();
  if (!ip) return null;

  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1, ::127.0.0.1, 64:ff9b::127.0.0.1)
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map((p) => Number(p));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = ip.indexOf('::');
  if (dblIdx !== -1 && ip.indexOf('::', dblIdx + 2) !== -1) {
    return null;
  }

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };

  let hextets: number[];
  if (dblIdx === -1) {
    const groups = parseGroups(ip);
    if (!groups || groups.length !== 8) return null;
    hextets = groups;
  } else {
    const left = parseGroups(ip.slice(0, dblIdx));
    const right = parseGroups(ip.slice(dblIdx + 2));
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  if (hextets.length !== 8) return null;
  return hextets as [number, number, number, number, number, number, number, number];
}

export function canonicalizeHostForIpCheck(rawHost: string): string {
  const stripped = normalizeHostname(rawHost);
  if (!stripped) return '';
  // Use WHATWG URL parser to normalize decimal/octal/hex IPv4 & compressed IPv6 forms
  try {
    const bracketed = stripped.includes(':') ? `[${stripped}]` : stripped;
    const parsed = new URL(`http://${bracketed}/`);
    return normalizeHostname(parsed.hostname);
  } catch {
    return stripped;
  }
}

/**
 * Returns true if the host resolves syntactically to loopback, unspecified,
 * RFC1918 private, CGNAT, benchmark, multicast/reserved, NAT64, or link-local IPv4/IPv6 space.
 */
export function isLoopbackOrPrivateHost(rawHost: string): boolean {
  const host = canonicalizeHostForIpCheck(rawHost);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) {
    return isPrivateOrLoopbackIPv4(host);
  }
  if (net.isIPv6(host) || host.includes(':')) {
    const h = parseIPv6Hextets(host);
    if (!h) return net.isIPv6(host);
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
    // Unspecified (::), Loopback (::1), and IPv4-compatible IPv6 (::/96, e.g. ::127.0.0.1 / ::7f00:1)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return true;
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isPrivateOrLoopbackIPv4(hextetsToIPv4(h6, h7));
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96, SIIT)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return isPrivateOrLoopbackIPv4(hextetsToIPv4(h6, h7));
    }
    // NAT64 well-known prefix (64:ff9b::/96) & local-use NAT64 (64:ff9b:1::/48)
    if (
      h0 === 0x0064 &&
      h1 === 0xff9b &&
      ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)
    ) {
      return true;
    }
    // 6to4 IPv6 (2002::/16) embedding an IPv4 address in hextets 1..2
    if (h0 === 0x2002) {
      return isPrivateOrLoopbackIPv4(hextetsToIPv4(h1, h2));
    }
    // IPv6 Unique Local (fc00::/7), Link-Local (fe80::/10), and Multicast (ff00::/8)
    if ((h0 & 0xfe00) === 0xfc00) return true;
    if ((h0 & 0xffc0) === 0xfe80) return true;
    if ((h0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

function isLoopbackOrUnspecifiedHost(rawHost: string): boolean {
  const host = canonicalizeHostForIpCheck(rawHost);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) {
    const firstOctet = Number(host.split('.')[0]);
    return firstOctet === 127 || firstOctet === 0;
  }
  if (net.isIPv6(host) || host.includes(':')) {
    const h = parseIPv6Hextets(host);
    if (!h) return false;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) {
      return true;
    }
    const isEmbeddedV4 =
      (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0 || h5 === 0xffff)) ||
      (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) ||
      (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0);
    if (isEmbeddedV4) {
      const firstOctet = (h6 >> 8) & 0xff;
      return firstOctet === 127 || firstOctet === 0;
    }
    if (h0 === 0x2002) {
      const firstOctet = (h1 >> 8) & 0xff;
      return firstOctet === 127 || firstOctet === 0;
    }
  }
  return false;
}

function createPinnedLookup(addresses: readonly dns.LookupAddress[]): net.LookupFunction {
  return (_hostname, options, callback) => {
    const family = typeof options === 'number' ? options : options?.family;
    const wantAll = typeof options === 'object' && options !== null && Boolean(options.all);
    const filtered =
      family === 4 || family === 6
        ? addresses.filter((a) => a.family === family)
        : addresses;
    const pool = filtered.length > 0 ? filtered : addresses;
    if (wantAll) {
      (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
        null,
        pool.map((a) => ({ address: a.address, family: a.family })),
      );
    } else {
      const first = pool[0]!;
      (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
        null,
        first.address,
        first.family,
      );
    }
  };
}

async function resolveAndPinExternalHost(
  hostname: string,
): Promise<
  | { ok: true; lookup: net.LookupFunction }
  | { ok: false; statusCode: 403 | 502; blockedAddress?: string; reason: string }
> {
  const canonical = canonicalizeHostForIpCheck(hostname);
  if (!canonical || isLoopbackOrPrivateHost(canonical)) {
    return {
      ok: false,
      statusCode: 403,
      blockedAddress: canonical || hostname,
      reason: `Loopback guard proxy blocked private/loopback host ${hostname}`,
    };
  }
  if (net.isIP(canonical) !== 0) {
    const family = net.isIPv6(canonical) ? 6 : 4;
    return {
      ok: true,
      lookup: createPinnedLookup([{ address: canonical, family }]),
    };
  }
  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(canonical, { all: true, verbatim: true });
  } catch {
    return {
      ok: false,
      statusCode: 502,
      reason: `DNS resolution failed for external host ${hostname}`,
    };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return {
      ok: false,
      statusCode: 502,
      reason: `DNS resolution returned no addresses for external host ${hostname}`,
    };
  }
  const blocked = addresses.find((a) => isLoopbackOrPrivateHost(a.address));
  if (blocked) {
    return {
      ok: false,
      statusCode: 403,
      blockedAddress: blocked.address,
      reason: `Loopback guard proxy blocked DNS resolution of ${hostname} to loopback/private IP ${blocked.address}`,
    };
  }
  return {
    ok: true,
    lookup: createPinnedLookup(addresses),
  };
}

export interface EffectiveHttpMethodResult {
  rawMethod: string;
  preflightMethod: string;
  overrideMethod: string;
  effectiveMethod: string;
  isMutating: boolean;
  isMutatingPreflight: boolean;
}

/**
 * Computes the effective HTTP method monotonically across the wire method, CORS preflight
 * `Access-Control-Request-Method`, and method-override headers (`X-HTTP-Method-Override`,
 * `X-Method-Override`, `X-HTTP-Method`). Never downgrades a mutating or destructive method
 * to a safer one; always escalates `DELETE` > non-stubbable WebDAV/custom > `POST`/`PUT`/`PATCH`.
 */
export function resolveEffectiveHttpMethod(
  rawMethodInput: string,
  headers?: http.IncomingHttpHeaders | Record<string, unknown>,
): EffectiveHttpMethodResult {
  const rawMethod = (rawMethodInput || 'GET').trim().toUpperCase();
  let preflightMethod = '';
  const overrideTokens: string[] = [];

  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      const lower = k.toLowerCase();
      if (lower === 'access-control-request-method') {
        const raw = Array.isArray(v) ? String(v[0] ?? '') : String(v);
        preflightMethod = raw.trim().toUpperCase();
      } else if (
        lower === 'x-http-method-override' ||
        lower === 'x-method-override' ||
        lower === 'x-http-method'
      ) {
        const list = Array.isArray(v) ? v : [v];
        for (const item of list) {
          for (const part of String(item).split(',')) {
            const tok = part.trim().toUpperCase();
            if (tok) overrideTokens.push(tok);
          }
        }
      }
    }
  }

  const mutatingOverrides = overrideTokens.filter((t) => !SAFE_HTTP_METHODS.has(t));
  const hasMutatingOverride = mutatingOverrides.length > 0;
  const isMutating = !SAFE_HTTP_METHODS.has(rawMethod) || hasMutatingOverride;
  const isMutatingPreflight =
    rawMethod === 'OPTIONS' &&
    !hasMutatingOverride &&
    Boolean(preflightMethod) &&
    !SAFE_HTTP_METHODS.has(preflightMethod);

  const mutatingCandidates: string[] = [];
  if (!SAFE_HTTP_METHODS.has(rawMethod)) mutatingCandidates.push(rawMethod);
  if (rawMethod === 'OPTIONS' && preflightMethod && !SAFE_HTTP_METHODS.has(preflightMethod)) {
    mutatingCandidates.push(preflightMethod);
  }
  for (const tok of mutatingOverrides) {
    mutatingCandidates.push(tok);
  }

  const overrideMethod =
    mutatingOverrides.length > 0
      ? (mutatingOverrides.find((m) => m === 'DELETE') ??
          mutatingOverrides.find((m) => !STUBBABLE_WRITE_METHODS.has(m)) ??
          mutatingOverrides[0]!)
      : '';

  const effectiveMethod =
    mutatingCandidates.length > 0
      ? (mutatingCandidates.find((m) => m === 'DELETE') ??
          mutatingCandidates.find((m) => !STUBBABLE_WRITE_METHODS.has(m)) ??
          mutatingCandidates[0]!)
      : rawMethod;

  return {
    rawMethod,
    preflightMethod,
    overrideMethod,
    effectiveMethod,
    isMutating,
    isMutatingPreflight,
  };
}

function hasAbsoluteFormHostDesync(
  rawUrl: string,
  hostHeaderRaw: string | string[] | undefined,
  reqUrl: URL,
): boolean {
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  if (hostHeaderRaw === undefined) return false;
  if (Array.isArray(hostHeaderRaw)) return true;
  const trimmed = hostHeaderRaw.trim();
  if (!trimmed || /[\s/@?#]/.test(trimmed)) return true;
  try {
    const parsedHost = new URL(`${reqUrl.protocol}//${trimmed}/`);
    if (parsedHost.username || parsedHost.password || parsedHost.pathname !== '/') {
      return true;
    }
    return parsedHost.host !== reqUrl.host;
  } catch {
    return true;
  }
}

function headerHasToken(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) return false;
  const needle = expectedToken.toLowerCase();
  return headerValue
    .split(',')
    .some((part) => part.trim().toLowerCase() === needle);
}

function validateInboundWebSocketUpgrade(
  method: string,
  headers: Record<string, string>,
  guardsActive: boolean,
): { ok: true } | { ok: false; statusCode: 400 | 403; matchedRule: string; reason: string } {
  if (guardsActive) {
    if (method !== 'GET') {
      return {
        ok: false,
        statusCode: 403,
        matchedRule: 'proxy-non-ws-upgrade-blocked',
        reason: `Loopback guard proxy rejected non-GET (${method}) WebSocket Upgrade`,
      };
    }
    const upgradeVal = (headers['upgrade'] ?? '').trim().toLowerCase();
    if (upgradeVal !== 'websocket') {
      return {
        ok: false,
        statusCode: 403,
        matchedRule: 'proxy-non-ws-upgrade-blocked',
        reason: `Loopback guard proxy blocked non-WebSocket Upgrade (${headers['upgrade'] ?? 'unknown'})`,
      };
    }
    if (!headerHasToken(headers['connection'], 'upgrade')) {
      return {
        ok: false,
        statusCode: 403,
        matchedRule: 'proxy-non-ws-upgrade-blocked',
        reason: 'Loopback guard proxy rejected WebSocket Upgrade missing Connection: Upgrade',
      };
    }
  }
  if (headers['content-length'] !== undefined || headers['transfer-encoding'] !== undefined) {
    return {
      ok: false,
      statusCode: 400,
      matchedRule: 'proxy-ws-body-header-blocked',
      reason: 'Loopback guard proxy rejected WebSocket Upgrade carrying Content-Length or Transfer-Encoding',
    };
  }
  if (!guardsActive) {
    return { ok: true };
  }
  const wsKey = (headers['sec-websocket-key'] ?? '').trim();
  if (!wsKey || /\s/.test(wsKey)) {
    return {
      ok: false,
      statusCode: 403,
      matchedRule: 'proxy-non-ws-upgrade-blocked',
      reason: 'Loopback guard proxy rejected WebSocket Upgrade missing valid Sec-WebSocket-Key',
    };
  }
  const wsVersion = (headers['sec-websocket-version'] ?? '').trim();
  if (wsVersion !== '13') {
    return {
      ok: false,
      statusCode: 403,
      matchedRule: 'proxy-non-ws-upgrade-blocked',
      reason: `Loopback guard proxy rejected WebSocket Upgrade with unsupported Sec-WebSocket-Version (${wsVersion || 'missing'})`,
    };
  }
  return { ok: true };
}

function isValidUpstreamWebSocket101(rawHeadBuf: Buffer): boolean {
  const headerText = rawHeadBuf.toString('latin1');
  const lines = headerText.split('\r\n');
  const statusLine = lines[0] ?? '';
  if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
    return false;
  }
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) return false;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = headers[name] !== undefined ? `${headers[name]}, ${value}` : value;
  }
  return headerHasToken(headers['upgrade'], 'websocket') && headerHasToken(headers['connection'], 'upgrade');
}

function parseConnectAuthority(authority: string): ParsedConnectAuthority | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;

  let hostPart = '';
  let portPart = '';

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    hostPart = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      portPart = rest.slice(1);
    } else if (rest.length > 0) {
      return null;
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx === -1) {
      hostPart = trimmed;
    } else {
      hostPart = trimmed.slice(0, colonIdx);
      portPart = trimmed.slice(colonIdx + 1);
    }
  }

  if (!hostPart) return null;
  const port = portPart ? Number(portPart) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const normalizedHost = canonicalizeHostForIpCheck(hostPart);
  if (!normalizedHost) return null;

  return {
    host: normalizeHostname(hostPart),
    normalizedHost,
    port,
  };
}

function parseProxyRequestUrl(req: http.IncomingMessage): URL | null {
  const rawUrl = req.url ?? '';
  try {
    if (/^https?:\/\//i.test(rawUrl)) {
      const u = new URL(rawUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u;
    }
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    if (!hostHeader) return null;
    const u = new URL(rawUrl || '/', `http://${hostHeader}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

const RFC9110_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CTL_OR_CRLF_RE = /[\r\n\0]/;

function parseInnerHttpUpgrade(rawBuf: Buffer, headerEndIdx: number): ParsedInnerUpgrade | null {
  const headerText = rawBuf.subarray(0, headerEndIdx).toString('latin1');
  const trailingBytes = rawBuf.subarray(headerEndIdx + 4);
  const lines = headerText.split('\r\n');
  const requestLine = lines[0];
  if (!requestLine || CTL_OR_CRLF_RE.test(requestLine)) return null;

  const reqParts = requestLine.split(' ');
  if (reqParts.length !== 3) return null;
  const method = (reqParts[0] ?? '').toUpperCase();
  const requestTarget = reqParts[1] ?? '';
  const httpVersion = reqParts[2] ?? '';
  if (
    !/^[A-Z]+$/.test(method) ||
    !requestTarget ||
    /[\x00-\x20\x7f]/.test(requestTarget) ||
    !/^HTTP\/1\.[01]$/i.test(httpVersion)
  ) {
    return null;
  }

  const headers: Record<string, string> = {};
  const rawHeadersList: Array<[string, string]> = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) return null;
    // Reject bare LF (\n), bare CR (\r), or NUL (\0) header injection smuggling (R2-SEC-1)
    if (CTL_OR_CRLF_RE.test(line)) return null;
    const colon = line.indexOf(':');
    if (colon <= 0) return null;
    const rawName = line.slice(0, colon);
    if (!RFC9110_HEADER_NAME_RE.test(rawName)) return null;
    const value = line.slice(colon + 1).trim();
    if (CTL_OR_CRLF_RE.test(value)) return null;
    const lower = rawName.toLowerCase();
    rawHeadersList.push([rawName, value]);
    if (headers[lower] !== undefined) {
      headers[lower] = `${headers[lower]}, ${value}`;
    } else {
      headers[lower] = value;
    }
  }

  return { method, requestTarget, headers, rawHeadersList, trailingBytes };
}

function parseWebSocketSubprotocols(rawHeader: string | string[] | undefined): string[] {
  if (!rawHeader) return [];
  const list = Array.isArray(rawHeader) ? rawHeader : [rawHeader];
  const out: string[] = [];
  for (const entry of list) {
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

export function isHmrWebSocketPath(pathname: string, subprotocols: readonly string[]): boolean {
  if (KNOWN_HMR_PATH_RE.test(pathname)) return true;
  if (pathname === '/' || pathname === '/ws') {
    return subprotocols.some((p) => HMR_SUBPROTOCOL_RE.test(p.trim()));
  }
  return false;
}

function isCrossOriginDocumentRequest(req: http.IncomingMessage): boolean {
  const secFetchDest = String(req.headers['sec-fetch-dest'] ?? '').trim().toLowerCase();
  const secFetchMode = String(req.headers['sec-fetch-mode'] ?? '').trim().toLowerCase();
  if (secFetchDest === 'document' || secFetchMode === 'navigate') {
    return true;
  }
  const accept = String(req.headers['accept'] ?? '').toLowerCase();
  if (!accept.includes('text/html')) {
    return false;
  }
  if (secFetchDest && NON_DOCUMENT_FETCH_DESTS.has(secFetchDest)) {
    return false;
  }
  if (/^\s*(?:image\/|text\/css|application\/javascript|text\/javascript|font\/)/i.test(accept)) {
    return false;
  }
  return true;
}

function buildForwardHeaders(req: http.IncomingMessage, reqUrl: URL): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'proxy-connection' || lower === 'proxy-authorization' || lower === 'host') continue;
    headers[key] = value;
  }
  headers.host = reqUrl.host;
  return headers;
}

function serializeUpgradeHead(
  method: string,
  pathAndQuery: string,
  rawHeadersList: ReadonlyArray<readonly [string, string]>,
  hostHeader: string,
): string {
  const safeMethod = method.replace(/[\r\n\0]/g, '');
  const safePath = pathAndQuery.replace(/[\r\n\0]/g, '');
  const safeHost = hostHeader.replace(/[\r\n\0]/g, '');
  const lines: string[] = [`${safeMethod} ${safePath} HTTP/1.1`, `Host: ${safeHost}`];
  for (const [name, value] of rawHeadersList) {
    if (!RFC9110_HEADER_NAME_RE.test(name) || CTL_OR_CRLF_RE.test(value)) continue;
    const lower = name.toLowerCase();
    if (lower === 'proxy-connection' || lower === 'proxy-authorization' || lower === 'host') continue;
    lines.push(`${name}: ${value}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

function rawHeadersToPairs(rawHeaders: readonly string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    pairs.push([rawHeaders[i]!, rawHeaders[i + 1]!]);
  }
  return pairs;
}

function headersRecordFromIncoming(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

/**
 * RFC 6455 client-to-server WebSocket frame filter for passive HMR tunnels.
 *
 * - Drops ALL client data frames (`opcode 0x0, 0x1, 0x2`) and reserved/ping frames
 *   in O(1) memory (streaming skip without buffering payloads), invoking `onDroppedDataFrame`.
 * - Forwards ONLY valid RFC 6455 Close (`0x8`) and Pong (`0xA`) control frames (payload <= 125 B)
 *   so the server-to-client HMR channel stays healthy while outbound client writes are
 *   mathematically impossible at the raw TCP wire.
 */
export class PassiveHmrFrameFilter {
  private buffer: Buffer = Buffer.alloc(0);
  private remainingSkip: bigint = 0n;
  private inDroppedFragmentedMessage = false;
  private broken = false;

  constructor(
    private readonly onForwardFrame: (frame: Buffer) => void,
    private readonly onDroppedDataFrame: (opcode: number) => void,
    private readonly onProtocolError?: () => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.broken || chunk.length === 0) return;

    let working = chunk;
    if (this.remainingSkip > 0n) {
      const avail = BigInt(working.length);
      if (avail <= this.remainingSkip) {
        this.remainingSkip -= avail;
        return;
      }
      const skipCount = Number(this.remainingSkip);
      this.remainingSkip = 0n;
      working = working.subarray(skipCount);
    }

    let buf = this.buffer.length > 0 ? Buffer.concat([this.buffer, working]) : working;
    let offset = 0;

    while (offset < buf.length) {
      if (this.remainingSkip > 0n) {
        const avail = BigInt(buf.length - offset);
        if (avail <= this.remainingSkip) {
          this.remainingSkip -= avail;
          offset = buf.length;
          break;
        }
        offset += Number(this.remainingSkip);
        this.remainingSkip = 0n;
        continue;
      }

      if (buf.length - offset < 2) {
        break;
      }

      const b0 = buf[offset]!;
      const b1 = buf[offset + 1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = (b0 & 0x70) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      // RFC 6455 §5.1 / §5.2: client-to-server frames MUST set MASK=1 and RSV1-3=0.
      if (rsv || !masked) {
        this.broken = true;
        this.buffer = Buffer.alloc(0);
        this.onProtocolError?.();
        return;
      }

      // RFC 6455 §5.5: control frames (0x8..0xF) MUST NOT be fragmented (FIN=1) and MUST have 7-bit length <= 125.
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || len7 > MAX_WS_CONTROL_PAYLOAD_BYTES)) {
        this.broken = true;
        this.buffer = Buffer.alloc(0);
        this.onProtocolError?.();
        return;
      }

      const extLenBytes = len7 === 126 ? 2 : len7 === 127 ? 8 : 0;
      const maskBytes = 4; // masked === true guaranteed above
      const headerSize = 2 + extLenBytes + maskBytes;

      if (buf.length - offset < headerSize) {
        break;
      }

      let payloadLen: bigint;
      if (len7 <= 125) {
        payloadLen = BigInt(len7);
      } else if (len7 === 126) {
        payloadLen = BigInt(buf.readUInt16BE(offset + 2));
      } else {
        payloadLen = buf.readBigUInt64BE(offset + 2);
        // RFC 6455 §5.2: MSB of 64-bit payload length MUST be 0
        if ((payloadLen & (1n << 63n)) !== 0n) {
          this.broken = true;
          this.buffer = Buffer.alloc(0);
          this.onProtocolError?.();
          return;
        }
      }

      // RFC 6455 §5.5.1: Close frame body of length 1 is invalid protocol.
      if (opcode === 0x8 && payloadLen === 1n) {
        this.broken = true;
        this.buffer = Buffer.alloc(0);
        this.onProtocolError?.();
        return;
      }

      // Forward ONLY Close (0x8) with 0 or 2-byte status code (zero covert text channel)
      // and empty Pong (0xA) with 0-byte payload (zero covert echo channel).
      const isAllowedControl =
        (opcode === 0x8 && (payloadLen === 0n || payloadLen === 2n)) ||
        (opcode === 0xa && payloadLen === 0n);

      if (isAllowedControl) {
        const frameLen = headerSize + Number(payloadLen);
        if (buf.length - offset < frameLen) {
          break;
        }
        // Copy frame slice before forwarding so caller never sees mutated shared slab
        const frameCopy = Buffer.from(buf.subarray(offset, offset + frameLen));
        offset += frameLen;
        this.onForwardFrame(frameCopy);
        continue;
      }

      // Drop this frame without forwarding any bytes to upstream
      if (opcode === 0x1 || opcode === 0x2) {
        this.inDroppedFragmentedMessage = !fin;
        this.onDroppedDataFrame(opcode);
      } else if (opcode === 0x0) {
        if (!this.inDroppedFragmentedMessage) {
          this.onDroppedDataFrame(opcode);
        }
        if (fin) {
          this.inDroppedFragmentedMessage = false;
        }
      } else if ((opcode >= 0x3 && opcode <= 0x7) || opcode === 0x8 || opcode === 0xa) {
        // Drop reserved data opcodes, Close frames with covert reason text (>2 B), and non-empty Pong covert channels
        this.onDroppedDataFrame(opcode);
      }
      // Control opcodes 0x9 (client Ping) and 0xB..0xF (reserved) are dropped cleanly

      offset += headerSize;
      this.remainingSkip = payloadLen;
    }

    this.buffer = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
  }
}

/**
 * External Loopback Guard Proxy (`LoopbackGuardProxy`).
 *
 * Enforces origin-lock, destructive guards, read-only write holds, synthetic 200 write stubs,
 * passive RFC 6455 HMR tunneling, dynamic `--login` mode switching, and mathematically isolated
 * per-tab proxy endpoints outside Chrome's renderer/worker/target lifecycle.
 */
export class LoopbackGuardProxy {
  readonly proxyUrl: string;
  readonly port: number;
  readonly targetOrigin: string;

  private readonly target: URL;
  private readonly targetNormalizedHost: string;
  private readonly targetPort: number;
  private readonly allowWrites: boolean;
  private readonly stubWrites200: boolean;
  private readonly allowDestructive: boolean;
  private readonly allowReadOnlyCdnSubresources: boolean;
  private readonly allowExternalHttpsConnect: boolean;
  private readonly defaultTabKey: string;
  private readonly reverseProxyMode: boolean;
  private readonly onResponse?: (ev: ProxyResponseEvent) => void;

  private guardsActive: boolean;
  private holdDelayMs: number;
  private stubSeq = 0;
  private closed = false;

  private readonly rootServer: http.Server;
  private readonly ownPorts = new Set<number>();
  private readonly tabEndpoints = new Set<{ server: http.Server; port: number; close: () => Promise<void> }>();
  private readonly activeSockets = new Set<net.Socket>();
  private readonly passthroughTunnels = new Set<net.Socket>();
  private readonly passthroughRequests = new Set<{
    upstream: http.ClientRequest;
    req: http.IncomingMessage;
    res: http.ServerResponse;
  }>();
  private readonly closingSockets = new WeakSet<net.Socket>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  private readonly events: ProxyEvent[] = [];
  private readonly routeWriteCounts = new Map<string, number>();
  private readonly writeAttemptMap = new Map<string, WriteAttemptSummary>();
  private readonly skippedSafe: SkippedControl[] = [];
  private readonly skippedSafeSet = new Set<string>();

  private constructor(
    options: LoopbackGuardProxyOptions,
    target: URL,
    rootServer: http.Server,
    port: number,
  ) {
    this.target = target;
    this.targetOrigin = target.origin;
    this.targetNormalizedHost = canonicalizeHostForIpCheck(target.hostname);
    this.targetPort = Number(target.port || defaultPortForProtocol(target.protocol));
    this.allowWrites = Boolean(options.allowWrites);
    this.stubWrites200 = Boolean(options.stubWrites200);
    this.allowDestructive = Boolean(options.allowDestructive);
    this.guardsActive = options.guardsActive !== false;
    this.allowReadOnlyCdnSubresources = options.allowReadOnlyCdnSubresources !== false;
    this.allowExternalHttpsConnect = options.allowExternalHttpsConnect !== false;
    this.holdDelayMs = Math.max(0, Math.floor(Number(options.holdDelayMs ?? 0) || 0));
    this.defaultTabKey = options.defaultTabKey ?? 'default';
    this.reverseProxyMode = Boolean(options.reverseProxyMode);
    this.onResponse = options.onResponse;

    this.rootServer = rootServer;
    this.port = port;
    this.proxyUrl = `http://127.0.0.1:${port}`;
    this.ownPorts.add(port);
  }

  static async start(options: LoopbackGuardProxyOptions): Promise<LoopbackGuardProxy> {
    let target: URL;
    try {
      target = new URL(options.targetOrigin);
    } catch {
      throw new Error(`Invalid targetOrigin "${options.targetOrigin}" for LoopbackGuardProxy.`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error(
        `Unsupported targetOrigin protocol "${target.protocol}" for LoopbackGuardProxy (expected http: or https:).`,
      );
    }

    const rootServer = http.createServer();
    const port = await listenLoopbackServer(rootServer);
    const proxy = new LoopbackGuardProxy(options, target, rootServer, port);
    proxy.attachServerHandlers(rootServer, undefined);
    return proxy;
  }

  isGuardsActive(): boolean {
    return this.guardsActive;
  }

  /**
   * Synchronously toggles network enforcement (e.g. `false` during manual `--login` OAuth wait,
   * then `true` immediately before releasing post-login dialogs with 0 ms race window).
   * When transitioning to `true`, immediately closes any open passthrough tunnels so Chrome
   * cannot reuse a stale pre-login tunnel to bypass active policy.
   */
  setGuardsActive(active: boolean): void {
    const wasActive = this.guardsActive;
    this.guardsActive = Boolean(active);
    if (!wasActive && this.guardsActive) {
      this.destroyAllPassthroughStreams();
    }
  }

  private destroyAllPassthroughStreams(): void {
    for (const sock of Array.from(this.passthroughTunnels)) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.passthroughTunnels.clear();

    for (const entry of Array.from(this.passthroughRequests)) {
      try {
        entry.upstream.socket?.destroy();
      } catch {
        // ignore
      }
      try {
        entry.upstream.destroy();
      } catch {
        // ignore
      }
      try {
        if (!entry.res.writableEnded && !entry.res.destroyed) {
          entry.res.destroy();
        }
      } catch {
        // ignore
      }
      try {
        if (!entry.req.destroyed) {
          entry.req.destroy();
        }
      } catch {
        // ignore
      }
    }
    this.passthroughRequests.clear();
  }

  getHoldDelayMs(): number {
    return this.holdDelayMs;
  }

  setHoldDelayMs(ms: number): void {
    const n = Number(ms);
    this.holdDelayMs = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  /**
   * Spawns a lightweight isolated loopback listener sharing this policy engine,
   * tagged with an immutable `tabKey` for 100% isolated per-tab write attribution
   * even under `Referrer-Policy: no-referrer`.
   */
  async createTabEndpoint(tabKey: string): Promise<TabProxyEndpoint> {
    if (this.closed) {
      throw new Error('Cannot create tab endpoint on a closed LoopbackGuardProxy.');
    }
    const immutableKey = String(tabKey);
    const server = http.createServer();
    const epSockets = new Set<net.Socket>();
    server.on('connection', (sock) => {
      epSockets.add(sock);
      sock.once('close', () => epSockets.delete(sock));
    });
    const port = await listenLoopbackServer(server);
    this.ownPorts.add(port);
    this.attachServerHandlers(server, immutableKey);

    let endpointClosed = false;
    const closeEndpoint = async (): Promise<void> => {
      if (endpointClosed) return;
      endpointClosed = true;
      this.tabEndpoints.delete(record);
      this.ownPorts.delete(port);
      for (const sock of Array.from(epSockets)) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      epSockets.clear();
      await closeHttpServer(server);
    };

    const record = { server, port, close: closeEndpoint };
    this.tabEndpoints.add(record);

    return {
      tabKey: immutableKey,
      proxyUrl: `http://127.0.0.1:${port}`,
      port,
      close: closeEndpoint,
    };
  }

  getEvents(sinceIndex = 0): ProxyEvent[] {
    if (sinceIndex <= 0) return this.events.slice();
    return this.events.slice(sinceIndex);
  }

  getRouteWriteCount(tabKey: string): number {
    return this.routeWriteCounts.get(tabKey) ?? 0;
  }

  getRouteWriteCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of this.routeWriteCounts.entries()) {
      out[k] = v;
    }
    return out;
  }

  getWriteAttempts(): WriteAttemptSummary[] {
    return Array.from(this.writeAttemptMap.values()).map((entry) => ({ ...entry }));
  }

  getSkippedSafe(): SkippedControl[] {
    return this.skippedSafe.map((entry) => ({ ...entry }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const timer of Array.from(this.pendingTimers)) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();

    this.destroyAllPassthroughStreams();
    for (const sock of Array.from(this.activeSockets)) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();

    const closeAll: Array<Promise<void>> = [closeHttpServer(this.rootServer)];
    for (const ep of Array.from(this.tabEndpoints)) {
      closeAll.push(ep.close());
    }
    this.tabEndpoints.clear();
    this.ownPorts.clear();

    await Promise.all(closeAll);
  }

  private attachServerHandlers(server: http.Server, fixedTabKey: string | undefined): void {
    server.on('clientError', (_err, socket) => {
      try {
        if (this.closingSockets.has(socket as net.Socket) || !socket.writable || socket.writableEnded) {
          socket.destroy();
          return;
        }
        this.closingSockets.add(socket as net.Socket);
        socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      } catch {
        // ignore
      }
    });

    server.on('error', () => {
      // Prevent unhandled server socket errors
    });

    server.on('request', (req, res) => {
      this.handleHttpRequest(req, res, fixedTabKey);
    });

    server.on('upgrade', (req, socket, head) => {
      this.handleHttpUpgrade(req, socket as net.Socket, head, fixedTabKey);
    });

    server.on('connect', (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket as net.Socket, head, fixedTabKey);
    });
  }

  private resolveTabKey(
    fixedTabKey: string | undefined,
    headers?: http.IncomingHttpHeaders | Record<string, string>,
  ): string {
    if (fixedTabKey !== undefined) {
      return fixedTabKey;
    }
    const rawReferer = headers?.referer;
    const referer = Array.isArray(rawReferer) ? rawReferer[0] : rawReferer;
    if (typeof referer === 'string' && referer.trim()) {
      try {
        const refUrl = new URL(referer);
        if (refUrl.origin === this.targetOrigin) {
          return normalizeRoutePathname(refUrl.pathname);
        }
      } catch {
        // fall through to defaultTabKey
      }
    }
    return this.defaultTabKey;
  }

  private isOwnProxyEndpoint(host: string, port: number): boolean {
    if (!this.ownPorts.has(port)) return false;
    return isLoopbackOrUnspecifiedHost(host);
  }

  private isSameOriginUrl(urlObj: URL): boolean {
    return urlObj.origin === this.targetOrigin;
  }

  private isSameTargetAuthority(normalizedHost: string, port: number): boolean {
    return normalizedHost === this.targetNormalizedHost && port === this.targetPort;
  }

  private checkDestructive(method: string, fullUrl: string): { blocked: boolean; matchedRule?: string; reason?: string } {
    if (this.allowDestructive) return { blocked: false };
    if (method === 'DELETE') {
      return {
        blocked: true,
        matchedRule: 'proxy-http-delete',
        reason: `Loopback guard proxy blocked HTTP DELETE request to ${fullUrl}`,
      };
    }
    const guard = checkDestructiveControl({
      href: fullUrl,
      formAction: fullUrl,
      formMethod: method,
    });
    if (guard.blocked) {
      return {
        blocked: true,
        matchedRule: guard.matchedRule ?? 'proxy-destructive-url',
        reason: `Loopback guard proxy blocked destructive ${method} to ${fullUrl}${guard.reason ? ` (${guard.reason})` : ''}`,
      };
    }
    return { blocked: false };
  }

  private recordEvent(event: Omit<ProxyEvent, 'index' | 'timestampMs'>): ProxyEvent {
    const full: ProxyEvent = {
      index: this.events.length,
      timestampMs: Date.now(),
      ...event,
    };
    this.events.push(full);
    return full;
  }

  private recordWriteAttempt(
    method: string,
    fullUrl: string,
    disposition: WriteAttemptSummary['disposition'],
    tabKey: string,
  ): void {
    const reqPath = (() => {
      try {
        const u = new URL(fullUrl);
        return `${u.pathname}${u.search}` || '/';
      } catch {
        return fullUrl;
      }
    })();

    const key = `${disposition}::${method}::${reqPath}`;
    const existing = this.writeAttemptMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      this.writeAttemptMap.set(key, {
        method,
        url: fullUrl,
        path: reqPath,
        count: 1,
        disposition,
      });
    }

    this.routeWriteCounts.set(tabKey, (this.routeWriteCounts.get(tabKey) ?? 0) + 1);
  }

  private recordSkippedSafe(item: SkippedControl): void {
    const key = `${item.category}::${item.selector}::${item.text}`;
    if (this.skippedSafeSet.has(key)) return;
    this.skippedSafeSet.add(key);
    this.skippedSafe.push(item);
  }

  private trackSocket(socket: net.Socket, isPassthrough = false): void {
    this.activeSockets.add(socket);
    if (isPassthrough) {
      this.passthroughTunnels.add(socket);
    }
    const cleanup = () => {
      this.activeSockets.delete(socket);
      this.passthroughTunnels.delete(socket);
    };
    socket.once('close', cleanup);
    socket.on('error', () => {
      cleanup();
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
  }

  private scheduleDelayed(delayMs: number, socket: net.Socket | null, fn: () => void): void {
    if (delayMs <= 0) {
      fn();
      return;
    }
    let settled = false;
    const run = () => {
      if (settled) return;
      settled = true;
      this.pendingTimers.delete(timer);
      if (socket) socket.off('close', cancel);
      if (!this.closed) {
        fn();
      }
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.pendingTimers.delete(timer);
    };
    const timer = setTimeout(run, delayMs);
    this.pendingTimers.add(timer);
    if (socket) {
      socket.once('close', cancel);
    }
  }

  private handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    fixedTabKey: string | undefined,
  ): void {
    req.on('error', () => {
      // ignore client disconnect errors
    });
    res.on('error', () => {
      // ignore broken pipe errors
    });

    const method = (req.method || 'GET').toUpperCase();
    const tabKey = this.resolveTabKey(fixedTabKey, req.headers);
    const isOriginFormReverse = this.reverseProxyMode && String(req.url ?? '').startsWith('/');
    let reqUrl: URL | null;
    if (isOriginFormReverse) {
      try {
        reqUrl = new URL(req.url ?? '/', this.targetOrigin);
      } catch {
        reqUrl = null;
      }
      // Rewrite Origin / Referer from proxyOrigin -> targetOrigin for reverse-proxied same-origin requests
      if (typeof req.headers.origin === 'string' && req.headers.origin === this.proxyUrl) {
        req.headers.origin = this.targetOrigin;
      }
      if (typeof req.headers.referer === 'string' && req.headers.referer.startsWith(this.proxyUrl)) {
        req.headers.referer = `${this.targetOrigin}${req.headers.referer.slice(this.proxyUrl.length)}`;
      }
    } else {
      reqUrl = parseProxyRequestUrl(req);
    }

    if (!reqUrl) {
      const raw = String(req.url ?? '');
      this.recordEvent({
        tabKey,
        kind: 'external-origin',
        method,
        url: raw,
        category: 'external-origin',
        matchedRule: 'proxy-malformed-url',
        reason: `Loopback guard proxy rejected malformed request URL "${raw}"`,
        statusCode: 403,
      });
      this.recordSkippedSafe({
        selector: raw,
        text: `${method} ${raw}`,
        reason: `Loopback guard proxy rejected malformed request URL "${raw}"`,
        matchedRule: 'proxy-malformed-url',
        category: 'external-origin',
      });
      req.resume();
      this.writeImmediateResponse(res, 403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      }, 'Blocked malformed URL', method === 'HEAD');
      return;
    }

    const fullUrl = reqUrl.toString();
    if (!isOriginFormReverse && hasAbsoluteFormHostDesync(req.url ?? '', req.headers.host, reqUrl)) {
      const reason = `Loopback guard proxy rejected Host header desync (${String(req.headers.host ?? '')} vs ${reqUrl.host})`;
      this.recordEvent({
        tabKey,
        kind: 'external-origin',
        method,
        url: fullUrl,
        category: 'external-origin',
        matchedRule: 'proxy-host-desync',
        reason,
        statusCode: 400,
      });
      this.recordSkippedSafe({
        selector: fullUrl,
        text: `${method} ${fullUrl}`,
        reason,
        matchedRule: 'proxy-host-desync',
        category: 'external-origin',
      });
      req.resume();
      this.writeImmediateResponse(
        res,
        400,
        {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
        },
        'Bad Request: Host header desync',
        method === 'HEAD',
      );
      return;
    }

    const upstreamPort = Number(reqUrl.port || defaultPortForProtocol(reqUrl.protocol));
    if (!isOriginFormReverse && this.isOwnProxyEndpoint(reqUrl.hostname, upstreamPort)) {
      req.resume();
      this.writeImmediateResponse(res, 403, {
        'Content-Type': 'text/plain; charset=utf-8',
        Connection: 'close',
      }, 'Loopback proxy self-request blocked', method === 'HEAD');
      return;
    }

    // Dynamic --login mode: forward transparently when guards are inactive
    if (!this.guardsActive) {
      this.recordEvent({
        tabKey,
        kind: 'passthrough',
        method,
        url: fullUrl,
      });
      this.forwardHttpRequest(req, res, reqUrl, method, true, false, tabKey);
      return;
    }

    const resolvedMethod = resolveEffectiveHttpMethod(method, req.headers);
    const isMutating = resolvedMethod.isMutating;
    const preflightMethod = resolvedMethod.preflightMethod;
    const isMutatingPreflight = resolvedMethod.isMutatingPreflight;
    const effMethod = resolvedMethod.effectiveMethod;

    const sameOrigin = this.isSameOriginUrl(reqUrl);

    // 1. Cross-origin HTTP rules
    if (!sameOrigin) {
      const isLocalOrPrivate = isLoopbackOrPrivateHost(reqUrl.hostname);

      if (isMutating || isMutatingPreflight) {
        const reason = `Loopback guard proxy blocked cross-origin ${effMethod} mutation to ${fullUrl}`;
        this.recordEvent({
          tabKey,
          kind: 'external-origin',
          method: effMethod,
          url: fullUrl,
          category: 'external-origin',
          matchedRule: 'proxy-cross-origin-mutation',
          reason,
          statusCode: 403,
        });
        this.recordSkippedSafe({
          selector: fullUrl,
          text: `${effMethod} ${fullUrl}`,
          reason,
          matchedRule: 'proxy-cross-origin-mutation',
          category: 'external-origin',
        });
        req.resume();
        this.writeImmediateResponse(res, 403, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
          'X-Vodr-Rattle-Blocked': 'external-origin',
        }, 'Blocked cross-origin mutation');
        return;
      }

      if (isLocalOrPrivate || isCrossOriginDocumentRequest(req) || !this.allowReadOnlyCdnSubresources) {
        const matchedRule = isLocalOrPrivate
          ? 'proxy-local-origin-lock'
          : isCrossOriginDocumentRequest(req)
            ? 'proxy-origin-lock'
            : 'proxy-external-subresource-lock';
        const reason = isLocalOrPrivate
          ? `Loopback guard proxy blocked cross-origin local/private ${method} to ${fullUrl}`
          : isCrossOriginDocumentRequest(req)
            ? `Loopback guard proxy blocked cross-origin document navigation to ${fullUrl}`
            : `Loopback guard proxy blocked cross-origin read-only request to ${fullUrl}`;
        this.recordEvent({
          tabKey,
          kind: 'external-origin',
          method,
          url: fullUrl,
          category: 'external-origin',
          matchedRule,
          reason,
          statusCode: 403,
        });
        this.recordSkippedSafe({
          selector: fullUrl,
          text: `${method} ${fullUrl}`,
          reason,
          matchedRule,
          category: 'external-origin',
        });
        req.resume();
        this.writeImmediateResponse(res, 403, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
          'X-Vodr-Rattle-Blocked': 'external-origin',
        }, 'Blocked cross-origin request', method === 'HEAD');
        return;
      }

      // Safe read-only public CDN subresource (subject to post-DNS IP pinning check!)
      this.forwardHttpRequest(req, res, reqUrl, method, false, true, tabKey);
      return;
    }

    // 2. Same-origin safe methods (GET/HEAD/OPTIONS without mutating preflight or override)
    if (!isMutating && !isMutatingPreflight) {
      this.recordEvent({
        tabKey,
        kind: 'allowed-read',
        method,
        url: fullUrl,
      });
      this.forwardHttpRequest(req, res, reqUrl, method, false, false, tabKey);
      return;
    }

    // 3. Same-origin destructive check (applies across default, --stub-writes-200, AND --allow-writes!)
    const destructive = this.checkDestructive(effMethod, fullUrl);
    if (destructive.blocked) {
      const reason = destructive.reason ?? `Loopback guard proxy blocked destructive ${effMethod} to ${fullUrl}`;
      const matchedRule = destructive.matchedRule ?? 'proxy-destructive-url';
      this.recordWriteAttempt(effMethod, fullUrl, 'held', tabKey);
      this.recordSkippedSafe({
        selector: fullUrl,
        text: `${effMethod} ${fullUrl}`,
        reason,
        matchedRule,
        category: 'destructive',
      });
      this.recordEvent({
        tabKey,
        kind: 'destructive',
        method: effMethod,
        url: fullUrl,
        disposition: 'held',
        category: 'destructive',
        matchedRule,
        reason,
        statusCode: 403,
      });
      req.resume();
      this.writeImmediateResponse(res, 403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
        'X-Vodr-Rattle-Held': '1',
        'X-Vodr-Rattle-Blocked': 'destructive',
      }, 'Blocked destructive write');
      return;
    }

    // 4. Same-origin mutating requests & mutating preflights when !allowWrites
    if (!this.allowWrites) {
      if (this.stubWrites200 && STUBBABLE_WRITE_METHODS.has(effMethod)) {
        if (isMutatingPreflight) {
          const reason = `Sandboxed write stub handled same-origin OPTIONS preflight for ${preflightMethod} ${fullUrl} (0 server hits)`;
          this.recordSkippedSafe({
            selector: fullUrl,
            text: `OPTIONS ${fullUrl}`,
            reason,
            matchedRule: 'proxy-write-stub-preflight',
            category: 'write-stubbed',
          });
          this.recordEvent({
            tabKey,
            kind: 'write-stub-preflight',
            method: preflightMethod,
            url: fullUrl,
            category: 'write-stubbed',
            matchedRule: 'proxy-write-stub-preflight',
            reason,
            statusCode: 204,
          });
          req.resume();
          this.writeImmediateResponse(res, 204, {
            'Access-Control-Allow-Origin': this.targetOrigin,
            'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Credentials': 'true',
            'Cache-Control': 'no-store',
            'X-Vodr-Rattle-Stub': '1',
          });
          return;
        }

        // Actual POST/PUT/PATCH stubbed with 200 OK JSON
        const stubId = `rattle-stub-${++this.stubSeq}`;
        const body = JSON.stringify({ ok: true, id: stubId, rattleStubbed: true });
        const reason = `Sandboxed write stub returned synthetic 200 OK for same-origin ${effMethod} ${fullUrl} (0 server hits)`;
        this.recordWriteAttempt(effMethod, fullUrl, 'stubbed-200', tabKey);
        this.recordSkippedSafe({
          selector: fullUrl,
          text: `${effMethod} ${fullUrl}`,
          reason,
          matchedRule: 'proxy-write-stub-200',
          category: 'write-stubbed',
        });
        this.recordEvent({
          tabKey,
          kind: 'write-stubbed',
          method: effMethod,
          url: fullUrl,
          disposition: 'stubbed-200',
          category: 'write-stubbed',
          matchedRule: 'proxy-write-stub-200',
          reason,
          statusCode: 200,
        });

        const sendStub = () => {
          this.scheduleDelayed(this.holdDelayMs, req.socket, () => {
            this.writeImmediateResponse(
              res,
              200,
              {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(Buffer.byteLength(body)),
                'Cache-Control': 'no-store',
                'X-Vodr-Rattle-Stub': '1',
              },
              body,
            );
          });
        };

        // Drain incoming request body before replying so HTTP/1.1 keep-alive stays clean
        if (req.readableEnded) {
          sendStub();
        } else {
          let responded = false;
          const finish = () => {
            if (responded) return;
            responded = true;
            sendStub();
          };
          req.once('end', finish);
          req.once('close', finish);
          req.resume();
        }
        return;
      }

      // Default read-only write hold (also covers WebDAV/custom methods even under --stub-writes-200)
      const reason = `Safe read-only proxy guard held same-origin ${effMethod} to ${fullUrl} (pass --allow-writes to permit mutations)`;
      this.recordWriteAttempt(effMethod, fullUrl, 'held', tabKey);
      this.recordSkippedSafe({
        selector: fullUrl,
        text: `${effMethod} ${fullUrl}`,
        reason,
        matchedRule: 'proxy-write-hold',
        category: 'write-held',
      });
      this.recordEvent({
        tabKey,
        kind: 'write-held',
        method: effMethod,
        url: fullUrl,
        disposition: 'held',
        category: 'write-held',
        matchedRule: 'proxy-write-hold',
        reason,
        statusCode: 403,
      });

      req.resume();
      const delay = isMutatingPreflight ? 0 : this.holdDelayMs;
      this.scheduleDelayed(delay, req.socket, () => {
        this.writeImmediateResponse(
          res,
          403,
          {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'close',
            'X-Vodr-Rattle-Held': '1',
          },
          'Held write by Vodr Rattle read-only guard',
        );
      });
      return;
    }

    // 5. Same-origin write explicitly permitted (--allow-writes, non-destructive)
    if (isMutating) {
      this.recordWriteAttempt(effMethod, fullUrl, 'allowed', tabKey);
      this.recordEvent({
        tabKey,
        kind: 'allowed-write',
        method: effMethod,
        url: fullUrl,
        disposition: 'allowed',
      });
    } else {
      this.recordEvent({
        tabKey,
        kind: 'allowed-read',
        method,
        url: fullUrl,
      });
    }
    this.forwardHttpRequest(req, res, reqUrl, method, false, false, tabKey);
  }

  private writeImmediateResponse(
    res: http.ServerResponse,
    statusCode: number,
    headers: http.OutgoingHttpHeaders,
    body?: string,
    suppressBody = false,
  ): void {
    if (res.writableEnded || res.destroyed) return;
    try {
      const connVal = headers['Connection'] ?? headers['connection'];
      const isClosing = typeof connVal === 'string' && connVal.toLowerCase() === 'close';
      const sock = res.socket;
      if (isClosing && sock) {
        this.closingSockets.add(sock);
      }

      const finalHeaders: http.OutgoingHttpHeaders = { ...headers };
      if (
        statusCode !== 204 &&
        statusCode !== 304 &&
        finalHeaders['Content-Length'] === undefined &&
        finalHeaders['content-length'] === undefined
      ) {
        finalHeaders['Content-Length'] = String(
          suppressBody || body === undefined ? 0 : Buffer.byteLength(body, 'utf8'),
        );
      }

      if (!res.headersSent) {
        res.writeHead(statusCode, finalHeaders);
      }
      if (!suppressBody && body !== undefined) {
        res.end(body);
      } else {
        res.end();
      }
    } catch {
      // ignore closed client socket
    }
  }

  private forwardHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL,
    method: string,
    isPassthrough: boolean,
    verifyExternalDns: boolean,
    tabKey: string,
  ): void {
    const startDial = (pinnedLookup?: net.LookupFunction): void => {
      if (this.closed || res.writableEnded || res.destroyed || req.destroyed) {
        return;
      }
      if (isPassthrough && this.guardsActive) {
        // Guards engaged while request was awaiting setup — refuse stale pre-login stream!
        req.resume();
        this.writeImmediateResponse(
          res,
          403,
          {
            'Content-Type': 'text/plain; charset=utf-8',
            Connection: 'close',
          },
          'Pre-login passthrough closed',
          method === 'HEAD',
        );
        return;
      }

      const isHttps = reqUrl.protocol === 'https:';
      const hostname = normalizeHostname(reqUrl.hostname);
      const port = Number(reqUrl.port || defaultPortForProtocol(reqUrl.protocol));
      const headers = buildForwardHeaders(req, reqUrl);
      const reqPath = `${reqUrl.pathname}${reqUrl.search}`;

      const requester = isHttps ? https.request : http.request;
      const upstream = requester(
        {
          hostname,
          port,
          path: reqPath,
          method,
          headers,
          ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
        },
        (upRes) => {
          upRes.on('error', () => {
            if (!res.writableEnded && !res.destroyed) {
              res.destroy();
            }
          });
          const status = upRes.statusCode ?? 502;
          if (this.onResponse) {
            try {
              this.onResponse({
                method,
                url: reqUrl.toString(),
                status,
                contentType: String(upRes.headers['content-type'] ?? ''),
                ts: Date.now(),
              });
            } catch {
              // ignore observer errors
            }
          }
          const respHeaders: http.IncomingHttpHeaders = { ...upRes.headers };
          if (this.reverseProxyMode && typeof respHeaders.location === 'string' && respHeaders.location) {
            try {
              const resolvedLoc = new URL(respHeaders.location, reqUrl);
              if (resolvedLoc.origin === this.targetOrigin) {
                respHeaders.location = `${this.proxyUrl}${resolvedLoc.pathname}${resolvedLoc.search}${resolvedLoc.hash}`;
              } else if (this.guardsActive) {
                // Block cross-origin redirects in reverse-proxy mode
                upRes.resume();
                this.recordSkippedSafe({
                  selector: resolvedLoc.toString(),
                  text: `REDIRECT ${resolvedLoc.toString()}`,
                  reason: `Reverse proxy blocked cross-origin redirect to ${resolvedLoc.origin}`,
                  matchedRule: 'proxy-origin-lock',
                  category: 'external-origin',
                });
                this.writeImmediateResponse(
                  res,
                  403,
                  { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' },
                  'Blocked cross-origin redirect',
                  method === 'HEAD',
                );
                return;
              }
            } catch {
              // preserve relative Location header
            }
          }
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(status, respHeaders);
          }
          upRes.pipe(res);
        },
      );

      let passthroughEntry: {
        upstream: http.ClientRequest;
        req: http.IncomingMessage;
        res: http.ServerResponse;
      } | null = null;
      const cleanupPassthrough = () => {
        if (passthroughEntry) {
          this.passthroughRequests.delete(passthroughEntry);
          passthroughEntry = null;
        }
      };

      if (isPassthrough) {
        passthroughEntry = { upstream, req, res };
        this.passthroughRequests.add(passthroughEntry);
        res.once('finish', cleanupPassthrough);
        res.once('close', cleanupPassthrough);
        upstream.once('close', cleanupPassthrough);
      }

      upstream.on('error', () => {
        cleanupPassthrough();
        this.writeImmediateResponse(
          res,
          502,
          {
            'Content-Type': 'text/plain; charset=utf-8',
            Connection: 'close',
          },
          'Bad Gateway',
          method === 'HEAD',
        );
      });

      req.once('aborted', () => {
        cleanupPassthrough();
        upstream.destroy();
      });
      res.once('close', () => {
        cleanupPassthrough();
        if (!res.writableEnded) {
          upstream.destroy();
        }
      });

      req.pipe(upstream);
    };

    if (!verifyExternalDns) {
      startDial();
      return;
    }

    req.pause();
    const fullUrl = reqUrl.toString();
    void resolveAndPinExternalHost(reqUrl.hostname).then((resolved) => {
      if (this.closed || res.writableEnded || res.destroyed || req.destroyed) {
        return;
      }
      if (!resolved.ok) {
        if (resolved.statusCode === 403) {
          this.recordEvent({
            tabKey,
            kind: 'external-origin',
            method,
            url: fullUrl,
            category: 'external-origin',
            matchedRule: 'proxy-dns-rebinding-blocked',
            reason: resolved.reason,
            statusCode: 403,
          });
          this.recordSkippedSafe({
            selector: fullUrl,
            text: `${method} ${fullUrl}`,
            reason: resolved.reason,
            matchedRule: 'proxy-dns-rebinding-blocked',
            category: 'external-origin',
          });
          req.resume();
          this.writeImmediateResponse(
            res,
            403,
            {
              'Content-Type': 'text/plain; charset=utf-8',
              'Cache-Control': 'no-store',
              Connection: 'close',
              'X-Vodr-Rattle-Blocked': 'external-origin',
            },
            'Blocked DNS resolution to loopback/private host',
            method === 'HEAD',
          );
          return;
        }
        req.resume();
        this.writeImmediateResponse(
          res,
          502,
          {
            'Content-Type': 'text/plain; charset=utf-8',
            Connection: 'close',
          },
          'Bad Gateway',
          method === 'HEAD',
        );
        return;
      }

      this.recordEvent({
        tabKey,
        kind: 'allowed-read',
        method,
        url: fullUrl,
      });
      startDial(resolved.lookup);
    });
  }

  private handleHttpUpgrade(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
    fixedTabKey: string | undefined,
  ): void {
    this.trackSocket(clientSocket, !this.guardsActive);
    const headers = headersRecordFromIncoming(req);
    const tabKey = this.resolveTabKey(fixedTabKey, headers);
    const isOriginFormReverse = this.reverseProxyMode && String(req.url ?? '').startsWith('/');
    let reqUrl: URL | null;
    if (isOriginFormReverse) {
      try {
        reqUrl = new URL(req.url ?? '/', this.targetOrigin);
      } catch {
        reqUrl = null;
      }
      if (headers['origin'] === this.proxyUrl) {
        headers['origin'] = this.targetOrigin;
      }
    } else {
      reqUrl = parseProxyRequestUrl(req);
    }
    const method = (req.method || 'GET').toUpperCase();

    if (!reqUrl) {
      this.rejectSocket(clientSocket, 403, 'Blocked malformed upgrade');
      return;
    }

    if (!isOriginFormReverse && hasAbsoluteFormHostDesync(req.url ?? '', req.headers.host, reqUrl)) {
      this.recordEvent({
        tabKey,
        kind: 'connect-blocked',
        method,
        url: reqUrl.toString(),
        category: 'external-origin',
        matchedRule: 'proxy-host-desync',
        reason: `Loopback guard proxy rejected Upgrade Host desync (${String(req.headers.host ?? '')} vs ${reqUrl.host})`,
        statusCode: 400,
      });
      this.rejectSocket(clientSocket, 400, 'Bad Request: Host header desync');
      return;
    }

    const upstreamPort = Number(reqUrl.port || defaultPortForProtocol(reqUrl.protocol));
    if (!isOriginFormReverse && this.isOwnProxyEndpoint(reqUrl.hostname, upstreamPort)) {
      this.rejectSocket(clientSocket, 403, 'Loopback proxy self-upgrade blocked');
      return;
    }

    const upgradeCheck = validateInboundWebSocketUpgrade(method, headers, this.guardsActive);
    if (!upgradeCheck.ok) {
      this.recordEvent({
        tabKey,
        kind: 'connect-blocked',
        method,
        url: reqUrl.toString(),
        category: 'write-held',
        matchedRule: upgradeCheck.matchedRule,
        reason: `${upgradeCheck.reason} (${reqUrl.toString()})`,
        statusCode: upgradeCheck.statusCode,
      });
      this.rejectSocket(clientSocket, upgradeCheck.statusCode, upgradeCheck.reason);
      return;
    }

    const rawHeadersList = rawHeadersToPairs(req.rawHeaders);
    this.evaluateAndTunnelWebSocket({
      method,
      reqUrl,
      headers,
      rawHeadersList,
      trailingBytes: head,
      clientSocket,
      tabKey,
    });
  }

  private evaluateAndTunnelWebSocket(args: {
    method: string;
    reqUrl: URL;
    headers: Record<string, string>;
    rawHeadersList: ReadonlyArray<readonly [string, string]>;
    trailingBytes: Buffer;
    clientSocket: net.Socket;
    tabKey: string;
  }): void {
    const { method, reqUrl, headers, rawHeadersList, trailingBytes, clientSocket, tabKey } = args;
    const wsScheme = reqUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const fullWsUrl = `${wsScheme}//${reqUrl.host}${reqUrl.pathname}${reqUrl.search}`;
    const targetPort = Number(reqUrl.port || defaultPortForProtocol(reqUrl.protocol));
    const targetHost = normalizeHostname(reqUrl.hostname);

    // Dynamic --login passthrough mode
    if (!this.guardsActive) {
      this.passthroughTunnels.add(clientSocket);
      this.recordEvent({
        tabKey,
        kind: 'passthrough',
        method: 'WS',
        url: fullWsUrl,
      });
      this.openWebSocketTunnel({
        upstreamHost: targetHost,
        upstreamPort: targetPort,
        hostHeader: reqUrl.host,
        method,
        pathAndQuery: `${reqUrl.pathname}${reqUrl.search}`,
        rawHeadersList,
        trailingBytes,
        clientSocket,
        passiveHmr: false,
        fullWsUrl,
        tabKey,
        isPassthrough: true,
      });
      return;
    }

    // Check origin lock (host must match targetOrigin, and explicit HTTP(S) Origin header must match if present)
    const normalizedReqHost = canonicalizeHostForIpCheck(reqUrl.hostname);
    let sameOrigin = this.isSameTargetAuthority(normalizedReqHost, targetPort);
    const originHdr = headers['origin'];
    if (sameOrigin && originHdr && /^https?:\/\//i.test(originHdr)) {
      try {
        if (new URL(originHdr).origin !== this.targetOrigin) {
          sameOrigin = false;
        }
      } catch {
        sameOrigin = false;
      }
    }

    if (!sameOrigin) {
      const reason = `Loopback guard proxy blocked cross-origin WebSocket upgrade to ${fullWsUrl}`;
      this.recordSkippedSafe({
        selector: fullWsUrl,
        text: `WS ${fullWsUrl}`,
        reason,
        matchedRule: 'proxy-ws-origin-lock',
        category: 'external-origin',
      });
      this.recordEvent({
        tabKey,
        kind: 'ws-external-origin',
        method: 'WS',
        url: fullWsUrl,
        category: 'external-origin',
        matchedRule: 'proxy-ws-origin-lock',
        reason,
        statusCode: 403,
      });
      this.rejectSocket(clientSocket, 403, 'Blocked cross-origin WebSocket');
      return;
    }

    // Destructive URL check (applies even when allowWrites === true, unless allowDestructive === true)
    const destructive = this.checkDestructive('WS', fullWsUrl);
    if (destructive.blocked) {
      const reason = destructive.reason ?? `Loopback guard proxy blocked destructive WebSocket to ${fullWsUrl}`;
      const matchedRule = destructive.matchedRule ?? 'proxy-ws-destructive';
      this.recordWriteAttempt('WS', fullWsUrl, 'held', tabKey);
      this.recordSkippedSafe({
        selector: fullWsUrl,
        text: `WS ${fullWsUrl}`,
        reason,
        matchedRule,
        category: 'destructive',
      });
      this.recordEvent({
        tabKey,
        kind: 'ws-destructive',
        method: 'WS',
        url: fullWsUrl,
        disposition: 'held',
        category: 'destructive',
        matchedRule,
        reason,
        statusCode: 403,
      });
      this.rejectSocket(clientSocket, 403, 'Blocked destructive WebSocket');
      return;
    }

    // Same-origin WebSocket when allowWrites === true
    if (this.allowWrites) {
      this.recordWriteAttempt('WS', fullWsUrl, 'allowed', tabKey);
      this.recordEvent({
        tabKey,
        kind: 'ws-allowed',
        method: 'WS',
        url: fullWsUrl,
        disposition: 'allowed',
      });
      this.openWebSocketTunnel({
        upstreamHost: targetHost,
        upstreamPort: targetPort,
        hostHeader: reqUrl.host,
        method,
        pathAndQuery: `${reqUrl.pathname}${reqUrl.search}`,
        rawHeadersList,
        trailingBytes,
        clientSocket,
        passiveHmr: false,
        fullWsUrl,
        tabKey,
        isPassthrough: false,
      });
      return;
    }

    // Same-origin WebSocket in read-only mode (!allowWrites): only allow genuine HMR paths in passive mode!
    const subprotocols = parseWebSocketSubprotocols(headers['sec-websocket-protocol']);
    const isHmr = isHmrWebSocketPath(reqUrl.pathname, subprotocols);

    if (!isHmr) {
      const reason = `Safe read-only proxy guard held same-origin WebSocket to ${fullWsUrl} (pass --allow-writes to permit mutations)`;
      this.recordWriteAttempt('WS', fullWsUrl, 'held', tabKey);
      this.recordSkippedSafe({
        selector: fullWsUrl,
        text: `WS ${fullWsUrl}`,
        reason,
        matchedRule: 'proxy-ws-write-hold',
        category: 'write-held',
      });
      this.recordEvent({
        tabKey,
        kind: 'ws-write-held',
        method: 'WS',
        url: fullWsUrl,
        disposition: 'held',
        category: 'write-held',
        matchedRule: 'proxy-ws-write-hold',
        reason,
        statusCode: 403,
      });
      this.rejectSocket(clientSocket, 403, 'Held WebSocket by Vodr Rattle read-only guard');
      return;
    }

    // Genuine HMR path -> passive TCP tunnel with RFC 6455 client-frame dropper!
    this.recordEvent({
      tabKey,
      kind: 'ws-hmr-passive',
      method: 'WS',
      url: fullWsUrl,
      reason: `Opened passive read-only HMR WebSocket tunnel to ${fullWsUrl} (RFC 6455 client data frames dropped)`,
    });
    this.openWebSocketTunnel({
      upstreamHost: targetHost,
      upstreamPort: targetPort,
      hostHeader: reqUrl.host,
      method,
      pathAndQuery: `${reqUrl.pathname}${reqUrl.search}`,
      rawHeadersList,
      trailingBytes,
      clientSocket,
      passiveHmr: true,
      fullWsUrl,
      tabKey,
      isPassthrough: false,
    });
  }

  private openWebSocketTunnel(args: {
    upstreamHost: string;
    upstreamPort: number;
    hostHeader: string;
    method: string;
    pathAndQuery: string;
    rawHeadersList: ReadonlyArray<readonly [string, string]>;
    trailingBytes: Buffer;
    clientSocket: net.Socket;
    passiveHmr: boolean;
    fullWsUrl: string;
    tabKey: string;
    isPassthrough: boolean;
  }): void {
    const {
      upstreamHost,
      upstreamPort,
      hostHeader,
      method,
      pathAndQuery,
      rawHeadersList,
      trailingBytes,
      clientSocket,
      passiveHmr,
      fullWsUrl,
      tabKey,
      isPassthrough,
    } = args;

    // Hold client reads until upstream proves HTTP/1.1 101 Switching Protocols (prevents keep-alive smuggling!)
    clientSocket.pause();

    let handshakeSettled = false;
    let responseChunks: Buffer[] = [];
    let responseBytes = 0;

    const upstream = net.connect(upstreamPort, upstreamHost, () => {
      if (clientSocket.destroyed || this.closed) {
        upstream.destroy();
        return;
      }

      const upgradeHead = serializeUpgradeHead(method, pathAndQuery, rawHeadersList, hostHeader);
      upstream.write(upgradeHead);
    });

    const cleanupHandshake = () => {
      clearTimeout(handshakeTimer);
      this.pendingTimers.delete(handshakeTimer);
      upstream.off('data', onUpstreamHead);
      upstream.off('end', onUpstreamPrematureEnd);
    };

    const failNon101 = (reason: string) => {
      if (handshakeSettled) return;
      handshakeSettled = true;
      cleanupHandshake();
      if (!isPassthrough) {
        this.recordEvent({
          tabKey,
          kind: 'connect-blocked',
          method: 'WS',
          url: fullWsUrl,
          category: 'write-held',
          matchedRule: 'proxy-ws-non-101-rejected',
          reason,
          statusCode: 502,
        });
      }
      upstream.destroy();
      if (!clientSocket.destroyed) {
        this.rejectSocket(clientSocket, 502, reason);
      }
    };

    const handshakeTimer = setTimeout(() => {
      failNon101(`Upstream WebSocket handshake timed out for ${fullWsUrl}`);
    }, TUNNEL_HANDSHAKE_TIMEOUT_MS);
    this.pendingTimers.add(handshakeTimer);

    const onUpstreamPrematureEnd = () => {
      failNon101(`Upstream closed before completing HTTP/1.1 101 WebSocket upgrade for ${fullWsUrl}`);
    };

    const onUpstreamHead = (chunk: Buffer) => {
      if (handshakeSettled) return;
      if (clientSocket.destroyed || this.closed) {
        handshakeSettled = true;
        cleanupHandshake();
        upstream.destroy();
        return;
      }

      responseBytes += chunk.length;
      responseChunks.push(chunk);
      const combined = responseChunks.length === 1 ? responseChunks[0]! : Buffer.concat(responseChunks);
      const headerEndIdx = combined.indexOf('\r\n\r\n');

      if (headerEndIdx === -1) {
        if (responseBytes > MAX_WS_UPSTREAM_RESPONSE_HEAD_BYTES) {
          failNon101(`Upstream WebSocket response header exceeded ${MAX_WS_UPSTREAM_RESPONSE_HEAD_BYTES} bytes`);
        }
        return;
      }

      if (headerEndIdx + 4 > MAX_WS_UPSTREAM_RESPONSE_HEAD_BYTES) {
        failNon101(`Upstream WebSocket response header exceeded ${MAX_WS_UPSTREAM_RESPONSE_HEAD_BYTES} bytes`);
        return;
      }

      const headBuf = combined.subarray(0, headerEndIdx);
      if (!isValidUpstreamWebSocket101(headBuf)) {
        const statusLine = headBuf.toString('latin1').split('\r\n')[0] ?? 'malformed';
        failNon101(`Upstream refused WebSocket 101 upgrade (${statusLine}) for ${fullWsUrl}`);
        return;
      }

      // Upstream verified as HTTP/1.1 101 Switching Protocols with Upgrade: websocket & Connection: Upgrade!
      handshakeSettled = true;
      cleanupHandshake();
      responseChunks = [];

      // Forward the 101 response head (plus any immediately trailing server WS frames) to client
      clientSocket.write(combined);
      upstream.pipe(clientSocket);

      if (passiveHmr) {
        const filter = new PassiveHmrFrameFilter(
          (controlFrame) => {
            if (!upstream.destroyed && upstream.writable) {
              upstream.write(controlFrame);
            }
          },
          (opcode) => {
            const reason = `Passive HMR RFC 6455 guard dropped outbound client WebSocket frame (opcode 0x${opcode.toString(16)}) on ${fullWsUrl}`;
            this.recordWriteAttempt('WS', fullWsUrl, 'held', tabKey);
            this.recordSkippedSafe({
              selector: fullWsUrl,
              text: `WS ${fullWsUrl}`,
              reason,
              matchedRule: 'proxy-ws-hmr-send-drop',
              category: 'write-held',
            });
            this.recordEvent({
              tabKey,
              kind: 'ws-hmr-send-dropped',
              method: 'WS',
              url: fullWsUrl,
              disposition: 'held',
              category: 'write-held',
              matchedRule: 'proxy-ws-hmr-send-drop',
              reason,
            });
          },
          () => {
            clientSocket.destroy();
            upstream.destroy();
          },
        );

        if (trailingBytes.length > 0) {
          filter.push(trailingBytes);
        }
        if (!clientSocket.destroyed && !upstream.destroyed) {
          clientSocket.on('data', (dataChunk: Buffer) => {
            filter.push(dataChunk);
          });
          clientSocket.on('end', () => {
            upstream.end();
          });
          clientSocket.resume();
        }
      } else {
        if (trailingBytes.length > 0) {
          upstream.write(trailingBytes);
        }
        clientSocket.pipe(upstream);
        clientSocket.resume();
      }
    };

    upstream.on('data', onUpstreamHead);
    upstream.once('end', onUpstreamPrematureEnd);

    this.trackSocket(upstream, isPassthrough);
    upstream.once('error', () => {
      if (!handshakeSettled) {
        handshakeSettled = true;
        cleanupHandshake();
        if (!clientSocket.destroyed) {
          this.rejectSocket(clientSocket, 502, 'Bad Gateway');
        }
      } else if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    upstream.once('close', () => {
      if (!handshakeSettled) {
        failNon101(`Upstream closed before completing HTTP/1.1 101 WebSocket upgrade for ${fullWsUrl}`);
        return;
      }
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    clientSocket.once('close', () => {
      if (!handshakeSettled) {
        handshakeSettled = true;
        cleanupHandshake();
      }
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    });
  }

  private handleConnect(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
    fixedTabKey: string | undefined,
  ): void {
    this.trackSocket(clientSocket, !this.guardsActive);
    const rawAuthority = String(req.url ?? '');
    const tabKey = this.resolveTabKey(fixedTabKey, req.headers);
    const authority = parseConnectAuthority(rawAuthority);

    if (!authority) {
      this.recordEvent({
        tabKey,
        kind: 'connect-blocked',
        method: 'CONNECT',
        url: rawAuthority,
        category: 'external-origin',
        matchedRule: 'proxy-connect-malformed',
        reason: `Loopback guard proxy rejected malformed CONNECT authority "${rawAuthority}"`,
        statusCode: 403,
      });
      this.rejectSocket(clientSocket, 403, 'Blocked malformed CONNECT');
      return;
    }

    if (this.isOwnProxyEndpoint(authority.normalizedHost, authority.port)) {
      this.rejectSocket(clientSocket, 403, 'Loopback proxy self-CONNECT blocked');
      return;
    }

    // Dynamic --login passthrough mode: tunnel transparently
    if (!this.guardsActive) {
      this.passthroughTunnels.add(clientSocket);
      this.recordEvent({
        tabKey,
        kind: 'passthrough',
        method: 'CONNECT',
        url: rawAuthority,
      });
      this.openRawConnectTunnel(authority.host, authority.port, clientSocket, head, true, false, tabKey, rawAuthority);
      return;
    }

    const isSameTarget = this.isSameTargetAuthority(authority.normalizedHost, authority.port);

    // 1. CONNECT to targetOrigin's exact host:port
    if (isSameTarget) {
      if (this.target.protocol === 'https:') {
        // Target is HTTPS: tunnel cleanly (paired with CDP Fetch.enable for HTTPS targets)
        this.recordEvent({
          tabKey,
          kind: 'connect-allowed',
          method: 'CONNECT',
          url: rawAuthority,
        });
        this.openRawConnectTunnel(authority.host, authority.port, clientSocket, head, false, false, tabKey, rawAuthority);
        return;
      }

      // Target is HTTP: Chrome uses CONNECT for ws:// upgrades!
      // Accept CONNECT locally WITHOUT connecting upstream yet, inspect the plaintext HTTP Upgrade
      // handshake inside the tunnel, and apply full WebSocket + passive-HMR RFC 6455 rules!
      this.inspectPlaintextConnectUpgrade(clientSocket, head, fixedTabKey, tabKey, rawAuthority);
      return;
    }

    // 2. Foreign loopback or private/link-local host -> ALWAYS block!
    if (isLoopbackOrPrivateHost(authority.normalizedHost)) {
      const reason = `Loopback guard proxy blocked CONNECT to foreign loopback/private host ${rawAuthority}`;
      this.recordSkippedSafe({
        selector: rawAuthority,
        text: `CONNECT ${rawAuthority}`,
        reason,
        matchedRule: 'proxy-connect-origin-lock',
        category: 'external-origin',
      });
      this.recordEvent({
        tabKey,
        kind: 'connect-blocked',
        method: 'CONNECT',
        url: rawAuthority,
        category: 'external-origin',
        matchedRule: 'proxy-connect-origin-lock',
        reason,
        statusCode: 403,
      });
      this.rejectSocket(clientSocket, 403, 'Blocked cross-origin CONNECT');
      return;
    }

    // 3. Public external host: allow ONLY port 443 when allowExternalHttpsConnect === true (with post-DNS IP pinning!)
    if (this.allowExternalHttpsConnect && authority.port === 443) {
      this.openRawConnectTunnel(authority.host, authority.port, clientSocket, head, false, true, tabKey, rawAuthority);
      return;
    }

    const matchedRule = this.allowExternalHttpsConnect
      ? 'proxy-connect-port-blocked'
      : 'proxy-connect-origin-lock';
    const reason = this.allowExternalHttpsConnect
      ? `Loopback guard proxy blocked external CONNECT on non-443 port ${rawAuthority}`
      : `Loopback guard proxy blocked external HTTPS CONNECT to ${rawAuthority}`;
    this.recordSkippedSafe({
      selector: rawAuthority,
      text: `CONNECT ${rawAuthority}`,
      reason,
      matchedRule,
      category: 'external-origin',
    });
    this.recordEvent({
      tabKey,
      kind: 'connect-blocked',
      method: 'CONNECT',
      url: rawAuthority,
      category: 'external-origin',
      matchedRule,
      reason,
      statusCode: 403,
    });
    this.rejectSocket(clientSocket, 403, 'Blocked external CONNECT');
  }

  private openRawConnectTunnel(
    host: string,
    port: number,
    clientSocket: net.Socket,
    head: Buffer,
    isPassthrough: boolean,
    verifyExternalDns: boolean,
    tabKey: string,
    rawAuthority: string,
  ): void {
    const startDial = (pinnedLookup?: net.LookupFunction): void => {
      if (clientSocket.destroyed || this.closed) return;
      if (isPassthrough && this.guardsActive) {
        this.rejectSocket(clientSocket, 403, 'Pre-login passthrough closed');
        return;
      }

      const upstream = net.connect(
        {
          host,
          port,
          ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
        },
        () => {
          if (clientSocket.destroyed || this.closed) {
            upstream.destroy();
            return;
          }
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) {
            upstream.write(head);
          }
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
          clientSocket.resume();
        },
      );

      this.trackSocket(upstream, isPassthrough);
      upstream.once('error', () => {
        if (!clientSocket.destroyed) {
          this.rejectSocket(clientSocket, 502, 'Bad Gateway');
        }
      });
      upstream.once('close', () => {
        if (!clientSocket.destroyed) {
          clientSocket.destroy();
        }
      });
      clientSocket.once('close', () => {
        if (!upstream.destroyed) {
          upstream.destroy();
        }
      });
    };

    if (!verifyExternalDns) {
      startDial();
      return;
    }

    clientSocket.pause();
    void resolveAndPinExternalHost(host).then((resolved) => {
      if (clientSocket.destroyed || this.closed) return;
      if (!resolved.ok) {
        if (resolved.statusCode === 403) {
          this.recordSkippedSafe({
            selector: rawAuthority,
            text: `CONNECT ${rawAuthority}`,
            reason: resolved.reason,
            matchedRule: 'proxy-dns-rebinding-blocked',
            category: 'external-origin',
          });
          this.recordEvent({
            tabKey,
            kind: 'connect-blocked',
            method: 'CONNECT',
            url: rawAuthority,
            category: 'external-origin',
            matchedRule: 'proxy-dns-rebinding-blocked',
            reason: resolved.reason,
            statusCode: 403,
          });
          this.rejectSocket(clientSocket, 403, 'Blocked CONNECT DNS resolution to loopback/private host');
          return;
        }
        this.rejectSocket(clientSocket, 502, 'Bad Gateway');
        return;
      }

      this.recordEvent({
        tabKey,
        kind: 'connect-allowed',
        method: 'CONNECT',
        url: rawAuthority,
      });
      startDial(resolved.lookup);
    });
  }

  /**
   * Handles Chrome's `CONNECT <httpTargetHost>:<httpTargetPort>` used for `ws://` connections.
   * Buffers only the plaintext inner HTTP Upgrade headers BEFORE opening any upstream TCP socket,
   * guaranteeing 0 packets to upstream for blocked WebSockets while allowing genuine HMR paths
   * to run through the RFC 6455 client-frame dropper!
   */
  private inspectPlaintextConnectUpgrade(
    clientSocket: net.Socket,
    head: Buffer,
    fixedTabKey: string | undefined,
    connectTabKey: string,
    rawAuthority: string,
  ): void {
    try {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    } catch {
      clientSocket.destroy();
      return;
    }

    let chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      this.pendingTimers.delete(timeout);
      clientSocket.off('data', onData);
      clientSocket.off('end', onEnd);
      clientSocket.off('close', onEnd);
    };

    const fail = (reason: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      this.recordEvent({
        tabKey: connectTabKey,
        kind: 'connect-blocked',
        method: 'CONNECT',
        url: rawAuthority,
        category: 'write-held',
        matchedRule: 'proxy-connect-non-ws-blocked',
        reason,
        statusCode: 403,
      });
      this.rejectSocket(clientSocket, 403, reason);
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      clientSocket.destroy();
    }, TUNNEL_HANDSHAKE_TIMEOUT_MS);
    this.pendingTimers.add(timeout);

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;

      // Reject TLS ClientHello (0x16) smuggled inside CONNECT to an http:// target
      if (totalBytes === 0 && chunk.length > 0 && chunk[0] === 0x16) {
        settled = true;
        cleanup();
        this.recordEvent({
          tabKey: connectTabKey,
          kind: 'connect-blocked',
          method: 'CONNECT',
          url: rawAuthority,
          category: 'external-origin',
          matchedRule: 'proxy-connect-tls-on-http-target',
          reason: `Blocked unexpected TLS stream inside CONNECT to http:// target ${rawAuthority}`,
          statusCode: 403,
        });
        clientSocket.destroy();
        return;
      }

      totalBytes += chunk.length;
      if (totalBytes > MAX_TUNNEL_HANDSHAKE_BYTES) {
        fail('Tunnel handshake header exceeded limit');
        return;
      }
      chunks.push(chunk);

      const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      const headerEndIdx = combined.indexOf('\r\n\r\n');
      if (headerEndIdx === -1) return;

      settled = true;
      cleanup();

      const parsed = parseInnerHttpUpgrade(combined, headerEndIdx);
      if (!parsed) {
        this.rejectSocket(clientSocket, 400, 'Malformed inner HTTP request');
        return;
      }

      const innerTabKey = fixedTabKey !== undefined
        ? fixedTabKey
        : parsed.headers['referer']
          ? this.resolveTabKey(undefined, parsed.headers)
          : connectTabKey;

      const innerUpgradeCheck = validateInboundWebSocketUpgrade(parsed.method, parsed.headers, true);
      if (!innerUpgradeCheck.ok) {
        const reason =
          innerUpgradeCheck.statusCode === 400
            ? `${innerUpgradeCheck.reason} inside CONNECT tunnel (${parsed.method} ${parsed.requestTarget})`
            : `Loopback guard proxy blocked non-WebSocket ${parsed.method} ${parsed.requestTarget} inside CONNECT tunnel (${innerUpgradeCheck.reason})`;
        this.recordEvent({
          tabKey: innerTabKey,
          kind: 'connect-blocked',
          method: parsed.method,
          url: `${this.targetOrigin}${parsed.requestTarget}`,
          category: 'write-held',
          matchedRule:
            innerUpgradeCheck.statusCode === 400
              ? innerUpgradeCheck.matchedRule
              : 'proxy-connect-smuggling-blocked',
          reason,
          statusCode: innerUpgradeCheck.statusCode,
        });
        this.rejectSocket(
          clientSocket,
          innerUpgradeCheck.statusCode,
          innerUpgradeCheck.statusCode === 400
            ? 'Blocked WebSocket Upgrade carrying body header'
            : 'Blocked non-WebSocket CONNECT stream',
        );
        return;
      }

      let reqUrl: URL;
      try {
        const hostHdr = parsed.headers['host'] || this.target.host;
        reqUrl = new URL(parsed.requestTarget, `http://${hostHdr}`);
      } catch {
        this.rejectSocket(clientSocket, 400, 'Invalid WebSocket URL');
        return;
      }

      if (hasAbsoluteFormHostDesync(parsed.requestTarget, parsed.headers['host'], reqUrl)) {
        this.rejectSocket(clientSocket, 400, 'Bad Request: Host header desync');
        return;
      }

      this.evaluateAndTunnelWebSocket({
        method: parsed.method,
        reqUrl,
        headers: parsed.headers,
        rawHeadersList: parsed.rawHeadersList,
        trailingBytes: parsed.trailingBytes,
        clientSocket,
        tabKey: innerTabKey,
      });
    };

    clientSocket.on('data', onData);
    clientSocket.once('end', onEnd);
    clientSocket.once('close', onEnd);

    if (head.length > 0) {
      onData(head);
    }
  }

  private rejectSocket(socket: net.Socket, statusCode: number, message: string): void {
    if (socket.destroyed) return;
    const statusText = statusCode === 400 ? 'Bad Request' : statusCode === 502 ? 'Bad Gateway' : 'Forbidden';
    const payload =
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(message)}\r\n` +
      `Connection: close\r\n` +
      `X-Vodr-Rattle-Held: 1\r\n\r\n` +
      message;
    try {
      if (socket.writable) {
        socket.end(payload, () => {
          if (!socket.destroyed) socket.destroy();
        });
        const guardTimer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 250);
        guardTimer.unref();
        socket.once('close', () => clearTimeout(guardTimer));
        return;
      }
    } catch {
      // ignore
    }
    socket.destroy();
  }
}

async function listenLoopbackServer(server: http.Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind loopback proxy server'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

async function closeHttpServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    try {
      server.closeAllConnections();
    } catch {
      // ignore
    }
  });
}

export async function startLoopbackGuardProxy(
  options: LoopbackGuardProxyOptions,
): Promise<LoopbackGuardProxy> {
  return LoopbackGuardProxy.start(options);
}
