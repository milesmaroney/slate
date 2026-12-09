import { describe, expect, it } from 'vitest';
import { scopeLog } from './scope-log';
import { buildTimelines } from './timeline';
import { event, issueRow } from './testing';

describe('scopeLog', () => {
  it('lists created, added, removed, trashed and restored, newest first, with the actor', () => {
    const born = issueRow({ id: 'a', createdAt: 100, milestoneId: 'm1' });
    const later = issueRow({ id: 'b', createdAt: 100, milestoneId: 'm2', deletedAt: null });
    const events = [
      { ...event(1, 200, { milestoneId: [null, 'm1'] }, 'b'), actor: { kind: 'agent' as const, name: 'Claude' } },
      event(2, 300, { deletedAt: [null, 300] }, 'b'),
      event(3, 400, { deletedAt: [300, null] }, 'b'),
      event(4, 500, { milestoneId: ['m1', 'm2'] }, 'b'),
    ];
    const log = scopeLog(buildTimelines([born, later], events, Infinity), 'm1');
    expect(log.map((e) => [e.at, e.issueId, e.kind, e.actor])).toEqual([
      [500, 'b', 'removed', 'Miles'],
      [400, 'b', 'restored', 'Miles'],
      [300, 'b', 'trashed', 'Miles'],
      [200, 'b', 'added', 'Claude'],
      [100, 'a', 'created', null],
    ]);
  });

  it('ignores trash and restore while the issue was outside the milestone', () => {
    const b = issueRow({ id: 'b', createdAt: 100, milestoneId: null });
    expect(scopeLog(buildTimelines([b], [event(1, 300, { deletedAt: [null, 300] }, 'b'), event(2, 400, { deletedAt: [300, null] }, 'b')], Infinity), 'm1')).toEqual([]);
  });
});
