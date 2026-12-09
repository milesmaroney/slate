/**
 * Nearest-rank percentile of an ascending, non-empty list: the ceil(p·n)-th value. `p` is in whole hundredths (0.5,
 * 0.85, 0.07; finer digits are rounded away), and the rank is computed on integers: in floating point 0.07 × 100 is
 * 7.000000000000001, so Math.ceil(p · n) would read the 8th value of 100 where the integer path gives the 7th.
 */
export function nearestRank(sorted: readonly number[], p: number): number {
  const rank = Math.ceil((Math.round(p * 100) * sorted.length) / 100);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
}
