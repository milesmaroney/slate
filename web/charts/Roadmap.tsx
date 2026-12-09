import { scaleTime } from 'd3-scale';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { localCalendar } from '../../shared/insights/calendar';
import type { Roadmap, RoadmapBar } from '../../shared/insights/roadmap';
import { shortDay } from './format';
import { Fade, GrowX, useChartMotion } from './motion';
import { entranceDelay } from './stagger';
import { useWidth } from './useWidth';

export interface RoadmapChartProps {
  roadmap: Roadmap;
  /** Every project a row may name, by id. */
  projects: Map<string, { name: string; color: string; key: string }>;
  onOpen(projectKey: string, milestoneId: string): void;
}

/** Below this width the project labels sit above their bars instead of in a left column. */
const PHONE_BELOW = 480;
const LABEL_W = 148;
const AXIS = 26;
const ROW = 32;
const BAR = 20;
const HEADER = 22;
const GROUP_GAP = 12;
const RIGHT = 10;
const RADIUS = 6;
const TIP_W = 220;
/** A bar wholly outside the window is drawn as a stub this wide at the edge it lies beyond, faded on that side. */
const STUB = 14;
/** The narrowest a bar inside the window is drawn. */
const MIN_BAR = 4;
/** Estimated widths (11 px Inter): enough to choose where a name goes and how much of it fits. */
const CHAR_W = 6.4;
const PCT_W = 34;
/** How far past the bar and its name a pointer still hits it. */
const HIT_PAD = 6;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * "Orbit, Gamma: Sep 24 to Oct 19, 6% done, 15 open issues". The project first, so two projects' same-named
 * milestones differ; "to", since screen readers read "→" as "right arrow".
 */
export const barLabel = (projectName: string, b: RoadmapBar): string =>
  `${projectName}, ${b.name}: ${shortDay(b.start)} to ${shortDay(b.target)}, ${b.percent === null ? 'no issues' : `${b.percent}% done, ${plural(b.open, 'open issue')}`}`;

/** The first of each month inside [from, to], as local dates. */
function monthStarts(from: Date, to: Date): Date[] {
  const out: Date[] = [];
  const d = new Date(from.getFullYear(), from.getMonth() + (from.getDate() === 1 ? 0 : 1), 1);
  while (d <= to) {
    out.push(new Date(d));
    d.setMonth(d.getMonth() + 1);
  }
  return out;
}

const monthLabel = (d: Date): string =>
  d.toLocaleDateString(undefined, d.getFullYear() === new Date().getFullYear() ? { month: 'short' } : { month: 'short', year: 'numeric' });

interface Placed {
  bar: RoadmapBar;
  projectId: string;
  color: string;
  key: string;
  projectName: string;
  /** The bar's drawn span, clipped to the plot; `full*` is where start and target fall, maybe outside it. */
  x0: number;
  x1: number;
  fill: number;
  y: number;
  clipLeft: boolean;
  clipRight: boolean;
  /** Where the name goes (inside the bar, or beside it on the right or the left), and as much of it as fits there. */
  text: { x: number; anchor: 'start' | 'end'; inside: boolean; name: string; percent: boolean };
  /** The pointer's target: the bar and its name, plus `HIT_PAD` around them, not the empty rest of the row. */
  hit: { x0: number; x1: number };
}

/** `name` cut with an ellipsis to fit `px` (estimated), never to nothing: at least its first letter. */
function fitName(name: string, px: number): string {
  const chars = Math.floor(px / CHAR_W);
  if (name.length <= chars) return name;
  return `${name.slice(0, Math.max(chars - 1, 1)).trimEnd()}…`;
}

/**
 * Where a bar's name goes: inside it when name and percent fit, else beside it on whichever side has room inside the
 * plot, else in the largest of those three spaces, shortened (and without the percent if that doesn't fit either).
 */
function placeName(name: string, x0: number, x1: number, left: number, right: number): Placed['text'] {
  const full = name.length * CHAR_W + PCT_W;
  const spaces = [
    { room: x1 - x0 - 16, x: x0 + 8, anchor: 'start' as const, inside: true },
    { room: right - x1 - 6, x: x1 + 6, anchor: 'start' as const, inside: false },
    { room: x0 - 6 - left, x: x0 - 6, anchor: 'end' as const, inside: false },
  ];
  const fits = spaces.find((sp) => sp.room >= full);
  if (fits) return { x: fits.x, anchor: fits.anchor, inside: fits.inside, name, percent: true };
  const best = spaces.reduce((a, b) => (b.room > a.room ? b : a));
  const percent = best.room - PCT_W >= CHAR_W * 4;
  return { x: best.x, anchor: best.anchor, inside: best.inside, name: fitName(name, Math.max(best.room - (percent ? PCT_W : 0), CHAR_W)), percent };
}

/**
 * The roadmap (spec §5.2): a row of milestone bars per project, from start (else the creation day) to target, filled
 * to their progress in the project's colour, with month ticks and a today line. A bar is a link: click it, or Tab to
 * the bars, move with the arrow keys and press Enter. Bars past the window's edge are cut there with a fade.
 * On a phone the axis fits the width and each project's name sits above its bars.
 */
export function RoadmapChart({ roadmap, projects, onOpen }: RoadmapChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { reduced } = useChartMotion();
  const uid = useId().replace(/[^\w-]/g, '');
  const [active, setActive] = useState<number | null>(null);
  const [roving, setRoving] = useState(0);
  const bars = useRef<(SVGGElement | null)[]>([]);
  const painted = useRef(false);
  const phone = width > 0 && width < PHONE_BELOW;
  const count = roadmap.rows.reduce((n, r) => n + r.bars.length, 0);
  const summary = `Roadmap. ${plural(count, 'milestone')} across ${plural(roadmap.rows.length, 'project')}.`;

  const g = useMemo(() => {
    if (width <= 0 || roadmap.rows.length === 0) return null;
    const left = phone ? 2 : LABEL_W;
    const right = width - RIGHT;
    const x = scaleTime([new Date(localCalendar.startOf(roadmap.from)), new Date(localCalendar.endOf(roadmap.to))], [left, Math.max(right, left + 1)]);
    const placed: Placed[] = [];
    const groups: { projectId: string; name: string; color: string; top: number; labelY: number; height: number }[] = [];
    let top = AXIS;
    for (const row of roadmap.rows) {
      const project = projects.get(row.projectId) ?? { name: 'Project', color: '#6b7088', key: '' };
      const barsTop = phone ? top + HEADER : top;
      groups.push({ projectId: row.projectId, name: project.name, color: project.color, top, labelY: phone ? top : barsTop, height: (phone ? HEADER : 0) + row.bars.length * ROW });
      row.bars.forEach((bar, i) => {
        const fullStart = x(new Date(localCalendar.startOf(bar.start)));
        const fullEnd = x(new Date(localCalendar.endOf(bar.target)));
        // Clipped to the plot. A bar wholly beyond an edge (due long ago, or starting after the window) is a stub at
        // that edge, so it is still there to see, hover and open (FM-92).
        let x0 = Math.max(fullStart, left);
        let x1 = Math.min(fullEnd, right);
        const after = fullStart >= right - STUB;
        const before = !after && fullEnd <= left + STUB;
        if (after) [x0, x1] = [Math.max(Math.min(fullStart, right - STUB), left), right];
        else if (before) [x0, x1] = [left, Math.min(Math.max(fullEnd, left + STUB), right)];
        else if (x1 - x0 < MIN_BAR) x1 = Math.min(x0 + MIN_BAR, right);
        // Progress along the real start → target span, cut to what is drawn; a stub stands for the whole bar, so it
        // fills in proportion.
        const pct = (bar.percent ?? 0) / 100;
        const fill = after || before ? x0 + (x1 - x0) * pct : Math.min(Math.max(fullStart + (fullEnd - fullStart) * pct, x0), x1);
        const text = placeName(bar.name, x0, x1, left, right);
        const textW = text.name.length * CHAR_W + (text.percent && bar.percent !== null ? PCT_W : 0);
        const [t0, t1] = text.anchor === 'start' ? [text.x, text.x + textW] : [text.x - textW, text.x];
        const hit = { x0: Math.max(Math.min(x0, t0) - HIT_PAD, 0), x1: Math.min(Math.max(x1, t1) + HIT_PAD, width) };
        placed.push({
          bar, projectId: row.projectId, color: project.color, key: project.key, projectName: project.name, x0, x1, fill,
          y: barsTop + i * ROW + (ROW - BAR) / 2, clipLeft: fullStart < left - 0.5, clipRight: fullEnd > right + 0.5, text, hit,
        });
      });
      top = barsTop + row.bars.length * ROW + GROUP_GAP;
    }
    const height = top - GROUP_GAP + 6;
    const months = monthStarts(x.domain()[0], x.domain()[1]).map((d) => ({ x: x(d), label: monthLabel(d) }));
    const todayX = x(new Date());
    // The window's first day labels its left edge; month labels keep clear of it, of each other and of the today label.
    const startLabel = { x: left, label: shortDay(roadmap.from) };
    const showStart = Math.abs(left - todayX) >= 56;
    let last = showStart ? left + 22 : -Infinity;
    const labels = months.filter((m) => {
      // Labels start 4 px right of their tick; "Today" is centred on its line (about 32 px wide).
      const w = m.label.length * 5.6;
      const clearOfToday = m.x < todayX ? m.x + 4 + w + 6 <= todayX - 16 : m.x + 4 >= todayX + 16 + 6;
      const ok = m.x - last >= 34 && clearOfToday && m.x + 4 + w <= width;
      if (ok) last = m.x;
      return ok;
    });
    return { left, right, placed, groups, height, months, labels, todayX, startLabel: showStart ? startLabel : null };
  }, [width, phone, roadmap, projects]);

  useEffect(() => {
    if (g) painted.current = true;
  }, [g]);
  const firstPaint = !painted.current;
  const n = g?.placed.length ?? 0;

  const focusBar = (i: number) => {
    const at = Math.min(Math.max(i, 0), n - 1);
    setRoving(at);
    bars.current[at]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<SVGGElement>, p: Placed, i: number) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onOpen(p.key, p.bar.milestoneId);
      return;
    }
    const next = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: n - 1 }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      focusBar(next);
    } else if (e.key === 'Escape' && active !== null) {
      e.stopPropagation(); // clear the tooltip first, before the page's own Escape
      setActive(null);
    }
  };

  const shown = g && active !== null ? g.placed[active] : null;
  const tipLeft = shown ? Math.min(Math.max(shown.x0, 0), Math.max(width - TIP_W, 0)) : 0;

  return (
    <figure aria-label={summary} data-motion={reduced ? 'reduced' : 'full'} className="relative m-0 min-w-0">
      <figcaption className="sr-only">Roadmap</figcaption>
      <div ref={ref} className="relative w-full" style={{ minHeight: roadmap.rows.length === 0 ? 0 : g?.height ?? 120 }}>
        {roadmap.rows.length === 0 && <p className="grid h-28 place-items-center text-sm text-faint">No milestones with target dates yet.</p>}
        {g && (
          <>
            <svg width={width} height={g.height} viewBox={`0 0 ${width} ${g.height}`} className="block overflow-visible">
              <defs>
                {/* A bar cut by the window fades out at the cut edge. */}
                {(['l', 'r', 'lr'] as const).map((side) => (
                  <g key={side}>
                    <linearGradient id={`${uid}-fade-${side}`} x1="0" x2="1" y1="0" y2="0">
                      <stop offset="0" stopColor="#fff" stopOpacity={side === 'r' ? 1 : 0} />
                      <stop offset="0.12" stopColor="#fff" stopOpacity={1} />
                      <stop offset="0.88" stopColor="#fff" stopOpacity={1} />
                      <stop offset="1" stopColor="#fff" stopOpacity={side === 'l' ? 1 : 0} />
                    </linearGradient>
                    <mask id={`${uid}-mask-${side}`} maskContentUnits="objectBoundingBox">
                      <rect width="1" height="1" fill={`url(#${uid}-fade-${side})`} />
                    </mask>
                  </g>
                ))}
                {g.placed.map((p, i) => (
                  <clipPath key={p.bar.milestoneId} id={`${uid}-clip-${i}`}>
                    <rect x={p.x0} y={p.y} width={p.x1 - p.x0} height={BAR} rx={Math.min(RADIUS, (p.x1 - p.x0) / 2)} />
                  </clipPath>
                ))}
              </defs>

              <g aria-hidden="true">
                {g.months.map((m) => (
                  <line key={m.x} x1={m.x} x2={m.x} y1={AXIS - 6} y2={g.height} className="stroke-wash/[0.05]" />
                ))}
                {g.startLabel && (
                  <text x={g.startLabel.x} y={12} className="fill-faint text-[10px] tabular">
                    {g.startLabel.label}
                  </text>
                )}
                {g.labels.map((m) => (
                  <text key={m.x} x={m.x + 4} y={12} className="fill-faint text-[10px] tabular">
                    {m.label}
                  </text>
                ))}
                {/* Separators between projects. */}
                {g.groups.slice(1).map((gr) => (
                  <line key={gr.projectId} x1={0} x2={width} y1={gr.top - GROUP_GAP / 2} y2={gr.top - GROUP_GAP / 2} className="stroke-wash/[0.06]" />
                ))}
              </g>

              {g.placed.map((p, i) => {
                const on = active === i;
                const mask = p.clipLeft && p.clipRight ? 'lr' : p.clipLeft ? 'l' : p.clipRight ? 'r' : null;
                const done = p.bar.percent !== null && p.bar.percent >= 100;
                return (
                  <g
                    key={p.bar.milestoneId}
                    ref={(el) => {
                      bars.current[i] = el;
                    }}
                    data-milestone={p.bar.milestoneId}
                    role="link"
                    tabIndex={i === Math.min(roving, n - 1) ? 0 : -1}
                    aria-label={barLabel(p.projectName, p.bar)}
                    className="cursor-pointer outline-none"
                    onClick={() => onOpen(p.key, p.bar.milestoneId)}
                    onKeyDown={(e) => onKeyDown(e, p, i)}
                    onFocus={() => {
                      setRoving(i);
                      setActive(i);
                    }}
                    onBlur={() => setActive(null)}
                    onPointerEnter={() => setActive(i)}
                    onPointerLeave={() => setActive(null)}
                  >
                    {/* The pointer's target: the bar and its name with a little room around them, the row's height. */}
                    <rect data-hit="" x={p.hit.x0} y={p.y - (ROW - BAR) / 2} width={Math.max(p.hit.x1 - p.hit.x0, 0)} height={ROW} fill="transparent" />
                    <GrowX x0={p.x0} delay={entranceDelay(i, n, firstPaint)}>
                      <g mask={mask ? `url(#${uid}-mask-${mask})` : undefined}>
                        <rect
                          data-bar=""
                          x={p.x0}
                          y={p.y}
                          width={p.x1 - p.x0}
                          height={BAR}
                          rx={Math.min(RADIUS, (p.x1 - p.x0) / 2)}
                          fill={p.color}
                          fillOpacity={on ? 0.2 : 0.13}
                          stroke={p.color}
                          strokeOpacity={on ? 0.7 : 0.35}
                          className="transition-[fill-opacity,stroke-opacity] duration-150"
                        />
                        {p.fill > p.x0 && (
                          // The glow is on a group around the clipped rect, so the clip doesn't cut it off.
                          <g style={{ filter: `drop-shadow(0 0 6px ${p.color}99)` }}>
                            <rect data-fill="" clipPath={`url(#${uid}-clip-${i})`} x={p.x0} y={p.y} width={p.fill - p.x0} height={BAR} fill={p.color} fillOpacity={done ? 0.85 : 0.7} />
                          </g>
                        )}
                      </g>
                    </GrowX>
                    {on && <rect x={p.x0 - 2} y={p.y - 2} width={p.x1 - p.x0 + 4} height={BAR + 4} rx={RADIUS + 2} fill="none" strokeWidth={1.5} className="stroke-fg/70" />}
                    <Fade delay={reduced ? 0 : entranceDelay(i, n, firstPaint) + 0.3}>
                      <text
                        x={p.text.x}
                        y={p.y + BAR / 2}
                        dy="0.35em"
                        textAnchor={p.text.anchor}
                        className={`pointer-events-none text-[11px] font-medium ${p.text.inside ? 'fill-fg' : 'fill-muted'}`}
                        style={p.text.inside ? { paintOrder: 'stroke', stroke: 'color-mix(in oklab, var(--color-ink) 45%, transparent)', strokeWidth: 3, strokeLinejoin: 'round' } : undefined}
                      >
                        {p.text.name}
                        {/* No issues: no percent to show (the tooltip and the label say so). */}
                        {p.text.percent && p.bar.percent !== null && (
                          <tspan className={`font-normal tabular ${p.text.inside ? 'fill-fg/70' : 'fill-faint'}`} dx={6}>
                            {p.bar.percent}%
                          </tspan>
                        )}
                      </text>
                    </Fade>
                  </g>
                );
              })}

              <g data-series="today" aria-hidden="true" className="pointer-events-none">
                <line x1={g.todayX} x2={g.todayX} y1={AXIS - 8} y2={g.height} strokeWidth={1.5} className="stroke-pink" style={{ filter: 'drop-shadow(0 0 4px var(--color-pink))' }} />
                <text x={g.todayX} y={12} textAnchor="middle" className="fill-pink text-[10px] font-semibold">
                  Today
                </text>
              </g>
            </svg>

            {/* Project names: a left column on desktop, a line above the bars on a phone. HTML, so long names truncate. */}
            {g.groups.map((gr) => (
              <div
                key={gr.projectId}
                aria-hidden="true"
                className="pointer-events-none absolute left-0 flex items-center gap-2 text-[13px] font-medium text-fg"
                style={{ top: gr.labelY, height: phone ? HEADER : ROW, width: phone ? '100%' : LABEL_W - 16 }}
              >
                <span className="size-2 shrink-0 rounded-[3px]" style={{ background: gr.color, boxShadow: `0 0 8px ${gr.color}` }} />
                <span className="truncate">{gr.name}</span>
              </div>
            ))}

            {shown && (
              <div
                aria-hidden="true"
                className="popover pointer-events-none absolute z-10 rounded-md px-2.5 py-2 text-xs text-fg"
                style={{ left: tipLeft, top: shown.y + BAR + 8, width: TIP_W }}
              >
                <p className="flex items-center gap-1.5 font-medium">
                  <span className="size-2 rounded-[3px]" style={{ background: shown.color }} />
                  <span className="truncate">{shown.bar.name}</span>
                  <span className="ml-auto shrink-0 font-normal text-faint">{shown.projectName}</span>
                </p>
                <p className="mt-1 text-muted tabular">
                  {shortDay(shown.bar.start)} → {shortDay(shown.bar.target)}
                </p>
                <p className="mt-0.5 text-faint tabular">
                  {shown.bar.percent === null ? 'No issues' : `${shown.bar.percent}% done`} · {plural(shown.bar.open, 'open issue')}
                </p>
              </div>
            )}
          </>
        )}
      </div>
      {roadmap.undated > 0 && <p className="mt-2 text-xs text-faint">{plural(roadmap.undated, 'milestone')} without a target date</p>}
    </figure>
  );
}
