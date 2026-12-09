/** FM-135: an access reset that lands while a history or activity fetch is out discards that fetch and fetches again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({ calls: [] as Array<{ path: string; resolve(v: unknown): void; reject(e: unknown): void }> }));
vi.mock('../api', () => ({
  api: (path: string) =>
    new Promise((resolve, reject) => {
      apiMock.calls.push({ path, resolve, reject });
    }),
}));

import { ActivityStore } from './activity-store';
import { HistoryStore } from './history-store';

const connection = { status: () => 'online' as const, subscribe: () => () => {} };
const flush = () => new Promise((r) => setTimeout(r, 0));
const ev = (seq: number) => ({ seq, ts: Date.now(), issueId: `i${seq}`, field: 'title', before: 'a', after: 'b' });

beforeEach(() => {
  apiMock.calls = [];
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('navigator', { onLine: true });
});
afterEach(() => vi.unstubAllGlobals());

describe('HistoryStore.resetForAccess (FM-135)', () => {
  const replica = { seq: 0, onChanges: () => () => {}, confirmedStore: { find: () => [] } };
  const make = () => new HistoryStore('w', 'wid', replica as never, () => null, connection);

  it('a reset mid-fetch discards that fetch and fetches again, keeping only the second answer', async () => {
    const store = make();
    store.ensureStarted();
    await flush(); // boot read nothing, first fetch is out
    expect(apiMock.calls).toHaveLength(1);

    store.resetForAccess();
    apiMock.calls[0].resolve({ events: [ev(1)], next: null, latestSeq: 1 }); // the old scope's answer
    await flush();
    expect(apiMock.calls).toHaveLength(2);
    expect(store.getState().events).toEqual([]);

    apiMock.calls[1].resolve({ events: [ev(2)], next: null, latestSeq: 2 });
    await flush();
    expect(store.getState().events.map((e) => e.seq)).toEqual([2]);
    expect(store.getState().loaded).toBe(true);
  });

  it('a failure of the pre-reset fetch sets no error and the refetch still runs', async () => {
    const store = make();
    store.ensureStarted();
    await flush();
    store.resetForAccess();
    apiMock.calls[0].reject(new Error('old failure'));
    await flush();
    expect(apiMock.calls).toHaveLength(2);
    expect(store.getState().error).toBeNull();
  });
});

describe('ActivityStore.resetForAccess (FM-135)', () => {
  const make = () => new ActivityStore('w', 'wid', () => null, connection);
  const hour = (count: number) => ({ hour: 1, kind: 'people', projectId: 'p', count });

  it('a reset mid-fetch discards that fetch and fetches again, showing only the second answer', async () => {
    const store = make();
    store.subscribe(() => {});
    store.ensureStarted();
    await flush();
    expect(apiMock.calls).toHaveLength(1);

    store.resetForAccess();
    apiMock.calls[0].resolve({ hours: [hour(9)], latestSeq: 1 });
    await flush();
    expect(apiMock.calls).toHaveLength(2);
    expect(store.getState().hours).toEqual([]);

    apiMock.calls[1].resolve({ hours: [hour(1)], latestSeq: 2 });
    await flush();
    expect(store.getState().hours).toEqual([hour(1)]);
    expect(store.getState().loaded).toBe(true);
  });

  it('a failure of the pre-reset fetch sets no error and the refetch still runs', async () => {
    const store = make();
    store.subscribe(() => {});
    store.ensureStarted();
    await flush();
    store.resetForAccess();
    apiMock.calls[0].reject(new Error('old failure'));
    await flush();
    expect(apiMock.calls).toHaveLength(2);
    expect(store.getState().error).toBeNull();
  });
});
