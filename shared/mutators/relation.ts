import * as v from 'valibot';
import { MutationError } from '../errors';
import { RELATION_KINDS } from '../schema';
import { Id, defineMutator, live } from './common';
import { liveIssueOrThrow } from './issue';

export const relationCreate = defineMutator({
  args: v.object({
    id: Id,
    issueId: Id,
    relatedIssueId: Id,
    kind: v.picklist(RELATION_KINDS, `Relation kind must be one of: ${RELATION_KINDS.join(', ')}.`),
  }),
  run({ tx, now }, a) {
    if (a.issueId === a.relatedIssueId) throw new MutationError('invalid', "An issue can't relate to itself.");
    liveIssueOrThrow(tx, a.issueId);
    liveIssueOrThrow(tx, a.relatedIssueId);
    // Creating a relation that already exists is a no-op, not an error. `related` reads the same both ways.
    const same = live(tx.find('relations', { issueId: a.issueId, relatedIssueId: a.relatedIssueId, kind: a.kind }));
    const reverse = a.kind === 'related' ? live(tx.find('relations', { issueId: a.relatedIssueId, relatedIssueId: a.issueId, kind: a.kind })) : [];
    if (same.length > 0 || reverse.length > 0) return;
    tx.insert('relations', { id: a.id, issueId: a.issueId, relatedIssueId: a.relatedIssueId, kind: a.kind, createdAt: now, updatedAt: now, deletedAt: null });
  },
});

export const relationDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, now }, a) {
    const relation = tx.get('relations', a.id);
    if (!relation) throw new MutationError('not_found', `No relation with id ${a.id}.`);
    if (relation.deletedAt === null) tx.update('relations', a.id, { deletedAt: now });
  },
});
