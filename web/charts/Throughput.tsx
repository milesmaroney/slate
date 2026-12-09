import { scaleBand, scaleLinear } from 'd3-scale';
import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import type { Measure } from '../../shared/insights/burndown';
import type { ThroughputWeek } from '../../shared/insights/throughput';
import { formatValue, shortDay } from './format';
import { Fade, Grow, MorphPath, MorphText, useChartMotion } from './motion';
import { useWidth } from './useWidth';

export interface ThroughputSeries {
  /** The stack key in `ThroughputWeek.byKey` (a type id, or a project id for the workspace). */
  key: string;
  name: string;
  color: string;
}

export interface ThroughputChartProps {
  /** Oldest first; the last week is this one. */
  weeks: ThroughputWeek[];
  /** Bottom to top. */
  series: ThroughputSeries[];
  measure: Measure;
  /** Used in the figcaption: "Weekly throughput — Orbit". */
  label: string;
  height?: number;
}

const MARGIN = { top: 18, right: 8, bottom: 24, left: 32 };
const LEGEND_HEIGHT = 22;
const RADIUS = 3;

/**
 * A bar segment: a rectangle with its top corners rounded by `r` (the top segment; 0 for the others). Every segment
 * has the same path shape, so `MorphPath` interpolates one into another when the data changes.
 */
function segmentPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

/** "Week of Oct 6 · 4 issues: Feature 2, Bug 2". */
function weekText(w: ThroughputWeek, series: ThroughputSeries[], measure: Measure): string {
  const parts = series.filter((s) => (w.byKey[s.key] ?? 0) > 0).map((s) => `${s.name} ${w.byKey[s.key]}`);
  return `Week of ${shortDay(w.week)} · ${formatValue(w.total, measure)}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

/**
 * Completions per week (spec §4), one stacked bar a week (Monday start), a segment per series, the total above.
 * Hover, or focus and the arrow keys, read out a week.
 */
export function ThroughputChart({ weeks, series, measure, label, height = 260 }: ThroughputChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { reduced } = useChartMotion();
  const [active, setActive] = useState<number | null>(null);
  const gradientId = `throughput-${useId().replace(/[^\w-]/g, '')}`;
  const plotHeight = height - LEGEND_HEIGHT;
  const total = weeks.reduce((sum, w) => sum + w.total, 0);
  const thisWeek = weeks[weeks.length - 1]?.total ?? 0;
  const summary = `${formatValue(total, measure)} done in ${weeks.length} weeks, ${measure === 'points' ? formatValue(thisWeek, measure) : thisWeek} this week.`;

  const geometry = useMemo(() => {
    if (width <= 0) return null;
    const x = scaleBand(
      weeks.map((w) => w.week),
      [MARGIN.left, Math.max(width - MARGIN.right, MARGIN.left + 1)],
    )
      .paddingInner(0.3)
      .paddingOuter(0.15);
    const top = Math.max(1, ...weeks.map((w) => w.total));
    const y = scaleLinear([0, top * 1.12], [plotHeight - MARGIN.bottom, MARGIN.top]).nice();
    const y0 = y(0);
    const bw = x.bandwidth();
    const bars = weeks.map((w) => {
      const left = x(w.week) ?? 0;
      let base = 0;
      const segments = series
        .map((s) => ({ key: s.key, value: w.byKey[s.key] ?? 0 }))
        .filter((s) => s.value > 0)
        .map((s) => {
          const seg = { key: s.key, y: y(base + s.value), h: y(base) - y(base + s.value) };
          base += s.value;
          return seg;
        });
      return { week: w.week, left, segments, top: y(w.total) };
    });
    // Every 2nd or 3rd Monday, counted back from this week so this week is always labelled.
    const step = width < 360 ? 3 : 2;
    const xTicks = weeks.map((_, i) => i).filter((i) => (weeks.length - 1 - i) % step === 0);
    const yTicks = y.ticks(3).filter((t) => Number.isInteger(t));
    return { x, y, y0, bw, bars, xTicks, yTicks };
  }, [width, plotHeight, weeks, series]);

  const lastIndex = weeks.length - 1;
  const shown = active === null || lastIndex < 0 ? null : Math.min(Math.max(active, 0), lastIndex);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (lastIndex < 0) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.key === 'ArrowLeft' ? -1 : 1;
      setActive((a) => (a === null ? lastIndex : Math.min(Math.max(a + step, 0), lastIndex)));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setActive(e.key === 'Home' ? 0 : lastIndex);
    } else if (e.key === 'Escape' && active !== null) {
      e.stopPropagation(); // clear the readout first, before the page's own Escape (selection, peek, focus)
      setActive(null);
    }
  };

  const g = geometry;
  const week = shown === null ? null : weeks[shown];
  const readout = week ? weekText(week, series, measure) : '';
  const colorOf = new Map(series.map((s) => [s.key, s.color]));
  const bar = g && shown !== null ? g.bars[shown] : null;
  // The tooltip sits beside the bar, on whichever side has room.
  const tipFlip = !!bar && !!g && bar.left + g.bw / 2 > width / 2;
  const tipLeft = bar && g ? (tipFlip ? bar.left - 8 : bar.left + g.bw + 8) : 0;

  return (
    <figure
      tabIndex={0}
      aria-label={`Weekly throughput — ${label}. ${summary}`}
      data-motion={reduced ? 'reduced' : 'full'}
      onKeyDown={onKeyDown}
      onBlur={() => setActive(null)}
      className="relative m-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-violet/50"
      style={{ minHeight: height }}
    >
      <figcaption className="sr-only">Weekly throughput — {label}</figcaption>
      <div ref={ref} className="relative w-full" style={{ height: plotHeight }} onPointerLeave={() => setActive(null)}>
        {g && (
          <svg width={width} height={plotHeight} viewBox={`0 0 ${width} ${plotHeight}`} aria-hidden="true" className="block overflow-visible">
            <defs>
              {series.map((s, i) => (
                <linearGradient key={s.key} id={`${gradientId}-${i}`} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity="0.95" />
                  <stop offset="100%" stopColor={s.color} stopOpacity="0.5" />
                </linearGradient>
              ))}
            </defs>

            {g.yTicks.map((t) => (
              <g key={t}>
                <line x1={MARGIN.left} x2={width - MARGIN.right} y1={g.y(t)} y2={g.y(t)} className={t === 0 ? 'stroke-wash/15' : 'stroke-wash/[0.05]'} />
                <text x={MARGIN.left - 8} y={g.y(t)} dy="0.32em" textAnchor="end" className="fill-faint text-[10px] tabular">
                  {t}
                </text>
              </g>
            ))}
            {g.xTicks.map((i) => (
              <text key={i} x={g.bars[i].left + g.bw / 2} y={plotHeight - 6} textAnchor="middle" className="fill-faint text-[10px] tabular">
                {shortDay(weeks[i].week)}
              </text>
            ))}

            {g.bars.map((b, i) => {
              const dim = shown !== null && shown !== i;
              return (
                <g key={b.week} data-week={b.week} opacity={dim ? 0.4 : 1} className="transition-opacity duration-150">
                  <Grow y0={g.y0} delay={i * 0.03}>
                    {b.segments.map((s, k) => {
                      const color = colorOf.get(s.key) ?? '#a3a8bd';
                      const fill = `url(#${gradientId}-${series.findIndex((x) => x.key === s.key)})`;
                      const isTop = k === b.segments.length - 1;
                      // A hairline gap between segments keeps the stack legible.
                      const d = isTop ? segmentPath(b.left, s.y, g.bw, s.h, RADIUS) : segmentPath(b.left, s.y + 1, g.bw, Math.max(s.h - 1, 0.5), 0);
                      return <MorphPath key={s.key} data-series={s.key} d={d} fill={fill} style={{ filter: `drop-shadow(0 0 5px ${color}66)` }} />;
                    })}
                  </Grow>
                  {weeks[i].total > 0 && (
                    <Fade delay={0.35 + i * 0.03}>
                      <MorphText x={b.left + g.bw / 2} y={b.top - 5} textAnchor="middle" className="fill-muted text-[10px] font-medium tabular">
                        {weeks[i].total}
                      </MorphText>
                    </Fade>
                  )}
                </g>
              );
            })}

            {/* A band per week catches the pointer over its whole column. */}
            {g.bars.map((b, i) => (
              <rect
                key={b.week}
                x={b.left - (g.x.step() - g.bw) / 2}
                y={MARGIN.top}
                width={g.x.step()}
                height={Math.max(g.y0 - MARGIN.top, 0)}
                fill="transparent"
                onPointerEnter={() => setActive(i)}
                onPointerMove={() => setActive(i)}
              />
            ))}
          </svg>
        )}
        {g && total === 0 && (
          <p className="pointer-events-none absolute inset-x-0 grid place-items-center text-sm text-faint" style={{ top: MARGIN.top, height: g.y0 - MARGIN.top }}>
            Nothing completed in these weeks.
          </p>
        )}
        {g && week && bar && (
          <div
            aria-hidden="true"
            className={`popover pointer-events-none absolute z-10 min-w-32 rounded-md px-2.5 py-2 text-xs text-fg tabular ${tipFlip ? '-translate-x-full' : ''}`}
            style={{ left: tipLeft, top: MARGIN.top }}
          >
            <p className="mb-1 font-medium whitespace-nowrap">
              Week of {shortDay(week.week)}
              <span className="font-normal text-faint"> · {formatValue(week.total, measure)}</span>
            </p>
            {[...series].reverse().map((s) =>
              (week.byKey[s.key] ?? 0) > 0 ? (
                <p key={s.key} className="flex items-center gap-2 whitespace-nowrap text-muted">
                  <span className="size-2 rounded-sm" style={{ background: s.color }} />
                  <span className="flex-1">{s.name}</span>
                  <span className="text-fg">{week.byKey[s.key]}</span>
                </p>
              ) : null,
            )}
          </div>
        )}
      </div>
      <p data-testid="throughput-readout" aria-live="polite" className="sr-only">
        {readout}
      </p>
      <div aria-hidden="true" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint md:gap-x-4 md:pl-8" style={{ minHeight: LEGEND_HEIGHT }}>
        {series.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5">
            <span className="h-2 w-3.5 rounded-sm" style={{ background: s.color, boxShadow: `0 0 6px ${s.color}80` }} />
            {s.name}
          </span>
        ))}
      </div>
    </figure>
  );
}
