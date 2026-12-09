/**
 * The only gate between a URL written in markdown (by a person, an agent, or a paste) and the DOM. Both checks
 * resolve the URL the way the browser will, instead of pattern-matching the raw string, and return what to render:
 * the resolved form, never the raw one. FM-42 (links) and FM-43 (images).
 */

const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
/** ASCII controls, whitespace (including Unicode spaces and separators), and zero-width/bidi characters. */
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u00a0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FILE_PATH = /^\/api\/w\/[^/]+\/files\/[0-9a-f-]{36}$/;

const currentOrigin = (): string => globalThis.location?.origin ?? 'http://localhost';

function resolve(raw: string, origin: string): URL | null {
  try {
    return new URL(raw, origin);
  } catch {
    return null;
  }
}

/**
 * Where a link may go: an absolute http, https or mailto URL (returned in its parsed form), or a path that stays on
 * Slate's origin (returned as path + query + hash). Null for everything else.
 */
export function safeHref(raw: string | null | undefined, origin = currentOrigin()): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SCHEME.test(trimmed)) {
    const url = resolve(trimmed, origin);
    if (!url || !LINK_PROTOCOLS.has(url.protocol)) return null;
    return url.href;
  }
  // Relative: nothing the browser might reinterpret as a host or strip silently.
  if (trimmed.includes('\\') || CONTROL_OR_SPACE.test(trimmed) || trimmed.startsWith('//')) return null;
  const url = resolve(trimmed, origin);
  if (!url || url.origin !== origin) return null;
  // Dot segments can collapse into a protocol-relative path ("/..//evil.com" resolves to "//evil.com").
  const out = url.pathname + url.search + url.hash;
  return out.startsWith('//') ? null : out;
}

/** The src for one of Slate's own uploads (`/api/w/<slug>/files/<uuid>`, normalized), or null for anything else. */
export function slateFileSrc(raw: string | null | undefined, origin = currentOrigin()): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  if (raw.includes('\\') || CONTROL_OR_SPACE.test(raw) || /%2f|%5c|%2e/i.test(raw) || /[?#]/.test(raw)) return null;
  const url = resolve(raw, origin);
  if (!url || url.origin !== origin || url.search || url.hash) return null;
  return FILE_PATH.test(url.pathname) ? url.pathname : null;
}
