import type { IssueRow } from '../schema';
import type { Measure } from './burndown';
import { addDays, weekOf, type Calendar } from './calendar';

export const THROUGHPUT_WEEKS = 12;

export interface ThroughputWeek {
  /** The week's Monday (YYYY-MM-DD). */
  week: string;
  total: number;
  /** Per stack key (type id for a project, project id for the workspace). */
  byKey: Record<string, number>;
}

/**
 * Completions per ISO week, oldest first, over this partial week and the 11 before it (FM-87), from row `completedAt`
 * (spec §2.1: what an import preserves). Trashed issues don't count. Points mode sums estimates (unestimated count 0).
 */
export function weeklyThroughput(input: { issues: readonly IssueRow[]; keyOf: (i: IssueRow) => string; calendar: Calendar; now: number; measure: Measure; weeks?: number }): ThroughputWeek[] {
  const { issues, keyOf, calendar, now, measure, weeks = THROUGHPUT_WEEKS } = input;
  const thisWeek = weekOf(calendar.dayOf(now));
  const out = Array.from({ length: weeks }, (_, i): ThroughputWeek => ({ week: addDays(thisWeek, -7 * (weeks - 1 - i)), total: 0, byKey: {} }));
  const index = new Map(out.map((w, i) => [w.week, i]));
  for (const issue of issues) {
    if (issue.completedAt === null || issue.deletedAt !== null) continue;
    const i = index.get(weekOf(calendar.dayOf(issue.completedAt)));
    if (i === undefined) continue;
    const v = measure === 'count' ? 1 : (issue.estimate ?? 0);
    const key = keyOf(issue);
    out[i].total += v;
    out[i].byKey[key] = (out[i].byKey[key] ?? 0) + v;
  }
  return out;
}
