import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STATUSES } from '../../shared/defaults';
import { newId } from '../../shared/ids';
import { MemoryStore } from '../../shared/memory-store';
import { SCHEMA_VERSION } from '../../shared/schema-version';
import type { Actor } from '../../shared/tx';
import type { Persist } from './persist';
import { SyncClient, type SyncClientOptions } from './client';
import { Replica } from './replica';

/*
 * Harness for SyncClient under the node test environment (no DOM). Tasks that extend these tests reuse it:
 *
 *   makeClient(overrides?)     a SyncClient on a real Replica loaded with an empty snapshot, persist: null. Overrides
 *                              replace SyncClientOptions fields (onRejected, onSignedOut, ...).
 *   sockets                    every FakeWebSocket the client has made, in order. `sockets[i].open()` completes the
 *                              handshake, `.message(obj)` delivers a server frame (JSON-encoded), `.drop(code = 1006)` is a
 *                              server-side drop (fires onclose; `close()` is the client's own, as on a real WebSocket). `.sent` holds the parsed client frames, `.closedByClient`
 *                              the {code, reason} of a client close(), and `live(sockets)` the ones not yet closed.
 *   fetchLog, holdFetch(path)  every fetch URL; holdFetch makes the next fetch of a path wait and returns
 *                              { resolve(status), reject(err) }; a held fetch rejects when its `signal` aborts. Unheld fetches answer 200 ('/snapshot' with a snapshot; a held '/snapshot' resolves with one too).
 *   fire(type)                 dispatches a window event ('online', 'offline', 'pagehide', ...) to registered listeners.
 *   listenerCount(type)        how many listeners the client has registered for it.
 *   flush(ms = 0)              advances fake timers by ms and lets pending promise continuations run.
 *   storage                    the stubbed localStorage's contents (a Map), reset per test.
 *   fakePersist()              a Persist stand-in recording saveReplica and destroy; the rest answers empty. Pass its
 *                              `persist` to makeClient({ persist }).
 *   tabs mock                  claimTab resolves { tabId: 'tab-N', release } (N counts up); claimTabHold() makes the next
 *                              claimTab wait and returns { resolve() }.
 */

type Listener = (e?: unknown) => void;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: unknown[] = [];
  closedByClient: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string): void {
    this.closedByClient = { code, reason };
    this.readyState = FakeWebSocket.CLOSED;
  }

  // Test helpers: the server side of the socket.
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  message(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  /** A server-side drop (or a refused upgrade): 1006 by default. */
  drop(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

class FakeBroadcastChannel {
  onmessage: (() => void) | null = null;
  constructor(readonly name: string) {}
  postMessage(): void {}
  close(): void {}
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---- tabs mock -------------------------------------------------------------------------------------------------------

const tabsMock = vi.hoisted(() => ({
  counter: 0,
  held: [] as Array<{ resolve(): void; promise: Promise<void> }>,
}));

vi.mock('./tabs', () => ({
  claimTab: async () => {
    const gate = tabsMock.held.shift();
    if (gate) await gate.promise;
    return { tabId: `tab-${++tabsMock.counter}`, release: () => {} };
  },
  holdsTab: async () => true,
  whenTabGone: async () => false,
}));

/** Makes the next claimTab() wait until `resolve()`. */
function claimTabHold(): { resolve(): void } {
  const d = deferred<void>();
  tabsMock.held.push({ resolve: () => d.resolve(), promise: d.promise });
  return { resolve: () => d.resolve() };
}

// ---- globals ---------------------------------------------------------------------------------------------------------

let sockets: FakeWebSocket[] = [];
let fetchLog: string[] = [];
let heldFetches = new Map<string, Array<Deferred<{ status: number; ok: boolean; json(): Promise<unknown> }>>>();
let listeners = new Map<string, Set<Listener>>();
let storage = new Map<string, string>();

const me: Actor = { kind: 'user', id: 'me', name: 'Miles' };

function snapshot() {
  return { schemaVersion: SCHEMA_VERSION, seq: 0, workspace: { id: 'w', name: 'W', slug: 'w' }, rows: new MemoryStore({ authoritative: true }).toRows() };
}

function respond(status: number, body: unknown = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

/** The next fetch of a URL ending in `path` waits; resolve it with a status (200 by default) or reject it (network failure). */
function holdFetch(path: string): { resolve(status?: number): void; reject(err?: unknown): void } {
  const d = deferred<{ status: number; ok: boolean; json(): Promise<unknown> }>();
  const queue = heldFetches.get(path) ?? [];
  queue.push(d);
  heldFetches.set(path, queue);
  return { resolve: (status = 200) => d.resolve(respond(status, path.endsWith('/snapshot') ? snapshot() : {})), reject: (err = new TypeError('network')) => d.reject(err) };
}

function fire(type: string, event?: unknown): void {
  for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
}
function listenerCount(type: string): number {
  return listeners.get(type)?.size ?? 0;
}

async function flush(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

const live = (all: FakeWebSocket[]) => all.filter((s) => s.readyState !== FakeWebSocket.CLOSED);

/** A Persist stand-in that records saves and destroy; the rest answers empty. */
function fakePersist() {
  const saveReplica = vi.fn(async () => {});
  const destroy = vi.fn(async () => {});
  const forgetWorkspace = vi.fn(async (_id: string) => {});
  const persist = {
    saveReplica,
    loadReplica: async () => undefined,
    loadPending: async () => [],
    pendingTabs: async () => [],
    putPending: async () => {},
    deletePending: async () => {},
    reassign: async () => [],
    destroy,
    forgetWorkspace,
  } as unknown as Persist;
  return { persist, saveReplica, destroy, forgetWorkspace };
}

function makeClient(overrides: Partial<SyncClientOptions> = {}): SyncClient {
  const replica = new Replica(me);
  replica.load(snapshot());
  return new SyncClient({
    slug: 'w',
    workspaceId: 'w',
    userId: 'me',
    replica,
    persist: null,
    onRejected: () => {},
    onSignedOut: () => {},
    onStaleBundle: () => {},
    onRemoved: () => {},
    onWorkspace: () => {},
    ...overrides,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  sockets = FakeWebSocket.instances;
  fetchLog = [];
  heldFetches = new Map();
  listeners = new Map();
  storage = new Map();
  tabsMock.counter = 0;
  tabsMock.held = [];
  vi.stubGlobal('window', {
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (id?: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
    setInterval: (...a: Parameters<typeof setInterval>) => setInterval(...a),
    clearInterval: (id?: Parameters<typeof clearInterval>[0]) => clearInterval(id),
  });
  vi.stubGlobal('addEventListener', (type: string, fn: Listener) => {
    const set = listeners.get(type) ?? new Set<Listener>();
    set.add(fn);
    listeners.set(type, set);
  });
  vi.stubGlobal('removeEventListener', (type: string, fn: Listener) => void listeners.get(type)?.delete(fn));
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('location', { protocol: 'https:', host: 'slate.test' });
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetchLog.push(url);
    const queue = [...heldFetches.entries()].find(([path]) => url.endsWith(path))?.[1];
    const held = queue?.shift();
    if (held) {
      // A held fetch honours its signal, as a real one does: aborting it rejects with the signal's reason.
      const signal = init?.signal;
      if (!signal) return held.promise;
      return Promise.race([held.promise, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))]);
    }
    return respond(200, url.endsWith('/snapshot') ? snapshot() : {});
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---- tests -----------------------------------------------------------------------------------------------------------

describe('one socket at a time (SLATE-4)', () => {
  it('FM-103: connect does nothing while a socket exists', async () => {
    const client = makeClient();
    await client.start();
    expect(sockets).toHaveLength(1);

    fire('online'); // the network "changed" while a socket is up
    (client as unknown as { connect(): void }).connect(); // and anything else that asks for a connection
    await flush(60_000);

    expect(sockets).toHaveLength(1);
    expect(live(sockets)).toHaveLength(1);
  });

  it('FM-103: connect clears a pending retry timer', async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();
    sockets[0].drop();
    await flush(); // session check answers; a retry is scheduled (500 ms)
    (client as unknown as { connect(): void }).connect(); // an earlier connect takes the slot
    expect(sockets).toHaveLength(2);
    await flush(60_000); // the old retry timer must not fire a third socket
    expect(sockets).toHaveLength(2);
  });

  it('FM-103: a session check begun before stop does nothing after resume', async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();

    const check = holdFetch('/api/me');
    sockets[0].drop(); // the socket closes; the session check is now pending
    await flush();

    client.stop();
    await client.resume(); // connects socket #2
    expect(sockets).toHaveLength(2);
    sockets[1].open();

    check.resolve(200); // the old check answers
    await flush(60_000);

    expect(sockets).toHaveLength(2);
    expect(sockets[0].readyState).toBe(FakeWebSocket.CLOSED);
    expect(sockets[1].readyState).toBe(FakeWebSocket.OPEN);
  });

  it('FM-103: a session check begun before stop does nothing while resume is still claiming its tab', async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();

    const check = holdFetch('/api/me');
    sockets[0].drop();
    await flush();

    client.stop();
    const gate = claimTabHold();
    const resumed = client.resume(); // not yet connected: waiting for the tab lock
    check.resolve(200); // the old check answers now: it must not schedule a reconnect of its own
    await flush(60_000);
    expect(sockets).toHaveLength(1);

    gate.resolve();
    await resumed;
    await flush(60_000);
    expect(sockets).toHaveLength(2);
    expect(live(sockets)).toHaveLength(1);
  });

  it('one socket after rapid stop/resume cycles', async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();

    const resumes: Promise<void>[] = [];
    for (let i = 0; i < 5; i++) {
      client.stop();
      resumes.push(client.resume());
    }
    await Promise.all(resumes);
    await flush(60_000);

    expect(live(sockets)).toHaveLength(1);
    expect(listenerCount('online')).toBe(1);
    expect(client.status).toBe('connecting');
  });
});

describe('dispose (SLATE-5)', () => {
  it('FM-104: resume after dispose does nothing', async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();

    client.dispose();
    expect(client.status).toBe('paused');
    await client.resume();
    await flush(60_000);

    expect(sockets).toHaveLength(1);
    expect(live(sockets)).toHaveLength(0);
    expect(client.status).toBe('paused');
    expect(listenerCount('online')).toBe(0);
  });

  it('a stop (not dispose) can still resume', async () => {
    const client = makeClient();
    await client.start();
    client.stop();
    await client.resume();
    expect(sockets).toHaveLength(2);
    expect(client.status).toBe('connecting');
  });
});

describe('diverged replica (SLATE-23)', () => {
  it('FM-106: a diverged batch refetches the snapshot and keeps pending edits', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient();
    await client.start();
    sockets[0].open();
    sockets[0].message({ t: 'ready' });
    await flush();
    expect(client.status).toBe('online');

    client.mutate('project.create', { id: newId(), name: 'Orbit', key: 'ORBIT', statusIds: DEFAULT_STATUSES.map(() => newId()) });
    const replica = (client as unknown as { o: { replica: Replica } }).o.replica;
    expect(replica.pending).toHaveLength(1);
    const pendingMid = replica.pending[0].mid;
    const sentBefore = sockets[0].sent.length;
    const snapshotsBefore = fetchLog.filter((u) => u.endsWith('/snapshot')).length; // start() loaded one

    sockets[0].message({
      t: 'changes',
      changes: [{ seq: 1, ts: 0, mid: null, actor: { kind: 'agent', id: 'claude', name: 'Claude' }, mutation: 'x', entityType: 'issues', entityId: newId(), op: 'update', diff: { title: ['a', 'b'] } }],
    });
    await flush();

    expect(fetchLog.filter((u) => u.endsWith('/snapshot'))).toHaveLength(snapshotsBefore + 1);
    expect(sockets[0].sent.slice(sentBefore)).toEqual([{ t: 'hello', seq: replica.seq, schemaVersion: replica.schemaVersion }]);
    expect(replica.pending.map((p) => p.mid)).toEqual([pendingMid]);
    expect(live(sockets)).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Slate sync: a change named a row this tab doesn't have; reloading the workspace", { entityType: 'issues', seq: 1 });

    // The server answers the fresh hello: the pending edit (rebased onto the new snapshot) goes again.
    const sentBeforeReady = sockets[0].sent.length;
    sockets[0].message({ t: 'ready' });
    await flush();
    expect(client.status).toBe('online');
    expect(sockets[0].sent.slice(sentBeforeReady)).toEqual([expect.objectContaining({ t: 'mutate', mid: pendingMid, name: 'project.create' })]);
    warn.mockRestore();
  });

  const divergingFrame = (seq: number) => ({
    t: 'changes',
    changes: [{ seq, ts: 0, mid: null, actor: { kind: 'agent', id: 'claude', name: 'Claude' }, mutation: 'x', entityType: 'issues', entityId: newId(), op: 'update', diff: { title: ['a', 'b'] } }],
  });
  const helloCount = (socket: FakeWebSocket) => socket.sent.filter((m) => (m as { t: string }).t === 'hello').length;
  const snapshotFetches = () => fetchLog.filter((u) => u.endsWith('/snapshot')).length;

  async function onlineClient(persist?: Persist) {
    const client = makeClient(persist ? { persist } : {});
    await client.start();
    sockets[0].open();
    sockets[0].message({ t: 'ready' });
    await flush(1000); // start()'s own snapshot save settles
    expect(client.status).toBe('online');
    return client;
  }

  it('FM-106: a failed refetch saves nothing, and the next connection refetches before going online', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { persist, saveReplica } = fakePersist();
    const client = await onlineClient(persist);
    const saves = saveReplica.mock.calls.length;
    const before = snapshotFetches();

    const snap = holdFetch('/snapshot');
    sockets[0].message(divergingFrame(1));
    await flush();
    snap.resolve(500);
    await flush(1000);

    expect(sockets[0].closedByClient).toEqual({ code: 4000, reason: 'reset_failed' });
    expect(saveReplica.mock.calls.length).toBe(saves); // the drifted copy is not persisted

    sockets[0].drop(4000); // the server sees the close
    await flush(5000); // session check, then backoff reconnect
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].message({ t: 'ready' });
    await flush(1000);

    expect(snapshotFetches()).toBe(before + 2); // the failed one, then the retry
    // The connect hello carried the drifted seq; the server had nothing to add, so its ready triggered the refetch and a fresh hello.
    expect(sockets[1].sent).toEqual([
      { t: 'hello', seq: 1, schemaVersion: SCHEMA_VERSION },
      { t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION },
    ]);
    expect(client.status).not.toBe('online');
    expect(saveReplica.mock.calls.length).toBe(saves + 1); // the fresh snapshot is saved

    sockets[1].message({ t: 'ready' }); // the server answers the hello
    await flush();
    expect(client.status).toBe('online');
    expect(snapshotFetches()).toBe(before + 2);
  });

  it('FM-106: a second diverging frame during an in-flight resync starts no second fetch', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await onlineClient();
    const before = snapshotFetches();
    const hellos = helloCount(sockets[0]);

    const snap = holdFetch('/snapshot');
    sockets[0].message(divergingFrame(1));
    await flush();
    sockets[0].message(divergingFrame(2));
    await flush();
    expect(snapshotFetches()).toBe(before + 1);

    snap.resolve();
    await flush();
    expect(snapshotFetches()).toBe(before + 1);
    expect(helloCount(sockets[0])).toBe(hellos + 1);
  });

  it('FM-106: stop during an in-flight resync means the late snapshot is not loaded or saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { persist, saveReplica } = fakePersist();
    const client = await onlineClient(persist);
    const replica = (client as unknown as { o: { replica: Replica } }).o.replica;
    const saves = saveReplica.mock.calls.length;
    const hellos = helloCount(sockets[0]);

    const snap = holdFetch('/snapshot');
    sockets[0].message({ t: 'changes', changes: [] }); // schedules a save (300 ms), still pending when stop() runs
    sockets[0].message(divergingFrame(1));
    await flush();
    client.stop(); // flushes the pending save at once: saveNow must refuse, the copy is marked drifted
    expect(saveReplica.mock.calls.length).toBe(saves);
    snap.resolve();
    await flush(1000);

    expect(replica.seq).toBe(1); // a loaded snapshot would have put it back to 0
    expect(helloCount(sockets[0])).toBe(hellos);
    expect(saveReplica.mock.calls.length).toBe(saves);
  });

  for (const frame of [{ t: 'ready' }, { t: 'reset', reason: 'schema' }]) {
    it(`FM-106: a resync begun before stop doesn't swallow the resumed socket's ${frame.t}`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const client = await onlineClient();
      const replica = (client as unknown as { o: { replica: Replica } }).o.replica;
      const before = snapshotFetches();

      const stale = holdFetch('/snapshot');
      sockets[0].message(divergingFrame(1));
      await flush();
      expect(snapshotFetches()).toBe(before + 1);

      client.stop(); // e.g. a sign-out that then fails
      await client.resume();
      expect(sockets).toHaveLength(2);
      sockets[1].open(); // the connect hello
      sockets[1].message(frame);
      await flush();

      expect(snapshotFetches()).toBe(before + 2); // not swallowed by the stale fetch's slot
      expect(helloCount(sockets[1])).toBe(2);
      expect(sockets[1].sent.at(-1)).toEqual({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
      sockets[1].message({ t: 'ready' });
      await flush();
      expect(client.status).toBe('online');

      stale.resolve(); // the stale fetch answers late: it loads, saves and sends nothing
      await flush(1000);
      expect(helloCount(sockets[1])).toBe(2);
      expect(replica.seq).toBe(0);
      expect(client.status).toBe('online');
    });
  }

  it('FM-106: a resync snapshot that takes more than 30 s fails like any other, and the next connection retries', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = await onlineClient();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const before = snapshotFetches();

    holdFetch('/snapshot'); // never answers
    sockets[0].message(divergingFrame(1));
    await flush();
    expect(timeout).toHaveBeenCalledWith(30_000);
    controller.abort(new DOMException('timed out', 'TimeoutError'));
    await flush();
    timeout.mockRestore();

    expect(sockets[0].closedByClient).toEqual({ code: 4000, reason: 'reset_failed' });
    sockets[0].drop(4000);
    await flush(5000);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].message({ t: 'ready' });
    await flush();
    expect(snapshotFetches()).toBe(before + 2);
    sockets[1].message({ t: 'ready' });
    await flush();
    expect(client.status).toBe('online');
  });
});

describe('sign-out pending (SLATE-6, SLATE-7)', () => {
  const MARK = 'slate:signout-pending';

  /** The server ends the session: the socket closes with 4401 and /api/me answers 401. */
  async function serverEndsSession(client: SyncClient) {
    const me = holdFetch('/api/me');
    sockets[0].drop(4401);
    await flush();
    me.resolve(401);
    await flush(3000);
    return client;
  }

  it('FM-105: a server-ended session wipes local data when sign-out was pending for this user', async () => {
    const { persist, destroy } = fakePersist();
    const signedOut = vi.fn();
    const client = makeClient({ persist, onSignedOut: signedOut });
    await client.start();
    sockets[0].open();
    storage.set(MARK, 'me'); // a sign-out on this device didn't learn whether it worked

    await serverEndsSession(client);

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(storage.has(MARK)).toBe(false);
    expect(client.status).toBe('signed_out');
    expect(client.persisted).toBeNull();
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(live(sockets)).toHaveLength(0);
  });

  it('without the mark it only stops', async () => {
    const { persist, destroy } = fakePersist();
    const signedOut = vi.fn();
    const client = makeClient({ persist, onSignedOut: signedOut });
    await client.start();
    sockets[0].open();

    await serverEndsSession(client);

    expect(destroy).not.toHaveBeenCalled();
    expect(client.status).toBe('signed_out');
    expect(client.persisted).toBe(persist);
    expect(signedOut).toHaveBeenCalledTimes(1);
  });

  it("a mark naming another user doesn't wipe this user's data, and stays", async () => {
    const { persist, destroy } = fakePersist();
    const client = makeClient({ persist });
    await client.start();
    sockets[0].open();
    storage.set(MARK, 'someone-else');

    await serverEndsSession(client);

    expect(destroy).not.toHaveBeenCalled();
    expect(storage.get(MARK)).toBe('someone-else');
    expect(client.status).toBe('signed_out');
  });

  it('FM-105: an edit after a failed sign-out clears the mark, so a later server-ended session keeps the data', async () => {
    const { persist, destroy } = fakePersist();
    const signedOut = vi.fn();
    const client = makeClient({ persist, onSignedOut: signedOut });
    await client.start();
    sockets[0].open();
    storage.set(MARK, 'me'); // "Couldn't sign out": the outcome is unknown

    client.mutate('project.create', { id: newId(), name: 'Orbit', key: 'ORBIT', statusIds: DEFAULT_STATUSES.map(() => newId()) });
    expect(storage.has(MARK)).toBe(false); // the person chose to keep working here

    await serverEndsSession(client);

    expect(destroy).not.toHaveBeenCalled();
    expect(client.persisted).toBe(persist);
    expect(client.status).toBe('signed_out');
    expect(signedOut).toHaveBeenCalledTimes(1);
    const replica = (client as unknown as { o: { replica: Replica } }).o.replica;
    expect(replica.pending).toHaveLength(1); // the unsent edit is kept for the next sign-in
  });

  it("an edit leaves another user's mark alone", async () => {
    const client = makeClient();
    await client.start();
    storage.set(MARK, 'someone-else');
    client.mutate('project.create', { id: newId(), name: 'Orbit', key: 'ORBIT', statusIds: DEFAULT_STATUSES.map(() => newId()) });
    expect(storage.get(MARK)).toBe('someone-else');
  });

  it('ready clears the mark for this user', async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();
    storage.set(MARK, 'me');
    sockets[0].message({ t: 'ready' });
    await flush();
    expect(client.status).toBe('online');
    expect(storage.has(MARK)).toBe(false);
  });

  it("ready leaves another user's mark alone", async () => {
    const client = makeClient();
    await client.start();
    sockets[0].open();
    storage.set(MARK, 'someone-else');
    sockets[0].message({ t: 'ready' });
    await flush();
    expect(storage.get(MARK)).toBe('someone-else');
  });
});

describe('losing a workspace (FM-116)', () => {
  it('FM-116: a 4403 close wipes this workspace and doesn\'t reconnect', async () => {
    const { persist, forgetWorkspace } = fakePersist();
    const onRemoved = vi.fn();
    const client = makeClient({ persist, onRemoved });
    await client.start();
    sockets[0].open();
    sockets[0].drop(4403);
    await flush(60_000);
    expect(forgetWorkspace).toHaveBeenCalledWith('w');
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    expect(fetchLog.filter((u) => u.endsWith('/api/me'))).toEqual([]);
    await client.resume(); // a removed client stays removed
    fire('online');
    await flush(60_000);
    expect(sockets).toHaveLength(1);
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('FM-116: a tab that was offline when removed learns it from /api/me after a refused upgrade', async () => {
    const { persist, forgetWorkspace } = fakePersist();
    const onRemoved = vi.fn();
    const client = makeClient({ persist, onRemoved });
    await client.start();
    vi.stubGlobal('fetch', async (url: string) => {
      fetchLog.push(url);
      return respond(200, { user: { id: 'me' }, workspaces: [{ id: 'other', name: 'Personal', slug: 'p' }] });
    });
    sockets[0].drop(1006); // the upgrade was refused (404): no 4403 ever arrives
    await flush(60_000);
    expect(forgetWorkspace).toHaveBeenCalledWith('w');
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
  });

  it('FM-116: /api/me still listing the workspace keeps the reconnect loop', async () => {
    const onRemoved = vi.fn();
    const client = makeClient({ onRemoved });
    await client.start();
    vi.stubGlobal('fetch', async () => respond(200, { user: { id: 'me' }, workspaces: [{ id: 'w', name: 'W', slug: 'w' }] }));
    sockets[0].drop(1006);
    await flush(5000);
    expect(onRemoved).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
  });

  it('FM-116: a 404 snapshot during a resync does the same', async () => {
    const warn = vi.spyOn(console, 'warn');
    warn.mockClear(); // spies from earlier tests are shared
    const { persist, forgetWorkspace } = fakePersist();
    const onRemoved = vi.fn();
    const client = makeClient({ persist, onRemoved });
    await client.start();
    sockets[0].open();
    holdFetch('/snapshot').resolve(404);
    sockets[0].message({ t: 'reset', reason: 'schema' });
    await flush();
    expect(forgetWorkspace).toHaveBeenCalledWith('w');
    expect(onRemoved).toHaveBeenCalledTimes(1);
    await flush(60_000);
    expect(sockets).toHaveLength(1);
    expect(client.status).not.toBe('online');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a workspace frame calls onWorkspace', async () => {
    const onWorkspace = vi.fn();
    const client = makeClient({ onWorkspace });
    await client.start();
    sockets[0].open();
    sockets[0].message({ t: 'workspace', workspace: { id: 'w', name: 'Anytime HQ', slug: 'w' } });
    await flush();
    expect(onWorkspace).toHaveBeenCalledWith({ id: 'w', name: 'Anytime HQ', slug: 'w' });
  });
});

describe('access reset (SLATE-93, FM-135)', () => {
  const snapshots = () => fetchLog.filter((u) => u.endsWith('/snapshot')).length;
  const hellos = (s: FakeWebSocket) => s.sent.filter((m) => (m as { t: string }).t === 'hello').length;

  async function online(overrides: Partial<SyncClientOptions> = {}) {
    const client = makeClient(overrides);
    await client.start();
    sockets[0].open();
    sockets[0].message({ t: 'ready' });
    await flush();
    expect(client.status).toBe('online');
    return client;
  }

  it('reset access drops the insights caches once, then fetches the snapshot and says hello', async () => {
    const order: string[] = [];
    const onAccessReset = vi.fn(async () => {
      order.push(`drop@snapshots=${snapshots()}`);
    });
    const client = await online({ onAccessReset });
    const listener = vi.fn(() => order.push('listener'));
    client.subscribeAccessReset(listener);
    const before = snapshots();
    const helloBefore = hellos(sockets[0]);

    sockets[0].message({ t: 'reset', reason: 'access' });
    await flush();

    expect(onAccessReset).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['listener', `drop@snapshots=${before}`]); // memory first, then the drop, both before the refetch
    expect(snapshots()).toBe(before + 1);
    expect(hellos(sockets[0])).toBe(helloBefore + 1);
  });

  it('a reset whose drop fails still refetches', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = await online({ onAccessReset: async () => Promise.reject(new Error('idb')) });
    const before = snapshots();
    sockets[0].message({ t: 'reset', reason: 'access' });
    await flush();
    expect(snapshots()).toBe(before + 1);
    expect(client.status).toBe('online');
  });

  it('reset schema does not drop the insights caches', async () => {
    const onAccessReset = vi.fn(async () => {});
    const client = await online({ onAccessReset });
    const listener = vi.fn();
    client.subscribeAccessReset(listener);
    const before = snapshots();
    sockets[0].message({ t: 'reset', reason: 'schema' });
    await flush();
    expect(snapshots()).toBe(before + 1);
    expect(onAccessReset).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  it('an unsent edit to a row now hidden is sent after the reset, and the server\'s reject drops it with the toast', async () => {
    const onRejected = vi.fn();
    const client = await online({ onRejected, onAccessReset: async () => {} });
    const replica = (client as unknown as { o: { replica: Replica } }).o.replica;
    client.mutate('project.create', { id: newId(), name: 'Orbit', key: 'ORBIT', statusIds: DEFAULT_STATUSES.map(() => newId()) });
    const mid = replica.pending[0].mid;

    sockets[0].message({ t: 'reset', reason: 'access' });
    await flush();
    const sentBefore = sockets[0].sent.length;
    sockets[0].message({ t: 'ready' });
    await flush();
    expect(sockets[0].sent.slice(sentBefore).some((m) => (m as { t: string; mid?: string }).mid === mid)).toBe(true);

    sockets[0].message({ t: 'reject', mid, message: 'That no longer exists.' });
    await flush();
    expect(replica.pending).toHaveLength(0);
    expect(onRejected).toHaveBeenCalledWith('That no longer exists.');
  });

  it('FM-103: a stop while the drop is pending fetches no snapshot and says no hello', async () => {
    let finish!: () => void;
    const client = await online({ onAccessReset: () => new Promise<void>((r) => (finish = r)) });
    const before = snapshots();
    const helloBefore = hellos(sockets[0]);
    sockets[0].message({ t: 'reset', reason: 'access' });
    await flush();
    client.stop();
    finish();
    await flush();
    expect(snapshots()).toBe(before);
    expect(hellos(sockets[0])).toBe(helloBefore);
  });

  it('a throwing listener does not stop the refetch', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = await online({ onAccessReset: async () => {} });
    client.subscribeAccessReset(() => {
      throw new Error('boom');
    });
    const before = snapshots();
    sockets[0].message({ t: 'reset', reason: 'access' });
    await flush();
    expect(snapshots()).toBe(before + 1);
  });
});
