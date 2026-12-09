import { useSyncExternalStore } from 'react';
import type { Priority } from '../../shared/schema';

/**
 * What New issue preselects. With no `projectId`, the host uses the first project. With `parentId` the new issue is
 * a sub-issue: it goes to the parent's project and takes the parent's labels. `milestoneId` (a milestone page, its
 * board's `+`) preselects one of the project's milestones; `null` is "No milestone".
 */
export interface NewIssueRequest { projectId?: string; statusId?: string; typeId?: string; priority?: Priority; parentId?: string; milestoneId?: string | null }

/**
 * One New issue dialog for the workspace. The project header button, a board column's `+`, the `C` shortcut and the
 * command palette all open it through here. `seq` keys the dialog so a second request starts a fresh form.
 */
let current: (NewIssueRequest & { seq: number }) | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openNewIssue(req: NewIssueRequest = {}): void {
  current = { ...req, seq: ++seq };
  emit();
}

export function closeNewIssue(): void {
  if (!current) return;
  current = null;
  emit();
}

export function useNewIssueRequest(): (NewIssueRequest & { seq: number }) | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => current,
  );
}
