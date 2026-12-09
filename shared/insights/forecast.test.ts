import { describe, expect, it } from 'vitest';
import type { IssueRow, MilestoneRow } from '../schema';
import { utcCalendar } from './calendar';
import { completionSample, forecast, forecastReason, MAX_FORECAST_DAYS } from './forecast';
import { fnv1a, mulberry32 } from './prng';
import { issueRow } from './testing';

const NOW = Date.UTC(2026, 9, 14, 15); // today 2026-10-14 (UTC)
const daysAgo = (n: number) => NOW - n * 86_400_000;
const m = (over: Partial<MilestoneRow> = {}): MilestoneRow => ({
  id: 'm1', createdAt: 0, updatedAt: 0, deletedAt: null, projectId: 'p1', name: 'Beta', description: '', startDate: null, targetDate: '2026-11-30', sortOrder: 'a0', ...over,
});
/** n completed issues, one every `every` days back from yesterday. */
const done = (n: number, opts: { every?: number; milestoneId?: string | null; estimate?: number | null; projectId?: string } = {}): IssueRow[] =>
  Array.from({ length: n }, (_, i) =>
    issueRow({ id: `d${opts.milestoneId ?? 'x'}${i}`, projectId: opts.projectId ?? 'p1', milestoneId: opts.milestoneId ?? null, statusId: 'done', estimate: opts.estimate ?? null, completedAt: daysAgo(1 + i * (opts.every ?? 1)) }),
  );
/** `scope` defaults to `remaining` plus one (something in scope, and something done). */
const run = (issues: IssueRow[], remaining: number, over: Partial<Parameters<typeof forecast>[0]> = {}) =>
  forecast({ milestone: m(), remaining, scope: remaining + 1, issues, calendar: utcCalendar, now: NOW, measure: 'count', ...over });

describe('prng', () => {
  it('is deterministic and in [0, 1)', () => {
    const a = mulberry32(fnv1a('m1:2026-10-14'));
    const b = mulberry32(fnv1a('m1:2026-10-14'));
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(fnv1a('')).toBe(0x811c9dc5);
  });

  it('FM-77: golden values, so a change to the seed or the generator cannot desync the browser and MCP', () => {
    // Published FNV-1a 32-bit vectors.
    expect(fnv1a('a')).toBe(0xe40c292c);
    expect(fnv1a('foobar')).toBe(0xbf9cf968);
    expect(fnv1a('m1:2026-10-14')).toBe(2725496273);
    const r = mulberry32(fnv1a('m1:2026-10-14'));
    expect([r(), r(), r()]).toEqual([0.7825638877693564, 0.4336038331966847, 0.062437182292342186]);
  });
});

describe('completionSample', () => {
  it('counts 42 full days ending yesterday, never today or day 43', () => {
    const issues = [...done(3), issueRow({ id: 'today', statusId: 'done', completedAt: NOW - 1000 }), issueRow({ id: 'old', statusId: 'done', completedAt: daysAgo(43) })];
    const s = completionSample(issues, utcCalendar, '2026-10-14', 'count');
    expect(s.daily).toHaveLength(42);
    expect(s.completions).toBe(3);
    expect(s.daily.reduce((a, b) => a + b, 0)).toBe(3);
  });
  it('ignores trashed issues and sums estimates in points mode', () => {
    const issues = [...done(2, { estimate: 3 }), issueRow({ id: 't', statusId: 'done', completedAt: daysAgo(2), deletedAt: daysAgo(1), estimate: 8 })];
    expect(completionSample(issues, utcCalendar, '2026-10-14', 'points').daily.reduce((a, b) => a + b, 0)).toBe(6);
  });
});

describe('forecast', () => {
  it('FM-77: same milestone and day give the same dates; the next day draws a different walk', () => {
    const issues = done(20, { every: 2, milestoneId: 'm1' });
    expect(run(issues, 8)).toEqual(run(issues, 8));
    const r = run(issues, 8);
    expect(r.low! <= r.likely! && r.likely! <= r.high!).toBe(true);
    expect(r.likely! > '2026-10-14').toBe(true);
    // A spiky sample (5 completions on one day in 42) makes the walk depend on every draw. The same sample, a day
    // later, finishes on a different offset from today: the seed moved with the day.
    const spiky = done(5, { milestoneId: 'm1' }).map((i) => ({ ...i, completedAt: daysAgo(2) }));
    const offset = (f: ReturnType<typeof run>, today: string) => [f.low, f.likely, f.high].map((d) => (Date.parse(d!) - Date.parse(today)) / 86_400_000);
    const today = run(spiky, 40);
    const tomorrow = run(spiky.map((i) => ({ ...i, completedAt: i.completedAt! + 86_400_000 })), 40, { now: NOW + 86_400_000 });
    expect(offset(tomorrow, '2026-10-15')).not.toEqual(offset(today, '2026-10-14'));
  });

  it('uses the milestone sample at 10 completions and the project below that', () => {
    expect(run(done(10, { milestoneId: 'm1' }), 3).basis).toBe('milestone');
    const nine = [...done(9, { milestoneId: 'm1' }), ...done(10, { milestoneId: null })];
    const r = run(nine, 3);
    expect(r.basis).toBe('project');
    expect(r.completions).toBe(19);
  });

  it('only counts project issues of the milestone\'s project', () => {
    const r = run([...done(3, { milestoneId: 'm1' }), ...done(10, { projectId: 'p2' })], 3);
    expect(r).toMatchObject({ status: 'not_enough_history', basis: 'project', completions: 3, likely: null });
  });

  it('FM-78: fewer than 5 completions, or a zero-sum points sample, is not enough history', () => {
    expect(run(done(4, { milestoneId: 'm1' }), 3).status).toBe('not_enough_history');
    expect(run(done(5, { milestoneId: 'm1' }), 3).status).not.toBe('not_enough_history');
    expect(run(done(12, { milestoneId: 'm1', estimate: null }), 3, { measure: 'points' }).status).toBe('not_enough_history');
  });

  it('is complete with nothing remaining', () => {
    expect(run(done(12, { milestoneId: 'm1' }), 0)).toMatchObject({ status: 'complete', likely: null, reason: null });
  });

  it('FM-85: an empty milestone (nothing in scope, or all canceled) is never complete', () => {
    const r = run(done(12, { milestoneId: 'm1' }), 0, { scope: 0 });
    expect(r).toMatchObject({ status: 'not_enough_history', reason: 'empty', likely: null, low: null, high: null });
    expect(forecastReason(r)).toBe('Nothing in scope yet.');
    expect(run([], 0, { scope: 0 })).toMatchObject({ status: 'not_enough_history', reason: 'empty' });
  });

  it('is not enough history, not complete, when the open work is all unestimated points', () => {
    const issues = done(12, { milestoneId: 'm1', estimate: 3 });
    const r = run(issues, 0, { measure: 'points', unestimated: 2, scope: 2 });
    expect(r).toMatchObject({ status: 'not_enough_history', reason: 'unestimated', likely: null, low: null, high: null, remaining: 0 });
    expect(forecastReason(r)).toBe('The open issues have no estimates, so there is nothing to forecast in points.');
    expect(run(issues, 0, { measure: 'points', unestimated: 0 }).status).toBe('complete');
  });

  it('gives the reason there is no forecast: too few completions, or a sample with no points', () => {
    const few = run(done(4, { milestoneId: 'm1' }), 3);
    expect(few.reason).toBe('sample');
    expect(forecastReason(few)).toBe('Fewer than 5 issues were done in the last 6 weeks, so there is nothing to forecast from yet.');
    const zero = run(done(12, { milestoneId: 'm1', estimate: null }), 3, { measure: 'points' });
    expect(zero).toMatchObject({ status: 'not_enough_history', reason: 'zero_points' });
    expect(forecastReason(zero)).toBe('The issues done in the last 6 weeks have no estimates, so there is nothing to forecast in points.');
    expect(run(done(12, { milestoneId: 'm1' }), 3).reason).toBeNull();
  });

  it('rates the target: on track, at risk, off track, no target', () => {
    // One completion a day: 10 remaining takes exactly 10 days, every simulation.
    const steady = done(42, { milestoneId: 'm1' });
    const at = (targetDate: string | null) => run(steady, 10, { milestone: m({ targetDate }) });
    expect(at('2026-10-24')).toMatchObject({ status: 'on_track', likely: '2026-10-24', low: '2026-10-24', high: '2026-10-24' });
    expect(at('2026-10-23').status).toBe('off_track');
    expect(at(null).status).toBe('no_target');
    // A sample of one busy day in 42: wide spread, so a target between p50 and p85 is at risk.
    const spiky = done(6, { milestoneId: 'm1' }).map((i) => ({ ...i, completedAt: daysAgo(1) }));
    const r = run(spiky, 6);
    const between = run(spiky, 6, { milestone: m({ targetDate: r.likely }) });
    expect(r.likely! < r.high!).toBe(true);
    expect(between.status).toBe('at_risk');
  });

  it('FM-79: stops at ten years and says so', () => {
    // 5 completions on one day in 42; 100,000 remaining cannot finish in 3,650 days.
    const spiky = done(5, { milestoneId: 'm1' }).map((i) => ({ ...i, completedAt: daysAgo(1) }));
    const r = run(spiky, 100_000);
    expect(r.beyond).toBe(true);
    expect(r.high).toBe('2036-10-11'); // 2026-10-14 + 3650 days
    expect(MAX_FORECAST_DAYS).toBe(3650);
  });

  it('FM-79: at the cap a milestone with a target is off track, never on track, however late the target', () => {
    const spiky = done(5, { milestoneId: 'm1' }).map((i) => ({ ...i, completedAt: daysAgo(1) }));
    for (const targetDate of ['2026-11-30', '2036-10-11', '2040-01-01']) {
      expect(run(spiky, 100_000, { milestone: m({ targetDate }) }), targetDate).toMatchObject({ beyond: true, status: 'off_track' });
    }
    expect(run(spiky, 100_000, { milestone: m({ targetDate: null }) })).toMatchObject({ beyond: true, status: 'no_target' });
  });

  it('a repeat with another target reuses the simulated dates and rates them again; another remaining is its own walk', () => {
    const issues = done(20, { every: 2, milestoneId: 'm1' });
    const a = run(issues, 8);
    const b = run(issues, 8, { milestone: m({ targetDate: '2026-10-20' }) });
    expect([b.low, b.likely, b.high]).toEqual([a.low, a.likely, a.high]);
    expect(b.status).not.toBe(a.status);
    expect(run(issues, 9).likely! >= a.likely!).toBe(true);
  });
});
