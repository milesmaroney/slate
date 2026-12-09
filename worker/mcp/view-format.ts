import type { MemoryStore } from '../../shared/memory-store';
import { assigneeOut } from '../../shared/members';
import { PRIORITY_LABELS, type ViewRow } from '../../shared/schema';
import { normalizeStoredQuery } from '../../shared/view-schema';

/** What a stored id looks like when its row is gone (a deleted status in a saved view is ignored when the view runs). */
const GONE = '(deleted)';

type NamedTable = 'statuses' | 'issueTypes' | 'labels' | 'milestones';

/** Names for stored ids; null (no milestone) stays null. */
function namesOf(s: MemoryStore, table: NamedTable, ids: readonly (string | null)[] | undefined): Array<string | null> | undefined {
  if (!ids) return undefined;
  // Deduped: a workspace view holds one id per project for a status name, which reads as that name once.
  return [...new Set(ids.map((id) => {
    if (id === null) return null;
    const row = s.get(table, id);
    return row && row.deletedAt === null ? row.name : GONE;
  }))];
}

/** A view's filters in the human names the MCP tools take (the inverse of what save_view resolves). */
export function filtersOut(s: MemoryStore, view: ViewRow, meId: string) {
  const f = normalizeStoredQuery(view.query).filters;
  const assignee = f.assignee === undefined ? undefined : f.assignee === 'me' || f.assignee === 'none' ? f.assignee : f.assignee === meId ? 'me' : assigneeOut(s, f.assignee, meId);
  const creator = f.creator === undefined ? undefined : f.creator === 'me' || f.creator === meId ? 'me' : assigneeOut(s, f.creator, meId);
  const out = {
    statuses: namesOf(s, 'statuses', f.statusIds),
    status_categories: f.categories,
    types: namesOf(s, 'issueTypes', f.typeIds),
    labels: namesOf(s, 'labels', f.labelIds),
    milestones: namesOf(s, 'milestones', f.milestoneIds),
    priorities: f.priorities?.map((p) => PRIORITY_LABELS[p].toLowerCase()),
    assignee,
    creator,
    text: f.text,
    include_completed: f.includeCompleted,
    include_archived: f.includeArchived,
  };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined));
}

export function viewOut(s: MemoryStore, view: ViewRow, meId: string) {
  const q = normalizeStoredQuery(view.query);
  return {
    id: view.id,
    name: view.name,
    project: view.projectId === null ? null : (s.get('projects', view.projectId)?.key ?? null),
    filters: filtersOut(s, view, meId),
    group_by: q.groupBy,
    order_by: q.orderBy,
    layout: q.layout,
    show_sub_issues: q.showSubIssues !== false,
  };
}
