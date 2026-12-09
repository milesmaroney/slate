import type { Env } from '../env';
import { workspaceStub, workspacesFor } from '../directory';

/**
 * Closing the sockets right away is best effort, like sign-out, and is not what keeps a revoked device out. A socket
 * is checked against its session row in D1 at most once a minute (SESSION_RECHECK_MS in the workspace Durable Object,
 * FM-59), when it next sends a message (checked before the message is applied) or is next sent a broadcast (sent only
 * after the check, FM-60). It closes with 4401 once the row is gone. So when the close here fails, that socket stays
 * open until its next message or broadcast, but it can neither do nor see anything after the check: it is not good
 * for 30 days.
 */
export async function closeSockets(env: Env, userId: string, sessionIds: string[]): Promise<void> {
  if (!sessionIds.length) return;
  try {
    const workspaces = await workspacesFor(env, userId);
    const closes = workspaces.flatMap((w) => sessionIds.map((sid) => workspaceStub(env, w.id).closeSession(sid)));
    for (const r of await Promise.allSettled(closes)) if (r.status === 'rejected') console.warn('Slate: could not close a revoked session’s sockets.', r.reason);
  } catch (e) {
    console.warn('Slate: could not list workspaces to close revoked sessions’ sockets.', e);
  }
}
