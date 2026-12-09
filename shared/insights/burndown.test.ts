import { describe, expect, it } from 'vitest';
import type { MilestoneRow } from '../schema';
import { burndown } from './burndown';
import { utcCalendar } from './calendar';
import { buildTimelines } from './timeline';
import { event, issueRow } from './testing';

const day = (n: number, h = 12) => Date.UTC(2026, 9, 1 + n, h);
const CATS = { todo: 'unstarted', doing: 'started', done: 'completed', dropped: 'canceled' } as const;
const of = (id: string) => CATS[id as keyof typeof CATS];
const milestone = (over: Partial<MilestoneRow> = {}): MilestoneRow => ({
  id: 'm1', createdAt: day(0), updatedAt: day(0), deletedAt: null, projectId: 'p1', name: 'Beta', description: '',
  startDate: '2026-10-01', targetDate: '2026-10-11', sortOrder: 'a0', ...over,
});
const run = (issues: ReturnType<typeof issueRow>[], events: ReturnType<typeof event>[], over: Partial<Parameters<typeof burndown>[0]> = {}) =>
  burndown({ timelines: buildTimelines(issues, events, Infinity), categoryOf: of, milestone: milestone(), calendar: utcCalendar, now: day(5), measure: 'count', ...over });

describe('burndown', () => {
  it('counts scope and remaining at the end of each day from the start date to today', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1', statusId: 'done', completedAt: day(2) });
    const b = issueRow({ id: 'b', createdAt: day(0), milestoneId: 'm1' });
    const events = [event(1, day(2), { statusId: ['todo', 'done'], completedAt: [null, day(2)] }, 'a')];
    const r = run([a, b], events);
    expect(r.start).toBe('2026-10-01');
    expect(r.today).toBe('2026-10-06');
    expect(r.days.map((d) => [d.date.slice(8), d.scope, d.remaining])).toEqual([
      ['01', 2, 2], ['02', 2, 2], ['03', 2, 1], ['04', 2, 1], ['05', 2, 1], ['06', 2, 1],
    ]);
    expect(r.ideal).toEqual({ from: { date: '2026-10-01', value: 2 }, to: { date: '2026-10-11', value: 0 } });
  });

  it('starts on the first day an issue was in it when there is no start date, and has no ideal without a target', () => {
    const a = issueRow({ id: 'a', createdAt: day(1), milestoneId: null });
    const events = [event(1, day(3), { milestoneId: [null, 'm1'] }, 'a')];
    // The issue is currently out again: it was in from day 3 to day 4.
    const now = issueRow({ ...a, milestoneId: null });
    const r = run([now], [...events, event(2, day(4), { milestoneId: ['m1', null] }, 'a')], { milestone: milestone({ startDate: null, targetDate: null }) });
    expect(r.start).toBe('2026-10-04');
    expect(r.days.map((d) => d.scope)).toEqual([1, 0, 0]);
    expect(r.ideal).toBeNull();
  });

  it('FM-76: an issue moved to another project leaves the scope that day', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), projectId: 'p2', milestoneId: null });
    const events = [event(1, day(3), { projectId: ['p1', 'p2'], milestoneId: ['m1', null] }, 'a')];
    expect(run([a], events).days.map((d) => d.scope)).toEqual([1, 1, 1, 0, 0, 0]);
  });

  it('FM-75: a trashed issue is out from the trash time and back on restore', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1', deletedAt: null });
    const events = [event(1, day(1), { deletedAt: [null, day(1)] }, 'a'), event(2, day(3), { deletedAt: [day(1), null] }, 'a')];
    expect(run([a], events).days.map((d) => d.scope)).toEqual([1, 0, 0, 1, 1, 1]);
  });

  it('leaves canceled issues out of scope and counts issues before they existed as nothing', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1', statusId: 'dropped', canceledAt: day(2) });
    const b = issueRow({ id: 'b', createdAt: day(4), milestoneId: 'm1' });
    const r = run([a, b], []);
    expect(r.days.map((d) => d.scope)).toEqual([1, 1, 0, 0, 1, 1]);
  });

  it('FM-72: an imported milestone issue charts from its timestamps', () => {
    const imported = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1', statusId: 'done', startedAt: day(1), completedAt: day(3) });
    expect(run([imported], []).days.map((d) => d.remaining)).toEqual([1, 1, 1, 0, 0, 0]);
  });

  it('points mode sums rewound estimates and reports unestimated open issues', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1', estimate: 5 });
    const b = issueRow({ id: 'b', createdAt: day(0), milestoneId: 'm1', estimate: null });
    const events = [event(1, day(2), { estimate: [3, 5] }, 'a')];
    const r = run([a, b], events, { measure: 'points' });
    expect(r.days.map((d) => d.remaining)).toEqual([3, 3, 5, 5, 5, 5]);
    expect(r.unestimated).toBe(1);
    expect(run([a, b], events).unestimated).toBe(0);
  });

  it('FM-85: counts the issues in scope today in either measure; an empty or all-canceled milestone has none', () => {
    const empty = run([], []);
    expect(empty.inScope).toBe(0);
    expect(empty.days.every((d) => d.scope === 0 && d.remaining === 0)).toBe(true);
    const dropped = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1', statusId: 'dropped', canceledAt: day(1) });
    expect(run([dropped], []).inScope).toBe(0);
    // Done and unestimated: 0 points in scope, yet one issue is.
    const done = issueRow({ id: 'b', createdAt: day(0), milestoneId: 'm1', statusId: 'done', completedAt: day(2) });
    const points = run([dropped, done], [], { measure: 'points' });
    expect(points.days.at(-1)).toMatchObject({ scope: 0, remaining: 0 });
    expect(points.inScope).toBe(1);
  });

  it('clamps the start to HISTORY_DAYS ago and a future start to today', () => {
    const a = issueRow({ id: 'a', createdAt: day(0), milestoneId: 'm1' });
    expect(run([a], [], { milestone: milestone({ startDate: '2024-01-01' }) }).start).toBe('2025-10-06');
    const future = run([a], [], { milestone: milestone({ startDate: '2026-12-01' }) });
    expect(future.start).toBe('2026-10-06');
    expect(future.days).toHaveLength(1);
  });
});
