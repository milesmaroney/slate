import type { MemoryStore } from '../memory-store';
import { bySortOrder, live } from '../mutators/common';
import type { MilestoneProgress } from '../queries';
import type { MilestoneRow } from '../schema';
import { progressOf, workIndex, type WorkIndex } from './work-index';

export interface ProjectHealth {
  projectId: string;
  active: MilestoneRow | null;
  progress: MilestoneProgress | null;
  open: number;
  blocked: number;
}

/**
 * The milestone a project is working toward (spec §5.2): among live milestones with open issues, the earliest target
 * date (none counts as latest), then the milestones' own order. Null when no milestone has open work (FM-92).
 */
export function activeMilestone(store: MemoryStore, projectId: string, index: WorkIndex = workIndex(store)): MilestoneRow | null {
  const candidates = live(store.find('milestones', { projectId })).filter((m) => progressOf(index, m.id).open > 0);
  candidates.sort((a, b) => (a.targetDate ?? '9999-12-31').localeCompare(b.targetDate ?? '9999-12-31') || bySortOrder(a, b));
  return candidates[0] ?? null;
}

/** A health-board card's numbers. Open: live open issues. Blocked: open issues with an open blocker. */
export function projectHealth(store: MemoryStore, projectId: string, index: WorkIndex = workIndex(store)): ProjectHealth {
  const open = index.open.get(projectId) ?? [];
  const active = activeMilestone(store, projectId, index);
  return { projectId, active, progress: active ? progressOf(index, active.id) : null, open: open.length, blocked: open.filter((i) => index.blocked.has(i.id)).length };
}

/** Every card on the board from one index (one pass over issues and relations), keyed by project id in the given order. */
export function workspaceHealth(store: MemoryStore, projectIds: readonly string[], index: WorkIndex = workIndex(store)): Map<string, ProjectHealth> {
  return new Map(projectIds.map((id) => [id, projectHealth(store, id, index)]));
}
