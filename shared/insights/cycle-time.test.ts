import { describe, expect, it } from 'vitest';
import { cycleTime } from './cycle-time';
import { issueRow } from './testing';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 14, 12);
const done = (id: string, completedAgo: number, tookDays: number | null, over = {}) =>
  issueRow({ id, statusId: 'done', completedAt: NOW - completedAgo * DAY, startedAt: tookDays === null ? null : NOW - (completedAgo + tookDays) * DAY, ...over });

describe('cycleTime', () => {
  it('measures started → completed in days for the last 90 days, with p50 and p85', () => {
    const issues = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d, i) => done(`i${i}`, i + 1, d));
    const r = cycleTime({ issues, now: NOW });
    expect(r.points).toHaveLength(10);
    expect(r.points[0].issueId).toBe('i9'); // oldest completion first
    expect(r.p50).toBe(5);
    expect(r.p85).toBe(9);
    expect(r.neverStarted).toBe(0);
  });
  it('FM-87: counts never-started, clamps negative durations, drops old, open and trashed', () => {
    const issues = [
      done('never', 1, null),
      done('skew', 1, -2),
      done('old', 91, 3),
      done('trashed', 1, 3, { deletedAt: NOW }),
      issueRow({ id: 'open', startedAt: NOW - DAY }),
    ];
    const r = cycleTime({ issues, now: NOW });
    expect(r.points.map((p) => [p.issueId, p.days])).toEqual([['skew', 0]]);
    expect(r.neverStarted).toBe(1);
    expect(cycleTime({ issues: [], now: NOW })).toEqual({ points: [], p50: null, p85: null, neverStarted: 0 });
  });
});
