import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { mergeInbox, type InboxItem } from '../../shared/inbox';
import type { Change } from '../../shared/tx';
import { api } from '../api';
import { useSync, useView } from '../sync/react';
import type { ConfirmedChanges, Replica } from '../sync/replica';
import { unreadItems } from './unread';

/** Window focus refetches only when the last answer is older than this. */
const FOCUS_REFETCH_MS = 30_000;

export interface InboxState {
  items: InboxItem[];
  /** False until the first fetch answers. */
  loaded: boolean;
  /** Set when the first fetch failed; a later success clears it. Later failures keep the items already shown. */
  error: string | null;
}

/**
 * The Inbox's items: fetched from `/api/w/:slug/inbox` (at start, on window focus, when the Inbox page opens, and after a
 * snapshot replaces the replica), then kept current by folding in every batch of changes the replica applies, with the
 * same rule and wording as the server (`mergeInbox`). One per workspace, held by WorkspaceLayout, so the sidebar badge
 * and the page read the same items. Read state is not here: it is the replica's `inboxReads` (see unread.ts).
 */
export class InboxStore {
  state: InboxState = { items: [], loaded: false, error: null };
  /** The newest change the last fetch had seen; live changes at or below it are already in its items. */
  private seenSeq = 0;
  private fetching = false;
  private fetchedAt = 0;
  private again = false;
  /** Changes applied while a fetch is out: folded into its answer (those newer than what it saw). */
  private buffered: Change[] | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly slug: string,
    private readonly meId: string,
    private readonly replica: Replica,
  ) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getState = (): InboxState => this.state;

  /** Starts fetching and following the replica; returns the stop function. */
  start(): () => void {
    const stopChanges = this.replica.onChanges((e) => this.onChanges(e));
    // Coming back to the window refetches, at most every 30 s (live changes keep it current in between).
    const onFocus = () => void this.refresh({ ifOlderThan: FOCUS_REFETCH_MS });
    addEventListener('focus', onFocus);
    void this.refresh();
    return () => {
      stopChanges();
      removeEventListener('focus', onFocus);
    };
  }

  /**
   * Fetches the inbox again. A call while one is out runs once more after it, so the answer is never older than the
   * call. `ifOlderThan` (ms): skip it when a fetch is out or answered that recently.
   */
  async refresh(opts: { ifOlderThan?: number } = {}): Promise<void> {
    if (opts.ifOlderThan !== undefined && (this.fetching || Date.now() - this.fetchedAt < opts.ifOlderThan)) return;
    if (this.fetching) {
      this.again = true;
      return;
    }
    this.fetching = true;
    this.buffered = [];
    try {
      const res = await api<{ items: InboxItem[]; latestSeq: number }>(`/api/w/${encodeURIComponent(this.slug)}/inbox`);
      // Confirmed state, not the optimistic view: summaries must read as the server's would.
      const items = mergeInbox(this.replica.confirmedStore, res.items, this.buffered, this.meId, res.latestSeq, this.replica.seesAll);
      this.seenSeq = res.latestSeq;
      this.fetchedAt = Date.now();
      this.set({ items, loaded: true, error: null });
    } catch (e) {
      // Offline, or signed out (the sync client handles that): keep what is shown. Only a first failure is reported.
      if (!this.state.loaded) this.set({ ...this.state, error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.fetching = false;
      this.buffered = null;
    }
    if (this.again) {
      this.again = false;
      await this.refresh();
    }
  }

  private onChanges(e: ConfirmedChanges | null): void {
    if (e === null) {
      void this.refresh(); // a snapshot replaced the replica: the changes in between were never seen
      return;
    }
    this.buffered?.push(...e.changes);
    // Until a fetch has answered there is nothing to merge into: an empty list would count only the changes that
    // happened to arrive (a reload's catch-up), not what the server holds. The buffer folds them into the answer.
    if (!this.state.loaded) return;
    const items = mergeInbox(e.store, this.state.items, e.changes, this.meId, this.seenSeq, this.replica.seesAll);
    if (items !== this.state.items) this.set({ ...this.state, items });
  }

  private set(next: InboxState): void {
    this.state = next;
    for (const fn of this.listeners) fn();
  }
}

const InboxContext = createContext<InboxStore | null>(null);

/** Holds the workspace's InboxStore while mounted. */
export function InboxProvider({ children }: { children: ReactNode }) {
  const { replica, me, workspace } = useSync();
  const [store] = useState(() => new InboxStore(workspace.slug, me.user.id, replica));
  useEffect(() => store.start(), [store]);
  return createElement(InboxContext.Provider, { value: store }, children);
}

export function useInboxStore(): InboxStore {
  const store = useContext(InboxContext);
  if (!store) throw new Error('useInboxStore must be used inside InboxProvider');
  return store;
}

/** The items, newest change first, and whether they have loaded. */
export function useInbox(): InboxState {
  const store = useInboxStore();
  return useSyncExternalStore(store.subscribe, store.getState);
}

/** How many items are unread, live: new changes and read markers (from any tab or device) both update it. */
export function useUnreadCount(): number {
  const { me } = useSync();
  const { items } = useInbox();
  return useView((s) => unreadItems(s, me.user.id, items).length, [items, me.user.id]);
}
