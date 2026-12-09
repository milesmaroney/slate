import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { historyHorizon, mergeEvents, pruneEvents, toHistoryEvent, type HistoryEvent, type HistoryPage } from '../../shared/insights/history';
import { buildTimelines, type IssueTimeline } from '../../shared/insights/timeline';
import type { MemoryStore } from '../../shared/memory-store';
import { api } from '../api';
import type { ConnectionStatus } from '../sync/client';
import type { Persist } from '../sync/persist';
import { useSync } from '../sync/react';
import type { ConfirmedChanges, Replica } from '../sync/replica';
import { canRetry, Retry, type StoreConnection } from './retry';

/** What is saved: every qualifying event with seq ≤ `seq` is in `events` (FM-83), from `since` on. */
export interface HistoryCache {
  since: number;
  seq: number;
  events: HistoryEvent[];
}

export interface HistoryState {
  events: HistoryEvent[];
  /** Complete up to here (FM-83). */
  seq: number;
  /** A cache was read or a fetch answered. */
  loaded: boolean;
  /** The last fetch failed (cleared when one answers). With `seq` behind the replica, charts say they need a connection (FM-84). */
  error: string | null;
  /** The last fetch failed while the connection was up and is being retried (FM-94): charts say so instead. */
  retrying: boolean;
  /** Bumped on every change to `events`. */
  version: number;
}

const SAVE_DELAY_MS = 2000;
/**
 * Tables whose changes alter a chart: issue rows, and statuses (a recategorised status moves its issues, FM-74).
 * Changes to any other table (comments, views, inbox reads) leave the timelines, and so every chart, as they were.
 */
const CHART_TABLES: ReadonlySet<string> = new Set(['issues', 'statuses']);

/** Events per history request: the server's maximum, so a first fetch of a busy year takes few round trips. */
const PAGE_LIMIT = 5000;

/** The sync client's connection, so a failed or partial history is fetched again once it is back online. */
export type HistoryConnection = StoreConnection;

/**
 * Issue history for charts (spec §2.3), one per workspace. Starts on first use: reads the IndexedDB cache, follows the
 * replica's confirmed changes, then fetches what the cache lacks. Live changes extend it only when they follow on from
 * what it holds; a batch that doesn't (a gap) fetches what is missing, and so does coming back online (FM-83). A fetch
 * that fails while the connection is up is retried with backoff (FM-94).
 * `stop()` can be undone by `ensureStarted()`, so React StrictMode's simulated unmount doesn't leave it stopped.
 */
export class HistoryStore {
  state: HistoryState = { events: [], seq: 0, loaded: false, error: null, retrying: false, version: 0 };
  private since = 0;
  private started = false;
  private booted = false;
  /** Boot has read the cache: from here on a gap or a reconnect fetches (before, boot's own fetch covers them). */
  private ready = false;
  private stopped = false;
  private fetching = false;
  private again = false;
  private readonly retry = new Retry(() => this.onRetry());
  /** A retry came due while no chart was showing: the next one to subscribe fetches. */
  private retryWhenWatched = false;
  private stopChanges: (() => void) | null = null;
  private stopStatus: (() => void) | null = null;
  private lastStatus: ConnectionStatus | null = null;
  private saveTimer: number | undefined;
  private memo: { seq: number; version: number; store: MemoryStore; value: Map<string, IssueTimeline> } | null = null;
  /**
   * For the memo: every confirmed batch up to `seenSeq` was seen here, and none after `issuesSeq` touched an issue or
   * a status (CHART_TABLES).
   * When batches went unseen (stopped, a snapshot reset), both start again at the replica's seq: any change up to
   * there may have touched one, and only a memo built at or after it is reused.
   */
  private seenSeq = 0;
  private issuesSeq = 0;
  private readonly listeners = new Set<() => void>();
  /** Bumped by `resetForAccess`: a fetch begun before it must not merge its (possibly now-hidden) events. */
  private epoch = 0;

  constructor(
    private readonly slug: string,
    private readonly workspaceId: string,
    private readonly replica: Replica,
    private readonly persist: () => Persist | null,
    private readonly connection: HistoryConnection,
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

  getState = (): HistoryState => this.state;

  ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    // Batches confirmed while stopped were never seen.
    this.seenSeq = this.issuesSeq = this.replica.seq;
    // Follow first, then read and fetch: nothing that lands meanwhile is missed.
    this.stopChanges = this.replica.onChanges((e) => this.onChanges(e));
    this.lastStatus = this.connection.status();
    this.stopStatus = this.connection.subscribe(() => this.onStatus());
    if (!this.booted) {
      this.booted = true;
      void this.boot();
    } else if (this.ready) {
      void this.refresh(); // restarted after a stop: changes in between were never seen here
    }
  }

  /** Stops following and saving; `ensureStarted()` resumes (StrictMode runs a cleanup and setup on mount). */
  stop(): void {
    this.started = false;
    this.stopped = true;
    this.stopChanges?.();
    this.stopChanges = null;
    this.stopStatus?.();
    this.stopStatus = null;
    this.retry.reset();
    this.retryWhenWatched = false;
    window.clearTimeout(this.saveTimer);
  }

  /**
   * Timelines over the confirmed store at `seq`, memoised until the history changes or a confirmed batch touches an
   * issue or a status: batches that change only other tables reuse them (the same Map), so the charts on a page, which
   * recompute when it changes, don't rebuild on every change. The memo is reused past its seq only when every batch up to `seq` was seen here
   * (none touching an issue), whatever order the replica's listeners run in.
   */
  timelines(store: MemoryStore, seq: number): Map<string, IssueTimeline> {
    const m = this.memo;
    if (m && m.version === this.state.version && m.store === store) {
      if (m.seq === seq) return m.value;
      if (seq > m.seq && this.seenSeq >= seq && this.issuesSeq <= m.seq) {
        m.seq = seq;
        return m.value;
      }
    }
    const value = buildTimelines(store.find('issues'), this.state.events, seq);
    this.memo = { seq, version: this.state.version, store, value };
    return value;
  }

  /**
   * FM-135: what this person can see changed. Forget every event held (the server's history is filtered for them now)
   * and fetch again from nothing; a fetch already out is discarded and run once more. The persisted cache is dropped by
   * the sync client before this is called.
   */
  resetForAccess(): void {
    this.epoch++;
    window.clearTimeout(this.saveTimer);
    this.memo = null;
    this.retry.reset();
    this.since = historyHorizon(Date.now());
    this.set({ events: [], seq: 0, loaded: false, error: null, retrying: false, version: this.state.version + 1 });
    if (!this.ready) return; // boot hasn't read the cache (now gone); its own fetch follows
    if (this.fetching) this.again = true;
    else void this.refresh();
  }

  private async boot(): Promise<void> {
    const horizon = historyHorizon(Date.now());
    let cached: HistoryCache | undefined;
    const epoch = this.epoch;
    try {
      cached = await this.persist()?.loadHistory(this.workspaceId);
    } catch (e) {
      console.warn('Slate: could not read the history cache.', e);
    }
    if (epoch !== this.epoch) cached = undefined; // read before an access reset (FM-135): not to be used
    if (cached && cached.since <= horizon && Array.isArray(cached.events)) {
      this.since = cached.since;
      this.set({ ...this.state, events: mergeEvents(cached.events.filter((e) => e.ts >= horizon), this.state.events), seq: Math.max(this.state.seq, cached.seq), loaded: true });
    } else {
      this.since = horizon;
      // Live events folded before boot can't count as complete without the server's history before them.
      this.set({ ...this.state, seq: 0 });
    }
    this.ready = true;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.fetching) {
      this.again = true;
      return;
    }
    this.fetching = true;
    this.retry.cancel(); // this fetch is the retry; a failure schedules the next
    const epoch = this.epoch;
    try {
      let after = this.state.seq;
      for (;;) {
        const q = new URLSearchParams({ since: String(this.since), after: String(after), limit: String(PAGE_LIMIT) });
        const page = await api<HistoryPage>(`/api/w/${encodeURIComponent(this.slug)}/history?${q}`);
        if (epoch !== this.epoch) break; // FM-135: an access change came meanwhile; `again` (set by the reset) runs it afresh
        const seq = page.next ?? Math.max(page.latestSeq, after);
        this.set({ ...this.state, events: mergeEvents(this.state.events, page.events), seq: Math.max(this.state.seq, seq), loaded: page.next === null ? true : this.state.loaded, error: null, retrying: false });
        if (page.next === null) break;
        after = page.next;
      }
      if (epoch === this.epoch) {
        this.retry.reset();
        this.scheduleSave();
      }
    } catch (e) {
      // With the connection up (a server error) it is retried with backoff; offline, the reconnect refetches (FM-94).
      // FM-135: failed under the old scope: nothing to report; `again` (set by the reset) runs afresh.
      if (epoch === this.epoch) {
        const retrying = this.started && canRetry(this.connection.status());
        if (retrying) this.retry.schedule();
        this.set({ ...this.state, error: e instanceof Error ? e.message : String(e), retrying });
      }
    } finally {
      this.fetching = false;
    }
    if (this.again) {
      this.again = false;
      await this.refresh();
    }
  }

  /**
   * Back online: fetch what a failed or interrupted fetch missed (the request is cheap when nothing is). Offline, signed
   * out or paused, a pending retry is dropped and the charts say they need a connection (FM-94).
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
    if (this.ready && status === 'online' && was !== 'online') void this.refresh();
  }

  private onRetry(): void {
    if (!this.started) return;
    if (this.listeners.size === 0) this.retryWhenWatched = true;
    else void this.refresh();
  }

  private onChanges(e: ConfirmedChanges | null): void {
    if (e === null) {
      this.seenSeq = this.issuesSeq = this.replica.seq;
      // A snapshot replaced the replica: changes in between were never seen here. Before boot has read the cache,
      // boot's own fetch covers them (FM-83).
      if (this.ready) void this.refresh();
      return;
    }
    if (e.changes.length === 0) return;
    const newest = e.changes[e.changes.length - 1].seq;
    // A batch that doesn't follow on from what was seen may hide an issue change in between.
    if (e.changes[0].seq > this.seenSeq + 1 || e.changes.some((c) => CHART_TABLES.has(c.entityType))) this.issuesSeq = newest;
    this.seenSeq = Math.max(this.seenSeq, newest);
    const add = e.changes.map(toHistoryEvent).filter((x): x is HistoryEvent => x !== null);
    const first = e.changes[0].seq;
    const last = e.changes[e.changes.length - 1].seq;
    // FM-83: only a batch that follows on from what is held extends `seq`; the events are kept either way, and a gap
    // fetches what is missing (a failed fetch, or a cache older than the replica). `refresh` coalesces while one is out.
    const gap = first > this.state.seq + 1;
    const seq = gap ? this.state.seq : Math.max(this.state.seq, last);
    if (gap && this.ready) void this.refresh();
    if (add.length === 0 && seq === this.state.seq) return;
    this.set({ ...this.state, events: add.length ? mergeEvents(this.state.events, add) : this.state.events, seq });
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.stopped) return; // a fetch that answers after the workspace closed must not write
    window.clearTimeout(this.saveTimer);
    const epoch = this.epoch;
    this.saveTimer = window.setTimeout(() => {
      if (epoch === this.epoch) void this.save(); // FM-135: a save scheduled before an access reset writes nothing
    }, SAVE_DELAY_MS);
  }

  private async save(): Promise<void> {
    const persist = this.persist();
    if (!persist) return;
    const issueIds = new Set(this.replica.confirmedStore.find('issues').map((i) => i.id));
    const events = pruneEvents(this.state.events, { since: historyHorizon(Date.now()), issueIds, maxSeq: this.replica.seq });
    try {
      await persist.saveHistory(this.workspaceId, { since: this.since, seq: this.state.seq, events });
    } catch (e) {
      console.warn('Slate: could not save the history cache.', e);
    }
  }

  private set(next: Omit<HistoryState, 'version'> & { version?: number }): void {
    const changed = next.events !== this.state.events;
    this.state = { ...next, version: changed ? this.state.version + 1 : this.state.version };
    for (const fn of this.listeners) fn();
  }
}

const HistoryContext = createContext<HistoryStore | null>(null);

/** Holds the workspace's HistoryStore while mounted. It does nothing until a chart asks (useHistory). */
export function HistoryProvider({ children }: { children: ReactNode }) {
  const { replica, workspace, client } = useSync();
  const [store] = useState(
    () => new HistoryStore(workspace.slug, workspace.id, replica, () => client.persisted, { status: () => client.status, subscribe: client.subscribeStatus }),
  );
  useEffect(() => () => store.stop(), [store]);
  useEffect(() => client.subscribeAccessReset(() => store.resetForAccess()), [store, client]);
  return createElement(HistoryContext.Provider, { value: store }, children);
}

export function useHistoryStore(): HistoryStore {
  const store = useContext(HistoryContext);
  if (!store) throw new Error('useHistoryStore must be used inside HistoryProvider');
  return store;
}

/** The history, starting the store on first use. */
export function useHistory(): HistoryState {
  const store = useHistoryStore();
  useEffect(() => store.ensureStarted(), [store]);
  return useSyncExternalStore(store.subscribe, store.getState);
}
