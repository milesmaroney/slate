import * as v from 'valibot';
import { MutationError } from '../errors';
import { STATUS_CATEGORIES, type StatusCategory, type StatusRow } from '../schema';
import type { Tx } from '../tx';
import { Color, Id, StatusCategorySchema, StatusName, bySortOrder, defineMutator, live, reorderKey } from './common';
import { projectOrThrow, statusTimestamps } from './issue';

const norm = (name: string) => name.trim().toLowerCase();

/** New issues land in a Todo-type status and "done" needs a Done-type one, so a project always keeps one of each. */
const REQUIRED: Partial<Record<StatusCategory, string>> = { unstarted: 'Todo-type', completed: 'Done-type' };

/**
 * Why `status` can't be deleted or leave its category, or null: it is the last of the project's live `statuses` in a
 * category the project can't be without. Shared with the statuses editor, which disables Delete with this reason.
 */
export function lastRequiredReason(projectName: string, statuses: readonly StatusRow[], status: StatusRow): string | null {
  const label = REQUIRED[status.category];
  if (!label || statuses.some((s) => s.id !== status.id && s.category === status.category)) return null;
  return `${projectName} needs at least one ${label} status.`;
}

/** A live status, or a MutationError: not_found if missing or deleted. */
function liveStatus(tx: Tx, id: string): StatusRow {
  const status = tx.get('statuses', id);
  if (!status) throw new MutationError('not_found', `No status with id ${id}.`);
  if (status.deletedAt !== null) throw new MutationError('not_found', 'That status was deleted.');
  return status;
}

const liveStatuses = (tx: Tx, projectId: string) => live(tx.find('statuses', { projectId })).sort(bySortOrder);

/** Throws conflict if another live status of the project has this name (case-insensitive). */
function assertUnique(tx: Tx, projectId: string, name: string, exceptId?: string): void {
  const clash = liveStatuses(tx, projectId).find((s) => s.id !== exceptId && norm(s.name) === norm(name));
  if (clash) {
    const project = tx.get('projects', projectId);
    throw new MutationError('conflict', `${project?.name ?? 'This project'} already has a status named "${clash.name}".`);
  }
}

/** Throws invalid if `status` is the project's last live status of a category the project can't be without. */
function assertNotLastRequired(tx: Tx, status: StatusRow): void {
  const project = tx.get('projects', status.projectId);
  const reason = lastRequiredReason(project?.name ?? 'This project', liveStatuses(tx, status.projectId), status);
  if (reason) throw new MutationError('invalid', reason);
}

/**
 * The sort key that puts a status last in `category` (FM-51): after the last live status of that category, or, with
 * none, after the last status of an earlier category. `exceptId` is a status being moved there.
 */
function endOfCategory(tx: Tx, projectId: string, category: StatusCategory, exceptId?: string): string {
  const statuses = liveStatuses(tx, projectId).filter((s) => s.id !== exceptId);
  const rank = (c: StatusCategory) => STATUS_CATEGORIES.indexOf(c);
  const lastIndex = (match: (s: StatusRow) => boolean) => statuses.reduce((at, s, i) => (match(s) ? i : at), -1);
  const sameAt = lastIndex((s) => s.category === category);
  const at = sameAt >= 0 ? sameAt : lastIndex((s) => rank(s.category) < rank(category));
  return reorderKey(statuses[at]?.sortOrder ?? null, statuses[at + 1]?.sortOrder ?? null, () => null);
}

export const statusCreate = defineMutator({
  args: v.object({ id: Id, projectId: Id, name: StatusName, color: Color, category: StatusCategorySchema }),
  run({ tx, now }, a) {
    projectOrThrow(tx, a.projectId);
    assertUnique(tx, a.projectId, a.name);
    const sortOrder = endOfCategory(tx, a.projectId, a.category);
    tx.insert('statuses', {
      id: a.id,
      projectId: a.projectId,
      name: a.name,
      color: a.color,
      category: a.category,
      sortOrder,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

export const statusUpdate = defineMutator({
  args: v.object({ id: Id, name: v.optional(StatusName), color: v.optional(Color), category: v.optional(StatusCategorySchema) }),
  run({ tx, now }, a) {
    const status = liveStatus(tx, a.id);
    if (a.name !== undefined) assertUnique(tx, status.projectId, a.name, status.id);
    const categoryChanged = a.category !== undefined && a.category !== status.category;
    if (categoryChanged) assertNotLastRequired(tx, status);
    // A new category puts it last in that category, so the board and grouped lists keep categories together (FM-51).
    const sortOrder = categoryChanged ? endOfCategory(tx, status.projectId, a.category!, status.id) : undefined;
    tx.update('statuses', status.id, { name: a.name, color: a.color, category: a.category, sortOrder });
    if (categoryChanged) {
      const to = { ...status, category: a.category! };
      // Trashed issues too: restoring one must find consistent timestamps.
      for (const issue of tx.find('issues', { statusId: status.id })) tx.update('issues', issue.id, statusTimestamps(issue, to, now));
    }
  },
});

export const statusDelete = defineMutator({
  args: v.object({ id: Id, targetStatusId: Id }),
  run({ tx, now }, a) {
    const status = liveStatus(tx, a.id);
    if (a.targetStatusId === status.id) throw new MutationError('invalid', 'Pick a different status to move the issues to.');
    const others = liveStatuses(tx, status.projectId).filter((s) => s.id !== status.id);
    const target = others.find((s) => s.id === a.targetStatusId);
    if (!target) {
      const project = tx.get('projects', status.projectId);
      throw new MutationError('invalid', `That target is not in ${project?.name ?? 'this project'}. Valid: ${others.map((s) => s.name).join(', ')}.`);
    }
    assertNotLastRequired(tx, status);
    // Trashed issues too: restoring one must not point at a deleted status (FM-47).
    for (const issue of tx.find('issues', { statusId: status.id })) {
      tx.update('issues', issue.id, { statusId: target.id, ...statusTimestamps(issue, target, now) });
    }
    tx.update('statuses', status.id, { deletedAt: now });
  },
});

const NEIGHBOUR = 'Can only reorder next to live statuses in the same project.';

function neighbour(tx: Tx, id: string | null | undefined, projectId: string): StatusRow | null {
  if (!id) return null;
  const n = tx.get('statuses', id);
  if (!n || n.deletedAt !== null || n.projectId !== projectId) throw new MutationError('invalid', NEIGHBOUR);
  return n;
}

export const statusReorder = defineMutator({
  args: v.object({ id: Id, beforeId: v.optional(v.nullable(Id)), afterId: v.optional(v.nullable(Id)) }),
  run({ tx }, a) {
    const status = liveStatus(tx, a.id);
    const above = neighbour(tx, a.beforeId, status.projectId);
    const below = neighbour(tx, a.afterId, status.projectId);
    const sortOrder = reorderKey(above?.sortOrder ?? null, below?.sortOrder ?? null, () =>
      liveStatuses(tx, status.projectId).find((s) => s.id !== status.id)?.sortOrder ?? null,
    );
    tx.update('statuses', status.id, { sortOrder });
  },
});
