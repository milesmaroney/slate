import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from './defaults';
import { coalesceDescriptionEdits, describeChange } from './activity';
import { newId } from './ids';
import { MemoryStore } from './memory-store';
import { runMutation } from './mutators';
import type { Actor, Change, EntityChange } from './tx';

const miles: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };

describe('describeChange', () => {
  it('names statuses, types, priorities and comments instead of ids', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const issueId = newId();
    const created = runMutation(s, { name: 'issue.create', args: { id: issueId, projectId, title: 'Ship it' } }, miles, 2);
    const statuses = s.find('statuses', { projectId });
    const done = statuses.find((x) => x.name === 'Done')!;
    const bug = s.find('issueTypes').find((t) => t.name === 'Bug')!;
    const updated = runMutation(s, { name: 'issue.update', args: { id: issueId, statusId: done.id, typeId: bug.id, priority: 2, title: 'Ship it now' } }, miles, 3);
    const commented = runMutation(s, { name: 'comment.create', args: { id: newId(), issueId, body: 'Merged in #12 and deployed to production today.' } }, miles, 4);
    const wrap = (c: (typeof created)[number]): Change => ({ ...c, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    expect(describeChange(s, wrap(created.find((c) => c.entityType === 'issues')!))).toBe('created the issue');
    expect(describeChange(s, wrap(updated[0]))).toBe('changed title to "Ship it now", status Todo → Done, type Task → Bug, priority No priority → High');
    expect(describeChange(s, wrap(commented[0]))).toBe('commented: "Merged in #12 and deployed to production today."');
  });

  it('describes assignee, estimate, due date and project renames in words', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const issueId = newId();
    runMutation(s, { name: 'issue.create', args: { id: issueId, projectId, title: 'Ship it' } }, miles, 2);
    const wrap = (c: EntityChange): Change => ({ ...c, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const assignee = newId();
    s.insert('members', { id: assignee, name: 'Dana', email: 'dana@example.test', role: 'member', removedAt: null, createdAt: 0, updatedAt: 0, deletedAt: null });
    const set = runMutation(s, { name: 'issue.update', args: { id: issueId, estimate: 3, dueDate: '2026-10-20', assigneeId: assignee } }, miles, 3);
    expect(describeChange(s, wrap(set[0]))).toBe('changed the assignee, estimate none → 3, due date to 2026-10-20');
    const cleared = runMutation(s, { name: 'issue.update', args: { id: issueId, estimate: null, dueDate: null, assigneeId: null } }, miles, 4);
    expect(describeChange(s, wrap(cleared[0]))).toBe('changed the assignee to nobody, estimate 3 → none, the due date to none');
    const renamed = runMutation(s, { name: 'project.update', args: { id: projectId, name: 'Slate Two' } }, miles, 5);
    expect(describeChange(s, wrap(renamed[0]))).toBe('changed name to "Slate Two"');
  });

  it('describes label changes by name', () => {
    const s = new MemoryStore({ authoritative: true });
    const bugId = newId();
    runMutation(s, { name: 'label.create', args: { id: bugId, name: 'Bug', color: '#ff5d5d' } }, miles, 1);
    const wrap = (c: EntityChange): Change => ({ ...c, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const added: EntityChange = { entityType: 'issues', entityId: newId(), op: 'update', diff: { labelIds: [[], [bugId]], updatedAt: [1, 2] } };
    expect(describeChange(s, wrap(added))).toBe('changed labels (added Bug)');
    const swapped: EntityChange = { entityType: 'issues', entityId: newId(), op: 'update', diff: { labelIds: [[bugId], []], updatedAt: [1, 2] } };
    expect(describeChange(s, wrap(swapped))).toBe('changed labels (removed Bug)');
    const inserted: EntityChange = { entityType: 'labels', entityId: bugId, op: 'insert', diff: { name: [null, 'Bug'] } };
    expect(describeChange(s, wrap(inserted))).toBe('created label "Bug"');
    // Labels have no trash, so a label's soft delete reads as a delete, by name.
    const [deleted] = runMutation(s, { name: 'label.delete', args: { id: bugId } }, miles, 2).filter((c) => c.entityType === 'labels');
    expect(describeChange(s, wrap(deleted))).toBe('deleted label "Bug"');
  });

  it('describes status and issue-type changes by name', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const wrap = (e: EntityChange): Change => ({ ...e, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const only = (name: string, args: unknown, entityType: string, now: number) =>
      describeChange(s, wrap(runMutation(s, { name, args }, miles, now).find((x) => x.entityType === entityType)!));
    const qa = newId();
    expect(only('status.create', { id: qa, projectId, name: 'QA', color: '#112233', category: 'started' }, 'statuses', 2)).toBe('created status "QA"');
    expect(only('status.update', { id: qa, name: 'Review' }, 'statuses', 3)).toBe('renamed status to "Review"');
    expect(only('status.update', { id: qa, color: '#445566' }, 'statuses', 4)).toBe('changed color');
    expect(only('status.update', { id: qa, name: 'QA', category: 'completed' }, 'statuses', 5)).toBe('renamed status to "QA"; changed category started → completed');
    const todo = s.find('statuses', { projectId }).find((x) => x.name === 'Todo')!.id;
    expect(only('status.delete', { id: qa, targetStatusId: todo }, 'statuses', 6)).toBe('deleted status "QA"');
    const spike = newId();
    expect(only('issueType.create', { id: spike, name: 'Spike', icon: 'beaker', color: '#112233' }, 'issueTypes', 7)).toBe('created type "Spike"');
    expect(only('issueType.update', { id: spike, name: 'Probe' }, 'issueTypes', 8)).toBe('renamed type to "Probe"');
    expect(only('issueType.update', { id: spike, icon: 'bug' }, 'issueTypes', 9)).toBe('changed icon');
    const task = s.find('issueTypes').find((t) => t.name === 'Task')!.id;
    expect(only('issueType.delete', { id: spike, replacementTypeId: task }, 'issueTypes', 10)).toBe('deleted type "Probe"');
    expect(only('issueType.reorder', { id: task }, 'issueTypes', 11)).toBe('updated it');
  });

  it('describes parent and relation changes with issue ids', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const [a, b, c, d] = [newId(), newId(), newId(), newId()];
    for (const id of [a, b, c, d]) runMutation(s, { name: 'issue.create', args: { id, projectId, title: id } }, miles, 2);
    const wrap = (e: EntityChange): Change => ({ ...e, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const only = (changes: EntityChange[]) => describeChange(s, wrap(changes.find((x) => x.entityType !== 'projects')!));
    expect(only(runMutation(s, { name: 'issue.update', args: { id: b, parentId: a } }, miles, 3))).toBe('set parent to SLATE-1');
    expect(only(runMutation(s, { name: 'issue.update', args: { id: b, parentId: null } }, miles, 4))).toBe('removed the parent');
    expect(only(runMutation(s, { name: 'issue.update', args: { id: b, parentId: a, title: 'Renamed' } }, miles, 5))).toBe('changed title to "Renamed"; set parent to SLATE-1');
    const relate = (kind: string, from: string, to: string) => {
      const id = newId();
      return { id, text: only(runMutation(s, { name: 'relation.create', args: { id, issueId: from, relatedIssueId: to, kind } }, miles, 6)) };
    };
    expect(relate('blocks', a, d).text).toBe('marked as blocking SLATE-4');
    expect(relate('related', a, d).text).toBe('related to SLATE-4');
    const dup = relate('duplicate_of', a, d);
    expect(dup.text).toBe('marked as duplicate of SLATE-4');
    expect(only(runMutation(s, { name: 'relation.delete', args: { id: dup.id } }, miles, 7))).toBe('removed relation to SLATE-4');
  });

  it('FM-44: a relation reads from the viewing issue\'s side; the far end sees it inverted', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const [a, b] = [newId(), newId()];
    for (const id of [a, b]) runMutation(s, { name: 'issue.create', args: { id, projectId, title: id } }, miles, 2);
    const wrap = (e: EntityChange): Change => ({ ...e, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const relate = (kind: string) => {
      const id = newId();
      const change = wrap(runMutation(s, { name: 'relation.create', args: { id, issueId: a, relatedIssueId: b, kind } }, miles, 3)[0]);
      return { id, change };
    };
    const blocks = relate('blocks');
    expect(describeChange(s, blocks.change, a)).toBe('marked as blocking SLATE-2');
    expect(describeChange(s, blocks.change, b)).toBe('marked as blocked by SLATE-1');
    const related = relate('related');
    expect(describeChange(s, related.change, a)).toBe('related to SLATE-2');
    expect(describeChange(s, related.change, b)).toBe('related to SLATE-1');
    const dup = relate('duplicate_of');
    expect(describeChange(s, dup.change, a)).toBe('marked as duplicate of SLATE-2');
    expect(describeChange(s, dup.change, b)).toBe('marked SLATE-1 as a duplicate of this');
    const removed = wrap(runMutation(s, { name: 'relation.delete', args: { id: blocks.id } }, miles, 4)[0]);
    expect(describeChange(s, removed, a)).toBe('removed relation to SLATE-2');
    expect(describeChange(s, removed, b)).toBe('removed relation to SLATE-1');
    // No viewer: the issue the relation was made on.
    expect(describeChange(s, removed)).toBe('removed relation to SLATE-2');
  });

  it('describes attachments and moves', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const mk = (name: string, key: string) => {
      const id = newId();
      runMutation(s, { name: 'project.create', args: { id, name, key, statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
      return id;
    };
    const everdrift = mk('Everdrift', 'EVERDRIFT');
    const rekky = mk('Rekky', 'REKKY');
    const issueId = newId();
    for (const n of [1, 2]) runMutation(s, { name: 'issue.create', args: { id: n === 2 ? issueId : newId(), projectId: everdrift, title: 'x' } }, miles, 2);
    const wrap = (e: EntityChange): Change => ({ ...e, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const attId = newId();
    const [added] = runMutation(s, { name: 'attachment.create', args: { id: attId, issueId, kind: 'link', title: 'Design doc', url: 'https://example.com' } }, miles, 3);
    expect(describeChange(s, wrap(added))).toBe('attached "Design doc"');
    const [removed] = runMutation(s, { name: 'attachment.delete', args: { id: attId } }, miles, 4);
    expect(describeChange(s, wrap(removed))).toBe('removed attachment "Design doc"');
    const moved = runMutation(s, { name: 'issue.move', args: { id: issueId, projectId: rekky, aliasId: newId() } }, miles, 5);
    expect(describeChange(s, wrap(moved.find((c) => c.entityType === 'issues')!))).toBe('moved from EVERDRIFT to REKKY (was EVERDRIFT-2)');
    // Moving back reports the newest alias for the project it left, not an older one.
    const back = runMutation(s, { name: 'issue.move', args: { id: issueId, projectId: everdrift, aliasId: newId() } }, miles, 6);
    expect(describeChange(s, wrap(back.find((c) => c.entityType === 'issues')!))).toBe('moved from REKKY to EVERDRIFT (was REKKY-1)');
    // A change with no recorded old number and no alias to find reads without "(was ...)".
    const diff: EntityChange = { entityType: 'issues', entityId: issueId, op: 'update', diff: { projectId: [rekky, everdrift], updatedAt: [1, 2] } };
    s.find('issueAliases').forEach((a) => s.update('issueAliases', a.id, { deletedAt: 9 }));
    expect(describeChange(s, wrap(diff))).toBe('moved from REKKY to EVERDRIFT');
  });

  it('reads the old id of each move from that move, not from the newest alias (three moves)', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const mk = (name: string, key: string) => {
      const id = newId();
      runMutation(s, { name: 'project.create', args: { id, name, key, statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
      return id;
    };
    const everdrift = mk('Everdrift', 'EVERDRIFT');
    const rekky = mk('Rekky', 'REKKY');
    const issueId = newId();
    runMutation(s, { name: 'issue.create', args: { id: issueId, projectId: everdrift, title: 'x' } }, miles, 2);
    // EVERDRIFT-1 -> REKKY-1 -> EVERDRIFT-2 -> REKKY-2: the first and third moves keep the same number, so the diff omits it.
    const move = (projectId: string, now: number) => {
      const changes = runMutation(s, { name: 'issue.move', args: { id: issueId, projectId, aliasId: newId() } }, miles, now);
      const issue = changes.find((c) => c.entityType === 'issues')!;
      return { ...issue, seq: 1, ts: now, mid: null, actor: miles, mutation: 'issue.move' } as Change;
    };
    const first = move(rekky, 10);
    const second = move(everdrift, 11);
    const third = move(rekky, 12);
    expect(first.diff.number).toBeUndefined();
    expect(third.diff.number).toBeUndefined();
    expect(describeChange(s, first)).toBe('moved from EVERDRIFT to REKKY (was EVERDRIFT-1)');
    expect(describeChange(s, second)).toBe('moved from REKKY to EVERDRIFT (was REKKY-1)');
    expect(describeChange(s, third)).toBe('moved from EVERDRIFT to REKKY (was EVERDRIFT-2)');
  });
});

describe('describeChange: a parent the store does not hold (SLATE-93)', () => {
  it('reads "a deleted issue" for a viewer who sees every project, and the access text for others', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const child = newId();
    runMutation(s, { name: 'issue.create', args: { id: child, projectId, title: 'Child' } }, miles, 2);
    const change: Change = { seq: 1, ts: 0, mid: null, actor: miles, mutation: '', entityType: 'issues', entityId: child, op: 'update', diff: { parentId: [null, newId()] } } as Change;
    expect(describeChange(s, change)).toBe("set parent to an issue in a project you don't have access to");
    expect(describeChange(s, change, undefined, true)).toBe('set parent to a deleted issue');
  });
});

describe('describeChange: milestones', () => {
  it('describes milestone lifecycle and assignment in words', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const wrap = (c: EntityChange): Change => ({ ...c, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const run = (name: string, args: unknown, now: number) => runMutation(s, { name, args }, miles, now).map(wrap);
    const mId = newId();
    const created = run('milestone.create', { id: mId, projectId, name: 'Beta' }, 2);
    expect(describeChange(s, created[0])).toBe('created milestone "Beta"');
    const issueId = newId();
    run('issue.create', { id: issueId, projectId, title: 'x' }, 3);
    const set = run('issue.update', { id: issueId, milestoneId: mId }, 4);
    expect(describeChange(s, set[0])).toBe('set milestone to Beta');
    const renamed = run('milestone.update', { id: mId, name: 'Beta 2' }, 5);
    expect(describeChange(s, renamed[0])).toBe('renamed milestone to "Beta 2"');
    const both = run('milestone.update', { id: mId, name: 'Beta 3', targetDate: '2026-12-01' }, 6);
    expect(describeChange(s, both[0])).toBe('renamed milestone to "Beta 3"; changed target date to 2026-12-01');
    const dates = run('milestone.update', { id: mId, targetDate: null }, 7);
    expect(describeChange(s, dates[0])).toBe('changed the target date to none');
    const removed = run('issue.update', { id: issueId, milestoneId: null }, 8);
    expect(describeChange(s, removed[0])).toBe('removed the milestone');
    run('issue.update', { id: issueId, milestoneId: mId }, 9);
    const deleted = run('milestone.delete', { id: mId }, 10);
    expect(describeChange(s, deleted.find((c) => c.entityType === 'milestones')!)).toBe('deleted milestone "Beta 3"');
    expect(describeChange(s, deleted.find((c) => c.entityType === 'issues')!)).toBe('removed the milestone');
  });

  it('names the milestone alongside other issue changes', () => {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const mId = newId();
    runMutation(s, { name: 'milestone.create', args: { id: mId, projectId, name: 'Beta' } }, miles, 2);
    const issueId = newId();
    runMutation(s, { name: 'issue.create', args: { id: issueId, projectId, title: 'x' } }, miles, 3);
    const [c] = runMutation(s, { name: 'issue.update', args: { id: issueId, priority: 2, milestoneId: mId } }, miles, 4);
    expect(describeChange(s, { ...c, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' })).toBe('changed priority No priority → High; set milestone to Beta');
  });
});

describe('describeChange: project keys, state and views', () => {
  it('reads a key rename, archiving and views in words', () => {
    const s = new MemoryStore({ authoritative: true });
    const projectId = newId();
    runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Everdrift', key: 'EVERDRIFT', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    const wrap = (e: EntityChange): Change => ({ ...e, seq: 1, ts: 0, mid: null, actor: miles, mutation: '' });
    const describe_ = (name: string, args: unknown, entityType: string, now: number) =>
      describeChange(s, wrap(runMutation(s, { name, args }, miles, now).find((x) => x.entityType === entityType)!));
    const renamed = runMutation(s, { name: 'project.update', args: { id: projectId, key: 'DRIFT', aliasId: newId() } }, miles, 2);
    expect(describeChange(s, wrap(renamed.find((x) => x.entityType === 'projects')!))).toBe('changed key EVERDRIFT → DRIFT');
    expect(describe_('project.archive', { id: projectId, state: 'archived' }, 'projects', 4)).toBe('changed state active → archived');
    const view = newId();
    expect(describe_('view.create', { id: view, name: 'Mine', projectId: null, query: {} }, 'views', 5)).toBe('created view "Mine"');
    expect(describe_('view.update', { id: view, name: 'Mine 2' }, 'views', 6)).toBe('renamed view to "Mine 2"');
    expect(describe_('view.delete', { id: view }, 'views', 7)).toBe('deleted view "Mine 2"');
  });
});

describe('coalesceDescriptionEdits', () => {
  const line = (at: number, summary = 'changed the description', actorName = 'Miles') => ({ at, actorName, actorKind: 'user', summary });
  const min = 60_000;

  it('collapses a run by one actor, each within 10 minutes of the previous, into the latest', () => {
    const items = [line(0), line(8 * min), line(16 * min), line(24 * min)];
    expect(coalesceDescriptionEdits(items, (x) => x)).toEqual([line(24 * min)]);
  });

  it('breaks the run on a gap over 10 minutes, another actor, another kind of change, or a non-activity item', () => {
    const items = [line(0), line(11 * min), line(12 * min, 'changed the description', 'Claude'), line(13 * min, 'changed the title to "x"'), line(14 * min)];
    expect(coalesceDescriptionEdits(items, (x) => x)).toEqual(items);
    const withComment = [{ l: line(0) }, { l: undefined }, { l: line(min) }];
    expect(coalesceDescriptionEdits(withComment, (x) => x.l)).toEqual(withComment);
  });

  it('merges with the caller’s function (the issue page keeps the first row’s key)', () => {
    const items = [{ key: 'a', l: line(0) }, { key: 'b', l: line(min) }];
    expect(coalesceDescriptionEdits(items, (x) => x.l, (first, latest) => ({ ...latest, key: first.key }))).toEqual([{ key: 'a', l: line(min) }]);
  });
});

describe('describeChange for hard deletes', () => {
  it('says permanently deleted, for the issue and for any other table', () => {
    const s = new MemoryStore();
    const base = { seq: 1, ts: 0, mid: null, actor: { kind: 'system', id: 'system', name: 'Slate' } as Actor, mutation: 'purge', diff: {} };
    expect(describeChange(s, { ...base, entityType: 'issues', entityId: newId(), op: 'delete' })).toBe('permanently deleted the issue');
    expect(describeChange(s, { ...base, entityType: 'comments', entityId: newId(), op: 'delete' })).toBe('permanently deleted a comment');
    expect(describeChange(s, { ...base, entityType: 'milestones', entityId: newId(), op: 'delete' })).toBe('permanently deleted a milestone');
    expect(describeChange(s, { ...base, entityType: 'attachments', entityId: newId(), op: 'delete' })).toBe('permanently deleted an attachment');
    const word = (entityType: Change['entityType']) => describeChange(s, { ...base, entityType, entityId: newId(), op: 'delete' });
    expect(word('statuses')).toBe('permanently deleted a status');
    expect(word('issueAliases')).toBe('permanently deleted an issue alias');
    expect(word('keyAliases')).toBe('permanently deleted a key alias');
    expect(word('inboxReads')).toBe('permanently deleted an inbox read');
    expect(word('relations')).toBe('permanently deleted a relation');
    expect(word('labels')).toBe('permanently deleted a label');
    expect(word('views')).toBe('permanently deleted a view');
  });
});
