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
