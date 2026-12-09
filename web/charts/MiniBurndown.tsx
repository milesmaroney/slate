import { curveMonotoneX, line } from 'd3-shape';
import type { Burndown } from '../../shared/insights/burndown';
import { daysBetween } from '../../shared/insights/calendar';
import { DrawPath } from './motion';
import { useWidth } from './useWidth';

export interface MiniBurndownProps {
  burndown: Burndown;
  className?: string;
}

const H = 32;
const TOP = 2;
const BOTTOM = 30;
/** Keeps the round line caps inside the box at both ends. */
const PAD = 1.5;

/**
 * A milestone card's sparkline: remaining work from the milestone's start to today, with the ideal line faint behind
 * it. Decorative (`aria-hidden`): the card's counts, due line and forecast badge say the same in words, so there are
 * no axes, no hover and no figure semantics here, unlike the page's chart.
 *
 * Drawn in the slot's real pixels, not a stretched view box: `DrawPath` draws through a normalised `pathLength`, which
 * `vector-effect: non-scaling-stroke` breaks (the dash lengths would count screen pixels).
 */
export function MiniBurndown({ burndown: b, className = '' }: MiniBurndownProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = b.days.length;
  const last = Math.max(n - 1, 0);
  const top = Math.max(1, ...b.days.map((d) => d.scope), b.ideal?.from.value ?? 0);
  const x = (i: number) => (last === 0 ? PAD : PAD + (i / last) * (width - 2 * PAD));
  const y = (v: number) => BOTTOM - (v / top) * (BOTTOM - TOP);

  // One day has no line to draw: it becomes a flat one across the slot.
  const points = n === 1 ? [{ x: PAD, v: b.days[0].remaining }, { x: width - PAD, v: b.days[0].remaining }] : b.days.map((d, i) => ({ x: x(i), v: d.remaining }));
  const remaining =
    line<{ x: number; v: number }>()
      .x((p) => p.x)
      .y((p) => y(p.v))
      .curve(curveMonotoneX)(points) ?? '';

  let ideal: string | null = null;
  if (b.ideal && n > 0) {
    const from = Math.max(daysBetween(b.start, b.ideal.from.date), 0);
    const to = daysBetween(b.start, b.ideal.to.date);
    if (to > from) {
      // Clipped to the days drawn: past today the line is cut where today is, at the value it has there.
      const end = Math.min(to, last);
      const value = b.ideal.from.value * (1 - (end - from) / (to - from));
      ideal = `M${x(from)},${y(b.ideal.from.value)}L${x(end)},${y(value)}`;
    }
  }

  return (
    <div ref={ref} aria-hidden="true" className={`h-8 w-full min-w-0 ${className}`}>
      {width > 0 && (
        <svg width={width} height={H} viewBox={`0 0 ${width} ${H}`} focusable="false" className="block">
          {ideal && <DrawPath data-series="ideal" d={ideal} draw={false} fill="none" strokeWidth={1} strokeDasharray="3 3" className="stroke-wash/25" />}
          {n > 0 && <DrawPath data-series="remaining" d={remaining} fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" className="stroke-violet" />}
        </svg>
      )}
    </div>
  );
}
