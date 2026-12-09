import { formatIssueId } from '../../../shared/ids';
import type { MemoryStore } from '../../../shared/memory-store';
import type { IssueRow } from '../../../shared/schema';

/**
 * The chips rows and cards show, per issue in view: its live parent's ID ("SLATE-1"), "done/total" when it has
 * sub-issues that count (total > 0), and its open blockers' IDs when it is blocked (`blockedChips`).
 */
export interface RowChips {
  parents: ReadonlyMap<string, string>;
  progress: ReadonlyMap<string, string>;
  blocked: ReadonlyMap<string, string>;
}

/**
 * One pass over the workspace's issues, so a long list costs O(issues) per replica change, not one scan per row. Counts
 * follow `subIssueProgress`: trashed sub-issues are left out entirely, canceled ones are not counted.
 */
export function subIssueChips(s: MemoryStore, issues: readonly IssueRow[]): { parents: Map<string, string>; progress: Map<string, string> } {
  const inView = new Set(issues.map((i) => i.id));
  const tally = new Map<string, { done: number; total: number }>();
  for (const child of s.find('issues')) {
    if (child.deletedAt !== null || child.parentId === null || !inView.has(child.parentId)) continue;
    const t = tally.get(child.parentId) ?? { done: 0, total: 0 };
    tally.set(child.parentId, t);
    const category = s.get('statuses', child.statusId)?.category;
    if (category === 'canceled') continue;
    t.total += 1;
    if (category === 'completed') t.done += 1;
  }
  // Like the section's progress bar: nothing to show when every sub-issue is canceled.
  const progress = new Map([...tally].filter(([, t]) => t.total > 0).map(([id, t]) => [id, `${t.done}/${t.total}`]));
  const parents = new Map<string, string>();
  for (const issue of issues) {
    const parent = issue.parentId ? s.get('issues', issue.parentId) : undefined;
    const project = parent && parent.deletedAt === null ? s.get('projects', parent.projectId) : undefined;
    if (parent && project) parents.set(issue.id, formatIssueId(project.key, parent.number));
  }
  return { parents, progress };
}
