import type { Role } from './roles';
import type { ProjectMemberRow, ProjectRow, TableName } from './schema';
import type { Tx } from './tx';

/**
 * Project access (SLATE-93). Which tables belong to a project, and how a row finds its project(s), is written once
 * here and used by the freeze guard, visibility checks, snapshot filtering and change stamping alike, so they can't
 * disagree.
 */

export type Visibility = 'open' | 'restricted';

/** The person behind a socket, HTTP request or MCP call: their user id and D1 role (never a connection's level). */
export interface Viewer {
  userId: string;
  role: Role;
}

export interface ProjectLookup {
  issueProject(issueId: string): string | null;
  /** An uppercase key: `projects.key` first, then any `keyAliases.alias` row (live first; tombstones too). */
  keyProject(key: string): string | null;
}

/** Tables whose rows belong to a project. Labels and views with `projectId` null are workspace-wide. */
export const PROJECT_SCOPED: ReadonlySet<TableName> = new Set<TableName>([
  'projects', 'statuses', 'issues', 'comments', 'relations', 'attachments', 'issueAliases', 'milestones', 'keyAliases',
  'projectMembers', 'inboxReads', 'labels', 'views',
]);

/** A ProjectLookup over a store (the DO's SqliteTx, a MemoryStore, or a guard's inner Tx). */
export function projectLookup(s: Pick<Tx, 'get' | 'find'>): ProjectLookup {
  return {
    issueProject: (issueId) => s.get('issues', issueId)?.projectId ?? null,
    keyProject: (key) => {
      const project = s.find('projects', { key })[0];
      if (project) return project.id;
      const aliases = s.find('keyAliases', { alias: key });
      return (aliases.find((a) => a.deletedAt === null) ?? aliases[0])?.projectId ?? null;
    },
  };
}

/** "SECRET-3" → "SECRET" (everything before the last '-'), or null. */
function legacyKey(legacyId: unknown): string | null {
  if (typeof legacyId !== 'string') return null;
  const at = legacyId.lastIndexOf('-');
  return at > 0 ? legacyId.slice(0, at) : null;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * The project(s) a row belongs to: its own id (projects); its `projectId` (statuses, issues, milestones, key aliases,
 * project members, project labels and views); its issue's (comments, attachments, inbox markers); both ends'
 * (relations); its issue's and the legacy key's owner (issue aliases). `[]` for workspace-wide rows (issue types,
 * members, workspace labels and views). Unresolvable references are dropped; each project appears once.
 */
export function projectsOf(table: TableName, row: Record<string, unknown> | object, look: ProjectLookup): string[] {
  const r = row as Record<string, unknown>;
  const issue = (id: unknown): string | null => {
    const s = str(id);
    return s === null ? null : look.issueProject(s);
  };
  let out: (string | null)[];
  switch (table) {
    case 'projects':
      out = [str(r.id)];
      break;
    case 'statuses':
    case 'issues':
    case 'labels':
    case 'milestones':
    case 'views':
    case 'keyAliases':
    case 'projectMembers':
      out = [str(r.projectId)];
      break;
    case 'comments':
    case 'attachments':
    case 'inboxReads':
      out = [issue(r.issueId)];
      break;
    case 'relations':
      out = [issue(r.issueId), issue(r.relatedIssueId)];
      break;
    case 'issueAliases': {
      const key = legacyKey(r.legacyId);
      out = [issue(r.issueId), key === null ? null : look.keyProject(key)];
      break;
    }
    case 'issueTypes':
    case 'members':
      out = [];
      break;
  }
  return [...new Set(out.filter((p): p is string => p !== null))];
}

/** Admins and the owner see every project, whatever its visibility. */
export const seesEverything = (role: Role): boolean => role === 'owner' || role === 'admin';

/**
 * Projects the viewer can't see: empty for the owner and admins; otherwise every restricted project in which the
 * viewer has no live `projectMembers` row. (Projects are never soft-deleted; a restricted one is hidden regardless.)
 */
export function hiddenProjects(
  projects: Pick<ProjectRow, 'id' | 'visibility'>[],
  memberships: Pick<ProjectMemberRow, 'projectId' | 'userId' | 'deletedAt'>[],
  viewer: Viewer,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  if (seesEverything(viewer.role)) return hidden;
  const mine = new Set(memberships.filter((m) => m.userId === viewer.userId && m.deletedAt === null).map((m) => m.projectId));
  for (const p of projects) if (p.visibility === 'restricted' && !mine.has(p.id)) hidden.add(p.id);
  return hidden;
}

/** False when any project the row belongs to is hidden. */
export function rowVisible(table: TableName, row: Record<string, unknown> | object, hidden: ReadonlySet<string>, look: ProjectLookup): boolean {
  if (hidden.size === 0 || !PROJECT_SCOPED.has(table)) return true;
  return projectsOf(table, row, look).every((p) => !hidden.has(p));
}

/**
 * Whether `userId` can see `projectId`, judged from the synced `members` mirror (display and assignee checks only,
 * never visibility): an admin or owner row, an open project, or a live `projectMembers` row. Whether the person is
 * still a member is the caller's concern.
 */
export function hasProjectAccess(s: Pick<Tx, 'get' | 'find'>, userId: string, projectId: string): boolean {
  const role = s.get('members', userId)?.role;
  if (role !== undefined && seesEverything(role)) return true;
  const project = s.get('projects', projectId);
  if (!project) return false;
  if (project.visibility !== 'restricted') return true;
  const row = s.get('projectMembers', `${projectId}:${userId}`);
  return row !== undefined && row.deletedAt === null;
}
