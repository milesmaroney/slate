import { afterAll, describe, expect, it, vi } from 'vitest';
import { DAY_MS, trashAge } from './trash';

// A zone with DST, so the DST case below is not vacuous where tests run in UTC. Node reads TZ when dates are made, so
// setting it here (before any date below) takes effect; it is put back after this file.
vi.stubEnv('TZ', 'America/New_York');
afterAll(() => {
  vi.unstubAllEnvs();
});

// Ways "Deleted …" / "days left" could be wrong:
// - counting 24-hour periods for "Deleted …", so an issue deleted at 23:00 still reads "today" the next morning;
// - letting the calendar count leak into days left, so the purge countdown jumps at local midnight;
// - a DST day (23 or 25 hours) shifting the calendar count by one;
// - days left going negative after 30 days, before the daily purge runs.
const at = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m - 1, d, h, min).getTime();

describe('trashAge', () => {
  it('counts local calendar days for "Deleted …": 23:00 one evening is yesterday at 09:00 the next morning', () => {
    expect(trashAge(at(2026, 10, 13, 23), at(2026, 10, 14, 9)).daysAgo).toBe(1);
    expect(trashAge(at(2026, 10, 14, 0, 30), at(2026, 10, 14, 23, 30)).daysAgo).toBe(0);
    expect(trashAge(at(2026, 10, 11, 23, 59), at(2026, 10, 14, 0, 1)).daysAgo).toBe(3);
  });

  it('keeps elapsed time for days left: deleted 10 hours ago is still 30 days left across midnight', () => {
    const r = trashAge(at(2026, 10, 13, 23), at(2026, 10, 14, 9));
    expect(r.daysLeft).toBe(30);
    const deleted = at(2026, 10, 1, 12);
    expect(trashAge(deleted, deleted + 3 * DAY_MS + 3_600_000).daysLeft).toBe(27);
    expect(trashAge(deleted, deleted + 29 * DAY_MS + 3_600_000).daysLeft).toBe(1);
    expect(trashAge(deleted, deleted + 31 * DAY_MS).daysLeft).toBe(0);
  });

  it('a DST change does not shift the calendar count', () => {
    // The zone really has DST: 8 March 2026 is 23 hours long in New York, 1 November 25.
    expect(at(2026, 3, 9, 0) - at(2026, 3, 8, 0)).toBe(23 * 3_600_000);
    expect(at(2026, 11, 2, 0) - at(2026, 11, 1, 0)).toBe(25 * 3_600_000);
    // Each pair is the same wall-clock time a whole number of calendar days apart, across a DST change.
    expect(trashAge(at(2026, 3, 1, 12), at(2026, 4, 1, 12)).daysAgo).toBe(31);
    expect(trashAge(at(2026, 10, 20, 12), at(2026, 11, 10, 12)).daysAgo).toBe(21);
  });
});
