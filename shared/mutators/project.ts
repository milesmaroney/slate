import * as v from 'valibot';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { DEFAULT_STATUSES, PROJECT_COLORS } from '../defaults';
import { MutationError } from '../errors';
import type { Tx } from '../tx';
import { Color, Description, Id, Key, ProjectName, bySortOrder, defineMutator, live, reorderKey } from './common';
import { projectOrThrow } from './issue';

export const projectCreate = defineMutator({
  args: v.object({
    id: Id,
    name: ProjectName,
    key: Key,
    description: v.optional(Description, ''),
    color: v.optional(Color),
    /** Restricted from the start, so a secret project is never visible between creation and a settings change. */
    visibility: v.optional(v.picklist(['open', 'restricted']), 'open'),
    statusIds: v.pipe(v.array(Id), v.length(DEFAULT_STATUSES.length, `statusIds must contain ${DEFAULT_STATUSES.length} ids.`)),
  }),
  run({ tx, now }, a) {
    assertKeyFree(tx, a.key);
    const projects = tx.find('projects');
    const last = projects.map((p) => p.sortOrder).sort().at(-1) ?? null;
    tx.insert('projects', {
      id: a.id,
      name: a.name,
      key: a.key,
      description: a.description,
      icon: null,
      color: a.color ?? PROJECT_COLORS[projects.length % PROJECT_COLORS.length],
      state: 'active',
      nextNumber: 1,
      sortOrder: generateKeyBetween(last, null),
      visibility: a.visibility,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
    const orders = generateNKeysBetween(null, null, DEFAULT_STATUSES.length);
    DEFAULT_STATUSES.forEach((s, i) => {
      tx.insert('statuses', {
        id: a.statusIds[i],
        projectId: a.id,
        name: s.name,
        color: s.color,
        category: s.category,
        sortOrder: orders[i],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
    });
  },
});

/**
 * Why `key` can't be used, or null: another project's key (deleted projects still hold theirs: the unique index covers
 * them) or live alias, naming that project, or a tombstone: a live alias whose project row is gone because the project
 * moved to another workspace (FM-117). `exceptId` is the project being renamed, or a project moving back in (its own
 * tombstones don't block it). Read-only, so the rename dialog validates live with the same messages the mutator throws.
 */
export function keyConflict(tx: Pick<Tx, 'get' | 'find'>, key: string, exceptId?: string): string | null {
  const used = tx.find('projects', { key }).find((p) => p.id !== exceptId);
  if (used) return `Key ${key} is already used by ${used.name}.`;
  for (const alias of live(tx.find('keyAliases', { alias: key }))) {
    if (alias.projectId === exceptId) continue;
    const owner = tx.get('projects', alias.projectId);
    if (!owner) return `Key ${key} belonged to a project that moved to another workspace.`;
    if (owner.deletedAt === null) return `Key ${key} is an old key of ${owner.name}.`;
  }
  return null;
}

function assertKeyFree(tx: Tx, key: string, exceptId?: string): void {
  const conflict = keyConflict(tx, key, exceptId);
  if (conflict) throw new MutationError('conflict', conflict);
}

/** An emoji or one short symbol: 1 to 8 UTF-16 units. */
const Icon = v.pipe(v.string(), v.trim(), v.minLength(1, 'Icon must be an emoji or a short symbol (up to 8 characters).'), v.maxLength(8, 'Icon must be an emoji or a short symbol (up to 8 characters).'));

/**
 * Edits a project. Changing the key keeps the old one as a `keyAliases` row (id `aliasId`, which the caller generated
 * so an optimistic client and the server write the same row, FM-46) so old `KEY-n` ids, branch names and links keep
 * resolving. Renaming back to one of the project's own old keys reuses that alias.
 */
export const projectUpdate = defineMutator({
  args: v.object({
    id: Id,
    name: v.optional(ProjectName),
    description: v.optional(Description),
    color: v.optional(Color),
    icon: v.optional(v.nullable(Icon)),
    key: v.optional(Key),
    aliasId: v.optional(Id),
  }),
  run({ tx, now }, a) {
    const project = projectOrThrow(tx, a.id);
    if (a.key !== undefined && a.key !== project.key) {
      if (a.aliasId === undefined) throw new MutationError('invalid', 'aliasId is required when the key changes.');
      assertKeyFree(tx, a.key, project.id);
      // Going back to an old key: that alias is no longer an alias.
      for (const own of live(tx.find('keyAliases', { alias: a.key, projectId: project.id }))) tx.update('keyAliases', own.id, { deletedAt: now });
      // The key being left becomes an alias: revive this project's earlier row for it (a soft-deleted one from an
      // earlier rename back) rather than add a second row for the same alias.
      const earlier = tx.find('keyAliases', { alias: project.key, projectId: project.id })[0];
      if (earlier) tx.update('keyAliases', earlier.id, { deletedAt: null });
      else tx.insert('keyAliases', { id: a.aliasId, alias: project.key, projectId: project.id, createdAt: now, updatedAt: now, deletedAt: null });
    }
    tx.update('projects', a.id, { name: a.name, description: a.description, color: a.color, icon: a.icon, key: a.key });
  },
});

export const projectArchive = defineMutator({
  args: v.object({ id: Id, state: v.picklist(['active', 'paused', 'archived'], 'State must be one of: active, paused, archived.') }),
  run({ tx }, a) {
    projectOrThrow(tx, a.id);
    tx.update('projects', a.id, { state: a.state });
  },
});

const NEIGHBOUR = 'Can only reorder next to live projects.';

export const projectReorder = defineMutator({
  args: v.object({ id: Id, beforeId: v.optional(v.nullable(Id)), afterId: v.optional(v.nullable(Id)) }),
  run({ tx }, a) {
    const project = projectOrThrow(tx, a.id);
    const neighbour = (id: string | null | undefined) => {
      if (!id) return null;
      const n = tx.get('projects', id);
      if (!n || n.deletedAt !== null) throw new MutationError('invalid', NEIGHBOUR);
      return n;
    };
    const above = neighbour(a.beforeId);
    const below = neighbour(a.afterId);
    const sortOrder = reorderKey(above?.sortOrder ?? null, below?.sortOrder ?? null, () =>
      live(tx.find('projects')).filter((p) => p.id !== project.id).sort(bySortOrder)[0]?.sortOrder ?? null,
    );
    tx.update('projects', project.id, { sortOrder });
  },
});

export const projectSetVisibility = defineMutator({
  args: v.object({ id: Id, visibility: v.picklist(['open', 'restricted']) }),
  run({ tx }, a) {
    projectOrThrow(tx, a.id);
    tx.update('projects', a.id, { visibility: a.visibility });
  },
});

/** Adds a current member (mirror role `member`) to a project's access list; reviving a removed row, a no-op if live. */
export const projectAddMember = defineMutator({
  args: v.object({ projectId: Id, userId: Id }),
  run({ tx, now }, a) {
    projectOrThrow(tx, a.projectId);
    const person = tx.get('members', a.userId);
    if (!person || person.removedAt !== null) throw new MutationError('invalid', 'Add a current member of the workspace.');
    if (person.role !== 'member') throw new MutationError('invalid', 'Admins can already see every project.');
    const id = `${a.projectId}:${a.userId}`;
    const row = tx.get('projectMembers', id);
    if (!row) tx.insert('projectMembers', { id, projectId: a.projectId, userId: a.userId, createdAt: now, updatedAt: now, deletedAt: null });
    else if (row.deletedAt !== null) tx.update('projectMembers', id, { deletedAt: null });
  },
});

/** Takes a person off a project's access list. Someone who isn't on it is a no-op. */
export const projectRemoveMember = defineMutator({
  args: v.object({ projectId: Id, userId: Id }),
  run({ tx, now }, a) {
    projectOrThrow(tx, a.projectId);
    const id = `${a.projectId}:${a.userId}`;
    const row = tx.get('projectMembers', id);
    if (row && row.deletedAt === null) tx.update('projectMembers', id, { deletedAt: now });
  },
});
