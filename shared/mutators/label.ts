import * as v from 'valibot';
import { MutationError } from '../errors';
import type { LabelRow } from '../schema';
import type { Tx } from '../tx';
import { Color, Id, LabelName, defineMutator, live } from './common';

const norm = (name: string) => name.trim().toLowerCase();

/** Throws conflict if `name` clashes in the label's scope (or with a workspace label). */
function assertUnique(tx: Tx, name: string, projectId: string | null, exceptId?: string): void {
  const clash = (l: LabelRow) => l.id !== exceptId && norm(l.name) === norm(name);
  const workspace = live(tx.find('labels', { projectId: null })).find(clash);
  if (workspace) throw new MutationError('conflict', `A workspace label named "${workspace.name}" already exists.`);
  if (projectId === null) {
    const shadowed = live(tx.find('labels')).find((l) => l.projectId !== null && clash(l));
    if (shadowed) {
      const p = tx.get('projects', shadowed.projectId!);
      throw new MutationError('conflict', `Workspace label "${name}" would clash with ${p?.name ?? 'a project'}'s label "${shadowed.name}".`);
    }
    return;
  }
  const local = live(tx.find('labels', { projectId })).find(clash);
  if (local) {
    const p = tx.get('projects', projectId);
    throw new MutationError('conflict', `${p?.name ?? 'This project'} already has a label named "${local.name}".`);
  }
}

function liveLabel(tx: Tx, id: string): LabelRow {
  const label = tx.get('labels', id);
  if (!label || label.deletedAt !== null) throw new MutationError('not_found', `No label with id ${id}.`);
  return label;
}

export const labelCreate = defineMutator({
  args: v.object({ id: Id, name: LabelName, color: Color, projectId: v.optional(v.nullable(Id), null) }),
  run({ tx, now }, a) {
    if (a.projectId !== null) {
      const p = tx.get('projects', a.projectId);
      if (!p || p.deletedAt !== null) throw new MutationError('not_found', `No project with id ${a.projectId}.`);
    }
    assertUnique(tx, a.name, a.projectId);
    tx.insert('labels', { id: a.id, name: a.name, color: a.color, projectId: a.projectId, createdAt: now, updatedAt: now, deletedAt: null });
  },
});

export const labelUpdate = defineMutator({
  args: v.object({ id: Id, name: v.optional(LabelName), color: v.optional(Color) }),
  run({ tx }, a) {
    const label = liveLabel(tx, a.id);
    if (a.name !== undefined) assertUnique(tx, a.name, label.projectId, label.id);
    tx.update('labels', label.id, { name: a.name, color: a.color });
  },
});

export const labelDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, now }, a) {
    const label = liveLabel(tx, a.id);
    // Include trashed issues: restoring one must not revive a deleted label's id (FM-29).
    for (const issue of tx.find('issues')) {
      if (issue.labelIds.includes(label.id)) tx.update('issues', issue.id, { labelIds: issue.labelIds.filter((x) => x !== label.id) });
    }
    tx.update('labels', label.id, { deletedAt: now });
  },
});
