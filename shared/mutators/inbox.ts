import * as v from 'valibot';
import { MutationError } from '../errors';
import type { Actor, Tx } from '../tx';
import { Id, defineMutator } from './common';

const IssueIds = v.pipe(v.array(Id), v.minLength(1, 'Pick at least one issue.'), v.maxLength(200, 'At most 200 issues at a time.'));
const Seq = v.pipe(v.number(), v.integer('Must be a whole number.'), v.minValue(0, 'Must be zero or more.'));

/** Reads are per person: an agent, GitHub or the system has no inbox. */
function person(actor: Actor): string {
  if (actor.kind !== 'user') throw new MutationError('forbidden', 'Only people have an inbox.');
  return actor.id;
}

/**
 * FM-70: the ids of `issueIds` that name an issue row (trashed ones count: reads are bookkeeping), in order. Missing
 * ones (never created, or purged) are skipped, as a stale inbox list can hold them; when none exist the call is refused
 * with not_found, so a marker is never written for an issue that doesn't exist.
 */
function existing(tx: Tx, issueIds: string[]): Set<string> {
  const found = new Set(issueIds.filter((id) => tx.get('issues', id)));
  if (found.size === 0) throw new MutationError('not_found', `No issue with id ${issueIds[0]}.`);
  return found;
}

/** Raises the person's marker for an issue to `seq` (creating it), never lowering one. */
function raise(tx: Tx, now: number, userId: string, issueId: string, seq: number): void {
  const id = `${userId}:${issueId}`;
  const row = tx.get('inboxReads', id);
  if (!row) {
    tx.insert('inboxReads', { id, userId, issueId, readSeq: seq, createdAt: now, updatedAt: now, deletedAt: null });
  } else if (seq > row.readSeq) {
    tx.update('inboxReads', id, { readSeq: seq });
  }
}

/** Marks issues read up to the given change seqs. Trashed issues are fine; missing ones are skipped, or refused if all are (FM-70). */
export const inboxMarkRead = defineMutator({
  args: v.pipe(
    v.object({ issueIds: IssueIds, seqs: v.array(Seq) }),
    v.forward(
      v.check((a) => a.issueIds.length === a.seqs.length, 'Must be the same length as issueIds.'),
      ['seqs'],
    ),
  ),
  run({ tx, actor, now }, a) {
    const userId = person(actor);
    const found = existing(tx, a.issueIds);
    a.issueIds.forEach((issueId, i) => found.has(issueId) && raise(tx, now, userId, issueId, a.seqs[i]));
  },
});

export const inboxMarkUnread = defineMutator({
  args: v.object({ issueId: Id }),
  run({ tx, actor, now }, a) {
    const userId = person(actor);
    existing(tx, [a.issueId]);
    const id = `${userId}:${a.issueId}`;
    if (tx.get('inboxReads', id)) tx.update('inboxReads', id, { readSeq: 0 });
    else tx.insert('inboxReads', { id, userId, issueId: a.issueId, readSeq: 0, createdAt: now, updatedAt: now, deletedAt: null });
  },
});

/**
 * The client sends the issue ids its Inbox shows; each is read up to `upToSeq` (the newest change the client has seen).
 * Ids of issues that no longer exist are skipped; if none exist the call is refused (FM-70).
 */
export const inboxMarkAllRead = defineMutator({
  args: v.object({ upToSeq: Seq, issueIds: IssueIds }),
  run({ tx, actor, now }, a) {
    const userId = person(actor);
    const found = existing(tx, a.issueIds);
    for (const issueId of a.issueIds) if (found.has(issueId)) raise(tx, now, userId, issueId, a.upToSeq);
  },
});
