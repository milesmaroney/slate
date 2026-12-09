import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { LAST_SEEN_RESOLUTION_MS, createSession } from '../worker/auth/session';
import { describeUserAgent } from '../worker/auth/user-agent';
import { sha256Hex } from '../worker/http';
import { ORIGIN, connectDo, del, post, signIn } from './helpers';

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

type Listed = { sessions: Array<{ id: string; device: string; passkeyName: string | null; createdAt: number; lastSeenAt: number | null; current: boolean }> };

const list = (cookie: string) => SELF.fetch(`${ORIGIN}/api/me/sessions`, { headers: { Cookie: cookie } });
const sessionId = (cookie: string) => sha256Hex(cookie.split('=')[1]);
const meStatus = async (cookie: string) => (await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: cookie } })).status;
const extra = async (userId: string, ua: string | null = null, passkeyId: string | null = null) => (await createSession(env, userId, ua, passkeyId)).split(';')[0];

async function addPasskey(userId: string, name: string) {
  const id = `pk-${crypto.randomUUID()}`;
  await env.DB.prepare('INSERT INTO passkeys (id, userId, publicKey, counter, transports, name, createdAt, lastUsedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, userId, 'AAAA', 0, '[]', name, Date.now(), null)
    .run();
  return id;
}

async function lastSeen(cookie: string) {
  return (await env.DB.prepare('SELECT createdAt, lastSeenAt FROM sessions WHERE id = ?').bind(await sessionId(cookie)).first<{ createdAt: number; lastSeenAt: number | null }>())!;
}

describe('describeUserAgent', () => {
  it('labels hostile user agents from the fixed vocabulary only', () => {
    expect(describeUserAgent('<img src=x onerror=alert(1)>' + 'A'.repeat(2000))).toBe('Browser');
    expect(describeUserAgent(null)).toBe('Unknown device');
    expect(describeUserAgent('')).toBe('Unknown device');
  });

  it.each([
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0', 'Firefox on Linux'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Chrome on Mac'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'Safari on iPad'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1', 'Chrome on iPhone'],
    ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Chrome on ChromeOS'],
    [IPHONE_SAFARI, 'Safari on iPhone'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/120.0.2210.126 Mobile/15E148 Safari/605.1.15', 'Edge on iPhone'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 EdgA/120.0.2210.84', 'Edge on Android'],
  ])('labels %s', (ua, label) => {
    expect(describeUserAgent(ua)).toBe(label);
  });
});

describe('GET /api/me/sessions', () => {
  it('needs a session', async () => {
    expect((await SELF.fetch(`${ORIGIN}/api/me/sessions`)).status).toBe(401);
  });

  it('lists only your live sessions, current first, with device labels; expired ones are gone', async () => {
    const me = await signIn();
    const other = await signIn();
    const phone = await extra(me.user.id, IPHONE_SAFARI);
    const expired = await extra(me.user.id, IPHONE_SAFARI);
    await env.DB.prepare('UPDATE sessions SET expiresAt = 1 WHERE id = ?').bind(await sessionId(expired)).run();
    await extra(other.user.id, IPHONE_SAFARI);

    const body = (await (await list(me.cookie)).json()) as Listed;
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions[0]).toMatchObject({ id: await sessionId(me.cookie), current: true, device: 'Unknown device', passkeyName: null });
    expect(body.sessions[1]).toMatchObject({ id: await sessionId(phone), current: false, device: 'Safari on iPhone' });

    // The expired row can't be ended either: same 404 as an unknown id.
    const res = await del(`/api/me/sessions/${await sessionId(expired)}`, { Cookie: me.cookie });
    expect(res.status).toBe(404);
  });

  it('orders by last seen (never-seen last), then sign-in time', async () => {
    const me = await signIn();
    const a = await extra(me.user.id);
    const b = await extra(me.user.id);
    const c = await extra(me.user.id);
    const set = async (cookie: string, createdAt: number, seen: number | null) =>
      env.DB.prepare('UPDATE sessions SET createdAt = ?, lastSeenAt = ? WHERE id = ?').bind(createdAt, seen, await sessionId(cookie)).run();
    await set(a, 1000, 5000);
    await set(b, 2000, null);
    await set(c, 3000, 9000);
    const body = (await (await list(me.cookie)).json()) as Listed;
    expect(body.sessions.map((s) => s.id)).toEqual([await sessionId(me.cookie), await sessionId(c), await sessionId(a), await sessionId(b)]);
  });

  it('names the passkey a session signed in with', async () => {
    const me = await signIn();
    const other = await signIn();
    const key = await addPasskey(me.user.id, 'Laptop');
    const viaKey = await extra(me.user.id, null, key);
    const foreignKey = await addPasskey(other.user.id, 'Not yours');
    // A session pointing at another user's passkey id must not borrow its name.
    const crossed = await extra(me.user.id);
    await env.DB.prepare('UPDATE sessions SET passkeyId = ? WHERE id = ?').bind(foreignKey, await sessionId(crossed)).run();

    const body = (await (await list(me.cookie)).json()) as Listed;
    const byId = new Map(body.sessions.map((s) => [s.id, s.passkeyName]));
    expect(byId.get(await sessionId(viaKey))).toBe('Laptop');
    expect(byId.get(await sessionId(crossed))).toBeNull();
    expect(byId.get(await sessionId(me.cookie))).toBeNull();
  });
});

describe('DELETE /api/me/sessions/:id', () => {
  it('ends another of your sessions: 401 afterwards, and its socket closes with 4401', async () => {
    const me = await signIn();
    const other = await extra(me.user.id);
    const ws = me.workspaces[0];
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    await stub.init(ws);
    const socket = await connectDo(stub, { sessionId: await sessionId(other) });

    const res = await del(`/api/me/sessions/${await sessionId(other)}`, { Cookie: me.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await meStatus(other)).toBe(401);
    expect(await meStatus(me.cookie)).toBe(200);
    expect(await socket.closed()).toBe(4401);
  });

  it('refuses a foreign or unknown id with the same 404', async () => {
    const me = await signIn();
    const other = await signIn();
    const theirs = await extra(other.user.id);
    for (const id of [await sessionId(theirs), 'nope']) {
      const res = await del(`/api/me/sessions/${id}`, { Cookie: me.cookie });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found', message: 'No such session.' });
    }
    expect(await meStatus(theirs)).toBe(200);
    expect(await meStatus(other.cookie)).toBe(200);
  });

  it('refuses ending the current session from the list', async () => {
    const me = await signIn();
    const res = await del(`/api/me/sessions/${await sessionId(me.cookie)}`, { Cookie: me.cookie });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'current_session', message: 'Use Sign out to sign out this device.' });
    expect(await meStatus(me.cookie)).toBe(200);
  });

  it('needs a session and the same origin', async () => {
    const me = await signIn();
    const other = await extra(me.user.id);
    const id = await sessionId(other);
    const noOrigin = await SELF.fetch(`${ORIGIN}/api/me/sessions/${id}`, { method: 'DELETE', headers: { Cookie: me.cookie } });
    expect(noOrigin.status).toBe(403);
    expect(await noOrigin.json()).toMatchObject({ error: 'forbidden_origin' });
    expect((await del(`/api/me/sessions/${id}`)).status).toBe(401);
    expect(await meStatus(other)).toBe(200);
  });
});

describe('POST /api/me/sessions/revoke-others', () => {
  it('needs the same origin', async () => {
    const me = await signIn();
    const res = await SELF.fetch(`${ORIGIN}/api/me/sessions/revoke-others`, { method: 'POST', headers: { Cookie: me.cookie } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden_origin' });
  });

  it('ends every other session of the user and closes exactly their sockets', async () => {
    const me = await signIn();
    const stranger = await signIn();
    const one = await extra(me.user.id);
    const two = await extra(me.user.id);
    const theirs = await extra(stranger.user.id);
    const ws = me.workspaces[0];
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    await stub.init(ws);
    const sockets = [await connectDo(stub, { sessionId: await sessionId(one) }), await connectDo(stub, { sessionId: await sessionId(two) })];
    const current = await connectDo(stub, { sessionId: await sessionId(me.cookie) });

    const res = await post('/api/me/sessions/revoke-others', {}, { Cookie: me.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ended: 2 });
    for (const s of sockets) expect(await s.closed()).toBe(4401);
    await expect(current.closed(300)).rejects.toThrow(/timed out/);
    expect(await meStatus(me.cookie)).toBe(200);
    expect(await meStatus(one)).toBe(401);
    expect(await meStatus(two)).toBe(401);
    expect(await meStatus(theirs)).toBe(200);
    expect(await meStatus(stranger.cookie)).toBe(200);
  });

  it('ends none when there are no other sessions', async () => {
    const me = await signIn();
    const res = await post('/api/me/sessions/revoke-others', {}, { Cookie: me.cookie });
    expect(await res.json()).toEqual({ ended: 0 });
    expect(await meStatus(me.cookie)).toBe(200);
  });
});

describe('last seen (FM-97)', () => {
  it('is written at most every 5 minutes', async () => {
    const me = await signIn();
    const fresh = await lastSeen(me.cookie);
    expect(fresh.lastSeenAt).toBe(fresh.createdAt);
    const id = await sessionId(me.cookie);
    const setSeen = (value: number | null) => env.DB.prepare('UPDATE sessions SET lastSeenAt = ? WHERE id = ?').bind(value, id).run();

    const recent = Date.now() - 60_000;
    await setSeen(recent);
    expect(await meStatus(me.cookie)).toBe(200);
    expect((await lastSeen(me.cookie)).lastSeenAt).toBe(recent);

    await setSeen(Date.now() - LAST_SEEN_RESOLUTION_MS - 1);
    expect(await meStatus(me.cookie)).toBe(200);
    expect(Math.abs((await lastSeen(me.cookie)).lastSeenAt! - Date.now())).toBeLessThan(5000);

    await setSeen(null);
    expect(await meStatus(me.cookie)).toBe(200);
    expect(Math.abs((await lastSeen(me.cookie)).lastSeenAt! - Date.now())).toBeLessThan(5000);
  });

  it('does not lower a later expiry when only last seen is due', async () => {
    const me = await signIn();
    const id = await sessionId(me.cookie);
    const far = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;
    // Stale last-seen, expiry far ahead (as if a concurrent request had just extended it): no extension is due.
    await env.DB.prepare('UPDATE sessions SET expiresAt = ?, lastSeenAt = ? WHERE id = ?').bind(far, Date.now() - LAST_SEEN_RESOLUTION_MS - 1, id).run();
    expect(await meStatus(me.cookie)).toBe(200);
    const row = await env.DB.prepare('SELECT expiresAt, lastSeenAt FROM sessions WHERE id = ?').bind(id).first<{ expiresAt: number; lastSeenAt: number }>();
    expect(row!.expiresAt).toBe(far);
    expect(Math.abs(row!.lastSeenAt - Date.now())).toBeLessThan(5000);
  });

  it('sets the expiry and last seen in one write when both are due', async () => {
    const me = await signIn();
    const id = await sessionId(me.cookie);
    const soon = Date.now() + 60_000;
    await env.DB.prepare('UPDATE sessions SET expiresAt = ?, lastSeenAt = ? WHERE id = ?').bind(soon, Date.now() - LAST_SEEN_RESOLUTION_MS - 1, id).run();
    expect(await meStatus(me.cookie)).toBe(200);
    const row = await env.DB.prepare('SELECT expiresAt, lastSeenAt FROM sessions WHERE id = ?').bind(id).first<{ expiresAt: number; lastSeenAt: number }>();
    expect(row!.expiresAt).toBeGreaterThan(soon + 24 * 60 * 60 * 1000);
    expect(Math.abs(row!.lastSeenAt - Date.now())).toBeLessThan(5000);
  });
});
