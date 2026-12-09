import { describe, expect, it } from 'vitest';
import type { StatusCategory } from '../schema';
import { event, issueRow } from './testing';
import { buildTimelines, categoryAt, isTrashedAt, stateAt } from './timeline';
const CATS: Record<string, StatusCategory> = { backlog: 'backlog', todo: 'unstarted', doing: 'started', done: 'completed', dropped: 'canceled' };
const of = (id: string) => CATS[id];

describe('rewind', () => {
  // Created at 100 in todo; started at 200; done at 300.
  const now = issueRow({ statusId: 'done', startedAt: 200, completedAt: 300 });
  const events = [
    event(10, 200, { statusId: ['todo', 'doing'], startedAt: [null, 200] }),
    event(11, 300, { statusId: ['doing', 'done'], completedAt: [null, 300] }),
  ];
  const tl = buildTimelines([now], events, 11).get('i1')!;

  it('undoes later changes, newest first', () => {
    expect(stateAt(tl, 150)!.statusId).toBe('todo');
    expect(stateAt(tl, 250)!.statusId).toBe('doing');
    expect(stateAt(tl, 300)!.statusId).toBe('done');
    expect(categoryAt(stateAt(tl, 150)!, 150, of)).toBe('unstarted');
    expect(categoryAt(stateAt(tl, 250)!, 250, of)).toBe('started');
    expect(categoryAt(stateAt(tl, 999)!, 999, of)).toBe('completed');
  });
  it('an issue does not exist before createdAt', () => {
    expect(stateAt(tl, 99)).toBeNull();
    expect(stateAt(tl, 100)).not.toBeNull();
  });
  it('FM-71: ignores events above maxSeq (the store has not applied them)', () => {
    // The store still shows "doing"; seq 11 is history the replica hasn't seen.
    const behind = buildTimelines([issueRow({ statusId: 'doing', startedAt: 200 })], events, 10).get('i1')!;
    expect(behind.events.map((e) => e.seq)).toEqual([10]);
    expect(stateAt(behind, 999)!.statusId).toBe('doing');
    expect(stateAt(behind, 150)!.statusId).toBe('todo');
  });
  it('orders events by seq and ignores events of unknown issues', () => {
    const map = buildTimelines([now], [events[1], event(12, 50, { statusId: ['a', 'b'] }, 'ghost'), events[0]], 99);
    expect(map.get('i1')!.events.map((e) => e.seq)).toEqual([10, 11]);
    expect(map.has('ghost')).toBe(false);
  });
});

describe('categoryAt falls back to timestamps', () => {
  it('FM-72: an imported done issue with no events was unstarted, then started, then done', () => {
    const imported = issueRow({ createdAt: 100, statusId: 'done', startedAt: 200, completedAt: 300 });
    const tl = buildTimelines([imported], [], 0).get('i1')!;
    expect(categoryAt(stateAt(tl, 150)!, 150, of)).toBe('unstarted');
    expect(categoryAt(stateAt(tl, 250)!, 250, of)).toBe('started');
    expect(categoryAt(stateAt(tl, 300)!, 300, of)).toBe('completed');
  });
  it('a canceled issue that never started was unstarted until canceledAt', () => {
    const s = issueRow({ statusId: 'dropped', canceledAt: 300 });
    expect(categoryAt(s, 299, of)).toBe('unstarted');
    expect(categoryAt(s, 300, of)).toBe('canceled');
  });
  it('FM-74: a null timestamp never overrides the category', () => {
    expect(categoryAt(issueRow({ statusId: 'done', completedAt: null }), 1, of)).toBe('completed');
    expect(categoryAt(issueRow({ statusId: 'doing', startedAt: null }), 1, of)).toBe('started');
  });
  it('keeps backlog as backlog and reads an unknown status as unstarted', () => {
    expect(categoryAt(issueRow({ statusId: 'backlog' }), 1, of)).toBe('backlog');
    expect(categoryAt(issueRow({ statusId: 'nope' }), 1, of)).toBe('unstarted');
  });
});

describe('isTrashedAt', () => {
  it('is trashed from deletedAt on', () => {
    expect(isTrashedAt(issueRow({ deletedAt: 500 }), 499)).toBe(false);
    expect(isTrashedAt(issueRow({ deletedAt: 500 }), 500)).toBe(true);
    expect(isTrashedAt(issueRow(), 500)).toBe(false);
  });
});
