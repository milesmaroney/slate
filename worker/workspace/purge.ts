import type { CommentRow, TableName } from '../../shared/schema';
import { DAY_MS, TRASH_RETENTION_MS } from '../../shared/trash';
import type { Tx } from '../../shared/tx';

// Defined in shared: the Trash page counts the days left from the same retention.
export { DAY_MS, TRASH_RETENTION_MS };

/** An uploaded file with no attachment row is swept once it is older than this (FM-39): its attachment.create may be in flight. */
export const ORPHAN_GRACE_MS = DAY_MS;
/** How often the purge alarm runs. */
export const PURGE_INTERVAL_MS = DAY_MS;

/**
 * Object key of an uploaded file. Built from the workspace and the attachment id, never from a row's r2Key (which the
 * client supplies). Lowercase, like the upload route: a legacy row may spell its id in capitals.
 */
export const fileKey = (workspaceId: string, attachmentId: string) => `ws/${workspaceId}/${attachmentId.toLowerCase()}`;

const FILE_LINK = /\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** Lowercase ids of the files that markdown links to (`…/files/<id>`, the shape of every file url). */
export function linkedFileIds(texts: Iterable<string>): Set<string> {
  const ids = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(FILE_LINK)) ids.add(m[1].toLowerCase());
  return ids;
}

export interface PurgePlan {
  /** Issues trashed before `now - TRASH_RETENTION_MS`. */
  issueIds: string[];
  /** Issues that stay (live or trashed more recently) whose parent is purged: their parentId becomes null. */
  orphanedChildIds: string[];
  /** Rows to hard-delete, in order: everything that points at a purged issue or was removed long ago, then the issues. */
  removals: { table: TableName; id: string }[];
  /** Attachment ids of removed uploads whose R2 objects go. */
  fileIds: string[];
  /** Attachment ids of removed uploads whose objects stay, because a surviving issue, project or milestone description or a live comment links to them. */
  keptFileIds: string[];
}

/**
 * What the purge removes, read from `tx` without writing:
 * - each issue trashed more than 30 days before `now`, with all its comments, relations at either end, attachments,
 *   issue aliases and everyone's inbox markers;
 * - on every other issue (live or trashed more recently), comments, relations and attachments removed more than 30
 *   days before `now`. A removed comment stays while any reply to it stays, so a thread never loses its parent.
 * Uploads among the removed attachments lose their R2 object unless a surviving issue's description or a live
 * comment still links to the file (the row goes either way). Labels, milestones, statuses and views are not touched.
 *
 * FM-118: nothing in a `frozen` project (one being moved out) is removed: its issues, their comments and attachments,
 * and relations between two of its issues. Its exported bundle already holds those rows, and the target would bring back
 * what the purge took.
 */
export function planPurge(tx: Pick<Tx, 'find'>, now: number, frozen: ReadonlySet<string> = new Set()): PurgePlan {
  const cutoff = now - TRASH_RETENTION_MS;
  const due = (row: { deletedAt: number | null }) => row.deletedAt !== null && row.deletedAt < cutoff;
  const issues = tx.find('issues');
  const held = new Set(issues.filter((i) => frozen.has(i.projectId)).map((i) => i.id));
  const purgedIssues = issues.filter((i) => due(i) && !held.has(i.id));
  const purged = new Set(purgedIssues.map((i) => i.id));
  const allComments = tx.find('comments');
  const comments = allComments.filter((c) => !held.has(c.issueId));
  // A relation inside the frozen project is in its bundle; one to an outside issue isn't, and goes with that issue.
  const relations = tx.find('relations').filter((r) => !(held.has(r.issueId) && held.has(r.relatedIssueId)));
  const attachments = tx.find('attachments').filter((a) => !held.has(a.issueId));

  const removals: PurgePlan['removals'] = [];
  const seen = new Set<string>();
  const remove = (table: TableName, id: string) => {
    if (seen.has(`${table}:${id}`)) return; // e.g. a relation between two purged issues
    seen.add(`${table}:${id}`);
    removals.push({ table, id });
  };

  const goneComments = new Set(comments.filter((c) => purged.has(c.issueId)).map((c) => c.id));
  // Long-removed comments on surviving issues, minus any with a reply that stays (repeated: dropping one can block its parent).
  const candidates = new Set(comments.filter((c) => !purged.has(c.issueId) && due(c)).map((c) => c.id));
  const replies = new Map<string, CommentRow[]>();
  for (const c of comments) if (c.parentCommentId) replies.set(c.parentCommentId, [...(replies.get(c.parentCommentId) ?? []), c]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of candidates) {
      if ((replies.get(id) ?? []).some((r) => !candidates.has(r.id) && !goneComments.has(r.id))) {
        candidates.delete(id);
        changed = true;
      }
    }
  }
  for (const id of candidates) goneComments.add(id);
  for (const c of comments) if (goneComments.has(c.id)) remove('comments', c.id);

  for (const r of relations) if (purged.has(r.issueId) || purged.has(r.relatedIssueId) || due(r)) remove('relations', r.id);

  const goneFiles: string[] = [];
  for (const a of attachments) {
    if (!purged.has(a.issueId) && !due(a)) continue;
    remove('attachments', a.id);
    if (a.kind === 'file') goneFiles.push(a.id);
  }
  for (const issue of purgedIssues) {
    for (const a of tx.find('issueAliases', { issueId: issue.id })) remove('issueAliases', a.id);
    for (const r of tx.find('inboxReads', { issueId: issue.id })) remove('inboxReads', r.id);
  }
  for (const issue of purgedIssues) remove('issues', issue.id);

  const linked = linkedFileIds([
    ...issues.filter((i) => !purged.has(i.id)).map((i) => i.description),
    ...tx.find('projects').map((p) => p.description),
    ...tx.find('milestones').map((m) => m.description),
    ...allComments.filter((c) => c.deletedAt === null && !goneComments.has(c.id)).map((c) => c.body),
  ]);
  return {
    issueIds: purgedIssues.map((i) => i.id),
    orphanedChildIds: issues.filter((i) => i.parentId !== null && purged.has(i.parentId) && !purged.has(i.id)).map((i) => i.id),
    removals,
    fileIds: goneFiles.filter((id) => !linked.has(id.toLowerCase())),
    keptFileIds: goneFiles.filter((id) => linked.has(id.toLowerCase())),
  };
}
