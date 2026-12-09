import type { ReactNode } from 'react';
import { Tooltip } from '../ui/primitives';
import { canAdmin, useRole } from './useRole';

export const ADMIN_ONLY_TIP = 'Only admins can change this';

/**
 * Admins and the owner get `children` as they are. A member gets them disabled (a disabled fieldset) under a tooltip
 * that says why. Display only; the server refuses the change anyway (FM-108).
 */
export function AdminOnly({ children }: { children: ReactNode }) {
  if (canAdmin(useRole())) return children;
  return (
    <Tooltip label={ADMIN_ONLY_TIP}>
      <fieldset disabled className="m-0 min-w-0 border-0 p-0 opacity-60">
        <legend className="sr-only">{ADMIN_ONLY_TIP}</legend>
        {children}
      </fieldset>
    </Tooltip>
  );
}
