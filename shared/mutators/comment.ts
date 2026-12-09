import * as v from 'valibot';
import { MutationError } from '../errors';
import type { CommentRow } from '../schema';
import type { Actor, Tx } from '../tx';
import { CommentBody, Id, defineMutator } from './common';
import { liveIssueOrThrow } from './issue';

function liveComment(tx: Tx, id: string): CommentRow {
  const comment = tx.get('comments', id);
  if (!comment || comment.deletedAt !== null) throw new MutationError('not_found', `No comment with id ${id}.`);
  return comment;
}

function isAuthor(comment: CommentRow, actor: Actor): boolean {
  return comment.authorKind === actor.kind && comment.authorId === actor.id;
}

export const commentCreate = defineMutator({
  args: v.object({ id: Id, issueId: Id, body: CommentBody, parentCommentId: v.optional(v.nullable(Id), null) }),
  run({ tx, actor, now }, a) {
    liveIssueOrThrow(tx, a.issueId);
    if (a.parentCommentId !== null) {
      const parent = tx.get('comments', a.parentCommentId);
      if (!parent || parent.deletedAt !== null || parent.issueId !== a.issueId) {
        throw new MutationError('invalid', 'That reply target is not a comment on this issue.');
      }
    }
    tx.insert('comments', {
      id: a.id,
      issueId: a.issueId,
      parentCommentId: a.parentCommentId,
      authorKind: actor.kind,
      authorId: actor.id,
      authorName: actor.name,
      body: a.body,
      editedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

export const commentUpdate = defineMutator({
  args: v.object({ id: Id, body: CommentBody }),
  run({ tx, actor, now }, a) {
    const comment = liveComment(tx, a.id);
    liveIssueOrThrow(tx, comment.issueId);
    if (!isAuthor(comment, actor)) throw new MutationError('forbidden', 'You can only edit your own comments.');
    if (comment.body === a.body) return;
    tx.update('comments', a.id, { body: a.body, editedAt: now });
  },
});

export const commentDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, actor, now }, a) {
    const comment = liveComment(tx, a.id);
    liveIssueOrThrow(tx, comment.issueId);
    if (!isAuthor(comment, actor)) throw new MutationError('forbidden', 'You can only delete your own comments.');
    tx.update('comments', a.id, { deletedAt: now });
  },
});
