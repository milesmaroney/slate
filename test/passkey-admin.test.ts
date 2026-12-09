import { SELF, env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '../shared/schema-version';
import { createSession } from '../worker/auth/session';
import { sha256Hex } from '../worker/http';
import { ORIGIN, connectDo, del, post, signIn } from './helpers';
import { virtualAuthenticator } from './virtual-authenticator';

const LAST_ONE = { error: 'last_passkey', message: 'Add another passkey before removing your last one.' };

async function addPasskey(userId: string, name: string, extra: { createdAt?: number; lastUsedAt?: number | null } = {}) {
  const id = `pk-${crypto.randomUUID()}`;
  await env.DB.prepare('INSERT INTO passkeys (id, userId, publicKey, counter, transports, name, createdAt, lastUsedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, userId, 'AAAA', 0, '[]', name, extra.createdAt ?? Date.now(), extra.lastUsedAt ?? null)
    .run();
  return id;
}

const list = (cookie: string) => SELF.fetch(`${ORIGIN}/api/me/passkeys`, { headers: { Cookie: cookie } });
const patch = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json', Origin: ORIGIN, ...headers }, body: JSON.stringify(body) });
type Listed = { passkeys: Array<{ id: string; name: string; createdAt: number; lastUsedAt: number | null; current: boolean }> };

describe('GET /api/me/passkeys', () => {
  it('needs a session', async () => {
    expect((await SELF.fetch(`${ORIGIN}/api/me/passkeys`)).status).toBe(401);
  });

  it('lists only your own passkeys, oldest first, without key material', async () => {
    const me = await signIn();
    const other = await signIn();
    const first = await addPasskey(me.user.id, 'Laptop', { createdAt: 1000, lastUsedAt: 5000 });
    const second = await addPasskey(me.user.id, 'Phone', { createdAt: 2000 });
    await addPasskey(other.user.id, 'Not yours');
    const body = (await (await list(me.cookie)).json()) as Listed;
    expect(body.passkeys).toEqual([
      { id: first, name: 'Laptop', createdAt: 1000, lastUsedAt: 5000, current: false },
      { id: second, name: 'Phone', createdAt: 2000, lastUsedAt: null, current: false },
    ]);
  });

  it('marks the passkey that created the session as current, and no other', async () => {
    const me = await signIn();
    const a = await addPasskey(me.user.id, 'A', { createdAt: 1 });
    const b = await addPasskey(me.user.id, 'B', { createdAt: 2 });
    const cookie = (await createSession(env, me.user.id, null, b)).split(';')[0];
    const body = (await (await list(cookie)).json()) as Listed;
    expect(body.passkeys.map((p) => [p.id, p.current])).toEqual([[a, false], [b, true]]);
    // An email-link session has no passkey.
    const viaEmail = (await (await list(me.cookie)).json()) as Listed;
    expect(viaEmail.passkeys.every((p) => !p.current)).toBe(true);
  });
});

describe('PATCH /api/me/passkeys/:id', () => {
  it('renames, trimming the name', async () => {
    const me = await signIn();
    const id = await addPasskey(me.user.id, 'Old');
    const res = await patch(`/api/me/passkeys/${id}`, { name: '  Work laptop  ' }, { Cookie: me.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys[0].name).toBe('Work laptop');
  });

  it('accepts 60 characters and refuses 0 or 61', async () => {
    const me = await signIn();
    const id = await addPasskey(me.user.id, 'Old');
    expect((await patch(`/api/me/passkeys/${id}`, { name: 'x'.repeat(60) }, { Cookie: me.cookie })).status).toBe(200);
    for (const name of ['', '   ', 'x'.repeat(61)]) {
      const res = await patch(`/api/me/passkeys/${id}`, { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid' });
    }
    expect((await patch(`/api/me/passkeys/${id}`, {}, { Cookie: me.cookie })).status).toBe(400);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys[0].name).toBe('x'.repeat(60));
  });

  it('is a 404 for another user’s passkey, and leaves its name alone', async () => {
    const me = await signIn();
    const other = await signIn();
    const theirs = await addPasskey(other.user.id, 'Theirs');
    expect((await patch(`/api/me/passkeys/${theirs}`, { name: 'Mine now' }, { Cookie: me.cookie })).status).toBe(404);
    expect((await patch('/api/me/passkeys/nope', { name: 'x' }, { Cookie: me.cookie })).status).toBe(404);
    expect(((await (await list(other.cookie)).json()) as Listed).passkeys[0].name).toBe('Theirs');
  });

  it('needs a session and our Origin', async () => {
    const me = await signIn();
    const id = await addPasskey(me.user.id, 'Old');
    expect((await patch(`/api/me/passkeys/${id}`, { name: 'x' })).status).toBe(401);
    const res = await patch(`/api/me/passkeys/${id}`, { name: 'x' }, { Cookie: me.cookie, Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys[0].name).toBe('Old');
  });
});

describe('DELETE /api/me/passkeys/:id', () => {
  it('removes a passkey while another remains, and the session that used it keeps working', async () => {
    const me = await signIn();
    const a = await addPasskey(me.user.id, 'A', { createdAt: 1 });
    const b = await addPasskey(me.user.id, 'B', { createdAt: 2 });
    const cookie = (await createSession(env, me.user.id, null, a)).split(';')[0];
    const res = await del(`/api/me/passkeys/${a}`, { Cookie: cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(((await (await list(cookie)).json()) as Listed).passkeys.map((p) => [p.id, p.current])).toEqual([[b, false]]);
    expect((await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it('refuses to remove the last passkey with 409 and the constraint’s message', async () => {
    const me = await signIn();
    const only = await addPasskey(me.user.id, 'Only');
    const res = await del(`/api/me/passkeys/${only}`, { Cookie: me.cookie });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(LAST_ONE);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys).toHaveLength(1);
  });

  it('counts only your own passkeys toward the last one', async () => {
    const me = await signIn();
    const other = await signIn();
    await addPasskey(other.user.id, 'Theirs 1');
    await addPasskey(other.user.id, 'Theirs 2');
    const only = await addPasskey(me.user.id, 'Only');
    expect((await del(`/api/me/passkeys/${only}`, { Cookie: me.cookie })).status).toBe(409);
  });

  it('two concurrent deletes of a pair remove only one', async () => {
    const me = await signIn();
    const a = await addPasskey(me.user.id, 'A');
    const b = await addPasskey(me.user.id, 'B');
    const statuses = (await Promise.all([a, b].map((id) => del(`/api/me/passkeys/${id}`, { Cookie: me.cookie })))).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys).toHaveLength(1);
  });

  it('is a 404 for another user’s or an unknown passkey, and leaves it in place', async () => {
    const me = await signIn();
    const other = await signIn();
    await addPasskey(me.user.id, 'Mine 1');
    await addPasskey(me.user.id, 'Mine 2');
    const theirs = await addPasskey(other.user.id, 'Theirs');
    const theirSession = (await createSession(env, other.user.id, null, theirs)).split(';')[0];
    expect((await del(`/api/me/passkeys/${theirs}`, { Cookie: me.cookie })).status).toBe(404);
    expect((await del('/api/me/passkeys/nope', { Cookie: me.cookie })).status).toBe(404);
    expect(((await (await list(other.cookie)).json()) as Listed).passkeys).toHaveLength(1);
    // A 404 ends no session, theirs or mine.
    expect((await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: theirSession } })).status).toBe(200);
    expect((await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: me.cookie } })).status).toBe(200);
  });

  it('needs a session and our Origin', async () => {
    const me = await signIn();
    const a = await addPasskey(me.user.id, 'A');
    await addPasskey(me.user.id, 'B');
    expect((await del(`/api/me/passkeys/${a}`)).status).toBe(401);
    expect((await del(`/api/me/passkeys/${a}`, { Cookie: me.cookie, Origin: 'https://evil.example' })).status).toBe(403);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys).toHaveLength(2);
  });
});

describe('PATCH /api/me', () => {
  it('sets the profile name, trimmed, and GET /api/me shows it', async () => {
    const me = await signIn();
    const res = await patch('/api/me', { name: '  Miles M  ' }, { Cookie: me.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: me.user.id, email: me.email, name: 'Miles M' } });
    const again = (await (await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: me.cookie } })).json()) as { user: { name: string } };
    expect(again.user.name).toBe('Miles M');
    expect((await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(me.user.id).first<{ name: string }>())!.name).toBe('Miles M');
  });

  it('accepts 80 characters and refuses 0 or 81', async () => {
    const me = await signIn();
    expect((await patch('/api/me', { name: 'x'.repeat(80) }, { Cookie: me.cookie })).status).toBe(200);
    for (const name of ['', '  ', 'x'.repeat(81)]) {
      const res = await patch('/api/me', { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid' });
    }
    expect((await patch('/api/me', { name: 5 }, { Cookie: me.cookie })).status).toBe(400);
  });

  it('changes only your own row, and needs a session and our Origin', async () => {
    const me = await signIn();
    const other = await signIn();
    expect((await patch('/api/me', { name: 'Nobody' })).status).toBe(401);
    expect((await patch('/api/me', { name: 'Evil' }, { Cookie: me.cookie, Origin: 'https://evil.example' })).status).toBe(403);
    const afterRefusal = (await (await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: me.cookie } })).json()) as { user: { name: string } };
    expect(afterRefusal.user.name).toBe(me.user.name);
    await patch('/api/me', { name: 'Renamed' }, { Cookie: me.cookie });
    expect((await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(other.user.id).first<{ name: string }>())!.name).toBe(other.user.name);
  });
});


const sessionId = async (cookie: string) => sha256Hex(cookie.split('=')[1]);
const meStatus = async (cookie: string) => (await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: cookie } })).status;
const newCookie = async (userId: string, passkeyId: string | null) => (await createSession(env, userId, null, passkeyId)).split(';')[0];

describe('removing a passkey ends the other sessions it created', () => {
  it('signs out every other session made with it and closes their sockets; the current session and other passkeys’ sessions stay', async () => {
    const me = await signIn();
    const stranger = await signIn();
    const lost = await addPasskey(me.user.id, 'Lost phone', { createdAt: 1 });
    const kept = await addPasskey(me.user.id, 'Laptop', { createdAt: 2 });
    const strangerKey = await addPasskey(stranger.user.id, 'Theirs');
    const current = await newCookie(me.user.id, lost);
    const stolen = await newCookie(me.user.id, lost);
    const stolenToo = await newCookie(me.user.id, lost);
    const viaOther = await newCookie(me.user.id, kept);
    const strangers = await newCookie(stranger.user.id, strangerKey);

    const ws = me.workspaces[0];
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    await stub.init(ws);
    const stolenSocket = await connectDo(stub, { sessionId: await sessionId(stolen) });
    const currentSocket = await connectDo(stub, { sessionId: await sessionId(current) });
    const viaOtherSocket = await connectDo(stub, { sessionId: await sessionId(viaOther) });

    expect((await del(`/api/me/passkeys/${lost}`, { Cookie: current })).status).toBe(200);

    expect(await stolenSocket.closed()).toBe(4401);
    expect(await meStatus(stolen)).toBe(401);
    expect(await meStatus(stolenToo)).toBe(401);
    expect(await meStatus(current)).toBe(200);
    expect(await meStatus(viaOther)).toBe(200);
    expect(await meStatus(strangers)).toBe(200);
    currentSocket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await currentSocket.next('ready');
    viaOtherSocket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await viaOtherSocket.next('ready');
    // The current session no longer points at a passkey that is gone.
    expect(((await (await list(current)).json()) as Listed).passkeys.map((p) => [p.id, p.current])).toEqual([[kept, false]]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE passkeyId = ?').bind(lost).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('still revokes the sessions and answers 200 when closing sockets fails', async () => {
    const me = await signIn();
    const lost = await addPasskey(me.user.id, 'Lost', { createdAt: 1 });
    await addPasskey(me.user.id, 'Other', { createdAt: 2 });
    const current = await newCookie(me.user.id, null);
    const stolen = await newCookie(me.user.id, lost);
    const get = vi.spyOn(env.WORKSPACE, 'get').mockImplementation(
      () => ({ closeSession: () => Promise.reject(new Error('Durable Object unavailable')) }) as never,
    );
    try {
      const res = await del(`/api/me/passkeys/${lost}`, { Cookie: current });
      expect(get).toHaveBeenCalled();
      expect(res.status).toBe(200);
    } finally {
      get.mockRestore();
    }
    expect(await meStatus(stolen)).toBe(401);
    expect(await meStatus(current)).toBe(200);
  });

  // Scanner flag: a sign-in with the passkey that lands while the removal is in flight (after any pre-read of its
  // sessions, before the delete) must still be ended, sockets included.
  it('ends, and closes the socket of, a session the passkey signed in while the removal was in flight', async () => {
    const me = await signIn();
    const lost = await addPasskey(me.user.id, 'Lost', { createdAt: 1 });
    await addPasskey(me.user.id, 'Other', { createdAt: 2 });
    const ws = me.workspaces[0];
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    await stub.init(ws);
    // Just before the delete runs: a new session with the passkey, and (from the test, which owns the stub) its socket.
    const late = { cookie: '', connected: false };
    const original = env.DB.batch.bind(env.DB);
    const batch = vi.spyOn(env.DB, 'batch').mockImplementation(async (statements) => {
      batch.mockRestore();
      late.cookie = await newCookie(me.user.id, lost);
      const deadline = Date.now() + 3000;
      while (!late.connected && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      return original(statements);
    });
    try {
      const removal = del(`/api/me/passkeys/${lost}`, { Cookie: me.cookie });
      await vi.waitFor(() => expect(late.cookie).not.toBe(''), { timeout: 3000 });
      const socket = await connectDo(stub, { sessionId: await sessionId(late.cookie) });
      late.connected = true;
      expect((await removal).status).toBe(200);
      expect(await meStatus(late.cookie)).toBe(401);
      expect(await socket.closed()).toBe(4401);
      expect(await meStatus(me.cookie)).toBe(200);
    } finally {
      batch.mockRestore();
    }
  });

  it('a refused removal of the last passkey ends no session', async () => {
    const me = await signIn();
    const only = await addPasskey(me.user.id, 'Only');
    const other = await newCookie(me.user.id, only);
    const current = await newCookie(me.user.id, only);
    expect((await del(`/api/me/passkeys/${only}`, { Cookie: current })).status).toBe(409);
    expect(await meStatus(other)).toBe(200);
  });
});

describe('sessions record the passkey that made them', () => {
  const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const challengeFrom = async (res: Response) => ({ challenge: ((await res.json()) as { challenge: string }).challenge, cookie: res.headers.get('set-cookie')!.split(';')[0] });

  async function register(cookie: string, name?: string) {
    const key = await virtualAuthenticator();
    const header = { 'CF-Connecting-IP': ip() };
    const options = await challengeFrom(await post('/api/auth/passkey/register/options', {}, { Cookie: cookie, ...header }));
    const res = await post('/api/auth/passkey/register/verify', { response: await key.register(options.challenge), name }, { Cookie: `${cookie}; ${options.cookie}`, ...header });
    return { key, res };
  }

  async function login(key: Awaited<ReturnType<typeof virtualAuthenticator>>) {
    const header = { 'CF-Connecting-IP': ip() };
    const options = await challengeFrom(await post('/api/auth/passkey/login/options', {}, header));
    return post('/api/auth/passkey/login/verify', { response: await key.login(options.challenge) }, { Cookie: options.cookie, ...header });
  }

  it('registering a passkey from an email-link session marks it as this session’s, so "this device" works right after adding one', async () => {
    const me = await signIn();
    const { key, res } = await register(me.cookie, 'This laptop');
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await (await list(me.cookie)).json()) as Listed;
    expect(body.passkeys).toEqual([{ id: key.credentialId, name: 'This laptop', createdAt: expect.any(Number), lastUsedAt: null, current: true }]);
    // A second passkey added from the same session does not take over: the session keeps the first (FM-66).
    const second = await register(me.cookie, 'Phone');
    expect(second.res.status).toBe(200);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys.map((p) => [p.name, p.current])).toEqual([['This laptop', true], ['Phone', false]]);
    // Another session of the same user is not marked.
    const elsewhere = await newCookie(me.user.id, null);
    expect(((await (await list(elsewhere)).json()) as Listed).passkeys.every((p) => !p.current)).toBe(true);
  });

  // FM-66: a thief signed in with a stolen passkey adds one of their own; removing the stolen one must still end that session.
  it('a passkey session that registers another passkey keeps the one it signed in with, so removing that one ends it and closes its socket', async () => {
    const me = await signIn();
    const stolen = await register(me.cookie, 'Lost phone');
    expect(stolen.res.status).toBe(200);
    const thiefLogin = await login(stolen.key);
    expect(thiefLogin.status).toBe(200);
    const thief = thiefLogin.headers.get('set-cookie')!.split(';')[0];
    const added = await register(thief, 'Thief key');
    expect(added.res.status).toBe(200);
    expect(((await (await list(thief)).json()) as Listed).passkeys.map((p) => [p.name, p.current])).toEqual([['Lost phone', true], ['Thief key', false]]);
    expect((await env.DB.prepare('SELECT passkeyId FROM sessions WHERE id = ?').bind(await sessionId(thief)).first<{ passkeyId: string }>())!.passkeyId).toBe(stolen.key.credentialId);

    const ws = me.workspaces[0];
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    await stub.init(ws);
    const thiefSocket = await connectDo(stub, { sessionId: await sessionId(thief) });

    expect((await del(`/api/me/passkeys/${stolen.key.credentialId}`, { Cookie: me.cookie })).status).toBe(200);
    expect(await thiefSocket.closed()).toBe(4401);
    expect(await meStatus(thief)).toBe(401);
    expect(await meStatus(me.cookie)).toBe(200);
  });

  // Scanner flag: a passkey removed while a sign-in with it is being verified must not leave a session tied to a
  // passkey that no longer exists (nothing could ever revoke it).
  it('a sign-in whose passkey is removed before its session is written is refused, and leaves no session', async () => {
    const me = await signIn();
    const { key } = await register(me.cookie, 'Lost phone');
    await register(me.cookie, 'Laptop');
    const original = env.DB.prepare.bind(env.DB);
    const prepare = vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      // The removal lands between the signature check and the session insert.
      if (sql.startsWith('SELECT id, email, name FROM users WHERE id = ?')) {
        prepare.mockRestore();
        return {
          bind: (...args: unknown[]) => ({
            first: async () => {
              await original('DELETE FROM passkeys WHERE id = ?').bind(key.credentialId).run();
              return original(sql).bind(...args).first();
            },
          }),
        } as never;
      }
      return original(sql);
    });
    let res: Response;
    try {
      res = await login(key);
    } finally {
      prepare.mockRestore();
    }
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'passkey_unknown' });
    expect(res.headers.get('set-cookie')).toBeNull();
    // (The email-link session that registered it still names it; only the sign-in must not have added a session.)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE passkeyId = ? AND id <> ?').bind(key.credentialId, await sessionId(me.cookie)).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('signing in with a passkey records it on the new session', async () => {
    const me = await signIn();
    const { key } = await register(me.cookie, 'Laptop');
    const other = await register(me.cookie, 'Phone');
    const res = await login(key);
    expect(res.status, await res.clone().text()).toBe(200);
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    expect(((await (await list(cookie)).json()) as Listed).passkeys.map((p) => [p.name, p.current])).toEqual([['Laptop', true], ['Phone', false]]);
    expect((await env.DB.prepare('SELECT lastUsedAt FROM passkeys WHERE id = ?').bind(key.credentialId).first<{ lastUsedAt: number | null }>())!.lastUsedAt).not.toBeNull();
    // And the other passkey signs in as itself.
    const viaOther = (await login(other.key)).headers.get('set-cookie')!.split(';')[0];
    expect(((await (await list(viaOther)).json()) as Listed).passkeys.map((p) => [p.name, p.current])).toEqual([['Laptop', false], ['Phone', true]]);
  });
});

describe('names cannot hide characters', () => {
  const hidden = ['\u0007', 'a\u0000b', 'a\nb', 'tab\there', '\u202E', 'evil\u202Efdp.exe', '\u202A', '\u202D', '\u2066x', 'x\u2069', '\u200B', 'a\u200Cb', 'a\u200Eb', 'a\u200Fb', 'a\u061Cb', '\u200E', 'a\u2060b', 'na\uFEFFme', '\u3164', 'a\u3164b', 'a\u115Fb', 'a\u1160b', 'a\uFFA0b', '\u2800', 'a\u2800b', 'a\u00ADb', 'a\u{E0041}b', 'a\u{E0001}b', 'a\u180Eb', 'a\u2063b'];
  const fine = ['Miles 👨\u200D💻', '👩\u200D👩\u200D👧', 'Zoë', '日本語の名前', 'Miles 🚀', 'O’Brien-Smith', 'Jean–Luc'];

  it('refuses control, bidi and zero-width characters in profile names, and accepts ordinary text', async () => {
    const me = await signIn();
    for (const name of hidden) {
      const res = await patch('/api/me', { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid' });
    }
    expect(((await (await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: me.cookie } })).json()) as { user: { name: string } }).user.name).toBe(me.user.name);
    for (const name of fine) expect((await patch('/api/me', { name }, { Cookie: me.cookie })).status, name).toBe(200);
  });

  it('refuses them in passkey names too', async () => {
    const me = await signIn();
    const id = await addPasskey(me.user.id, 'Old');
    for (const name of hidden) {
      const res = await patch(`/api/me/passkeys/${id}`, { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys[0].name).toBe('Old');
    for (const name of fine) expect((await patch(`/api/me/passkeys/${id}`, { name }, { Cookie: me.cookie })).status, name).toBe(200);
  });

  it('refuses them in the name given when registering a passkey', async () => {
    const me = await signIn();
    const ip = { 'CF-Connecting-IP': '10.9.9.9' };
    for (const name of ['evil\u202Efdp', 'a\u3164b', 'a\u2800b', 'a\u00ADb', 'a\u{E0041}b', 'a\u115Fb']) {
      const key = await virtualAuthenticator();
      const options = await post('/api/auth/passkey/register/options', {}, { Cookie: me.cookie, ...ip });
      const chal = ((await options.json()) as { challenge: string }).challenge;
      const res = await post(
        '/api/auth/passkey/register/verify',
        { response: await key.register(chal), name },
        { Cookie: `${me.cookie}; ${options.headers.get('set-cookie')!.split(';')[0]}`, ...ip },
      );
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys).toHaveLength(0);
  });
});

describe('names need a visible character', () => {
  const blank = ['\u200D', '\u200D\u200D\u200D', '\u200D \u200D', ' \u200D ', '\u200D\u00A0\u200D\u2003'];

  it('refuses a profile name made only of whitespace and ZWJs with the empty-name message', async () => {
    const me = await signIn();
    const empty = (await (await patch('/api/me', { name: '' }, { Cookie: me.cookie })).json()) as { error: string; message: string };
    for (const name of blank) {
      const res = await patch('/api/me', { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toEqual(empty);
    }
    expect((await patch('/api/me', { name: '\u200D👨\u200D💻' }, { Cookie: me.cookie })).status).toBe(200);
  });

  it('refuses a passkey name made only of whitespace and ZWJs with the empty-name message', async () => {
    const me = await signIn();
    const id = await addPasskey(me.user.id, 'Old');
    const empty = (await (await patch(`/api/me/passkeys/${id}`, { name: '' }, { Cookie: me.cookie })).json()) as { error: string; message: string };
    for (const name of blank) {
      const res = await patch(`/api/me/passkeys/${id}`, { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toEqual(empty);
    }
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys[0].name).toBe('Old');
  });

  // Combining marks, variation selectors and the grapheme joiner show nothing on their own.
  const marksOnly = ['\uFE0F', '\u034F', '\u0301\u0308', ' \u0301\u0327 ', '\uFE0F\u200D\u0301'];

  it('refuses a profile name with no letter, number, symbol or punctuation mark, with the empty-name message', async () => {
    const me = await signIn();
    const empty = (await (await patch('/api/me', { name: '' }, { Cookie: me.cookie })).json()) as { error: string; message: string };
    for (const name of marksOnly) {
      const res = await patch('/api/me', { name }, { Cookie: me.cookie });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toEqual(empty);
    }
    for (const name of ['Miles 👨\u200D💻', 'Zoë', 'Zoe\u0308', '❤\uFE0F', '.']) expect((await patch('/api/me', { name }, { Cookie: me.cookie })).status, name).toBe(200);
  });

  it('refuses such a passkey name too', async () => {
    const me = await signIn();
    const id = await addPasskey(me.user.id, 'Old');
    for (const name of marksOnly) expect((await patch(`/api/me/passkeys/${id}`, { name }, { Cookie: me.cookie })).status, JSON.stringify(name)).toBe(400);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys[0].name).toBe('Old');
    for (const name of ['Miles 👨\u200D💻', 'Zoë']) expect((await patch(`/api/me/passkeys/${id}`, { name }, { Cookie: me.cookie })).status, name).toBe(200);
  });

  it('refuses such a name when registering a passkey, but an empty one still falls back to the device name', async () => {
    const me = await signIn();
    const ip = { 'CF-Connecting-IP': '10.8.8.8' };
    async function attempt(name: string) {
      const key = await virtualAuthenticator();
      const options = await post('/api/auth/passkey/register/options', {}, { Cookie: me.cookie, ...ip });
      const chal = ((await options.json()) as { challenge: string }).challenge;
      return post(
        '/api/auth/passkey/register/verify',
        { response: await key.register(chal), name },
        { Cookie: `${me.cookie}; ${options.headers.get('set-cookie')!.split(';')[0]}`, ...ip },
      );
    }
    for (const name of [...blank, '\uFE0F', '\u034F']) expect((await attempt(name)).status, JSON.stringify(name)).toBe(400);
    expect(((await (await list(me.cookie)).json()) as Listed).passkeys).toHaveLength(0);
    expect((await attempt('')).status).toBe(200);
  });
});

