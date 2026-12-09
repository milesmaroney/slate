/** When the first mark of a chart's entrance starts (seconds). */
export const STAGGER_START = 0.15;
/** How long the entrance sweep lasts from the first mark's start to the last's, however many marks there are. */
export const STAGGER_SPREAD = 0.6;

/**
 * The entrance delay of mark `i` of `n`: spread evenly over a fixed window on the chart's first paint, so 300 dots
 * sweep in as fast as 20. A mark that mounts later (a live completion) has no delay. No d3 or Motion here.
 */
export function entranceDelay(i: number, n: number, firstPaint: boolean): number {
  if (!firstPaint) return 0;
  return STAGGER_START + (STAGGER_SPREAD * i) / Math.max(n - 1, 1);
}
