import { hasProjectAccess } from './access';
import type { MemoryStore } from './memory-store';
import type { MemberRow } from './schema';
import type { Role } from './roles';
import type { Actor } from './tx';

/** One current member as D1 knows them (memberships joined to users). */
export interface MemberInfo {
  id: string;
  name: string;
  email: string;
  role: Role;
  joinedAt: number;
}

/** A pending invite as the Members page lists it. */
/** Invites never make an owner. */
export type InviteRole = 'member' | 'admin';

export interface InviteInfo {
  id: string;
  email: string;
  /** The role the invitee joins with (SLATE-90). Only the owner sends admin invites. */
  role: InviteRole;
  invitedByName: string;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
}

/**
 * What it takes to make the `members` mirror match D1's list (FM-115). A person missing from the list is marked
 * removed and keeps their name; one listed again is restored. `now` stamps new rows and removals.
 */
export function diffMembers(
  rows: MemberRow[],
  list: MemberInfo[],
  now: number,
): { inserts: MemberRow[]; updates: { id: string; patch: Partial<MemberRow> }[] } {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const listed = new Set(list.map((m) => m.id));
  const inserts: MemberRow[] = [];
  const updates: { id: string; patch: Partial<MemberRow> }[] = [];
  for (const m of list) {
    const row = byId.get(m.id);
    if (!row) {
      inserts.push({ id: m.id, name: m.name, email: m.email, role: m.role, removedAt: null, createdAt: m.joinedAt, updatedAt: now, deletedAt: null });
      continue;
    }
    const patch: Partial<MemberRow> = {};
    if (row.name !== m.name) patch.name = m.name;
    if (row.email !== m.email) patch.email = m.email;
    if (row.role !== m.role) patch.role = m.role;
    if (row.removedAt !== null) patch.removedAt = null;
    if (Object.keys(patch).length > 0) updates.push({ id: m.id, patch });
  }
  for (const row of rows) if (!listed.has(row.id) && row.removedAt === null) updates.push({ id: row.id, patch: { removedAt: now } });
  return { inserts, updates };
}

const byName = (a: MemberRow, b: MemberRow) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** Members still in the workspace, by name. */
export function currentMembers(s: Pick<MemoryStore, 'find'>): MemberRow[] {
  return s.find('members').filter((m) => m.removedAt === null).sort(byName);
}

/** People who left or were removed, by name. */
export function formerMembers(s: Pick<MemoryStore, 'find'>): MemberRow[] {
  return s.find('members').filter((m) => m.removedAt !== null).sort(byName);
}

/**
 * How to name an actor to `viewerId`: an agent acting for someone else reads "Claude Code (Sam)"; the viewer's own
 * agents, other actors and agents of people with no members row keep their plain name.
 */
export function actorLabel(s: Pick<MemoryStore, 'get'>, actor: Actor, viewerId: string | null): string {
  if (actor.kind !== 'agent' || !actor.userId || actor.userId === viewerId) return actor.name;
  const member = s.get('members', actor.userId);
  return member ? `${actor.name} (${member.name})` : actor.name;
}

/** How a person reads in a picker or on an issue: Unassigned, Me, a name, "Name (former member)", or "Former member" (no row). */
export function assigneeLabel(s: Pick<MemoryStore, 'get' | 'find'>, assigneeId: string | null, meId: string, projectId?: string): string {
  if (assigneeId === null) return 'Unassigned';
  if (assigneeId === meId) return 'Me';
  const member = s.get('members', assigneeId);
  if (!member) return 'Former member';
  if (member.removedAt !== null) return `${member.name} (former member)`;
  // With the issue's project: a current member who can no longer see it (SLATE-93).
  return projectId !== undefined && !hasProjectAccess(s, assigneeId, projectId) ? `${member.name} (no access)` : member.name;
}

/** The assignee as MCP shows it: null, "me", an email, "Name (former member)" or "former member". Never an id. */
export function assigneeOut(s: Pick<MemoryStore, 'get' | 'find'>, assigneeId: string | null, meId: string, projectId?: string): string | null {
  if (assigneeId === null) return null;
  if (assigneeId === meId) return 'me';
  const member = s.get('members', assigneeId);
  if (!member) return 'former member';
  if (member.removedAt !== null) return `${member.name} (former member)`;
  return projectId !== undefined && !hasProjectAccess(s, assigneeId, projectId) ? `${member.name} (no access)` : member.email;
}
