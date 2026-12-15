import type { Env } from './env';

const DAY = 86_400_000;

export interface SweepCounts {
  sessions: number;
  emailLinks: number;
  rateLimits: number;
  authChallenges: number;
  emailOutbox: number;
  revokedGrants: number;
  apiTokens: number;
  invites: number;
}

/**
 * Deletes auth rows nothing reads any more, in one D1 batch (FM-98). Cut-offs:
 * - sessions, rate-limit windows and challenges: expired (already refused);
 * - email links: expired a day ago, so a late click still says "expired";
 * - outbox: a day old (only written in outbox mode);
 * - revoked grants: 31 days, beyond the 30-day refresh-token TTL and KV's lag;
 * - API tokens: revoked 30 days ago (a live token is never touched);
 * - invites: 30 days after they expired, were accepted or were cancelled (a used link still names who to ask until then).
 */
export async function sweepAuthRows(env: Env, now: number): Promise<SweepCounts> {
  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expiresAt <= ?').bind(now),
    env.DB.prepare('DELETE FROM emailLinks WHERE expiresAt <= ?').bind(now - DAY),
    env.DB.prepare('DELETE FROM rateLimits WHERE expiresAt <= ?').bind(now),
    env.DB.prepare('DELETE FROM authChallenges WHERE expiresAt <= ?').bind(now),
    env.DB.prepare('DELETE FROM emailOutbox WHERE createdAt <= ?').bind(now - DAY),
    env.DB.prepare('DELETE FROM revokedGrants WHERE revokedAt <= ?').bind(now - 31 * DAY),
    env.DB.prepare('DELETE FROM apiTokens WHERE revokedAt IS NOT NULL AND revokedAt <= ?').bind(now - 30 * DAY),
    env.DB.prepare('DELETE FROM invites WHERE expiresAt <= ? OR acceptedAt <= ? OR revokedAt <= ?').bind(now - 30 * DAY, now - 30 * DAY, now - 30 * DAY),
  ]);
  const [sessions, emailLinks, rateLimits, authChallenges, emailOutbox, revokedGrants, apiTokens, invites] = results.map((r) => r.meta.changes ?? 0);
  return { sessions, emailLinks, rateLimits, authChallenges, emailOutbox, revokedGrants, apiTokens, invites };
}

// workers-oauth-provider renews dynamic registrations with this TTL.
const CLIENT_TTL_SECONDS = 90 * 86_400;

function grantClientId(value: unknown): string | undefined {
  if (value && typeof value === 'object' && 'clientId' in value && typeof value.clientId === 'string') {
    return value.clientId;
  }
}

/** FM-140: never start deleting until every listed grant has been accounted for. */
export async function sweepOrphanClients(env: Env, now: number, { maxOps = 600 } = {}) {
  const kv = env.OAUTH_KV;
  const activeClientIds = new Set<string>();
  const cutoffSec = Math.floor((now - DAY) / 1000);
  let remaining = maxOps;
  let deleted = 0;
  let kept = 0;
  let cursor: string | undefined;

  do {
    if (remaining < 1) return { deleted, kept, truncated: true };
    remaining--;
    const page: KVNamespaceListResult<unknown> = await kv.list({ prefix: 'grant:', cursor });
    for (const key of page.keys) {
      let clientId = grantClientId(key.metadata);
      if (clientId === undefined) {
        if (remaining < 1) return { deleted, kept, truncated: true };
        remaining--;
        const grant = await kv.get(key.name, { type: 'json' });
        if (grant === null) continue; // Expired since list.
        clientId = grantClientId(grant);
        if (clientId === undefined) throw new Error('OAuth grant has no valid client id');
      }
      activeClientIds.add(clientId);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);

  do {
    if (remaining < 1) return { deleted, kept, truncated: true };
    remaining--;
    const page: KVNamespaceListResult<unknown> = await kv.list({ prefix: 'client:', cursor });
    for (const key of page.keys) {
      if (!key.name.startsWith('client:')) continue;
      const clientId = key.name.slice('client:'.length);
      if (!clientId) continue;
      // Expiration can rule out a deletion, but only registrationDate can justify one.
      if (activeClientIds.has(clientId) ||
          (typeof key.expiration === 'number' && key.expiration - CLIENT_TTL_SECONDS > cutoffSec)) {
        kept++;
        continue;
      }
      if (remaining < 2) return { deleted, kept, truncated: true }; // Read plus possible delete.
      remaining--;
      const client = await kv.get(key.name, { type: 'json' });
      if (client === null) continue;
      const date = typeof client === 'object' && 'registrationDate' in client ? client.registrationDate : undefined;
      if (typeof date === 'number' && Number.isFinite(date) && date <= cutoffSec) {
        remaining--;
        await kv.delete(key.name);
        deleted++;
      } else {
        kept++;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);

  return { deleted, kept, truncated: false };
}
