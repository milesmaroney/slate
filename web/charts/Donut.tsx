import { Link, useNavigate } from '@tanstack/react-router';
import { arc, pie, type PieArcDatum } from 'd3-shape';
import { useMemo, useState } from 'react';
import type { Measure } from '../../shared/insights/burndown';
import { CountUp, MorphPath, Spin, useChartMotion } from './motion';

export interface DonutSlice {
  key: string;
  name: string;
  color: string;
  /** Count, or points in points mode: the slice's size. */
  value: number;
  /** Always the number of issues (what the linked list shows). */
  count: number;
  /** Where the slice opens: a router location (the project's Issues tab, filtered). */
  href: { to: string; params: Record<string, string>; search: Record<string, unknown> };
}

export interface DonutChartProps {
  /** In the order given (legend top to bottom, slices clockwise from 12 o'clock). */
  slices: DonutSlice[];
  /** The centre number: the sum of `value`. */
  total: number;
  measure: Measure;
  /** The figure's name: "Open work by type". */
  label: string;
}

const SIZE = 148;
const OUTER = SIZE / 2 - 6;
const INNER = OUTER * 0.62;

/**
 * A donut with its legend (spec §4 open-work breakdown). The legend rows are the links (the slices are decorative
 * twins of them, clickable with a pointer); hovering either lights up both. The centre counts up to the total.
 */
export function DonutChart({ slices, total, measure, label }: DonutChartProps) {
  const { reduced } = useChartMotion();
  const navigate = useNavigate();
  const [hover, setHover] = useState<string | null>(null);
  const count = slices.reduce((sum, s) => sum + s.count, 0);
  const arcs = useMemo(() => {
    const layout = pie<DonutSlice>()
      .sort(null)
      .value((s) => s.value)
      .padAngle(slices.filter((s) => s.value > 0).length > 1 ? 0.025 : 0);
    const shape = arc<PieArcDatum<DonutSlice>>().innerRadius(INNER).cornerRadius(2.5);
    return layout(slices).map((a) => ({ slice: a.data, d: shape.outerRadius(OUTER)(a) ?? '', lifted: shape.outerRadius(OUTER + 4)(a) ?? '' }));
  }, [slices]);
  const open = (s: DonutSlice) => void navigate({ to: s.href.to, params: s.href.params, search: s.href.search } as never);
  const summary = `${count} open: ${slices.map((s) => `${s.name} ${s.count}`).join(', ')}.`;

  return (
    <figure aria-label={`${label}. ${summary}`} data-motion={reduced ? 'reduced' : 'full'} className="m-0 @container min-w-0">
      <figcaption className="mb-2 text-xs font-medium text-muted">{label.replace(/^Open work by/, 'By')}</figcaption>
      <div className="flex flex-col items-center gap-3 @[340px]:flex-row @[340px]:items-center @[340px]:gap-5">
        <div className="relative shrink-0" style={{ width: SIZE, height: SIZE }}>
          <svg width={SIZE} height={SIZE} viewBox={`${-SIZE / 2} ${-SIZE / 2} ${SIZE} ${SIZE}`} aria-hidden="true" className="block overflow-visible">
            <circle r={(OUTER + INNER) / 2} fill="none" strokeWidth={OUTER - INNER} className="stroke-wash/[0.04]" />
            <Spin>
              {arcs.map(({ slice, d, lifted }) => {
                const dim = hover !== null && hover !== slice.key;
                const on = hover === slice.key;
                return (
                  <MorphPath
                    key={slice.key}
                    data-series={slice.key}
                    d={on ? lifted : d}
                    fill={slice.color}
                    fillOpacity={dim ? 0.25 : 0.9}
                    className="cursor-pointer transition-[fill-opacity] duration-150"
                    style={{ filter: `drop-shadow(0 0 ${on ? 10 : 6}px ${slice.color}${on ? 'aa' : '55'})` }}
                    onPointerEnter={() => setHover(slice.key)}
                    onPointerLeave={() => setHover(null)}
                    onClick={() => open(slice)}
                  />
                );
              })}
            </Spin>
          </svg>
          <div className="pointer-events-none absolute inset-0 grid place-content-center text-center">
            <span className="text-2xl leading-none font-semibold tracking-tight text-fg">
              <CountUp value={total} />
            </span>
            <span className="mt-1 text-[11px] text-faint">{measure === 'points' ? 'points open' : 'open'}</span>
          </div>
        </div>
        <ul className="w-full min-w-0 space-y-0.5 @[340px]:flex-1">
          {slices.map((s) => (
            <li key={s.key}>
              <Link
                to={s.href.to as never}
                params={s.href.params as never}
                search={s.href.search as never}
                aria-label={`${s.name}: ${s.count}${measure === 'points' ? ` (${s.value} points)` : ''}`}
                onPointerEnter={() => setHover(s.key)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(s.key)}
                onBlur={() => setHover(null)}
                data-active={hover === s.key || undefined}
                className="flex min-h-9 items-center gap-2 rounded-md px-2 text-[13px] text-muted outline-none transition-colors hover:bg-wash/[0.05] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 data-active:bg-wash/[0.05] data-active:text-fg md:min-h-7"
              >
                <span className="size-2.5 shrink-0 rounded-sm" style={{ background: s.color, boxShadow: `0 0 6px ${s.color}90` }} />
                <span className="min-w-0 flex-1 truncate">{s.name}</span>
                <span className="text-fg tabular">{s.count}</span>
                {measure === 'points' && <span className="w-12 text-right text-faint tabular">{s.value} pt</span>}
              </Link>
            </li>
          ))}
          {slices.length === 0 && <li className="px-2 text-[13px] text-faint">Nothing open.</li>}
        </ul>
      </div>
    </figure>
  );
}
