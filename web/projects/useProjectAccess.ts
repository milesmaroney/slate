import type { Visibility } from '../../shared/access';
import { currentMembers } from '../../shared/members';
import type { MemoryStore } from '../../shared/memory-store';
import type { MemberRow } from '../../shared/schema';
import { useView } from '../sync/react';

export interface ProjectAccess {
  visibility: Visibility;
  /** Current workspace members with a live `projectMembers` row for the project, by name. */
  members: MemberRow[];
  /**
   * Current members whose mirror role is `member` and who have no live row, by name: who "Add people" offers, and who
   * loses access when an open project is restricted. Admins and the owner are never listed (they see every project).
   */
  candidates: MemberRow[];
}

/** Who has access to a project, as the replica knows it (the `members` mirror and `projectMembers`; SLATE-93). */
export function projectAccess(s: MemoryStore, projectId: string): ProjectAccess {
  const visibility = s.get('projects', projectId)?.visibility ?? 'open';
  const added = new Set(s.find('projectMembers', { projectId }).filter((r) => r.deletedAt === null).map((r) => r.userId));
  const people = currentMembers(s);
  return {
    visibility,
    members: people.filter((m) => added.has(m.id)),
    candidates: people.filter((m) => m.role === 'member' && !added.has(m.id)),
  };
}

export function useProjectAccess(projectId: string): ProjectAccess {
  return useView((s) => projectAccess(s, projectId), [projectId]);
}
