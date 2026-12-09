import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { localCalendar } from '../../shared/insights/calendar';
import type { Measure } from '../../shared/insights/burndown';
import { milestoneInsights, type MilestoneInsights } from '../../shared/insights/milestone';
import type { IssueTimeline } from '../../shared/insights/timeline';
import type { MemoryStore } from '../../shared/memory-store';
import type { MilestoneRow } from '../../shared/schema';
import { useSync } from '../sync/react';
import { useHistory, useHistoryStore } from './history-store';

/** Today's local day; the component re-renders when it changes at midnight. */
export function useToday(): string {
  const [today, setToday] = useState(() => localCalendar.dayOf(Date.now()));
  useEffect(() => {
    const ms = localCalendar.endOf(today) - Date.now() + 50;
    const timer = window.setTimeout(() => setToday(localCalendar.dayOf(Date.now())), Math.max(ms, 1000));
    return () => window.clearTimeout(timer);
  }, [today]);
  return today;
}

/**
 * A clock that moves once a day, with `useToday`: for components that need a stable `now` per day (labels, seeds).
 * Calculations over live data read `Date.now()` themselves, so a change after this moment still counts.
 */
export function useNow(): number {
  const today = useToday();
  // `today` is the dependency on purpose: the value only has to change when the day does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => Date.now(), [today]);
}

/**
 * Every issue's timeline over the confirmed store (spec §2.3: never the optimistic view) with history up to the
 * replica's seq (FM-71). Shared by every chart on the page through the store's memo.
 * `complete` says the history holds every event up to the replica's seq. Until it does (a first fetch, a cache older
 * than the replica, a reset), a rewind would read an issue changed in between as if its current state had held since
 * its last known event, so charts wait for it (FM-84).
 */
export function useTimelines(): { store: MemoryStore; timelines: Map<string, IssueTimeline>; loaded: boolean; complete: boolean; error: string | null; retrying: boolean } {
  const { replica } = useSync();
  const history = useHistory();
  const historyStore = useHistoryStore();
  const seq = useSyncExternalStore(replica.subscribe, () => replica.seq);
  const store = replica.confirmedStore;
  const timelines = historyStore.timelines(store, seq);
  return { store, timelines, loaded: history.loaded, complete: history.seq >= seq, error: history.error, retrying: history.retrying };
}

/**
 * What a history chart says instead of drawing, or null. Behind the replica and the last fetch failed: say why instead
 * of drawing a wrong chart (FM-84), retrying when the connection is up (FM-94). Otherwise a fetch is on its way.
 */
export function historyMissing({ complete, error, loaded, retrying }: { complete: boolean; error: string | null; loaded: boolean; retrying: boolean }): string | null {
  if (complete || error === null) return null;
  if (retrying) return "Couldn't load history — retrying…";
  return loaded ? 'History is out of date — needs a connection.' : 'History needs a connection.';
}

/** The milestone's burndown and forecast. The forecast reads only today's state and row timestamps, so it holds while `complete` is false; the burndown doesn't. */
export function useMilestoneInsights(
  milestone: MilestoneRow,
  measure: Measure,
): MilestoneInsights & { loaded: boolean; complete: boolean; error: string | null; retrying: boolean } {
  const { store, timelines, loaded, complete, error, retrying } = useTimelines();
  const today = useToday();
  const value = useMemo(
    // `now` is read fresh: a completion confirmed a moment ago is later than any cached clock (categoryAt, FM-72).
    () => milestoneInsights({ store, timelines, milestone, calendar: localCalendar, now: Date.now(), measure }),
    // `today` re-runs it after midnight; `timelines` changes with the history and with every confirmed change to an
    // issue or a status (HistoryStore.timelines), which is all a milestone's insights read besides the milestone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, timelines, milestone, measure, today],
  );
  return { ...value, loaded, complete, error, retrying };
}
