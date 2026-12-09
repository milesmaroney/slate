import { deleteDB, openDB, type IDBPDatabase } from 'idb';
import type { ActivityCache } from '../insights/activity-store';
import type { HistoryCache } from '../insights/history-store';
import type { PendingMutation, ReplicaState } from './replica';

interface StoredPending extends PendingMutation {
  workspaceId: string;
  tabId: string;
}

const DESTROY_WAIT_MS = 2000;

function strip({ workspaceId: _w, tabId: _t, ...pending }: StoredPending): PendingMutation {
  return pending;
}

export class Persist {
  constructor(
    private readonly db: IDBPDatabase,
    private readonly name: string,
  ) {}

  loadReplica(workspaceId: string): Promise<ReplicaState | undefined> {
    return this.db.get('replicas', workspaceId) as Promise<ReplicaState | undefined>;
  }

  async saveReplica(workspaceId: string, state: ReplicaState): Promise<void> {
    await this.db.put('replicas', state, workspaceId);
  }

  /** The history cache (spec §2.3) lives in the replicas store under its own key, so the database keeps version 1. */
  loadHistory(workspaceId: string): Promise<HistoryCache | undefined> {
    return this.db.get('replicas', `history:${workspaceId}`) as Promise<HistoryCache | undefined>;
  }

  async saveHistory(workspaceId: string, cache: HistoryCache): Promise<void> {
    await this.db.put('replicas', cache, `history:${workspaceId}`);
  }

  /** The last activity-counts answer (spec §5.1), beside the history in the replicas store. */
  loadActivity(workspaceId: string): Promise<ActivityCache | undefined> {
    return this.db.get('replicas', `activity:${workspaceId}`) as Promise<ActivityCache | undefined>;
  }

  async saveActivity(workspaceId: string, cache: ActivityCache): Promise<void> {
    await this.db.put('replicas', cache, `activity:${workspaceId}`);
  }

  async loadPending(workspaceId: string, tabId: string): Promise<PendingMutation[]> {
    const rows = (await this.db.getAllFromIndex('pending', 'byTab', [workspaceId, tabId])) as StoredPending[];
    return rows.map(strip);
  }

  async putPending(workspaceId: string, tabId: string, pending: PendingMutation): Promise<void> {
    await this.db.put('pending', { ...pending, workspaceId, tabId } satisfies StoredPending);
  }

  async deletePending(mid: string): Promise<void> {
    await this.db.delete('pending', mid);
  }

  async pendingTabs(workspaceId: string): Promise<string[]> {
    const rows = (await this.db.getAllFromIndex('pending', 'byWorkspace', workspaceId)) as StoredPending[];
    return [...new Set(rows.map((r) => r.tabId))];
  }

  /** FM-135: deletes a workspace's history and activity caches (not the replica or unsent edits), after an access change. */
  async dropInsights(workspaceId: string): Promise<void> {
    const tx = this.db.transaction('replicas', 'readwrite');
    await Promise.all([tx.store.delete(`history:${workspaceId}`), tx.store.delete(`activity:${workspaceId}`)]);
    await tx.done;
  }

  /** FM-116: deletes one workspace's replica, history and activity caches and every unsent edit queued for it, in every tab. */
  async forgetWorkspace(workspaceId: string): Promise<void> {
    const tx = this.db.transaction(['replicas', 'pending'], 'readwrite');
    await Promise.all([
      tx.objectStore('replicas').delete(workspaceId),
      tx.objectStore('replicas').delete(`history:${workspaceId}`),
      tx.objectStore('replicas').delete(`activity:${workspaceId}`),
      (async () => {
        for (const mid of await tx.objectStore('pending').index('byWorkspace').getAllKeys(workspaceId)) await tx.objectStore('pending').delete(mid);
      })(),
    ]);
    await tx.done;
  }

  /** FM-116, at boot: forgets every workspace with cached data that isn't in `keep` (the person's workspaces from `/api/me`). */
  async pruneWorkspaces(keep: readonly string[]): Promise<void> {
    const ids = new Set<string>();
    for (const key of await this.db.getAllKeys('replicas')) ids.add(String(key).replace(/^(history|activity):/, ''));
    for (const row of (await this.db.getAll('pending')) as StoredPending[]) ids.add(row.workspaceId);
    for (const id of ids) if (!keep.includes(id)) await this.forgetWorkspace(id);
  }

  /**
   * Closes this connection and deletes the whole database (sign-out: nothing of the workspace may linger).
   * A sibling tab that is frozen (bfcache, background on iOS) can't close its connection, which blocks the delete
   * indefinitely. The request stays queued and completes once that tab lets go, but we stop waiting after
   * DESTROY_WAIT_MS so sign-out never hangs.
   */
  async destroy(): Promise<void> {
    this.db.close();
    let timer: number | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = window.setTimeout(() => resolve('timeout'), DESTROY_WAIT_MS);
    });
    let outcome: 'deleted' | 'timeout';
    try {
      outcome = await Promise.race([deleteDB(this.name).then(() => 'deleted' as const), timeout]);
    } finally {
      window.clearTimeout(timer);
    }
    if (outcome === 'timeout') console.warn('Slate: another tab is still using the stored data; it will be deleted once that tab closes.');
  }

  /** Moves a closed tab's queue to this tab in one transaction and returns it. */
  async reassign(workspaceId: string, fromTab: string, toTab: string): Promise<PendingMutation[]> {
    const tx = this.db.transaction('pending', 'readwrite');
    const rows = (await tx.store.index('byTab').getAll([workspaceId, fromTab])) as StoredPending[];
    for (const row of rows) await tx.store.put({ ...row, tabId: toTab });
    await tx.done;
    return rows.map(strip);
  }
}

/**
 * FM-22: returns null (in-memory only) when IndexedDB is unavailable.
 * The database is per user (`slate:<userId>`), so one account's data is never visible to another.
 */
export async function openPersist(userId: string): Promise<Persist | null> {
  const name = `slate:${userId}`;
  try {
    const db = await openDB(name, 1, {
      // Another tab is deleting this database (sign-out): close so the delete can proceed.
      blocking() {
        db.close();
      },
      upgrade(database) {
        database.createObjectStore('replicas');
        const pending = database.createObjectStore('pending', { keyPath: 'mid' });
        pending.createIndex('byTab', ['workspaceId', 'tabId']);
        pending.createIndex('byWorkspace', 'workspaceId');
      },
    });
    return new Persist(db, name);
  } catch (e) {
    console.warn('Slate: IndexedDB is unavailable, so unsent edits will not survive a reload.', e);
    return null;
  }
}
