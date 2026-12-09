import { useSyncExternalStore } from 'react';
import type { MemoryStore } from '../../../shared/memory-store';
import { statusesFor } from '../../../shared/queries';
import type { IssueRow, Priority, StatusCategory } from '../../../shared/schema';
import type { SyncClient } from '../../sync/client';

export type PickerKind = 'status' | 'priority' | 'type' | 'labels' | 'estimate' | 'due' | 'assignee' | 'milestone';
export interface PickerRequest { kind: PickerKind; issueIds: string[]; anchor: HTMLElement | null }

/** One picker at a time. Rows, the selection bar, shortcuts, the issue page and the palette all open it through here. */
let current: PickerRequest | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openPicker(req: PickerRequest): void {
  current = req;
  emit();
}

export function closePicker(): void {
  if (!current) return;
  current = null;
  emit();
}

export function usePickerRequest(): PickerRequest | null {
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

export type IssuePatch = {
  statusId?: string;
  /** Mixed-project selections: each issue moves to its project's first status in this category. */
  category?: StatusCategory;
  typeId?: string;
  priority?: Priority;
  estimate?: number | null;
  dueDate?: string | null;
  assigneeId?: string | null;
  /** One project's milestone, or null for none. */
  milestoneId?: string | null;
  addLabelIds?: string[];
  removeLabelIds?: string[];
};

/**
 * Applies a picker choice. One issue goes through `issue.update`, several through `issue.bulkUpdate`, and a status
 * category (no shared project) becomes one `issue.update` per issue. Throws MutationError if the optimistic run refuses;
 * callers toast it. Trashed and missing issues are skipped.
 */
export function applyPatch(client: SyncClient, s: MemoryStore, issueIds: string[], patch: IssuePatch): void {
  const { category, ...rest } = patch;
  const issues = issueIds.map((id) => s.get('issues', id)).filter((i): i is IssueRow => !!i && i.deletedAt === null);
  if (issues.length === 0) return;
  if (category) {
    for (const i of issues) {
      const target = statusesFor(s, i.projectId).find((st) => st.category === category);
      if (target) client.mutate('issue.update', { id: i.id, statusId: target.id });
    }
    return;
  }
  if (issues.length === 1) client.mutate('issue.update', { id: issues[0].id, ...rest });
  else client.mutate('issue.bulkUpdate', { ids: issues.map((i) => i.id), patch: rest });
}
