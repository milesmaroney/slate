import type { IssueRow, Priority } from '../../../shared/schema';
import type { OrderBy, ViewGroup } from '../../../shared/view-query';
import type { IssuePatch } from '../pickers/target';

export interface DropPlan {
  /** Sets the target group's value (status, priority, type or milestone) on the dragged issue, or on the whole selection. */
  patch?: { ids: string[]; patch: IssuePatch };
  /** Places the dragged issue between its new neighbours. Both are always sent; null at an end of the group. */
  reorder?: { id: string; beforeId: string | null; afterId: string | null };
  /** Why the drop does nothing, shown as a short inline hint. */
  blocked?: string;
}

export const MANUAL_ORDER_HINT = 'Switch to manual order to reorder.';
const CANT_DROP = 'Can’t drop here.';
export const MILESTONE_PROJECT_HINT = 'Milestones belong to one project.';

/**
 * What a drop does, for the list and the board alike. `overIndex` is the slot in the target group: in the same group
 * it is the final index (arrayMove semantics: the over card's index); in another group it is where the card is
 * inserted (the over card's index, +1 below its middle, or the group's length when over the column itself).
 * Dropping a card where it already sits plans nothing. `milestoneProject` names a milestone's project, so a workspace
 * board refuses to put an issue (or a selected one) into another project's milestone.
 */
export function planDrop(a: {
  groups: ViewGroup[]; activeId: string; overGroupKey: string; overIndex: number; orderBy: OrderBy; selected: ReadonlySet<string>;
  milestoneProject?: (milestoneId: string) => string | undefined;
}): DropPlan {
  const from = a.groups.find((g) => g.issues.some((i) => i.id === a.activeId));
  const to = a.groups.find((g) => g.key === a.overGroupKey);
  if (!from || !to) return {};
  const out: DropPlan = {};
  if (from.key !== to.key) {
    const ids = a.selected.has(a.activeId) ? [...a.selected] : [a.activeId];
    const { field, id } = to.value;
    if (field === 'statusId' && typeof id === 'string') out.patch = { ids, patch: { statusId: id } };
    else if (field === 'priority' && typeof id === 'number') out.patch = { ids, patch: { priority: id as Priority } };
    else if (field === 'typeId' && typeof id === 'string') out.patch = { ids, patch: { typeId: id } };
    // "No milestone" carries id null: the drop clears the milestone.
    else if (field === 'milestoneId' && (typeof id === 'string' || id === null)) {
      const owner = typeof id === 'string' ? a.milestoneProject?.(id) : undefined;
      if (owner !== undefined) {
        const moving = new Set(ids);
        const others = a.groups.flatMap((g) => g.issues).some((i) => moving.has(i.id) && i.projectId !== owner);
        if (others) return { blocked: MILESTONE_PROJECT_HINT };
      }
      out.patch = { ids, patch: { milestoneId: id } };
    }
    else return { blocked: CANT_DROP };
  }
  const siblings = to.issues.filter((i) => i.id !== a.activeId);
  const idx = Math.max(0, Math.min(a.overIndex, siblings.length));
  // A workspace view's group mixes projects; issues reorder only among their own project's, so the neighbours are the
  // nearest cards of the dragged issue's project on either side of the slot.
  const projectId = from.issues.find((i) => i.id === a.activeId)?.projectId;
  const own = (i: IssueRow) => i.projectId === projectId;
  const above = siblings.slice(0, idx).reverse().find(own);
  const below = siblings.slice(idx).find(own);
  const reorder = { id: a.activeId, beforeId: above?.id ?? null, afterId: below?.id ?? null };
  if (from.key === to.key) {
    const at = from.issues.findIndex((i) => i.id === a.activeId);
    if (idx === at) return {};
    if (a.orderBy !== 'manual') return { blocked: MANUAL_ORDER_HINT };
  } else if (a.orderBy !== 'manual') return out;
  out.reorder = reorder;
  return out;
}

/** Sortable data on a card or row; a column droppable carries `kind: 'column'`. */
export interface DragData {
  kind: 'card' | 'column';
  groupKey: string;
}

export const columnId = (groupKey: string) => `column:${groupKey}`;

/** Sorting strategy outside manual order: nothing makes room, so a refused reorder never looks like it worked. */
export const noSorting = () => null;
