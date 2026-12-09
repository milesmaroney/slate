import { describe, expect, it } from 'vitest';
import { utcCalendar } from './calendar';
import { cumulativeFlow } from './flow';
import { event, issueRow } from './testing';
import { buildTimelines } from './timeline';

const day = (n: number, h = 12) => Date.UTC(2026, 9, 1 + n, h);
const CATS = { backlog: 'backlog', todo: 'unstarted', doing: 'started', done: 'completed', dropped: 'canceled' } as const;
const of = (id: string) => CATS[id as keyof typeof CATS];
const flow = (issues: ReturnType<typeof issueRow>[], events: ReturnType<typeof event>[], measure: 'count' | 'points' = 'count') =>
  cumulativeFlow({ timelines: buildTimelines(issues, events, Infinity), categoryOf: of, projectId: 'p1', calendar: utcCalendar, now: day(5), days: 6, measure });
const row = (d: { date: string; completed: number; started: number; unstarted: number; backlog: number }) => [d.date.slice(8), d.completed, d.started, d.unstarted, d.backlog];

describe('cumulativeFlow', () => {
  it('counts each category at the end of each day, oldest first', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), statusId: 'done', startedAt: day(1), completedAt: day(3) });
    const b = issueRow({ id: 'b', createdAt: day(2), statusId: 'backlog' });
    const events = [event(1, day(1), { statusId: ['todo', 'doing'], startedAt: [null, day(1)] }, 'a'), event(2, day(3), { statusId: ['doing', 'done'], completedAt: [null, day(3)] }, 'a')];
    expect(flow([a, b], events).map(row)).toEqual([
      ['01', 0, 0, 1, 0],
      ['02', 0, 1, 0, 0],
      ['03', 0, 1, 0, 1],
      ['04', 1, 0, 0, 1],
      ['05', 1, 0, 0, 1],
      ['06', 1, 0, 0, 1],
    ]);
  });

  it('FM-86: follows moves in and out and leaves canceled and trashed issues out', () => {
    const out = issueRow({ id: 'out', createdAt: day(0), projectId: 'p2' });
    const into = issueRow({ id: 'into', createdAt: day(0), projectId: 'p1' });
    const dropped = issueRow({ id: 'dropped', createdAt: day(0), statusId: 'dropped', canceledAt: day(2) });
    const trashed = issueRow({ id: 'trashed', createdAt: day(0), deletedAt: day(4) });
    const events = [
      event(1, day(2), { projectId: ['p1', 'p2'] }, 'out'),
      event(2, day(3), { projectId: ['p2', 'p1'] }, 'into'),
      event(3, day(4), { deletedAt: [null, day(4)] }, 'trashed'),
    ];
    // unstarted per day: out (days 0-1), into (days 3-5), dropped (days 0-1, canceled from day 2), trashed (days 0-3).
    expect(flow([out, into, dropped, trashed], events).map((d) => d.unstarted)).toEqual([3, 3, 1, 2, 1, 1]);
  });

  it('sums rewound estimates in points mode', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), estimate: 5 });
    expect(flow([a], [event(1, day(2), { estimate: [3, 5] }, 'a')], 'points').map((d) => d.unstarted)).toEqual([3, 3, 5, 5, 5, 5]);
  });
});
