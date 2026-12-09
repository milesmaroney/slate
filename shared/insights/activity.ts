import { addDays, eachDay, weekOf, type Calendar } from './calendar';
import { nearestRank } from './stats';

export type ActivityKind = 'people' | 'automation';
/** One aggregate from `GET /api/w/:slug/activity-counts`: changes in one UTC hour by one actor class in one project. */
export interface ActivityHour {
  hour: number;
  kind: ActivityKind;
  projectId: string | null;
  count: number;
}

export const HOUR_MS = 3_600_000;
export const HEATMAP_WEEKS = 36;
export const SPARKLINE_DAYS = 14;
/** How far back the server answers: 36 weeks plus the first week's spare days. */
export const ACTIVITY_MAX_DAYS = 260;

export interface HeatDay {
  date: string;
  people: number;
  automation: number;
  total: number;
  /** Who made most of the day's changes; people win ties; null with none. */
  majority: ActivityKind | null;
  /** 0 = none; 4 = the window's busiest day (every day tied with it); otherwise 1-4 by quartile of the non-zero days. */
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

export interface Heatmap {
  weeks: { week: string; days: HeatDay[] }[];
  total: number;
  people: number;
  automation: number;
  /** The 25th, 50th and 75th percentile of non-zero day totals: a day above the i-th is level i + 2 (the busiest is 4 regardless). */
  thresholds: number[];
}

/** The first heatmap day: the Monday `HEATMAP_WEEKS - 1` weeks before this week's. Fetch activity from here. */
export function activitySince(calendar: Calendar, now: number): number {
  return calendar.startOf(addDays(weekOf(calendar.dayOf(now)), -7 * (HEATMAP_WEEKS - 1)));
}

/** Hours summed into days of `calendar` (FM-91: the server counts UTC hours, the browser shows local days). */
function byDay(hours: readonly ActivityHour[], calendar: Calendar, projectId?: string | null): Map<string, { people: number; automation: number }> {
  const out = new Map<string, { people: number; automation: number }>();
  for (const h of hours) {
    if (projectId !== undefined && h.projectId !== projectId) continue;
    const day = calendar.dayOf(h.hour * HOUR_MS);
    const d = out.get(day) ?? { people: 0, automation: 0 };
    d[h.kind] += h.count;
    out.set(day, d);
  }
  return out;
}

/** The activity heatmap (spec §5.2): 36 weeks × 7 days, Monday first, ending this week. */
export function heatmap(input: { hours: readonly ActivityHour[]; calendar: Calendar; now: number; weeks?: number }): Heatmap {
  const { hours, calendar, now, weeks = HEATMAP_WEEKS } = input;
  const today = calendar.dayOf(now);
  const first = addDays(weekOf(today), -7 * (weeks - 1));
  const days = byDay(hours, calendar);
  const grid = Array.from({ length: weeks }, (_, w) => {
    const week = addDays(first, 7 * w);
    return {
      week,
      days: eachDay(week, addDays(week, 6)).map((date): HeatDay => {
        const d = days.get(date) ?? { people: 0, automation: 0 };
        const total = d.people + d.automation;
        return { date, ...d, total, majority: total === 0 ? null : d.people >= d.automation ? 'people' : 'automation', level: 0, future: date > today };
      }),
    };
  });
  const all = grid.flatMap((w) => w.days);
  const nonZero = all.map((d) => d.total).filter((t) => t > 0).sort((a, b) => a - b);
  const thresholds = nonZero.length ? [0.25, 0.5, 0.75].map((p) => nearestRank(nonZero, p)) : [];
  const busiest = nonZero.at(-1);
  for (const d of all) {
    if (d.total === 0) continue;
    d.level = d.total === busiest ? 4 : ((1 + thresholds.filter((t) => d.total > t).length) as HeatDay['level']);
  }
  return { weeks: grid, total: all.reduce((n, d) => n + d.total, 0), people: all.reduce((n, d) => n + d.people, 0), automation: all.reduce((n, d) => n + d.automation, 0), thresholds };
}

/** Changes per day over the last `days` days, oldest first, for one project (or all when `projectId` is undefined). */
export function dailyActivity(input: { hours: readonly ActivityHour[]; calendar: Calendar; now: number; days?: number; projectId?: string | null }): { date: string; count: number }[] {
  const { hours, calendar, now, days = SPARKLINE_DAYS, projectId } = input;
  const today = calendar.dayOf(now);
  const map = byDay(hours, calendar, projectId);
  return eachDay(addDays(today, -(days - 1)), today).map((date) => {
    const d = map.get(date);
    return { date, count: d ? d.people + d.automation : 0 };
  });
}
