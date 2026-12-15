import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../shared/ids';
import { sweepAuthRows, sweepOrphanClients } from '../worker/sweep';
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

  async function runCron(cron = '17 4 * * *') {
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ scheduledTime: now, cron }), env, ctx);
    await waitOnExecutionContext(ctx);
  }

  it('runs both daily sweeps and still cleans KV if D1 fails (FM-98, FM-140)', async () => {
    const old = newId();
    await env.DB.prepare('INSERT INTO sessions (id, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)').bind(old, newId(), now - 40 * DAY, now - HOUR).run();
    const orphan = 'client:' + newId();
    const registration = JSON.stringify({ registrationDate: (now - DAY) / 1000 });
    await env.OAUTH_KV.put(orphan, registration);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCron();
    expect(await exists('sessions', 'id', old)).toBe(false);
    expect(await env.OAUTH_KV.get(orphan)).toBeNull();
    expect(log.mock.calls.some(([line]) => typeof line === 'string' && JSON.parse(line).event === 'auth_sweep')).toBe(true);
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual({
      event: 'client_sweep', deleted: 1, kept: 0, truncated: false,
    });

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await env.OAUTH_KV.put(orphan, registration);
    vi.spyOn(env.DB, 'batch').mockRejectedValueOnce(new Error('d1 down'));
    await expect(runCron()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith('Slate: auth sweep failed', expect.any(Error));
    expect(await env.OAUTH_KV.get(orphan)).toBeNull();
  });

  it('still clears expired sessions if listing grants fails (FM-140)', async () => {
    const old = newId();
    await env.DB.prepare('INSERT INTO sessions (id, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)').bind(old, newId(), now - DAY, now).run();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const remove = vi.spyOn(env.OAUTH_KV, 'delete');
    vi.spyOn(env.OAUTH_KV, 'list').mockRejectedValueOnce(new Error('kv down'));
    await runCron();
    expect(err).toHaveBeenCalledWith('Slate: client sweep failed', expect.any(Error));
    expect(remove).not.toHaveBeenCalled();
    expect(await exists('sessions', 'id', old)).toBe(false);
  });

  it('leaves both sweeps off the move cron (FM-140)', async () => {
    const list = vi.spyOn(env.OAUTH_KV, 'list');
    const batch = vi.spyOn(env.DB, 'batch');
    await runCron('*/10 * * * *');
    expect(list).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });
});

describe('orphan OAuth clients (FM-140)', () => {
  afterEach(() => vi.restoreAllMocks());

  const cutoff = (now - DAY) / 1000;
  const ttl = 90 * 86_400;
  const old = JSON.stringify({ registrationDate: cutoff - 1 });
  function page(keys: KVNamespaceListKey<unknown>[], cursor?: string): KVNamespaceListResult<unknown> {
    return cursor
      ? { keys, cursor, list_complete: false, cacheStatus: null }
      : { keys, list_complete: true, cacheStatus: null };
  }

  it('checks age in seconds, including the cutoff, and skips recent renewals without a read', async () => {
    const kv = env.OAUTH_KV;
    await kv.put('client:old', old);
    await kv.put('client:boundary', JSON.stringify({ registrationDate: cutoff }));
    await kv.put('client:young', JSON.stringify({ registrationDate: cutoff + 1 }));
    await kv.put('client:renewed', old);
    await kv.put('client:unknown', '{}');
    await kv.put('client:invalid', JSON.stringify({ registrationDate: '1' }));
    vi.spyOn(kv, 'list')
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([
        { name: 'client:old' }, { name: 'client:boundary', expiration: cutoff + ttl },
        { name: 'client:young' }, { name: 'client:renewed', expiration: cutoff + ttl + 1 },
        { name: 'client:unknown' }, { name: 'client:invalid' }, { name: 'client:gone' },
        { name: 'client:' }, { name: 'other:key' },
      ]));
    const get = vi.spyOn(kv, 'get');
    const remove = vi.spyOn(kv, 'delete');
    expect(await sweepOrphanClients(env, now + 999)).toEqual({ deleted: 2, kept: 4, truncated: false });
    expect(get.mock.calls.map(([key]) => key)).toEqual([
      'client:old', 'client:boundary', 'client:young', 'client:unknown', 'client:invalid', 'client:gone',
    ]);
    expect(remove.mock.calls).toEqual([['client:old'], ['client:boundary']]);
  });

  it('finishes all grant pages before scanning clients, reading only grants without usable metadata', async () => {
    const kv = env.OAUTH_KV;
    await kv.put('grant:u:legacy', JSON.stringify({ clientId: 'legacy' }));
    await kv.put('client:orphan', old);
    const list = vi.spyOn(kv, 'list')
      .mockResolvedValueOnce(page([{ name: 'grant:u:gone', metadata: { clientId: 42 } }], 'g2'))
      .mockResolvedValueOnce(page([
        { name: 'grant:u:current', metadata: { clientId: 'current' } },
        { name: 'grant:u:legacy' },
      ]))
      .mockResolvedValueOnce(page([{ name: 'client:current' }, { name: 'client:legacy' }], 'c2'))
      .mockResolvedValueOnce(page([{ name: 'client:orphan' }]));
    const get = vi.spyOn(kv, 'get');
    expect(await sweepOrphanClients(env, now)).toEqual({ deleted: 1, kept: 2, truncated: false });
    expect(list.mock.calls.map(([opts]) => [opts?.prefix, opts?.cursor])).toEqual([
      ['grant:', undefined], ['grant:', 'g2'], ['client:', undefined], ['client:', 'c2'],
    ]);
    expect(get.mock.calls).toEqual([
      ['grant:u:gone', { type: 'json' }], ['grant:u:legacy', { type: 'json' }], ['client:orphan', { type: 'json' }],
    ]);
  });

  it.each(['"bad"', '{"clientId":1}', 'invalid json'])('aborts before touching clients for an unreadable legacy grant (%s)', async (value) => {
    const kv = env.OAUTH_KV;
    await kv.put('grant:u:bad', value);
    const list = vi.spyOn(kv, 'list').mockResolvedValueOnce(page([{ name: 'grant:u:bad' }]));
    const remove = vi.spyOn(kv, 'delete');
    await expect(sweepOrphanClients(env, now)).rejects.toThrow();
    expect(list).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2])('never scans clients with an incomplete grant set (maxOps %i)', async (maxOps) => {
    const kv = env.OAUTH_KV;
    const list = vi.spyOn(kv, 'list').mockResolvedValueOnce(page([{ name: 'grant:u:missing' }], 'next'));
    const get = vi.spyOn(kv, 'get');
    const remove = vi.spyOn(kv, 'delete');
    expect(await sweepOrphanClients(env, now, { maxOps })).toEqual({ deleted: 0, kept: 0, truncated: true });
    expect(list).toHaveBeenCalledTimes(maxOps === 0 ? 0 : 1);
    expect(get).toHaveBeenCalledTimes(maxOps === 2 ? 1 : 0);
    expect(remove).not.toHaveBeenCalled();
  });

  it('reserves both operations for a candidate and can finish exactly on budget', async () => {
    const kv = env.OAUTH_KV;
    await kv.put('client:first', old);
    await kv.put('client:second', old);
    const list = vi.spyOn(kv, 'list')
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([{ name: 'client:first' }, { name: 'client:second' }]))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([{ name: 'client:second' }]));
    const get = vi.spyOn(kv, 'get');
    expect(await sweepOrphanClients(env, now, { maxOps: 5 })).toEqual({ deleted: 1, kept: 0, truncated: true });
    expect(get.mock.calls).toEqual([['client:first', { type: 'json' }]]);
    expect(await sweepOrphanClients(env, now, { maxOps: 4 })).toEqual({ deleted: 1, kept: 0, truncated: false });
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('stops before another client page at the default 600 operations', async () => {
    const kv = env.OAUTH_KV;
    const keys = Array.from({ length: 299 }, (_, i) => ({ name: 'client:' + i }));
    const list = vi.spyOn(kv, 'list').mockResolvedValueOnce(page([])).mockResolvedValueOnce(page(keys, 'more'));
    vi.spyOn(kv, 'get').mockResolvedValue(JSON.parse(old));
    const remove = vi.spyOn(kv, 'delete').mockResolvedValue(undefined);
    expect(await sweepOrphanClients(env, now)).toEqual({ deleted: 299, kept: 0, truncated: true });
    expect(list).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(299);
  });
});
