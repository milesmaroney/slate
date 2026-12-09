/**
 * The heatmap's sizes for a given width. No d3 or Motion here: the main bundle's loading slot uses it too, so the card
 * keeps the height the heatmap will draw at and doesn't jump when activity arrives.
 */

export const HEATMAP_MAX_CELL = 14;
/** Weekday labels' column and the month labels' row. */
export const HEATMAP_LEFT = 28;
export const HEATMAP_TOP = 18;
/** Beside the grid from this width: the people / agents split and the busiest day. */
export const HEATMAP_ASIDE_FROM = 720;
export const HEATMAP_ASIDE_W = 200;
export const HEATMAP_ASIDE_GAP = 32;
/** The legend's rows: one when the grid is wide enough for it, else two. */
const LEGEND_ROW = 18;
const LEGEND_ROW_GAP = 8;
const LEGEND_ONE_ROW_FROM = 440;
const LEGEND_MARGIN = 12;

export interface HeatmapLayout {
  aside: boolean;
  gap: number;
  cell: number;
  step: number;
  gridW: number;
  gridH: number;
  legendH: number;
  /** Grid, legend and the space between them. */
  height: number;
}

export function heatmapLayout(width: number, weeks: number): HeatmapLayout {
  const aside = width >= HEATMAP_ASIDE_FROM;
  const gap = width < 500 ? 2 : 3;
  const room = width - (aside ? HEATMAP_ASIDE_W + HEATMAP_ASIDE_GAP : 0);
  const cell = Math.max(2, Math.min(HEATMAP_MAX_CELL, Math.floor(((room - HEATMAP_LEFT) / weeks - gap) * 10) / 10));
  const step = cell + gap;
  const gridW = HEATMAP_LEFT + weeks * step - gap;
  const gridH = HEATMAP_TOP + 7 * step - gap;
  const rows = gridW >= LEGEND_ONE_ROW_FROM ? 1 : 2;
  const legendH = rows * LEGEND_ROW + (rows - 1) * LEGEND_ROW_GAP;
  return { aside, gap, cell, step, gridW, gridH, legendH, height: gridH + LEGEND_MARGIN + legendH };
}
