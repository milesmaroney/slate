import * as v from 'valibot';
import { generateKeyBetween } from 'fractional-indexing';
import { MutationError } from '../errors';
import type { ViewRow } from '../schema';
import type { Tx } from '../tx';
import { StoredViewQuerySchema } from '../view-schema';
import { Id, bySortOrder, defineMutator, live, reorderKey } from './common';
import { projectOrThrow } from './issue';

const ViewName = v.pipe(v.string(), v.trim(), v.minLength(1, 'View name is required.'), v.maxLength(80, 'Name must be 80 characters or fewer.'));

const norm = (name: string) => name.trim().toLowerCase();

/** A live view, or a MutationError: not_found if missing or deleted. */
function liveView(tx: Tx, id: string): ViewRow {
  const view = tx.get('views', id);
  if (!view) throw new MutationError('not_found', `No view with id ${id}.`);
  if (view.deletedAt !== null) throw new MutationError('not_found', 'That view was deleted.');
  return view;
}

/** The live views of one scope: a project's, or (null) the workspace's. */
const inScope = (tx: Tx, projectId: string | null): ViewRow[] => live(tx.find('views', { projectId }));

function assertUnique(tx: Tx, projectId: string | null, name: string, exceptId?: string): void {
  const clash = inScope(tx, projectId).find((x) => x.id !== exceptId && norm(x.name) === norm(name));
  if (!clash) return;
  const where = projectId === null ? 'The workspace' : (tx.get('projects', projectId)?.name ?? 'This project');
  throw new MutationError('conflict', `${where} already has a view named "${clash.name}".`);
}

export const viewCreate = defineMutator({
  args: v.object({ id: Id, name: ViewName, projectId: v.nullable(Id), query: StoredViewQuerySchema }),
  run({ tx, now }, a) {
    if (a.projectId !== null) projectOrThrow(tx, a.projectId);
    assertUnique(tx, a.projectId, a.name);
    const last = inScope(tx, a.projectId).map((x) => x.sortOrder).sort().at(-1) ?? null;
    tx.insert('views', {
      id: a.id,
      name: a.name,
      projectId: a.projectId,
      query: a.query,
      sortOrder: generateKeyBetween(last, null),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

export const viewUpdate = defineMutator({
  args: v.object({ id: Id, name: v.optional(ViewName), query: v.optional(StoredViewQuerySchema) }),
  run({ tx }, a) {
    const view = liveView(tx, a.id);
    if (a.name !== undefined) assertUnique(tx, view.projectId, a.name, view.id);
    tx.update('views', view.id, { name: a.name, query: a.query });
  },
});

export const viewDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, now }, a) {
    tx.update('views', liveView(tx, a.id).id, { deletedAt: now });
  },
});

const NEIGHBOUR = 'Can only reorder next to live views in the same scope (the same project, or workspace views).';

export const viewReorder = defineMutator({
  args: v.object({ id: Id, beforeId: v.optional(v.nullable(Id)), afterId: v.optional(v.nullable(Id)) }),
  run({ tx }, a) {
    const view = liveView(tx, a.id);
    const neighbour = (id: string | null | undefined) => {
      if (!id) return null;
      const n = tx.get('views', id);
      if (!n || n.deletedAt !== null || n.projectId !== view.projectId) throw new MutationError('invalid', NEIGHBOUR);
      return n;
    };
    const above = neighbour(a.beforeId);
    const below = neighbour(a.afterId);
    const sortOrder = reorderKey(above?.sortOrder ?? null, below?.sortOrder ?? null, () =>
      inScope(tx, view.projectId).filter((x) => x.id !== view.id).sort(bySortOrder)[0]?.sortOrder ?? null,
    );
    tx.update('views', view.id, { sortOrder });
  },
});
