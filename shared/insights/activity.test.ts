import { describe, expect, it } from 'vitest';
import { activitySince, dailyActivity, heatmap, HOUR_MS, type ActivityHour } from './activity';
import { utcCalendar } from './calendar';

const NOW = Date.UTC(2026, 9, 14, 15);
const h = (y: number, m: number, d: number, hr: number) => Math.floor(Date.UTC(y, m - 1, d, hr) / HOUR_MS);
const hour = (at: number, kind: 'people' | 'automation', count: number, projectId: string | null = 'p1'): ActivityHour => ({ hour: at, kind, projectId, count });

describe('heatmap', () => {
  it('has 36 Monday-first weeks ending this week, future days flagged', () => {
    const r = heatmap({ hours: [], calendar: utcCalendar, now: NOW });
    expect(r.weeks).toHaveLength(36);
    expect(r.weeks[35].week).toBe('2026-10-12');
    expect(r.weeks[35].days.map((d) => d.future)).toEqual([false, false, false, true, true, true, true]);
    expect(r.weeks[0].week).toBe('2026-02-09');
    expect(r.weeks.every((w) => w.days.every((d) => d.level === 0 && d.majority === null))).toBe(true);
  });
  it('FM-91: sums hours into days, picks the majority (people on ties) and grades levels by quantile', () => {
    const hours = [
      hour(h(2026, 10, 12, 1), 'people', 2), hour(h(2026, 10, 12, 23), 'automation', 2), // Mon: tie → people, total 4
      hour(h(2026, 10, 13, 10), 'automation', 8), hour(h(2026, 10, 13, 11), 'people', 1), // Tue: automation, 9
      hour(h(2026, 10, 14, 9), 'people', 1), // Wed: people, 1
      hour(h(2026, 10, 5, 9), 'people', 20), // previous Mon: 20
    ];
    const r = heatmap({ hours, calendar: utcCalendar, now: NOW });
    const [mon, tue, wed] = r.weeks[35].days;
    expect([mon.total, mon.majority, mon.people, mon.automation]).toEqual([4, 'people', 2, 2]);
    expect([tue.total, tue.majority]).toEqual([9, 'automation']);
    expect([wed.total, wed.majority]).toEqual([1, 'people']);
    // Non-zero totals sorted: 1, 4, 9, 20 → thresholds (25/50/75th nearest rank) 1, 4, 9.
    expect(r.thresholds).toEqual([1, 4, 9]);
    expect([wed.level, mon.level, tue.level, r.weeks[34].days[0].level]).toEqual([1, 2, 3, 4]);
    expect([r.total, r.people, r.automation]).toEqual([34, 24, 10]);
  });
  it('FM-91: buckets an hour into the calendar day it falls in, not its UTC date', () => {
    // 23:30 at UTC-5 on Mon Oct 12 is 04:30 UTC on Tue Oct 13.
    const minus5 = { dayOf: (ms: number) => utcCalendar.dayOf(ms - 5 * HOUR_MS), startOf: (d: string) => utcCalendar.startOf(d) + 5 * HOUR_MS, endOf: (d: string) => utcCalendar.endOf(d) + 5 * HOUR_MS };
    const r = heatmap({ hours: [hour(h(2026, 10, 13, 4), 'people', 3)], calendar: minus5, now: NOW });
    const [mon, tue] = r.weeks[35].days;
    expect([mon.total, tue.total]).toEqual([3, 0]);
    expect([mon.level, tue.level]).toEqual([4, 0]);
  });
  it('the busiest day is always level 4, however few days have activity', () => {
    const levels = (counts: number[]) => {
      const hours = counts.map((c, i) => hour(h(2026, 10, 5 + i, 9), 'people', c));
      const days = heatmap({ hours, calendar: utcCalendar, now: NOW }).weeks.slice(-2).flatMap((w) => w.days);
      return counts.map((_, i) => days[i].level);
    };
    expect(levels([40])).toEqual([4]);
    expect(levels([5, 40])).toEqual([1, 4]);
    expect(levels([7, 7, 7, 7, 7])).toEqual([4, 4, 4, 4, 4]);
    expect(levels([1, 4, 9, 20])).toEqual([1, 2, 3, 4]);
  });
  it('ignores hours outside the window', () => {
    expect(heatmap({ hours: [hour(h(2025, 1, 1, 0), 'people', 5)], calendar: utcCalendar, now: NOW }).total).toBe(0);
  });
});

describe('dailyActivity', () => {
  it('gives 14 days oldest first for one project or all', () => {
    const hours = [hour(h(2026, 10, 14, 1), 'people', 2, 'p1'), hour(h(2026, 10, 14, 2), 'automation', 3, 'p2'), hour(h(2026, 10, 1, 2), 'people', 7, 'p1')];
    const all = dailyActivity({ hours, calendar: utcCalendar, now: NOW });
    expect(all).toHaveLength(14);
    expect(all[0].date).toBe('2026-10-01');
    expect(all.map((d) => d.count)).toEqual([7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5]);
    expect(dailyActivity({ hours, calendar: utcCalendar, now: NOW, projectId: 'p2' }).at(-1)!.count).toBe(3);
    expect(dailyActivity({ hours: [], calendar: utcCalendar, now: NOW, projectId: 'p9' }).every((d) => d.count === 0)).toBe(true);
  });
});

it('activitySince is the first heatmap Monday', () => {
  expect(activitySince(utcCalendar, NOW)).toBe(Date.UTC(2026, 1, 9));
});
