import { describe, expect, it } from 'vitest';
import { nearestRank } from './stats';

describe('nearestRank', () => {
  it('takes the ceil(p·n)-th value', () => {
    const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(nearestRank(xs, 0.5)).toBe(5);
    expect(nearestRank(xs, 0.85)).toBe(9);
    expect(nearestRank(xs, 0.15)).toBe(2);
    expect(nearestRank([4], 0.85)).toBe(4);
    expect(nearestRank(xs, 0)).toBe(1);
  });
  it('ranks in whole hundredths, free of float drift: p = 0.07 of 100 is the 7th value', () => {
    // 0.07 × 100 is 7.000000000000001 in floating point, so a plain Math.ceil(p · n) would read the 8th.
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(nearestRank(xs, 0.07)).toBe(7);
  });
});
