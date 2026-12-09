import { describe, expect, it } from 'vitest';
import { openWork } from './breakdown';
import { issueRow } from './testing';

const CATS = { backlog: 'backlog', todo: 'unstarted', doing: 'started', done: 'completed', dropped: 'canceled' } as const;
const of = (id: string) => CATS[id as keyof typeof CATS];

describe('openWork', () => {
  const issues = [
    issueRow({ id: 'a', typeId: 'bug', priority: 1, statusId: 'todo', estimate: 3 }),
    issueRow({ id: 'b', typeId: 'bug', priority: 0, statusId: 'backlog' }),
    issueRow({ id: 'c', typeId: 'feat', priority: 4, statusId: 'doing', estimate: 2 }),
    issueRow({ id: 'd', typeId: 'feat', priority: 2, statusId: 'done' }),
    issueRow({ id: 'e', typeId: 'feat', priority: 2, statusId: 'dropped' }),
    issueRow({ id: 'f', typeId: 'chore', priority: 2, statusId: 'todo', deletedAt: 5 }),
  ];
  it('counts live open issues by type, priority (Urgent → Low, then No priority) and category', () => {
    const r = openWork({ issues, categoryOf: of, measure: 'count' });
    expect(r.total).toBe(3);
    expect(r.count).toBe(3);
    expect(r.byType).toEqual([{ key: 'bug', value: 2, count: 2 }, { key: 'feat', value: 1, count: 1 }]);
    expect(r.byPriority.map((s) => s.key)).toEqual(['1', '4', '0']);
    expect(r.byCategory).toEqual([{ key: 'backlog', value: 1, count: 1 }, { key: 'unstarted', value: 1, count: 1 }, { key: 'started', value: 1, count: 1 }]);
  });
  it('weights by estimate in points mode but keeps counts', () => {
    const r = openWork({ issues, categoryOf: of, measure: 'points' });
    expect(r.total).toBe(5);
    expect(r.count).toBe(3);
    expect(r.byType).toEqual([{ key: 'bug', value: 3, count: 2 }, { key: 'feat', value: 2, count: 1 }]);
  });
});
