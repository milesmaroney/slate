import * as v from 'valibot';
import { MutationError } from '../errors';
import { RecordingTx, type Actor, type EntityChange, type Tx } from '../tx';
import type { MutatorDef } from './common';
import { attachmentCreate, attachmentDelete, attachmentUpdateMeta } from './attachment';
import { commentCreate, commentDelete, commentUpdate } from './comment';
import { inboxMarkAllRead, inboxMarkRead, inboxMarkUnread } from './inbox';
import { issueBulkUpdate, issueCreate, issueDelete, issueMove, issueReorder, issueRestore, issueUpdate } from './issue';
import { issueTypeCreate, issueTypeDelete, issueTypeReorder, issueTypeUpdate } from './issue-type';
import { labelCreate, labelDelete, labelUpdate } from './label';
import { milestoneCreate, milestoneDelete, milestoneReorder, milestoneUpdate } from './milestone';
import { projectAddMember, projectArchive, projectCreate, projectRemoveMember, projectReorder, projectSetVisibility, projectUpdate } from './project';
import { relationCreate, relationDelete } from './relation';
import { statusCreate, statusDelete, statusReorder, statusUpdate } from './status';
import { viewCreate, viewDelete, viewReorder, viewUpdate } from './view';

export { statusTimestamps } from './issue';
export { bySortOrder, live } from './common';

export const mutators = {
  'project.create': projectCreate,
  'project.update': projectUpdate,
  'project.archive': projectArchive,
  'project.reorder': projectReorder,
  'project.setVisibility': projectSetVisibility,
  'project.addMember': projectAddMember,
  'project.removeMember': projectRemoveMember,
  'issue.create': issueCreate,
  'issue.update': issueUpdate,
  'issue.delete': issueDelete,
  'issue.restore': issueRestore,
  'issue.reorder': issueReorder,
  'issue.bulkUpdate': issueBulkUpdate,
  'issue.move': issueMove,
  'comment.create': commentCreate,
  'comment.update': commentUpdate,
  'comment.delete': commentDelete,
  'label.create': labelCreate,
  'label.update': labelUpdate,
  'label.delete': labelDelete,
  'milestone.create': milestoneCreate,
  'milestone.update': milestoneUpdate,
  'milestone.delete': milestoneDelete,
  'milestone.reorder': milestoneReorder,
  'status.create': statusCreate,
  'status.update': statusUpdate,
  'status.delete': statusDelete,
  'status.reorder': statusReorder,
  'issueType.create': issueTypeCreate,
  'issueType.update': issueTypeUpdate,
  'issueType.delete': issueTypeDelete,
  'issueType.reorder': issueTypeReorder,
  'relation.create': relationCreate,
  'relation.delete': relationDelete,
  'attachment.create': attachmentCreate,
  'attachment.delete': attachmentDelete,
  'attachment.updateMeta': attachmentUpdateMeta,
  'view.create': viewCreate,
  'view.update': viewUpdate,
  'view.delete': viewDelete,
  'view.reorder': viewReorder,
  'inbox.markRead': inboxMarkRead,
  'inbox.markUnread': inboxMarkUnread,
  'inbox.markAllRead': inboxMarkAllRead,
} as const;

export type MutationName = keyof typeof mutators;
export type MutationArgs<N extends MutationName> = v.InferInput<(typeof mutators)[N]['args']>;

export function runMutation(store: Tx, m: { name: string; args: unknown }, actor: Actor, now: number): EntityChange[] {
  const def = Object.hasOwn(mutators, m.name)
    ? (mutators as unknown as Record<string, MutatorDef<v.GenericSchema>>)[m.name]
    : undefined;
  if (!def) throw new MutationError('invalid', `Unknown mutation "${m.name}".`);
  const parsed = v.safeParse(def.args, m.args);
  if (!parsed.success) {
    throw new MutationError(
      'invalid',
      parsed.issues.map((i) => `${v.getDotPath(i) ?? 'args'}: ${i.message}`).join('; '),
      parsed.issues.map((i) => i.message).join(' '),
    );
  }
  const tx = new RecordingTx(store, now);
  def.run({ tx, actor, now }, parsed.output);
  if (tx.changes.some((c) => c.op === 'delete')) throw new Error('Mutators cannot hard-delete.');
  return tx.changes;
}
