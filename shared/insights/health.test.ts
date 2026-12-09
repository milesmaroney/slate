import { describe, expect, it } from 'vitest';
import type { IssueRow, MilestoneRow, RelationRow, StatusRow } from '../schema';
import { blockersOf, isOpenIssue, milestoneProgress } from '../queries';
import { activeMilestone, projectHealth, workspaceHealth } from './health';
import { issueRow, milestoneRow, relationRow, statusRow, storeOf } from './testing';

const statuses = [
  statusRow({ id: 'backlog', category: 'backlog' }),
  statusRow({ id: 'todo', category: 'unstarted' }),
  statusRow({ id: 'doing', category: 'started' }),
  statusRow({ id: 'done', category: 'completed' }),
  statusRow({ id: 'canceled', category: 'canceled' }),
];

function build(rows: { milestones?: MilestoneRow[]; issues?: IssueRow[]; relations?: RelationRow[]; statuses?: StatusRow[] }) {
  return storeOf({ statuses: rows.statuses ?? statuses, milestones: rows.milestones ?? [], issues: rows.issues ?? [], relations: rows.relations ?? [] });
}

describe('projectHealth', () => {
  it('FM-92: a project with no milestones and no issues has nothing to show, not an error', () => {
    const r = projectHealth(build({}), 'p1');
    expect({ active: r.active, progress: r.progress, open: r.open, blocked: r.blocked }).toEqual({ active: null, progress: null, open: 0, blocked: 0 });
    expect(r.projectId).toBe('p1');
  });

  it('counts open as live issues in backlog, unstarted or started; trashed, done and canceled do not count', () => {
    const issues = [
      issueRow({ id: 'a', statusId: 'backlog' }), issueRow({ id: 'b', statusId: 'todo' }), issueRow({ id: 'c', statusId: 'doing' }),
      issueRow({ id: 'd', statusId: 'done' }), issueRow({ id: 'e', statusId: 'canceled' }), issueRow({ id: 'f', statusId: 'todo', deletedAt: 5 }),
      issueRow({ id: 'g', statusId: 'todo', projectId: 'p2' }),
    ];
    expect(projectHealth(build({ issues }), 'p1').open).toBe(3);
  });

  describe('blocked', () => {
    const base = [issueRow({ id: 'blocker', statusId: 'doing' }), issueRow({ id: 'blocked', statusId: 'todo' })];
    const rel = relationRow({ id: 'r1', issueId: 'blocker', relatedIssueId: 'blocked' });
    it('counts an open issue with an open blocker once', () => {
      expect(projectHealth(build({ issues: base, relations: [rel] }), 'p1').blocked).toBe(1);
    });
    it('counts 0 when the blocker is done', () => {
      const issues = [issueRow({ id: 'blocker', statusId: 'done' }), base[1]];
      expect(projectHealth(build({ issues, relations: [rel] }), 'p1').blocked).toBe(0);
    });
    it('counts 0 when the relation is deleted', () => {
      expect(projectHealth(build({ issues: base, relations: [{ ...rel, deletedAt: 9 }] }), 'p1').blocked).toBe(0);
    });
    it('does not count a done issue that still has an open blocker', () => {
      const issues = [base[0], issueRow({ id: 'blocked', statusId: 'done' })];
      expect(projectHealth(build({ issues, relations: [rel] }), 'p1').blocked).toBe(0);
    });
  });

  it('carries the active milestone and its progress', () => {
    const issues = [issueRow({ id: 'a', milestoneId: 'm1', statusId: 'done' }), issueRow({ id: 'b', milestoneId: 'm1', statusId: 'todo' })];
    const r = projectHealth(build({ milestones: [milestoneRow({ id: 'm1', targetDate: '2026-11-01' })], issues }), 'p1');
    expect(r.active?.id).toBe('m1');
    expect(r.progress).toEqual({ total: 2, completed: 1, canceled: 0, open: 1, percent: 50 });
  });
});

describe('activeMilestone', () => {
  const open = (id: string, milestoneId: string, statusId = 'todo') => issueRow({ id, milestoneId, statusId });

  it('chooses the earliest target among milestones with open issues', () => {
    const milestones = [milestoneRow({ id: 'late', targetDate: '2026-12-01' }), milestoneRow({ id: 'soon', targetDate: '2026-11-01' })];
    expect(activeMilestone(build({ milestones, issues: [open('a', 'late'), open('b', 'soon')] }), 'p1')?.id).toBe('soon');
  });
  it('skips a milestone whose issues are all done', () => {
    const milestones = [milestoneRow({ id: 'finished', targetDate: '2026-11-01' }), milestoneRow({ id: 'next', targetDate: '2026-12-01' })];
    expect(activeMilestone(build({ milestones, issues: [open('a', 'finished', 'done'), open('b', 'next')] }), 'p1')?.id).toBe('next');
  });
  it('skips a milestone with no issues at all', () => {
    expect(activeMilestone(build({ milestones: [milestoneRow({ id: 'empty', targetDate: '2026-11-01' })] }), 'p1')).toBeNull();
  });
  it('lets a milestone with a target beat one without', () => {
    const milestones = [milestoneRow({ id: 'none', sortOrder: 'a0' }), milestoneRow({ id: 'dated', targetDate: '2027-06-01', sortOrder: 'a1' })];
    expect(activeMilestone(build({ milestones, issues: [open('a', 'none'), open('b', 'dated')] }), 'p1')?.id).toBe('dated');
  });
  it('orders two undated milestones by sort order', () => {
    const milestones = [milestoneRow({ id: 'second', sortOrder: 'a1' }), milestoneRow({ id: 'first', sortOrder: 'a0' })];
    expect(activeMilestone(build({ milestones, issues: [open('a', 'second'), open('b', 'first')] }), 'p1')?.id).toBe('first');
  });
  it('never picks a deleted milestone, and ignores other projects', () => {
    const milestones = [milestoneRow({ id: 'gone', targetDate: '2026-11-01', deletedAt: 9 }), milestoneRow({ id: 'other', projectId: 'p2', targetDate: '2026-10-20' })];
    expect(activeMilestone(build({ milestones, issues: [open('a', 'gone'), open('b', 'other')] }), 'p1')).toBeNull();
  });
});

describe('workspaceHealth', () => {
  // The per-project algorithm the index replaced: a relation scan per open issue, an issue scan per milestone.
  function reference(store: ReturnType<typeof build>, projectId: string) {
    const open = store.find('issues', { projectId }).filter((i) => isOpenIssue(store, i));
    const candidates = store.find('milestones', { projectId }).filter((m) => m.deletedAt === null && milestoneProgress(store, m.id).open > 0);
    candidates.sort((a, b) => (a.targetDate ?? '9999-12-31').localeCompare(b.targetDate ?? '9999-12-31') || (a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : 0));
    const active = candidates[0] ?? null;
    return { projectId, active, progress: active ? milestoneProgress(store, active.id) : null, open: open.length, blocked: open.filter((i) => blockersOf(store, i.id).length > 0).length };
  }
  const p2 = (id: string, category: StatusRow['category']) => statusRow({ id, projectId: 'p2', category });
  const store = () =>
    build({
      statuses: [...statuses, p2('p2todo', 'unstarted'), p2('p2done', 'completed')],
      milestones: [
        milestoneRow({ id: 'm1', targetDate: '2026-11-01' }), milestoneRow({ id: 'm2', targetDate: '2026-10-20', sortOrder: 'a1' }),
        milestoneRow({ id: 'm3', deletedAt: 4 }), milestoneRow({ id: 'n1', projectId: 'p2', sortOrder: 'a2' }), milestoneRow({ id: 'n2', projectId: 'p2', targetDate: '2026-12-01' }),
      ],
      issues: [
        issueRow({ id: 'a', milestoneId: 'm1', statusId: 'todo' }), issueRow({ id: 'b', milestoneId: 'm1', statusId: 'done' }),
        issueRow({ id: 'c', milestoneId: 'm2', statusId: 'done' }), issueRow({ id: 'd', milestoneId: 'm2', statusId: 'canceled' }),
        issueRow({ id: 'e', milestoneId: 'm2', statusId: 'doing', deletedAt: 3 }), issueRow({ id: 'f', milestoneId: 'm3', statusId: 'todo' }),
        issueRow({ id: 'g', statusId: 'backlog' }), issueRow({ id: 'h', statusId: 'doing' }),
        issueRow({ id: 'x', projectId: 'p2', milestoneId: 'n1', statusId: 'p2todo' }), issueRow({ id: 'y', projectId: 'p2', milestoneId: 'n2', statusId: 'p2done' }),
        issueRow({ id: 'z', projectId: 'p2', statusId: 'p2todo' }),
      ],
      relations: [
        relationRow({ id: 'r1', issueId: 'h', relatedIssueId: 'a' }), // open blocks open, same project
        relationRow({ id: 'r2', issueId: 'x', relatedIssueId: 'g' }), // a p2 issue blocks a p1 issue
        relationRow({ id: 'r3', issueId: 'b', relatedIssueId: 'h' }), // a done blocker: not blocked
        relationRow({ id: 'r4', issueId: 'e', relatedIssueId: 'z' }), // a trashed blocker: not blocked
        relationRow({ id: 'r5', issueId: 'a', relatedIssueId: 'x', deletedAt: 7 }), // a deleted relation
        relationRow({ id: 'r6', issueId: 'g', relatedIssueId: 'y' }), // blocks a done issue: not counted
        relationRow({ id: 'r7', issueId: 'z', relatedIssueId: 'a', kind: 'related' }), // not a blocker
        relationRow({ id: 'r8', issueId: 'h', relatedIssueId: 'g' }), // a second blocker of g: still one issue
      ],
    });

  it('equals the per-project results for every project, in one pass', () => {
    const s = store();
    const all = workspaceHealth(s, ['p1', 'p2', 'p3']);
    expect([...all.keys()]).toEqual(['p1', 'p2', 'p3']);
    for (const id of ['p1', 'p2', 'p3']) expect(all.get(id)).toEqual(reference(s, id));
    expect([all.get('p1')!.open, all.get('p1')!.blocked, all.get('p1')!.active?.id]).toEqual([4, 2, 'm1']);
    expect([all.get('p2')!.open, all.get('p2')!.blocked, all.get('p2')!.active?.id]).toEqual([2, 0, 'n1']);
  });
  it('stays equal when a relation is deleted, a blocker closes or an issue is trashed', () => {
    const s = store();
    s.put('relations', { ...s.get('relations', 'r1')!, deletedAt: 20 });
    expect(workspaceHealth(s, ['p1']).get('p1')).toEqual(reference(s, 'p1'));
    expect(workspaceHealth(s, ['p1']).get('p1')!.blocked).toBe(1);
    s.put('issues', { ...s.get('issues', 'x')!, statusId: 'p2done' });
    expect(workspaceHealth(s, ['p1', 'p2']).get('p1')).toEqual(reference(s, 'p1'));
    expect(workspaceHealth(s, ['p1']).get('p1')!.blocked).toBe(1); // r8: h still blocks g
    s.put('issues', { ...s.get('issues', 'h')!, deletedAt: 21 });
    const after = workspaceHealth(s, ['p1', 'p2']);
    for (const id of ['p1', 'p2']) expect(after.get(id)).toEqual(reference(s, id));
    expect(after.get('p1')!.blocked).toBe(0);
  });
});
