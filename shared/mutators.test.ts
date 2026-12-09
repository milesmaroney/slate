import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from './defaults';
import { MutationError } from './errors';
import { newId } from './ids';
import { MemoryStore, applyChange } from './memory-store';
import * as v from 'valibot';
import { mutators, runMutation } from './mutators';
import type { MutationContext } from './mutators/common';
import { keyConflict } from './mutators/project';
import { childrenOf, milestonesFor, milestoneProgress, projectByKey, projectsList, relationsFor, subIssueProgress } from './queries';
import { DEFAULT_VIEW, evaluate } from './view-query';
import { normalizeFilters, normalizeStoredQuery } from './view-schema';
import { RecordingTx, type Actor } from './tx';
import type { MemberRow } from './schema';

const actor: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };
const NOW = 1_760_000_000_000;

function store(authoritative = false) {
  const s = new MemoryStore({ authoritative });
  for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
  return s;
}
function run(s: MemoryStore, name: string, args: unknown, now = NOW) {
  return runMutation(s, { name, args }, actor, now);
}
function createProject(s: MemoryStore, key = 'everdrift', name = 'Everdrift') {
  const id = newId();
  run(s, 'project.create', { id, name, key, statusIds: DEFAULT_STATUSES.map(() => newId()) });
  return id;
}
function member(id: string, name: string, removedAt: number | null = null): MemberRow {
  return { id, name, email: `${name.toLowerCase()}@example.test`, role: 'member', removedAt, createdAt: 0, updatedAt: 0, deletedAt: null };
}
function statusNamed(s: MemoryStore, projectId: string, name: string) {
  return s.find('statuses', { projectId }).find((x) => x.name === name)!;
}
function expectError(fn: () => unknown, code: string, message: string | RegExp) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(MutationError);
    expect((e as MutationError).code).toBe(code);
    expect((e as MutationError).message).toMatch(message);
    return;
  }
  throw new Error('expected a MutationError');
}

describe('project.create', () => {
  it('normalizes the key, inserts the project and the six default statuses in order', () => {
    const s = store();
    const projectId = createProject(s, '  everdrift ');
    const project = s.get('projects', projectId)!;
    expect(project.key).toBe('EVERDRIFT');
    expect(project.nextNumber).toBe(1);
    const statuses = s.find('statuses', { projectId }).sort((a, b) => (a.sortOrder < b.sortOrder ? -1 : 1));
    expect(statuses.map((x) => [x.name, x.category])).toEqual(DEFAULT_STATUSES.map((x) => [x.name, x.category]));
  });

  it('is open by default, restricted when asked, and refuses any other visibility (SLATE-93)', () => {
    const s = store();
    expect(s.get('projects', createProject(s, 'OPEN'))!.visibility).toBe('open');
    const secret = newId();
    run(s, 'project.create', { id: secret, name: 'Secret', key: 'SECRET', visibility: 'restricted', statusIds: DEFAULT_STATUSES.map(() => newId()) });
    expect(s.get('projects', secret)!.visibility).toBe('restricted');
    expect(() => run(s, 'project.create', { id: newId(), name: 'Odd', key: 'ODD', visibility: 'hidden', statusIds: DEFAULT_STATUSES.map(() => newId()) })).toThrow(MutationError);
  });

  it('rejects a duplicate key naming the project that has it (review focus 3)', () => {
    const s = store();
    createProject(s, 'everdrift', 'Everdrift');
    expectError(() => createProject(s, 'EVERDRIFT', 'Everdrift Two'), 'conflict', 'Key EVERDRIFT is already used by Everdrift.');
  });

  it('rejects keys with spaces or a leading digit (review focus 3, FM-3)', () => {
    const s = store();
    expectError(() => createProject(s, 'ever drift'), 'invalid', 'Key must be 1–24 letters or digits and start with a letter.');
    expectError(() => createProject(s, '1EVER'), 'invalid', 'Key must be 1–24 letters or digits and start with a letter.');
    expectError(() => createProject(s, 'A'.repeat(25)), 'invalid', 'Key must be 1–24 letters or digits and start with a letter.');
  });
});

describe('issue.create', () => {
  it('leaves the number null on an optimistic store (FM-20)', () => {
    const s = store(false);
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Drift sync' });
    expect(s.get('issues', id)!.number).toBeNull();
  });

  it('accepts an assignee on create', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    s.insert('members', member('0199c1d2-0000-7000-8000-000000000001', 'Miles'));
    run(s, 'issue.create', { id, projectId, title: 'Mine', assigneeId: '0199c1d2-0000-7000-8000-000000000001' });
    expect(s.get('issues', id)!.assigneeId).toBe('0199c1d2-0000-7000-8000-000000000001');
  });

  it('assigns sequential numbers on an authoritative store and records the counter change', () => {
    const s = store(true);
    const projectId = createProject(s);
    const first = newId();
    const changes = run(s, 'issue.create', { id: first, projectId, title: 'One' });
    const second = newId();
    run(s, 'issue.create', { id: second, projectId, title: 'Two' });
    expect(s.get('issues', first)!.number).toBe(1);
    expect(s.get('issues', second)!.number).toBe(2);
    expect(s.get('projects', projectId)!.nextNumber).toBe(3);
    expect(changes.map((c) => [c.entityType, c.op])).toEqual([['projects', 'update'], ['issues', 'insert']]);
  });

  it('defaults to type Task and status Todo, and stamps creator and timestamps', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Defaults' });
    const issue = s.get('issues', id)!;
    expect(s.get('issueTypes', issue.typeId)!.name).toBe('Task');
    expect(s.get('statuses', issue.statusId)!.name).toBe('Todo');
    expect(issue).toMatchObject({ creatorId: 'user-1', priority: 0, createdAt: NOW, updatedAt: NOW, deletedAt: null, startedAt: null });
  });

  it('round-trips emoji and accented titles and rejects 501 characters (review focus 4)', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: '🚀 Ship v4 — naïve façade' });
    expect(s.get('issues', id)!.title).toBe('🚀 Ship v4 — naïve façade');
    expectError(() => run(s, 'issue.create', { id: newId(), projectId, title: 'x'.repeat(501) }), 'invalid', 'Title must be 500 characters or fewer.');
    expectError(() => run(s, 'issue.create', { id: newId(), projectId, title: '   ' }), 'invalid', 'Title is required.');
  });

  it('rejects a status from another project, listing valid names (FM-5)', () => {
    const s = store();
    const a = createProject(s, 'AAA', 'Alpha');
    const b = createProject(s, 'BBB', 'Beta');
    const foreign = statusNamed(s, b, 'Done');
    expectError(
      () => run(s, 'issue.create', { id: newId(), projectId: a, title: 'x', statusId: foreign.id }),
      'invalid',
      'That status is not in Alpha. Valid: Backlog, Todo, In Progress, In Review, Done, Canceled.',
    );
  });

  it('rejects a missing project (FM-5)', () => {
    const s = store();
    expectError(() => run(s, 'issue.create', { id: newId(), projectId: newId(), title: 'x' }), 'not_found', /No project with id/);
  });
});

describe('issue.update', () => {
  it('stamps startedAt, completedAt and clears them when moving back (status timestamps)', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Lifecycle' });
    run(s, 'issue.update', { id, statusId: statusNamed(s, projectId, 'In Progress').id }, NOW + 1);
    expect(s.get('issues', id)).toMatchObject({ startedAt: NOW + 1, completedAt: null });
    run(s, 'issue.update', { id, statusId: statusNamed(s, projectId, 'In Review').id }, NOW + 2);
    expect(s.get('issues', id)!.startedAt).toBe(NOW + 1);
    run(s, 'issue.update', { id, statusId: statusNamed(s, projectId, 'Done').id }, NOW + 3);
    expect(s.get('issues', id)).toMatchObject({ startedAt: NOW + 1, completedAt: NOW + 3, canceledAt: null });
    run(s, 'issue.update', { id, statusId: statusNamed(s, projectId, 'Todo').id }, NOW + 4);
    expect(s.get('issues', id)).toMatchObject({ startedAt: null, completedAt: null });
    run(s, 'issue.update', { id, statusId: statusNamed(s, projectId, 'Canceled').id }, NOW + 5);
    expect(s.get('issues', id)).toMatchObject({ canceledAt: NOW + 5, completedAt: null });
  });

  it('records only changed fields plus updatedAt, and nothing for a no-op', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Same' });
    expect(run(s, 'issue.update', { id, title: 'Same' }, NOW + 1)).toEqual([]);
    const [change] = run(s, 'issue.update', { id, title: 'New', priority: 2 }, NOW + 2);
    expect(change).toEqual({
      entityType: 'issues',
      entityId: id,
      op: 'update',
      diff: { title: ['Same', 'New'], priority: [0, 2], updatedAt: [NOW, NOW + 2] },
    });
  });

  it('rejects updates to a deleted issue (FM-5)', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Gone' });
    run(s, 'issue.delete', { id });
    expectError(() => run(s, 'issue.update', { id, title: 'Back?' }), 'invalid', /is in the trash\. Restore it first\./);
  });
});

describe('issue.delete and issue.restore', () => {
  it('soft-deletes and restores', () => {
    const s = store();
    const projectId = createProject(s);
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Trash me' });
    run(s, 'issue.delete', { id }, NOW + 1);
    expect(s.get('issues', id)!.deletedAt).toBe(NOW + 1);
    expect(run(s, 'issue.delete', { id }, NOW + 2)).toEqual([]);
    run(s, 'issue.restore', { id }, NOW + 3);
    expect(s.get('issues', id)!.deletedAt).toBeNull();
  });
});

describe('runMutation', () => {
  it('rejects unknown mutations (FM-4) and bad args with a field path (FM-3)', () => {
    const s = store();
    expectError(() => run(s, 'issue.explode', {}), 'invalid', 'Unknown mutation "issue.explode".');
    expectError(() => run(s, 'issue.create', { id: 'nope', projectId: newId(), title: 'x' }), 'invalid', /^id: /);
  });

  it('treats inherited object property names as unknown mutations (FM-4)', () => {
    const s = store();
    for (const name of ['constructor', 'toString', '__proto__']) {
      expectError(() => run(s, name, {}), 'invalid', `Unknown mutation "${name}".`);
    }
  });

  it('is deterministic given the same ids: client and server rows match except number', () => {
    const client = store(false);
    const server = MemoryStore.fromRows(client.toRows(), { authoritative: true });
    const projectArgs = { id: newId(), name: 'Rekky', key: 'REKKY', statusIds: DEFAULT_STATUSES.map(() => newId()) };
    run(client, 'project.create', projectArgs);
    run(server, 'project.create', projectArgs);
    const issueArgs = { id: newId(), projectId: projectArgs.id, title: 'Same everywhere' };
    run(client, 'issue.create', issueArgs);
    run(server, 'issue.create', issueArgs);
    const { number: n1, ...c } = client.get('issues', issueArgs.id)!;
    const { number: n2, ...v } = server.get('issues', issueArgs.id)!;
    expect(c).toEqual(v);
    expect([n1, n2]).toEqual([null, 1]);
  });
});

function createLabel(s: MemoryStore, name: string, projectId: string | null = null) {
  const id = newId();
  run(s, 'label.create', { id, name, color: '#8b7bff', projectId });
  return id;
}
function createIssue(s: MemoryStore, projectId: string, title = 'Issue') {
  const id = newId();
  run(s, 'issue.create', { id, projectId, title });
  return id;
}

describe('labels', () => {
  it('creates workspace and project labels and trims names', () => {
    const s = store();
    const p = createProject(s);
    const ws = createLabel(s, '  Bug ');
    const pl = createLabel(s, 'Drift', p);
    expect(s.get('labels', ws)).toMatchObject({ name: 'Bug', projectId: null });
    expect(s.get('labels', pl)).toMatchObject({ name: 'Drift', projectId: p });
  });

  it('FM-30: rejects case-insensitive duplicates and shadowing, naming the existing label', () => {
    const s = store();
    const p = createProject(s);
    createLabel(s, 'Bug');
    expectError(() => createLabel(s, 'bug'), 'conflict', 'A workspace label named "Bug" already exists.');
    expectError(() => createLabel(s, ' BUG ', p), 'conflict', 'A workspace label named "Bug" already exists.');
    createLabel(s, 'Drift', p);
    expectError(() => createLabel(s, 'drift', p), 'conflict', 'Everdrift already has a label named "Drift".');
    const other = createProject(s, 'rekky', 'Rekky');
    expect(() => createLabel(s, 'Drift', other)).not.toThrow();
  });

  it('FM-30: a workspace label cannot be created or renamed onto a project label of the same name', () => {
    const s = store();
    const p = createProject(s);
    createLabel(s, 'Drift', p);
    expectError(() => createLabel(s, 'drift'), 'conflict', 'Workspace label "drift" would clash with Everdrift\'s label "Drift".');
    const ws = createLabel(s, 'Other');
    expectError(() => run(s, 'label.update', { id: ws, name: 'DRIFT' }), 'conflict', 'Workspace label "DRIFT" would clash with Everdrift\'s label "Drift".');
  });

  it('rejects an empty or over-long name', () => {
    const s = store();
    expectError(() => createLabel(s, '   '), 'invalid', 'Label name is required.');
    expectError(() => createLabel(s, 'x'.repeat(41)), 'invalid', 'Label name must be 40 characters or fewer.');
  });

  it('adds and removes labels on an issue idempotently, keeping order', () => {
    const s = store();
    const p = createProject(s);
    const a = createLabel(s, 'A');
    const b = createLabel(s, 'B', p);
    const i = createIssue(s, p);
    run(s, 'issue.update', { id: i, addLabelIds: [b, a, b] });
    expect(s.get('issues', i)!.labelIds).toEqual([b, a]);
    run(s, 'issue.update', { id: i, addLabelIds: [a], removeLabelIds: [b, newId()] });
    expect(s.get('issues', i)!.labelIds).toEqual([a]);
  });

  it('records a labelIds diff when labels change, and nothing when the result is unchanged', () => {
    const s = store();
    const p = createProject(s);
    const a = createLabel(s, 'A');
    const b = createLabel(s, 'B');
    const i = createIssue(s, p);
    const [change] = run(s, 'issue.update', { id: i, addLabelIds: [a] }, NOW + 1);
    expect(change).toEqual({
      entityType: 'issues',
      entityId: i,
      op: 'update',
      diff: { labelIds: [[], [a]], updatedAt: [NOW, NOW + 1] },
    });
    // Adding a label already present and removing one that is absent changes nothing.
    expect(run(s, 'issue.update', { id: i, addLabelIds: [a], removeLabelIds: [b] }, NOW + 2)).toEqual([]);
    expect(s.get('issues', i)!.updatedAt).toBe(NOW + 1);
    expect(s.get('issues', i)!.labelIds).toEqual([a]);
  });

  it('refuses a label from another project and a deleted label (FM-29)', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const foreign = createLabel(s, 'Theirs', other);
    const i = createIssue(s, p);
    expectError(() => run(s, 'issue.update', { id: i, addLabelIds: [foreign] }), 'invalid', 'Label "Theirs" belongs to Rekky, not Everdrift.');
    const gone = createLabel(s, 'Gone');
    run(s, 'label.delete', { id: gone });
    expectError(() => run(s, 'issue.update', { id: i, addLabelIds: [gone] }), 'not_found', 'That label was deleted.');
  });

  it('issue.create accepts labelIds with the same checks', () => {
    const s = store();
    const p = createProject(s);
    const a = createLabel(s, 'A');
    const id = newId();
    run(s, 'issue.create', { id, projectId: p, title: 'With labels', labelIds: [a, a] });
    expect(s.get('issues', id)!.labelIds).toEqual([a]);
    const other = createProject(s, 'rekky', 'Rekky');
    const foreign = createLabel(s, 'Theirs', other);
    expectError(() => run(s, 'issue.create', { id: newId(), projectId: p, title: 'x', labelIds: [foreign] }), 'invalid', 'Label "Theirs" belongs to Rekky, not Everdrift.');
    const gone = createLabel(s, 'Gone');
    run(s, 'label.delete', { id: gone });
    expectError(() => run(s, 'issue.create', { id: newId(), projectId: p, title: 'x', labelIds: [gone] }), 'not_found', 'That label was deleted.');
  });

  it('FM-29: label.delete also strips trashed issues so restore cannot revive the label', () => {
    const s = store();
    const p = createProject(s);
    const a = createLabel(s, 'A');
    const i = createIssue(s, p);
    run(s, 'issue.update', { id: i, addLabelIds: [a] });
    run(s, 'issue.delete', { id: i });
    run(s, 'label.delete', { id: a });
    run(s, 'issue.restore', { id: i });
    expect(s.get('issues', i)!.labelIds).toEqual([]);
  });

  it('label.delete strips the label from every live issue', () => {
    const s = store();
    const p = createProject(s);
    const a = createLabel(s, 'A');
    const b = createLabel(s, 'B');
    const i1 = createIssue(s, p, 'one');
    const i2 = createIssue(s, p, 'two');
    run(s, 'issue.update', { id: i1, addLabelIds: [a, b] });
    run(s, 'issue.update', { id: i2, addLabelIds: [a] });
    run(s, 'label.delete', { id: a });
    expect(s.get('labels', a)!.deletedAt).toBe(NOW);
    expect(s.get('issues', i1)!.labelIds).toEqual([b]);
    expect(s.get('issues', i2)!.labelIds).toEqual([]);
  });

  it('label.update renames with the same uniqueness rule', () => {
    const s = store();
    createLabel(s, 'Bug');
    const f = createLabel(s, 'Feature');
    expectError(() => run(s, 'label.update', { id: f, name: 'BUG' }), 'conflict', 'A workspace label named "Bug" already exists.');
    run(s, 'label.update', { id: f, name: 'Feat', color: '#47d7ff' });
    expect(s.get('labels', f)).toMatchObject({ name: 'Feat', color: '#47d7ff' });
  });
});

describe('trashed issues are read-only (FM-33)', () => {
  it('rejects updates and comment changes on a trashed issue but allows restore', () => {
    const s = store(true);
    const p = createProject(s);
    const i = createIssue(s, p);
    const c = newId();
    run(s, 'comment.create', { id: c, issueId: i, body: 'hi' });
    run(s, 'issue.delete', { id: i });
    expectError(() => run(s, 'issue.update', { id: i, title: 'x' }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => run(s, 'comment.create', { id: newId(), issueId: i, body: 'x' }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => run(s, 'comment.update', { id: c, body: 'x' }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => run(s, 'comment.delete', { id: c }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    run(s, 'issue.restore', { id: i });
    expect(() => run(s, 'issue.update', { id: i, title: 'back' })).not.toThrow();
  });
});

describe('issue.reorder (FM-31)', () => {
  const order = (s: MemoryStore, p: string) =>
    s
      .find('issues', { projectId: p })
      .filter((i) => !i.deletedAt)
      .sort((a, b) => (a.sortOrder < b.sortOrder ? -1 : 1))
      .map((i) => i.title);

  it('moves an issue between two neighbours, to the top, and to the bottom', () => {
    const s = store();
    const p = createProject(s);
    const c = createIssue(s, p, 'c'); // newest first: c is created first so ends last
    const b = createIssue(s, p, 'b');
    const a = createIssue(s, p, 'a');
    expect(order(s, p)).toEqual(['a', 'b', 'c']);
    run(s, 'issue.reorder', { id: c, beforeId: a, afterId: b });
    expect(order(s, p)).toEqual(['a', 'c', 'b']);
    run(s, 'issue.reorder', { id: b });
    expect(order(s, p)).toEqual(['b', 'a', 'c']);
    run(s, 'issue.reorder', { id: b, beforeId: c, afterId: null });
    expect(order(s, p)).toEqual(['a', 'c', 'b']);
  });

  it('does not throw when neighbours share a sort key', () => {
    const s = store();
    const p = createProject(s);
    const x = createIssue(s, p, 'x');
    const y = createIssue(s, p, 'y');
    const z = createIssue(s, p, 'z');
    s.update('issues', y, { sortOrder: s.get('issues', x)!.sortOrder });
    expect(() => run(s, 'issue.reorder', { id: z, beforeId: x, afterId: y })).not.toThrow();
    expect(s.get('issues', z)!.sortOrder > s.get('issues', x)!.sortOrder).toBe(true);
  });

  it('refuses trashed or cross-project neighbours', () => {
    const s = store();
    const p = createProject(s);
    const q = createProject(s, 'rekky', 'Rekky');
    const a = createIssue(s, p, 'a');
    const t = createIssue(s, p, 't');
    const f = createIssue(s, q, 'f');
    run(s, 'issue.delete', { id: t });
    expectError(() => run(s, 'issue.reorder', { id: a, beforeId: t }), 'invalid', 'Can only reorder next to live issues in the same project.');
    expectError(() => run(s, 'issue.reorder', { id: a, afterId: f }), 'invalid', 'Can only reorder next to live issues in the same project.');
  });
});

describe('issue.bulkUpdate (FM-32)', () => {
  it('applies one patch to every issue in one go', () => {
    const s = store();
    const p = createProject(s);
    const l = createLabel(s, 'L');
    const ids = [createIssue(s, p, '1'), createIssue(s, p, '2')];
    const done = statusNamed(s, p, 'Done');
    const changes = run(s, 'issue.bulkUpdate', { ids, patch: { priority: 2, statusId: done.id, addLabelIds: [l] } });
    expect(changes).toHaveLength(2);
    for (const id of ids) expect(s.get('issues', id)).toMatchObject({ priority: 2, statusId: done.id, labelIds: [l], completedAt: NOW });
  });

  it('rejects the whole batch when one issue is trashed, naming it', () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p, 'a');
    const b = createIssue(s, p, 'b');
    run(s, 'issue.delete', { id: b });
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { priority: 1 } }), 'invalid', /is in the trash/);
    expect(s.get('issues', a)!.priority).toBe(0);
  });

  it('rejects statusId across projects and empty patches', () => {
    const s = store();
    const p = createProject(s);
    const q = createProject(s, 'rekky', 'Rekky');
    const a = createIssue(s, p);
    const b = createIssue(s, q);
    expectError(
      () => run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { statusId: statusNamed(s, p, 'Done').id } }),
      'invalid',
      'Statuses belong to one project; set status per project or by category.',
    );
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [a], patch: {} }), 'invalid', 'Nothing to change.');
  });
});

describe('parent (sub-issues)', () => {
  const parentOf = (s: MemoryStore, id: string) => s.get('issues', id)!.parentId;

  it('sets, changes and clears a parent, on create and on update', () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p, 'A');
    const b = createIssue(s, p, 'B');
    const c = newId();
    run(s, 'issue.create', { id: c, projectId: p, title: 'C', parentId: a });
    expect(parentOf(s, c)).toBe(a);
    run(s, 'issue.update', { id: c, parentId: b });
    expect(parentOf(s, c)).toBe(b);
    run(s, 'issue.update', { id: c, title: 'C2' });
    expect(parentOf(s, c)).toBe(b);
    run(s, 'issue.update', { id: c, parentId: null });
    expect(parentOf(s, c)).toBeNull();
  });

  it('rejects an issue as its own parent', () => {
    const s = store(true);
    const a = createIssue(s, createProject(s));
    expectError(() => run(s, 'issue.update', { id: a, parentId: a }), 'invalid', "An issue can't be its own parent.");
  });

  it('rejects a loop through the descendants with the formatted ids (FM-37, review focus 1)', () => {
    const s = store(true);
    const p = createProject(s, 'slate', 'Slate');
    const a = createIssue(s, p, 'A'); // SLATE-1
    const b = createIssue(s, p, 'B'); // SLATE-2
    const c = createIssue(s, p, 'C'); // SLATE-3
    run(s, 'issue.update', { id: b, parentId: a });
    run(s, 'issue.update', { id: c, parentId: b });
    expectError(() => run(s, 'issue.update', { id: a, parentId: c }), 'invalid', 'That would make a loop: SLATE-3 is already under SLATE-1.');
    expectError(() => run(s, 'issue.update', { id: a, parentId: b }), 'invalid', 'That would make a loop: SLATE-2 is already under SLATE-1.');
    expect(parentOf(s, a)).toBeNull();
    // Re-parenting down the same chain from the other side is fine.
    expect(() => run(s, 'issue.update', { id: c, parentId: a })).not.toThrow();
  });

  it('FM-37: two clients that each saw no cycle cannot both win; the server checks its current state', () => {
    const server = store(true);
    const p = createProject(server, 'slate', 'Slate');
    const a = createIssue(server, p);
    const b = createIssue(server, p);
    // Each client's own view is acyclic, so each accepts its edit optimistically.
    const clientOne = MemoryStore.fromRows(server.toRows());
    const clientTwo = MemoryStore.fromRows(server.toRows());
    expect(() => run(clientOne, 'issue.update', { id: a, parentId: b })).not.toThrow();
    expect(() => run(clientTwo, 'issue.update', { id: b, parentId: a })).not.toThrow();
    // The server applies them in arrival order; the second is rejected, so no cycle is ever written.
    run(server, 'issue.update', { id: a, parentId: b });
    expectError(() => run(server, 'issue.update', { id: b, parentId: a }), 'invalid', 'That would make a loop: SLATE-1 is already under SLATE-2.');
    expect(parentOf(server, a)).toBe(b);
    expect(parentOf(server, b)).toBeNull();
  });

  it('walks up through a trashed ancestor, so a loop cannot hide behind the trash', () => {
    const s = store(true);
    const p = createProject(s, 'slate', 'Slate');
    const a = createIssue(s, p);
    const b = createIssue(s, p);
    const c = createIssue(s, p);
    run(s, 'issue.update', { id: b, parentId: a });
    run(s, 'issue.update', { id: c, parentId: b });
    run(s, 'issue.delete', { id: b });
    expectError(() => run(s, 'issue.update', { id: a, parentId: c }), 'invalid', 'That would make a loop: SLATE-3 is already under SLATE-1.');
  });

  it('rejects a trashed or unknown parent, and a parent on a trashed child', () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p);
    const b = createIssue(s, p);
    run(s, 'issue.delete', { id: a });
    expectError(() => run(s, 'issue.update', { id: b, parentId: a }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => run(s, 'issue.create', { id: newId(), projectId: p, title: 'x', parentId: a }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => run(s, 'issue.update', { id: b, parentId: newId() }), 'not_found', /No issue with id/);
    expectError(() => run(s, 'issue.update', { id: a, parentId: b }), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
  });

  it('allows a parent in another project', () => {
    const s = store(true);
    const p1 = createProject(s, 'everdrift', 'Everdrift');
    const p2 = createProject(s, 'seating', 'Seating');
    const parent = createIssue(s, p1);
    const child = createIssue(s, p2);
    run(s, 'issue.update', { id: child, parentId: parent });
    expect(parentOf(s, child)).toBe(parent);
    expect(childrenOf(s, parent).map((i) => i.id)).toEqual([child]);
  });

  it('childrenOf returns live children by sortOrder; subIssueProgress ignores canceled and trashed ones', () => {
    const s = store(true);
    const p = createProject(s);
    const parent = createIssue(s, p, 'Parent');
    const kids = ['k1', 'k2', 'k3', 'k4', 'k5'].map((t) => {
      const id = newId();
      run(s, 'issue.create', { id, projectId: p, title: t, parentId: parent });
      return id;
    });
    expect(subIssueProgress(s, parent)).toEqual({ done: 0, total: 5 });
    run(s, 'issue.update', { id: kids[0], statusId: statusNamed(s, p, 'Done').id });
    run(s, 'issue.update', { id: kids[1], statusId: statusNamed(s, p, 'Canceled').id });
    run(s, 'issue.update', { id: kids[2], statusId: statusNamed(s, p, 'In Progress').id });
    run(s, 'issue.delete', { id: kids[3] });
    expect(subIssueProgress(s, parent)).toEqual({ done: 1, total: 3 });
    // Newest issues sort first (generateKeyBetween(null, first)); the trashed child is not listed.
    expect(childrenOf(s, parent).map((i) => i.title)).toEqual(['k5', 'k3', 'k2', 'k1']);
    expect(subIssueProgress(s, kids[0])).toEqual({ done: 0, total: 0 });
  });
});

describe('relations', () => {
  const rel = (s: MemoryStore) => s.find('relations').filter((r) => r.deletedAt === null);
  const link = (s: MemoryStore, issueId: string, relatedIssueId: string, kind: string) => {
    const id = newId();
    run(s, 'relation.create', { id, issueId, relatedIssueId, kind });
    return id;
  };

  it('creating the same relation twice leaves one row', () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p);
    const b = createIssue(s, p);
    const first = link(s, a, b, 'blocks');
    const second = newId();
    const changes = run(s, 'relation.create', { id: second, issueId: a, relatedIssueId: b, kind: 'blocks' });
    expect(changes).toEqual([]);
    expect(rel(s)).toHaveLength(1);
    expect(rel(s)[0]).toMatchObject({ id: first, issueId: a, relatedIssueId: b, kind: 'blocks' });
    // The reverse of an asymmetric kind is a different relation.
    link(s, b, a, 'blocks');
    expect(rel(s)).toHaveLength(2);
  });

  it("'related' is symmetric: the reverse pair is the same relation", () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p);
    const b = createIssue(s, p);
    link(s, a, b, 'related');
    expect(run(s, 'relation.create', { id: newId(), issueId: b, relatedIssueId: a, kind: 'related' })).toEqual([]);
    expect(rel(s)).toHaveLength(1);
    // A different kind between the same pair is its own relation.
    link(s, a, b, 'blocks');
    expect(rel(s)).toHaveLength(2);
  });

  it('rejects a self-relation, an unknown kind, and a trashed or unknown issue on either end', () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p);
    const b = createIssue(s, p);
    expectError(() => link(s, a, a, 'blocks'), 'invalid', "An issue can't relate to itself.");
    expectError(() => link(s, a, b, 'depends'), 'invalid', /kind/);
    run(s, 'issue.delete', { id: b });
    expectError(() => link(s, a, b, 'blocks'), 'invalid', 'EVERDRIFT-2 is in the trash. Restore it first.');
    expectError(() => link(s, b, a, 'blocks'), 'invalid', 'EVERDRIFT-2 is in the trash. Restore it first.');
    expectError(() => link(s, a, newId(), 'blocks'), 'not_found', /No issue with id/);
    expect(rel(s)).toHaveLength(0);
  });

  it('delete soft-deletes and is idempotent; a deleted relation can be created again', () => {
    const s = store(true);
    const p = createProject(s);
    const a = createIssue(s, p);
    const b = createIssue(s, p);
    const r = link(s, a, b, 'blocks');
    const first = run(s, 'relation.delete', { id: r }, NOW + 1);
    expect(first).toHaveLength(1);
    expect(s.get('relations', r)!.deletedAt).toBe(NOW + 1);
    expect(run(s, 'relation.delete', { id: r }, NOW + 2)).toEqual([]);
    expect(s.get('relations', r)!.deletedAt).toBe(NOW + 1);
    expectError(() => run(s, 'relation.delete', { id: newId() }), 'not_found', /No relation with id/);
    link(s, a, b, 'blocks');
    expect(rel(s)).toHaveLength(1);
  });

  it('relationsFor buckets both directions and keeps trashed issues (FM-41)', () => {
    const s = store(true);
    const p = createProject(s);
    const [x, blocked, blocker, rel1, rel2, dupOf, dupe, other] = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => createIssue(s, p, `i${n}`));
    const r = {
      blocks: link(s, x, blocked, 'blocks'),
      blockedBy: link(s, blocker, x, 'blocks'),
      related1: link(s, x, rel1, 'related'),
      related2: link(s, rel2, x, 'related'),
      duplicateOf: link(s, x, dupOf, 'duplicate_of'),
      duplicates: link(s, dupe, x, 'duplicate_of'),
    };
    link(s, other, blocked, 'blocks');
    const gone = link(s, x, other, 'blocks');
    run(s, 'relation.delete', { id: gone });
    run(s, 'issue.delete', { id: dupe });
    const ids = (list: { issue: { id: string }; relationId: string }[]) => list.map((e) => [e.issue.id, e.relationId]);
    const got = relationsFor(s, x);
    expect(ids(got.blocks)).toEqual([[blocked, r.blocks]]);
    expect(ids(got.blockedBy)).toEqual([[blocker, r.blockedBy]]);
    expect(new Set(ids(got.related).map((e) => e.join()))).toEqual(new Set([[rel1, r.related1].join(), [rel2, r.related2].join()]));
    expect(ids(got.duplicateOf)).toEqual([[dupOf, r.duplicateOf]]);
    expect(ids(got.duplicates)).toEqual([[dupe, r.duplicates]]);
    expect(s.get('issues', dupe)!.deletedAt).not.toBeNull();
    expect(relationsFor(s, other)).toMatchObject({ blocks: [{ issue: { id: blocked } }], blockedBy: [], related: [] });
  });
});

describe('attachments', () => {
  const FILE_ID = '0198aaaa-bbbb-7ccc-8ddd-eeeeffff0000';
  const att = (s: MemoryStore, issueId: string, over: Record<string, unknown> = {}) => {
    const id = (over.id as string | undefined) ?? newId();
    run(s, 'attachment.create', { id, issueId, kind: 'link', title: 'Design doc', url: 'https://example.com/doc', ...over });
    return id;
  };
  /** The shape the upload route produces: the file id is the attachment id, in both the url and the key. */
  const fileAtt = (over: Record<string, unknown> = {}) => {
    const id = newId();
    return { id, kind: 'file', title: 'shot.png', url: `/api/w/my-ws/files/${id}`, r2Key: `ws/my-ws/${id}`, size: 1234, mime: 'image/png', ...over };
  };

  it('creates link, pull_request and commit attachments and trims the title', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    const a = att(s, i, { title: '  Design doc  ' });
    const pr = att(s, i, { kind: 'pull_request', url: 'https://github.com/o/r/pull/3', meta: { state: 'open' } });
    const c = att(s, i, { kind: 'commit', url: 'http://git.example/c/abc' });
    expect(s.get('attachments', a)).toMatchObject({ issueId: i, kind: 'link', title: 'Design doc', url: 'https://example.com/doc', r2Key: null, size: null, mime: null, meta: {}, deletedAt: null });
    expect(s.get('attachments', pr)!.meta).toEqual({ state: 'open' });
    expect(s.get('attachments', c)!.kind).toBe('commit');
  });

  it('creates a file attachment with r2Key, size and mime when the url is the workspace file path', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    const f = fileAtt();
    const a = att(s, i, f);
    expect(s.get('attachments', a)).toMatchObject({ kind: 'file', url: f.url, r2Key: f.r2Key, size: 1234, mime: 'image/png' });
    // r2Key is optional.
    expect(() => att(s, i, fileAtt({ r2Key: undefined }))).not.toThrow();
  });

  it('rejects javascript:, data: and other non-http urls for links, PRs and commits', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    for (const kind of ['link', 'pull_request', 'commit']) {
      for (const url of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>1</script>', 'ftp://x/y', '//evil.example/x', 'not a url', '/api/w/a/files/' + FILE_ID]) {
        expectError(() => att(s, i, { kind, url }), 'invalid', /http/);
      }
    }
    expect(s.find('attachments')).toHaveLength(0);
  });

  it('rejects a file url that is not a workspace file path, including foreign hosts and traversal', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    for (const url of [
      'https://example.com/a.png',
      `https://evil.example/api/w/x/files/${FILE_ID}`,
      `/api/w/x/files/${FILE_ID}/../../secret`,
      '/api/w/x/files/not-a-uuid',
      `/api/w/a/b/files/${FILE_ID}`,
      `/api/w//files/${FILE_ID}`,
      'javascript:alert(1)',
    ]) {
      expectError(() => att(s, i, { kind: 'file', title: 'f', url }), 'invalid', '/api/w/<workspace>/files/<id>');
    }
  });

  it('canonicalizes link urls and keeps file fields to file attachments', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    const a = att(s, i, { url: '  HTTPS://Example.COM  ' });
    expect(s.get('attachments', a)!.url).toBe('https://example.com/');
    const pr = att(s, i, { kind: 'pull_request', url: 'https://github.com/o/r/pull/3?x=1#top' });
    expect(s.get('attachments', pr)!.url).toBe('https://github.com/o/r/pull/3?x=1#top');
    for (const extra of [{ r2Key: 'ws/w/x' }, { size: 10 }, { mime: 'text/html' }]) {
      expectError(() => att(s, i, extra), 'invalid', 'r2Key, size and mime are only for file attachments.');
    }
    expect(() => att(s, i, { r2Key: null, size: null, mime: null })).not.toThrow();
  });

  it('a file attachment must name its own id in the url and the key, so it cannot point at someone else\'s upload', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    const other = newId();
    expectError(() => att(s, i, fileAtt({ url: `/api/w/my-ws/files/${other}` })), 'invalid', "URL must end in the attachment's own id.");
    for (const r2Key of [`ws/my-ws/${other}`, `my-ws/${newId()}`, 'ws//x', 'ws/a/b/c', `other/my-ws/${other}`]) {
      expectError(() => att(s, i, fileAtt({ r2Key })), 'invalid', 'r2Key must be ws/<workspace>/<id>.');
    }
    expect(s.find('attachments')).toHaveLength(0);
  });

  it('a file attachment id is lowercase, like the upload route and its R2 key; other kinds take any UUID', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    const id = newId();
    const upper = id.toUpperCase();
    expectError(
      () => att(s, i, fileAtt({ id: upper, url: `/api/w/my-ws/files/${id}`, r2Key: `ws/my-ws/${id}` })),
      'invalid',
      "A file attachment's id must be lowercase.",
    );
    expect(s.find('attachments')).toHaveLength(0);
    expect(() => att(s, i, { id: upper })).not.toThrow();
  });

  it('enforces title length, the 25 MB size limit, and an unknown kind', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    expectError(() => att(s, i, { title: '   ' }), 'invalid', 'Title is required.');
    expectError(() => att(s, i, { title: 'x'.repeat(201) }), 'invalid', 'Title must be 200 characters or fewer.');
    expectError(() => att(s, i, fileAtt({ size: 26_214_401 })), 'invalid', /25 MB/);
    expectError(() => att(s, i, fileAtt({ size: -1 })), 'invalid', /size/);
    expect(() => att(s, i, fileAtt({ size: 26_214_400 }))).not.toThrow();
    expectError(() => att(s, i, { kind: 'video' }), 'invalid', /kind must be one of: file, link, pull_request, commit/);
  });

  it('rejects an attachment on a trashed or unknown issue (FM-33, FM-41)', () => {
    const s = store(true);
    const p = createProject(s);
    const i = createIssue(s, p);
    run(s, 'issue.delete', { id: i });
    expectError(() => att(s, i), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => att(s, newId()), 'not_found', /No issue with id/);
    expect(s.find('attachments')).toHaveLength(0);
  });

  it('delete soft-deletes and is idempotent, also after the issue is trashed (FM-41)', () => {
    const s = store(true);
    const p = createProject(s);
    const i = createIssue(s, p);
    const a = att(s, i);
    run(s, 'issue.delete', { id: i });
    expect(run(s, 'attachment.delete', { id: a }, NOW + 1)).toHaveLength(1);
    expect(s.get('attachments', a)!.deletedAt).toBe(NOW + 1);
    expect(run(s, 'attachment.delete', { id: a }, NOW + 2)).toEqual([]);
    expectError(() => run(s, 'attachment.delete', { id: newId() }), 'not_found', /No attachment with id/);
  });

  it('updateMeta merges keys, keeps the others, and rejects a deleted attachment', () => {
    const s = store();
    const p = createProject(s);
    const i = createIssue(s, p);
    const a = att(s, i, { kind: 'pull_request', url: 'https://github.com/o/r/pull/3', meta: { state: 'open', checks: 'pending' } });
    run(s, 'attachment.updateMeta', { id: a, meta: { state: 'merged', mergedBy: 'miles' } }, NOW + 1);
    expect(s.get('attachments', a)!.meta).toEqual({ state: 'merged', checks: 'pending', mergedBy: 'miles' });
    expect(run(s, 'attachment.updateMeta', { id: a, meta: { state: 'merged' } }, NOW + 2)).toEqual([]);
    run(s, 'attachment.delete', { id: a });
    expectError(() => run(s, 'attachment.updateMeta', { id: a, meta: { state: 'open' } }), 'not_found', /No attachment with id/);
    expectError(() => run(s, 'attachment.updateMeta', { id: newId(), meta: {} }), 'not_found', /No attachment with id/);
  });
});

describe('issue.move (FM-38)', () => {
  const move = (s: MemoryStore, id: string, projectId: string, extra: Record<string, unknown> = {}, now = NOW + 1) =>
    run(s, 'issue.move', { id, projectId, aliasId: newId(), ...extra }, now);
  const aliases = (s: MemoryStore) => s.find('issueAliases').filter((a) => a.deletedAt === null);

  it('assigns the next number in the target on an authoritative store and writes the alias with the formatted old id', () => {
    const s = store(true);
    const from = createProject(s, 'everdrift', 'Everdrift');
    const to = createProject(s, 'rekky', 'Rekky');
    createIssue(s, to);
    createIssue(s, from);
    const i = createIssue(s, from);
    const aliasId = newId();
    run(s, 'issue.move', { id: i, projectId: to, aliasId }, NOW + 1);
    expect(s.get('issues', i)).toMatchObject({ projectId: to, number: 2 });
    expect(s.get('projects', to)!.nextNumber).toBe(3);
    expect(s.get('projects', from)!.nextNumber).toBe(3);
    expect(aliases(s)).toMatchObject([{ id: aliasId, legacyId: 'EVERDRIFT-2', issueId: i }]);
  });

  it('shows no number on an optimistic store, and still writes the alias when the old number was known', () => {
    const s = store(false);
    const from = createProject(s, 'everdrift', 'Everdrift');
    const to = createProject(s, 'rekky', 'Rekky');
    const i = createIssue(s, from);
    // An optimistic create has no number, so there is nothing to alias.
    move(s, i, to);
    expect(s.get('issues', i)!.number).toBeNull();
    expect(aliases(s)).toHaveLength(0);
    // A numbered issue (as the replica holds it after a snapshot) keeps the alias and goes to KEY-?.
    s.update('issues', i, { number: 7 });
    const aliasId = newId();
    run(s, 'issue.move', { id: i, projectId: from, aliasId }, NOW + 2);
    expect(s.get('issues', i)).toMatchObject({ projectId: from, number: null });
    expect(aliases(s)).toMatchObject([{ id: aliasId, legacyId: 'REKKY-7' }]);
  });

  it('client and server agree on the alias row when the same aliasId is used', () => {
    const server = store(true);
    const from = createProject(server);
    const to = createProject(server, 'rekky', 'Rekky');
    const i = createIssue(server, from);
    const client = MemoryStore.fromRows(server.toRows(), { authoritative: false });
    const aliasId = newId();
    run(client, 'issue.move', { id: i, projectId: to, aliasId }, NOW + 1);
    run(server, 'issue.move', { id: i, projectId: to, aliasId }, NOW + 1);
    expect(aliases(client)).toEqual(aliases(server));
  });

  it('rejects a move to the same project, naming it, and a trashed or unknown issue or project', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const i = createIssue(s, from);
    expectError(() => move(s, i, from), 'invalid', 'Already in Everdrift.');
    expectError(() => move(s, i, newId()), 'not_found', /No project with id/);
    run(s, 'issue.delete', { id: i });
    expectError(() => move(s, i, to), 'invalid', 'EVERDRIFT-1 is in the trash. Restore it first.');
    expectError(() => move(s, newId(), to), 'not_found', /No issue with id/);
    expect(aliases(s)).toHaveLength(0);
    expect(s.get('projects', to)!.nextNumber).toBe(1);
  });

  it('maps the status by name, then by category, then to the target default', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const nameOf = (i: string) => s.get('statuses', s.get('issues', i)!.statusId)!.name;
    const inStatus = (name: string) => {
      const i = createIssue(s, from);
      run(s, 'issue.update', { id: i, statusId: statusNamed(s, from, name).id });
      return i;
    };
    const inProgress = inStatus('In Progress');
    const done = inStatus('Done');
    move(s, inProgress, to);
    expect(nameOf(inProgress)).toBe('In Progress');
    expect(s.get('issues', inProgress)!.startedAt).not.toBeNull();

    // Rename the target's "Done" and "Canceled" so names no longer match: the first status of the same category wins.
    s.update('statuses', statusNamed(s, to, 'Done').id, { name: 'Shipped' });
    move(s, done, to);
    expect(nameOf(done)).toBe('Shipped');
    expect(s.get('issues', done)!.completedAt).not.toBeNull();

    // A category the target lacks falls back to its default (the first unstarted status).
    const third = createProject(s, 'solo', 'Solo');
    for (const st of s.find('statuses', { projectId: third })) if (st.category === 'completed') s.update('statuses', st.id, { deletedAt: NOW });
    const finished = inStatus('Done');
    move(s, finished, third);
    expect(nameOf(finished)).toBe('Todo');
    expect(s.get('issues', finished)).toMatchObject({ completedAt: null, startedAt: null });
  });

  it('an explicit statusId in the target wins, and one from another project is rejected naming the valid ones', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const i = createIssue(s, from);
    const j = createIssue(s, from);
    move(s, i, to, { statusId: statusNamed(s, to, 'In Review').id });
    expect(s.get('statuses', s.get('issues', i)!.statusId)).toMatchObject({ name: 'In Review', projectId: to });
    expectError(() => move(s, j, to, { statusId: statusNamed(s, from, 'Done').id }), 'invalid', /not in Rekky\. Valid: /);
    expect(s.get('issues', j)!.projectId).toBe(from);
  });

  it('drops labels scoped to the old project, keeps workspace labels, clears the milestone, keeps parent and children', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const ws = createLabel(s, 'Bug');
    const scoped = createLabel(s, 'Drift', from);
    const parent = createIssue(s, from, 'parent');
    const i = createIssue(s, from, 'moved');
    const child = createIssue(s, from, 'child');
    run(s, 'issue.update', { id: i, addLabelIds: [scoped, ws], parentId: parent });
    run(s, 'issue.update', { id: child, parentId: i });
    s.update('issues', i, { milestoneId: newId() });
    move(s, i, to);
    expect(s.get('issues', i)).toMatchObject({ projectId: to, labelIds: [ws], milestoneId: null, parentId: parent });
    expect(s.get('issues', child)!.parentId).toBe(i);
    expect(childrenOf(s, i).map((c) => c.id)).toEqual([child]);
  });

  it('puts the issue at the top of the target project', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const a = createIssue(s, to);
    const b = createIssue(s, to);
    const i = createIssue(s, from);
    move(s, i, to);
    const order = [...s.find('issues', { projectId: to })].sort((x, y) => (x.sortOrder < y.sortOrder ? -1 : 1)).map((x) => x.id);
    expect(order).toEqual([i, b, a]);
  });

  it('moves again and back: every old id keeps pointing at the issue (FM-38)', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const i = createIssue(s, from);
    move(s, i, to);
    move(s, i, from, {}, NOW + 2);
    expect(s.get('issues', i)).toMatchObject({ projectId: from, number: 2 });
    expect(aliases(s).map((a) => [a.legacyId, a.issueId]).sort()).toEqual([['EVERDRIFT-1', i], ['REKKY-1', i]]);
  });

  it('records one issue change carrying the old and new project and number, and the alias insert', () => {
    const s = store(true);
    const from = createProject(s);
    const to = createProject(s, 'rekky', 'Rekky');
    const i = createIssue(s, from);
    const changes = move(s, i, to);
    const issue = changes.find((c) => c.entityType === 'issues')!;
    expect(issue.diff).toMatchObject({ projectId: [from, to] });
    expect(changes.filter((c) => c.entityType === 'issueAliases')).toHaveLength(1);
  });
});

describe('milestones', () => {
  const createMilestone = (s: MemoryStore, projectId: string, name: string, extra: Record<string, unknown> = {}, now = NOW) => {
    const id = newId();
    run(s, 'milestone.create', { id, projectId, name, ...extra }, now);
    return id;
  };
  const mkIssue = (s: MemoryStore, projectId: string, extra: Record<string, unknown> = {}) => {
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Issue', ...extra });
    return id;
  };

  it('creates a milestone with trimmed name, defaults and appended sort order', () => {
    const s = store();
    const p = createProject(s);
    const a = createMilestone(s, p, '  Alpha ');
    const b = createMilestone(s, p, 'Beta', { description: 'Second', startDate: '2026-10-01', targetDate: '2026-11-01' });
    expect(s.get('milestones', a)).toMatchObject({ projectId: p, name: 'Alpha', description: '', startDate: null, targetDate: null, deletedAt: null });
    expect(s.get('milestones', b)).toMatchObject({ name: 'Beta', description: 'Second', startDate: '2026-10-01', targetDate: '2026-11-01' });
    expect(milestonesFor(s, p).map((m) => m.name)).toEqual(['Alpha', 'Beta']);
  });

  it('rejects empty and over-long names and bad dates', () => {
    const s = store();
    const p = createProject(s);
    expectError(() => createMilestone(s, p, '   '), 'invalid', /Name is required\./);
    expectError(() => createMilestone(s, p, 'x'.repeat(81)), 'invalid', /80 characters or fewer/);
    expectError(() => createMilestone(s, p, 'A', { targetDate: '10/20/2026' }), 'invalid', /YYYY-MM-DD/);
    expectError(() => createMilestone(s, newId(), 'A'), 'not_found', /No project with id/);
  });

  it('requires startDate on or before targetDate (create and update)', () => {
    const s = store();
    const p = createProject(s);
    const msg = 'Start date must be on or before the target date.';
    expectError(() => createMilestone(s, p, 'A', { startDate: '2026-11-02', targetDate: '2026-11-01' }), 'invalid', msg);
    createMilestone(s, p, 'Same day', { startDate: '2026-11-01', targetDate: '2026-11-01' });
    const m = createMilestone(s, p, 'B', { startDate: '2026-10-01', targetDate: '2026-11-01' });
    expectError(() => run(s, 'milestone.update', { id: m, startDate: '2026-12-01' }), 'invalid', msg);
    expectError(() => run(s, 'milestone.update', { id: m, targetDate: '2026-09-01' }), 'invalid', msg);
    run(s, 'milestone.update', { id: m, startDate: '2026-08-01', targetDate: '2026-09-01' });
    expect(s.get('milestones', m)).toMatchObject({ startDate: '2026-08-01', targetDate: '2026-09-01' });
    // A date can be cleared; one date alone is always fine.
    run(s, 'milestone.update', { id: m, startDate: null });
    expect(s.get('milestones', m)!.startDate).toBeNull();
    run(s, 'milestone.update', { id: m, startDate: '2027-01-01', targetDate: null });
    expect(s.get('milestones', m)).toMatchObject({ startDate: '2027-01-01', targetDate: null });
  });

  it('names are unique per project, case-insensitively, naming the existing milestone', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const m = createMilestone(s, p, 'Beta');
    expectError(() => createMilestone(s, p, ' beta '), 'conflict', 'Everdrift already has a milestone named "Beta".');
    createMilestone(s, other, 'Beta'); // another project is fine
    const gamma = createMilestone(s, p, 'Gamma');
    expectError(() => run(s, 'milestone.update', { id: gamma, name: 'BETA' }), 'conflict', /named "Beta"/);
    run(s, 'milestone.update', { id: m, name: 'BETA' }); // itself is fine
    expect(s.get('milestones', m)!.name).toBe('BETA');
    // A deleted milestone frees its name.
    run(s, 'milestone.delete', { id: gamma });
    createMilestone(s, p, 'gamma');
  });

  it('update changes only what was sent and rejects a missing or deleted milestone', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Beta', { description: 'keep', targetDate: '2026-11-01' });
    const changes = run(s, 'milestone.update', { id: m, name: 'Beta 2' });
    expect(Object.keys(changes[0].diff).sort()).toEqual(['name', 'updatedAt']);
    expect(s.get('milestones', m)).toMatchObject({ name: 'Beta 2', description: 'keep', targetDate: '2026-11-01' });
    expectError(() => run(s, 'milestone.update', { id: newId(), name: 'x' }), 'not_found', /No milestone with id/);
    run(s, 'milestone.delete', { id: m });
    expectError(() => run(s, 'milestone.update', { id: m, name: 'x' }), 'not_found', 'That milestone was deleted.');
  });

  it('delete soft-deletes and clears milestoneId on every issue, trashed ones included (FM-48)', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Beta');
    const keep = createMilestone(s, p, 'Keep');
    const live1 = mkIssue(s, p, { milestoneId: m });
    const trashed = mkIssue(s, p, { milestoneId: m });
    const other = mkIssue(s, p, { milestoneId: keep });
    run(s, 'issue.delete', { id: trashed });
    const changes = run(s, 'milestone.delete', { id: m }, NOW + 5);
    expect(s.get('milestones', m)!.deletedAt).toBe(NOW + 5);
    expect(s.get('issues', live1)!.milestoneId).toBeNull();
    expect(s.get('issues', trashed)!.milestoneId).toBeNull();
    expect(s.get('issues', other)!.milestoneId).toBe(keep);
    expect(changes.filter((c) => c.entityType === 'issues')).toHaveLength(2);
    expect(milestonesFor(s, p).map((x) => x.id)).toEqual([keep]);
    // Restoring the trashed issue does not revive the deleted milestone's id.
    run(s, 'issue.restore', { id: trashed });
    expect(s.get('issues', trashed)!.milestoneId).toBeNull();
    expectError(() => run(s, 'milestone.delete', { id: m }), 'not_found', 'That milestone was deleted.');
  });

  it('reorder uses the issue.reorder contract: before/after neighbours, top by default', () => {
    const s = store();
    const p = createProject(s);
    const a = createMilestone(s, p, 'A');
    const b = createMilestone(s, p, 'B');
    const c = createMilestone(s, p, 'C');
    const order = () => milestonesFor(s, p).map((m) => m.name);
    run(s, 'milestone.reorder', { id: c, beforeId: a, afterId: b });
    expect(order()).toEqual(['A', 'C', 'B']);
    run(s, 'milestone.reorder', { id: b, beforeId: null, afterId: a });
    expect(order()).toEqual(['B', 'A', 'C']);
    run(s, 'milestone.reorder', { id: c });
    expect(order()).toEqual(['C', 'B', 'A']);
    run(s, 'milestone.reorder', { id: c, beforeId: a });
    expect(order()).toEqual(['B', 'A', 'C']);
  });

  it('reorder refuses neighbours that are deleted, missing or in another project', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const a = createMilestone(s, p, 'A');
    const b = createMilestone(s, p, 'B');
    const foreign = createMilestone(s, other, 'F');
    const gone = createMilestone(s, p, 'Gone');
    run(s, 'milestone.delete', { id: gone });
    const msg = 'Can only reorder next to live milestones in the same project.';
    expectError(() => run(s, 'milestone.reorder', { id: a, beforeId: foreign }), 'invalid', msg);
    expectError(() => run(s, 'milestone.reorder', { id: a, afterId: gone }), 'invalid', msg);
    expectError(() => run(s, 'milestone.reorder', { id: a, beforeId: newId() }), 'invalid', msg);
    expectError(() => run(s, 'milestone.reorder', { id: gone, beforeId: b }), 'not_found', 'That milestone was deleted.');
  });

  it('assigns on create, update (set and clear) and bulkUpdate', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Beta');
    const a = mkIssue(s, p, { milestoneId: m });
    const b = mkIssue(s, p);
    const c = mkIssue(s, p);
    expect(s.get('issues', a)!.milestoneId).toBe(m);
    expect(s.get('issues', b)!.milestoneId).toBeNull();
    run(s, 'issue.update', { id: b, milestoneId: m });
    expect(s.get('issues', b)!.milestoneId).toBe(m);
    run(s, 'issue.update', { id: b, milestoneId: null });
    expect(s.get('issues', b)!.milestoneId).toBeNull();
    run(s, 'issue.bulkUpdate', { ids: [b, c], patch: { milestoneId: m } });
    expect([b, c].map((id) => s.get('issues', id)!.milestoneId)).toEqual([m, m]);
    run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { milestoneId: null } });
    expect([a, b].map((id) => s.get('issues', id)!.milestoneId)).toEqual([null, null]);
  });

  it('refuses a milestone from another project, naming both', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const foreign = createMilestone(s, other, 'Beta');
    const msg = 'Milestone "Beta" is in Rekky, not Everdrift.';
    expectError(() => mkIssue(s, p, { milestoneId: foreign }), 'invalid', msg);
    const i = mkIssue(s, p);
    expectError(() => run(s, 'issue.update', { id: i, milestoneId: foreign }), 'invalid', msg);
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [i], patch: { milestoneId: foreign } }), 'invalid', msg);
    expect(s.get('issues', i)!.milestoneId).toBeNull();
  });

  it('refuses a deleted or missing milestone (FM-48)', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Beta');
    run(s, 'milestone.delete', { id: m });
    const i = mkIssue(s, p);
    expectError(() => run(s, 'issue.update', { id: i, milestoneId: m }), 'not_found', 'That milestone was deleted.');
    expectError(() => mkIssue(s, p, { milestoneId: m }), 'not_found', 'That milestone was deleted.');
    expectError(() => run(s, 'issue.update', { id: i, milestoneId: newId() }), 'not_found', /No milestone with id/);
  });

  it('refuses to set a milestone on a trashed issue', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Beta');
    const i = mkIssue(s, p);
    run(s, 'issue.delete', { id: i });
    expectError(() => run(s, 'issue.update', { id: i, milestoneId: m }), 'invalid', /is in the trash/);
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [i], patch: { milestoneId: m } }), 'invalid', /is in the trash/);
  });

  it('bulkUpdate with a milestone across projects is refused and applies nothing; clearing across projects is fine', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const m = createMilestone(s, p, 'Beta');
    const a = mkIssue(s, p);
    const b = mkIssue(s, other);
    expectError(
      () => run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { milestoneId: m } }),
      'invalid',
      'Milestones belong to one project; set the milestone per project.',
    );
    expect(s.get('issues', a)!.milestoneId).toBeNull();
    run(s, 'issue.update', { id: a, milestoneId: m });
    run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { milestoneId: null } });
    expect(s.get('issues', a)!.milestoneId).toBeNull();
  });

  it('a bulk failure on one issue applies nothing to the others', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Beta');
    const a = mkIssue(s, p);
    const b = mkIssue(s, p);
    run(s, 'milestone.delete', { id: m });
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { milestoneId: m } }), 'not_found', 'That milestone was deleted.');
    expect([a, b].map((id) => s.get('issues', id)!.milestoneId)).toEqual([null, null]);
  });

  describe('milestoneProgress', () => {
    const doneId = (s: MemoryStore, p: string) => statusNamed(s, p, 'Done').id;
    const canceledId = (s: MemoryStore, p: string) => statusNamed(s, p, 'Canceled').id;

    it('is zero with a null percent when the milestone has no issues', () => {
      const s = store();
      const p = createProject(s);
      const m = createMilestone(s, p, 'Beta');
      expect(milestoneProgress(s, m)).toEqual({ total: 0, completed: 0, canceled: 0, open: 0, percent: null });
    });

    it('has a null percent, not NaN or 100, when every issue is canceled', () => {
      const s = store();
      const p = createProject(s);
      const m = createMilestone(s, p, 'Beta');
      mkIssue(s, p, { milestoneId: m, statusId: canceledId(s, p) });
      mkIssue(s, p, { milestoneId: m, statusId: canceledId(s, p) });
      expect(milestoneProgress(s, m)).toEqual({ total: 2, completed: 0, canceled: 2, open: 0, percent: null });
    });

    it('counts 2 done, 1 canceled, 1 open as 67%', () => {
      const s = store();
      const p = createProject(s);
      const m = createMilestone(s, p, 'Beta');
      mkIssue(s, p, { milestoneId: m, statusId: doneId(s, p) });
      mkIssue(s, p, { milestoneId: m, statusId: doneId(s, p) });
      mkIssue(s, p, { milestoneId: m, statusId: canceledId(s, p) });
      mkIssue(s, p, { milestoneId: m });
      mkIssue(s, p); // not in the milestone
      expect(milestoneProgress(s, m)).toEqual({ total: 4, completed: 2, canceled: 1, open: 1, percent: 67 });
    });

    it('is 0% when nothing is done and 100% when everything counted is done', () => {
      const s = store();
      const p = createProject(s);
      const m = createMilestone(s, p, 'Beta');
      mkIssue(s, p, { milestoneId: m });
      expect(milestoneProgress(s, m).percent).toBe(0);
      const n = createMilestone(s, p, 'Next');
      mkIssue(s, p, { milestoneId: n, statusId: doneId(s, p) });
      mkIssue(s, p, { milestoneId: n, statusId: canceledId(s, p) });
      expect(milestoneProgress(s, n)).toEqual({ total: 2, completed: 1, canceled: 1, open: 0, percent: 100 });
    });

    it('excludes trashed issues', () => {
      const s = store();
      const p = createProject(s);
      const m = createMilestone(s, p, 'Beta');
      const done = mkIssue(s, p, { milestoneId: m, statusId: doneId(s, p) });
      mkIssue(s, p, { milestoneId: m });
      expect(milestoneProgress(s, m).total).toBe(2);
      run(s, 'issue.delete', { id: done });
      expect(milestoneProgress(s, m)).toEqual({ total: 1, completed: 0, canceled: 0, open: 1, percent: 0 });
    });
  });

  it('moving an issue to another project still clears its milestone', () => {
    const s = store(true);
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const m = createMilestone(s, p, 'Beta');
    const i = mkIssue(s, p, { milestoneId: m });
    run(s, 'issue.move', { id: i, projectId: other, aliasId: newId() });
    expect(s.get('issues', i)!.milestoneId).toBeNull();
  });
});

describe('statuses', () => {
  const orderOf = (s: MemoryStore, projectId: string) =>
    s.find('statuses', { projectId }).filter((x) => x.deletedAt === null).sort((a, b) => (a.sortOrder < b.sortOrder ? -1 : 1)).map((x) => x.name);
  const createStatus = (s: MemoryStore, projectId: string, name: string, category = 'started', extra: Record<string, unknown> = {}) => {
    const id = newId();
    run(s, 'status.create', { id, projectId, name, color: '#112233', category, ...extra });
    return id;
  };
  const mkIssue = (s: MemoryStore, projectId: string, statusName: string, now = NOW) => {
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Issue', statusId: statusNamed(s, projectId, statusName).id }, now);
    return id;
  };

  it('creates a status appended after the last status of its category, trimming the name', () => {
    const s = store();
    const p = createProject(s);
    const qa = createStatus(s, p, '  QA ', 'started');
    expect(s.get('statuses', qa)).toMatchObject({ projectId: p, name: 'QA', color: '#112233', category: 'started', deletedAt: null });
    expect(orderOf(s, p)).toEqual(['Backlog', 'Todo', 'In Progress', 'In Review', 'QA', 'Done', 'Canceled']);
    createStatus(s, p, 'Shipped', 'completed');
    createStatus(s, p, 'Icebox', 'backlog');
    expect(orderOf(s, p)).toEqual(['Backlog', 'Icebox', 'Todo', 'In Progress', 'In Review', 'QA', 'Done', 'Shipped', 'Canceled']);
  });

  it('create validates the name, color, category and project', () => {
    const s = store();
    const p = createProject(s);
    const id = () => newId();
    expectError(() => run(s, 'status.create', { id: id(), projectId: p, name: '  ', color: '#112233', category: 'started' }), 'invalid', /name/i);
    expectError(() => run(s, 'status.create', { id: id(), projectId: p, name: 'x'.repeat(41), color: '#112233', category: 'started' }), 'invalid', /40 characters/);
    expectError(() => run(s, 'status.create', { id: id(), projectId: p, name: 'QA', color: 'red', category: 'started' }), 'invalid', /hex color/);
    expectError(() => run(s, 'status.create', { id: id(), projectId: p, name: 'QA', color: '#112233', category: 'doing' }), 'invalid', /category/i);
    expectError(() => run(s, 'status.create', { id: id(), projectId: newId(), name: 'QA', color: '#112233', category: 'started' }), 'not_found', /No project with id/);
  });

  it('names are unique per project, case-insensitively, naming the existing status; another project may reuse them', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    expectError(() => createStatus(s, p, ' todo '), 'conflict', 'Everdrift already has a status named "Todo".');
    const qa = createStatus(s, p, 'QA');
    expectError(() => run(s, 'status.update', { id: qa, name: 'DONE' }), 'conflict', /named "Done"/);
    run(s, 'status.update', { id: qa, name: 'qa' }); // itself is fine
    createStatus(s, other, 'QA');
    // A deleted status frees its name.
    run(s, 'status.delete', { id: qa, targetStatusId: statusNamed(s, p, 'Todo').id });
    createStatus(s, p, 'QA');
  });

  it('update changes only what was sent and rejects a missing or deleted status', () => {
    const s = store();
    const p = createProject(s);
    const qa = createStatus(s, p, 'QA');
    const changes = run(s, 'status.update', { id: qa, name: 'Review 2' });
    expect(s.get('statuses', qa)).toMatchObject({ name: 'Review 2', color: '#112233', category: 'started' });
    expect(changes.filter((c) => c.entityType === 'statuses')).toHaveLength(1);
    run(s, 'status.update', { id: qa, color: '#ffffff' });
    expect(s.get('statuses', qa)).toMatchObject({ name: 'Review 2', color: '#ffffff' });
    expectError(() => run(s, 'status.update', { id: newId(), name: 'x' }), 'not_found', /No status with id/);
    run(s, 'status.delete', { id: qa, targetStatusId: statusNamed(s, p, 'Todo').id });
    expectError(() => run(s, 'status.update', { id: qa, name: 'x' }), 'not_found', 'That status was deleted.');
  });

  it('a category change recomputes startedAt, completedAt and canceledAt on every issue in the status, trashed included', () => {
    const s = store();
    const p = createProject(s);
    const qa = createStatus(s, p, 'QA', 'started');
    const a = mkIssue(s, p, 'Todo');
    run(s, 'issue.update', { id: a, statusId: qa }, NOW + 1_000);
    const b = mkIssue(s, p, 'Todo');
    run(s, 'issue.update', { id: b, statusId: qa }, NOW + 2_000);
    run(s, 'issue.delete', { id: b });
    expect(s.get('issues', a)).toMatchObject({ startedAt: NOW + 1_000, completedAt: null, canceledAt: null });
    const other = mkIssue(s, p, 'Todo');

    run(s, 'status.update', { id: qa, category: 'completed' }, NOW + 9_000);
    expect(s.get('issues', a)).toMatchObject({ startedAt: NOW + 1_000, completedAt: NOW + 9_000, canceledAt: null });
    expect(s.get('issues', b)).toMatchObject({ startedAt: NOW + 2_000, completedAt: NOW + 9_000, canceledAt: null, deletedAt: NOW });
    expect(s.get('issues', other)).toMatchObject({ startedAt: null, completedAt: null });

    run(s, 'status.update', { id: qa, category: 'canceled' }, NOW + 10_000);
    expect(s.get('issues', a)).toMatchObject({ startedAt: NOW + 1_000, completedAt: null, canceledAt: NOW + 10_000 });

    run(s, 'status.update', { id: qa, category: 'unstarted' }, NOW + 11_000);
    expect(s.get('issues', a)).toMatchObject({ startedAt: null, completedAt: null, canceledAt: null });
  });

  it('a category change moves the status after the last status of its new category (FM-51)', () => {
    const s = store();
    const p = createProject(s);
    // Backlog → Canceled: it must not stay first (before Todo) on the board and in grouped lists.
    run(s, 'status.update', { id: statusNamed(s, p, 'In Review').id, category: 'canceled' });
    expect(orderOf(s, p)).toEqual(['Backlog', 'Todo', 'In Progress', 'Done', 'Canceled', 'In Review']);
    run(s, 'status.update', { id: statusNamed(s, p, 'Backlog').id, category: 'completed' });
    expect(orderOf(s, p)).toEqual(['Todo', 'In Progress', 'Done', 'Backlog', 'Canceled', 'In Review']);
    // Into a category with no statuses left: after the last status of an earlier category.
    run(s, 'status.update', { id: statusNamed(s, p, 'In Progress').id, category: 'backlog' });
    run(s, 'status.update', { id: statusNamed(s, p, 'Backlog').id, category: 'started' });
    expect(orderOf(s, p)).toEqual(['In Progress', 'Todo', 'Backlog', 'Done', 'Canceled', 'In Review']);
    // Keeping the category (or only renaming) keeps the position.
    const before = s.get('statuses', statusNamed(s, p, 'Todo').id)!.sortOrder;
    run(s, 'status.update', { id: statusNamed(s, p, 'Todo').id, name: 'To do', category: 'unstarted' });
    expect(s.get('statuses', statusNamed(s, p, 'To do').id)!.sortOrder).toBe(before);
  });

  it('a rename or recolor alone leaves issue timestamps untouched', () => {
    const s = store();
    const p = createProject(s);
    const a = mkIssue(s, p, 'Done');
    const before = { ...s.get('issues', a)! };
    const changes = run(s, 'status.update', { id: statusNamed(s, p, 'Done').id, name: 'Shipped', color: '#000000' }, NOW + 5);
    expect(s.get('issues', a)).toEqual(before);
    expect(changes.map((c) => c.entityType)).toEqual(['statuses']);
  });

  it('the last unstarted or completed status cannot change category (naming the Todo-type / Done-type)', () => {
    const s = store();
    const p = createProject(s);
    const todo = statusNamed(s, p, 'Todo').id;
    const done = statusNamed(s, p, 'Done').id;
    expectError(() => run(s, 'status.update', { id: done, category: 'canceled' }), 'invalid', 'Everdrift needs at least one Done-type status.');
    expectError(() => run(s, 'status.update', { id: todo, category: 'started' }), 'invalid', 'Everdrift needs at least one Todo-type status.');
    expect(s.get('statuses', done)!.category).toBe('completed');
    // Renaming and recoloring them is fine; so is keeping the category.
    run(s, 'status.update', { id: done, name: 'Shipped', category: 'completed' });
    // With a second one in the category, either may move.
    const extra = createStatus(s, p, 'Verified', 'completed');
    run(s, 'status.update', { id: done, category: 'canceled' });
    expect(s.get('statuses', done)!.category).toBe('canceled');
    expectError(() => run(s, 'status.update', { id: extra, category: 'started' }), 'invalid', 'Everdrift needs at least one Done-type status.');
    // Other projects' statuses do not count.
    const other = createProject(s, 'rekky', 'Rekky');
    expectError(() => run(s, 'status.update', { id: statusNamed(s, other, 'Done').id, category: 'started' }), 'invalid', 'Rekky needs at least one Done-type status.');
    // Other categories are unrestricted: In Review is not the last started status.
    run(s, 'status.update', { id: statusNamed(s, p, 'In Review').id, category: 'backlog' });
    run(s, 'status.update', { id: statusNamed(s, p, 'In Progress').id, category: 'backlog' });
  });

  it('delete moves every issue, trashed ones included, to the target and recomputes their timestamps (FM-47)', () => {
    const s = store();
    const p = createProject(s);
    const qa = createStatus(s, p, 'QA', 'started');
    const a = mkIssue(s, p, 'Todo');
    run(s, 'issue.update', { id: a, statusId: qa }, NOW + 1_000);
    const trashed = mkIssue(s, p, 'Todo');
    run(s, 'issue.update', { id: trashed, statusId: qa }, NOW + 1_000);
    run(s, 'issue.delete', { id: trashed });
    const stay = mkIssue(s, p, 'In Review');
    const done = statusNamed(s, p, 'Done');

    const changes = run(s, 'status.delete', { id: qa, targetStatusId: done.id }, NOW + 7_000);
    expect(s.get('statuses', qa)!.deletedAt).toBe(NOW + 7_000);
    expect(s.get('issues', a)).toMatchObject({ statusId: done.id, startedAt: NOW + 1_000, completedAt: NOW + 7_000 });
    expect(s.get('issues', trashed)).toMatchObject({ statusId: done.id, completedAt: NOW + 7_000, deletedAt: NOW });
    expect(s.get('issues', stay)!.statusId).toBe(statusNamed(s, p, 'In Review').id);
    expect(changes.filter((c) => c.entityType === 'issues')).toHaveLength(2);
    expect(orderOf(s, p)).not.toContain('QA');
    // Restoring the trashed issue does not bring back a dead status.
    run(s, 'issue.restore', { id: trashed });
    expect(s.get('issues', trashed)!.statusId).toBe(done.id);
    expectError(() => run(s, 'status.delete', { id: qa, targetStatusId: done.id }), 'not_found', 'That status was deleted.');
  });

  it('delete to a non-started target clears startedAt', () => {
    const s = store();
    const p = createProject(s);
    const a = mkIssue(s, p, 'In Progress');
    run(s, 'issue.update', { id: a, statusId: statusNamed(s, p, 'In Review').id }, NOW + 1);
    expect(s.get('issues', a)!.startedAt).not.toBeNull();
    run(s, 'status.delete', { id: statusNamed(s, p, 'In Review').id, targetStatusId: statusNamed(s, p, 'Todo').id }, NOW + 2);
    expect(s.get('issues', a)).toMatchObject({ statusId: statusNamed(s, p, 'Todo').id, startedAt: null });
  });

  it('delete refuses a target that is missing, deleted, itself, or in another project, and changes nothing', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const qa = createStatus(s, p, 'QA');
    const gone = createStatus(s, p, 'Gone');
    run(s, 'status.delete', { id: gone, targetStatusId: statusNamed(s, p, 'Todo').id });
    const i = mkIssue(s, p, 'Todo');
    run(s, 'issue.update', { id: i, statusId: qa });
    expectError(() => run(s, 'status.delete', { id: qa, targetStatusId: statusNamed(s, other, 'Todo').id }), 'invalid', 'That target is not in Everdrift. Valid: Backlog, Todo, In Progress, In Review, Done, Canceled.');
    expectError(() => run(s, 'status.delete', { id: qa, targetStatusId: gone }), 'invalid', /not in Everdrift/);
    expectError(() => run(s, 'status.delete', { id: qa, targetStatusId: newId() }), 'invalid', /not in Everdrift/);
    expectError(() => run(s, 'status.delete', { id: qa, targetStatusId: qa }), 'invalid', 'Pick a different status to move the issues to.');
    expect(s.get('statuses', qa)!.deletedAt).toBeNull();
    expect(s.get('issues', i)!.statusId).toBe(qa);
    expectError(() => run(s, 'status.delete', { id: newId(), targetStatusId: qa }), 'not_found', /No status with id/);
  });

  it('the last unstarted or completed status cannot be deleted; others can', () => {
    const s = store();
    const p = createProject(s);
    const todo = statusNamed(s, p, 'Todo').id;
    const done = statusNamed(s, p, 'Done').id;
    expectError(() => run(s, 'status.delete', { id: done, targetStatusId: todo }), 'invalid', 'Everdrift needs at least one Done-type status.');
    expectError(() => run(s, 'status.delete', { id: todo, targetStatusId: done }), 'invalid', 'Everdrift needs at least one Todo-type status.');
    expect(s.get('statuses', done)!.deletedAt).toBeNull();
    const verified = createStatus(s, p, 'Verified', 'completed');
    run(s, 'status.delete', { id: done, targetStatusId: verified });
    expect(s.get('statuses', done)!.deletedAt).not.toBeNull();
    expectError(() => run(s, 'status.delete', { id: verified, targetStatusId: todo }), 'invalid', /Done-type/);
    run(s, 'status.delete', { id: statusNamed(s, p, 'Canceled').id, targetStatusId: todo });
    run(s, 'status.delete', { id: statusNamed(s, p, 'Backlog').id, targetStatusId: todo });
  });

  it('reorder uses the issue.reorder contract and refuses foreign or deleted neighbours', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'rekky', 'Rekky');
    const id = (name: string) => statusNamed(s, p, name).id;
    run(s, 'status.reorder', { id: id('Canceled'), beforeId: id('Backlog'), afterId: id('Todo') });
    expect(orderOf(s, p)).toEqual(['Backlog', 'Canceled', 'Todo', 'In Progress', 'In Review', 'Done']);
    run(s, 'status.reorder', { id: id('Done'), beforeId: null, afterId: id('Backlog') });
    expect(orderOf(s, p)[0]).toBe('Done');
    run(s, 'status.reorder', { id: id('Done'), beforeId: id('In Review') });
    expect(orderOf(s, p).slice(-1)).toEqual(['Done']);
    run(s, 'status.reorder', { id: id('Todo') });
    expect(orderOf(s, p)[0]).toBe('Todo');
    const gone = createStatus(s, p, 'Gone');
    run(s, 'status.delete', { id: gone, targetStatusId: id('Todo') });
    const msg = 'Can only reorder next to live statuses in the same project.';
    expectError(() => run(s, 'status.reorder', { id: id('Done'), beforeId: statusNamed(s, other, 'Todo').id }), 'invalid', msg);
    expectError(() => run(s, 'status.reorder', { id: id('Done'), afterId: gone }), 'invalid', msg);
    expectError(() => run(s, 'status.reorder', { id: id('Done'), beforeId: newId() }), 'invalid', msg);
    expectError(() => run(s, 'status.reorder', { id: gone, beforeId: id('Done') }), 'not_found', 'That status was deleted.');
  });

  it('a new issue after the default status is deleted still gets a live status', () => {
    const s = store();
    const p = createProject(s);
    const verified = createStatus(s, p, 'Waiting', 'unstarted');
    run(s, 'status.delete', { id: statusNamed(s, p, 'Todo').id, targetStatusId: verified });
    const i = newId();
    run(s, 'issue.create', { id: i, projectId: p, title: 'New' });
    expect(s.get('issues', i)!.statusId).toBe(verified);
  });
});

describe('issue types', () => {
  const typeNamed = (s: MemoryStore, name: string) => s.find('issueTypes').find((t) => t.name === name && t.deletedAt === null)!;
  const orderOf = (s: MemoryStore) =>
    s.find('issueTypes').filter((x) => x.deletedAt === null).sort((a, b) => (a.sortOrder < b.sortOrder ? -1 : 1)).map((x) => x.name);
  const createType = (s: MemoryStore, name: string, extra: Record<string, unknown> = {}) => {
    const id = newId();
    run(s, 'issueType.create', { id, name, icon: 'star', color: '#445566', ...extra });
    return id;
  };
  const mkIssue = (s: MemoryStore, projectId: string, typeId: string) => {
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'Issue', typeId });
    return id;
  };

  it('creates a type appended last, with a trimmed name', () => {
    const s = store();
    const spike = createType(s, '  Spike ', { icon: 'beaker' });
    expect(s.get('issueTypes', spike)).toMatchObject({ name: 'Spike', icon: 'beaker', color: '#445566', deletedAt: null });
    expect(orderOf(s)).toEqual(['Feature', 'Bug', 'Task', 'Chore', 'Improvement', 'Spike']);
  });

  it('create validates the name, icon and color', () => {
    const s = store();
    const id = () => newId();
    expectError(() => run(s, 'issueType.create', { id: id(), name: '', icon: 'star', color: '#445566' }), 'invalid', /name/i);
    expectError(() => run(s, 'issueType.create', { id: id(), name: 'x'.repeat(41), icon: 'star', color: '#445566' }), 'invalid', /40 characters/);
    expectError(() => run(s, 'issueType.create', { id: id(), name: 'Spike', icon: 'rocket', color: '#445566' }), 'invalid', /icon/i);
    expectError(() => run(s, 'issueType.create', { id: id(), name: 'Spike', icon: 'star', color: 'blue' }), 'invalid', /hex color/);
    for (const icon of ['sparkles', 'bug', 'check', 'wrench', 'arrow-up', 'flag', 'bolt', 'book', 'beaker', 'shield', 'star']) createType(s, `T-${icon}`, { icon });
  });

  it('names are unique case-insensitively, naming the existing type; a deleted type frees its name', () => {
    const s = store();
    expectError(() => createType(s, ' BUG '), 'conflict', 'An issue type named "Bug" already exists.');
    const spike = createType(s, 'Spike');
    expectError(() => run(s, 'issueType.update', { id: spike, name: 'task' }), 'conflict', /named "Task"/);
    run(s, 'issueType.update', { id: spike, name: 'SPIKE' });
    run(s, 'issueType.delete', { id: spike, replacementTypeId: typeNamed(s, 'Task').id });
    createType(s, 'Spike');
  });

  it('update changes only what was sent and rejects a missing or deleted type', () => {
    const s = store();
    const spike = createType(s, 'Spike', { icon: 'beaker' });
    run(s, 'issueType.update', { id: spike, icon: 'shield' });
    expect(s.get('issueTypes', spike)).toMatchObject({ name: 'Spike', icon: 'shield', color: '#445566' });
    run(s, 'issueType.update', { id: spike, name: 'Probe', color: '#000000' });
    expect(s.get('issueTypes', spike)).toMatchObject({ name: 'Probe', icon: 'shield', color: '#000000' });
    expectError(() => run(s, 'issueType.update', { id: spike, icon: 'nope' }), 'invalid', /icon/i);
    expectError(() => run(s, 'issueType.update', { id: newId(), name: 'x' }), 'not_found', /No issue type with id/);
    run(s, 'issueType.delete', { id: spike, replacementTypeId: typeNamed(s, 'Task').id });
    expectError(() => run(s, 'issueType.update', { id: spike, name: 'x' }), 'not_found', 'That issue type was deleted.');
  });

  it('delete moves every issue, trashed ones included, to the replacement and soft-deletes', () => {
    const s = store();
    const p = createProject(s);
    const bug = typeNamed(s, 'Bug');
    const task = typeNamed(s, 'Task');
    const a = mkIssue(s, p, bug.id);
    const trashed = mkIssue(s, p, bug.id);
    run(s, 'issue.delete', { id: trashed });
    const stay = mkIssue(s, p, typeNamed(s, 'Chore').id);
    const changes = run(s, 'issueType.delete', { id: bug.id, replacementTypeId: task.id }, NOW + 3);
    expect(s.get('issueTypes', bug.id)!.deletedAt).toBe(NOW + 3);
    expect(s.get('issues', a)!.typeId).toBe(task.id);
    expect(s.get('issues', trashed)!.typeId).toBe(task.id);
    expect(s.get('issues', stay)!.typeId).toBe(typeNamed(s, 'Chore').id);
    expect(changes.filter((c) => c.entityType === 'issues')).toHaveLength(2);
    expect(orderOf(s)).not.toContain('Bug');
    expectError(() => run(s, 'issueType.delete', { id: bug.id, replacementTypeId: task.id }), 'not_found', 'That issue type was deleted.');
    expectError(() => run(s, 'issue.update', { id: a, typeId: bug.id }), 'invalid', /Unknown issue type/);
  });

  it('delete refuses a replacement that is missing, deleted or itself, and changes nothing', () => {
    const s = store();
    const p = createProject(s);
    const bug = typeNamed(s, 'Bug');
    const spike = createType(s, 'Spike');
    run(s, 'issueType.delete', { id: spike, replacementTypeId: typeNamed(s, 'Task').id });
    const i = mkIssue(s, p, bug.id);
    const valid = 'Valid: Feature, Task, Chore, Improvement.';
    expectError(() => run(s, 'issueType.delete', { id: bug.id, replacementTypeId: spike }), 'invalid', `That replacement is not a live issue type. ${valid}`);
    expectError(() => run(s, 'issueType.delete', { id: bug.id, replacementTypeId: newId() }), 'invalid', /not a live issue type/);
    expectError(() => run(s, 'issueType.delete', { id: bug.id, replacementTypeId: bug.id }), 'invalid', 'Pick a different issue type to move the issues to.');
    expect(s.get('issueTypes', bug.id)!.deletedAt).toBeNull();
    expect(s.get('issues', i)!.typeId).toBe(bug.id);
  });

  it('the last type cannot be deleted', () => {
    const s = store();
    const types = s.find('issueTypes');
    const keep = types[0];
    for (const t of types.slice(1)) run(s, 'issueType.delete', { id: t.id, replacementTypeId: keep.id });
    expect(orderOf(s)).toHaveLength(1);
    expectError(() => run(s, 'issueType.delete', { id: keep.id, replacementTypeId: keep.id }), 'invalid', 'There must be at least one issue type.');
    expectError(() => run(s, 'issueType.delete', { id: keep.id, replacementTypeId: types[1].id }), 'invalid', 'There must be at least one issue type.');
    expect(s.get('issueTypes', keep.id)!.deletedAt).toBeNull();
  });

  it('reorder uses the issue.reorder contract and refuses deleted neighbours', () => {
    const s = store();
    const id = (name: string) => typeNamed(s, name).id;
    run(s, 'issueType.reorder', { id: id('Improvement'), beforeId: id('Feature'), afterId: id('Bug') });
    expect(orderOf(s)).toEqual(['Feature', 'Improvement', 'Bug', 'Task', 'Chore']);
    run(s, 'issueType.reorder', { id: id('Chore'), beforeId: null, afterId: id('Feature') });
    expect(orderOf(s)[0]).toBe('Chore');
    run(s, 'issueType.reorder', { id: id('Chore'), beforeId: id('Task') });
    expect(orderOf(s).slice(-1)).toEqual(['Chore']);
    run(s, 'issueType.reorder', { id: id('Task') });
    expect(orderOf(s)[0]).toBe('Task');
    const spike = createType(s, 'Spike');
    run(s, 'issueType.delete', { id: spike, replacementTypeId: id('Task') });
    const msg = 'Can only reorder next to live issue types.';
    expectError(() => run(s, 'issueType.reorder', { id: id('Bug'), afterId: spike }), 'invalid', msg);
    expectError(() => run(s, 'issueType.reorder', { id: id('Bug'), beforeId: newId() }), 'invalid', msg);
    expectError(() => run(s, 'issueType.reorder', { id: spike, beforeId: id('Bug') }), 'not_found', 'That issue type was deleted.');
  });
});

describe('project key rename, archive, reorder (FM-46)', () => {
  const rename = (s: MemoryStore, id: string, key: string, now = NOW) => run(s, 'project.update', { id, key, aliasId: newId() }, now);
  const aliases = (s: MemoryStore) => s.find('keyAliases').filter((a) => a.deletedAt === null);

  it('renames the key, keeping the old one as an alias that projectByKey still finds', () => {
    const s = store();
    const p = createProject(s);
    rename(s, p, ' drift ');
    expect(s.get('projects', p)!.key).toBe('DRIFT');
    expect(aliases(s)).toMatchObject([{ alias: 'EVERDRIFT', projectId: p, deletedAt: null }]);
    expect(projectByKey(s, 'drift')!.id).toBe(p);
    expect(projectByKey(s, 'everdrift')!.id).toBe(p);
    expect(projectByKey(s, 'nope')).toBeUndefined();
  });

  it('needs an aliasId with a changed key; an unchanged key is a no-op', () => {
    const s = store();
    const p = createProject(s);
    expectError(() => run(s, 'project.update', { id: p, key: 'DRIFT' }), 'invalid', /aliasId is required when the key changes/);
    expect(s.get('projects', p)!.key).toBe('EVERDRIFT');
    expect(run(s, 'project.update', { id: p, key: 'everdrift' })).toEqual([]);
    expect(aliases(s)).toEqual([]);
  });

  it('validates the key like project.create does', () => {
    const s = store();
    const p = createProject(s);
    expectError(() => rename(s, p, '1drift'), 'invalid', 'key: Key must be 1–24 letters or digits and start with a letter.');
  });

  it('renaming back to an old key reuses the alias and leaves the key just left as an alias', () => {
    const s = store();
    const p = createProject(s);
    rename(s, p, 'DRIFT', NOW + 1);
    const first = aliases(s)[0];
    rename(s, p, 'EVERDRIFT', NOW + 2);
    expect(s.get('projects', p)!.key).toBe('EVERDRIFT');
    expect(s.get('keyAliases', first.id)!.deletedAt).toBe(NOW + 2);
    expect(aliases(s).map((a) => a.alias)).toEqual(['DRIFT']);
    expect(projectByKey(s, 'drift')!.id).toBe(p);
    // And forward again: the alias for EVERDRIFT is back, DRIFT's alias is reused.
    rename(s, p, 'DRIFT', NOW + 3);
    expect(aliases(s).map((a) => a.alias)).toEqual(['EVERDRIFT']);
  });

  it('refuses another live project key, naming the project', () => {
    const s = store();
    const a = createProject(s, 'everdrift', 'Everdrift');
    createProject(s, 'rekky', 'Rekky');
    expectError(() => rename(s, a, 'rekky'), 'conflict', 'Key REKKY is already used by Rekky.');
    expect(s.get('projects', a)!.key).toBe('EVERDRIFT');
    expect(aliases(s)).toEqual([]);
  });

  it("refuses another project's alias, naming the project", () => {
    const s = store();
    const a = createProject(s, 'everdrift', 'Everdrift');
    const b = createProject(s, 'rekky', 'Rekky');
    rename(s, a, 'DRIFT');
    expectError(() => rename(s, b, 'everdrift'), 'conflict', 'Key EVERDRIFT is an old key of Everdrift.');
    expectError(() => createProject(s, 'everdrift', 'Another'), 'conflict', 'Key EVERDRIFT is an old key of Everdrift.');
    expect(s.get('projects', b)!.key).toBe('REKKY');
  });

  it('a deleted alias no longer blocks the key', () => {
    const s = store();
    const a = createProject(s, 'everdrift', 'Everdrift');
    const b = createProject(s, 'rekky', 'Rekky');
    rename(s, a, 'DRIFT');
    s.update('keyAliases', aliases(s)[0].id, { deletedAt: NOW });
    rename(s, b, 'EVERDRIFT');
    expect(projectByKey(s, 'everdrift')!.id).toBe(b);
  });

  it('keeps one row per alias through X to Y to X to Y, reviving rather than inserting', () => {
    const s = store();
    const p = createProject(s);
    rename(s, p, 'DRIFT', NOW + 1);
    rename(s, p, 'EVERDRIFT', NOW + 2);
    rename(s, p, 'DRIFT', NOW + 3);
    rename(s, p, 'EVERDRIFT', NOW + 4);
    const rows = s.find('keyAliases');
    expect(rows.map((a) => a.alias).sort()).toEqual(['DRIFT', 'EVERDRIFT']);
    expect(rows.filter((a) => a.deletedAt === null).map((a) => a.alias)).toEqual(['DRIFT']);
    expect(s.get('projects', p)!.key).toBe('EVERDRIFT');
  });

  it("a deleted project's key stays taken, and the message names it", () => {
    const s = store();
    const a = createProject(s, 'everdrift', 'Everdrift');
    const b = createProject(s, 'rekky', 'Rekky');
    s.update('projects', b, { deletedAt: NOW });
    expectError(() => rename(s, a, 'rekky'), 'conflict', 'Key REKKY is already used by Rekky.');
  });

  describe('key tombstones (FM-117)', () => {
    /** What a move out leaves behind: an alias for the moved project's key, whose project row is gone. */
    function tombstoned() {
      const s = store();
      const movedId = newId();
      s.insert('keyAliases', { id: newId(), alias: 'ANYTIME', projectId: movedId, createdAt: NOW, updatedAt: NOW, deletedAt: null });
      return { s, movedId };
    }

    it('keeps a moved-out key from being reused', () => {
      const { s } = tombstoned();
      const message = 'Key ANYTIME belonged to a project that moved to another workspace.';
      expectError(() => createProject(s, 'anytime', 'Another'), 'conflict', message);
      const p = createProject(s);
      expectError(() => rename(s, p, 'anytime'), 'conflict', message);
    });

    it('lets the moved project itself come back', () => {
      const { s, movedId } = tombstoned();
      expect(keyConflict(s, 'ANYTIME', movedId)).toBeNull();
      expect(keyConflict(s, 'ANYTIME')).toBe('Key ANYTIME belonged to a project that moved to another workspace.');
    });
  });

  it('sets and clears the icon; limits it to 8 UTF-16 units', () => {
    const s = store();
    const p = createProject(s);
    run(s, 'project.update', { id: p, icon: '🚀' });
    expect(s.get('projects', p)!.icon).toBe('🚀');
    run(s, 'project.update', { id: p, icon: null });
    expect(s.get('projects', p)!.icon).toBeNull();
    expectError(() => run(s, 'project.update', { id: p, icon: '123456789' }), 'invalid', /Icon must be an emoji or a short symbol/);
    expectError(() => run(s, 'project.update', { id: p, icon: '' }), 'invalid', /Icon must be an emoji or a short symbol/);
    expectError(() => run(s, 'project.update', { id: p, icon: '   ' }), 'invalid', /Icon must be an emoji or a short symbol/);
  });

  it('archives, pauses and reactivates; archived projects stay live rows', () => {
    const s = store();
    const p = createProject(s);
    run(s, 'project.archive', { id: p, state: 'archived' });
    expect(s.get('projects', p)).toMatchObject({ state: 'archived', deletedAt: null });
    expect(projectsList(s).map((x) => x.id)).toEqual([p]);
    run(s, 'project.archive', { id: p, state: 'paused' });
    expect(s.get('projects', p)!.state).toBe('paused');
    run(s, 'project.archive', { id: p, state: 'active' });
    expect(s.get('projects', p)!.state).toBe('active');
    expectError(() => run(s, 'project.archive', { id: p, state: 'gone' }), 'invalid', /active, paused, archived/);
    expectError(() => run(s, 'project.archive', { id: newId(), state: 'archived' }), 'not_found', /No project with id/);
  });

  it('reorders projects between neighbours, to the top, and refuses unknown neighbours', () => {
    const s = store();
    const a = createProject(s, 'aa', 'A');
    const b = createProject(s, 'bb', 'B');
    const c = createProject(s, 'cc', 'C');
    const order = () => projectsList(s).map((x) => x.name);
    expect(order()).toEqual(['A', 'B', 'C']);
    run(s, 'project.reorder', { id: c, beforeId: a, afterId: b });
    expect(order()).toEqual(['A', 'C', 'B']);
    run(s, 'project.reorder', { id: b });
    expect(order()).toEqual(['B', 'A', 'C']);
    run(s, 'project.reorder', { id: b, beforeId: c });
    expect(order()).toEqual(['A', 'C', 'B']);
    expectError(() => run(s, 'project.reorder', { id: a, beforeId: newId() }), 'invalid', /Can only reorder next to live projects/);
  });
});

describe('views', () => {
  const mkView = (s: MemoryStore, name: string, projectId: string | null, query: unknown = { filters: {}, groupBy: 'status', orderBy: 'manual', layout: 'list' }, now = NOW) => {
    const id = newId();
    run(s, 'view.create', { id, name, projectId, query }, now);
    return id;
  };

  it('creates a workspace view and a project view with a trimmed name and appended sort order', () => {
    const s = store();
    const p = createProject(s);
    const a = mkView(s, '  Mine ', null);
    const b = mkView(s, 'Mine', p);
    const c = mkView(s, 'Board', p, { filters: { priorities: [1] }, groupBy: 'priority', orderBy: 'updated', layout: 'board', showSubIssues: false });
    expect(s.get('views', a)).toMatchObject({ name: 'Mine', projectId: null, deletedAt: null, query: { filters: {}, groupBy: 'status', orderBy: 'manual', layout: 'list' } });
    expect(s.get('views', b)!.projectId).toBe(p);
    expect(s.get('views', c)!.query).toEqual({ filters: { priorities: [1] }, groupBy: 'priority', orderBy: 'updated', layout: 'board', showSubIssues: false });
    const bySort = s.find('views', { projectId: p }).sort((x, y) => (x.sortOrder < y.sortOrder ? -1 : 1));
    expect(bySort.map((v) => v.id)).toEqual([b, c]);
  });

  it('defaults a missing groupBy, orderBy, layout and filters', () => {
    const s = store();
    const id = mkView(s, 'Bare', null, {});
    expect(s.get('views', id)!.query).toEqual({ ...DEFAULT_VIEW });
  });

  it('names must be unique within a scope, case-insensitively, but may repeat across scopes', () => {
    const s = store();
    const p = createProject(s);
    mkView(s, 'Mine', null);
    expectError(() => mkView(s, 'mine', null), 'conflict', 'The workspace already has a view named "Mine".');
    mkView(s, 'Mine', p);
    expectError(() => mkView(s, ' MINE ', p), 'conflict', 'Everdrift already has a view named "Mine".');
    const other = mkView(s, 'Other', null);
    expectError(() => run(s, 'view.update', { id: other, name: 'MINE' }), 'conflict', /already has a view named "Mine"/);
    run(s, 'view.update', { id: other, name: 'Other' }); // its own name is not a clash
  });

  it('lists every validation error', () => {
    const s = store();
    const bad = { filters: { statusIds: ['x'], priorities: [9], assignee: 5 }, groupBy: 'colour', orderBy: 'random', layout: 'grid' };
    try {
      run(s, 'view.create', { id: newId(), name: '', projectId: null, query: bad });
      throw new Error('expected a MutationError');
    } catch (e) {
      expect(e).toBeInstanceOf(MutationError);
      const m = (e as MutationError).message;
      expect(m).toMatch(/name: .*required/i);
      expect(m).toMatch(/query\.groupBy: GroupBy must be one of: status, priority, type, label, milestone, none\./);
      expect(m).toMatch(/query\.orderBy: OrderBy must be one of: manual, priority, updated, created\./);
      expect(m).toMatch(/query\.layout: Layout must be one of: list, board\./);
      expect(m).toMatch(/query\.filters\.statusIds\.0: Must be a UUID\./);
      expect(m).toMatch(/query\.filters\.priorities\.0: Priority must be 0 \(none\) to 4 \(low\)\./);
      expect(m).toMatch(/query\.filters\.assignee/);
    }
    expectError(() => mkView(s, 'x'.repeat(81), null), 'invalid', /80 characters or fewer/);
    expectError(() => mkView(s, 'V', newId()), 'not_found', /No project with id/);
  });

  it('drops empty arrays and blank text from the saved filters', () => {
    const s = store();
    const id = mkView(s, 'Clean', null, {
      filters: { statusIds: [], categories: [], typeIds: [], priorities: [], labelIds: [], milestoneIds: [], text: '   ', includeCompleted: false },
      groupBy: 'none', orderBy: 'manual', layout: 'list',
    });
    expect(s.get('views', id)!.query.filters).toEqual({ includeCompleted: false });
    const kept = mkView(s, 'Kept', null, { filters: { text: '  drift ', milestoneIds: [null], includeArchived: true }, groupBy: 'none', orderBy: 'manual', layout: 'list' });
    expect(s.get('views', kept)!.query.filters).toEqual({ text: 'drift', milestoneIds: [null], includeArchived: true });
  });

  it('updates name and query; refuses a deleted view', () => {
    const s = store();
    const id = mkView(s, 'Mine', null);
    run(s, 'view.update', { id, name: 'Renamed', query: { filters: { text: 'x', labelIds: [] }, groupBy: 'type', orderBy: 'created', layout: 'board' } });
    expect(s.get('views', id)).toMatchObject({ name: 'Renamed', query: { filters: { text: 'x' }, groupBy: 'type', orderBy: 'created', layout: 'board' } });
    run(s, 'view.delete', { id }, NOW + 1);
    expect(s.get('views', id)!.deletedAt).toBe(NOW + 1);
    expectError(() => run(s, 'view.update', { id, name: 'Again' }), 'not_found', /That view was deleted/);
    expectError(() => run(s, 'view.delete', { id }), 'not_found', /That view was deleted/);
    expectError(() => run(s, 'view.update', { id: newId(), name: 'x' }), 'not_found', /No view with id/);
    // The name is free again.
    mkView(s, 'Mine', null);
  });

  it('reorders within a scope only', () => {
    const s = store();
    const p = createProject(s);
    const a = mkView(s, 'A', p);
    const b = mkView(s, 'B', p);
    const c = mkView(s, 'C', p);
    const ws = mkView(s, 'WS', null);
    const order = () => s.find('views', { projectId: p }).sort((x, y) => (x.sortOrder < y.sortOrder ? -1 : 1)).map((v) => v.name);
    run(s, 'view.reorder', { id: c, beforeId: a, afterId: b });
    expect(order()).toEqual(['A', 'C', 'B']);
    run(s, 'view.reorder', { id: b });
    expect(order()).toEqual(['B', 'A', 'C']);
    expectError(() => run(s, 'view.reorder', { id: a, beforeId: ws }), 'invalid', /Can only reorder next to live views in the same scope/);
  });

  it('normalizeFilters and normalizeStoredQuery fill defaults for stored rows', () => {
    expect(normalizeFilters({ statusIds: [], text: ' ', assignee: 'me', includeCompleted: false })).toEqual({ assignee: 'me', includeCompleted: false });
    expect(normalizeStoredQuery({})).toEqual({ ...DEFAULT_VIEW });
    expect(normalizeStoredQuery(null)).toEqual({ ...DEFAULT_VIEW });
    expect(normalizeStoredQuery({ groupBy: 'type', filters: { priorities: [1], bogus: 1 } })).toEqual({ filters: { priorities: [1] }, groupBy: 'type', orderBy: 'manual', layout: 'list' });
    // A damaged field falls back to its default; the rest survives.
    expect(normalizeStoredQuery({ groupBy: 'nope', layout: 'board', filters: { text: 'a' }, showSubIssues: false })).toEqual({
      filters: { text: 'a' }, groupBy: 'status', orderBy: 'manual', layout: 'board', showSubIssues: false,
    });
  });

  it('normalizeStoredQuery never widens a damaged filter (FM-49)', () => {
    const id = newId();
    // Valid entries survive; invalid ones are dropped.
    expect(normalizeStoredQuery({ filters: { priorities: [1, 9], statusIds: [id, 'junk', 7] } }).filters).toEqual({ priorities: [1], statusIds: [id] });
    // Entries but none valid: kept as they were, so every one is unknown and the filter matches nothing.
    const none = normalizeStoredQuery({ filters: { priorities: [9], statusIds: ['junk'], categories: ['nope'], labelIds: 'junk', assignee: 5 } }).filters;
    expect(none).toEqual({ priorities: [9], statusIds: ['junk'], categories: ['nope'], labelIds: ['junk'], assignee: '00000000-0000-0000-0000-000000000000' });
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'one');
    const all = evaluate(s, { projectId: p, ...DEFAULT_VIEW, groupBy: 'none', filters: none }, { meId: 'me' })[0].issues;
    expect(all).toEqual([]);
    // A genuinely empty list stays "no filter".
    expect(normalizeStoredQuery({ filters: { statusIds: [] } }).filters).toEqual({});
    // Non-string ids become the nil UUID (never reach a row lookup); a damaged includeCompleted hides completed issues.
    const nil = '00000000-0000-0000-0000-000000000000';
    const damaged = normalizeStoredQuery({ filters: { statusIds: [7, {}], typeIds: [true], milestoneIds: [null, 4], includeCompleted: 'yes' } }).filters;
    expect(damaged).toEqual({ statusIds: [nil, nil], typeIds: [nil], milestoneIds: [null], includeCompleted: false });
    expect(normalizeStoredQuery({ filters: { includeCompleted: null } }).filters).toEqual({ includeCompleted: false });
    expect(normalizeStoredQuery({ filters: { includeCompleted: true } }).filters).toEqual({ includeCompleted: true });
  });
});

describe('inbox reads', () => {
  const readOf = (s: MemoryStore, issueId: string, userId = actor.id) => s.get('inboxReads', `${userId}:${issueId}`);

  it('markRead upserts a row per issue and keeps the highest seq (FM-52)', () => {
    const s = store();
    const p = createProject(s);
    const [a, b] = [createIssue(s, p, 'A'), createIssue(s, p, 'B')];
    const changes = run(s, 'inbox.markRead', { issueIds: [a, b], seqs: [10, 4] });
    expect(changes.map((c) => [c.entityType, c.entityId, c.op])).toEqual([
      ['inboxReads', `${actor.id}:${a}`, 'insert'],
      ['inboxReads', `${actor.id}:${b}`, 'insert'],
    ]);
    expect(readOf(s, a)).toMatchObject({ userId: actor.id, issueId: a, readSeq: 10, deletedAt: null });
    expect(readOf(s, b)!.readSeq).toBe(4);
    // A lower seq never moves the marker back; a higher one moves it forward.
    expect(run(s, 'inbox.markRead', { issueIds: [a, b], seqs: [7, 9] }).map((c) => c.entityId)).toEqual([`${actor.id}:${b}`]);
    expect(readOf(s, a)!.readSeq).toBe(10);
    expect(readOf(s, b)!.readSeq).toBe(9);
  });

  it('markRead handles a repeated issue in one call and a trashed issue', () => {
    const s = store();
    const p = createProject(s);
    const a = createIssue(s, p);
    run(s, 'issue.delete', { id: a });
    run(s, 'inbox.markRead', { issueIds: [a, a], seqs: [3, 8] });
    expect(readOf(s, a)!.readSeq).toBe(8);
  });

  // FM-70: no marker for an issue that doesn't exist (never created, or purged). A list mixing live and missing ids (a
  // stale inbox) marks the ones that exist and skips the rest; a list with none that exist is refused.
  it('markRead, markUnread and markAllRead refuse an issue that does not exist, and skip one in a mix', () => {
    const s = store();
    const p = createProject(s);
    const a = createIssue(s, p);
    const ghost = newId();
    expectError(() => run(s, 'inbox.markRead', { issueIds: [ghost], seqs: [5] }), 'not_found', `No issue with id ${ghost}.`);
    expectError(() => run(s, 'inbox.markUnread', { issueId: ghost }), 'not_found', `No issue with id ${ghost}.`);
    expectError(() => run(s, 'inbox.markAllRead', { upToSeq: 5, issueIds: [ghost, newId()] }), 'not_found', `No issue with id ${ghost}.`);
    expect(s.find('inboxReads')).toEqual([]);
    run(s, 'inbox.markAllRead', { upToSeq: 7, issueIds: [ghost, a] });
    run(s, 'inbox.markRead', { issueIds: [ghost, a], seqs: [9, 9] });
    expect(s.find('inboxReads').map((r) => [r.issueId, r.readSeq])).toEqual([[a, 9]]);
  });

  it('markRead validates its arguments', () => {
    const s = store();
    const a = newId();
    const display = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return [(e as MutationError).message, (e as MutationError).display];
      }
      throw new Error('expected a MutationError');
    };
    expect(display(() => run(s, 'inbox.markRead', { issueIds: [], seqs: [] }))).toEqual(['issueIds: Pick at least one issue.', 'Pick at least one issue.']);
    expect(display(() => run(s, 'inbox.markRead', { issueIds: [a], seqs: [1, 2] }))).toEqual([
      'seqs: Must be the same length as issueIds.',
      'Must be the same length as issueIds.',
    ]);
    expect(display(() => run(s, 'inbox.markRead', { issueIds: [a], seqs: [-1] }))).toEqual(['seqs.0: Must be zero or more.', 'Must be zero or more.']);
    expect(display(() => run(s, 'inbox.markRead', { issueIds: [a], seqs: [1.5] }))).toEqual(['seqs.0: Must be a whole number.', 'Must be a whole number.']);
    const many = Array.from({ length: 201 }, () => newId());
    expect(display(() => run(s, 'inbox.markRead', { issueIds: many, seqs: many.map(() => 1) }))).toEqual([
      'issueIds: At most 200 issues at a time.',
      'At most 200 issues at a time.',
    ]);
  });

  it('markUnread sets readSeq to 0, or creates the row with 0', () => {
    const s = store();
    const p = createProject(s);
    const [a, b] = [createIssue(s, p, 'A'), createIssue(s, p, 'B')];
    run(s, 'inbox.markRead', { issueIds: [a], seqs: [12] });
    run(s, 'inbox.markUnread', { issueId: a });
    expect(readOf(s, a)!.readSeq).toBe(0);
    run(s, 'inbox.markUnread', { issueId: b });
    expect(readOf(s, b)).toMatchObject({ readSeq: 0, userId: actor.id, issueId: b });
    // Already unread: no change.
    expect(run(s, 'inbox.markUnread', { issueId: b })).toEqual([]);
  });

  it('markAllRead sets readSeq to upToSeq for every listed issue, and never lowers one', () => {
    const s = store();
    const p = createProject(s);
    const [a, b, c] = [createIssue(s, p, 'A'), createIssue(s, p, 'B'), createIssue(s, p, 'C')];
    run(s, 'inbox.markRead', { issueIds: [c], seqs: [99] });
    run(s, 'inbox.markAllRead', { upToSeq: 40, issueIds: [a, b, c] });
    expect([a, b, c].map((i) => readOf(s, i)!.readSeq)).toEqual([40, 40, 99]);
    expectError(() => run(s, 'inbox.markAllRead', { upToSeq: 1, issueIds: [] }), 'invalid', 'issueIds: Pick at least one issue.');
  });

  it('keeps one marker per person', () => {
    const s = store();
    const a = createIssue(s, createProject(s));
    run(s, 'inbox.markRead', { issueIds: [a], seqs: [5] });
    runMutation(s, { name: 'inbox.markRead', args: { issueIds: [a], seqs: [2] } }, { kind: 'user', id: 'user-2', name: 'Pat' }, NOW);
    expect(readOf(s, a)!.readSeq).toBe(5);
    expect(readOf(s, a, 'user-2')!.readSeq).toBe(2);
  });

  it('an agent, github or system actor is refused: only people have an inbox', () => {
    for (const kind of ['agent', 'github', 'system'] as const) {
      const s = store();
      const other: Actor = { kind, id: 'x', name: 'X' };
      const a = newId();
      for (const m of [
        { name: 'inbox.markRead', args: { issueIds: [a], seqs: [1] } },
        { name: 'inbox.markUnread', args: { issueId: a } },
        { name: 'inbox.markAllRead', args: { upToSeq: 1, issueIds: [a] } },
      ]) {
        expectError(() => runMutation(s, m, other, NOW), 'forbidden', 'Only people have an inbox.');
      }
      expect(s.find('inboxReads')).toEqual([]);
    }
  });
});

describe('hard-delete change op', () => {
  it('MemoryStore.remove deletes the row; RecordingTx records a delete with an empty diff', () => {
    const s = store();
    const p = createProject(s);
    const a = createIssue(s, p);
    const rec = new RecordingTx(s, NOW);
    rec.remove('issues', a);
    expect(s.get('issues', a)).toBeUndefined();
    expect(rec.changes).toEqual([{ entityType: 'issues', entityId: a, op: 'delete', diff: {} }]);
    // M4: removing a row that is already gone is a no-op and records nothing, so a retried purge logs no phantom delete.
    rec.remove('issues', a);
    rec.remove('issues', newId());
    expect(rec.changes).toHaveLength(1);
  });

  it('M3: mutators cannot hard-delete, by type and at runtime', () => {
    const s = store();
    const p = createProject(s);
    const a = createIssue(s, p);
    // The tx a mutator receives has no remove().
    const fn = ({ tx }: MutationContext) => {
      // @ts-expect-error remove is not part of the mutator tx
      tx.remove('issues', a);
    };
    expect(fn).toBeTypeOf('function');
    // Even a mutator that reaches remove() through a cast fails, and nothing is reported as applied.
    const registry = mutators as unknown as Record<string, unknown>;
    registry['test.sneakyPurge'] = { args: v.object({}), run: ({ tx }: MutationContext) => (tx as unknown as RecordingTx).remove('issues', a) };
    try {
      expect(() => run(s, 'test.sneakyPurge', {})).toThrow('Mutators cannot hard-delete.');
    } finally {
      delete registry['test.sneakyPurge'];
    }
  });

  it('applyChange with a delete op removes the row, and tolerates unknown tables (FM-36)', () => {
    const s = store();
    const p = createProject(s);
    const a = createIssue(s, p);
    applyChange(s, { entityType: 'issues', entityId: a, op: 'delete', diff: {} });
    expect(s.get('issues', a)).toBeUndefined();
    applyChange(s, { entityType: 'issues', entityId: newId(), op: 'delete', diff: {} });
    expect(() => applyChange(s, { entityType: 'futureTable' as never, entityId: 'x', op: 'delete', diff: {} })).not.toThrow();
  });
});

describe('assignees (FM-123)', () => {
  const MILES = '0199c1d2-0000-7000-8000-0000000000a1';
  const DANA = '0199c1d2-0000-7000-8000-0000000000a2';
  function setup() {
    const s = store();
    s.insert('members', member(MILES, 'Miles'));
    s.insert('members', member(DANA, 'Dana', NOW - 1));
    return { s, projectId: createProject(s) };
  }
  const create = (s: MemoryStore, projectId: string, extra: object = {}) => {
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'T', ...extra });
    return id;
  };

  it('issue.create refuses a former member or an unknown id, and accepts a current member', () => {
    const { s, projectId } = setup();
    expectError(() => create(s, projectId, { assigneeId: DANA }), 'invalid', 'Assign to a current member.');
    expectError(() => create(s, projectId, { assigneeId: newId() }), 'invalid', 'Assign to a current member.');
    const id = create(s, projectId, { assigneeId: MILES });
    expect(s.get('issues', id)!.assigneeId).toBe(MILES);
  });

  it('issue.update keeps working on an issue assigned to a former member, but will not assign her again', () => {
    const { s, projectId } = setup();
    const id = create(s, projectId, { assigneeId: MILES });
    s.update('issues', id, { assigneeId: DANA }); // she was a member when it was assigned
    run(s, 'issue.update', { id, title: 'Renamed' });
    expect(s.get('issues', id)!.title).toBe('Renamed');
    run(s, 'issue.update', { id, assigneeId: DANA });
    expect(s.get('issues', id)!.assigneeId).toBe(DANA);
    run(s, 'issue.update', { id, assigneeId: null });
    expectError(() => run(s, 'issue.update', { id, assigneeId: DANA }), 'invalid', 'Assign to a current member.');
    expect(s.get('issues', id)!.assigneeId).toBeNull();
  });

  it('issue.bulkUpdate refuses Dana on two issues even if one has her, and applies nothing', () => {
    const { s, projectId } = setup();
    const a = create(s, projectId);
    const b = create(s, projectId);
    s.update('issues', a, { assigneeId: DANA });
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { assigneeId: DANA } }), 'invalid', 'Assign to a current member.');
    expect(s.get('issues', b)!.assigneeId).toBeNull();
    expect(s.get('issues', a)!.assigneeId).toBe(DANA);
  });
});

describe('project access mutators (SLATE-93)', () => {
  const ADA = '0199c1d2-0000-7000-8000-0000000000b1';
  const BOB = '0199c1d2-0000-7000-8000-0000000000b2';
  const ROOT = '0199c1d2-0000-7000-8000-0000000000b3';
  const GONE = '0199c1d2-0000-7000-8000-0000000000b4';
  function setup() {
    const s = store();
    s.insert('members', member(ADA, 'Ada'));
    s.insert('members', member(BOB, 'Bob'));
    s.insert('members', { ...member(ROOT, 'Root'), role: 'admin' });
    s.insert('members', member(GONE, 'Gone', NOW - 1));
    const projectId = createProject(s);
    return { s, projectId };
  }
  const issue = (s: MemoryStore, projectId: string, extra: object = {}) => {
    const id = newId();
    run(s, 'issue.create', { id, projectId, title: 'T', ...extra });
    return id;
  };
  const NO_ACCESS = 'Assign to someone with access to this project.';

  it('setVisibility flips the column', () => {
    const { s, projectId } = setup();
    run(s, 'project.setVisibility', { id: projectId, visibility: 'restricted' });
    expect(s.get('projects', projectId)!.visibility).toBe('restricted');
    run(s, 'project.setVisibility', { id: projectId, visibility: 'open' });
    expect(s.get('projects', projectId)!.visibility).toBe('open');
    expectError(() => run(s, 'project.setVisibility', { id: newId(), visibility: 'open' }), 'not_found', /./);
  });

  it('addMember creates, is idempotent, revives after removeMember', () => {
    const { s, projectId } = setup();
    run(s, 'project.addMember', { projectId, userId: ADA });
    const id = `${projectId}:${ADA}`;
    expect(s.get('projectMembers', id)).toMatchObject({ projectId, userId: ADA, deletedAt: null });
    const rec = new RecordingTx(s, NOW);
    mutators['project.addMember'].run({ tx: rec, now: NOW, actor }, { projectId, userId: ADA } as never);
    expect(rec.changes).toHaveLength(0);
    run(s, 'project.removeMember', { projectId, userId: ADA });
    expect(s.get('projectMembers', id)!.deletedAt).not.toBeNull();
    run(s, 'project.addMember', { projectId, userId: ADA });
    expect(s.get('projectMembers', id)!.deletedAt).toBeNull();
    expect(s.find('projectMembers')).toHaveLength(1);
  });

  it('addMember refuses admins, non-members and former members', () => {
    const { s, projectId } = setup();
    expectError(() => run(s, 'project.addMember', { projectId, userId: ROOT }), 'invalid', 'Admins can already see every project.');
    expectError(() => run(s, 'project.addMember', { projectId, userId: newId() }), 'invalid', /./);
    expectError(() => run(s, 'project.addMember', { projectId, userId: GONE }), 'invalid', /./);
    expect(s.find('projectMembers')).toHaveLength(0);
  });

  it('removeMember of someone absent is a no-op with no change rows', () => {
    const { s, projectId } = setup();
    const rec = new RecordingTx(s, NOW);
    mutators['project.removeMember'].run({ tx: rec, now: NOW, actor }, { projectId, userId: BOB } as never);
    expect(rec.changes).toHaveLength(0);
  });

  it('FM-126: assigning someone without access to a restricted project is refused on create, update and bulkUpdate', () => {
    const { s, projectId } = setup();
    run(s, 'project.setVisibility', { id: projectId, visibility: 'restricted' });
    run(s, 'project.addMember', { projectId, userId: ADA });
    expectError(() => issue(s, projectId, { assigneeId: BOB }), 'invalid', NO_ACCESS);
    expect(s.get('issues', issue(s, projectId, { assigneeId: ADA }))!.assigneeId).toBe(ADA);
    expect(s.get('issues', issue(s, projectId, { assigneeId: ROOT }))!.assigneeId).toBe(ROOT);
    const a = issue(s, projectId);
    const b = issue(s, projectId);
    expectError(() => run(s, 'issue.update', { id: a, assigneeId: BOB }), 'invalid', NO_ACCESS);
    expectError(() => run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { assigneeId: BOB } }), 'invalid', NO_ACCESS);
    expect(s.get('issues', b)!.assigneeId).toBeNull();
    run(s, 'issue.bulkUpdate', { ids: [a, b], patch: { assigneeId: ADA } });
    expect(s.get('issues', b)!.assigneeId).toBe(ADA);
  });

  it('FM-126: a no-op set to the current assignee passes, an open project passes, and moving keeps the assignee', () => {
    const { s, projectId } = setup();
    const id = issue(s, projectId, { assigneeId: BOB });
    run(s, 'project.setVisibility', { id: projectId, visibility: 'restricted' });
    run(s, 'issue.update', { id, title: 'Renamed', assigneeId: BOB });
    expect(s.get('issues', id)!.title).toBe('Renamed');
    run(s, 'project.setVisibility', { id: projectId, visibility: 'open' });
    run(s, 'issue.update', { id, assigneeId: ADA });
    const other = createProject(s, 'secret', 'Secret');
    run(s, 'project.setVisibility', { id: other, visibility: 'restricted' });
    run(s, 'issue.move', { id, projectId: other, aliasId: newId() });
    expect(s.get('issues', id)).toMatchObject({ projectId: other, assigneeId: ADA });
  });
});
