import * as v from 'valibot';
import { generateKeyBetween } from 'fractional-indexing';
import { MutationError } from '../errors';
import type { MilestoneRow } from '../schema';
import type { Tx } from '../tx';
import { DateOnly, Description, Id, MilestoneName, bySortOrder, defineMutator, live, reorderKey } from './common';
import { projectOrThrow } from './issue';

const norm = (name: string) => name.trim().toLowerCase();

/** A live milestone, or a MutationError: not_found if missing or deleted. */
function liveMilestone(tx: Tx, id: string): MilestoneRow {
  const milestone = tx.get('milestones', id);
  if (!milestone) throw new MutationError('not_found', `No milestone with id ${id}.`);
  if (milestone.deletedAt !== null) throw new MutationError('not_found', 'That milestone was deleted.');
  return milestone;
}

/** Throws conflict if another live milestone of the project has this name (case-insensitive). */
function assertUnique(tx: Tx, projectId: string, name: string, exceptId?: string): void {
  const clash = live(tx.find('milestones', { projectId })).find((m) => m.id !== exceptId && norm(m.name) === norm(name));
  if (clash) {
    const project = tx.get('projects', projectId);
    throw new MutationError('conflict', `${project?.name ?? 'This project'} already has a milestone named "${clash.name}".`);
  }
}

function assertDates(start: string | null, target: string | null): void {
  if (start !== null && target !== null && start > target) {
    throw new MutationError('invalid', 'Start date must be on or before the target date.');
  }
}

export const milestoneCreate = defineMutator({
  args: v.object({
    id: Id,
    projectId: Id,
    name: MilestoneName,
    description: v.optional(Description, ''),
    startDate: v.optional(DateOnly, null),
    targetDate: v.optional(DateOnly, null),
  }),
  run({ tx, now }, a) {
    projectOrThrow(tx, a.projectId);
    assertUnique(tx, a.projectId, a.name);
    assertDates(a.startDate, a.targetDate);
    const last = live(tx.find('milestones', { projectId: a.projectId })).map((m) => m.sortOrder).sort().at(-1) ?? null;
    tx.insert('milestones', {
      id: a.id,
      projectId: a.projectId,
      name: a.name,
      description: a.description,
      startDate: a.startDate,
      targetDate: a.targetDate,
      sortOrder: generateKeyBetween(last, null),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

export const milestoneUpdate = defineMutator({
  args: v.object({
    id: Id,
    name: v.optional(MilestoneName),
    description: v.optional(Description),
    startDate: v.optional(DateOnly),
    targetDate: v.optional(DateOnly),
  }),
  run({ tx }, a) {
    const milestone = liveMilestone(tx, a.id);
    if (a.name !== undefined) assertUnique(tx, milestone.projectId, a.name, milestone.id);
    assertDates(a.startDate === undefined ? milestone.startDate : a.startDate, a.targetDate === undefined ? milestone.targetDate : a.targetDate);
    tx.update('milestones', milestone.id, { name: a.name, description: a.description, startDate: a.startDate, targetDate: a.targetDate });
  },
});

export const milestoneDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, now }, a) {
    const milestone = liveMilestone(tx, a.id);
    // Include trashed issues: restoring one must not revive a deleted milestone's id.
    for (const issue of tx.find('issues', { milestoneId: milestone.id })) tx.update('issues', issue.id, { milestoneId: null });
    tx.update('milestones', milestone.id, { deletedAt: now });
  },
});

const NEIGHBOUR = 'Can only reorder next to live milestones in the same project.';

function neighbour(tx: Tx, id: string | null | undefined, projectId: string): MilestoneRow | null {
  if (!id) return null;
  const n = tx.get('milestones', id);
  if (!n || n.deletedAt !== null || n.projectId !== projectId) throw new MutationError('invalid', NEIGHBOUR);
  return n;
}

export const milestoneReorder = defineMutator({
  args: v.object({ id: Id, beforeId: v.optional(v.nullable(Id)), afterId: v.optional(v.nullable(Id)) }),
  run({ tx }, a) {
    const milestone = liveMilestone(tx, a.id);
    const above = neighbour(tx, a.beforeId, milestone.projectId);
    const below = neighbour(tx, a.afterId, milestone.projectId);
    const sortOrder = reorderKey(above?.sortOrder ?? null, below?.sortOrder ?? null, () =>
      live(tx.find('milestones', { projectId: milestone.projectId })).filter((m) => m.id !== milestone.id).sort(bySortOrder)[0]?.sortOrder ?? null,
    );
    tx.update('milestones', milestone.id, { sortOrder });
  },
});
