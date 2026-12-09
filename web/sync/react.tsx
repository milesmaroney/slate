import { createContext, useContext, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { MemoryStore } from '../../shared/memory-store';
import type { Me, Membership } from '../api';
import type { ConnectionStatus, SyncClient } from './client';
import type { Replica } from './replica';

export interface SyncContextValue {
  client: SyncClient;
  replica: Replica;
  me: Me;
  workspace: Membership;
  /** After a profile save: `me` shows the new name, and edits from now on (local and on the server) carry it. */
  updateUser(user: Me['user']): void;
}

const SyncContext = createContext<SyncContextValue | null>(null);
export const SyncProvider = SyncContext.Provider;

export function useSync(): SyncContextValue {
  const value = useContext(SyncContext);
  if (!value) throw new Error('useSync must be used inside a workspace');
  return value;
}

function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
}

/** Re-runs `select` only when the replica changes or `deps` change. */
export function useView<T>(select: (store: MemoryStore) => T, deps: readonly unknown[]): T {
  const { replica } = useSync();
  const cache = useRef<{ version: number; deps: readonly unknown[]; value: T } | null>(null);
  const getSnapshot = () => {
    const cached = cache.current;
    if (cached && cached.version === replica.version && sameDeps(cached.deps, deps)) return cached.value;
    const value = select(replica.view);
    cache.current = { version: replica.version, deps, value };
    return value;
  };
  return useSyncExternalStore(replica.subscribe, getSnapshot);
}

export function useConnection(): ConnectionStatus {
  const { client } = useSync();
  return useSyncExternalStore(client.subscribeStatus, () => client.status);
}

/** How long a row glows after someone else edits it; matches `--animate-glow`. */
const GLOW_MS = 1200;

/**
 * True for 1.2 s after another actor edits the issue (FM-34). Subscribes to the one issue's `at`, so only that row
 * re-renders when it is edited, not every row on every change. A second edit while the glow is still showing turns it
 * off for a moment so the CSS animation starts over.
 */
export function useRemoteEdit(issueId: string): boolean {
  const { replica } = useSync();
  const at = useSyncExternalStore(replica.subscribe, () => replica.remoteEdits.get(issueId)?.at ?? 0);
  const [, expire] = useReducer((n: number) => n + 1, 0);
  const [restarting, setRestarting] = useState(false);
  const seen = useRef(at);
  const left = at === 0 ? 0 : at + GLOW_MS - Date.now();
  const active = left > 0;

  useEffect(() => {
    const retrigger = seen.current !== at && seen.current !== 0 && seen.current + GLOW_MS > Date.now();
    seen.current = at;
    if (!active) return;
    let restart: ReturnType<typeof setTimeout> | undefined;
    if (retrigger) {
      setRestarting(true);
      restart = setTimeout(() => setRestarting(false), 40);
    }
    const timer = setTimeout(expire, Math.max(left, 0));
    return () => {
      clearTimeout(timer);
      clearTimeout(restart);
    };
    // `left` is derived from `at` and the clock; the effect belongs to one edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  return active && !restarting;
}
