import type { MemoryStore } from '../memory-store';
import { progressFrom, type MilestoneProgress } from '../queries';
import type { IssueRow } from '../schema';

/**
 * What the health board and the roadmap read, counted once per recompute: one pass over issues, one over relations.
 * Per-issue `blockersOf` and per-milestone `milestoneProgress` would be O(open × relations) and O(milestones × issues)
 * on every confirmed change. Same rules as those queries: live issues only; an issue is open unless its status is
 * completed or canceled; blocked means a live `blocks` relation from an open issue.
 */
export interface WorkIndex {
  /** Live open issues per project. */
  open: Map<string, IssueRow[]>;
  /** Ids of issues with an open blocker (open or not themselves; the board counts the open ones). */
  blocked: Set<string>;
  /** Milestone id → progress over its live issues; read with `progressOf`. */
  progress: Map<string, MilestoneProgress>;
}

const NO_ISSUES = progressFrom(0, 0, 0);

export function workIndex(store: MemoryStore): WorkIndex {
  const category = new Map(store.find('statuses').map((s) => [s.id, s.category]));
  const open = new Map<string, IssueRow[]>();
  const openIds = new Set<string>();
  const counts = new Map<string, { total: number; completed: number; canceled: number }>();
  for (const issue of store.find('issues')) {
    if (issue.deletedAt !== null) continue;
    const c = category.get(issue.statusId);
    if (issue.milestoneId !== null) {
      const m = counts.get(issue.milestoneId) ?? { total: 0, completed: 0, canceled: 0 };
      m.total += 1;
      if (c === 'completed') m.completed += 1;
      else if (c === 'canceled') m.canceled += 1;
      counts.set(issue.milestoneId, m);
    }
    if (c === 'completed' || c === 'canceled') continue;
    openIds.add(issue.id);
    const list = open.get(issue.projectId);
    if (list) list.push(issue);
    else open.set(issue.projectId, [issue]);
  }
  const blocked = new Set<string>();
  for (const r of store.find('relations')) if (r.deletedAt === null && r.kind === 'blocks' && openIds.has(r.issueId)) blocked.add(r.relatedIssueId);
  const progress = new Map([...counts].map(([id, m]) => [id, progressFrom(m.total, m.completed, m.canceled)]));
  return { open, blocked, progress };
}

export const progressOf = (index: WorkIndex, milestoneId: string): MilestoneProgress => index.progress.get(milestoneId) ?? NO_ISSUES;
