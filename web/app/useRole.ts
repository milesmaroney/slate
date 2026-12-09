import { atLeast, type Role } from '../../shared/roles';
import { useSync, useView } from '../sync/react';

/**
 * The viewer's role in this workspace: their live `members` row (so a promotion shows at once), else the role `/api/me`
 * gave when the page loaded. Display only: the server checks the role again on every change (FM-108).
 */
export function useRole(): Role {
  const { me, workspace } = useSync();
  return useView((s) => s.get('members', me.user.id)?.role, [me.user.id]) ?? workspace.role;
}

/** Admins and the owner. */
export const canAdmin = (role: Role): boolean => atLeast(role, 'admin');
