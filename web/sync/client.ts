import type { MutationArgs, MutationName } from '../../shared/mutators';
import type { ClientMessage, ServerMessage } from '../../shared/protocol';
import type { Snapshot, WorkspaceInfo } from '../../shared/schema';
import { ApiError, forgetMe } from '../api';
import { reloadForSchema, reloadedFor, staleBundleAction } from './bundle';
import type { Persist } from './persist';
import { isCompleteReplica, type PendingMutation, type Replica } from './replica';
import { clearSignOutPending, signOutPendingFor } from './signout-intent';
import { claimTab, holdsTab, whenTabGone, type TabIdentity } from './tabs';

/** 'paused': stop() was called (sign-out in progress or unmounting); nothing is sent until resume(). */
export type ConnectionStatus = 'connecting' | 'online' | 'offline' | 'paused' | 'signed_out';

export interface SyncClientOptions {
  slug: string;
  workspaceId: string;
  /** The signed-in user: a pending sign-out (FM-105) is acted on only when its mark names this user. */
  userId: string;
  replica: Replica;
  persist: Persist | null;
  onRejected(message: string): void;
  onSignedOut(): void;
  /**
   * The server's schema is newer than this bundle and unsent edits are pending (or a reload already failed to fetch a
   * newer bundle): ask the person to reload. `reload` does it. The tab keeps working on the new snapshot meanwhile.
   */
  onStaleBundle(reload: () => void): void;
  /** FM-116: the person lost this workspace (removed, left or deleted). Its local data is already gone; the app moves them elsewhere. */
  onRemoved(): void;
  /** The workspace was renamed. */
  onWorkspace(info: WorkspaceInfo): void;
  /**
   * FM-135: the server says what this person can see changed (`reset` reason `access`). Called once, before the
   * snapshot is refetched: drop anything cached that may hold events of a project that is now hidden.
   */
  onAccessReset?: () => Promise<void>;
}

/** A resync's snapshot fetch that hasn't answered by then fails, so the socket is dropped and backoff retries (FM-106). */
const RESYNC_SNAPSHOT_TIMEOUT_MS = 30_000;

export class SyncClient {
  status: ConnectionStatus = 'connecting';

  private socket: WebSocket | null = null;
  private attempts = 0;
  private stopped = false;
  /** FM-104: dispose() ended this client for good (the workspace unmounted); resume() does nothing. */
  private disposed = false;
  /** FM-103: bumped by stop(). Async work captures it and does nothing if it changed (stop, even with a resume since). */
  private generation = 0;
  /** FM-106: the replica is known to have drifted and the snapshot refetch hasn't loaded yet; nothing is saved meanwhile. */
  private needsResync = false;
  /**
   * The generation whose resync is in flight, or null. Only one resync per generation: a stop (even with a resume
   * since) frees the slot, so the new connection's ready or reset isn't swallowed by a stale fetch that will do nothing.
   */
  private resyncGen: number | null = null;
  /** FM-116: the person lost this workspace; the client is stopped for good and writes nothing to the persisted data. */
  private removed = false;
  private forgotten = false; // set only by forget(): persisted data is (being) destroyed, never write to it again
  private signedOut = false;
  /** FM-64: the last session check couldn't reach the server at all; show Offline even if navigator.onLine says otherwise. */
  private unreachable = false;
  private tab: TabIdentity | null = null;
  private retryTimer: number | undefined;
  private saveTimer: number | undefined;
  private adoptTimer: number | undefined;
  private channel: BroadcastChannel | null = null;
  private readonly statusListeners = new Set<() => void>();
  private readonly accessResetListeners = new Set<() => void>();

  constructor(private readonly o: SyncClientOptions) {
    o.replica.onDropped = (dropped) => {
      for (const d of dropped) {
        void this.persist?.deletePending(d.mid);
        o.onRejected(d.message);
      }
    };
  }

  /** Null once the persisted data has been (or is being) destroyed. */
  private get persist(): Persist | null {
    return this.forgotten || this.removed ? null : this.o.persist;
  }

  /** The persisted store for data that rides along with the replica (the history cache); null once forgotten. */
  get persisted(): Persist | null {
    return this.persist;
  }

  subscribeStatus = (fn: () => void): (() => void) => {
    this.statusListeners.add(fn);
    return () => {
      this.statusListeners.delete(fn);
    };
  };

  async start(): Promise<void> {
    const { replica, workspaceId } = this.o;
    const persist = this.persist;
    const gen = this.generation;
    const tab = await claimTab();
    if (this.stopped || gen !== this.generation) return tab.release(); // StrictMode can stop us mid-start
    this.tab = tab;
    const cached = await persist?.loadReplica(workspaceId);
    if (cached && isCompleteReplica(cached.rows)) replica.load(cached);
    else if (!(await this.fetchSnapshot())) return; // lost the workspace (FM-116)
    if (persist) replica.restore(await persist.loadPending(workspaceId, this.tab.tabId));
    if (this.checkBundle() || gen !== this.generation) return;
    await this.run();
  }

  /** Watches sibling tabs and the network, then connects. Shared by start() and resume(). */
  private async run(): Promise<void> {
    const gen = this.generation;
    await this.adoptOrphans();
    if (this.stopped || gen !== this.generation) return;
    this.channel = new BroadcastChannel('slate-tabs');
    this.channel.onmessage = () => void this.adoptOrphans();
    this.adoptTimer = window.setInterval(() => void this.adoptOrphans(), 5000);
    addEventListener('online', this.onOnline);
    addEventListener('offline', this.onOffline);
    addEventListener('pagehide', this.onPageHide);
    addEventListener('pageshow', this.onPageShow);
    this.connect();
  }

  /**
   * Undoes stop(): re-claims a tab lock and reconnects, keeping the in-memory replica and its unsent queue
   * (anything mutated while paused is sent once the server says ready). Used when sign-out fails.
   */
  async resume(): Promise<void> {
    if (this.disposed || this.removed || !this.stopped || this.forgotten || this.signedOut) return;
    this.stopped = false;
    this.attempts = 0;
    this.setStatus('connecting');
    const gen = this.generation;
    const tab = await claimTab();
    if (this.stopped || gen !== this.generation) return tab.release(); // stopped again while we waited: that stop owns the state
    const old = this.tab;
    this.tab = tab;
    if (old && old.tabId !== tab.tabId) {
      // Someone else holds our old id now; keep our queue under the id we own.
      for (const pending of this.o.replica.pending) void this.persist?.putPending(this.o.workspaceId, tab.tabId, pending);
    }
    await this.run();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    // A stopped client sends nothing, so it must never claim to be online.
    if (this.status !== 'signed_out') this.setStatus('paused');
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.adoptTimer);
    if (this.saveTimer !== undefined) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      this.saveNow();
    }
    removeEventListener('online', this.onOnline);
    removeEventListener('offline', this.onOffline);
    removeEventListener('pagehide', this.onPageHide);
    removeEventListener('pageshow', this.onPageShow);
    this.channel?.close();
    this.channel = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, 'stop');
    this.tab?.release();
  }

  /** The workspace unmounted: stop for good. Unlike stop(), a later resume() (a sign-out that failed after we left) does nothing. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /** Explicit sign-out: stops syncing and deletes everything persisted for this user (waits at most ~2 s, see Persist.destroy). */
  async forget(): Promise<void> {
    this.forgotten = true;
    this.stop();
    await this.destroyPersisted();
  }

  /**
   * Applies locally at once (throws MutationError if invalid), persists, and sends when online. FM-105: an edit after
   * "Couldn't sign out" means the person chose to keep working here, so it clears this user's pending sign-out: the
   * edit must not be wiped if the session later turns out to have ended.
   */
  mutate<N extends MutationName>(name: N, args: MutationArgs<N>): void {
    const pending = this.o.replica.add({ name, args });
    if (signOutPendingFor() === this.o.userId) clearSignOutPending();
    void this.persist?.putPending(this.o.workspaceId, this.tab!.tabId, pending);
    if (this.status === 'online') this.sendMutation(pending);
  }

  private connect(): void {
    window.clearTimeout(this.retryTimer);
    if (this.stopped || this.socket) return; // FM-103: one socket at a time
    if (!navigator.onLine) {
      this.setStatus('offline');
      return;
    }
    this.setStatus(this.unreachable ? 'offline' : 'connecting');
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${location.host}/api/w/${encodeURIComponent(this.o.slug)}/sync`);
    this.socket = socket;
    // Handlers ignore a socket that is no longer ours (replaced after a reconnect race, or stopped), so an orphan
    // can never deliver messages twice or say hello on behalf of the current one.
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.send({ t: 'hello', seq: this.o.replica.seq, schemaVersion: this.o.replica.schemaVersion });
    };
    socket.onmessage = (e) => {
      if (this.socket !== socket) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(e.data as string) as ServerMessage;
      } catch {
        console.warn('Slate sync: ignoring an unreadable message.');
        return;
      }
      this.handle(message).catch((err) => console.warn('Slate sync: failed to handle a message.', err));
    };
    socket.onclose = (e) => {
      if (this.socket !== socket) return;
      this.socket = null;
      // 4403: the person lost the workspace. No session check, no reconnect (FM-116).
      if (e.code === 4403) {
        void this.lostAccess();
        return;
      }
      // 4401 means the server thinks the session ended, but the socket's expiry was fixed when it connected while
      // the D1 session slides, so a long-lived socket can get 4401 with a still-valid session. An upgrade refused
      // for auth surfaces as 1006. Either way, ask the server whether we're still signed in before giving up.
      const gen = this.generation;
      void this.sessionValid().then(async (session) => {
        // While we asked, 'online' (or resume) may already have opened a new socket, or we were stopped (even if
        // resumed since: that generation's work is not ours to continue, FM-103).
        if (gen !== this.generation || this.stopped || this.socket !== null) return;
        // A tab that wasn't connected when it lost the workspace sees a refused upgrade (1006), never a 4403.
        if (session === 'no_workspace') {
          await this.lostAccess();
          return;
        }
        this.unreachable = session === 'unreachable';
        if (session === 'ended') void this.signOut();
        else this.scheduleReconnect();
      });
    };
  }

  private async handle(message: ServerMessage): Promise<void> {
    const { replica } = this.o;
    const persist = this.persist;
    switch (message.t) {
      case 'changes': {
        const result = replica.applyChanges(message.changes);
        if (result === 'gap') {
          this.socket?.close(4000, 'gap'); // reconnect; hello catches up from our seq
          return;
        }
        if (result === 'diverged') this.needsResync = true; // before any save below, so a drifted copy is never persisted
        for (const c of message.changes) if (c.mid) void persist?.deletePending(c.mid);
        this.scheduleSave();
        if (result === 'diverged') {
          // FM-106: a change named a row we don't have, so our copy has drifted. Reload it as a reset does.
          console.warn("Slate sync: a change named a row this tab doesn't have; reloading the workspace", replica.divergence);
          await this.resync();
        }
        return;
      }
      case 'ready':
        // FM-105: the session is confirmed valid, so a sign-out this user left unresolved didn't happen.
        if (signOutPendingFor() === this.o.userId) clearSignOutPending();
        // FM-106: a refetch after divergence failed. The server has nothing to catch us up on (our seq is current) and
        // won't send a reset, so refetch now; its hello brings the next ready, which goes online as normal.
        if (this.needsResync) {
          await this.resync();
          return;
        }
        this.attempts = 0;
        this.unreachable = false;
        this.setStatus('online');
        for (const pending of replica.pending) this.sendMutation(pending);
        return;
      case 'ack':
        replica.ack(message.mid);
        void persist?.deletePending(message.mid);
        return;
      case 'reject':
        replica.reject(message.mid, message.message);
        void persist?.deletePending(message.mid);
        return;
      case 'reset':
        if (message.reason === 'access' && !(await this.dropForAccess())) return;
        await this.resync();
        return;
      case 'workspace':
        this.o.onWorkspace(message.workspace);
        return;
      case 'error':
        console.warn('Slate sync error:', message.message);
        return;
    }
  }

  /** In-memory stores of data derived from the workspace (history, activity) subscribe here to clear on `reset` `access`. */
  subscribeAccessReset = (fn: () => void): (() => void) => {
    this.accessResetListeners.add(fn);
    return () => void this.accessResetListeners.delete(fn);
  };

  /**
   * FM-135: the caches may hold a now-hidden project's events. Clear the in-memory ones first (cancelling their pending
   * saves, so none lands after the drop), then drop the persisted ones. False if the client was stopped meanwhile: the
   * reset is then not followed (FM-103).
   */
  private async dropForAccess(): Promise<boolean> {
    const gen = this.generation;
    for (const fn of [...this.accessResetListeners]) {
      try {
        fn();
      } catch (e) {
        console.warn('Slate: could not clear an insights cache after an access change.', e);
      }
    }
    try {
      await this.o.onAccessReset?.();
    } catch (e) {
      console.warn('Slate: could not drop the insights caches after an access change.', e);
    }
    return gen === this.generation;
  }

  /**
   * A reset, or a diverged replica (FM-106): fetch a fresh snapshot, then say hello again. Pending edits are rebased
   * (FM-17). Only one runs at a time per generation; work begun before a stop does nothing after it (FM-103). The
   * snapshot fetch gives up after 30 s and fails like any other non-401 error.
   */
  private async resync(): Promise<void> {
    const gen = this.generation;
    if (this.resyncGen === gen) return;
    this.resyncGen = gen;
    try {
      const { replica } = this.o;
      try {
        if (!(await this.fetchSnapshot(gen))) return;
      } catch (e) {
        // Without a fresh snapshot we can't say hello again. Signed out, or drop the socket so backoff retries. A
        // diverged tab stays marked (needsResync), so the next connection's ready retries instead of going online.
        if (gen !== this.generation) return;
        if (e instanceof ApiError && e.status === 401) await this.signOut();
        else this.socket?.close(4000, 'reset_failed');
        return;
      }
      if (this.checkBundle()) return;
      this.send({ t: 'hello', seq: replica.seq, schemaVersion: replica.schemaVersion });
    } finally {
      if (this.resyncGen === gen) this.resyncGen = null;
    }
  }

  /**
   * Loads a fresh snapshot. With `gen` (a resync), returns false (loading and saving nothing) if the client was stopped
   * meanwhile, and gives up after 30 s (the fetch rejects with a TimeoutError).
   */
  private async fetchSnapshot(gen?: number): Promise<boolean> {
    const stale = () => gen !== undefined && gen !== this.generation;
    const signal = gen === undefined ? undefined : AbortSignal.timeout(RESYNC_SNAPSHOT_TIMEOUT_MS);
    const res = await fetch(`/api/w/${encodeURIComponent(this.o.slug)}/snapshot`, { credentials: 'same-origin', signal });
    if (stale()) return false;
    if (res.status === 401) {
      await this.signOut();
      throw new ApiError(401, 'unauthorized', 'Sign in to continue.');
    }
    if (res.status === 404) {
      await this.lostAccess();
      return false;
    }
    if (!res.ok) throw new ApiError(res.status, 'snapshot_failed', "Couldn't load your workspace. Try reloading.");
    const snapshot = (await res.json()) as Snapshot;
    if (stale()) return false;
    this.o.replica.load(snapshot);
    this.needsResync = false; // a fresh snapshot heals the drift, so it may be saved
    this.scheduleSave();
    return true;
  }

  /**
   * FM-36: after a deploy that adds tables, a reset (or a cached replica from a newer tab) brings a schema newer than
   * this bundle. With nothing unsent, reload to pick up the new bundle; otherwise ask, and keep working on the new
   * snapshot (the store ignores tables it doesn't know). Returns true when a reload is under way.
   */
  private checkBundle(): boolean {
    const { replica } = this.o;
    const action = staleBundleAction({ serverVersion: replica.schemaVersion, hasPending: replica.pending.length > 0, reloadedFor: reloadedFor() });
    if (action === 'reload') {
      this.stop();
      reloadForSchema(replica.schemaVersion);
      return true;
    }
    if (action === 'prompt') this.o.onStaleBundle(() => reloadForSchema(replica.schemaVersion));
    return false;
  }

  /** FM-19: adopt the unsent queue of any tab whose lock is free (that tab is gone). */
  private async adoptOrphans(): Promise<void> {
    const { workspaceId, replica } = this.o;
    const persist = this.persist;
    if (!persist || !this.tab || this.stopped) return;
    const mine = this.tab.tabId;
    for (const tabId of await persist.pendingTabs(workspaceId)) {
      if (tabId === mine) continue;
      let adopted: PendingMutation[] = [];
      const gone = await whenTabGone(tabId, async () => {
        adopted = await persist.reassign(workspaceId, tabId, mine);
      });
      if (!gone || adopted.length === 0) continue;
      replica.restore(adopted);
      if (this.status === 'online') for (const pending of adopted) this.sendMutation(pending);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.setStatus(navigator.onLine && !this.unreachable ? 'connecting' : 'offline');
    const delay = Math.min(10_000, 500 * 2 ** this.attempts++);
    const gen = this.generation;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => {
      if (gen === this.generation) this.connect();
    }, delay);
  }

  private scheduleSave(): void {
    if (!this.persist || this.needsResync) return;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = undefined;
      this.saveNow();
    }, 300);
  }

  /** Never persists a replica known to have drifted (FM-106): a reload would resume from it and never heal. */
  private saveNow(): void {
    if (this.needsResync) return;
    void this.persist?.saveReplica(this.o.workspaceId, this.o.replica.confirmedState());
  }

  /**
   * After a socket closed: has the server ended our session? 'unreachable' is network trouble, not a signed-out
   * session (FM-64: the browser may still claim to be online, e.g. a captive portal or a dead connection).
   */
  private async sessionValid(): Promise<'valid' | 'ended' | 'unreachable' | 'no_workspace'> {
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin' });
      if (res.status === 401) return 'ended';
      // Signed in, but the workspace isn't ours any more (FM-116). Only Slate's own answer counts; anything else is just "valid".
      if (res.status === 200) {
        const body = (await res.json().catch(() => null)) as { workspaces?: { id?: unknown }[] } | null;
        if (Array.isArray(body?.workspaces) && !body.workspaces.some((w) => w.id === this.o.workspaceId)) return 'no_workspace';
      }
      return 'valid';
    } catch {
      return 'unreachable';
    }
  }

  /**
   * The server ended our session (4401, or 401 from /api/me or the snapshot). Stop syncing and tell the UI, but
   * keep the stored cache and unsent queue on disk: they're this user's own data and are picked up again after
   * they sign back in. Only an explicit forget() (the user clicked Sign out) deletes them, and so does this path when
   * the user asked to sign out on this device, never learned whether it worked and made no edit since (FM-105: the
   * mark names them; mutate() clears it).
   */
  private async signOut(): Promise<void> {
    if (this.signedOut) return;
    this.signedOut = true;
    forgetMe(); // offline, this account must not open again (FM-64)
    this.setStatus('signed_out'); // first, so the stop below never shows Paused
    if (signOutPendingFor() === this.o.userId) {
      await this.forget(); // stops, then deletes the cache and queue (bounded, see Persist.destroy)
      clearSignOutPending();
    } else {
      this.stop(); // the cache and queue stay for this user's next sign-in
    }
    this.o.onSignedOut();
  }

  /**
   * FM-116: removed, left or deleted (a 4403 close, or a 404 snapshot). Stop for good, delete this workspace's replica,
   * history, activity and unsent edits, then tell the app. Other workspaces' data stays.
   */
  private async lostAccess(): Promise<void> {
    if (this.removed) return;
    this.removed = true;
    this.stop();
    try {
      await this.o.persist?.forgetWorkspace(this.o.workspaceId);
    } catch (e) {
      console.warn('Slate: could not delete the stored workspace data.', e);
    }
    this.o.onRemoved();
  }

  private async destroyPersisted(): Promise<void> {
    try {
      await this.o.persist?.destroy();
    } catch (e) {
      console.warn('Slate: could not delete the stored workspace data.', e);
    }
  }

  /**
   * Swaps the socket for a fresh one, so the server reads who we are again: the socket's actor is fixed when it
   * connects, and a renamed profile should sign the next edit with the new name. Unsent edits go again after `ready`
   * (the server drops repeats by mid). Without a socket there is nothing to do: the next connect reads the new name.
   */
  reconnect(): void {
    const socket = this.socket;
    if (this.stopped || !socket) return;
    this.socket = null;
    socket.close(4000, 'reconnect');
    window.clearTimeout(this.retryTimer);
    this.attempts = 0;
    this.connect();
  }

  private onOnline = (): void => {
    window.clearTimeout(this.retryTimer);
    this.attempts = 0;
    this.unreachable = false; // the network changed: try again as Connecting…
    if (!this.socket) this.connect();
  };

  private onOffline = (): void => {
    window.clearTimeout(this.retryTimer);
    const socket = this.socket;
    this.socket = null;
    socket?.close(4000, 'offline');
    this.setStatus('offline');
  };

  /**
   * FM-18/FM-19: the tab lock is deliberately NOT released here. The browser drops it when the document is
   * destroyed, so a reloading tab's own queue stays its own; siblings' attempts only succeed for truly gone tabs.
   * 'closed' is just a hint to look sooner than the 5 s poll.
   */
  private onPageHide = (): void => {
    this.channel?.postMessage('closed');
  };

  /** Restored from the back/forward cache: make sure we still own a tab lock, re-claiming one if not. */
  private onPageShow = (e: PageTransitionEvent): void => {
    if (e.persisted) void this.reclaimTab().catch((err) => console.warn('Slate: could not re-claim the tab lock.', err));
  };

  private async reclaimTab(): Promise<void> {
    const old = this.tab;
    const gen = this.generation;
    if (!old || this.stopped || (await holdsTab(old.tabId))) return;
    const fresh = await claimTab();
    // Stopped, or stopped and resumed (resume claimed its own tab): this claim is not ours to keep (FM-103).
    if (this.stopped || gen !== this.generation) return fresh.release();
    this.tab = fresh;
    if (fresh.tabId !== old.tabId) {
      // The old id is owned by another document now (a duplicated tab). Move our unsent queue under the new id.
      for (const pending of this.o.replica.pending) void this.persist?.putPending(this.o.workspaceId, fresh.tabId, pending);
    }
    await this.adoptOrphans();
  }

  private sendMutation(pending: PendingMutation): void {
    if (this.send({ t: 'mutate', mid: pending.mid, name: pending.name, args: pending.args })) {
      this.o.replica.markSent(pending.mid); // from here the server may have applied it (FM-14)
    }
  }

  private send(message: ClientMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const fn of this.statusListeners) fn();
  }
}
