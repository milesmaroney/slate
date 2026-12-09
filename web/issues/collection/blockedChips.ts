import { formatIssueId } from '../../../shared/ids';
import type { MemoryStore } from '../../../shared/memory-store';
import { live } from '../../../shared/mutators/common';
import { isOpenIssue } from '../../../shared/queries';
import type { IssueRow } from '../../../shared/schema';

/**
 * For each issue in view that is blocked, its open blockers' IDs ("SLATE-1, SLATE-3"), oldest relation first; the same
 * rule as `blockersOf`. One pass over the `blocks` relations, so a long list costs O(relations) per replica change. The
 * values are strings, so `useStableMap` keeps the map (and every memoised row) as it was until a chip really changes.
 */
export function blockedChips(s: MemoryStore, issues: readonly IssueRow[]): Map<string, string> {
  const inView = new Set(issues.map((i) => i.id));
  const relations = live(s.find('relations', { kind: 'blocks' }))
    .filter((r) => inView.has(r.relatedIssueId))
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const out = new Map<string, string>();
  for (const r of relations) {
    const blocker = s.get('issues', r.issueId);
    const project = blocker && s.get('projects', blocker.projectId);
    if (!blocker || !project || !isOpenIssue(s, blocker)) continue;
    const id = formatIssueId(project.key, blocker.number);
    const before = out.get(r.relatedIssueId);
    out.set(r.relatedIssueId, before ? `${before}, ${id}` : id);
  }
  return out;
}
