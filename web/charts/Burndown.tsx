import { scaleLinear } from 'd3-scale';
import { area, curveMonotoneX, curveStepAfter, line } from 'd3-shape';
import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Burndown, BurndownDay, Measure } from '../../shared/insights/burndown';
import { addDays, daysBetween } from '../../shared/insights/calendar';
import type { Forecast } from '../../shared/insights/forecast';
import { formatValue, shortDay } from './format';
import { DrawPath, Grow, MorphCircle, MorphPath, useChartMotion } from './motion';
import { useWidth } from './useWidth';

export interface BurndownChartProps {
  burndown: Burndown;
  forecast: Forecast;
  measure: Measure;
  /** Used in the figcaption: "Burndown — Beta". */
  label: string;
  height?: number;
}

const MARGIN = { top: 12, right: 12, bottom: 24, left: 32 };
/** The legend row under the plot; the figure as a whole is `height` tall, like the lazy fallback. */
const LEGEND_HEIGHT = 22;
/** The x axis reaches at most this far past today (spec §3). */
const MAX_AHEAD_DAYS = 365;
const VIOLET_GLOW = 'drop-shadow(0 0 6px rgb(139 123 255 / 0.6))';

/** The day the axis ends: the latest of today, the target and the forecast's p85, at most a year ahead. */
function axisEnd(b: Burndown, f: Forecast): string {
  const cap = addDays(b.today, MAX_AHEAD_DAYS);
  let end = b.today;
  if (b.target && b.target > end) end = b.target;
  if (f.likely) {
    const high = f.beyond || !f.high ? cap : f.high;
    if (high > end) end = high;
  }
  return end > cap ? cap : end;
}

/** "Remaining: 8 issues of 33 issues, likely done Nov 3." */
function summaryOf(b: Burndown, f: Forecast, measure: Measure): string {
  const last = b.days[b.days.length - 1];
  const remaining = last?.remaining ?? 0;
  const scope = last?.scope ?? 0;
  return `Remaining: ${formatValue(remaining, measure)} of ${formatValue(scope, measure)}${f.likely ? `, likely done ${shortDay(f.likely)}` : ''}.`;
}

/**
 * A milestone's burndown (spec §3): scope as a faint step line, remaining as a glowing violet line over a gradient,
 * the ideal line from the start's remaining to 0 on the target, and from today the forecast cone (p15 to p85) with
 * p50 dashed. Hover, or focus and the arrow keys, read out a day.
 */
export function BurndownChart({ burndown: b, forecast: f, measure, label, height = 240 }: BurndownChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { reduced } = useChartMotion();
  const [active, setActive] = useState<number | null>(null);
  const gradientId = `burndown-${useId().replace(/[^\w-]/g, '')}`;
  const plotHeight = height - LEGEND_HEIGHT;
  const summary = summaryOf(b, f, measure);
  const empty = b.days.length === 0 || b.days.every((d) => d.scope === 0);

  const geometry = useMemo(() => {
    if (width <= 0) return null;
    const endIndex = Math.max(daysBetween(b.start, axisEnd(b, f)), 1);
    const idx = (day: string) => Math.min(Math.max(daysBetween(b.start, day), 0), endIndex);
    const x = scaleLinear([0, endIndex], [MARGIN.left, Math.max(width - MARGIN.right, MARGIN.left + 1)]);
    const top = Math.max(1, ...b.days.map((d) => d.scope), b.ideal?.from.value ?? 0);
    const y = scaleLinear([0, top * 1.1], [plotHeight - MARGIN.bottom, MARGIN.top]).nice();
    const y0 = y(0);
    const at = (d: BurndownDay, i: number) => x(i);
    const remaining = line<BurndownDay>().x(at).y((d) => y(d.remaining)).curve(curveMonotoneX)(b.days) ?? '';
    const under = area<BurndownDay>().x(at).y0(y0).y1((d) => y(d.remaining)).curve(curveMonotoneX)(b.days) ?? '';
    const scope = line<BurndownDay>().x(at).y((d) => y(d.scope)).curve(curveStepAfter)(b.days) ?? '';
    const ideal = b.ideal ? `M${x(idx(b.ideal.from.date))},${y(b.ideal.from.value)}L${x(idx(b.ideal.to.date))},${y(0)}` : null;
    const todayIndex = b.days.length - 1;
    const last = b.days[todayIndex];
    const today = last ? { x: x(todayIndex), y: y(last.remaining) } : null;
    let cone: string | null = null;
    let likely: string | null = null;
    if (f.likely && f.low && today) {
      const high = f.beyond || !f.high ? endIndex : idx(f.high);
      cone = `M${today.x},${today.y}L${x(idx(f.low))},${y0}L${x(high)},${y0}Z`;
      likely = `M${today.x},${today.y}L${x(idx(f.likely))},${y0}`;
    }
    const target = b.target && b.target >= b.start && daysBetween(b.start, b.target) <= endIndex ? x(idx(b.target)) : null;
    // `ticks(n)` treats n as a hint (0..85 days at n = 3 gives five ticks); every other one goes until it fits.
    const wanted = width < 480 ? 3 : 5;
    let ticks = x.ticks(wanted);
    while (ticks.length > wanted + 1) ticks = ticks.filter((_, k) => k % 2 === 0);
    const xTicks = [...new Set(ticks.map((i) => Math.round(i)))].filter((i) => i >= 0 && i <= endIndex);
    const yTicks = y.ticks(3);
    return { x, y, y0, endIndex, remaining, under, scope, ideal, today, cone, likely, target, xTicks, yTicks };
  }, [width, plotHeight, b, f]);

  const lastIndex = b.days.length - 1;
  const shown = active === null || lastIndex < 0 ? null : Math.min(Math.max(active, 0), lastIndex);

  const onPointer = (e: PointerEvent<SVGRectElement>) => {
    if (!geometry || lastIndex < 0) return;
    const box = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const i = Math.round(geometry.x.invert(e.clientX - box.left));
    setActive(Math.min(Math.max(i, 0), lastIndex));
  };
  // A touch has no hover: a tap reads its day out, and the readout stays (a touch pointer leaves as the finger lifts)
  // until another tap or the figure's blur.
  const onPointerLeave = (e: PointerEvent<SVGRectElement>) => {
    if (e.pointerType !== 'touch') setActive(null);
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

  const day = shown === null ? null : b.days[shown];
  const g = geometry;
  const readout = day ? `${shortDay(day.date)} · ${formatValue(day.remaining, measure)} of ${formatValue(day.scope, measure)}` : '';

  return (
    <figure
      tabIndex={0}
      aria-label={`Burndown — ${label}. ${summary}`}
      data-motion={reduced ? 'reduced' : 'full'}
      onKeyDown={onKeyDown}
      onBlur={() => setActive(null)}
      className="relative m-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-violet/50"
      style={{ height }}
    >
      <figcaption className="sr-only">Burndown — {label}</figcaption>
      <div ref={ref} className="relative w-full" style={{ height: plotHeight }}>
        {g && (
          <svg width={width} height={plotHeight} viewBox={`0 0 ${width} ${plotHeight}`} aria-hidden="true" className="block overflow-visible">
            <defs>
              <linearGradient id={`${gradientId}-area`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor="#8b7bff" stopOpacity="0.32" />
                <stop offset="100%" stopColor="#8b7bff" stopOpacity="0" />
              </linearGradient>
              <linearGradient id={`${gradientId}-cone`} x1="0" x2="1" y1="0" y2="0">
                <stop offset="0%" stopColor="#47d7ff" stopOpacity="0.22" />
                <stop offset="100%" stopColor="#47d7ff" stopOpacity="0.1" />
              </linearGradient>
            </defs>

            {/* Grid and y axis */}
            {g.yTicks.map((t) => (
              <g key={t}>
                <line x1={MARGIN.left} x2={width - MARGIN.right} y1={g.y(t)} y2={g.y(t)} className={t === 0 ? 'stroke-wash/15' : 'stroke-wash/[0.05]'} />
                <text x={MARGIN.left - 8} y={g.y(t)} dy="0.32em" textAnchor="end" className="fill-faint text-[10px] tabular">
                  {t}
                </text>
              </g>
            ))}
            {/* x axis */}
            {g.xTicks.map((i) => {
              const px = g.x(i);
              const anchor = px - MARGIN.left < 18 ? 'start' : width - MARGIN.right - px < 18 ? 'end' : 'middle';
              return (
                <text key={i} x={px} y={plotHeight - 6} textAnchor={anchor} className="fill-faint text-[10px] tabular">
                  {shortDay(addDays(b.start, i))}
                </text>
              );
            })}

            {!empty && (
              <>
                {g.target !== null && (
                  <g data-series="target">
                    <line x1={g.target} x2={g.target} y1={MARGIN.top} y2={g.y0} strokeDasharray="2 3" className="stroke-wash/25" />
                    <text x={g.target} y={MARGIN.top - 3} textAnchor={width - MARGIN.right - g.target < 20 ? 'end' : 'middle'} className="fill-muted text-[10px] font-medium">
                      Target
                    </text>
                  </g>
                )}
                {g.cone && (
                  <Grow y0={g.y0} delay={0.5}>
                    <MorphPath data-series="cone" d={g.cone} fill={`url(#${gradientId}-cone)`} className="stroke-cyan/25" strokeWidth={1} strokeLinejoin="round" />
                  </Grow>
                )}
                {g.likely && <DrawPath data-series="likely" d={g.likely} draw={false} delay={0.7} fill="none" strokeWidth={1.5} strokeDasharray="4 4" strokeLinecap="round" className="stroke-cyan" />}
                {g.ideal && <DrawPath data-series="ideal" d={g.ideal} draw={false} fill="none" strokeWidth={1.25} strokeDasharray="5 5" className="stroke-wash/30" />}
                <DrawPath data-series="scope" d={g.scope} fill="none" strokeWidth={1} className="stroke-wash/20" />
                <Grow y0={g.y0} delay={0.2}>
                  <MorphPath d={g.under} fill={`url(#${gradientId}-area)`} />
                </Grow>
                <DrawPath
                  data-series="remaining"
                  d={g.remaining}
                  fill="none"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="stroke-violet"
                  style={{ filter: VIOLET_GLOW }}
                />
                {g.today && (
                  <MorphCircle data-series="today" cx={g.today.x} cy={g.today.y} r={3.5} className="fill-ink stroke-violet" strokeWidth={2} style={{ filter: VIOLET_GLOW }} />
                )}
              </>
            )}

            {day && shown !== null && (
              <g pointerEvents="none">
                <line x1={g.x(shown)} x2={g.x(shown)} y1={MARGIN.top} y2={g.y0} className="stroke-wash/30" />
                <circle cx={g.x(shown)} cy={g.y(day.remaining)} r={3.5} className="fill-violet" />
              </g>
            )}
            {/* Catches the pointer over the whole plot; the nearest day is read out. */}
            <rect
              x={MARGIN.left}
              y={MARGIN.top}
              width={Math.max(width - MARGIN.left - MARGIN.right, 0)}
              height={Math.max(g.y0 - MARGIN.top, 0)}
              fill="transparent"
              onPointerDown={onPointer}
              onPointerMove={onPointer}
              onPointerLeave={onPointerLeave}
            />
          </svg>
        )}
        {g && empty && (
          <p className="pointer-events-none absolute inset-x-0 grid place-items-center text-sm text-faint" style={{ top: MARGIN.top, height: g.y0 - MARGIN.top }}>
            No issues in this milestone yet.
          </p>
        )}
        {g && day && shown !== null && (
          <div
            aria-hidden="true"
            className="popover pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-md px-2 py-1 text-xs whitespace-nowrap text-fg tabular"
            style={{ left: Math.min(Math.max(g.x(shown), 80), width - 80) }}
          >
            {readout}
          </div>
        )}
      </div>
      {/* The tooltip is visual; this says the same day to a screen reader as the arrow keys move it. */}
      <p data-testid="burndown-readout" aria-live="polite" className="sr-only">
        {readout}
      </p>
      <Legend hasIdeal={!!b.ideal} hasCone={!!f.likely} hasTarget={!!g?.target} />
    </figure>
  );
}

function Legend({ hasIdeal, hasCone, hasTarget }: { hasIdeal: boolean; hasCone: boolean; hasTarget: boolean }) {
  const item = 'flex items-center gap-1.5';
  return (
    <div aria-hidden="true" className="flex flex-wrap items-center gap-x-4 gap-y-1 overflow-hidden pl-8 text-[11px] text-faint" style={{ height: LEGEND_HEIGHT }}>
      <span className={item}>
        <span className="h-0.5 w-3.5 rounded-full bg-violet shadow-[0_0_6px_rgb(139_123_255/0.8)]" />
        Remaining
      </span>
      <span className={item}>
        <span className="h-px w-3.5 bg-wash/35" />
        Scope
      </span>
      {hasIdeal && (
        <span className={item}>
          <span className="w-3.5 border-t border-dashed border-wash/40" />
          Ideal
        </span>
      )}
      {hasCone && (
        <span className={item}>
          <span className="h-2 w-3.5 rounded-sm border border-cyan/30 bg-cyan/20" />
          Forecast
        </span>
      )}
      {hasTarget && (
        <span className={`${item} max-md:hidden`}>
          <span className="h-2.5 border-l border-dashed border-wash/40" />
          Target
        </span>
      )}
    </div>
  );
}
