import { scaleLinear } from 'd3-scale';
import { area, curveMonotoneX, line, stack, type SeriesPoint } from 'd3-shape';
import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Measure } from '../../shared/insights/burndown';
import { FLOW_CATEGORIES, type FlowCategory, type FlowDay } from '../../shared/insights/flow';
import { formatValue, shortDay } from './format';
import { Grow, MorphPath, useChartMotion } from './motion';
import { useWidth } from './useWidth';

export interface CumulativeFlowChartProps {
  /** Oldest first; the last day is today. */
  days: FlowDay[];
  measure: Measure;
  /** Used in the figcaption: "Cumulative flow — Orbit". */
  label: string;
  height?: number;
}

const MARGIN = { top: 12, right: 12, bottom: 24, left: 32 };
const LEGEND_HEIGHT = 22;

/** Status colours (spec §11): done mint, started amber, unstarted cyan, backlog grey. */
export const FLOW_COLORS: Record<FlowCategory, string> = { completed: '#5ef0b0', started: '#ffd166', unstarted: '#47d7ff', backlog: '#a3a8bd' };
const NAMES: Record<FlowCategory, string> = { completed: 'Completed', started: 'Started', unstarted: 'Unstarted', backlog: 'Backlog' };
const glow = (hex: string) => `drop-shadow(0 0 4px ${hex}99)`;

/** "25 completed, 0 started, 24 unstarted, 0 backlog"; in points, "12 points completed, …". */
function flowText(day: FlowDay, measure: Measure): string {
  return FLOW_CATEGORIES.map((c) => `${measure === 'count' ? day[c] : formatValue(day[c], measure)} ${c}`).join(', ');
}

/**
 * A project's cumulative flow (spec §4): the issues per status category at the end of each day, stacked bottom to top
 * completed, started, unstarted, backlog, each a gradient band under a thin glowing edge. Hover, or focus and the
 * arrow keys, read out a day.
 */
export function CumulativeFlowChart({ days, measure, label, height = 260 }: CumulativeFlowChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { reduced } = useChartMotion();
  const [active, setActive] = useState<number | null>(null);
  const gradientId = `flow-${useId().replace(/[^\w-]/g, '')}`;
  const plotHeight = height - LEGEND_HEIGHT;
  const last = days[days.length - 1];
  const summary = last ? `Today: ${flowText(last, measure)}.` : 'No days to show.';
  const empty = days.every((d) => FLOW_CATEGORIES.every((c) => d[c] === 0));

  const geometry = useMemo(() => {
    if (width <= 0) return null;
    const endIndex = Math.max(days.length - 1, 1);
    const x = scaleLinear([0, endIndex], [MARGIN.left, Math.max(width - MARGIN.right, MARGIN.left + 1)]);
    const layers = stack<FlowDay, FlowCategory>().keys(FLOW_CATEGORIES)(days);
    const top = Math.max(1, ...days.map((d) => FLOW_CATEGORIES.reduce((sum, c) => sum + d[c], 0)));
    const y = scaleLinear([0, top * 1.1], [plotHeight - MARGIN.bottom, MARGIN.top]).nice();
    const at = (_: SeriesPoint<FlowDay>, i: number) => x(i);
    const band = area<SeriesPoint<FlowDay>>().x(at).y0((p) => y(p[0])).y1((p) => y(p[1])).curve(curveMonotoneX);
    const series = layers.map((layer) => {
      const tops = layer.map((p) => p[1]);
      const bottoms = layer.map((p) => p[0]);
      const thick = (i: number) => i >= 0 && i < tops.length && tops[i] > bottoms[i];
      // The edge runs only where the band has thickness (and a day either side, so it meets the baseline), not along
      // the baseline under days the category was empty.
      const edge = line<SeriesPoint<FlowDay>>()
        .defined((_, i) => thick(i) || thick(i - 1) || thick(i + 1))
        .x(at)
        .y((p) => y(p[1]))
        .curve(curveMonotoneX);
      return { key: layer.key as FlowCategory, area: band(layer) ?? '', edge: edge(layer) ?? '', tops, bottoms, any: tops.some((_, i) => thick(i)) };
    });
    const wanted = width < 360 ? 3 : 5;
    let ticks = x.ticks(wanted);
    while (ticks.length > wanted + 1) ticks = ticks.filter((_, k) => k % 2 === 0);
    const xTicks = [...new Set(ticks.map((i) => Math.round(i)))].filter((i) => i >= 0 && i < days.length);
    const yTicks = y.ticks(3).filter((t) => Number.isInteger(t));
    return { x, y, y0: y(0), series, xTicks, yTicks };
  }, [width, plotHeight, days]);

  const lastIndex = days.length - 1;
  const shown = active === null || lastIndex < 0 ? null : Math.min(Math.max(active, 0), lastIndex);

  const onPointerMove = (e: PointerEvent<SVGRectElement>) => {
    if (!geometry || lastIndex < 0) return;
    const box = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const i = Math.round(geometry.x.invert(e.clientX - box.left));
    setActive(Math.min(Math.max(i, 0), lastIndex));
  };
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

  const day = shown === null ? null : days[shown];
  const g = geometry;
  const readout = day ? `${shortDay(day.date)} · ${flowText(day, measure)}` : '';
  // The tooltip sits beside the hover line, on whichever side has room.
  const tipLeft = g && shown !== null ? g.x(shown) : 0;
  const tipFlip = tipLeft > width / 2;

  return (
    <figure
      tabIndex={0}
      aria-label={`Cumulative flow — ${label}. ${summary}`}
      data-days={days.length}
      data-motion={reduced ? 'reduced' : 'full'}
      onKeyDown={onKeyDown}
      onBlur={() => setActive(null)}
      className="relative m-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-violet/50"
      style={{ minHeight: height }}
    >
      <figcaption className="sr-only">Cumulative flow — {label}</figcaption>
      <div ref={ref} className="relative w-full" style={{ height: plotHeight }}>
        {g && (
          <svg width={width} height={plotHeight} viewBox={`0 0 ${width} ${plotHeight}`} aria-hidden="true" className="block overflow-visible">
            <defs>
              {FLOW_CATEGORIES.map((c) => (
                <linearGradient key={c} id={`${gradientId}-${c}`} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor={FLOW_COLORS[c]} stopOpacity={c === 'backlog' ? 0.22 : 0.4} />
                  <stop offset="100%" stopColor={FLOW_COLORS[c]} stopOpacity={c === 'backlog' ? 0.06 : 0.1} />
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
            {g.xTicks.map((i) => {
              const px = g.x(i);
              const anchor = px - MARGIN.left < 18 ? 'start' : width - MARGIN.right - px < 18 ? 'end' : 'middle';
              return (
                <text key={i} x={px} y={plotHeight - 6} textAnchor={anchor} className="fill-faint text-[10px] tabular">
                  {shortDay(days[i].date)}
                </text>
              );
            })}

            {/* Keyed by length: a new range grows in afresh rather than morphing between different point counts. */}
            <Grow key={days.length} y0={g.y0}>
              {g.series.map((s) => (
                <MorphPath key={s.key} data-series={s.key} d={s.area} fill={`url(#${gradientId}-${s.key})`} />
              ))}
              {/* Edges over every band, so the next band's fill never covers one. A band that is empty all along has none. */}
              {g.series.map((s) =>
                s.any ? (
                  <MorphPath
                    key={s.key}
                    d={s.edge}
                    fill="none"
                    stroke={FLOW_COLORS[s.key]}
                    strokeOpacity={s.key === 'backlog' ? 0.6 : 0.9}
                    strokeWidth={1.5}
                    strokeLinejoin="round"
                    style={{ filter: glow(FLOW_COLORS[s.key]) }}
                  />
                ) : null,
              )}
            </Grow>

            {day && shown !== null && (
              <g pointerEvents="none">
                <line x1={g.x(shown)} x2={g.x(shown)} y1={MARGIN.top} y2={g.y0} className="stroke-wash/30" />
                {g.series.map((s) =>
                  s.tops[shown] > s.bottoms[shown] ? <circle key={s.key} cx={g.x(shown)} cy={g.y(s.tops[shown])} r={3} fill={FLOW_COLORS[s.key]} className="stroke-ink" strokeWidth={1.5} /> : null,
                )}
              </g>
            )}
            <rect
              x={MARGIN.left}
              y={MARGIN.top}
              width={Math.max(width - MARGIN.left - MARGIN.right, 0)}
              height={Math.max(g.y0 - MARGIN.top, 0)}
              fill="transparent"
              onPointerMove={onPointerMove}
              onPointerLeave={() => setActive(null)}
            />
          </svg>
        )}
        {g && empty && (
          <p className="pointer-events-none absolute inset-x-0 grid place-items-center text-sm text-faint" style={{ top: MARGIN.top, height: g.y0 - MARGIN.top }}>
            No issues in this project yet.
          </p>
        )}
        {g && day && shown !== null && (
          <div
            aria-hidden="true"
            className={`popover pointer-events-none absolute z-10 min-w-36 rounded-md px-2.5 py-2 text-xs text-fg tabular ${tipFlip ? '-translate-x-full' : ''}`}
            style={{ top: MARGIN.top, left: tipFlip ? tipLeft - 10 : tipLeft + 10 }}
          >
            <p className="mb-1 font-medium whitespace-nowrap">
              {shortDay(day.date)}
              {measure === 'points' && <span className="font-normal text-faint"> · points</span>}
            </p>
            {[...FLOW_CATEGORIES].reverse().map((c) => (
              <p key={c} className="flex items-center gap-2 whitespace-nowrap text-muted">
                <span className="size-2 rounded-sm" style={{ background: FLOW_COLORS[c] }} />
                <span className="flex-1">{NAMES[c]}</span>
                <span className="text-fg">{day[c]}</span>
              </p>
            ))}
          </div>
        )}
      </div>
      {/* The tooltip is visual; this says the same day to a screen reader as the arrow keys move it. */}
      <p data-testid="flow-readout" aria-live="polite" className="sr-only">
        {readout}
      </p>
      <div aria-hidden="true" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint md:gap-x-4 md:pl-8" style={{ minHeight: LEGEND_HEIGHT }}>
        {FLOW_CATEGORIES.map((c) => (
          <span key={c} className="flex items-center gap-1.5">
            <span className="h-2 w-3.5 rounded-sm border" style={{ background: `${FLOW_COLORS[c]}40`, borderColor: `${FLOW_COLORS[c]}b0` }} />
            {NAMES[c]}
          </span>
        ))}
      </div>
    </figure>
  );
}
