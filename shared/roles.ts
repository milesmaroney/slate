import { MutationError } from './errors';
import type { MutationName } from './mutators';

/** A person's role in one workspace. */
export type Role = 'owner' | 'admin' | 'member';
/** Who is calling the Durable Object: a person's role, or a read-only connection. */
export type CallerRole = Role | 'read';
/** What an agent connection (API token or OAuth grant) may do. */
export type Access = 'read' | 'edit' | 'manage';
export const ACCESS_LEVELS: readonly Access[] = ['read', 'edit', 'manage'];

export const ADMIN_ONLY = 'Only workspace admins can do that.';
export const OWNER_ONLY = 'Only the workspace owner can do that.';
export const READ_ONLY = 'This connection is read-only.';

/** The lowest role allowed to run each mutation (FM-108). A test fails when a mutator is missing here. */
export const MUTATION_ROLES: { [N in MutationName]: 'member' | 'admin' } = {
  'project.create': 'admin',
  'project.update': 'admin',
  'project.archive': 'admin',
  'project.reorder': 'member',
  'project.setVisibility': 'admin',
  'project.addMember': 'admin',
  'project.removeMember': 'admin',
  'issue.create': 'member',
  'issue.update': 'member',
  'issue.delete': 'member',
  'issue.restore': 'member',
  'issue.reorder': 'member',
  'issue.bulkUpdate': 'member',
  'issue.move': 'member',
  'comment.create': 'member',
  'comment.update': 'member',
  'comment.delete': 'member',
  'label.create': 'member',
  'label.update': 'member',
  'label.delete': 'member',
  'milestone.create': 'member',
  'milestone.update': 'member',
  'milestone.delete': 'member',
  'milestone.reorder': 'member',
  'status.create': 'admin',
  'status.update': 'admin',
  'status.delete': 'admin',
  'status.reorder': 'admin',
  'issueType.create': 'admin',
  'issueType.update': 'admin',
  'issueType.delete': 'admin',
  'issueType.reorder': 'admin',
  'relation.create': 'member',
  'relation.delete': 'member',
  'attachment.create': 'member',
  'attachment.delete': 'member',
  'attachment.updateMeta': 'member',
  'view.create': 'member',
  'view.update': 'member',
  'view.delete': 'member',
  'view.reorder': 'member',
  'inbox.markRead': 'member',
  'inbox.markUnread': 'member',
  'inbox.markAllRead': 'member',
};

const RANK: Record<Role, number> = { member: 0, admin: 1, owner: 2 };

/** owner > admin > member. */
export function atLeast(role: Role, min: Role): boolean {
  return RANK[role] >= RANK[min];
}

/** Label and view mutations that serve both scopes: workspace-wide ones (`projectId` null) need admin (SLATE-93). */
const SCOPED_ADMIN: ReadonlySet<string> = new Set(['label.create', 'label.update', 'label.delete', 'view.create', 'view.update', 'view.delete']);

/**
 * Whether a label or view mutation targets the workspace rather than one project: a create by its `projectId` arg
 * (absent means null), an update or delete by the stored row's. A missing row or other mutation is not workspace-wide
 * (the mutator itself refuses a missing row). The client uses this same function to hide controls.
 */
export function workspaceScope(
  name: string,
  args: unknown,
  get: (table: 'labels' | 'views', id: string) => { projectId: string | null } | undefined,
): { workspaceWide: boolean } {
  if (!SCOPED_ADMIN.has(name) || typeof args !== 'object' || args === null) return { workspaceWide: false };
  const a = args as Record<string, unknown>;
  const [table, op] = name.split('.') as ['label' | 'view', string];
  if (op === 'create') return { workspaceWide: a.projectId === undefined || a.projectId === null };
  if (typeof a.id !== 'string') return { workspaceWide: false };
  const row = get(table === 'label' ? 'labels' : 'views', a.id);
  return { workspaceWide: row !== undefined && row.projectId === null };
}

/**
 * Why `role` may not run mutation `name`, or null when it may. Unknown names are null: runMutation refuses them as
 * "Unknown mutation", the same as before roles existed.
 */
export function mutationRefusal(name: string, role: CallerRole, scope?: { workspaceWide: boolean }): MutationError | null {
  if (role === 'read') return new MutationError('forbidden', READ_ONLY);
  let min: 'member' | 'admin' | undefined = Object.hasOwn(MUTATION_ROLES, name) ? MUTATION_ROLES[name as MutationName] : undefined;
  if (scope?.workspaceWide && SCOPED_ADMIN.has(name)) min = 'admin';
  if (min === undefined || atLeast(role, min)) return null;
  return new MutationError('forbidden', ADMIN_ONLY);
}
