import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from '../../shared/defaults';
import { newId } from '../../shared/ids';
import { MemoryStore } from '../../shared/memory-store';
import { runMutation } from '../../shared/mutators';
import type { Snapshot } from '../../shared/schema';
import type { Actor, Change } from '../../shared/tx';
import { REMOTE_EDIT_TTL, Replica, isCompleteReplica, type PendingMutation } from './replica';

const me: Actor = { kind: 'user', id: 'me', name: 'Miles' };
const agent: Actor = { kind: 'agent', id: 'claude', name: 'Claude Code' };

/** Stands in for the Durable Object: an authoritative store plus a change log. */
class FakeServer {
  store = new MemoryStore({ authoritative: true });
  seq = 0;
  constructor() {
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) this.store.insert('issueTypes', row);
  }
  snapshot(): Snapshot {
    return { schemaVersion: 1, seq: this.seq, workspace: { id: 'w', name: 'W', slug: 'w' }, rows: this.store.toRows() };
  }
  apply(m: { mid: string; name: string; args: unknown }, actor: Actor = me): Change[] {
    return runMutation(this.store, m, actor, 1000 + this.seq).map((c) => ({ ...c, seq: ++this.seq, ts: 0, mid: m.mid, actor, mutation: m.name }));
  }
}

function setup() {
  const server = new FakeServer();
  const replica = new Replica(me);
  replica.load(server.snapshot());
  const projectId = newId();
  const p = replica.add({ name: 'project.create', args: { id: projectId, name: 'Everdrift', key: 'EVERDRIFT', statusIds: DEFAULT_STATUSES.map(() => newId()) } });
  replica.applyChanges(server.apply(p));
  return { server, replica, projectId };
}

function createIssue(replica: Replica, projectId: string, title = 'Issue'): PendingMutation {
  return replica.add({ name: 'issue.create', args: { id: newId(), projectId, title } });
}

function change(seq: number, over: Partial<Change>): Change {
  return { seq, ts: 0, mid: null, actor: agent, mutation: 'test', entityType: 'issues', entityId: newId(), op: 'update', diff: {}, ...over } as Change;
}

describe('Replica divergence (SLATE-23)', () => {
  it('FM-106: an update for a missing row reports diverged after applying the batch', () => {
    const { replica } = setup();
    const before = replica.seq;
    const x = newId();
    const y = newId();
    const result = replica.applyChanges([
      change(before + 1, { entityType: 'labels', entityId: x, op: 'insert', diff: { id: [null, x], name: [null, 'X'] } }),
      change(before + 2, { entityType: 'issues', entityId: y, op: 'update', diff: { title: ['a', 'b'] } }),
    ]);
    expect(result).toBe('diverged');
    expect(replica.confirmedState().rows.labels?.some((r) => r.id === x)).toBe(true);
    expect(replica.seq).toBe(before + 2);
    expect(replica.divergence).toEqual({ entityType: 'issues', seq: before + 2 });
  });

  it('skip rows and unknown tables never diverge', () => {
    const { replica } = setup();
    const n = replica.seq;
    const result = replica.applyChanges([
      change(n + 1, { op: 'skip' }),
      change(n + 2, { entityType: 'futureTable' as never, op: 'update', diff: { a: [1, 2] } }),
    ]);
    expect(result).toBe('ok');
    expect(replica.seq).toBe(n + 2);
  });
});

describe('Replica', () => {
  it('FM-20: shows an optimistic issue without a number, then the server number once confirmed', () => {
    const { server, replica, projectId } = setup();
    const p = createIssue(replica, projectId);
    const id = (p.args as { id: string }).id;
    expect(replica.view.get('issues', id)!.number).toBeNull();
    expect(replica.applyChanges(server.apply(p))).toBe('ok');
    expect(replica.view.get('issues', id)!.number).toBe(1);
    expect(replica.pending).toEqual([]);
  });

  it('FM-14: catch-up changes that carry a pending mid confirm it without an ack', () => {
    const { server, replica, projectId } = setup();
    const p = createIssue(replica, projectId);
    const changes = server.apply(p);
    replica.applyChanges(changes);
    expect(replica.pending).toHaveLength(0);
    expect(replica.ack(p.mid)).toBe(false);
  });

  it('FM-15: a reject drops only that mutation and reports it; later edits stay applied', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId, 'Original');
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const dropped = vi.fn();
    replica.onDropped = dropped;
    replica.add({ name: 'issue.update', args: { id, title: 'First edit' } });
    const middle = replica.add({ name: 'issue.update', args: { id, priority: 1 } });
    replica.add({ name: 'issue.update', args: { id, description: 'Third edit' } });
    replica.reject(middle.mid, 'Nope.');
    expect(dropped).toHaveBeenCalledWith([{ mid: middle.mid, message: 'Nope.' }]);
    expect(replica.view.get('issues', id)).toMatchObject({ title: 'First edit', priority: 0, description: 'Third edit' });
    expect(replica.pending).toHaveLength(2);
  });

  it('FM-16: a pending edit to an issue deleted elsewhere is dropped on rebase and reported', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const dropped = vi.fn();
    replica.onDropped = dropped;
    replica.add({ name: 'issue.update', args: { id, title: 'Too late' } });
    replica.applyChanges(server.apply({ mid: newId(), name: 'issue.delete', args: { id } }, agent));
    expect(replica.pending).toEqual([]);
    expect(dropped.mock.calls[0][0][0].message).toMatch(/is in the trash\. Restore it first\./);
    expect(replica.view.get('issues', id)!.deletedAt).not.toBeNull();
  });

  it('FM-53: a purge delete for an issue with a pending edit drops the edit with a clear message, and the row is gone', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const dropped = vi.fn();
    replica.onDropped = dropped;
    const edit = replica.add({ name: 'issue.update', args: { id, title: 'Too late' } });
    expect(replica.view.get('issues', id)!.title).toBe('Too late');
    server.store.remove('issues', id);
    const purge: Change = { seq: ++server.seq, ts: 0, mid: null, actor: { kind: 'system', id: 'system', name: 'Slate' }, mutation: 'purge', entityType: 'issues', entityId: id, op: 'delete', diff: {} };
    expect(replica.applyChanges([purge])).toBe('ok');
    expect(replica.view.get('issues', id)).toBeUndefined();
    expect(replica.pending).toEqual([]);
    expect(dropped).toHaveBeenCalledWith([{ mid: edit.mid, message: 'That issue was permanently deleted.' }]);
    expect(replica.seq).toBe(server.seq);
  });

  const purgeFrame = (server: FakeServer, table: 'issues' | 'comments', id: string): Change => {
    server.store.remove(table, id);
    return { seq: ++server.seq, ts: 0, mid: null, actor: { kind: 'system', id: 'system', name: 'Slate' }, mutation: 'purge', entityType: table, entityId: id, op: 'delete', diff: {} };
  };

  it('FM-53: a SENT pending edit on a purged issue is held, then the server reject is reported as a permanent delete', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const dropped = vi.fn();
    replica.onDropped = dropped;
    const edit = replica.add({ name: 'issue.update', args: { id, title: 'In flight' } });
    replica.markSent(edit.mid);
    replica.applyChanges([purgeFrame(server, 'issues', id)]);
    expect(dropped).not.toHaveBeenCalled(); // held: the server may already have applied it
    replica.reject(edit.mid, `No issue with id ${id}.`);
    expect(dropped).toHaveBeenCalledWith([{ mid: edit.mid, message: 'That issue was permanently deleted.' }]);
    expect(replica.pending).toEqual([]);
  });

  it('FM-53: a pending edit to a comment on a purged issue is dropped as a permanent delete', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const issueId = (create.args as { id: string }).id;
    const commentId = newId();
    replica.applyChanges(server.apply({ mid: newId(), name: 'comment.create', args: { id: commentId, issueId, body: 'Hi' } }));
    const dropped = vi.fn();
    replica.onDropped = dropped;
    const edit = replica.add({ name: 'comment.update', args: { id: commentId, body: 'Edited' } });
    replica.applyChanges([purgeFrame(server, 'comments', commentId), purgeFrame(server, 'issues', issueId)]);
    expect(replica.view.get('comments', commentId)).toBeUndefined();
    expect(dropped).toHaveBeenCalledWith([{ mid: edit.mid, message: 'That issue was permanently deleted.' }]);
  });

  it('S1: a skip placeholder advances seq without a gap, touches nothing, and is not a remote edit', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    const before = replica.seq;
    const skip = (seq: number): Change => ({ seq, ts: 0, mid: null, actor: { kind: 'system', id: 'system', name: 'Slate' }, mutation: '', entityType: 'inboxReads', entityId: '', op: 'skip', diff: {} });
    expect(replica.applyChanges([skip(before + 1), skip(before + 2)])).toBe('ok');
    expect(replica.seq).toBe(before + 2);
    expect(onRemote).not.toHaveBeenCalled();
    expect(replica.view.find('inboxReads')).toEqual([]);
  });

  it('a purge delete is not reported as a remote edit, and a delete of an unknown table is ignored (FM-36)', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    const system: Actor = { kind: 'system', id: 'system', name: 'Slate' };
    const base = { ts: 0, mid: null, actor: system, mutation: 'purge', diff: {} };
    expect(replica.applyChanges([{ ...base, seq: server.seq + 1, entityType: 'futureTable' as never, entityId: 'x', op: 'delete' }])).toBe('ok');
    expect(replica.applyChanges([{ ...base, seq: server.seq + 2, entityType: 'issues', entityId: id, op: 'delete' }])).toBe('ok');
    expect(replica.view.get('issues', id)).toBeUndefined();
    expect(onRemote).not.toHaveBeenCalled();
    expect(replica.remoteEdits.size).toBe(0);
  });

  it('a purge clearing a parent (system housekeeping) is not a remote edit', () => {
    const { server, replica, projectId } = setup();
    const parent = createIssue(replica, projectId, 'Parent');
    replica.applyChanges(server.apply(parent));
    const parentId = (parent.args as { id: string }).id;
    const child = replica.add({ name: 'issue.create', args: { id: newId(), projectId, title: 'Child', parentId } });
    replica.applyChanges(server.apply(child));
    const childId = (child.args as { id: string }).id;
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    const system: Actor = { kind: 'system', id: 'system', name: 'Slate' };
    const base = { ts: 0, mid: null, actor: system, mutation: 'trash.purge' };
    expect(
      replica.applyChanges([
        { ...base, seq: server.seq + 1, entityType: 'issues', entityId: childId, op: 'update', diff: { parentId: [parentId, null], updatedAt: [1, 2] } },
        { ...base, seq: server.seq + 2, entityType: 'issues', entityId: parentId, op: 'delete', diff: {} },
      ]),
    ).toBe('ok');
    expect(replica.view.get('issues', childId)!.parentId).toBeNull();
    expect(onRemote).not.toHaveBeenCalled();
    expect(replica.remoteEdits.size).toBe(0);
  });

  it('FM-29: a pending label add is dropped on rebase when the label was deleted elsewhere', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const labelId = newId();
    replica.applyChanges(server.apply({ mid: newId(), name: 'label.create', args: { id: labelId, name: 'Bug', color: '#ff5d5d' } }));
    const dropped = vi.fn();
    replica.onDropped = dropped;
    replica.add({ name: 'issue.update', args: { id, addLabelIds: [labelId] } });
    expect(replica.view.get('issues', id)!.labelIds).toEqual([labelId]);
    replica.applyChanges(server.apply({ mid: newId(), name: 'label.delete', args: { id: labelId } }, agent));
    expect(replica.pending).toEqual([]);
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(dropped.mock.calls[0][0]).toHaveLength(1);
    expect(dropped.mock.calls[0][0][0].message).toBe('That label was deleted.');
    expect(replica.view.get('issues', id)!.labelIds).toEqual([]);
  });

  it('FM-17: loading a fresh snapshot keeps pending edits and rebases them', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    replica.add({ name: 'issue.update', args: { id, title: 'Pending through reset' } });
    replica.load(server.snapshot());
    expect(replica.view.get('issues', id)!.title).toBe('Pending through reset');
    expect(replica.pending).toHaveLength(1);
  });

  it('FM-21: a batch that skips a seq is reported as a gap and not applied', () => {
    const { server, replica, projectId } = setup();
    const first = server.apply({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'A' } });
    const second = server.apply({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'B' } });
    const seqBefore = replica.seq;
    expect(replica.applyChanges(second)).toBe('gap');
    expect(replica.seq).toBe(seqBefore);
    expect(replica.applyChanges([...first, ...second])).toBe('ok');
    expect(replica.view.find('issues')).toHaveLength(2);
  });

  it('ignores changes it has already applied (duplicate delivery)', () => {
    const { server, replica, projectId } = setup();
    const changes = server.apply({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'Once' } });
    replica.applyChanges(changes);
    const version = replica.version;
    expect(replica.applyChanges(changes)).toBe('ok');
    expect(replica.version).toBe(version);
    expect(replica.view.find('issues')).toHaveLength(1);
  });

  it('restore merges persisted mutations in creation order without duplicates', () => {
    const { replica, projectId } = setup();
    const a: PendingMutation = { mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'A' }, createdAt: 1 };
    const b: PendingMutation = { mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'B' }, createdAt: 2 };
    replica.restore([b, a, a]);
    expect(replica.pending.map((p) => p.mid)).toEqual([a.mid, b.mid]);
    expect(replica.view.find('issues')).toHaveLength(2);
  });

  it('a mutation that fails locally throws and leaves the view untouched', () => {
    const { replica } = setup();
    const version = replica.version;
    expect(() => replica.add({ name: 'project.create', args: { id: newId(), name: 'Dup', key: 'EVERDRIFT', statusIds: DEFAULT_STATUSES.map(() => newId()) } })).toThrow(
      'Key EVERDRIFT is already used by Everdrift.',
    );
    expect(replica.pending).toEqual([]);
    expect(replica.view.find('projects')).toHaveLength(1);
    expect(replica.version).toBeGreaterThanOrEqual(version);
  });

  describe('held mutations (sent, then fail to rebase)', () => {
    function restoredDuplicate(replica: Replica, projectId: string): PendingMutation {
      // The server already applied this create; its changes reached us another way.
      const dup: PendingMutation = {
        mid: newId(),
        name: 'project.create',
        args: { id: projectId, name: 'Everdrift', key: 'EVERDRIFT', statusIds: DEFAULT_STATUSES.map(() => newId()) },
        createdAt: 1,
      };
      replica.restore([dup]);
      return dup;
    }

    it('FM-14: a restored mutation the confirmed state already contains is held, not reported; ack drops it silently', () => {
      const { replica, projectId } = setup();
      const dropped = vi.fn();
      replica.onDropped = dropped;
      const dup = restoredDuplicate(replica, projectId);
      expect(dropped).not.toHaveBeenCalled();
      expect(replica.pending.map((p) => p.mid)).toEqual([dup.mid]);
      expect(replica.view.find('projects')).toHaveLength(1);
      expect(replica.ack(dup.mid)).toBe(true);
      expect(replica.pending).toEqual([]);
      expect(dropped).not.toHaveBeenCalled();
    });

    it('a held mutation the server rejects is reported once, via reject()', () => {
      const { replica, projectId } = setup();
      const dropped = vi.fn();
      replica.onDropped = dropped;
      const dup = restoredDuplicate(replica, projectId);
      replica.reject(dup.mid, 'Server said no.');
      expect(dropped).toHaveBeenCalledTimes(1);
      expect(dropped).toHaveBeenCalledWith([{ mid: dup.mid, message: 'Server said no.' }]);
      expect(replica.pending).toEqual([]);
    });

    it('a mutation marked sent that fails to rebase after a server change is held, not dropped', () => {
      const { server, replica, projectId } = setup();
      const create = createIssue(replica, projectId);
      replica.applyChanges(server.apply(create));
      const id = (create.args as { id: string }).id;
      const dropped = vi.fn();
      replica.onDropped = dropped;
      const edit = replica.add({ name: 'issue.update', args: { id, title: 'In flight' } });
      replica.markSent(edit.mid);
      replica.applyChanges(server.apply({ mid: newId(), name: 'issue.delete', args: { id } }, agent));
      expect(dropped).not.toHaveBeenCalled();
      expect(replica.pending.map((p) => p.mid)).toEqual([edit.mid]);
    });
  });
});

describe('remote edits', () => {
  const statusIdOf = (replica: Replica, name: string) => replica.view.find('statuses').find((s) => s.name === name)!.id;

  it('FM-34: only changes by another actor mark remoteEdits; my own echo does not', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    expect(replica.remoteEdits.size).toBe(0); // my own create

    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    const done = statusIdOf(replica, 'Done');
    replica.applyChanges(server.apply({ mid: newId(), name: 'issue.update', args: { id, statusId: done } }, agent));
    const edit = replica.remoteEdits.get(id);
    expect(edit?.actor).toEqual(agent);
    expect(edit?.summary).toBe('changed status Todo → Done');
    expect(onRemote).toHaveBeenCalledTimes(1);
    expect(onRemote).toHaveBeenCalledWith([{ issueId: id, actor: agent, summary: 'changed status Todo → Done' }]);

    // My own edit, even when it arrives as a confirmed change: no new entry, no callback.
    const before = replica.remoteEdits.get(id);
    replica.applyChanges(server.apply({ mid: newId(), name: 'issue.update', args: { id, title: 'Mine' } }));
    expect(replica.remoteEdits.get(id)).toBe(before);
    expect(onRemote).toHaveBeenCalledTimes(1);

    // Same id but a different kind is someone else.
    const impostor: Actor = { kind: 'agent', id: me.id, name: 'Impostor' };
    replica.applyChanges(server.apply({ mid: newId(), name: 'issue.update', args: { id, title: 'Theirs' } }, impostor));
    expect(replica.remoteEdits.get(id)?.actor).toEqual(impostor);
    expect(onRemote).toHaveBeenCalledTimes(2);
  });

  it('a comment by another actor marks its issue', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    replica.applyChanges(server.apply({ mid: newId(), name: 'comment.create', args: { id: newId(), issueId: id, body: 'Looks good' } }, agent));
    expect(replica.remoteEdits.get(id)?.actor).toEqual(agent);
    expect(replica.remoteEdits.get(id)?.summary).toBe('commented: "Looks good"');
    expect(onRemote).toHaveBeenCalledWith([{ issueId: id, actor: agent, summary: 'commented: "Looks good"' }]);
  });

  it('spec 3.7: entries older than 2 s are pruned when the next changes arrive', () => {
    const { server, replica, projectId } = setup();
    const a = createIssue(replica, projectId, 'A');
    const b = createIssue(replica, projectId, 'B');
    replica.applyChanges(server.apply(a));
    replica.applyChanges(server.apply(b));
    const idA = (a.args as { id: string }).id;
    const idB = (b.args as { id: string }).id;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      replica.applyChanges(server.apply({ mid: newId(), name: 'issue.update', args: { id: idA, title: 'A2' } }, agent));
      expect(replica.remoteEdits.has(idA)).toBe(true);
      clock.mockReturnValue(10_000 + REMOTE_EDIT_TTL - 1);
      replica.applyChanges(server.apply({ mid: newId(), name: 'issue.update', args: { id: idB, title: 'B2' } }, agent));
      expect([...replica.remoteEdits.keys()].sort()).toEqual([idA, idB].sort()); // still fresh
      clock.mockReturnValue(10_000 + REMOTE_EDIT_TTL + 1);
      replica.applyChanges(server.apply({ mid: newId(), name: 'issue.update', args: { id: idB, title: 'B3' } }));
      expect([...replica.remoteEdits.keys()]).toEqual([idB]); // A aged out, even on a frame of my own changes
    } finally {
      clock.mockRestore();
    }
  });

  it('FM-44: an agent relating two issues marks both ends; the toast names the issue it was made on', () => {
    const { server, replica, projectId } = setup();
    const a = createIssue(replica, projectId, 'A');
    const b = createIssue(replica, projectId, 'B');
    replica.applyChanges(server.apply(a));
    replica.applyChanges(server.apply(b));
    const idA = (a.args as { id: string }).id;
    const idB = (b.args as { id: string }).id;
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    const relationId = newId();
    replica.applyChanges(server.apply({ mid: newId(), name: 'relation.create', args: { id: relationId, issueId: idA, relatedIssueId: idB, kind: 'blocks' } }, agent));
    expect(replica.remoteEdits.get(idA)?.actor).toEqual(agent);
    expect(replica.remoteEdits.get(idB)?.actor).toEqual(agent);
    // The far end's summary reads from its own side.
    expect(replica.remoteEdits.get(idA)?.summary).toBe('marked as blocking EVERDRIFT-2');
    expect(replica.remoteEdits.get(idB)?.summary).toBe('marked as blocked by EVERDRIFT-1');
    expect(onRemote).toHaveBeenCalledTimes(1);
    expect(onRemote).toHaveBeenCalledWith([{ issueId: idA, actor: agent, summary: 'marked as blocking EVERDRIFT-2' }]);

    // Removing it marks both again; my own relation edits mark nothing.
    replica.remoteEdits.clear();
    replica.applyChanges(server.apply({ mid: newId(), name: 'relation.delete', args: { id: relationId } }, agent));
    expect([...replica.remoteEdits.keys()].sort()).toEqual([idA, idB].sort());
    replica.remoteEdits.clear();
    replica.applyChanges(server.apply({ mid: newId(), name: 'relation.create', args: { id: newId(), issueId: idB, relatedIssueId: idA, kind: 'related' } }));
    expect(replica.remoteEdits.size).toBe(0);
  });

  it('FM-44: an agent attaching to or detaching from an issue marks that issue', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId);
    replica.applyChanges(server.apply(create));
    const id = (create.args as { id: string }).id;
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    const attachmentId = newId();
    replica.applyChanges(
      server.apply({ mid: newId(), name: 'attachment.create', args: { id: attachmentId, issueId: id, kind: 'link', title: 'Spec', url: 'https://example.com/spec' } }, agent),
    );
    expect(replica.remoteEdits.get(id)?.summary).toBe('attached "Spec"');
    expect(onRemote).toHaveBeenCalledWith([{ issueId: id, actor: agent, summary: 'attached "Spec"' }]);
    replica.remoteEdits.clear();
    replica.applyChanges(server.apply({ mid: newId(), name: 'attachment.delete', args: { id: attachmentId } }, agent));
    expect(replica.remoteEdits.get(id)?.summary).toBe('removed attachment "Spec"');
  });

  it('a change to something other than an issue or comment marks nothing', () => {
    const { server, replica } = setup();
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    replica.applyChanges(server.apply({ mid: newId(), name: 'label.create', args: { id: newId(), name: 'Bug', color: '#ff0000' } }, agent));
    expect(replica.remoteEdits.size).toBe(0);
    expect(onRemote).not.toHaveBeenCalled();
  });
});

describe('FM-36: tables this bundle does not know', () => {
  it('applies a changes frame around an unknown entityType without throwing', () => {
    const { server, replica, projectId } = setup();
    const create = createIssue(replica, projectId, 'Known');
    const id = (create.args as { id: string }).id;
    const known = server.apply(create);
    const base = replica.seq;
    const futureRowId = newId();
    const unknownInsert = { ...known[0], actor: agent, entityType: '__unknown_table__', entityId: futureRowId, op: 'insert', diff: { id: [null, futureRowId], kind: [null, 'blocks'] } };
    const unknownUpdate = { ...known[0], actor: agent, entityType: '__unknown_table__', entityId: futureRowId, op: 'update', diff: { kind: ['blocks', 'related'] } };
    const frame = [unknownInsert, ...known, unknownUpdate].map((c, i) => ({ ...c, seq: base + 1 + i })) as unknown as Change[];
    const onRemote = vi.fn();
    replica.onRemote = onRemote;
    expect(replica.applyChanges(frame)).toBe('ok');
    expect(replica.seq).toBe(base + frame.length);
    expect(replica.view.get('issues', id)).toMatchObject({ title: 'Known', number: 1 });
    expect(replica.pending).toEqual([]);
    expect(replica.view.get('__unknown_table__' as never, futureRowId)).toBeUndefined();
    expect(replica.view.find('__unknown_table__' as never)).toEqual([]);
    expect(onRemote).not.toHaveBeenCalled();
    // The confirmed state stays loadable: no stray table appears in it.
    expect(Object.keys(replica.confirmedState().rows)).not.toContain('__unknown_table__');
  });
});

describe('isCompleteReplica', () => {
  it('accepts a cached replica that carries every table', () => {
    expect(isCompleteReplica(new MemoryStore().toRows())).toBe(true);
  });

  it('rejects a replica persisted by an older bundle that never knew the comments table', () => {
    const { comments: _c, ...rows } = new MemoryStore().toRows();
    expect(isCompleteReplica(rows)).toBe(false);
  });

  it('rejects a replica with no rows at all', () => {
    expect(isCompleteReplica(undefined)).toBe(false);
    expect(isCompleteReplica({})).toBe(false);
  });
});
