import type { Env } from '../env';

/** Fixed-window counter in D1. Returns false once `max` hits have happened inside the window. */
export async function allow(db: D1Database, bucket: string, max: number, windowMs: number, now = Date.now()): Promise<boolean> {
  const [, upsert] = await db.batch([
    db.prepare('DELETE FROM rateLimits WHERE bucket = ? AND expiresAt <= ?').bind(bucket, now),
    db.prepare(
      'INSERT INTO rateLimits (bucket, count, expiresAt) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1 WHERE count < ?',
    ).bind(bucket, now + windowMs, max),
  ]);
  return upsert.meta.changes > 0;
}

/**
 * Like `allow()`, but returns the `expiresAt` of the window the hit was counted in, or null when refused.
 * A caller that may need to give the hit back refunds it against that window only.
 */
export async function reserve(db: D1Database, bucket: string, max: number, windowMs: number, now = Date.now()): Promise<number | null> {
  const [, upsert] = await db.batch([
    db.prepare('DELETE FROM rateLimits WHERE bucket = ? AND expiresAt <= ?').bind(bucket, now),
    db.prepare(
      'INSERT INTO rateLimits (bucket, count, expiresAt) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1 WHERE count < ? RETURNING expiresAt',
    ).bind(bucket, now + windowMs, max),
  ]);
  return (upsert.results[0] as { expiresAt: number } | undefined)?.expiresAt ?? null;
}

const DEFAULT_REGISTER_LIMIT_PER_IP = 10;
export const GLOBAL_REGISTER_LIMIT = 100;
const GLOBAL_REGISTER_BUCKET = 'oauth-register';
const REGISTER_WINDOW = 60 * 60_000;

/** Client registrations per IP per hour. Local dev and E2E set it high; unset or invalid → the default of 10. */
export function oauthRegisterLimitPerIp(env: Pick<Env, 'OAUTH_REGISTER_LIMIT_PER_IP'>): number {
  const n = Number(env.OAUTH_REGISTER_LIMIT_PER_IP);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_REGISTER_LIMIT_PER_IP;
}

/** True for the one request this limit covers. */
export function isClientRegistration(req: Request): boolean {
  return req.method === 'POST' && new URL(req.url).pathname === '/oauth/register';
}

/** Expands an IPv6 literal to eight 16-bit groups, or null if it isn't one. */
function expandIpv6(ip: string): number[] | null {
  let addr = ip.split('%')[0]!;
  const v4 = addr.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c, d] = [v4[2], v4[3], v4[4], v4[5]].map(Number) as [number, number, number, number];
    if (a > 255 || b > 255 || c > 255 || d > 255) return null;
    addr = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  return nums.length === 8 && nums.every((n) => !Number.isNaN(n)) ? nums : null;
}

/**
 * The per-IP bucket for a client address. An IPv6 client owns a whole /64, so rotating addresses inside it
 * doesn't earn fresh budget: the key is the first four groups, e.g. `oauth-register-ip:2001:0db8:0001:0002::/64`.
 * IPv4 addresses, `local` and anything unparseable keep their own key.
 */
export function registrationBucketKey(ip: string): string {
  if (ip.includes(':')) {
    const groups = expandIpv6(ip);
    // An IPv4-mapped address (::ffff:a.b.c.d) is the same client as a.b.c.d.
    if (groups && groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      const [hi, lo] = [groups[6]!, groups[7]!];
      return `oauth-register-ip:${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
    if (groups) return `oauth-register-ip:${groups.slice(0, 4).map((g) => g.toString(16).padStart(4, '0')).join(':')}::/64`;
  }
  return `oauth-register-ip:${ip}`;
}

/** An address may register this many apps' worth an hour in all, so invented app names don't earn an endless budget. */
const APPS_PER_IP = 5;
/** Registration bodies are a few hundred bytes; past this the app is not worth telling apart. */
const MAX_REGISTRATION_BODY = 16_384;

/**
 * Which app is registering, as a short hash of its name and redirect addresses (SLATE-98). One app that registers
 * over and over then uses up its own hourly budget, not the budget of every other app at that address. A local
 * redirect's port is left out: desktop apps listen on a new port each time. The request's own body is left unread
 * for the provider. Anything that isn't a readable registration is the one app `unknown`.
 */
async function registeringApp(req: Request): Promise<string> {
  try {
    if (Number(req.headers.get('content-length') ?? 0) > MAX_REGISTRATION_BODY) return 'unknown';
    const text = await req.clone().text();
    if (text.length > MAX_REGISTRATION_BODY) return 'unknown';
    const body: unknown = JSON.parse(text);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'unknown';
    const { client_name: name, redirect_uris: uris } = body as { client_name?: unknown; redirect_uris?: unknown };
    const redirects = (Array.isArray(uris) ? uris : [])
      .filter((u): u is string => typeof u === 'string')
      .map((u) => {
        try {
          const url = new URL(u);
          const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
          return local ? `local${url.pathname}` : `${url.origin}${url.pathname}`;
        } catch {
          return u;
        }
      })
      .sort();
    const identity = JSON.stringify([typeof name === 'string' ? name : null, redirects]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
    return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return 'unknown';
  }
}

/** What `limitClientRegistration` decided: refused (`limited`), let through holding a global slot, or not a registration. */
export type RegistrationGate = { limited: Response } | { reservedUntil: number } | null;

/**
 * Open dynamic client registration writes to KV, so a flood could burn the write quota (FM-99). Runs before the
 * provider sees a `POST /oauth/register`: counts the attempt against the app at that IP (an IPv6 /64), then against
 * the IP as a whole (five apps' worth), then reserves one of
 * the 100 global hourly slots atomically. `limited` is the 429; `reservedUntil` is the expiry of the window the
 * slot was taken in, which the caller must pass to `refundClientRegistration` unless the provider answers 201,
 * so junk requests hold a slot only while in flight and concurrent requests can't overshoot the cap.
 */
export async function limitClientRegistration(req: Request, env: Env): Promise<RegistrationGate> {
  if (!isClientRegistration(req)) return null;
  const ip = req.headers.get('CF-Connecting-IP') ?? 'local';
  const ipBucket = registrationBucketKey(ip);
  const perApp = oauthRegisterLimitPerIp(env);
  // The app's own budget first, so an app that is refused costs the address nothing (SLATE-98).
  if (
    (await allow(env.DB, `${ipBucket}#${await registeringApp(req)}`, perApp, REGISTER_WINDOW)) &&
    (await allow(env.DB, ipBucket, perApp * APPS_PER_IP, REGISTER_WINDOW))
  ) {
    const reservedUntil = await reserve(env.DB, GLOBAL_REGISTER_BUCKET, GLOBAL_REGISTER_LIMIT, REGISTER_WINDOW);
    if (reservedUntil !== null) return { reservedUntil };
  }
  return {
    limited: Response.json(
      { error: 'rate_limited', error_description: 'Too many client registrations. Try again later.' },
      {
        status: 429,
        // A browser MCP client must be able to read this; there are no credentials in play, so any origin may.
        headers: { 'Retry-After': '3600', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' },
      },
    ),
  };
}

/**
 * Gives back the global slot reserved in the window that expires at `reservedUntil`. If that window has since
 * ended and been replaced, nothing matches and the new window's count is left alone.
 */
export async function refundClientRegistration(env: Env, reservedUntil: number): Promise<void> {
  await env.DB.prepare('UPDATE rateLimits SET count = count - 1 WHERE bucket = ? AND expiresAt = ? AND count > 0')
    .bind(GLOBAL_REGISTER_BUCKET, reservedUntil)
    .run();
}
