import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from './defaults';
import { newId } from './ids';
import { MemoryStore } from './memory-store';
import { runMutation } from './mutators';
import type { Priority } from './schema';
import type { Actor } from './tx';
import { boardGroupBy, DEFAULT_VIEW, evaluate, type ViewGroup, type ViewQuery } from './view-query';
import * as v from 'valibot';
import { StoredViewQuerySchema, filtersFromSearch, normalizeStoredQuery, sameFilters } from './view-schema';

const actor: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };
const NOW = 1_760_000_000_000;
const ME = '0199c1d2-0000-7000-8000-000000000001';
const OTHER = '0199c1d2-0000-7000-8000-000000000002';

function store() {
  const s = new MemoryStore({ authoritative: false });
  for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
  for (const [id, name] of [[ME, 'Me'], [OTHER, 'Other']]) {
    s.insert('members', { id, name, email: `${name.toLowerCase()}@example.test`, role: 'member', removedAt: null, createdAt: 0, updatedAt: 0, deletedAt: null });
  }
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
function statusNamed(s: MemoryStore, projectId: string, name: string) {
  return s.find('statuses', { projectId }).find((x) => x.name === name)!;
}
function typeNamed(s: MemoryStore, name: string) {
  return s.find('issueTypes').find((x) => x.name === name)!;
}
function createLabel(s: MemoryStore, name: string, projectId: string | null = null) {
  const id = newId();
  run(s, 'label.create', { id, name, color: '#8b7bff', projectId });
  return id;
}
function createMilestone(s: MemoryStore, projectId: string, name: string) {
  const id = newId();
  run(s, 'milestone.create', { id, projectId, name });
  return id;
}
function createIssue(s: MemoryStore, projectId: string, title: string, extra: Record<string, unknown> = {}, now = NOW) {
  const id = newId();
  run(s, 'issue.create', { id, projectId, title, ...extra }, now);
  return id;
}
function query(projectId: string | null, over: Partial<ViewQuery> = {}): ViewQuery {
  return { projectId, ...DEFAULT_VIEW, filters: {}, ...over };
}
const ctx = { meId: ME };
const shape = (groups: ViewGroup[]) => groups.map((g) => [g.label, g.issues.length]);
const titles = (g: ViewGroup) => g.issues.map((i) => i.title);

describe('evaluate: grouping', () => {
  it('groups by status in status order and keeps empty status groups', () => {
    const s = store();
    const p = createProject(s);
    const todo = statusNamed(s, p, 'Todo');
    createIssue(s, p, 'A', { statusId: todo.id });
    createIssue(s, p, 'B', { statusId: todo.id });
    createIssue(s, p, 'C', { statusId: statusNamed(s, p, 'Done').id });
    const groups = evaluate(s, query(p), ctx);
    expect(shape(groups)).toEqual([['Backlog', 0], ['Todo', 2], ['In Progress', 0], ['In Review', 0], ['Done', 1], ['Canceled', 0]]);
    expect(groups[1].value).toEqual({ field: 'statusId', id: todo.id });
    expect(groups[1].key).toBe(todo.id);
    expect(groups[1].color).toBe(todo.color);
  });

  it('groups by priority Urgent→Low then No priority, dropping empty groups', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'none', { priority: 0 });
    createIssue(s, p, 'low', { priority: 4 });
    createIssue(s, p, 'urgent', { priority: 1 });
    createIssue(s, p, 'medium', { priority: 3 });
    const groups = evaluate(s, query(p, { groupBy: 'priority' }), ctx);
    expect(shape(groups)).toEqual([['Urgent', 1], ['Medium', 1], ['Low', 1], ['No priority', 1]]);
    expect(groups.map((g) => g.value)).toEqual([
      { field: 'priority', id: 1 },
      { field: 'priority', id: 3 },
      { field: 'priority', id: 4 },
      { field: 'priority', id: 0 },
    ]);
  });

  it('groups by type in type order, dropping empty groups', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'default is Task');
    createIssue(s, p, 'a bug', { typeId: typeNamed(s, 'Bug').id });
    createIssue(s, p, 'a feature', { typeId: typeNamed(s, 'Feature').id });
    const groups = evaluate(s, query(p, { groupBy: 'type' }), ctx);
    expect(shape(groups)).toEqual([['Feature', 1], ['Bug', 1], ['Task', 1]]);
    expect(groups[1].value).toEqual({ field: 'typeId', id: typeNamed(s, 'Bug').id });
  });

  it('groups by label with multi-membership and a No label group', () => {
    const s = store();
    const p = createProject(s);
    const bug = createLabel(s, 'Bug');
    const drift = createLabel(s, 'Drift', p);
    createIssue(s, p, 'a', { labelIds: [bug, drift] }, NOW + 1);
    createIssue(s, p, 'b', { labelIds: [bug] }, NOW + 2);
    createIssue(s, p, 'c', {}, NOW + 3);
    const groups = evaluate(s, query(p, { groupBy: 'label' }), ctx);
    // Workspace labels first, then project labels; manual order puts newer issues on top.
    expect(shape(groups)).toEqual([['Bug', 2], ['Drift', 1], ['No label', 1]]);
    expect(titles(groups[0])).toEqual(['b', 'a']);
    expect(titles(groups[1])).toEqual(['a']);
    expect(titles(groups[2])).toEqual(['c']);
    expect(groups[0].value).toEqual({ field: 'labelId', id: bug });
    expect(groups[2].value).toEqual({ field: 'labelId', id: null });
  });

  it('workspace-wide label grouping offers workspace labels, then every project\'s labels prefixed with the project key', () => {
    const s = store();
    const p = createProject(s);
    const q = createProject(s, 'quill', 'Quill');
    const bug = createLabel(s, 'Bug');
    const drift = createLabel(s, 'Drift', p);
    const ink = createLabel(s, 'Ink', q);
    createIssue(s, p, 'both', { labelIds: [bug, drift] });
    createIssue(s, p, 'drift only', { labelIds: [drift] });
    createIssue(s, q, 'ink only', { labelIds: [ink] });
    createIssue(s, q, 'bare');
    const groups = evaluate(s, query(null, { groupBy: 'label' }), ctx);
    expect(shape(groups)).toEqual([['Bug', 1], ['EVERDRIFT · Drift', 2], ['QUILL · Ink', 1], ['No label', 1]]);
    expect(titles(groups[0])).toEqual(['both']);
    expect(titles(groups[1]).sort()).toEqual(['both', 'drift only']);
    expect(groups[1].value).toEqual({ field: 'labelId', id: drift });
    expect(titles(groups[2])).toEqual(['ink only']);
    expect(titles(groups[3])).toEqual(['bare']);
  });

  it('ungrouped (none) returns a single group "All issues"', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'A', {}, NOW + 1);
    createIssue(s, p, 'B', { statusId: statusNamed(s, p, 'Done').id }, NOW + 2);
    const groups = evaluate(s, query(p, { groupBy: 'none' }), ctx);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: 'all', label: 'All issues', color: null, value: { field: null, id: null } });
    expect(titles(groups[0])).toEqual(['B', 'A']);
  });

  it('groups by milestone in sort order (violet), then No milestone, dropping empty groups on a list', () => {
    const s = store();
    const p = createProject(s);
    const b = createMilestone(s, p, 'Beta');
    const a = createMilestone(s, p, 'Alpha');
    createMilestone(s, p, 'Empty');
    createIssue(s, p, 'in-a', { milestoneId: a });
    createIssue(s, p, 'in-b', { milestoneId: b });
    createIssue(s, p, 'loose');
    const groups = evaluate(s, query(p, { groupBy: 'milestone' }), ctx);
    expect(shape(groups)).toEqual([['Beta', 1], ['Alpha', 1], ['No milestone', 1]]);
    expect(groups[0]).toMatchObject({ key: b, color: '#8b7bff', value: { field: 'milestoneId', id: b } });
    expect(groups[2]).toMatchObject({ key: 'no-milestone', color: null, value: { field: 'milestoneId', id: null } });
    expect(titles(groups[2])).toEqual(['loose']);
  });

  it('milestone grouping with no milestones is a single No milestone group', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'A');
    const groups = evaluate(s, query(p, { groupBy: 'milestone' }), ctx);
    expect(shape(groups)).toEqual([['No milestone', 1]]);
    expect(groups[0].value).toEqual({ field: 'milestoneId', id: null });
  });

  it('ignores deleted milestones; an issue pointing at one falls into No milestone', () => {
    const s = store();
    const p = createProject(s);
    const m = createMilestone(s, p, 'Gone');
    const i = createIssue(s, p, 'orphan', { milestoneId: m });
    s.update('milestones', m, { deletedAt: NOW }); // a stale replica: the issue still points at it
    const groups = evaluate(s, query(p, { groupBy: 'milestone' }), ctx);
    expect(shape(groups)).toEqual([['No milestone', 1]]);
    expect(groups[0].issues.map((x) => x.id)).toEqual([i]);
  });

  it('workspace-wide milestone grouping prefixes the project key, projects in order', () => {
    const s = store();
    const a = createProject(s, 'slate', 'Slate');
    const b = createProject(s, 'rekky', 'Rekky');
    const rekkyBeta = createMilestone(s, b, 'Beta');
    const slateBeta = createMilestone(s, a, 'Beta');
    createIssue(s, a, 'a1', { milestoneId: slateBeta });
    createIssue(s, b, 'b1', { milestoneId: rekkyBeta });
    createIssue(s, b, 'b2');
    const groups = evaluate(s, query(null, { groupBy: 'milestone' }), ctx);
    expect(shape(groups)).toEqual([['SLATE · Beta', 1], ['REKKY · Beta', 1], ['No milestone', 1]]);
    expect(groups[0].value).toEqual({ field: 'milestoneId', id: slateBeta });
    expect(groups[0].color).toBe('#8b7bff');
  });

  it('workspace-wide query (projectId null) groups status by category across projects, dropping empty ones', () => {
    const s = store();
    const a = createProject(s, 'alpha', 'Alpha');
    const b = createProject(s, 'beta', 'Beta');
    createIssue(s, a, 'a-todo', { statusId: statusNamed(s, a, 'Todo').id });
    createIssue(s, b, 'b-todo', { statusId: statusNamed(s, b, 'Todo').id });
    createIssue(s, a, 'a-done', { statusId: statusNamed(s, a, 'Done').id });
    const groups = evaluate(s, query(null), ctx);
    expect(shape(groups)).toEqual([['Todo', 2], ['Done', 1]]);
    expect(groups.map((g) => g.key)).toEqual(['unstarted', 'completed']);
    expect(groups[0].value).toEqual({ field: null, id: null });
    expect(new Set(groups[0].issues.map((i) => i.projectId))).toEqual(new Set([a, b]));
  });

  it('FM-35: an issue whose status row is missing still appears, in an "Unknown status" group', () => {
    const s = store();
    const p = createProject(s);
    const id = createIssue(s, p, 'orphan');
    createIssue(s, p, 'fine', { statusId: statusNamed(s, p, 'Todo').id });
    s.update('issues', id, { statusId: newId() });
    const groups = evaluate(s, query(p), ctx);
    expect(shape(groups)).toEqual([['Backlog', 0], ['Todo', 1], ['In Progress', 0], ['In Review', 0], ['Done', 0], ['Canceled', 0], ['Unknown status', 1]]);
    expect(groups[6].key).toBe('unknown-status');
    expect(titles(groups[6])).toEqual(['orphan']);
    // Workspace-wide too.
    expect(shape(evaluate(s, query(null), ctx))).toEqual([['Todo', 1], ['Unknown status', 1]]);
  });
});

describe('evaluate: board layout', () => {
  it('maps label/none grouping to status on a board; milestone stays milestone', () => {
    expect(boardGroupBy('status')).toBe('status');
    expect(boardGroupBy('priority')).toBe('priority');
    expect(boardGroupBy('type')).toBe('type');
    expect(boardGroupBy('label')).toBe('status');
    expect(boardGroupBy('milestone')).toBe('milestone');
    expect(boardGroupBy('none')).toBe('status');
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'A');
    const groups = evaluate(s, query(p, { layout: 'board', groupBy: 'label' }), ctx);
    expect(groups.map((g) => g.label)).toEqual(DEFAULT_STATUSES.map((x) => x.name));
  });

  it('a board grouped by milestone keeps an empty column per milestone and No milestone', () => {
    const s = store();
    const p = createProject(s);
    const a = createMilestone(s, p, 'Alpha');
    createMilestone(s, p, 'Beta');
    createIssue(s, p, 'in-a', { milestoneId: a });
    const board = evaluate(s, query(p, { layout: 'board', groupBy: 'milestone' }), ctx);
    expect(shape(board)).toEqual([['Alpha', 1], ['Beta', 0], ['No milestone', 0]]);
    expect(board[1].value.field).toBe('milestoneId');
  });

  it('keeps empty priority and type columns on a board; a list drops them', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'urgent bug', { priority: 1, typeId: typeNamed(s, 'Bug').id });

    const listPriority = evaluate(s, query(p, { groupBy: 'priority' }), ctx);
    expect(shape(listPriority)).toEqual([['Urgent', 1]]);
    const boardPriority = evaluate(s, query(p, { groupBy: 'priority', layout: 'board' }), ctx);
    expect(shape(boardPriority)).toEqual([['Urgent', 1], ['High', 0], ['Medium', 0], ['Low', 0], ['No priority', 0]]);

    const listType = evaluate(s, query(p, { groupBy: 'type' }), ctx);
    expect(shape(listType)).toEqual([['Bug', 1]]);
    const boardType = evaluate(s, query(p, { groupBy: 'type', layout: 'board' }), ctx);
    expect(shape(boardType)).toEqual([['Feature', 0], ['Bug', 1], ['Task', 0], ['Chore', 0], ['Improvement', 0]]);
  });
});

describe('evaluate: ordering', () => {
  function seeded() {
    const s = store();
    const p = createProject(s);
    const prio = (n: Priority) => ({ priority: n });
    const i1 = createIssue(s, p, 'i1', prio(3), NOW + 1000);
    const i2 = createIssue(s, p, 'i2', prio(1), NOW + 2000);
    createIssue(s, p, 'i3', prio(0), NOW + 3000);
    createIssue(s, p, 'i4', prio(1), NOW + 4000);
    run(s, 'issue.update', { id: i1, description: 'touched' }, NOW + 5000);
    return { s, p, i1, i2 };
  }
  const flat = (s: MemoryStore, p: string, orderBy: ViewQuery['orderBy']) =>
    titles(evaluate(s, query(p, { groupBy: 'none', orderBy }), ctx)[0]);

  it('manual: sortOrder, new issues on top', () => {
    const { s, p } = seeded();
    expect(flat(s, p, 'manual')).toEqual(['i4', 'i3', 'i2', 'i1']);
  });

  it('manual follows an explicit sortOrder change', () => {
    const { s, p, i1, i2 } = seeded();
    s.update('issues', i1, { sortOrder: '0' });
    s.update('issues', i2, { sortOrder: '1' });
    const others = s.find('issues', { projectId: p }).filter((i) => i.id !== i1 && i.id !== i2);
    for (const o of others) s.update('issues', o.id, { sortOrder: `z${o.title}` });
    expect(flat(s, p, 'manual')).toEqual(['i1', 'i2', 'i3', 'i4']);
  });

  it('priority: urgent first, no priority last, ties by sortOrder', () => {
    const { s, p } = seeded();
    expect(flat(s, p, 'priority')).toEqual(['i4', 'i2', 'i1', 'i3']);
  });

  it('created: newest first', () => {
    const { s, p } = seeded();
    expect(flat(s, p, 'created')).toEqual(['i4', 'i3', 'i2', 'i1']);
  });

  it('updated: most recently updated first', () => {
    const { s, p } = seeded();
    expect(flat(s, p, 'updated')).toEqual(['i1', 'i4', 'i3', 'i2']);
  });

  it('applies the order within each group', () => {
    const { s, p } = seeded();
    const groups = evaluate(s, query(p, { groupBy: 'priority', orderBy: 'created' }), ctx);
    expect(groups.map((g) => [g.label, titles(g)])).toEqual([['Urgent', ['i4', 'i2']], ['Medium', ['i1']], ['No priority', ['i3']]]);
  });
});

describe('evaluate: filters', () => {
  const flatTitles = (s: MemoryStore, q: ViewQuery) => titles(evaluate(s, { ...q, groupBy: 'none' }, ctx)[0]).sort();

  it('categories and includeCompleted', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'backlog', { statusId: statusNamed(s, p, 'Backlog').id });
    createIssue(s, p, 'todo', { statusId: statusNamed(s, p, 'Todo').id });
    createIssue(s, p, 'done', { statusId: statusNamed(s, p, 'Done').id });
    createIssue(s, p, 'canceled', { statusId: statusNamed(s, p, 'Canceled').id });
    expect(flatTitles(s, query(p, { filters: { categories: ['unstarted', 'completed'] } }))).toEqual(['done', 'todo']);
    expect(flatTitles(s, query(p, { filters: { includeCompleted: false } }))).toEqual(['backlog', 'todo']);
    expect(flatTitles(s, query(p, { filters: { includeCompleted: true } }))).toEqual(['backlog', 'canceled', 'done', 'todo']);
    expect(flatTitles(s, query(p, { filters: { statusIds: [statusNamed(s, p, 'Done').id] } }))).toEqual(['done']);
  });

  it('priorities and typeIds', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'urgent', { priority: 1 });
    createIssue(s, p, 'low bug', { priority: 4, typeId: typeNamed(s, 'Bug').id });
    createIssue(s, p, 'none');
    expect(flatTitles(s, query(p, { filters: { priorities: [1, 4] } }))).toEqual(['low bug', 'urgent']);
    expect(flatTitles(s, query(p, { filters: { typeIds: [typeNamed(s, 'Bug').id] } }))).toEqual(['low bug']);
  });

  it('labelIds match any of the labels', () => {
    const s = store();
    const p = createProject(s);
    const bug = createLabel(s, 'Bug');
    const drift = createLabel(s, 'Drift', p);
    createIssue(s, p, 'bug', { labelIds: [bug] });
    createIssue(s, p, 'drift', { labelIds: [drift] });
    createIssue(s, p, 'plain');
    expect(flatTitles(s, query(p, { filters: { labelIds: [bug] } }))).toEqual(['bug']);
    expect(flatTitles(s, query(p, { filters: { labelIds: [bug, drift] } }))).toEqual(['bug', 'drift']);
  });

  it('assignee me / none / a specific user', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'mine', { assigneeId: ME });
    createIssue(s, p, 'theirs', { assigneeId: OTHER });
    createIssue(s, p, 'nobody');
    expect(flatTitles(s, query(p, { filters: { assignee: 'me' } }))).toEqual(['mine']);
    expect(flatTitles(s, query(p, { filters: { assignee: 'none' } }))).toEqual(['nobody']);
    expect(flatTitles(s, query(p, { filters: { assignee: OTHER } }))).toEqual(['theirs']);
  });

  it('creator me / a specific user, across projects; issues an agent made are not "me"', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'beta', 'Beta');
    const by = (who: Actor, projectId: string, title: string) => runMutation(s, { name: 'issue.create', args: { id: newId(), projectId, title } }, who, NOW);
    by({ kind: 'user', id: ME, name: 'Me' }, p, 'mine here');
    by({ kind: 'user', id: ME, name: 'Me' }, other, 'mine there');
    by({ kind: 'user', id: OTHER, name: 'Them' }, p, 'theirs');
    by({ kind: 'agent', id: 'client-1', name: 'Claude Code' }, p, 'agent');
    expect(flatTitles(s, query(null, { filters: { creator: 'me' } }))).toEqual(['mine here', 'mine there']);
    expect(flatTitles(s, query(p, { filters: { creator: 'me' } }))).toEqual(['mine here']);
    expect(flatTitles(s, query(null, { filters: { creator: OTHER } }))).toEqual(['theirs']);
    // An unknown creator matches nobody, never everybody (FM-49).
    expect(flatTitles(s, query(null, { filters: { creator: '00000000-0000-0000-0000-000000000000' } }))).toEqual([]);
    // With assignee: both must hold.
    createIssue(s, p, 'assigned only', { assigneeId: ME });
    expect(flatTitles(s, query(null, { filters: { creator: 'me', assignee: 'me' } }))).toEqual([]);
  });

  it('creator survives the URL and a stored view; a damaged one never widens', () => {
    expect(filtersFromSearch({ creator: 'me' })).toEqual({ creator: 'me' });
    expect(filtersFromSearch({ creator: OTHER })).toEqual({ creator: OTHER });
    expect(v.parse(StoredViewQuerySchema, { filters: { creator: 'me' } }).filters).toEqual({ creator: 'me' });
    expect(v.safeParse(StoredViewQuerySchema, { filters: { creator: 'none' } }).success).toBe(false);
    expect(v.safeParse(StoredViewQuerySchema, { filters: { creator: 'junk' } }).success).toBe(false);
    expect(normalizeStoredQuery({ filters: { creator: 'me' } }).filters).toEqual({ creator: 'me' });
    // Damaged (an old row, a hand-edited URL): matches nobody rather than dropping the filter.
    expect(normalizeStoredQuery({ filters: { creator: 5 } }).filters).toEqual({ creator: '00000000-0000-0000-0000-000000000000' });
    expect(filtersFromSearch({ creator: 'junk', priorities: [1] })).toEqual({ creator: '00000000-0000-0000-0000-000000000000', priorities: [1] });
  });

  it('milestoneIds: null matches issues with no milestone', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'A');
    expect(flatTitles(s, query(p, { filters: { milestoneIds: [null] } }))).toEqual(['A']);
    expect(evaluate(s, query(p, { groupBy: 'none', filters: { milestoneIds: [newId()] } }), ctx)[0].issues).toEqual([]);
  });

  it('text matches title or description, case-insensitively and trimmed', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'Fix Drift sync');
    createIssue(s, p, 'Other', { description: 'mentions DRIFT somewhere' });
    createIssue(s, p, 'Unrelated');
    expect(flatTitles(s, query(p, { filters: { text: '  drift ' } }))).toEqual(['Fix Drift sync', 'Other']);
    expect(flatTitles(s, query(p, { filters: { text: 'somewhere' } }))).toEqual(['Other']);
    expect(flatTitles(s, query(p, { filters: { text: '   ' } }))).toEqual(['Fix Drift sync', 'Other', 'Unrelated']);
  });

  it('trashed issues are excluded, and other projects are excluded from a project query', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'beta', 'Beta');
    const gone = createIssue(s, p, 'gone');
    createIssue(s, p, 'kept');
    createIssue(s, other, 'elsewhere');
    run(s, 'issue.delete', { id: gone }, NOW + 1);
    expect(flatTitles(s, query(p))).toEqual(['kept']);
    expect(flatTitles(s, query(null))).toEqual(['elsewhere', 'kept']);
  });

  it('filters combine with AND', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'mine urgent', { assigneeId: ME, priority: 1 });
    createIssue(s, p, 'mine low', { assigneeId: ME, priority: 4 });
    createIssue(s, p, 'theirs urgent', { assigneeId: OTHER, priority: 1 });
    expect(flatTitles(s, query(p, { filters: { assignee: 'me', priorities: [1] } }))).toEqual(['mine urgent']);
  });
});

describe('evaluate: showSubIssues', () => {
  const flatTitles = (s: MemoryStore, q: ViewQuery) => titles(evaluate(s, { ...q, groupBy: 'none' }, ctx)[0]).sort();
  it('shows sub-issues by default and when true; false drops issues with a live parent', () => {
    const s = store();
    const p = createProject(s);
    const parent = createIssue(s, p, 'parent');
    createIssue(s, p, 'child', { parentId: parent });
    const middle = createIssue(s, p, 'middle', { parentId: parent });
    createIssue(s, p, 'grandchild', { parentId: middle });
    createIssue(s, p, 'loner');
    const all = ['child', 'grandchild', 'loner', 'middle', 'parent'];
    expect(flatTitles(s, query(p))).toEqual(all);
    expect(flatTitles(s, query(p, { showSubIssues: true }))).toEqual(all);
    expect(flatTitles(s, query(p, { showSubIssues: false }))).toEqual(['loner', 'parent']);
  });

  it('false keeps an issue whose parent is trashed, and drops one whose parent lives in another project', () => {
    const s = store();
    const p = createProject(s);
    const other = createProject(s, 'beta', 'Beta');
    const gone = createIssue(s, p, 'gone parent');
    createIssue(s, p, 'orphaned', { parentId: gone });
    const remote = createIssue(s, other, 'remote parent');
    createIssue(s, p, 'cross-project child', { parentId: remote });
    run(s, 'issue.delete', { id: gone }, NOW + 1);
    expect(flatTitles(s, query(p, { showSubIssues: false }))).toEqual(['orphaned']);
  });
});

describe('evaluate: empty and unknown filter ids (FM-49, FM-50)', () => {
  const flatTitles = (s: MemoryStore, q: ViewQuery) => titles(evaluate(s, { ...q, groupBy: 'none' }, ctx)[0]).sort();

  it('empty arrays are no filter at all', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'one');
    createIssue(s, p, 'two', { priority: 1 });
    const empty = { statusIds: [], categories: [], typeIds: [], priorities: [], labelIds: [], milestoneIds: [] };
    expect(flatTitles(s, query(p, { filters: empty }))).toEqual(['one', 'two']);
    expect(flatTitles(s, query(p, { filters: { ...empty, priorities: [1] } }))).toEqual(['two']);
  });

  it('unknown ids are ignored while any known id remains', () => {
    const s = store();
    const p = createProject(s);
    const done = statusNamed(s, p, 'Done');
    createIssue(s, p, 'done', { statusId: done.id });
    createIssue(s, p, 'todo');
    expect(flatTitles(s, query(p, { filters: { statusIds: [done.id, newId()] } }))).toEqual(['done']);
    const bug = createLabel(s, 'Bug');
    createIssue(s, p, 'bug', { labelIds: [bug] });
    expect(flatTitles(s, query(p, { filters: { labelIds: [newId(), bug] } }))).toEqual(['bug']);
    const m = createMilestone(s, p, 'Beta');
    createIssue(s, p, 'in beta', { milestoneId: m });
    expect(flatTitles(s, query(p, { filters: { milestoneIds: [newId(), m] } }))).toEqual(['in beta']);
    expect(flatTitles(s, query(p, { filters: { milestoneIds: [newId(), null] } }))).toEqual(['bug', 'done', 'todo']);
    expect(flatTitles(s, query(p, { filters: { typeIds: [newId(), typeNamed(s, 'Task').id] } }))).toEqual(['bug', 'done', 'in beta', 'todo']);
  });

  it('when every id in a non-empty filter is unknown, the filter matches nothing (never widens to all)', () => {
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'todo');
    for (const filters of [{ statusIds: [newId()] }, { typeIds: [newId()] }, { labelIds: [newId(), newId()] }, { milestoneIds: [newId()] }]) {
      expect(flatTitles(s, query(p, { filters }))).toEqual([]);
    }
  });

  it('a deleted status, label or milestone counts as unknown', () => {
    const s = store();
    const p = createProject(s);
    const qa = newId();
    run(s, 'status.create', { id: qa, projectId: p, name: 'QA', color: '#112233', category: 'started' });
    createIssue(s, p, 'in qa', { statusId: qa });
    const todo = statusNamed(s, p, 'Todo');
    createIssue(s, p, 'todo', { statusId: todo.id });
    const filters = { statusIds: [qa, todo.id] };
    expect(flatTitles(s, query(p, { filters }))).toEqual(['in qa', 'todo']);
    run(s, 'status.delete', { id: qa, targetStatusId: todo.id });
    // The issue moved to Todo; the stale id in the view is ignored, the view still shows Todo.
    expect(flatTitles(s, query(p, { filters }))).toEqual(['in qa', 'todo']);
    expect(flatTitles(s, query(p, { filters: { statusIds: [qa] } }))).toEqual([]);
    const m = createMilestone(s, p, 'Beta');
    createIssue(s, p, 'beta', { milestoneId: m });
    run(s, 'milestone.delete', { id: m });
    expect(flatTitles(s, query(p, { filters: { milestoneIds: [m] } }))).toEqual([]);
    const l = createLabel(s, 'Bug');
    run(s, 'label.delete', { id: l });
    expect(flatTitles(s, query(p, { filters: { labelIds: [l] } }))).toEqual([]);
  });
});

describe('filters at the URL boundary (FM-50, FM-49)', () => {
  /*
   * Ways the `f` search param can go wrong:
   *  1. An empty list from a cleared chip survives in the URL and the list shows nothing.
   *  2. A param that isn't an object (a hand-edited URL, `f=abc`) throws or reads as a filter.
   *  3. A damaged entry widens the filter to everything instead of matching nothing.
   *  4. Two filter sets that differ only in value order count as different (a saved view looks edited).
   */
  it('normalises: empty lists and blank text drop out, text is trimmed (1)', () => {
    expect(filtersFromSearch({ statusIds: [], labelIds: [], text: '  ' })).toEqual({});
    expect(filtersFromSearch({ priorities: [1], text: ' bug ' })).toEqual({ priorities: [1], text: 'bug' });
    expect(filtersFromSearch(undefined)).toBeUndefined();
  });

  it('ignores a param that is not an object (2)', () => {
    for (const raw of ['abc', 7, null, [1, 2], true]) expect(filtersFromSearch(raw)).toBeUndefined();
  });

  it('salvages a damaged filter without widening it (3)', () => {
    const id = newId();
    expect(filtersFromSearch({ statusIds: [id, 'junk'], priorities: [9, 2] })).toEqual({ statusIds: [id], priorities: [2] });
    const none = filtersFromSearch({ statusIds: ['junk'], bogus: 1 })!;
    const s = store();
    const p = createProject(s);
    createIssue(s, p, 'todo');
    expect(evaluate(s, query(p, { filters: none, groupBy: 'none' }), ctx)[0].issues).toEqual([]);
  });

  it('compares filter sets regardless of value order, after normalising (4)', () => {
    const [a, b] = [newId(), newId()];
    expect(sameFilters({ statusIds: [a, b], text: 'x' }, { text: 'x ', statusIds: [b, a] })).toBe(true);
    expect(sameFilters({ statusIds: [] }, {})).toBe(true);
    expect(sameFilters({ milestoneIds: [null] }, { milestoneIds: [null] })).toBe(true);
    expect(sameFilters({ statusIds: [a] }, { statusIds: [a, b] })).toBe(false);
    expect(sameFilters({ includeCompleted: false }, {})).toBe(false);
    expect(sameFilters({ assignee: 'me' }, { assignee: 'none' })).toBe(false);
  });
});

describe('evaluate: archived projects', () => {
  const flatTitles = (s: MemoryStore, q: ViewQuery) => titles(evaluate(s, { ...q, groupBy: 'none' }, ctx)[0]).sort();

  function twoProjects() {
    const s = store();
    const live = createProject(s, 'live', 'Live');
    const old = createProject(s, 'old', 'Old');
    createIssue(s, live, 'live issue');
    createIssue(s, old, 'old issue');
    run(s, 'project.archive', { id: old, state: 'archived' });
    return { s, live, old };
  }

  it('workspace-wide queries leave out archived projects unless includeArchived is true', () => {
    const { s } = twoProjects();
    expect(flatTitles(s, query(null))).toEqual(['live issue']);
    expect(flatTitles(s, query(null, { filters: { includeArchived: false } }))).toEqual(['live issue']);
    expect(flatTitles(s, query(null, { filters: { includeArchived: true } }))).toEqual(['live issue', 'old issue']);
  });

  it('a paused project still counts as live', () => {
    const { s, old } = twoProjects();
    run(s, 'project.archive', { id: old, state: 'paused' });
    expect(flatTitles(s, query(null))).toEqual(['live issue', 'old issue']);
  });

  it('a query scoped to an archived project still evaluates', () => {
    const { s, old } = twoProjects();
    expect(flatTitles(s, query(old))).toEqual(['old issue']);
  });

  it('workspace milestone grouping skips archived projects unless includeArchived is true', () => {
    const { s, live, old } = twoProjects();
    createMilestone(s, live, 'Beta');
    const oldMilestone = createMilestone(s, old, 'Legacy');
    const groups = (filters: ViewQuery['filters']) => evaluate(s, query(null, { groupBy: 'milestone', layout: 'board', filters }), ctx).map((g) => g.label);
    expect(groups({})).toEqual(['LIVE · Beta', 'No milestone']);
    expect(groups({ includeArchived: true })).toEqual(['LIVE · Beta', 'OLD · Legacy', 'No milestone']);
    expect(s.get('milestones', oldMilestone)).toBeDefined();
  });

  it('workspace label grouping skips archived projects\' labels unless includeArchived is true', () => {
    const { s, live, old } = twoProjects();
    createLabel(s, 'Bug');
    const fresh = createLabel(s, 'Fresh', live);
    const legacy = createLabel(s, 'Legacy', old);
    createIssue(s, live, 'fresh issue', { labelIds: [fresh] });
    createIssue(s, old, 'legacy issue', { labelIds: [legacy] });
    const groups = (filters: ViewQuery['filters']) => evaluate(s, query(null, { groupBy: 'label', filters }), ctx).map((g) => g.label);
    expect(groups({})).toEqual(['LIVE · Fresh', 'No label']);
    expect(groups({ includeArchived: true })).toEqual(['LIVE · Fresh', 'OLD · Legacy', 'No label']);
  });
});
