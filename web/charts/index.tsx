import { Component, lazy, Suspense, useState, type ReactNode } from 'react';
import type { BurndownChartProps } from './Burndown';
import type { CumulativeFlowChartProps } from './CumulativeFlow';
import type { CycleTimeChartProps } from './CycleTime';
import type { DonutChartProps } from './Donut';
import { HEATMAP_WEEKS } from '../../shared/insights/activity';
import type { HeatmapChartProps } from './Heatmap';
import { heatmapLayout } from './heatmap-layout';
import { useWidth } from './useWidth';
import type { MiniBurndownProps } from './MiniBurndown';
import type { RoadmapChartProps } from './Roadmap';
import type { SparklineProps } from './Sparkline';
import type { ThroughputChartProps } from './Throughput';

export type { ThroughputSeries } from './Throughput';
export type { DonutSlice } from './Donut';

type Chunk = typeof import('./chunk');

class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    super('The charts could not load.', { cause });
  }
}

let chunk: Promise<Chunk> | null = null;
const load = (): Promise<Chunk> =>
  (chunk ??= import('./chunk').catch((e: unknown) => {
    chunk = null;
    throw new ChunkLoadError(e);
  }));

const makeLazy = () => ({
  Burndown: lazy(() => load().then((m) => ({ default: m.BurndownChart }))),
  Mini: lazy(() => load().then((m) => ({ default: m.MiniBurndown }))),
  Spark: lazy(() => load().then((m) => ({ default: m.Sparkline }))),
  Flow: lazy(() => load().then((m) => ({ default: m.CumulativeFlowChart }))),
  Throughput: lazy(() => load().then((m) => ({ default: m.ThroughputChart }))),
  Cycle: lazy(() => load().then((m) => ({ default: m.CycleTimeChart }))),
  Donut: lazy(() => load().then((m) => ({ default: m.DonutChart }))),
  Roadmap: lazy(() => load().then((m) => ({ default: m.RoadmapChart }))),
  Heatmap: lazy(() => load().then((m) => ({ default: m.HeatmapChart }))),
});
let current = makeLazy();
const useLazy = () => useState(() => current)[0];

/** Keeps the page up when a chart fails; a failed chunk load lets the next mount retry. */
export class ChartBoundary extends Component<{ children: ReactNode; height: number; fallback?: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error('Unknown chart error') };
  }
  componentDidCatch(error: unknown) {
    console.warn('Slate: a chart failed.', error);
    if (error instanceof ChunkLoadError) current = makeLazy();
  }
  render() {
    if (!this.state.error) return this.props.children;
    // A decorative chart fails quietly; the page's chart says so.
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <p role="status" className="grid place-items-center text-sm text-faint" style={{ height: this.props.height }}>
        Charts couldn't load. Reload to try again.
      </p>
    );
  }
}

export function BurndownChart(props: BurndownChartProps) {
  const Lazy = useLazy();
  const height = props.height ?? 240;
  return (
    <ChartBoundary height={height}>
      <Suspense fallback={<div aria-hidden="true" style={{ height }} />}>
        <Lazy.Burndown {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

/** Height of a milestone card's sparkline slot (`h-8`). */
const MINI_HEIGHT = 32;

/** The card sparkline: while it loads, or if it can't, an empty box of its height (a card never shows an error). */
export function MiniBurndown(props: MiniBurndownProps) {
  const Lazy = useLazy();
  const blank = <div aria-hidden="true" style={{ height: MINI_HEIGHT }} />;
  return (
    <ChartBoundary height={MINI_HEIGHT} fallback={blank}>
      <Suspense fallback={blank}>
        <Lazy.Mini {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

/** Height of a health card's sparkline (`H` in Sparkline.tsx; repeated so the main bundle doesn't import the chunk). */
export const SPARKLINE_HEIGHT = 28;

/** A health card's activity sparkline; decorative, so while it loads, or if it can't, an empty box of its height. */
export function Sparkline(props: SparklineProps) {
  const Lazy = useLazy();
  const blank = <div aria-hidden="true" style={{ height: SPARKLINE_HEIGHT }} />;
  return (
    <ChartBoundary height={SPARKLINE_HEIGHT} fallback={blank}>
      <Suspense fallback={blank}>
        <Lazy.Spark {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

/** The Insights charts' default height (the cards in a row line up). */
export const INSIGHTS_CHART_HEIGHT = 260;

export function CumulativeFlowChart(props: CumulativeFlowChartProps) {
  const Lazy = useLazy();
  const height = props.height ?? INSIGHTS_CHART_HEIGHT;
  return (
    <ChartBoundary height={height}>
      <Suspense fallback={<div aria-hidden="true" style={{ height }} />}>
        <Lazy.Flow {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

export function ThroughputChart(props: ThroughputChartProps) {
  const Lazy = useLazy();
  const height = props.height ?? INSIGHTS_CHART_HEIGHT;
  return (
    <ChartBoundary height={height}>
      <Suspense fallback={<div aria-hidden="true" style={{ height }} />}>
        <Lazy.Throughput {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

export function CycleTimeChart(props: CycleTimeChartProps) {
  const Lazy = useLazy();
  const height = props.height ?? INSIGHTS_CHART_HEIGHT;
  return (
    <ChartBoundary height={height}>
      <Suspense fallback={<div aria-hidden="true" style={{ height }} />}>
        <Lazy.Cycle {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

/** A donut and its legend; the fallback keeps the donut's height (its legend sits beside it or below). */
export const DONUT_HEIGHT = 176;

export function DonutChart(props: DonutChartProps) {
  const Lazy = useLazy();
  return (
    <ChartBoundary height={DONUT_HEIGHT}>
      <Suspense fallback={<div aria-hidden="true" style={{ height: DONUT_HEIGHT }} />}>
        <Lazy.Donut {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

/** The roadmap's slot while the chunk loads (its height follows its rows once drawn). */
export const ROADMAP_HEIGHT = 140;

export function RoadmapChart(props: RoadmapChartProps) {
  const Lazy = useLazy();
  return (
    <ChartBoundary height={ROADMAP_HEIGHT}>
      <Suspense fallback={<div aria-hidden="true" style={{ height: ROADMAP_HEIGHT }} />}>
        <Lazy.Roadmap {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

/** The heatmap's height before its slot is measured: 14 px cells, 7 rows, the month labels and a one-row legend. */
export const HEATMAP_HEIGHT = 162;

/**
 * A box of the height the heatmap will draw at in this width (`heatmapLayout`), for the loading and offline states and
 * the chunk's fallback, so the card doesn't jump when the heatmap arrives.
 */
export function HeatmapSlot({ children, className = '' }: { children?: ReactNode; className?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const height = width > 0 ? heatmapLayout(width, HEATMAP_WEEKS).height : HEATMAP_HEIGHT;
  return (
    <div ref={ref} className={className} style={{ height }}>
      {children}
    </div>
  );
}

export function HeatmapChart(props: HeatmapChartProps) {
  const Lazy = useLazy();
  return (
    <ChartBoundary height={HEATMAP_HEIGHT}>
      <Suspense fallback={<HeatmapSlot />}>
        <Lazy.Heatmap {...props} />
      </Suspense>
    </ChartBoundary>
  );
}
