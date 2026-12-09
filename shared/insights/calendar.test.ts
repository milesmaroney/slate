import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays, daysBetween, eachDay, localCalendar, utcCalendar, weekOf } from './calendar';

describe('day arithmetic', () => {
  it('adds days across months, years and leap days', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(addDays('2026-10-14', -42)).toBe('2026-09-02');
  });
  it('counts and lists days inclusively', () => {
    expect(daysBetween('2026-10-01', '2026-10-14')).toBe(13);
    expect(daysBetween('2026-10-14', '2026-10-01')).toBe(-13);
    expect(eachDay('2026-10-30', '2026-11-02')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']);
    expect(eachDay('2026-11-02', '2026-11-01')).toEqual([]);
  });
  it('ISO weeks start on Monday', () => {
    expect(weekOf('2026-10-14')).toBe('2026-10-12'); // Wednesday
    expect(weekOf('2026-10-12')).toBe('2026-10-12'); // Monday
    expect(weekOf('2026-10-18')).toBe('2026-10-12'); // Sunday
    expect(weekOf('2027-01-01')).toBe('2026-12-28');
  });
});

describe('utcCalendar', () => {
  it('maps ms to UTC days and back', () => {
    const t = Date.UTC(2026, 9, 14, 23, 59);
    expect(utcCalendar.dayOf(t)).toBe('2026-10-14');
    expect(utcCalendar.startOf('2026-10-14')).toBe(Date.UTC(2026, 9, 14));
    expect(utcCalendar.endOf('2026-10-14')).toBe(Date.UTC(2026, 9, 15));
  });
});

describe('FM-82: localCalendar across a DST change', () => {
  // As in shared/trash.test.ts: Node reads TZ when dates are made, and vi.stubEnv keeps `process` out of the types.
  beforeAll(() => {
    vi.stubEnv('TZ', 'America/New_York');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  it('treats the 25-hour fall-back day as one day', () => {
    // US DST ends 2026-11-01.
    const start = localCalendar.startOf('2026-11-01');
    const end = localCalendar.endOf('2026-11-01');
    expect(end - start).toBe(25 * 3_600_000);
    expect(localCalendar.dayOf(start)).toBe('2026-11-01');
    expect(localCalendar.dayOf(end - 1)).toBe('2026-11-01');
    expect(localCalendar.dayOf(end)).toBe('2026-11-02');
  });
});
