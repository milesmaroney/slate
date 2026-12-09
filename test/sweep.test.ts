import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../shared/ids';
import { sweepAuthRows } from '../worker/sweep';
import worker from '../worker/index';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const now = 100 * DAY;

async function exists(table: string, column: string, id: string): Promise<boolean> {
  return (await env.DB.prepare(`SELECT 1 AS x FROM ${table} WHERE ${column} = ?`).bind(id).first()) !== null;
}

describe('auth-row sweep', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sweeps only what nothing needs (FM-98)', async () => {
    const id = () => newId();
    const sess = { old: id(), live: id() };
    const link = { old: id(), recent: id(), live: id() };
    const rate = { old: id(), live: id() };
    const chal = { old: id(), live: id() };
    const outbox = { old: id(), recent: id() };
    const grant = { old: id(), recent: id() };
    const tok = { old: id(), recent: id(), live: id() };
    const inv = { expired: id(), accepted: id(), revoked: id(), recentlyExpired: id(), pending: id() };
    const user = id();

    const s = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds);
    const invite = (rowId: string, expiresAt: number, acceptedAt: number | null, revokedAt: number | null) =>
      s('INSERT INTO invites (id, workspaceId, email, tokenHash, invitedBy, createdAt, expiresAt, acceptedAt, revokedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', rowId, id(), 'a@x.test', id(), user, now - 60 * DAY, expiresAt, acceptedAt, revokedAt);
    // Spec: 30 days after expiry, acceptance or cancellation. The pending and the recently expired ones stay.
    const invites = [
      invite(inv.expired, now - 31 * DAY, null, null),
      invite(inv.accepted, now + 7 * DAY, now - 31 * DAY, null),
      invite(inv.revoked, now + 7 * DAY, null, now - 31 * DAY),
      invite(inv.recentlyExpired, now - 29 * DAY, null, null),
      invite(inv.pending, now + 7 * DAY, null, null),
    ];
    await env.DB.batch([
      s('INSERT INTO sessions (id, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)', sess.old, user, now - 40 * DAY, now - HOUR),
      s('INSERT INTO sessions (id, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)', sess.live, user, now - DAY, now + DAY),
      s('INSERT INTO emailLinks (tokenHash, email, createdAt, expiresAt) VALUES (?, ?, ?, ?)', link.old, 'a@x.test', now - 3 * DAY, now - 2 * DAY),
      s('INSERT INTO emailLinks (tokenHash, email, createdAt, expiresAt) VALUES (?, ?, ?, ?)', link.recent, 'a@x.test', now - DAY, now - HOUR),
      s('INSERT INTO emailLinks (tokenHash, email, createdAt, expiresAt) VALUES (?, ?, ?, ?)', link.live, 'a@x.test', now, now + HOUR),
      s('INSERT INTO rateLimits (bucket, count, expiresAt) VALUES (?, 1, ?)', rate.old, now - HOUR),
      s('INSERT INTO rateLimits (bucket, count, expiresAt) VALUES (?, 1, ?)', rate.live, now + HOUR),
      s("INSERT INTO authChallenges (id, challenge, purpose, expiresAt) VALUES (?, 'c', 'login', ?)", chal.old, now - HOUR),
      s("INSERT INTO authChallenges (id, challenge, purpose, expiresAt) VALUES (?, 'c', 'login', ?)", chal.live, now + HOUR),
      s("INSERT INTO emailOutbox (id, toAddress, subject, text, html, createdAt) VALUES (?, 'a@x.test', 's', 't', 'h', ?)", outbox.old, now - 2 * DAY),
      s("INSERT INTO emailOutbox (id, toAddress, subject, text, html, createdAt) VALUES (?, 'a@x.test', 's', 't', 'h', ?)", outbox.recent, now - HOUR),
      s('INSERT INTO revokedGrants (userId, grantId, revokedAt) VALUES (?, ?, ?)', user, grant.old, now - 32 * DAY),
      s('INSERT INTO revokedGrants (userId, grantId, revokedAt) VALUES (?, ?, ?)', user, grant.recent, now - 29 * DAY),
      s("INSERT INTO apiTokens (id, userId, workspaceId, name, tokenHash, prefix, createdAt, revokedAt) VALUES (?, ?, 'w', 'n', ?, 'p', ?, ?)", tok.old, user, id(), now - 60 * DAY, now - 31 * DAY),
      s("INSERT INTO apiTokens (id, userId, workspaceId, name, tokenHash, prefix, createdAt, revokedAt) VALUES (?, ?, 'w', 'n', ?, 'p', ?, ?)", tok.recent, user, id(), now - 60 * DAY, now - DAY),
      s("INSERT INTO apiTokens (id, userId, workspaceId, name, tokenHash, prefix, createdAt) VALUES (?, ?, 'w', 'n', ?, 'p', ?)", tok.live, user, id(), now - 90 * DAY),
      ...invites,
    ]);

    const counts = await sweepAuthRows(env, now);
    expect(counts).toEqual({ sessions: 1, emailLinks: 1, rateLimits: 1, authChallenges: 1, emailOutbox: 1, revokedGrants: 1, apiTokens: 1, invites: 3 });

    expect(await exists('sessions', 'id', sess.old)).toBe(false);
    expect(await exists('sessions', 'id', sess.live)).toBe(true);
    expect(await exists('emailLinks', 'tokenHash', link.old)).toBe(false);
    expect(await exists('emailLinks', 'tokenHash', link.recent)).toBe(true);
    expect(await exists('emailLinks', 'tokenHash', link.live)).toBe(true);
    expect(await exists('rateLimits', 'bucket', rate.old)).toBe(false);
    expect(await exists('rateLimits', 'bucket', rate.live)).toBe(true);
    expect(await exists('authChallenges', 'id', chal.old)).toBe(false);
    expect(await exists('authChallenges', 'id', chal.live)).toBe(true);
    expect(await exists('emailOutbox', 'id', outbox.old)).toBe(false);
    expect(await exists('emailOutbox', 'id', outbox.recent)).toBe(true);
    expect(await exists('revokedGrants', 'grantId', grant.old)).toBe(false);
    expect(await exists('revokedGrants', 'grantId', grant.recent)).toBe(true);
    expect(await exists('apiTokens', 'id', tok.old)).toBe(false);
    expect(await exists('apiTokens', 'id', tok.recent)).toBe(true);
    expect(await exists('apiTokens', 'id', tok.live)).toBe(true);
    expect(await exists('invites', 'id', inv.expired)).toBe(false);
    expect(await exists('invites', 'id', inv.accepted)).toBe(false);
    expect(await exists('invites', 'id', inv.revoked)).toBe(false);
    expect(await exists('invites', 'id', inv.recentlyExpired)).toBe(true);
    expect(await exists('invites', 'id', inv.pending)).toBe(true);

    // Idempotent: nothing left to sweep.
    expect(await sweepAuthRows(env, now)).toEqual({ sessions: 0, emailLinks: 0, rateLimits: 0, authChallenges: 0, emailOutbox: 0, revokedGrants: 0, apiTokens: 0, invites: 0 });
  });

  it('the scheduled handler runs the sweep and survives a failure', async () => {
    const old = newId();
    await env.DB.prepare('INSERT INTO sessions (id, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)').bind(old, newId(), now - 40 * DAY, now - HOUR).run();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ scheduledTime: now }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await exists('sessions', 'id', old)).toBe(false);
    expect(log.mock.calls.some(([line]) => typeof line === 'string' && JSON.parse(line).event === 'auth_sweep')).toBe(true);

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(env.DB, 'batch').mockRejectedValueOnce(new Error('d1 down'));
    const ctx2 = createExecutionContext();
    await worker.scheduled!(createScheduledController({ scheduledTime: now }), env, ctx2);
    await expect(waitOnExecutionContext(ctx2)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith('Slate: auth sweep failed', expect.any(Error));
  });
});
