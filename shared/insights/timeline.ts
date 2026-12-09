import type { MemoryStore } from '../memory-store';
import type { IssueRow, StatusCategory } from '../schema';
import { TRACKED_FIELDS, type HistoryEvent, type TrackedField } from './history';

export type TrackedState = Pick<IssueRow, TrackedField>;

/**
 * One issue's tracked fields over time. `states[k]` is the state after its first k events, so `states[0]` is the state
 * before any logged change and `states[events.length]` is the current row (spec §2.1: charts rewind, never replay).
 */
export interface IssueTimeline {
  issue: IssueRow;
  events: HistoryEvent[];
  states: TrackedState[];
}

const pick = (row: IssueRow): TrackedState => {
  const out = {} as Record<TrackedField, unknown>;
  for (const f of TRACKED_FIELDS) out[f] = row[f];
  return out as TrackedState;
};

/**
 * A timeline per issue in `issues` (pass every row, trashed included: a rewind can restore one). Events above `maxSeq`
 * are ignored (FM-71: undoing a change the store doesn't hold corrupts the rewind), as are events of issues not in the
 * list (purged, FM-73). An issue's events are ordered by seq, and their `ts` is taken as non-decreasing in seq.
 */
export function buildTimelines(issues: readonly IssueRow[], events: readonly HistoryEvent[], maxSeq: number): Map<string, IssueTimeline> {
  const byIssue = new Map<string, HistoryEvent[]>();
  for (const e of events) {
    if (e.seq > maxSeq) continue;
    let list = byIssue.get(e.issueId);
    if (!list) byIssue.set(e.issueId, (list = []));
    list.push(e);
  }
  const out = new Map<string, IssueTimeline>();
  for (const issue of issues) {
    const own = (byIssue.get(issue.id) ?? []).sort((a, b) => a.seq - b.seq);
    const states: TrackedState[] = new Array(own.length + 1);
    states[own.length] = pick(issue);
    for (let k = own.length - 1; k >= 0; k--) {
      const next = { ...states[k + 1] } as Record<TrackedField, unknown>;
      for (const [field, pair] of Object.entries(own[k].diff) as [TrackedField, [unknown, unknown]][]) next[field] = pair[0];
      states[k] = next as TrackedState;
    }
    out.set(issue.id, { issue, events: own, states });
  }
  return out;
}

/** The issue's tracked fields at `t`, or null before it existed (existence is `createdAt`, FM-72). */
export function stateAt(tl: IssueTimeline, t: number): TrackedState | null {
  if (tl.issue.createdAt > t) return null;
  // The number of events with ts ≤ t (binary search: ts is non-decreasing within an issue).
  let lo = 0;
  let hi = tl.events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tl.events[mid].ts <= t) lo = mid + 1;
    else hi = mid;
  }
  return tl.states[lo];
}

export const isTrashedAt = (s: TrackedState, t: number): boolean => s.deletedAt !== null && s.deletedAt <= t;

export type CategoryOf = (statusId: string) => StatusCategory | undefined;

/** Status id → its current category (deleted statuses included: history may still name them). */
export function categoryOf(store: MemoryStore): CategoryOf {
  const map = new Map(store.find('statuses').map((s) => [s.id, s.category]));
  return (id) => map.get(id);
}

/**
 * The status category at `t`. The rewound status says where the issue was; a lifecycle timestamp later than `t` says
 * it hadn't got there yet (FM-72: imported issues have no changes before their import). A null timestamp never
 * overrides the status (FM-74: a status recategorised after the fact). An unknown status reads as unstarted.
 */
export function categoryAt(s: TrackedState, t: number, of: CategoryOf): StatusCategory {
  const category = of(s.statusId) ?? 'unstarted';
  const startedBy = s.startedAt !== null && s.startedAt <= t;
  if (category === 'completed' && s.completedAt !== null && s.completedAt > t) return startedBy ? 'started' : 'unstarted';
  if (category === 'canceled' && s.canceledAt !== null && s.canceledAt > t) return startedBy ? 'started' : 'unstarted';
  if (category === 'started' && s.startedAt !== null && s.startedAt > t) return 'unstarted';
  return category;
}
