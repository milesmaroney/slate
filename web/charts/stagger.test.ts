import { describe, expect, it } from 'vitest';
import { entranceDelay, STAGGER_SPREAD, STAGGER_START } from './stagger';

// Ways an entrance stagger goes wrong:
// 1. The spread grows with the number of marks, so with hundreds of dots the last appears seconds late.
// 2. A mark that mounts after the chart's first paint (a live completion is always the newest, so the last index)
//    waits out the whole stagger on every update.
// 3. One mark divides by zero (n − 1 = 0) and gets NaN, which Motion treats as no animation or throws.
// 4. Marks come out of order (a later index earlier), which reads as noise rather than a sweep.
describe('entranceDelay', () => {
  it('spreads the first paint over a fixed window, however many marks (1)', () => {
    expect(entranceDelay(0, 300, true)).toBe(STAGGER_START);
    expect(entranceDelay(299, 300, true)).toBeCloseTo(STAGGER_START + STAGGER_SPREAD);
    expect(entranceDelay(21, 22, true)).toBeCloseTo(STAGGER_START + STAGGER_SPREAD);
    expect(STAGGER_START + STAGGER_SPREAD).toBeLessThanOrEqual(0.8);
  });
  it('gives a mark that mounts after the first paint no delay (2)', () => {
    expect(entranceDelay(299, 300, false)).toBe(0);
    expect(entranceDelay(0, 1, false)).toBe(0);
  });
  it('is finite for a single mark (3)', () => {
    expect(entranceDelay(0, 1, true)).toBe(STAGGER_START);
  });
  it('rises with the index (4)', () => {
    const ds = Array.from({ length: 50 }, (_, i) => entranceDelay(i, 50, true));
    for (let i = 1; i < ds.length; i++) expect(ds[i]).toBeGreaterThan(ds[i - 1]);
  });
});
