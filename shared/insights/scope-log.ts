import type { IssueTimeline, TrackedState } from './timeline';

export interface ScopeEntry {
  at: number;
  issueId: string;
  kind: 'created' | 'added' | 'removed' | 'trashed' | 'restored';
  /** Who made the change; null for "created", which comes from the row, not the log. */
  actor: string | null;
}

const inside = (s: TrackedState, milestoneId: string) => s.milestoneId === milestoneId;

/**
 * How the milestone's scope changed, newest first: issues created in it (from `createdAt`, so imported issues count),
 * added, removed (to another milestone, another project, or cleared, FM-76), and trashed or restored while in it.
 */
export function scopeLog(timelines: Map<string, IssueTimeline>, milestoneId: string): ScopeEntry[] {
  const out: ScopeEntry[] = [];
  for (const tl of timelines.values()) {
    if (!tl.states.some((s) => inside(s, milestoneId))) continue;
    if (inside(tl.states[0], milestoneId)) out.push({ at: tl.issue.createdAt, issueId: tl.issue.id, kind: 'created', actor: null });
    tl.events.forEach((e, k) => {
      const before = tl.states[k];
      const after = tl.states[k + 1];
      const push = (kind: ScopeEntry['kind']) => out.push({ at: e.ts, issueId: tl.issue.id, kind, actor: e.actor.name });
      if (!inside(before, milestoneId) && inside(after, milestoneId)) push('added');
      else if (inside(before, milestoneId) && !inside(after, milestoneId)) push('removed');
      else if (inside(after, milestoneId) && before.deletedAt === null && after.deletedAt !== null) push('trashed');
      else if (inside(after, milestoneId) && before.deletedAt !== null && after.deletedAt === null) push('restored');
    });
  }
  return out.sort((a, b) => b.at - a.at);
}
