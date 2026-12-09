import { describe, expect, it } from 'vitest';
import type { Change } from '../tx';
import { HISTORY_DAYS, DAY_MS, historyHorizon, mergeEvents, pruneEvents, toHistoryEvent, type HistoryEvent } from './history';

const change = (over: Partial<Change>): Change => ({
  seq: 1, ts: 1000, mid: 'm', actor: { kind: 'agent', id: 'a', name: 'Claude' }, mutation: 'issue.update',
  entityType: 'issues', entityId: 'i1', op: 'update', diff: {}, ...over,
});
const ev = (seq: number, issueId = 'i1', ts = seq * 1000): HistoryEvent => ({ seq, ts, issueId, actor: { kind: 'user', name: 'Miles' }, diff: { statusId: ['a', 'b'] } });

describe('toHistoryEvent', () => {
  it('keeps only tracked fields of issue updates', () => {
    const e = toHistoryEvent(change({ diff: { statusId: ['s1', 's2'], completedAt: [null, 5], title: ['a', 'b'], updatedAt: [1, 2] } }));
    expect(e).toEqual({ seq: 1, ts: 1000, issueId: 'i1', actor: { kind: 'agent', name: 'Claude' }, diff: { statusId: ['s1', 's2'], completedAt: [null, 5] } });
  });
  it('FM-80: ignores inserts, deletes, skips, other tables and untracked-only diffs', () => {
    expect(toHistoryEvent(change({ op: 'insert', diff: { statusId: [null, 's'] } }))).toBeNull();
    expect(toHistoryEvent(change({ op: 'delete' }))).toBeNull();
    expect(toHistoryEvent(change({ op: 'skip' }))).toBeNull();
    expect(toHistoryEvent(change({ entityType: 'inboxReads', diff: { readSeq: [1, 2] } }))).toBeNull();
    expect(toHistoryEvent(change({ entityType: 'comments', diff: { deletedAt: [null, 1] } }))).toBeNull();
    expect(toHistoryEvent(change({ diff: { title: ['a', 'b'], updatedAt: [1, 2] } }))).toBeNull();
  });
});

describe('mergeEvents', () => {
  it('returns seq order without duplicates', () => {
    expect(mergeEvents([ev(1), ev(3)], [ev(2), ev(3), ev(4)]).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(mergeEvents([], [ev(5), ev(2)]).map((e) => e.seq)).toEqual([2, 5]);
  });
});

describe('pruneEvents', () => {
  it('FM-73: drops events older than the horizon and of issues the store no longer has', () => {
    const kept = pruneEvents([ev(1, 'i1', 10), ev(2, 'gone', 5000), ev(3, 'i1', 5000)], { since: 1000, issueIds: new Set(['i1']), maxSeq: 3 });
    expect(kept.map((e) => e.seq)).toEqual([3]);
  });
  it('FM-73: keeps events of an issue the replica has not seen yet (above its seq): the cache still claims them', () => {
    // History fetched to seq 6 while the replica is at 4: issue "new" was created at 5 and changed at 6.
    const kept = pruneEvents([ev(2, 'gone', 5000), ev(3, 'i1', 5000), ev(6, 'new', 6000)], { since: 1000, issueIds: new Set(['i1']), maxSeq: 4 });
    expect(kept.map((e) => e.seq)).toEqual([3, 6]);
  });
});

it('historyHorizon is HISTORY_DAYS before now', () => {
  expect(historyHorizon(HISTORY_DAYS * DAY_MS + 7)).toBe(7);
});
