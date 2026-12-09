import type { Env } from '../env';
import { HttpError, cookie, randomToken, readCookie, sha256Hex } from '../http';

export const SESSION_COOKIE = 'slate_session';
const DAY = 86_400_000;
const SESSION_TTL = 30 * DAY;
/** `lastSeenAt` is rewritten at most this often per session (FM-97). */
export const LAST_SEEN_RESOLUTION_MS = 5 * 60_000;
const COOKIE_MAX_AGE_SECONDS = 400 * 86_400; // browser cap; the server-side expiry is authoritative

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export interface Session {
  id: string;
  userId: string;
  expiresAt: number;
  /** The passkey that signed this session in; null for an email-link session. */
  passkeyId: string | null;
  user: SessionUser;
}

/**
 * Inserts a session and returns its cookie. A passkey session is written only if that passkey (the user's) still
 * exists, in the same statement (FM-69): a passkey removed while a sign-in with it was being verified must not leave a
 * session tied to an id nothing can revoke any more. Removal deletes sessions by passkeyId in one transaction, so a
 * session inserted just before it is deleted with the rest. Throws `passkey_unknown` when the passkey is gone.
 */
export async function createSession(env: Env, userId: string, userAgent: string | null, passkeyId: string | null = null): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  const res = await env.DB.prepare(
    `INSERT INTO sessions (id, userId, createdAt, expiresAt, userAgent, passkeyId, lastSeenAt)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM passkeys WHERE id = ? AND userId = ?)`,
  )
    .bind(await sha256Hex(token), userId, now, now + SESSION_TTL, userAgent, passkeyId, now, passkeyId, passkeyId, userId)
    .run();
  if (!res.meta.changes) throw new HttpError(400, 'passkey_unknown', "This passkey isn't registered with Slate. Sign in with an email link instead.");
  return cookie(SESSION_COOKIE, token, { maxAge: COOKIE_MAX_AGE_SECONDS });
}

/**
 * Sliding 30-day sessions: extended once less than half the lifetime remains. `lastSeenAt` is refreshed when it is
 * missing or more than LAST_SEEN_RESOLUTION_MS old, in the same single UPDATE as the expiry when both are due (FM-97).
 */
export async function getSession(req: Request, env: Env): Promise<Session | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const id = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    'SELECT s.id, s.userId, s.expiresAt, s.passkeyId, s.lastSeenAt, u.email, u.name FROM sessions s JOIN users u ON u.id = s.userId WHERE s.id = ? AND s.expiresAt > ?',
  )
    .bind(id, now)
    .first<{ id: string; userId: string; expiresAt: number; passkeyId: string | null; lastSeenAt: number | null; email: string; name: string }>();
  if (!row) return null;
  let expiresAt = row.expiresAt;
  const extend = expiresAt - now < SESSION_TTL / 2;
  const seen = row.lastSeenAt === null || now - row.lastSeenAt > LAST_SEEN_RESOLUTION_MS;
  if (extend || seen) {
    if (extend) expiresAt = now + SESSION_TTL;
    // MAX, so a last-seen-only write carrying the value read above can't undo an extension a concurrent request made.
    await env.DB.prepare('UPDATE sessions SET expiresAt = MAX(expiresAt, ?), lastSeenAt = ? WHERE id = ?').bind(expiresAt, now, id).run();
  }
  return { id: row.id, userId: row.userId, expiresAt, passkeyId: row.passkeyId, user: { id: row.userId, email: row.email, name: row.name } };
}

export async function requireSession(req: Request, env: Env): Promise<Session> {
  const session = await getSession(req, env);
  if (!session) throw new HttpError(401, 'unauthorized', 'Sign in to continue.');
  return session;
}

export async function deleteSession(env: Env, sessionId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId).run();
}

export const clearSessionCookie = cookie(SESSION_COOKIE, '', { maxAge: 0 });
