import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { SCHEMA_VERSION } from '../worker/workspace/migrations';
import { SEES_ALL, OWNER, actor, connectDo, createProject, freshWorkspace } from './helpers';

async function ready() {
  const { stub, info } = freshWorkspace();
  await stub.init(info);
  return stub;
}

/** A live issue (inbox markers need one, FM-70). */
async function anIssue(stub: Awaited<ReturnType<typeof ready>>) {
  const projectId = await createProject(stub, `K${newId().slice(-6).toUpperCase()}`);
  const id = newId();
  const r = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id, projectId, title: 'Marked' } }, actor, OWNER, SEES_ALL);
  expect(r.ok).toBe(true);
  return id;
}

function projectMutation() {
  return {
    t: 'mutate',
    mid: newId(),
    name: 'project.create',
    args: { id: newId(), name: 'Seating', key: 'SEATING', statusIds: DEFAULT_STATUSES.map(() => newId()) },
  };
}

describe('WorkspaceDO sockets', () => {
  it('hello from seq 0 catches up on the seeded changes, then reports ready', async () => {
    const stub = await ready();
    const ws = await connectDo(stub);
    ws.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    const catchUp = await ws.next('changes');
    expect(catchUp.changes.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(await ws.next('ready')).toEqual({ t: 'ready', seq: 5 });
  });

  it('broadcasts a mutation to every ready socket and acks the sender', async () => {
    const stub = await ready();
    const a = await connectDo(stub);
    const b = await connectDo(stub, { sessionId: 'session-2' });
    for (const s of [a, b]) {
      s.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
      await s.next('ready');
    }
    const m = projectMutation();
    a.send(m);
    const seen = await b.next('changes');
    expect(seen.changes.every((c) => c.mid === m.mid)).toBe(true);
    await a.next('changes');
    expect(await a.next('ack')).toEqual({ t: 'ack', mid: m.mid, seq: seen.seq });
  });

  it('FM-1: a resent mid is acked with the original seq and not broadcast twice', async () => {
    const stub = await ready();
    const a = await connectDo(stub);
    const b = await connectDo(stub, { sessionId: 'session-2' });
    for (const s of [a, b]) {
      s.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
      await s.next('ready');
    }
    const m = projectMutation();
    a.send(m);
    const firstAck = await a.next('ack');
    a.send(m);
    const secondAck = await a.next('ack');
    expect(secondAck.seq).toBe(firstAck.seq);
    await new Promise((r) => setTimeout(r, 200));
    expect(b.count('changes')).toBe(1);
  });

  it('FM-12: a mutation before hello is rejected', async () => {
    const stub = await ready();
    const ws = await connectDo(stub);
    const m = projectMutation();
    ws.send(m);
    expect(await ws.next('reject')).toEqual({ t: 'reject', mid: m.mid, code: 'invalid', message: 'Send hello before mutations.' });
  });

  it('FM-11: malformed messages get an error and the socket keeps working', async () => {
    const stub = await ready();
    const ws = await connectDo(stub);
    ws.send('not json');
    expect(await ws.next('error')).toEqual({ t: 'error', message: 'Malformed message.' });
    ws.send({ t: 'bogus' });
    await ws.next('error');
    ws.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
    await ws.next('ready');
  });

  it('FM-102: a malformed mutate with a string mid is rejected for that mid', async () => {
    const stub = await ready();
    const ws = await connectDo(stub);
    ws.send({ t: 'mutate', mid: 'not-a-uuid', name: 'issue.create' });
    expect(await ws.next('reject')).toEqual({
      t: 'reject',
      mid: 'not-a-uuid',
      code: 'invalid',
      message: "That change was malformed and wasn't applied.",
    });
    expect(ws.count('error')).toBe(0);
    ws.send({ t: 'mutate', mid: 42, name: 'issue.create' });
    expect(await ws.next('error')).toEqual({ t: 'error', message: 'Malformed message.' });
    ws.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
    await ws.next('ready');
  });

  it('FM-102: an echoed malformed mid is capped at 200 characters', async () => {
    const stub = await ready();
    const ws = await connectDo(stub);
    ws.send({ t: 'mutate', mid: 'x'.repeat(5000), name: 'issue.create' });
    expect((await ws.next('reject')).mid).toBe('x'.repeat(200));
  });

  it('FM-7 and FM-8: a client ahead of the server or on another schema is told to reset', async () => {
    const stub = await ready();
    const ws = await connectDo(stub);
    ws.send({ t: 'hello', seq: 999, schemaVersion: SCHEMA_VERSION });
    expect(await ws.next('reset')).toEqual({ t: 'reset', reason: 'ahead' });
    ws.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION + 1 });
    expect(await ws.next('reset')).toEqual({ t: 'reset', reason: 'schema' });
  });

  it('FM-13: an expired session closes the socket with 4401 on its next message', async () => {
    const stub = await ready();
    const ws = await connectDo(stub, { sessionExpiresAt: Date.now() - 1 });
    ws.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    expect(await ws.closed()).toBe(4401);
  });

  it('FM-13: closeSession closes only that session’s sockets with 4401', async () => {
    const stub = await ready();
    const mine = await connectDo(stub, { sessionId: 'signed-out' });
    const other = await connectDo(stub, { sessionId: 'still-here' });
    await stub.closeSession('signed-out');
    expect(await mine.closed()).toBe(4401);
    other.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
    await other.next('ready');
  });

  it('FM-13: a connect with a malformed attachment header is refused with 400', async () => {
    const stub = await ready();
    const good = { actor: { kind: 'user', id: 'u', name: 'Miles' }, sessionId: 's', sessionExpiresAt: Date.now() + 60_000, ready: false };
    const { sessionExpiresAt: _omit, ...missingExpiry } = good;
    const cases = [
      JSON.stringify(missingExpiry),
      JSON.stringify({ ...good, sessionExpiresAt: 'soon' }),
      JSON.stringify({ ...good, sessionId: '' }),
      JSON.stringify({ ...good, sessionId: 'x'.repeat(201) }),
      JSON.stringify({ ...good, actor: { kind: 'robot', id: 'u', name: 'R' } }),
      'not json',
    ];
    for (const header of cases) {
      const res = await stub.fetch('https://do/connect', { headers: { Upgrade: 'websocket', 'x-slate-attachment': header } });
      expect(res.status, header).toBe(400);
    }
  });

  it('FM-13: a ready socket whose session expires is closed with 4401 on the next broadcast and gets no changes', async () => {
    const stub = await ready();
    const expiring = await connectDo(stub, { sessionId: 'expiring', sessionExpiresAt: Date.now() + 300 });
    const valid = await connectDo(stub, { sessionId: 'valid' });
    for (const s of [expiring, valid]) {
      s.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
      await s.next('ready');
    }
    await new Promise((r) => setTimeout(r, 400));
    valid.send(projectMutation());
    await valid.next('ack');
    expect(await expiring.closed()).toBe(4401);
    expect(expiring.count('changes')).toBe(0);
  });
});

describe('S1: inbox read markers are private to their owner', () => {
  const alice = { kind: 'user' as const, id: 'user-alice', name: 'Alice' };
  const bob = { kind: 'user' as const, id: 'user-bob', name: 'Bob' };
  const markRead = (stub: Awaited<ReturnType<typeof ready>>, who: typeof alice, issueId: string, seq: number) =>
    stub.mutate({ mid: newId(), name: 'inbox.markRead', args: { issueIds: [issueId], seqs: [seq] } }, who, OWNER, SEES_ALL);

  it('the snapshot carries only the asker\'s markers (none for no one)', async () => {
    const stub = await ready();
    const [i1, i2] = [await anIssue(stub), await anIssue(stub)];
    await markRead(stub, alice, i1, 3);
    await markRead(stub, bob, i2, 4);
    const rowsFor = async (id: string | null) => (await stub.snapshot(id === null ? null : { userId: id, role: 'owner' })).rows.inboxReads.map((r) => r.id);
    expect(await rowsFor(alice.id)).toEqual([`${alice.id}:${i1}`]);
    expect(await rowsFor(bob.id)).toEqual([`${bob.id}:${i2}`]);
    expect(await rowsFor(null)).toEqual([]);
    expect(await rowsFor('user-')).toEqual([]);
  });

  it('live broadcast: Bob gets a placeholder (same seq, nothing of Alice), Alice gets her change; no gap', async () => {
    const stub = await ready();
    const issueId = await anIssue(stub);
    const base = await stub.currentSeq();
    const a = await connectDo(stub, { actor: alice, sessionId: 'sa' });
    const b = await connectDo(stub, { actor: bob, sessionId: 'sb' });
    for (const s of [a, b]) {
      s.send({ t: 'hello', seq: base, schemaVersion: SCHEMA_VERSION });
      await s.next('ready');
    }
    await markRead(stub, alice, issueId, 7);
    const own = await a.next('changes');
    expect(own.changes).toMatchObject([{ seq: base + 1, entityType: 'inboxReads', entityId: `${alice.id}:${issueId}`, op: 'insert' }]);
    const other = await b.next('changes');
    expect(other.changes).toEqual([
      { seq: base + 1, ts: 0, mid: null, actor: { kind: 'system', id: 'system', name: 'Slate' }, mutation: '', entityType: 'inboxReads', entityId: '', op: 'skip', diff: {} },
    ]);
    expect(JSON.stringify(other)).not.toContain(alice.id);
    expect(JSON.stringify(other)).not.toContain(issueId);
  });

  it('catch-up on hello keeps seq contiguous: Bob sees placeholders for Alice\'s markers (insert and update)', async () => {
    const stub = await ready();
    const issueId = await anIssue(stub);
    const base = await stub.currentSeq();
    await markRead(stub, alice, issueId, 3); // base + 1, insert
    await markRead(stub, alice, issueId, 9); // base + 2, update
    await markRead(stub, bob, issueId, 2); // base + 3, Bob's own
    const b = await connectDo(stub, { actor: bob, sessionId: 'sb' });
    b.send({ t: 'hello', seq: base, schemaVersion: SCHEMA_VERSION });
    const { changes } = await b.next('changes');
    expect(changes.map((c) => [c.seq, c.op, c.entityType])).toEqual([
      [base + 1, 'skip', 'inboxReads'],
      [base + 2, 'skip', 'inboxReads'],
      [base + 3, 'insert', 'inboxReads'],
    ]);
    expect(JSON.stringify(changes.slice(0, 2))).not.toContain(alice.id);
    expect(changes[2].entityId).toBe(`${bob.id}:${issueId}`);
    await b.next('ready');
  });
});

describe('FM-101: a broadcast that fails after a commit', () => {
  async function three() {
    const stub = await ready();
    const a = await connectDo(stub, { sessionId: 'session-a' });
    const b = await connectDo(stub, { sessionId: 'session-b' });
    const c = await connectDo(stub, { sessionId: 'session-c' });
    for (const s of [a, b, c]) {
      s.send({ t: 'hello', seq: 5, schemaVersion: SCHEMA_VERSION });
      await s.next('ready');
    }
    return { stub, a, b, c };
  }

  it('acks a committed mutation when one socket cannot be sent its frame, closes that socket with 4000, and still reaches the rest', async () => {
    const { stub, a, b, c } = await three();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The seam: reading B's attachment throws (the first thing the per-socket loop does), for B's session only.
    const original = WebSocket.prototype.deserializeAttachment;
    WebSocket.prototype.deserializeAttachment = function (this: WebSocket) {
      const attachment = original.call(this) as { sessionId?: string } | null;
      if (attachment?.sessionId === 'session-b') throw new Error('attachment unreadable');
      return attachment;
    };
    try {
      const m = projectMutation();
      a.send(m);
      expect((await a.next('ack')).mid).toBe(m.mid);
      expect((await c.next('changes')).changes.every((x) => x.mid === m.mid)).toBe(true);
      expect(await b.closed()).toBe(4000);
      expect(b.count('changes')).toBe(0);
      expect((await stub.activity({})).some((x) => x.mid === m.mid)).toBe(true);
      expect(log.mock.calls.some((call) => call[0] === 'Slate: broadcast to a socket failed')).toBe(true);
    } finally {
      WebSocket.prototype.deserializeAttachment = original;
      log.mockRestore();
    }
  });

  it('a failure building the shared frame closes every ready socket with 4000 and still returns the committed result', async () => {
    const { stub, a, b, c } = await three();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = JSON.stringify;
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
      if ((value as { t?: string } | null)?.t === 'changes') throw new Error('cannot build frame');
      return (real as (...a: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);
    try {
      let result;
      try {
        result = await stub.mutate({ mid: newId(), name: 'project.create', args: projectMutation().args }, actor, OWNER, SEES_ALL);
      } finally {
        stringify.mockRestore();
      }
      expect(result.ok).toBe(true);
      for (const s of [a, b, c]) expect(await s.closed()).toBe(4000);
      expect((await stub.activity({})).length).toBeGreaterThan(5);
      expect(log.mock.calls.some((call) => call[0] === 'Slate: broadcast failed after commit')).toBe(true);
    } finally {
      log.mockRestore();
    }
  });
});
