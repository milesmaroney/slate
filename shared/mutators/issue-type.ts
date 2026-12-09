import * as v from 'valibot';
import { generateKeyBetween } from 'fractional-indexing';
import { MutationError } from '../errors';
import type { IssueTypeRow } from '../schema';
import type { Tx } from '../tx';
import { Color, Id, IssueTypeIconSchema, IssueTypeName, bySortOrder, defineMutator, live, reorderKey } from './common';

const norm = (name: string) => name.trim().toLowerCase();

/** A live issue type, or a MutationError: not_found if missing or deleted. */
function liveType(tx: Tx, id: string): IssueTypeRow {
  const type = tx.get('issueTypes', id);
  if (!type) throw new MutationError('not_found', `No issue type with id ${id}.`);
  if (type.deletedAt !== null) throw new MutationError('not_found', 'That issue type was deleted.');
  return type;
}

const liveTypes = (tx: Tx) => live(tx.find('issueTypes')).sort(bySortOrder);

/** Throws conflict if another live type has this name (case-insensitive). Types are workspace-wide. */
function assertUnique(tx: Tx, name: string, exceptId?: string): void {
  const clash = liveTypes(tx).find((t) => t.id !== exceptId && norm(t.name) === norm(name));
  if (clash) throw new MutationError('conflict', `An issue type named "${clash.name}" already exists.`);
}

export const issueTypeCreate = defineMutator({
  args: v.object({ id: Id, name: IssueTypeName, icon: IssueTypeIconSchema, color: Color }),
  run({ tx, now }, a) {
    assertUnique(tx, a.name);
    const last = liveTypes(tx).at(-1)?.sortOrder ?? null;
    tx.insert('issueTypes', {
      id: a.id,
      name: a.name,
      icon: a.icon,
      color: a.color,
      sortOrder: generateKeyBetween(last, null),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

export const issueTypeUpdate = defineMutator({
  args: v.object({ id: Id, name: v.optional(IssueTypeName), icon: v.optional(IssueTypeIconSchema), color: v.optional(Color) }),
  run({ tx }, a) {
    const type = liveType(tx, a.id);
    if (a.name !== undefined) assertUnique(tx, a.name, type.id);
    tx.update('issueTypes', type.id, { name: a.name, icon: a.icon, color: a.color });
  },
});

export const issueTypeDelete = defineMutator({
  args: v.object({ id: Id, replacementTypeId: Id }),
  run({ tx, now }, a) {
    const type = liveType(tx, a.id);
    const others = liveTypes(tx).filter((t) => t.id !== type.id);
    if (others.length === 0) throw new MutationError('invalid', 'There must be at least one issue type.');
    if (a.replacementTypeId === type.id) throw new MutationError('invalid', 'Pick a different issue type to move the issues to.');
    const replacement = others.find((t) => t.id === a.replacementTypeId);
    if (!replacement) {
      throw new MutationError('invalid', `That replacement is not a live issue type. Valid: ${others.map((t) => t.name).join(', ')}.`);
    }
    // Trashed issues too: restoring one must not point at a deleted type.
    for (const issue of tx.find('issues', { typeId: type.id })) tx.update('issues', issue.id, { typeId: replacement.id });
    tx.update('issueTypes', type.id, { deletedAt: now });
  },
});

const NEIGHBOUR = 'Can only reorder next to live issue types.';

function neighbour(tx: Tx, id: string | null | undefined): IssueTypeRow | null {
  if (!id) return null;
  const n = tx.get('issueTypes', id);
  if (!n || n.deletedAt !== null) throw new MutationError('invalid', NEIGHBOUR);
  return n;
}

export const issueTypeReorder = defineMutator({
  args: v.object({ id: Id, beforeId: v.optional(v.nullable(Id)), afterId: v.optional(v.nullable(Id)) }),
  run({ tx }, a) {
    const type = liveType(tx, a.id);
    const above = neighbour(tx, a.beforeId);
    const below = neighbour(tx, a.afterId);
    const sortOrder = reorderKey(above?.sortOrder ?? null, below?.sortOrder ?? null, () =>
      liveTypes(tx).find((t) => t.id !== type.id)?.sortOrder ?? null,
    );
    tx.update('issueTypes', type.id, { sortOrder });
  },
});
