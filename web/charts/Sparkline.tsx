import { area, curveMonotoneX, line } from 'd3-shape';
import { useId } from 'react';
import { DrawPath, Fade, MorphCircle, MorphPath } from './motion';
import { useWidth } from './useWidth';

export interface SparklineProps {
  /** Counts, oldest first (one per day). */
  values: number[];
  /** What it shows, for tests and debugging (`data-sparkline`); it is decorative, so not read out. */
  label: string;
  className?: string;
}

/** `SPARKLINE_HEIGHT` in index.tsx, which holds the slot while the chunk loads. */
const H = 28;
const TOP = 4;
const BOTTOM = H - 2;
/** Keeps the round line caps and the end dot inside the box. */
const PAD = 3;

/**
 * A health card's activity: a line over the days with a faint area under it and a dot on today. Decorative
 * (`aria-hidden`), like the milestone cards' mini burndown: the card's counts carry the numbers. Drawn in the slot's
 * real pixels (`useWidth`), not a stretched view box, so `DrawPath`'s normalised `pathLength` draws it in.
 */
export function Sparkline({ values, label, className = '' }: SparklineProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const gradientId = `spark-${useId().replace(/[^\w-]/g, '')}`;
  const n = values.length;
  const top = Math.max(1, ...values);
  const total = values.reduce((sum, v) => sum + v, 0);
  const x = (i: number) => (n <= 1 ? PAD : PAD + (i / (n - 1)) * (width - 2 * PAD));
  const y = (v: number) => BOTTOM - (v / top) * (BOTTOM - TOP);
  // One value has no line to draw: it becomes a flat one across the slot.
  const points = n === 1 ? [{ x: PAD, v: values[0] }, { x: width - PAD, v: values[0] }] : values.map((v, i) => ({ x: x(i), v }));
  const linePath =
    line<{ x: number; v: number }>()
      .x((p) => p.x)
      .y((p) => y(p.v))
      .curve(curveMonotoneX)(points) ?? '';
  const areaPath =
    area<{ x: number; v: number }>()
      .x((p) => p.x)
      .y0(BOTTOM)
      .y1((p) => y(p.v))
      .curve(curveMonotoneX)(points) ?? '';
  const last = points[points.length - 1];
  const quiet = total === 0;

  return (
    <div ref={ref} aria-hidden="true" data-sparkline={label} data-total={total} className={`w-full min-w-0 ${className}`} style={{ height: H }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={H} viewBox={`0 0 ${width} ${H}`} focusable="false" className="block overflow-visible">
          <defs>
            <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="var(--color-violet)" stopOpacity="0.28" />
              <stop offset="100%" stopColor="var(--color-violet)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {quiet ? (
            // Nothing happened: a faint baseline, not a line that reads as a trend.
            <line x1={PAD} x2={width - PAD} y1={BOTTOM} y2={BOTTOM} strokeWidth={1} strokeDasharray="2 3" className="stroke-wash/20" />
          ) : (
            <>
              <Fade>
                <MorphPath data-series="area" d={areaPath} fill={`url(#${gradientId})`} />
              </Fade>
              <DrawPath data-series="line" d={linePath} fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" className="stroke-violet" />
              <Fade delay={0.6}>
                <MorphCircle cx={last.x} cy={y(last.v)} r={2.25} className="fill-violet" style={{ filter: 'drop-shadow(0 0 4px var(--color-violet))' }} />
              </Fade>
            </>
          )}
        </svg>
      )}
    </div>
  );
}
