export interface DestructiveCandidate {
  text?: string;
  ariaLabel?: string;
  ariaLabelledByText?: string;
  title?: string;
  id?: string;
  name?: string;
  href?: string;
  className?: string;
  formAction?: string;
  formMethod?: string;
  formId?: string;
  formClassName?: string;
  formTestId?: string;
  dataTestId?: string;
  dataAction?: string;
  childIconText?: string;
}

export interface DestructiveCheckResult {
  blocked: boolean;
  matchedRule?: string;
  reason?: string;
}

/**
 * Canonical destructive action phrases that Rattle refuses to click by default.
 * Stored as normalized lowercase word-boundary tokens/phrases.
 * Note: Bare "drop" is intentionally replaced with explicit destructive DB terms
 * so benign CSS classes like Tailwind `drop-shadow-md` or `drag-and-drop` never false-match.
 */
export const DESTRUCTIVE_TERMS: readonly string[] = [
  'delete',
  'deletion',
  'remove',
  'removal',
  'destroy',
  'erase',
  'nuke',
  'wipeout',
  'drop table',
  'drop database',
  'drop index',
  'drop column',
  'drop schema',
  'drop collection',
  'reset',
  'revert',
  'overwrite',
  'factory reset',
  'factory settings',
  'wipe',
  'purge',
  'clear all',
  'clear history',
  'clear data',
  'empty trash',
  'discard',
  'archive',
  'deactivate',
  'disconnect',
  'terminate',
  'suspend',
  'close account',
  'close my account',
  'leave workspace',
  'leave team',
  'leave org',
  'leave organization',
  'logout',
  'log out',
  'sign out',
  'signout',
  'unsubscribe',
  'cancel subscription',
  'cancel plan',
  'charge',
  'submit payment',
  'pay',
  'pay now',
  'buy',
  'buy now',
  'place order',
  'purchase',
  'checkout',
  'refund',
  'withdraw',
  'transfer',
  'send email',
  'send invite',
  'send invites',
  'send campaign',
  'send newsletter',
  'send blast',
  'send sms',
  'send to all',
  'email all',
  'notify all',
  'message all',
  'mass email',
  'bulk email',
  'broadcast',
  'kill',
  'kill process',
  'kill server',
  'kill job',
  'kill worker',
  'kill task',
  'kill all',
  'force kill',
  'shut down',
  'shutdown',
  'format disk',
  'format drive',
  'format volume',
  'format partition',
  'format storage',
  'format card',
  'reformat',
  'publish',
  'deploy',
  'revoke',
  // Common international destructive verbs
  'supprimer',
  'löschen',
  'loschen',
  'eliminar',
];

/**
 * CJK and symbol/emoji destructive tokens matched on raw text before ASCII punctuation stripping
 * (e.g. "アカウント削除", "删除账户", "🗑️").
 */
const CJK_DESTRUCTIVE_TERMS: readonly string[] = ['削除', '删除', '🗑', '💣', '☢', '☠'];

/**
 * Normalizes camelCase, kebab-case, snake_case, and punctuation-delimited tokens
 * into space-separated lowercase words while shielding benign UI compound tokens
 * like "dropdown", "drop-shadow", "drag-and-drop", "dropzone", and "backdrop".
 */
export function normalizeForGuard(input: string): string {
  if (!input) return '';
  return input
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    // Shield benign UI/CSS compound tokens before splitting
    .replace(/dropdown/gi, 'dropdownmenu')
    .replace(/drop[\s_-]*shadow/gi, 'dropshadowcss')
    .replace(/drag[\s_-]*and[\s_-]*drop/gi, 'draganddropui')
    .replace(/drop[\s_-]*zone/gi, 'dropzoneui')
    .replace(/backdrop/gi, 'backdropcss')
    // Split camelCase / PascalCase
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
    // Replace punctuation with spaces while preserving Unicode letters & numbers
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const COMPILED_RULES: ReadonlyArray<{ term: string; regex: RegExp }> = DESTRUCTIVE_TERMS.map((term) => {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return {
    term,
    regex: new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'iu'),
  };
});

/**
 * Safely decodes percent-encoded URL segments up to 4 passes without throwing
 * on malformed escape sequences, also decoding partial valid %XX escapes.
 */
function safePercentDecode(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      next = current.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Evaluates whether an interactive control or form looks destructive and must be skipped
 * unless --allow-destructive is explicitly enabled.
 */
export function checkDestructiveControl(candidate: DestructiveCandidate): DestructiveCheckResult {
  if (candidate.formMethod && candidate.formMethod.trim().toLowerCase() === 'delete') {
    return {
      blocked: true,
      matchedRule: 'method=DELETE',
      reason: 'Destructive guard blocked HTTP DELETE form method',
    };
  }

  const fields: Array<[string, string | undefined]> = [
    ['text', candidate.text],
    ['aria-label', candidate.ariaLabel],
    ['aria-labelledby', candidate.ariaLabelledByText],
    ['icon alt/title', candidate.childIconText],
    ['title', candidate.title],
    ['id', candidate.id],
    ['name', candidate.name],
    ['data-testid', candidate.dataTestId],
    ['data-action', candidate.dataAction],
    ['href', candidate.href ? safePercentDecode(candidate.href) : undefined],
    ['form action', candidate.formAction ? safePercentDecode(candidate.formAction) : undefined],
    ['form id', candidate.formId],
    ['form data-testid', candidate.formTestId],
    ['form class', candidate.formClassName],
    ['class', candidate.className],
  ];

  for (const [fieldName, rawValue] of fields) {
    if (!rawValue) continue;
    const normalized = normalizeForGuard(rawValue);
    for (const cjk of CJK_DESTRUCTIVE_TERMS) {
      if (rawValue.includes(cjk) || normalized.includes(cjk)) {
        return {
          blocked: true,
          matchedRule: cjk,
          reason: `Destructive guard matched "${cjk}" in ${fieldName}`,
        };
      }
    }
    if (!normalized) continue;
    for (const rule of COMPILED_RULES) {
      if (rule.regex.test(normalized)) {
        return {
          blocked: true,
          matchedRule: rule.term,
          reason: `Destructive guard matched "${rule.term}" in ${fieldName}`,
        };
      }
    }
  }

  return { blocked: false };
}

/**
 * Strictly validates and normalizes a CLI/API target URL.
 * Only permits http:// and https:// URLs (plus convenient bare localhost/IP/dotted-domain
 * shorthand like "localhost:3000" or "127.0.0.1:5173"). Rejects file://, javascript:,
 * data:, ftp:, chrome://, and non-URL garbage strings before launching Chrome.
 */
export function validateAndNormalizeTargetUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Target URL cannot be empty. Expected an http:// or https:// URL (e.g. http://localhost:3000).');
  }
  if (/\s/.test(trimmed)) {
    throw new Error(`Invalid target URL "${raw}": URLs must not contain whitespace.`);
  }

  // Detect any explicit scheme (including file:, javascript:, data:, ftp:, about:, chrome:)
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  let candidate = trimmed;

  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    // Handle bare "localhost:3000" or "127.0.0.1:3000" where "localhost" looks like a scheme!
    const isBareHostWithPort =
      !trimmed.includes('://') &&
      /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+):\d+(?:\/.*)?$/i.test(trimmed);

    if (isBareHostWithPort) {
      candidate = `http://${trimmed}`;
    } else if (scheme === 'http' || scheme === 'https') {
      if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(`Invalid target URL "${raw}": expected "${scheme}://host".`);
      }
      candidate = trimmed;
    } else {
      throw new Error(
        `Unsupported URL scheme "${scheme}:" in "${raw}". Vodr Rattle only targets http:// and https:// web apps.`,
      );
    }
  } else {
    // Bare hostname without scheme: require localhost, IPv4, IPv6 bracket, or dotted domain (with optional :port)
    const hostPart = trimmed.split('/')[0] ?? '';
    const validBareHost =
      /^localhost(?::\d+)?$/i.test(hostPart) ||
      /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(hostPart) ||
      /^\[[0-9a-fA-F:]+\](?::\d+)?$/.test(hostPart) ||
      /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?$/.test(hostPart);
    if (!validBareHost) {
      throw new Error(
        `Invalid target URL "${raw}". Expected an http:// or https:// URL (e.g. http://localhost:3000).`,
      );
    }
    candidate = `http://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid target URL "${raw}". Expected a valid http:// or https:// URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" in "${raw}". Only http:// and https:// are allowed.`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  const isValidHost =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    (host.startsWith('[') && host.endsWith(']')) ||
    (host.includes('.') && !host.startsWith('.') && !host.endsWith('.'));

  if (!host || !isValidHost) {
    throw new Error(`Invalid target hostname "${parsed.hostname}" in "${raw}".`);
  }

  return parsed.toString();
}

/**
 * Origin lock: ensures Rattle never navigates away from the target app's origin.
 * Note: bare "#" and "javascript:" stubs return true here so the Potemkin detector
 * can inspect and flag them rather than ignoring them as external links.
 */
export function isWithinAllowedOrigin(rawHref: string | undefined | null, baseOrigin: string): boolean {
  if (!rawHref) return true;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed === '#' || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) {
    return true;
  }
  if (/^(mailto:|tel:|sms:|blob:|data:)/i.test(trimmed)) {
    return false;
  }
  try {
    const resolved = new URL(trimmed, baseOrigin);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return false;
    }
    return resolved.origin === baseOrigin;
  } catch {
    return false;
  }
}

/**
 * Detects whether a URL points to a localhost/loopback host (used to catch
 * hardcoded localhost URLs when running against non-localhost staging/preview URLs).
 */
export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    );
  } catch {
    return /^https?:\/\/(?:(?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|\?|#|$)/i.test(
      rawUrl,
    );
  }
}

/**
 * Checks whether a target link is an active current-page navigation link
 * (not a dead "#" or "javascript:" stub) that should be skipped to prevent false positives.
 */
export function isCurrentPageNavLink(
  rawHref: string | undefined | null,
  currentUrl: string,
  ariaCurrent?: string | null,
): boolean {
  if (ariaCurrent && ['page', 'true', 'location'].includes(ariaCurrent.toLowerCase())) {
    return true;
  }
  if (!rawHref) return false;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed === '#' || /^javascript:/i.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('#') && !trimmed.startsWith('#/')) {
    return false;
  }
  try {
    const cur = new URL(currentUrl);
    const dest = new URL(trimmed, currentUrl);
    if (cur.hash.startsWith('#/') || dest.hash.startsWith('#/')) {
      const normalizeHashRoute = (hash: string): string => {
        if (hash.length > 2 && hash.endsWith('/')) {
          const stripped = hash.replace(/\/+$/, '');
          return stripped.length >= 2 ? stripped : '#/';
        }
        return hash;
      };
      return (
        dest.origin === cur.origin &&
        dest.pathname === cur.pathname &&
        dest.search === cur.search &&
        normalizeHashRoute(dest.hash) === normalizeHashRoute(cur.hash)
      );
    }
    return (
      dest.origin === cur.origin &&
      dest.pathname === cur.pathname &&
      dest.search === cur.search &&
      !dest.hash
    );
  } catch {
    return false;
  }
}

/**
 * Identifies analytics, telemetry, event-logging, and heartbeat endpoints that
 * legitimately fire once per user interaction and must not trigger P1 duplicate-POST alarms.
 */
export function isAnalyticsOrTelemetryEndpoint(rawUrl: string): boolean {
  let pathAndQuery = rawUrl;
  try {
    const u = new URL(rawUrl);
    pathAndQuery = `${u.pathname}${u.search}`;
  } catch {
    // use rawUrl
  }
  return /(?:^|\/)(?:track(?:ing|er)?|analytics|telemetry|metrics|events?|logs?|logging|beacon|ping|collect|stats|vitals|pageview|impression|heartbeat|rum|audit-log)(?:\/|$|\?|\.)/i.test(
    pathAndQuery,
  );
}

/**
 * Safely shell-quotes a URL or argument for copy-pasteable POSIX commands.
 */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
