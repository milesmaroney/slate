import type { Env } from '../env';
import { HttpError, assertSameOrigin } from '../http';
import { closeSockets } from './close-sockets';
import { requireSession } from './session';
import { describeUserAgent } from './user-agent';

/** What the Settings session list shows. `id` is the session row id (a hash of the cookie token, not the cookie). */
export interface SessionInfo {
  id: string;
  device: string;
  passkeyName: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  current: boolean;
}

/**
 * The signed-in user's live sessions: current first, then most recently seen (never-seen last), then newest sign-in.
 * Every query is scoped to the session's user (FM-95); the label is built from a fixed vocabulary, never the raw header.
 */
export async function listSessions(req: Request, env: Env): Promise<Response> {
  const session = await requireSession(req, env);
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.userAgent, s.createdAt, s.lastSeenAt, p.name AS passkeyName
     FROM sessions s LEFT JOIN passkeys p ON p.id = s.passkeyId AND p.userId = s.userId
     WHERE s.userId = ? AND s.expiresAt > ?`,
  )
    .bind(session.userId, Date.now())
    .all<{ id: string; userAgent: string | null; createdAt: number; lastSeenAt: number | null; passkeyName: string | null }>();
  const sessions: SessionInfo[] = results.map((r) => ({
    id: r.id,
    device: describeUserAgent(r.userAgent),
    passkeyName: r.passkeyName,
    createdAt: r.createdAt,
    lastSeenAt: r.lastSeenAt,
    current: r.id === session.id,
  }));
  sessions.sort(
    (a, b) =>
      Number(b.current) - Number(a.current) ||
      (b.lastSeenAt ?? -1) - (a.lastSeenAt ?? -1) ||
      b.createdAt - a.createdAt,
  );
  return Response.json({ sessions });
}

/**
 * Ends one of the user's other sessions and closes its sockets. A foreign, unknown or expired id is the same 404; the
 * current session is refused (400), since signing it out is Sign out's job (it also wipes local data).
 */
export async function revokeSession(req: Request, env: Env, id: string): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  if (id === session.id) throw new HttpError(400, 'current_session', 'Use Sign out to sign out this device.');
  const res = await env.DB.prepare('DELETE FROM sessions WHERE id = ? AND userId = ? AND expiresAt > ? RETURNING id')
    .bind(id, session.userId, Date.now())
    .all<{ id: string }>();
  if (!res.results.length) throw new HttpError(404, 'not_found', 'No such session.');
  await closeSockets(env, session.userId, [id]);
  return Response.json({ ok: true });
}

/**
 * Ends every other session of the user in one statement and closes exactly those sessions' sockets (FM-96). A sign-in
 * landing after the statement is a new sign-in and survives.
 */
export async function revokeOtherSessions(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const { results } = await env.DB.prepare('DELETE FROM sessions WHERE userId = ? AND id <> ? RETURNING id').bind(session.userId, session.id).all<{ id: string }>();
  await closeSockets(env, session.userId, results.map((r) => r.id));
  return Response.json({ ended: results.length });
}
