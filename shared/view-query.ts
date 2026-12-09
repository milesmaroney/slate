import type { MemoryStore } from './memory-store';
import { bySortOrder } from './mutators/common';
import { issueTypesList, labelsFor, milestonesFor, projectsList, statusesFor } from './queries';
import { PRIORITY_LABELS, STATUS_CATEGORIES, type IssueRow, type Priority, type StatusCategory } from './schema';

export type GroupBy = 'status' | 'priority' | 'type' | 'label' | 'milestone' | 'none';
export type OrderBy = 'manual' | 'priority' | 'updated' | 'created';
export type Layout = 'list' | 'board';
export interface ViewFilters {
  statusIds?: string[];
  categories?: StatusCategory[];
  typeIds?: string[];
  priorities?: Priority[];
  labelIds?: string[];
  assignee?: 'me' | 'none' | string;
  /** Who created the issue: "me" (whoever runs the query) or a user id. Issues an agent created are its client's. */
  creator?: 'me' | string;
  milestoneIds?: (string | null)[];
  text?: string;
  includeCompleted?: boolean;
  /** Workspace-wide queries leave out archived projects' issues unless this is true. */
  includeArchived?: boolean;
}
export interface ViewQuery {
  projectId: string | null;
  filters: ViewFilters;
  groupBy: GroupBy;
  orderBy: OrderBy;
  layout: Layout;
  /** Off: issues with a live parent are left out (their parent's row carries the count). Default on. */
  showSubIssues?: boolean;
}
export interface ViewGroup {
  key: string;
  label: string;
  color: string | null;
  /** what dropping into this group sets */
  value: { field: 'statusId' | 'priority' | 'typeId' | 'labelId' | 'milestoneId' | null; id: string | number | null };
  issues: IssueRow[];
}

export const DEFAULT_VIEW = { filters: {}, groupBy: 'status', orderBy: 'manual', layout: 'list' } as const satisfies Pick<
  ViewQuery,
  'filters' | 'groupBy' | 'orderBy' | 'layout'
>;

export const CATEGORY_LABEL: Record<StatusCategory, string> = { backlog: 'Backlog', unstarted: 'Todo', started: 'In Progress', completed: 'Done', canceled: 'Canceled' };
export const CATEGORY_COLOR: Record<StatusCategory, string> = { backlog: '#a3a8bd', unstarted: '#47d7ff', started: '#ffd166', completed: '#5ef0b0', canceled: '#6b7088' };
const PRIORITY_ORDER: Priority[] = [1, 2, 3, 4, 0];
export const PRIORITY_COLOR: Record<Priority, string> = { 0: '#6b7088', 1: '#ff5f8f', 2: '#ff9a6b', 3: '#ffd166', 4: '#47d7ff' };

export const MILESTONE_COLOR = '#8b7bff';

export const boardGroupBy = (g: GroupBy): 'status' | 'priority' | 'type' | 'milestone' =>
  g === 'priority' || g === 'type' || g === 'milestone' ? g : 'status';

/**
 * A filter's ids narrowed to the ones that still exist. `undefined` and `[]` mean no filter. When ids are named but
 * none exist any more (a deleted status in a saved view), the filter matches nothing: a stale filter never silently
 * widens to "all" (FM-49). Unknown ids beside known ones are simply ignored.
 */
function liveIds<T extends string | null>(ids: readonly T[] | undefined, exists: (id: string) => boolean): Set<T> | undefined {
  if (!ids || ids.length === 0) return undefined;
  return new Set(ids.filter((id) => id === null || exists(id)));
}

type Narrowed = { [K in 'statusIds' | 'typeIds' | 'labelIds' | 'milestoneIds']: Set<string | null> | undefined };

function narrow(s: MemoryStore, f: ViewFilters): Narrowed {
  const alive = (table: 'statuses' | 'issueTypes' | 'labels' | 'milestones') => (id: string) => s.get(table, id)?.deletedAt === null;
  return {
    statusIds: liveIds(f.statusIds, alive('statuses')),
    typeIds: liveIds(f.typeIds, alive('issueTypes')),
    labelIds: liveIds(f.labelIds, alive('labels')),
    milestoneIds: liveIds(f.milestoneIds, alive('milestones')),
  };
}

function matches(s: MemoryStore, i: IssueRow, f: ViewFilters, n: Narrowed, meId: string): boolean {
  if (i.deletedAt !== null) return false;
  const category = s.get('statuses', i.statusId)?.category;
  if (n.statusIds && !n.statusIds.has(i.statusId)) return false;
  if (f.categories?.length && (!category || !f.categories.includes(category))) return false;
  if (f.includeCompleted === false && (category === 'completed' || category === 'canceled')) return false;
  if (n.typeIds && !n.typeIds.has(i.typeId)) return false;
  if (f.priorities?.length && !f.priorities.includes(i.priority)) return false;
  if (n.labelIds && !i.labelIds.some((id) => n.labelIds!.has(id))) return false;
  if (n.milestoneIds && !n.milestoneIds.has(i.milestoneId)) return false;
  if (f.assignee !== undefined) {
    const want = f.assignee === 'me' ? meId : f.assignee === 'none' ? null : f.assignee;
    if (i.assigneeId !== want) return false;
  }
  if (f.creator !== undefined && i.creatorId !== (f.creator === 'me' ? meId : f.creator)) return false;
  const needle = f.text?.trim().toLowerCase();
  if (needle && !i.title.toLowerCase().includes(needle) && !i.description.toLowerCase().includes(needle)) return false;
  return true;
}

function comparator(o: OrderBy): (a: IssueRow, b: IssueRow) => number {
  const tie = (a: IssueRow, b: IssueRow) => bySortOrder(a, b) || (a.id < b.id ? -1 : 1);
  switch (o) {
    case 'priority':
      return (a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) || tie(a, b);
    case 'updated':
      return (a, b) => b.updatedAt - a.updatedAt || tie(a, b);
    case 'created':
      return (a, b) => b.createdAt - a.createdAt || tie(a, b);
    default:
      return tie;
  }
}

export function evaluate(s: MemoryStore, q: ViewQuery, ctx: { meId: string }): ViewGroup[] {
  const hasLiveParent = (i: IssueRow) => i.parentId !== null && s.get('issues', i.parentId)?.deletedAt === null;
  // Archived projects drop out of workspace-wide queries; a query scoped to one project always evaluates it.
  const hideArchived = !q.projectId && q.filters.includeArchived !== true;
  const archived = new Set(hideArchived ? s.find('projects').filter((p) => p.state === 'archived').map((p) => p.id) : []);
  const narrowed = narrow(s, q.filters);
  const pool = (q.projectId ? s.find('issues', { projectId: q.projectId }) : s.find('issues'))
    .filter((i) => !archived.has(i.projectId))
    .filter((i) => matches(s, i, q.filters, narrowed, ctx.meId))
    .filter((i) => q.showSubIssues !== false || !hasLiveParent(i));
  const sorted = pool.sort(comparator(q.orderBy));
  const groupBy = q.layout === 'board' ? boardGroupBy(q.groupBy) : q.groupBy;
  const groups: ViewGroup[] = [];
  const take = (pred: (i: IssueRow) => boolean) => sorted.filter(pred);

  switch (groupBy) {
    case 'none':
      return [{ key: 'all', label: 'All issues', color: null, value: { field: null, id: null }, issues: sorted }];
    case 'status': {
      if (q.projectId) {
        const statuses = statusesFor(s, q.projectId);
        for (const st of statuses) groups.push({ key: st.id, label: st.name, color: st.color, value: { field: 'statusId', id: st.id }, issues: take((i) => i.statusId === st.id) });
        const known = new Set(statuses.map((st) => st.id));
        const orphans = take((i) => !known.has(i.statusId));
        if (orphans.length) groups.push({ key: 'unknown-status', label: 'Unknown status', color: null, value: { field: null, id: null }, issues: orphans });
        return groups; // empty status groups kept (board drop targets)
      }
      const cat = (i: IssueRow) => s.get('statuses', i.statusId)?.category;
      for (const c of STATUS_CATEGORIES) groups.push({ key: c, label: CATEGORY_LABEL[c], color: CATEGORY_COLOR[c], value: { field: null, id: null }, issues: take((i) => cat(i) === c) });
      const orphans = take((i) => !cat(i));
      if (orphans.length) groups.push({ key: 'unknown-status', label: 'Unknown status', color: null, value: { field: null, id: null }, issues: orphans });
      return groups.filter((g) => g.issues.length > 0);
    }
    case 'priority':
      for (const p of PRIORITY_ORDER) groups.push({ key: `p${p}`, label: PRIORITY_LABELS[p], color: PRIORITY_COLOR[p], value: { field: 'priority', id: p }, issues: take((i) => i.priority === p) });
      break;
    case 'type': {
      const types = issueTypesList(s);
      for (const t of types) groups.push({ key: t.id, label: t.name, color: t.color, value: { field: 'typeId', id: t.id }, issues: take((i) => i.typeId === t.id) });
      const known = new Set(types.map((t) => t.id));
      const orphans = take((i) => !known.has(i.typeId));
      // Only when needed: an always-present empty "Unknown type" would be a phantom board column.
      if (orphans.length) groups.push({ key: 'unknown-type', label: 'Unknown type', color: null, value: { field: null, id: null }, issues: orphans });
      break;
    }
    case 'label': {
      // One project: workspace labels, then its own. Workspace-wide: workspace labels, then every included project's
      // labels prefixed with the project key (as milestone grouping does), so project labels never fall into No label.
      const workspace = labelsFor(s, null);
      const entries = q.projectId
        ? labelsFor(s, q.projectId).map((l) => ({ l, label: l.name }))
        : [
            ...workspace.map((l) => ({ l, label: l.name })),
            ...projectsList(s)
              .filter((p) => !archived.has(p.id))
              .flatMap((p) => labelsFor(s, p.id).filter((l) => l.projectId === p.id).map((l) => ({ l, label: `${p.key} · ${l.name}` }))),
          ];
      for (const { l, label } of entries) groups.push({ key: l.id, label, color: l.color, value: { field: 'labelId', id: l.id }, issues: take((i) => i.labelIds.includes(l.id)) });
      const known = new Set(entries.map(({ l }) => l.id));
      groups.push({ key: 'no-label', label: 'No label', color: null, value: { field: 'labelId', id: null }, issues: take((i) => !i.labelIds.some((id) => known.has(id))) });
      break;
    }
    case 'milestone': {
      // One project: its milestones in order. Workspace-wide: every project's, prefixed with the project key.
      const entries = q.projectId
        ? milestonesFor(s, q.projectId).map((m) => ({ m, label: m.name }))
        : projectsList(s).filter((p) => !archived.has(p.id)).flatMap((p) => milestonesFor(s, p.id).map((m) => ({ m, label: `${p.key} · ${m.name}` })));
      for (const { m, label } of entries) groups.push({ key: m.id, label, color: MILESTONE_COLOR, value: { field: 'milestoneId', id: m.id }, issues: take((i) => i.milestoneId === m.id) });
      const known = new Set(entries.map(({ m }) => m.id));
      groups.push({ key: 'no-milestone', label: 'No milestone', color: null, value: { field: 'milestoneId', id: null }, issues: take((i) => i.milestoneId === null || !known.has(i.milestoneId)) });
      break;
    }
  }
  return q.layout === 'board' ? groups : groups.filter((g) => g.issues.length > 0);
}
