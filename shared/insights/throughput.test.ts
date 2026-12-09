import { describe, expect, it } from 'vitest';
import { utcCalendar } from './calendar';
import { issueRow } from './testing';
import { weeklyThroughput } from './throughput';

// 2026-10-14 is a Wednesday; its week starts Monday 2026-10-12.
const NOW = Date.UTC(2026, 9, 14, 15);
const at = (y: number, m: number, d: number, h = 12, min = 0) => Date.UTC(y, m - 1, d, h, min);
const done = (id: string, completedAt: number, over = {}) => issueRow({ id, statusId: 'done', completedAt, ...over });
const run = (issues: ReturnType<typeof issueRow>[], measure: 'count' | 'points' = 'count') =>
  weeklyThroughput({ issues, keyOf: (i) => i.typeId, calendar: utcCalendar, now: NOW, measure });

describe('weeklyThroughput', () => {
  it('has 12 weeks, oldest first, ending with this partial week', () => {
    const weeks = run([]);
    expect(weeks).toHaveLength(12);
    expect(weeks[11].week).toBe('2026-10-12');
    expect(weeks[0].week).toBe('2026-07-27');
    expect(weeks.every((w) => w.total === 0)).toBe(true);
  });
  it('FM-87: Sunday night and Monday morning are different weeks', () => {
    const weeks = run([done('sun', at(2026, 10, 11, 23, 59)), done('mon', at(2026, 10, 12, 0, 0))]);
    expect(weeks[10]).toMatchObject({ week: '2026-10-05', total: 1 });
    expect(weeks[11]).toMatchObject({ week: '2026-10-12', total: 1 });
  });
  it('drops completions before the window, open and trashed issues; stacks by key; points sum estimates', () => {
    const issues = [
      done('old', at(2026, 7, 26)), // the Sunday before the first week
      done('a', at(2026, 10, 13), { typeId: 'bug', estimate: 3 }),
      done('b', at(2026, 10, 13), { typeId: 'feat', estimate: null }),
      done('t', at(2026, 10, 13), { deletedAt: at(2026, 10, 14) }),
      issueRow({ id: 'open' }),
    ];
    expect(run(issues)[11]).toEqual({ week: '2026-10-12', total: 2, byKey: { bug: 1, feat: 1 } });
    expect(run(issues, 'points')[11]).toEqual({ week: '2026-10-12', total: 3, byKey: { bug: 3, feat: 0 } });
    expect(run(issues).reduce((n, w) => n + w.total, 0)).toBe(2);
  });
});
