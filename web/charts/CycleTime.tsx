import { scaleLinear, scaleTime } from 'd3-scale';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { localCalendar } from '../../shared/insights/calendar';
import { CYCLE_DAYS, type CycleTime } from '../../shared/insights/cycle-time';
import { DAY_MS } from '../../shared/insights/history';
import { longDay, shortDay } from './format';
import { Dot, Fade, useChartMotion } from './motion';
import { entranceDelay } from './stagger';
import { useWidth } from './useWidth';

export interface CycleTimeChartProps {
  cycle: CycleTime;
  /** Issue id → its ref ("ORBIT-12") and title, for the dots' names and the tooltip. */
  issues: Map<string, { ref: string; title: string }>;
  /** Used in the figcaption: "Cycle time — Orbit". */
  label: string;
  onOpen(issueId: string): void;
  height?: number;
}

/** The right margin is the gutter the p50 and p85 labels sit in, clear of the newest dots. */
const MARGIN = { top: 14, right: 52, bottom: 24, left: 32 };
const LEGEND_HEIGHT = 22;
const VIOLET = '#8b7bff';
const CYAN = '#47d7ff';
const AMBER = '#ffd166';

/** Above this many dots the glow goes on the group, not on every dot (one filter each is heavy on a phone). */
const GROUP_GLOW_ABOVE = 150;
/** The pointer's target around each dot: 24 px across, though the dot is 9. */
const HIT_RADIUS = 12;
const TIP_GAP = 12;
const TIP_MAX = 240;

/**
 * Where the tooltip goes beside a dot at (cx, cy), inside a plot `width` wide: right of the dot if it fits, else left,
 * else centred on the dot and clamped to the plot, above it (or below, near the top) so it doesn't cover the dot.
 */
function tipPlace(cx: number, cy: number, w: number, h: number, width: number, height: number): { left: number; top: number } {
  const beside = Math.min(Math.max(cy - 24, 0), Math.max(height - h, 0));
  if (cx + TIP_GAP + w <= width) return { left: cx + TIP_GAP, top: beside };
  if (cx - TIP_GAP - w >= 0) return { left: cx - TIP_GAP - w, top: beside };
  const left = Math.min(Math.max(cx - w / 2, 0), Math.max(width - w, 0));
  return { left, top: cy - TIP_GAP - h >= 0 ? cy - TIP_GAP - h : cy + TIP_GAP };
}

/** "3.2" (days, one decimal). */
const fmt = (days: number): string => days.toFixed(1);

/**
 * Cycle time (spec §4): a dot per issue completed in the last 90 days that had started, x its completion and y the days
 * from start to done, with the p50 and p85 lines. Dots slower than p85 are amber. A dot is a link: click it, or Tab to
 * the dots, move with the arrow keys and press Enter, to open its issue. Only one dot is in the tab order.
 */
export function CycleTimeChart({ cycle, issues, label, onOpen, height = 260 }: CycleTimeChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { reduced } = useChartMotion();
  const [active, setActive] = useState<number | null>(null);
  const [roving, setRoving] = useState(0);
  const dots = useRef<(SVGCircleElement | null)[]>([]);
  const plotHeight = height - LEGEND_HEIGHT;
  const { points, p50, p85 } = cycle;
  const n = points.length;
  // Completions that never started aren't drawn, so with only those the chart is empty for that reason.
  const none = cycle.neverStarted > 0 ? 'No started issues completed in the last 90 days.' : 'No issues completed in the last 90 days.';
  const summary = n === 0 || p50 === null || p85 === null ? none : `${n} ${n === 1 ? 'issue' : 'issues'} in 90 days, p50 ${fmt(p50)} days, p85 ${fmt(p85)} days.`;
  // Dots on the chart's first paint sweep in; a dot that mounts later (a live completion) shows at once.
  const painted = useRef(false);
  const tipRef = useRef<HTMLDivElement>(null);
  const [tipSize, setTipSize] = useState({ w: TIP_MAX, h: 72 });
  // The window ends now; the chart re-renders with every new completion, which is when it has to move.
  const end = useMemo(() => Date.now(), [cycle]); // eslint-disable-line react-hooks/exhaustive-deps

  const geometry = useMemo(() => {
    if (width <= 0) return null;
    const x = scaleTime([new Date(end - CYCLE_DAYS * DAY_MS), new Date(end)], [MARGIN.left + 4, Math.max(width - MARGIN.right - 4, MARGIN.left + 5)]);
    const top = Math.max((p85 ?? 0) * 1.3, ...points.map((p) => p.days), 1);
    const y = scaleLinear([0, top], [plotHeight - MARGIN.bottom, MARGIN.top]).nice();
    const xTicks = x.ticks(width < 360 ? 3 : 4).map((d) => ({ x: x(d), label: shortDay(localCalendar.dayOf(d.getTime())) }));
    const yTicks = y.ticks(3).filter((t) => Number.isInteger(t));
    const dotsAt = points.map((p) => ({ cx: x(new Date(p.completedAt)), cy: y(p.days) }));
    return { y, y0: y(0), xTicks, yTicks, dotsAt };
  }, [width, plotHeight, points, p85, end]);

  const g = geometry;
  const focusDot = (i: number) => {
    const at = Math.min(Math.max(i, 0), n - 1);
    setRoving(at);
    dots.current[at]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<SVGCircleElement>, i: number) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onOpen(points[i].issueId);
      return;
    }
    const next = { ArrowRight: i + 1, ArrowUp: i + 1, ArrowLeft: i - 1, ArrowDown: i - 1, Home: 0, End: n - 1 }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      focusDot(next);
    } else if (e.key === 'Escape' && active !== null) {
      e.stopPropagation(); // clear the tooltip first, before the page's own Escape
      setActive(null);
    }
  };

  useEffect(() => {
    if (g) painted.current = true;
  }, [g]);
  const firstPaint = !painted.current;

  const shownPoint = active === null ? null : points[active];
  const shownIssue = shownPoint ? issues.get(shownPoint.issueId) : undefined;
  const at = g && active !== null ? g.dotsAt[active] : null;
  // Measured once shown (before paint), so the placement uses the tooltip's real size.
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el) return;
    const next = { w: el.offsetWidth, h: el.offsetHeight };
    setTipSize((s) => (s.w === next.w && s.h === next.h ? s : next));
  }, [active, shownIssue?.title, width]);
  const tip = at ? tipPlace(at.cx, at.cy, Math.min(tipSize.w, width), tipSize.h, width, plotHeight) : null;
  const groupGlow = n > GROUP_GLOW_ABOVE;
  // Two labels closer than a line apart are pushed apart, p85 up and p50 down.
  const close = g && p50 !== null && p85 !== null && Math.abs(g.y(p50) - g.y(p85)) < 11;
  const slowAt = p85 ?? Infinity;

  return (
    <figure aria-label={`Cycle time — ${label}. ${summary}`} data-motion={reduced ? 'reduced' : 'full'} className="relative m-0" style={{ minHeight: height }}>
      <figcaption className="sr-only">Cycle time — {label}</figcaption>
      <div ref={ref} className="relative w-full" style={{ height: plotHeight }}>
        {g && (
          <svg width={width} height={plotHeight} viewBox={`0 0 ${width} ${plotHeight}`} className="block overflow-visible">
            <g aria-hidden="true">
              {g.yTicks.map((t) => (
                <g key={t}>
                  <line x1={MARGIN.left} x2={width - MARGIN.right} y1={g.y(t)} y2={g.y(t)} className={t === 0 ? 'stroke-wash/15' : 'stroke-wash/[0.05]'} />
                  <text x={MARGIN.left - 8} y={g.y(t)} dy="0.32em" textAnchor="end" className="fill-faint text-[10px] tabular">
                    {t}d
                  </text>
                </g>
              ))}
              {g.xTicks.map((t) => (
                <text key={t.label} x={t.x} y={plotHeight - 6} textAnchor="middle" className="fill-faint text-[10px] tabular">
                  {t.label}
                </text>
              ))}
              {p50 !== null && p85 !== null && (
                <Fade delay={0.3}>
                  <g data-series="p85">
                    <line x1={MARGIN.left} x2={width - MARGIN.right} y1={g.y(p85)} y2={g.y(p85)} stroke={AMBER} strokeOpacity={0.55} strokeDasharray="4 4" />
                    <text x={width - MARGIN.right + 6} y={close ? g.y(p85) - 5 : g.y(p85)} dy="0.32em" className="fill-amber text-[10px] font-medium tabular">
                      p85 {fmt(p85)}d
                    </text>
                  </g>
                  <g data-series="p50">
                    <line x1={MARGIN.left} x2={width - MARGIN.right} y1={g.y(p50)} y2={g.y(p50)} stroke={CYAN} strokeOpacity={0.55} strokeDasharray="4 4" />
                    <text x={width - MARGIN.right + 6} y={close ? g.y(p50) + 5 : g.y(p50)} dy="0.32em" className="fill-cyan text-[10px] font-medium tabular">
                      p50 {fmt(p50)}d
                    </text>
                  </g>
                </Fade>
              )}
            </g>
            <g style={groupGlow ? { filter: `drop-shadow(0 0 3px ${VIOLET}66)` } : undefined}>
            {points.map((p, i) => {
              const issue = issues.get(p.issueId);
              const slow = p.days > slowAt;
              const color = slow ? AMBER : VIOLET;
              const on = active === i;
              const glow = on ? `drop-shadow(0 0 8px ${color}cc)` : groupGlow ? undefined : `drop-shadow(0 0 4px ${color}80)`;
              return (
                <Dot
                  key={p.issueId}
                  ref={(el: SVGCircleElement | null) => {
                    dots.current[i] = el;
                  }}
                  data-series="point"
                  role="link"
                  tabIndex={i === Math.min(roving, n - 1) ? 0 : -1}
                  aria-label={`${issue?.ref ?? 'Issue'} ${issue?.title ?? ''}: ${fmt(p.days)} days`}
                  cx={g.dotsAt[i].cx}
                  cy={g.dotsAt[i].cy}
                  r={on ? 6 : 4.5}
                  delay={entranceDelay(i, n, firstPaint)}
                  fill={color}
                  fillOpacity={on ? 1 : 0.85}
                  stroke={on ? 'var(--color-fg)' : 'var(--color-ink)'}
                  strokeWidth={on ? 2 : 1.25}
                  className="cursor-pointer outline-none"
                  style={glow ? { filter: glow } : undefined}
                  onClick={() => onOpen(p.issueId)}
                  onKeyDown={(e: KeyboardEvent<SVGCircleElement>) => onKeyDown(e, i)}
                  onFocus={() => {
                    setRoving(i);
                    setActive(i);
                  }}
                  onBlur={() => setActive(null)}
                />
              );
            })}
            </g>
            {/* The pointer's targets: 24 px circles over the dots (a 9 px dot is too small to tap). The keyboard stays on the dots. */}
            <g aria-hidden="true">
              {points.map((p, i) => (
                <circle
                  key={p.issueId}
                  data-hit=""
                  cx={g.dotsAt[i].cx}
                  cy={g.dotsAt[i].cy}
                  r={HIT_RADIUS}
                  fill="transparent"
                  className="cursor-pointer"
                  onClick={() => onOpen(p.issueId)}
                  onPointerEnter={() => setActive(i)}
                  onPointerLeave={() => setActive(null)}
                />
              ))}
            </g>
          </svg>
        )}
        {g && n === 0 && (
          <p className="pointer-events-none absolute inset-x-0 grid place-items-center text-sm text-faint" style={{ top: MARGIN.top, height: g.y0 - MARGIN.top }}>
            {none}
          </p>
        )}
        {tip && shownPoint && (
          <div
            ref={tipRef}
            aria-hidden="true"
            className="popover pointer-events-none absolute z-10 w-max rounded-md px-2.5 py-2 text-xs text-fg"
            style={{ left: tip.left, top: tip.top, maxWidth: Math.min(TIP_MAX, width) }}
          >
            <p className="font-mono text-[11px] text-muted">{shownIssue?.ref}</p>
            <p className="mt-0.5 line-clamp-2 font-medium">{shownIssue?.title}</p>
            <p className="mt-1 whitespace-nowrap text-faint tabular">
              {fmt(shownPoint.days)} days · done {longDay(localCalendar.dayOf(shownPoint.completedAt))}
            </p>
          </div>
        )}
      </div>
      <div aria-hidden="true" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint md:gap-x-4 md:pl-8" style={{ minHeight: LEGEND_HEIGHT }}>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ background: VIOLET, boxShadow: `0 0 6px ${VIOLET}` }} />
          Issue
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ background: AMBER, boxShadow: `0 0 6px ${AMBER}` }} />
          Slower than p85
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3.5 border-t border-dashed" style={{ borderColor: CYAN }} />
          p50
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3.5 border-t border-dashed" style={{ borderColor: AMBER }} />
          p85
        </span>
      </div>
    </figure>
  );
}
