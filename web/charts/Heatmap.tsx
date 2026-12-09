import { useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { HeatDay, Heatmap } from '../../shared/insights/activity';
import { longDay } from './format';
import { HEATMAP_ASIDE_GAP as ASIDE_GAP, HEATMAP_ASIDE_W as ASIDE_W, HEATMAP_LEFT as LEFT, HEATMAP_TOP as TOP, heatmapLayout } from './heatmap-layout';
import { Fade, useChartMotion } from './motion';
import { useWidth } from './useWidth';

export interface HeatmapChartProps {
  heatmap: Heatmap;
}

const VIOLET = '#8b7bff';
const CYAN = '#47d7ff';
/** Fill opacity of levels 1–4. */
const LEVEL_OPACITY = [0.3, 0.5, 0.75, 1];
const LEVEL0 = 'color-mix(in oklab, var(--color-wash) 5%, transparent)';
/** The columns' fade-in: delays spread over this, each fade this long, so the sweep is done in 0.5 s. */
const STAGGER = 0.3;
const FADE = 0.2;
const WEEKDAYS = [
  { row: 0, label: 'Mon' },
  { row: 2, label: 'Wed' },
  { row: 4, label: 'Fri' },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const hue = (d: HeatDay) => (d.majority === 'automation' ? CYAN : VIOLET);

/** "Tue, Oct 3: 12 changes, 8 by agents and GitHub", or "Tue, Oct 3: no changes". */
export function dayText(d: HeatDay): string {
  if (d.total === 0) return `${longDay(d.date)}: no changes`;
  return `${longDay(d.date)}: ${plural(d.total, 'change')}, ${d.automation.toLocaleString()} by agents and GitHub`;
}

const monthName = (day: string) => {
  const [y, m] = day.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short' });
};

/**
 * The activity heatmap (spec §5.2): a column per week, Monday at the top, ending this week. Each day's intensity is its
 * quartile among the window's non-zero days (the busiest is always the brightest); violet when people made most of its
 * changes, cyan when agents and GitHub did. Future days are outlines. Focus the figure and use the arrows (Left/Right a
 * week, Up/Down a day, Home, End) to read days out; hovering, or a tap on touch, does the same.
 */
export function HeatmapChart({ heatmap }: HeatmapChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { reduced } = useChartMotion();
  const [active, setActive] = useState<number | null>(null);
  const days = useMemo(() => heatmap.weeks.flatMap((w) => w.days), [heatmap]);
  const weeks = heatmap.weeks.length;
  // Today is the last day that isn't in the future; the keyboard and the pointer stop there.
  const firstFuture = days.findIndex((d) => d.future);
  const todayIndex = firstFuture === -1 ? days.length - 1 : firstFuture - 1;
  const summary = `Activity. ${plural(heatmap.total, 'change')} in ${weeks} weeks, ${heatmap.people.toLocaleString()} by people, ${heatmap.automation.toLocaleString()} by agents and GitHub.`;

  const g = useMemo(() => {
    if (width <= 0) return null;
    const { aside, cell, gap, step, gridW, gridH, legendH } = heatmapLayout(width, weeks);
    // A month's name over the first column whose Monday is in it; the first column only when it starts the month's
    // first week, and never two names closer than three columns.
    const months: { x: number; label: string }[] = [];
    let lastCol = -Infinity;
    heatmap.weeks.forEach((w, i) => {
      const month = w.week.slice(0, 7);
      const starts = i === 0 ? Number(w.week.slice(8)) <= 7 : month !== heatmap.weeks[i - 1].week.slice(0, 7);
      const x = LEFT + i * step;
      const label = monthName(w.week);
      // A name that would run past the grid's right edge (this month, on a phone) is left out, not cut.
      if (starts && i - lastCol >= 3 && x + label.length * 6 <= gridW) {
        months.push({ x, label });
        lastCol = i;
      }
    });
    return { aside, cell, gap, step, gridW, gridH, legendH, months, rx: Math.max(1.5, cell * 0.22) };
  }, [width, weeks, heatmap.weeks]);

  const move = (to: number) => setActive(Math.min(Math.max(to, 0), todayIndex));
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const from = active ?? todayIndex;
    const next = { ArrowLeft: from - 7, ArrowRight: from + 7, ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: todayIndex }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      move(active === null && e.key !== 'Home' ? todayIndex : next);
    } else if (e.key === 'Escape' && active !== null) {
      e.stopPropagation(); // clear the readout first, before the page's own Escape
      setActive(null);
    }
  };
  const onPointer = (e: PointerEvent<SVGSVGElement>) => {
    if (!g) return;
    const box = e.currentTarget.getBoundingClientRect();
    const col = Math.floor((e.clientX - box.left - LEFT) / g.step);
    const row = Math.floor((e.clientY - box.top - TOP) / g.step);
    const i = col * 7 + row;
    setActive(col >= 0 && col < weeks && row >= 0 && row < 7 && i <= todayIndex ? i : null);
  };
  // A touch has no hover: a tap reads its day out, and the readout stays (a touch pointer leaves as the finger lifts)
  // until another tap or the figure's blur.
  const onPointerLeave = (e: PointerEvent<SVGSVGElement>) => {
    if (e.pointerType !== 'touch') setActive(null);
  };

  const shown = active === null ? null : days[active];
  const readout = shown ? dayText(shown) : '';
  const busiest = useMemo(() => days.reduce<HeatDay | null>((best, d) => (d.total > (best?.total ?? 0) ? d : best), null), [days]);
  const at = g && active !== null ? { x: LEFT + Math.floor(active / 7) * g.step, y: TOP + (active % 7) * g.step } : null;
  const flip = !!g && !!at && at.x > g.gridW / 2;

  return (
    <figure
      tabIndex={0}
      aria-label={summary}
      data-motion={reduced ? 'reduced' : 'full'}
      onKeyDown={onKeyDown}
      onBlur={() => setActive(null)}
      className="relative m-0 min-w-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-violet/50"
    >
      <figcaption className="sr-only">Activity</figcaption>
      <div ref={ref} className="w-full">
        {g && (
          <div className="flex items-start" style={{ gap: ASIDE_GAP }}>
            <div className="relative shrink-0" style={{ width: g.gridW }}>
              <svg width={g.gridW} height={g.gridH} viewBox={`0 0 ${g.gridW} ${g.gridH}`} className="block" onPointerDown={onPointer} onPointerMove={onPointer} onPointerLeave={onPointerLeave}>
                <g aria-hidden="true" className="fill-faint text-[10px]">
                  {g.months.map((m) => (
                    <text key={m.x} x={m.x} y={10}>
                      {m.label}
                    </text>
                  ))}
                  {WEEKDAYS.map((w) => (
                    <text key={w.row} x={LEFT - 6} y={TOP + w.row * g.step + g.cell / 2} dy="0.35em" textAnchor="end" className="text-[9px]">
                      {w.label}
                    </text>
                  ))}
                </g>
                {/* The busiest days glow: one blurred copy of the level-4 cells under the grid, one filter for all. */}
                <g aria-hidden="true" style={{ filter: `blur(${Math.max(2, g.cell / 4)}px)` }} opacity={0.75}>
                  {days.map((d, i) =>
                    d.level === 4 && !d.future ? <rect key={d.date} x={LEFT + Math.floor(i / 7) * g.step} y={TOP + (i % 7) * g.step} width={g.cell} height={g.cell} rx={g.rx} fill={hue(d)} /> : null,
                  )}
                </g>
                {heatmap.weeks.map((w, col) => (
                  <Fade key={w.week} delay={reduced ? 0 : (STAGGER * col) / Math.max(weeks - 1, 1)} duration={FADE}>
                    {w.days.map((d, row) => {
                      const x = LEFT + col * g.step;
                      const y = TOP + row * g.step;
                      if (d.future) {
                        return (
                          <rect key={d.date} data-date={d.date} data-future="true" x={x + 0.5} y={y + 0.5} width={g.cell - 1} height={g.cell - 1} rx={g.rx} fill="none" strokeWidth={1} className="stroke-wash/[0.08]" />
                        );
                      }
                      return (
                        <rect
                          key={d.date}
                          data-date={d.date}
                          data-level={d.level}
                          data-majority={d.majority ?? undefined}
                          data-future="false"
                          x={x}
                          y={y}
                          width={g.cell}
                          height={g.cell}
                          rx={g.rx}
                          fill={d.level === 0 ? LEVEL0 : hue(d)}
                          fillOpacity={d.level === 0 ? 1 : LEVEL_OPACITY[d.level - 1]}
                        />
                      );
                    })}
                  </Fade>
                ))}
                {at && <rect aria-hidden="true" x={at.x - 1.5} y={at.y - 1.5} width={g.cell + 3} height={g.cell + 3} rx={g.rx + 1} fill="none" strokeWidth={1.5} className="pointer-events-none stroke-fg" />}
              </svg>
              {shown && at && (
                <div
                  aria-hidden="true"
                  className={`popover pointer-events-none absolute z-10 rounded-md px-2.5 py-1.5 text-xs whitespace-nowrap text-fg tabular ${flip ? '-translate-x-full' : ''}`}
                  style={{ left: flip ? at.x - 8 : at.x + g.cell + 8, top: Math.max(at.y - 6, 0) }}
                >
                  {readout}
                </div>
              )}
              <Legend height={g.legendH} />
            </div>
            {g.aside && <Aside heatmap={heatmap} busiest={busiest} />}
          </div>
        )}
      </div>
      <p data-testid="heatmap-readout" aria-live="polite" className="sr-only">
        {readout}
      </p>
    </figure>
  );
}

/** Less → More in both hues, a row each, with their keys. */
function Legend({ height }: { height: number }) {
  const swatch = (color: string | null, level: number) => (
    <span
      key={`${color}-${level}`}
      className="size-2.5 rounded-[3px]"
      style={color === null ? { background: LEVEL0 } : { background: color, opacity: LEVEL_OPACITY[level - 1] }}
    />
  );
  return (
    // Its height comes from the layout (one row or two), so the loading slot can reserve it.
    <div aria-hidden="true" className="mt-3 flex flex-wrap content-start items-center gap-x-5 gap-y-2 text-[11px] leading-[18px] text-faint" style={{ paddingLeft: LEFT, height }}>
      <span className="flex items-center gap-1.5">
        Less
        <span className="flex gap-[3px]">
          {swatch(null, 0)}
          {[1, 2, 3, 4].map((l) => swatch(VIOLET, l))}
        </span>
        <span className="flex gap-[3px]">{[1, 2, 3, 4].map((l) => swatch(CYAN, l))}</span>
        More
      </span>
      <span className="flex items-center gap-3">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ background: VIOLET, boxShadow: `0 0 6px ${VIOLET}` }} />
          People
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ background: CYAN, boxShadow: `0 0 6px ${CYAN}` }} />
          Agents &amp; GitHub
        </span>
      </span>
    </div>
  );
}

/** Who made the changes, as a split bar, and the busiest day. Wide screens only; the figure's label says the same. */
function Aside({ heatmap, busiest }: { heatmap: Heatmap; busiest: HeatDay | null }) {
  const share = heatmap.total === 0 ? 0 : Math.round((heatmap.people / heatmap.total) * 100);
  return (
    <div aria-hidden="true" className="min-w-0 flex-1 space-y-4 pt-4 text-xs" style={{ maxWidth: ASIDE_W }}>
      <div>
        <div className="flex h-1.5 overflow-hidden rounded-full bg-wash/[0.06]">
          {heatmap.total > 0 && (
            <>
              <span style={{ width: `${share}%`, background: VIOLET, boxShadow: `0 0 8px ${VIOLET}` }} />
              <span style={{ width: `${100 - share}%`, background: CYAN, boxShadow: `0 0 8px ${CYAN}` }} />
            </>
          )}
        </div>
        <dl className="mt-3 space-y-1.5 tabular">
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted">People</dt>
            <dd className="text-fg">{heatmap.people.toLocaleString()}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-muted">Agents &amp; GitHub</dt>
            <dd className="text-fg">{heatmap.automation.toLocaleString()}</dd>
          </div>
        </dl>
      </div>
      {busiest && (
        <div className="border-t border-line pt-3">
          <p className="text-faint">Busiest day</p>
          <p className="mt-0.5 text-fg tabular">
            {longDay(busiest.date)} <span className="text-faint">· {busiest.total.toLocaleString()}</span>
          </p>
        </div>
      )}
    </div>
  );
}
