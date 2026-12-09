import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import type { SocketAttachment } from '../shared/protocol';
import { SCHEMA_VERSION } from '../shared/schema-version';
import { createSession } from '../worker/auth/session';
import { sha256Hex } from '../worker/http';
import { SEES_ALL, OWNER, ORIGIN, actor, connectDo, del, post, signIn, wrapSocket } from './helpers';

// FM-59..61, FM-63: a socket is authorized by its session row, not only by the expiry it connected with.

const projectMutation = () => ({
  t: 'mutate',
  mid: newId(),
  name: 'project.create',
  args: { id: newId(), name: 'Seating', key: `K${newId().slice(-6).toUpperCase()}`, statusIds: DEFAULT_STATUSES.map(() => newId()) },
});

/** A signed-in person whose workspace is initialised, plus helpers for extra sessions with sockets. */
async function setup() {
  const me = await signIn();
  const ws = me.workspaces[0];
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
  await stub.init(ws);
  const userActor = { kind: 'user' as const, id: me.user.id, name: me.user.name };
  /** A session row plus a ready socket for it. `checkedAt: 0` makes the socket due for a recheck at once. */
  async function socketFor(overrides: Partial<SocketAttachment> = {}, passkeyId: string | null = null) {
    const cookie = (await createSession(env, me.user.id, null, passkeyId)).split(';')[0];
    const sessionId = await sha256Hex(cookie.split('=')[1]);
    const socket = await connectDo(stub, { actor: userActor, sessionId, ...overrides });
    socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');
    // The hello was this socket's first message, so it was already rechecked; put it back to its starting point.
    await setCheckedAt(sessionId, overrides.checkedAt ?? 0);
    return { cookie, sessionId, socket };
  }
  const setCheckedAt = (sessionId: string, checkedAt: number | undefined) =>
    runInDurableObject(stub, (_i, state) => {
      for (const ws of state.getWebSockets(`session:${sessionId}`)) {
        const { checkedAt: _old, ...rest } = ws.deserializeAttachment() as SocketAttachment;
        ws.serializeAttachment(checkedAt === undefined ? rest : { ...rest, checkedAt });
      }
    });
  const dropSession = (sessionId: string) => env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId).run();
  const checkedAts = () =>
    runInDurableObject(stub, (_i, state) => state.getWebSockets().map((w) => (w.deserializeAttachment() as SocketAttachment & { checkedAt?: number }).checkedAt));
  return { me, ws, stub, socketFor, dropSession, checkedAts, setCheckedAt };
}

describe('socket session revalidation', () => {
  it('FM-59: a stale socket whose session row is gone is closed 4401 on its next message, and the mutation is not applied', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor();
    await t.dropSession(sessionId); // no closeSession call: nothing told the Durable Object
    const before = await t.stub.currentSeq();
    socket.send(projectMutation());
    expect(await socket.closed()).toBe(4401);
    expect(await t.stub.currentSeq()).toBe(before);
    expect(socket.count('ack')).toBe(0);
  });

  it('FM-59: an expired session row is refused the same way', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor();
    await env.DB.prepare('UPDATE sessions SET expiresAt = ? WHERE id = ?').bind(Date.now() - 1, sessionId).run();
    socket.send(projectMutation());
    expect(await socket.closed()).toBe(4401);
  });

  it('FM-59: a valid session past the recheck window keeps working, its checkedAt advances and it takes the row’s later expiry', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor({ sessionExpiresAt: Date.now() + 60_000 });
    expect(await t.checkedAts()).toEqual([0]);
    await env.DB.prepare('UPDATE sessions SET expiresAt = ? WHERE id = ?').bind(Date.now() + 90 * 86_400_000, sessionId).run();
    const m = projectMutation();
    const started = Date.now();
    socket.send(m);
    expect(await socket.next('ack')).toMatchObject({ mid: m.mid });
    const [checkedAt] = await t.checkedAts();
    expect(checkedAt).toBeGreaterThanOrEqual(started);
    const attachment = await runInDurableObject(t.stub, (_i, state) => state.getWebSockets()[0].deserializeAttachment() as SocketAttachment);
    expect(attachment.sessionExpiresAt).toBeGreaterThan(Date.now() + 80 * 86_400_000);
  });

  it('FM-59: inside the recheck window the session row is not consulted', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor({ checkedAt: Date.now() });
    await t.dropSession(sessionId);
    const m = projectMutation();
    socket.send(m);
    expect(await socket.next('ack')).toMatchObject({ mid: m.mid });
  });

  it('FM-59: a socket from before checkedAt existed is treated as never checked', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor();
    await t.setCheckedAt(sessionId, undefined);
    expect(await t.checkedAts()).toEqual([undefined]);
    await t.dropSession(sessionId);
    socket.send(projectMutation());
    expect(await socket.closed()).toBe(4401);
  });

  it('FM-59: if the session lookup itself fails the socket is closed 4401, not left open', async () => {
    const t = await setup();
    const { socket } = await t.socketFor();
    const before = await t.stub.currentSeq();
    await runInDurableObject(t.stub, (instance) => {
      (instance as unknown as { env: unknown }).env = { ...(instance as unknown as { env: object }).env, DB: { prepare: () => { throw new Error('D1 unavailable'); } } };
    });
    socket.send(projectMutation());
    expect(await socket.closed()).toBe(4401);
    expect(await t.stub.currentSeq()).toBe(before);
  });

  it('FM-60: a broadcast closes a stale socket whose session is gone, and a valid stale one gets it after its recheck and stays open', async () => {
    const t = await setup();
    const gone = await t.socketFor();
    const fine = await t.socketFor();
    await t.dropSession(gone.sessionId);
    const r = await t.stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    expect(await gone.socket.closed()).toBe(4401);
    expect((await fine.socket.next('changes')).changes.length).toBeGreaterThan(0);
    expect(fine.socket.count('ack')).toBe(0);
    // The valid socket was rechecked and still works.
    fine.socket.send(projectMutation());
    await fine.socket.next('ack');
  });

  it('FM-60: sign-out whose closeSession fails still ends the socket at the next broadcast', async () => {
    const t = await setup();
    const { cookie, socket } = await t.socketFor();
    const get = vi.spyOn(env.WORKSPACE, 'get').mockImplementation(
      () => ({ closeSession: () => Promise.reject(new Error('Durable Object unavailable')) }) as never,
    );
    try {
      expect((await post('/api/auth/signout', {}, { Cookie: cookie })).status).toBe(200);
    } finally {
      get.mockRestore();
    }
    const r = await t.stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    expect(await socket.closed()).toBe(4401);
  });

  it('FM-60: a stale socket whose session was deleted (closeSession failed) is not sent the next broadcast before its recheck closes it', async () => {
    const t = await setup();
    const { cookie, socket } = await t.socketFor();
    const changesBefore = socket.count('changes');
    const get = vi.spyOn(env.WORKSPACE, 'get').mockImplementation(
      () => ({ closeSession: () => Promise.reject(new Error('Durable Object unavailable')) }) as never,
    );
    try {
      expect((await post('/api/auth/signout', {}, { Cookie: cookie })).status).toBe(200);
    } finally {
      get.mockRestore();
    }
    const r = await t.stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    expect(await socket.closed()).toBe(4401);
    expect(socket.count('changes')).toBe(changesBefore);
  });

  it('FM-60: broadcasts held behind a stale socket’s recheck reach it in seq order, and an ack never precedes its own changes', async () => {
    const t = await setup();
    const { socket } = await t.socketFor();
    while (socket.count('changes')) await socket.next('changes'); // the hello's catch-up
    const sender = await t.socketFor({ checkedAt: Date.now() });
    const restore = await slowFirstLookup(t.stub, 150);
    try {
      // Two broadcasts while the stale socket's lookup is out, the first of which starts it.
      const first = await t.stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL);
      const second = await t.stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL);
      expect(first.ok && second.ok).toBe(true);
      // Then the stale socket sends a mutation of its own, which waits behind the held broadcasts.
      const m = projectMutation();
      socket.send(m);
      const seqs: number[] = [];
      for (let i = 0; i < 3; i++) seqs.push((await socket.next('changes', 4000)).seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      const ack = await socket.next('ack', 4000);
      expect(ack.mid).toBe(m.mid);
      expect(ack.seq).toBe(seqs[2]);
      // The fresh socket was never held.
      expect(sender.socket.count('changes')).toBeGreaterThanOrEqual(3);
    } finally {
      await restore();
    }
  });

  it('FM-61: removing a passkey whose closeSession fails still kills the stolen device’s socket on its next message', async () => {
    const t = await setup();
    const lost = `pk-${newId()}`;
    for (const [id, createdAt] of [[lost, 1], [`pk-${newId()}`, 2]] as const) {
      await env.DB.prepare('INSERT INTO passkeys (id, userId, publicKey, counter, transports, name, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(id, t.me.user.id, 'AAAA', 0, '[]', 'Key', createdAt)
        .run();
    }
    const stolen = await t.socketFor({}, lost);
    const current = (await createSession(env, t.me.user.id, null, lost)).split(';')[0];
    const get = vi.spyOn(env.WORKSPACE, 'get').mockImplementation(
      () => ({ closeSession: () => Promise.reject(new Error('Durable Object unavailable')) }) as never,
    );
    try {
      expect((await del(`/api/me/passkeys/${lost}`, { Cookie: current })).status).toBe(200);
      expect(get).toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
    const before = await t.stub.currentSeq();
    stolen.socket.send(projectMutation());
    expect(await stolen.socket.closed()).toBe(4401);
    expect(await t.stub.currentSeq()).toBe(before);
    expect((await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: stolen.cookie } })).status).toBe(401);
  });

  it('FM-61: after a D1 error closes the socket with 4401, the same cookie reconnects through the sync route and works', async () => {
    const t = await setup();
    const cookie = (await createSession(env, t.me.user.id, null)).split(';')[0];
    const open = async () => {
      const res = await SELF.fetch(`${ORIGIN}/api/w/${t.ws.slug}/sync`, { headers: { Upgrade: 'websocket', Origin: ORIGIN, Cookie: cookie } });
      expect(res.status).toBe(101);
      const socket = wrapSocket(res.webSocket!);
      socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
      await socket.next('ready');
      return socket;
    };
    const first = await open();
    const sessionId = await sha256Hex(cookie.split('=')[1]);
    await t.setCheckedAt(sessionId, 0);
    const restore = await breakLookups(t.stub);
    first.send(projectMutation());
    expect(await first.closed()).toBe(4401);
    await restore();
    const second = await open();
    const m = projectMutation();
    second.send(m);
    expect(await second.next('ack')).toMatchObject({ mid: m.mid });
  });
});

/**
 * Replaces the Durable Object's D1 binding. `delayFirstMs` slows only the first lookup (before it queries); `fail` makes
 * every lookup throw; `holdFirstResult` lets the first lookup query D1, then holds its result until `release()`
 * (`fetched()` says when it has queried). Returns a restore, plus the hold's controls.
 */
async function patchLookups(stub: ReturnType<typeof env.WORKSPACE.get>, opts: { delayFirstMs?: number; fail?: boolean; holdFirstResult?: boolean }) {
  const holder = { original: undefined as unknown, fetched: false, released: false };
  await runInDurableObject(stub, (instance) => {
    const inst = instance as unknown as { env: { DB: { prepare(sql: string): { bind(...a: unknown[]): { first<T>(): Promise<T | null> } } } } };
    const original = inst.env;
    holder.original = original;
    let calls = 0;
    const DB = {
      prepare(sql: string) {
        const mine = ++calls;
        if (opts.fail) throw new Error('D1 unavailable');
        const stmt = original.DB.prepare(sql);
        return {
          bind: (...a: unknown[]) => {
            const bound = stmt.bind(...a);
            return {
              first: async <T,>() => {
                if (mine === 1 && opts.delayFirstMs) await new Promise((r) => setTimeout(r, opts.delayFirstMs));
                const result = await bound.first<T>();
                if (mine === 1 && opts.holdFirstResult) {
                  holder.fetched = true;
                  const deadline = Date.now() + 5000;
                  while (!holder.released && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
                }
                return result;
              },
            };
          },
        };
      },
    };
    inst.env = new Proxy(original, { get: (target, key) => (key === 'DB' ? DB : (target as never)[key as never]) }) as never;
  });
  const restore = async () => {
    holder.released = true;
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: unknown }).env = holder.original;
    });
  };
  return Object.assign(restore, {
    fetched: () => holder.fetched,
    release: () => {
      holder.released = true;
    },
  });
}
const breakLookups = (stub: ReturnType<typeof env.WORKSPACE.get>) => patchLookups(stub, { fail: true });
const slowFirstLookup = (stub: ReturnType<typeof env.WORKSPACE.get>, ms: number) => patchLookups(stub, { delayFirstMs: ms });

describe('socket message order under a pending session lookup', () => {
  it('FM-63: a burst from a stale socket applies in the order sent, even when the first lookup is the slowest', async () => {
    const t = await setup();
    const { socket } = await t.socketFor();
    const restore = await slowFirstLookup(t.stub, 120);
    try {
      const id = newId();
      const create = { t: 'mutate', mid: newId(), name: 'project.create', args: { id, name: 'Seating', key: 'ORDER', statusIds: DEFAULT_STATUSES.map(() => newId()) } };
      const first = { t: 'mutate', mid: newId(), name: 'project.update', args: { id, name: 'First' } };
      const second = { t: 'mutate', mid: newId(), name: 'project.update', args: { id, name: 'Second' } };
      for (const m of [create, first, second]) socket.send(m); // none awaited
      const acks = [await socket.next('ack', 4000), await socket.next('ack', 4000), await socket.next('ack', 4000)];
      expect(acks.map((a) => a.mid)).toEqual([create.mid, first.mid, second.mid]);
      expect(acks[0].seq).toBeLessThan(acks[1].seq);
      expect(acks[1].seq).toBeLessThan(acks[2].seq);
      expect(socket.count('reject')).toBe(0);
      const name = await runInDurableObject(t.stub, (_i, state) => state.storage.sql.exec<{ name: string }>('SELECT name FROM projects WHERE id = ?', id).one().name);
      expect(name).toBe('Second');
    } finally {
      await restore();
    }
  });

  it('FM-63: a hello sent while a lookup is pending keeps the socket ready, and a mutation right behind it is applied', async () => {
    const t = await setup();
    const cookie = (await createSession(env, t.me.user.id, null)).split(';')[0];
    const sessionId = await sha256Hex(cookie.split('=')[1]);
    const userActor = { kind: 'user' as const, id: t.me.user.id, name: t.me.user.name };
    const socket = await connectDo(t.stub, { actor: userActor, sessionId, checkedAt: 0 });
    const restore = await slowFirstLookup(t.stub, 120);
    try {
      const m = projectMutation();
      socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
      socket.send(m); // right behind the hello, before its lookup returns
      await socket.next('ready', 4000);
      expect(await socket.next('ack', 4000)).toMatchObject({ mid: m.mid });
      expect(socket.count('reject')).toBe(0);
      const attachment = await runInDurableObject(t.stub, (_i, state) => state.getWebSockets(`session:${sessionId}`)[0].deserializeAttachment() as SocketAttachment);
      expect(attachment.ready).toBe(true);
    } finally {
      await restore();
    }
  });

  it('FM-63: a message that arrives during a broadcast’s lookup waits for it, and a revoked session gets nothing applied', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor();
    const restore = await slowFirstLookup(t.stub, 120);
    try {
      await t.dropSession(sessionId);
      const r = await t.stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL); // starts the lookup
      expect(r.ok).toBe(true);
      const before = await t.stub.currentSeq();
      socket.send(projectMutation()); // lands while that lookup is pending
      expect(await socket.closed()).toBe(4401);
      expect(await t.stub.currentSeq()).toBe(before);
    } finally {
      await restore();
    }
  });

  it('FM-63: a message whose handling throws is logged and rejected, and does not stop the ones behind it', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor({ checkedAt: Date.now() });
    /** The next apply throws (once), so that message's handling fails. */
    const failNextApply = () =>
      runInDurableObject(t.stub, (instance) => {
        const inst = instance as unknown as { apply: (...a: unknown[]) => unknown };
        const original = inst.apply;
        inst.apply = function () {
          inst.apply = original;
          throw new Error('apply blew up');
        };
      });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await failNextApply();
      const doomed = projectMutation();
      const m = projectMutation();
      const before = await t.stub.currentSeq();
      socket.send(doomed);
      socket.send(m);
      // The client is told, in the reject shape it already handles, rather than left waiting.
      expect(await socket.next('reject')).toEqual({ t: 'reject', mid: doomed.mid, code: 'internal', message: expect.any(String) });
      expect(await socket.next('ack')).toMatchObject({ mid: m.mid });
      expect(await t.stub.currentSeq()).toBeGreaterThan(before);
      expect(socket.count('ack')).toBe(0); // no ack for the doomed one
      const applied = await runInDurableObject(t.stub, (_i, state) =>
        state.storage.sql.exec<{ mid: string }>('SELECT DISTINCT mid FROM changes WHERE mid IN (?, ?)', doomed.mid, m.mid).toArray().map((r) => r.mid),
      );
      expect(applied).toEqual([m.mid]);
      expect(errors).toHaveBeenCalledWith('Slate: socket message failed', expect.stringContaining('apply blew up'));
      // The handler's promise settles: there is no rejection left for the runtime to report as an uncaught exception.
      await failNextApply();
      const third = projectMutation();
      const settled = await runInDurableObject(t.stub, (instance, state) => {
        const [server] = state.getWebSockets(`session:${sessionId}`);
        return instance.webSocketMessage(server, JSON.stringify(third)).then(
          () => 'resolved',
          (e: unknown) => `rejected: ${String(e)}`,
        );
      });
      expect(settled).toBe('resolved');
      expect(await socket.next('reject')).toMatchObject({ mid: third.mid, code: 'internal' });
    } finally {
      errors.mockRestore();
      await runInDurableObject(t.stub, (instance) => {
        delete (instance as unknown as { apply?: unknown }).apply; // back to the prototype's
      });
    }
  });
});

describe('a socket the server has closed applies nothing', () => {
  it('FM-63: messages queued behind a lookup that returns the row after the session was deleted and closed are not applied', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor(); // stale: the first message looks the session up
    const restore = await patchLookups(t.stub, { holdFirstResult: true });
    // The server end, kept so its queue and attachment can be read after it has closed and left getWebSockets().
    const server = await runInDurableObject(t.stub, (_i, state) => state.getWebSockets(`session:${sessionId}`)[0]);
    try {
      const before = await t.stub.currentSeq();
      socket.send(projectMutation()); // M1: its lookup reads the row, then is held
      socket.send(projectMutation()); // M2: queued behind M1
      await vi.waitFor(() => expect(restore.fetched()).toBe(true), { timeout: 4000 });
      // The owner removes the passkey: the row goes and closeSession closes the socket, while M1's lookup holds the old row.
      await t.dropSession(sessionId);
      await t.stub.closeSession(sessionId);
      restore.release();
      // Wait for the socket's queue (M1, then M2, and anything either enqueued meanwhile, such as a held send) to
      // finish, rather than for a fixed time: await the tail until it stops changing.
      const attachment = await runInDurableObject(t.stub, async (instance) => {
        const chains = (instance as unknown as { chains: WeakMap<WebSocket, Promise<unknown>> }).chains;
        let tail: Promise<unknown> | undefined;
        do {
          tail = chains.get(server);
          await tail;
        } while (chains.get(server) !== tail);
        return server.deserializeAttachment() as SocketAttachment;
      });
      expect(await t.stub.currentSeq()).toBe(before);
      expect(attachment).toMatchObject({ checkedAt: 0, closed: true });
      expect(await socket.closed()).toBe(4401);
      expect(socket.count('ack')).toBe(0);
    } finally {
      await restore();
    }
  });

  it('FM-63: after closeSession, a message delivered to that socket is not applied', async () => {
    const t = await setup();
    const { sessionId } = await t.socketFor({ checkedAt: Date.now() }); // fresh: no lookup would be made
    const before = await t.stub.currentSeq();
    // One turn inside the Durable Object: close the session, then deliver a message to the closed socket, as the
    // runtime can when it was already in flight.
    const outcome = await runInDurableObject(t.stub, async (instance, state) => {
      const [server] = state.getWebSockets(`session:${sessionId}`);
      instance.closeSession(sessionId);
      const attachment = server.deserializeAttachment() as SocketAttachment;
      try {
        await instance.webSocketMessage(server, JSON.stringify(projectMutation()));
        return { attachment, handled: 'ok' };
      } catch (e) {
        return { attachment, handled: `threw: ${String(e)}` };
      }
    });
    expect(await t.stub.currentSeq()).toBe(before);
    expect(outcome.handled).toBe('ok');
    expect(outcome.attachment).toMatchObject({ checkedAt: 0, closed: true });
  });
  it('FM-63: a socket the client closed applies nothing, though its attachment is fresh and not marked closed', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor({ checkedAt: Date.now() }); // fresh: the fast path would trust it
    const server = await runInDurableObject(t.stub, (_i, state) => state.getWebSockets(`session:${sessionId}`)[0]);
    socket.close(1000);
    await vi.waitFor(async () => expect(await runInDurableObject(t.stub, () => server.readyState)).not.toBe(WebSocket.OPEN), { timeout: 2000 });
    const before = await t.stub.currentSeq();
    const outcome = await runInDurableObject(t.stub, async (instance) => {
      const attachment = server.deserializeAttachment() as SocketAttachment;
      await instance.webSocketMessage(server, JSON.stringify(projectMutation()));
      return attachment;
    });
    expect(outcome.closed).toBeUndefined();
    expect(outcome.checkedAt).toBeGreaterThan(Date.now() - 60_000);
    expect(await t.stub.currentSeq()).toBe(before);
  });
});

describe('checkedAt cannot be set into the future', () => {
  it('FM-59: a future checkedAt at connect is stored as now', async () => {
    const t = await setup();
    const cookie = (await createSession(env, t.me.user.id, null)).split(';')[0];
    const id = await sha256Hex(cookie.split('=')[1]);
    const connecting = Date.now();
    await connectDo(t.stub, { actor: { kind: 'user', id: t.me.user.id, name: t.me.user.name }, sessionId: id, checkedAt: Date.now() + 3_600_000 });
    const connected = Date.now();
    const stored = await runInDurableObject(t.stub, (_i, state) => (state.getWebSockets(`session:${id}`)[0].deserializeAttachment() as SocketAttachment).checkedAt!);
    expect(stored).toBeGreaterThanOrEqual(connecting);
    expect(stored).toBeLessThanOrEqual(connected);
  });

  it('FM-59: a future checkedAt already in an attachment does not skip the recheck', async () => {
    const t = await setup();
    const { sessionId, socket } = await t.socketFor({ checkedAt: Date.now() + 3_600_000 });
    await t.dropSession(sessionId);
    const before = await t.stub.currentSeq();
    socket.send(projectMutation());
    expect(await socket.closed()).toBe(4401);
    expect(await t.stub.currentSeq()).toBe(before);
  });
});

describe('FM-134: the recheck reads a role across the admin line', () => {
  const RESET = { t: 'reset', reason: 'access' };
  const demote = (t: Awaited<ReturnType<typeof setup>>) =>
    env.DB.prepare("UPDATE memberships SET role = 'member' WHERE userId = ? AND workspaceId = ?").bind(t.me.user.id, t.ws.id).run();
  const quiet = () => new Promise((r) => setTimeout(r, 200));

  it("a held broadcast built for the old role is dropped; the ready socket gets reset (access) instead", async () => {
    const t = await setup();
    const secret = newId();
    const made = await t.stub.mutate({ mid: newId(), name: 'project.create', args: { id: secret, name: 'Secret', key: 'SECRET', visibility: 'restricted', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, actor, OWNER, SEES_ALL);
    expect(made.ok).toBe(true);
    const { socket } = await t.socketFor(); // ready as owner, due a recheck
    const caughtUp = socket.count('changes'); // its hello from 0
    await demote(t);
    const r = await t.stub.mutate({ mid: newId(), name: 'project.update', args: { id: secret, name: 'Hush' } }, actor, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    expect(await socket.next('reset')).toEqual(RESET);
    await quiet();
    expect(socket.count('changes')).toBe(caughtUp);
    for (let i = 0; i < caughtUp; i++) await socket.next('changes');
    // A later broadcast reaches it filtered for a member: SECRET's change as a placeholder.
    await t.stub.mutate({ mid: newId(), name: 'project.update', args: { id: secret, name: 'Hushed' } }, actor, OWNER, SEES_ALL);
    expect((await socket.next('changes')).changes).toMatchObject([{ op: 'skip', entityId: '' }]);
  });

  it('a hello that the recheck reset is not answered; the next hello gets ready', async () => {
    const t = await setup();
    const { socket } = await t.socketFor();
    const caughtUp = socket.count('changes'); // its hello from 0
    await demote(t);
    const seq = await t.stub.currentSeq();
    socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
    expect(await socket.next('reset')).toEqual(RESET);
    await quiet();
    expect(socket.count('ready')).toBe(0);
    expect(socket.count('changes')).toBe(caughtUp);
    socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
    expect(await socket.next('ready')).toEqual({ t: 'ready', seq });
  });

  it("a socket that hasn't said hello yet, its replica at the current seq: its first hello is answered with reset (access)", async () => {
    const t = await setup();
    const cookie = (await createSession(env, t.me.user.id, null, null)).split(';')[0];
    const sessionId = await sha256Hex(cookie.split('=')[1]);
    const socket = await connectDo(t.stub, { actor: { kind: 'user', id: t.me.user.id, name: t.me.user.name }, sessionId, checkedAt: 0 });
    await demote(t);
    const seq = await t.stub.currentSeq();
    socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
    expect(await socket.next('reset')).toEqual(RESET);
    expect(socket.count('ready')).toBe(0);
    // After refetching, its hello from the same seq goes through.
    socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
    expect(await socket.next('ready')).toEqual({ t: 'ready', seq });
  });
});
