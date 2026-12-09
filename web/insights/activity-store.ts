import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { activitySince, type ActivityHour } from '../../shared/insights/activity';
import { localCalendar } from '../../shared/insights/calendar';
import { api } from '../api';
import type { ConnectionStatus } from '../sync/client';
import type { Persist } from '../sync/persist';
import { useSync } from '../sync/react';
import { canRetry, Retry, type StoreConnection } from './retry';

/** What is saved: the last answer (spec §5.1). */
export interface ActivityCache {
  hours: ActivityHour[];
  /** The `since` it was asked for. */
  since: number;
  fetchedAt: number;
}

export interface ActivityState {
  hours: ActivityHour[];
  since: number;
  /** When the hours shown were fetched (from the cache until a fetch answers); 0 for none. */
  fetchedAt: number;
  /** A cache was read or a fetch answered. */
  loaded: boolean;
  /** Set only while nothing is loaded and a fetch failed (offline with no cache); a later answer clears it. */
  error: string | null;
  /** The last fetch failed, so what is shown (the cache, or an earlier answer) may be old; a later answer clears it. */
  stale: boolean;
  /** A fetch failed while the connection was up and is being retried (FM-94); offline, or once one answers, false. */
  retrying: boolean;
}

/** Window focus refetches only when the last answer is older than this (as the Inbox does). */
export const ACTIVITY_REFETCH_MS = 30_000;

const isCache = (c: unknown): c is ActivityCache =>
  !!c && typeof c === 'object' && Array.isArray((c as ActivityCache).hours) && typeof (c as ActivityCache).since === 'number' && typeof (c as ActivityCache).fetchedAt === 'number';

/**
 * Activity counts for the heatmap and the health board's sparklines (spec §5.1), one per workspace. No live fold: the
 * page refetches when it opens and on window focus once the answer is 30 s old. Starts on first use: reads the
 * IndexedDB cache (so an offline page shows the last answer), then fetches. A failed fetch keeps what is shown, and is
 * retried with backoff while the connection is up (FM-94); the connection coming back refetches a stale answer.
 * `stop()` can be undone by `ensureStarted()`, so React StrictMode's simulated unmount doesn't leave it stopped.
 */
export class ActivityStore {
  state: ActivityState = { hours: [], since: 0, fetchedAt: 0, loaded: false, error: null, stale: false, retrying: false };
  private started = false;
  private booted = false;
  /** Boot is reading the cache; its own fetch follows, so other refreshes wait for it. */
  private booting = false;
  private stopped = false;
  private fetching = false;
  private again = false;
  private readonly retry = new Retry(() => this.onRetry());
  /** A retry came due while no chart was showing: the next one to subscribe fetches. */
  private retryWhenWatched = false;
  private stopStatus: (() => void) | null = null;
  private lastStatus: ConnectionStatus | null = null;
  private readonly listeners = new Set<() => void>();
  /** Bumped by `resetForAccess`: a fetch begun before it must not show or save its (possibly now-hidden) counts. */
  private epoch = 0;

  constructor(
    private readonly slug: string,
    private readonly workspaceId: string,
    private readonly persist: () => Persist | null,
    private readonly connection: StoreConnection,
  ) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (this.retryWhenWatched && this.started) {
      this.retryWhenWatched = false;
      void this.refresh();
    }
    return () => {
      this.listeners.delete(fn);
    };
  };

  getState = (): ActivityState => this.state;

  ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.lastStatus = this.connection.status();
    this.stopStatus = this.connection.subscribe(() => this.onStatus());
    if (!this.booted) {
      this.booted = true;
      void this.boot();
    }
  }

  /**
   * Stops saving (a fetch that answers after the workspace closed must not write) and retrying; `ensureStarted()`
   * resumes, and the page opening again refetches.
   */
  stop(): void {
    this.started = false;
    this.stopped = true;
    this.stopStatus?.();
    this.stopStatus = null;
    this.retry.reset();
    this.retryWhenWatched = false;
  }

  /**
   * Back online, a stale answer is fetched again while a chart shows it (opening the page fetches anyway). Offline,
   * signed out or paused, a pending retry is dropped (FM-94).
   */
  private onStatus(): void {
    const status = this.connection.status();
    const was = this.lastStatus;
    this.lastStatus = status;
    if (!canRetry(status)) {
      this.retry.reset();
      this.retryWhenWatched = false;
      if (this.state.retrying) this.set({ ...this.state, retrying: false });
      return;
    }
    if (status === 'online' && was !== 'online' && this.state.stale && this.listeners.size > 0) void this.refresh({ ifOlderThan: 0 });
  }

  private onRetry(): void {
    if (!this.started) return;
    if (this.listeners.size === 0) this.retryWhenWatched = true;
    else void this.refresh();
  }

  /**
   * FM-135: what this person can see changed. Forget the counts held (the persisted cache is already dropped) and
   * fetch again if the page is open; a fetch already out is discarded and run once more. Otherwise the next
   * `refresh` (the page opening) fetches.
   */
  resetForAccess(): void {
    this.epoch++;
    this.retry.reset();
    this.retryWhenWatched = false;
    this.set({ hours: [], since: 0, fetchedAt: 0, loaded: false, error: null, stale: false, retrying: false });
    if (this.booting) return; // boot's cache read is skipped (nothing newer than the empty state), then it fetches
    if (this.fetching) this.again = true;
    else if (this.started && this.listeners.size > 0) void this.refresh();
  }

  private async boot(): Promise<void> {
    this.booting = true;
    const epoch = this.epoch;
    try {
      const cached: unknown = await this.persist()?.loadActivity(this.workspaceId);
      // A fetch that answered meanwhile is newer than the cache; one read before an access reset (FM-135) is not to be shown.
      if (epoch === this.epoch && isCache(cached) && this.state.fetchedAt < cached.fetchedAt) this.set({ ...this.state, hours: cached.hours, since: cached.since, fetchedAt: cached.fetchedAt, loaded: true, error: null });
    } catch (e) {
      console.warn('Slate: could not read the activity cache.', e);
    } finally {
      this.booting = false;
    }
    await this.refresh();
  }

  /**
   * Fetches the counts from the heatmap's first day. A call while one is out runs once more after it. `ifOlderThan`
   * (ms): skip it when a fetch is out (or the cache is still being read, whose fetch follows) or answered that
   * recently; 0 skips only then.
   */
  async refresh(opts: { ifOlderThan?: number } = {}): Promise<void> {
    if (opts.ifOlderThan !== undefined && (this.fetching || this.booting || Date.now() - this.state.fetchedAt < opts.ifOlderThan)) return;
    if (this.fetching) {
      this.again = true;
      return;
    }
    this.fetching = true;
    this.retry.cancel(); // this fetch is the retry; a failure schedules the next
    const epoch = this.epoch;
    try {
      const since = activitySince(localCalendar, Date.now());
      const res = await api<{ hours: ActivityHour[]; latestSeq: number }>(`/api/w/${encodeURIComponent(this.slug)}/activity-counts?since=${since}`);
      // FM-135: an access change came meanwhile: drop this answer; `again` (set by the reset) runs it afresh.
      if (epoch === this.epoch) {
        const next: ActivityState = { hours: res.hours, since, fetchedAt: Date.now(), loaded: true, error: null, stale: false, retrying: false };
        this.retry.reset();
        this.set(next);
        void this.save(next);
      }
    } catch (e) {
      if (epoch === this.epoch) this.handleFetchError(e);
    } finally {
      this.fetching = false;
    }
    if (this.again) {
      this.again = false;
      await this.refresh();
    }
  }

  private handleFetchError(e: unknown): void {
    {
      // Keep what is shown, marked stale. With the connection up (a server error, FM-94) it is retried with backoff;
      // offline, or signed out (the sync client handles that), the connection coming back refetches. Only with nothing
      // to show is it an error.
      const retrying = this.started && canRetry(this.connection.status());
      if (retrying) this.retry.schedule();
      this.set({ ...this.state, stale: true, retrying, error: this.state.loaded ? null : e instanceof Error ? e.message : String(e) });
    }
  }

  private async save({ hours, since, fetchedAt }: ActivityState): Promise<void> {
    if (this.stopped) return;
    try {
      await this.persist()?.saveActivity(this.workspaceId, { hours, since, fetchedAt });
    } catch (e) {
      console.warn('Slate: could not save the activity cache.', e);
    }
  }

  private set(next: ActivityState): void {
    this.state = next;
    for (const fn of this.listeners) fn();
  }
}

const ActivityContext = createContext<ActivityStore | null>(null);

/** Holds the workspace's ActivityStore while mounted. It does nothing until a chart asks (useActivity). */
export function ActivityProvider({ children }: { children: ReactNode }) {
  const { workspace, client } = useSync();
  const [store] = useState(
    () => new ActivityStore(workspace.slug, workspace.id, () => client.persisted, { status: () => client.status, subscribe: client.subscribeStatus }),
  );
  useEffect(() => () => store.stop(), [store]);
  return createElement(ActivityContext.Provider, { value: store }, children);
}

export function useActivityStore(): ActivityStore {
  const store = useContext(ActivityContext);
  if (!store) throw new Error('useActivityStore must be used inside ActivityProvider');
  return store;
}

/**
 * The activity counts, starting the store on first use. Opening the page refetches (unless a fetch is already out:
 * several charts mounting together share one), and so does coming back to the window once the answer is 30 s old.
 * The store itself refetches when the connection comes back after a fetch failed, and retries one that failed online.
 */
export function useActivity(): ActivityState {
  const store = useActivityStore();
  useEffect(() => {
    store.ensureStarted();
    void store.refresh({ ifOlderThan: 0 });
    const onFocus = () => void store.refresh({ ifOlderThan: ACTIVITY_REFETCH_MS });
    addEventListener('focus', onFocus);
    return () => removeEventListener('focus', onFocus);
  }, [store]);
  return useSyncExternalStore(store.subscribe, store.getState);
}
