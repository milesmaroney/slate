import * as v from 'valibot';
import type { Env } from '../env';
import { HttpError, assertSameOrigin, readBody } from '../http';
import { syncMirror, workspacesFor } from '../directory';
import { closeSockets } from './close-sockets';
import { ProfileName, noHiddenChars, visibleChar } from '../../shared/names';
import { requireSession } from './session';

const notFound = () => new HttpError(404, 'not_found', 'No such passkey.');

export const PASSKEY_NAME_REQUIRED = 'Name the passkey.';
const PasskeyName = v.pipe(v.string(), v.trim(), v.minLength(1, PASSKEY_NAME_REQUIRED), visibleChar(PASSKEY_NAME_REQUIRED), v.maxLength(60, 'Passkey names are 60 characters or fewer.'), noHiddenChars);

/**
 * The signed-in user's passkeys, oldest first. `current` is the one this session signed in with, or, for an email-link
 * session, the first passkey it registered (false for an email-link session that has registered none). A passkey session
 * that adds another passkey keeps its sign-in key as current (FM-66).
 */
export async function listPasskeys(req: Request, env: Env): Promise<Response> {
  const session = await requireSession(req, env);
  const { results } = await env.DB.prepare('SELECT id, name, createdAt, lastUsedAt FROM passkeys WHERE userId = ? ORDER BY createdAt, id')
    .bind(session.userId)
    .all<{ id: string; name: string; createdAt: number; lastUsedAt: number | null }>();
  return Response.json({ passkeys: results.map((p) => ({ ...p, current: p.id === session.passkeyId })) });
}

export async function renamePasskey(req: Request, env: Env, id: string): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const body = await readBody(req, v.object({ name: PasskeyName }));
  const res = await env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND userId = ?').bind(body.name, id, session.userId).run();
  if (!res.meta.changes) throw notFound();
  return Response.json({ ok: true });
}

/**
 * Removes one of the user's passkeys, never the last. The count sits inside the DELETE, so two concurrent
 * removals of a pair cannot both succeed. Every other session that passkey created ends with it (a lost or stolen
 * device must not stay signed in) and its live sockets are closed; the session making the request keeps working.
 */
export async function deletePasskey(req: Request, env: Env, id: string): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const owned = await env.DB.prepare('SELECT id FROM passkeys WHERE id = ? AND userId = ?').bind(id, session.userId).first();
  if (!owned) throw notFound();
  // One transaction: the sessions go only if the passkey did. They are matched by passkeyId inside it, not from a list
  // read beforehand, so a sign-in with this passkey that lands mid-request is ended too; RETURNING names exactly the
  // sessions ended, whose sockets are then closed (FM-69).
  const [removed, ended] = await env.DB.batch<{ id: string }>([
    env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND userId = ? AND (SELECT COUNT(*) FROM passkeys WHERE userId = ?) > 1').bind(id, session.userId, session.userId),
    env.DB.prepare('DELETE FROM sessions WHERE passkeyId = ? AND userId = ? AND id <> ? AND NOT EXISTS (SELECT 1 FROM passkeys WHERE id = ?) RETURNING id').bind(
      id,
      session.userId,
      session.id,
      id,
    ),
    env.DB.prepare('UPDATE sessions SET passkeyId = NULL WHERE passkeyId = ? AND userId = ? AND NOT EXISTS (SELECT 1 FROM passkeys WHERE id = ?)').bind(id, session.userId, id),
  ]);
  if (!removed.meta.changes) {
    const still = await env.DB.prepare('SELECT id FROM passkeys WHERE id = ?').bind(id).first();
    if (!still) throw notFound(); // removed by a concurrent request
    throw new HttpError(409, 'last_passkey', 'Add another passkey before removing your last one.');
  }
  await closeSockets(env, session.userId, (ended.results ?? []).map((r) => r.id));
  return Response.json({ ok: true });
}

/** Sets users.name. Open sessions and actors pick it up on their next socket connect. */
export async function renameProfile(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const body = await readBody(req, v.object({ name: ProfileName }));
  await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(body.name, session.userId).run();
  // FM-115: the new name reaches every workspace's mirror. Best effort; the next connection heals a miss.
  try {
    const workspaces = await workspacesFor(env, session.userId);
    await Promise.all(workspaces.map((w) => syncMirror(env, w.id)));
  } catch (e) {
    console.warn('Slate: could not sync members', e);
  }
  return Response.json({ user: { ...session.user, name: body.name } });
}
