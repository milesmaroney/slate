import type { Actor, Change } from '../tx';

/** History never reaches further back than this; `since` older than it is clamped. */
export const HISTORY_DAYS = 365;
export const DAY_MS = 86_400_000;

/** The issue fields charts rewind. The lifecycle timestamps change in the same diffs as `statusId`. */
export const TRACKED_FIELDS = ['statusId', 'milestoneId', 'projectId', 'deletedAt', 'estimate', 'startedAt', 'completedAt', 'canceledAt'] as const;
export type TrackedField = (typeof TRACKED_FIELDS)[number];

/** One issue update, cut down to the tracked fields (spec §2.1). */
export interface HistoryEvent {
  seq: number;
  ts: number;
  issueId: string;
  actor: { kind: Actor['kind']; name: string };
  diff: Partial<Record<TrackedField, [unknown, unknown]>>;
}

/** A page of `GET /api/w/:slug/history`: `next` is the `after` for the following page, null on the last. */
export interface HistoryPage {
  events: HistoryEvent[];
  next: number | null;
  latestSeq: number;
}

export const historyHorizon = (now: number): number => now - HISTORY_DAYS * DAY_MS;

/**
 * A change as a history event, or null. Only issue updates count: existence comes from `createdAt` (so inserts add
 * nothing), the purge's deletes and redacted `skip` rows are not history (FM-73), and no other table is (FM-80).
 */
export function toHistoryEvent(c: Pick<Change, 'seq' | 'ts' | 'entityType' | 'entityId' | 'op' | 'diff' | 'actor'>): HistoryEvent | null {
  if (c.entityType !== 'issues' || c.op !== 'update') return null;
  const diff: HistoryEvent['diff'] = {};
  let tracked = false;
  for (const field of TRACKED_FIELDS) {
    if (field in c.diff) {
      diff[field] = c.diff[field];
      tracked = true;
    }
  }
  return tracked ? { seq: c.seq, ts: c.ts, issueId: c.entityId, actor: { kind: c.actor.kind, name: c.actor.name }, diff } : null;
}

/** Both lists merged in seq order; a seq present in both is kept once. */
export function mergeEvents(a: readonly HistoryEvent[], b: readonly HistoryEvent[]): HistoryEvent[] {
  const bySeq = new Map<number, HistoryEvent>();
  for (const e of a) bySeq.set(e.seq, e);
  for (const e of b) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

/**
 * FM-73: what is worth keeping in a cache: events in the window, of issues that still exist. `issueIds` is the
 * replica's at `maxSeq`; an event above that may belong to an issue created after it, so it is kept (the cache's seq
 * says it holds every event up to there).
 */
export function pruneEvents(events: readonly HistoryEvent[], keep: { since: number; issueIds: ReadonlySet<string>; maxSeq: number }): HistoryEvent[] {
  return events.filter((e) => e.ts >= keep.since && (e.seq > keep.maxSeq || keep.issueIds.has(e.issueId)));
}
