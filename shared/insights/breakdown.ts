import type { IssueRow, StatusCategory } from '../schema';
import type { Measure } from './burndown';
import type { CategoryOf } from './timeline';

export const OPEN_CATEGORIES = ['backlog', 'unstarted', 'started'] as const satisfies readonly StatusCategory[];
/** Urgent, High, Medium, Low, then No priority (the order pickers use). */
const PRIORITY_ORDER = [1, 2, 3, 4, 0] as const;

export interface Slice {
  key: string;
  /** Count, or points in points mode. */
  value: number;
  /** Always the number of issues (the filtered list's length). */
  count: number;
}

export interface OpenWork {
  total: number;
  count: number;
  byType: Slice[];
  byPriority: Slice[];
  byCategory: Slice[];
}

/** Live open issues (backlog, unstarted, started) by type, priority and category (spec §12 open-work breakdown). */
export function openWork(input: { issues: readonly IssueRow[]; categoryOf: CategoryOf; measure: Measure }): OpenWork {
  const { issues, categoryOf, measure } = input;
  const type = new Map<string, Slice>();
  const priority = new Map<string, Slice>();
  const category = new Map<string, Slice>();
  let total = 0;
  let count = 0;
  const add = (map: Map<string, Slice>, key: string, v: number) => {
    const s = map.get(key) ?? { key, value: 0, count: 0 };
    s.value += v;
    s.count += 1;
    map.set(key, s);
  };
  for (const issue of issues) {
    if (issue.deletedAt !== null) continue;
    const c = categoryOf(issue.statusId) ?? 'unstarted';
    if (!(OPEN_CATEGORIES as readonly string[]).includes(c)) continue;
    const v = measure === 'count' ? 1 : (issue.estimate ?? 0);
    total += v;
    count += 1;
    add(type, issue.typeId, v);
    add(priority, String(issue.priority), v);
    add(category, c, v);
  }
  return {
    total,
    count,
    byType: [...type.values()].sort((a, b) => b.value - a.value || b.count - a.count || a.key.localeCompare(b.key)),
    byPriority: PRIORITY_ORDER.map((p) => priority.get(String(p))).filter((s): s is Slice => s !== undefined),
    byCategory: OPEN_CATEGORIES.map((c) => category.get(c)).filter((s): s is Slice => s !== undefined),
  };
}
