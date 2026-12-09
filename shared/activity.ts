import type { MemoryStore } from './memory-store';
import { issueLabel } from './mutators/issue';
import { PRIORITY_LABELS, type Priority } from './schema';
import type { Change } from './tx';

const SKIP = new Set(['updatedAt', 'startedAt', 'completedAt', 'canceledAt', 'nextNumber', 'sortOrder', 'number']);
// Stable reading order regardless of the order a mutator wrote the fields in.
const ORDER = ['title', 'statusId', 'typeId', 'labelIds', 'priority', 'assigneeId', 'estimate', 'dueDate', 'description', 'body'];
// Entities with a name that reads as "created milestone "Beta"", "renamed status to "QA"", "deleted type "Bug"".
const NAMED: Partial<Record<string, string>> = { milestones: 'milestone', statuses: 'status', issueTypes: 'type', views: 'view' };
// Plain-English names for hard-delete wording ("permanently deleted a status").
const NOUNS: Record<string, string> = {
  statuses: 'status', keyAliases: 'key alias', issueAliases: 'issue alias', comments: 'comment', attachments: 'attachment',
  relations: 'relation', milestones: 'milestone', labels: 'label', views: 'view', inboxReads: 'inbox read',
  projects: 'project', issueTypes: 'issue type',
};
const rank = (field: string) => (ORDER.includes(field) ? ORDER.indexOf(field) : ORDER.length);

function short(text: string, max = 80): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function fieldChange(s: MemoryStore, field: string, before: unknown, after: unknown): string | null {
  const name = (table: 'statuses' | 'issueTypes', id: unknown) => (typeof id === 'string' ? (s.get(table, id)?.name ?? 'unknown') : 'none');
  switch (field) {
    case 'title':
      return `title to "${short(String(after))}"`;
    case 'description':
      return 'the description';
    case 'statusId':
      return `status ${name('statuses', before)} → ${name('statuses', after)}`;
    case 'typeId':
      return `type ${name('issueTypes', before)} → ${name('issueTypes', after)}`;
    case 'labelIds': {
      const names = (ids: unknown) => (Array.isArray(ids) ? ids : []).map((id) => s.get('labels', id as string)?.name ?? 'a deleted label');
      const before_ = new Set((before as string[] | null) ?? []);
      const after_ = new Set((after as string[] | null) ?? []);
      const added = names([...after_].filter((x) => !before_.has(x)));
      const removed = names([...before_].filter((x) => !after_.has(x)));
      const parts = [added.length ? `added ${added.join(', ')}` : '', removed.length ? `removed ${removed.join(', ')}` : ''].filter(Boolean);
      return `labels (${parts.join('; ')})`;
    }
    case 'priority':
      return `priority ${PRIORITY_LABELS[before as Priority]} → ${PRIORITY_LABELS[after as Priority]}`;
    case 'assigneeId':
      return after === null || after === undefined ? 'the assignee to nobody' : 'the assignee';
    case 'estimate':
      return `estimate ${before ?? 'none'} → ${after ?? 'none'}`;
    case 'dueDate':
      return after ? `due date to ${after}` : 'the due date to none';
    case 'name':
      return `name to "${short(String(after))}"`;
    case 'color':
      return 'color';
    case 'category':
      return `category ${before} → ${after}`;
    case 'startDate':
      return after ? `start date to ${after}` : 'the start date to none';
    case 'targetDate':
      return after ? `target date to ${after}` : 'the target date to none';
    case 'key':
      return `key ${before} → ${after}`;
    case 'state':
      return `state ${before} → ${after}`;
    case 'query':
      return 'the filters and layout';
    case 'deletedAt':
      return null;
    case 'body':
      return `comment to "${short(String(after))}"`;
    default:
      return `${field}`;
  }
}

/**
 * "moved from APP to WEB (was APP-12)". The old id comes from the change itself: the number it recorded
 * as left behind, else (the number happened to stay the same, so the diff omits it) the alias this very move wrote,
 * found by its timestamp, else the newest alias for the project the issue left.
 */
function describeMove(s: MemoryStore, c: Change): string {
  const [before, after] = c.diff.projectId as [string, string];
  const from = s.get('projects', before)?.key ?? 'another project';
  const to = s.get('projects', after)?.key ?? 'another project';
  const left = c.diff.number?.[0];
  let was = typeof left === 'number' ? `${from}-${left}` : undefined;
  if (!was) {
    const aliases = s
      .find('issueAliases', { issueId: c.entityId })
      .filter((a) => a.deletedAt === null && a.legacyId.startsWith(`${from}-`))
      .sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1));
    was = (aliases.find((a) => a.createdAt === c.ts) ?? aliases[0])?.legacyId;
  }
  return `moved from ${from} to ${to}${was ? ` (was ${was})` : ''}`;
}

/** How a change names an issue the replica doesn't hold: one in a project the viewer can't see (SLATE-93). */
export const HIDDEN_ISSUE = "an issue in a project you don't have access to";

/** "SLATE-3", or `HIDDEN_ISSUE` without its id when the viewer's replica doesn't hold the issue. */
function namedIssue(s: MemoryStore, issueId: string, seesAll: boolean): string {
  if (s.get('issues', issueId)) return issueLabel(s, issueId);
  // A viewer who sees every project can only be missing an issue that was purged.
  return seesAll ? 'a deleted issue' : HIDDEN_ISSUE;
}

/**
 * The two ends of a relation change: from the diff for an insert, else from the stored row. `far` is true when the
 * viewer is the relation's related issue, so the sentence must read from that side (FM-44).
 */
function relationEnds(s: MemoryStore, c: Change, viewerIssueId: string | undefined, seesAll: boolean): { far: boolean; other: string } {
  const row = s.get('relations', c.entityId);
  const issueId = typeof c.diff.issueId?.[1] === 'string' ? c.diff.issueId[1] : row?.issueId;
  const relatedId = typeof c.diff.relatedIssueId?.[1] === 'string' ? c.diff.relatedIssueId[1] : row?.relatedIssueId;
  const far = viewerIssueId !== undefined && viewerIssueId === relatedId && viewerIssueId !== issueId;
  const otherId = far ? issueId : relatedId;
  return { far, other: otherId ? namedIssue(s, otherId, seesAll) : 'an issue' };
}

/**
 * A one-line, human description of a change ("status Todo → Done"), for activity feeds and MCP results. With
 * `viewerIssueId` (an issue's own feed), a relation reads from that issue's side: on the blocked issue, "marked as
 * blocked by SLATE-1" rather than "marked as blocking" itself.
 */
export function describeChange(s: MemoryStore, c: Change, viewerIssueId?: string, seesAll = false): string {
  if (c.op === 'delete') {
    if (c.entityType === 'issues') return 'permanently deleted the issue';
    const noun = NOUNS[c.entityType] ?? c.entityType.replace(/s$/, '');
    return `permanently deleted ${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;
  }
  if (c.entityType === 'comments') {
    if (c.op === 'insert') return `commented: "${short(String(c.diff.body?.[1] ?? ''))}"`;
    if (c.diff.deletedAt) return 'deleted a comment';
    return 'edited a comment';
  }
  if (c.op === 'insert' && c.entityType === 'labels') return `created label "${short(String(c.diff.name?.[1] ?? ''))}"`;
  if (c.op === 'insert' && c.entityType === 'relations') {
    const { far, other } = relationEnds(s, c, viewerIssueId, seesAll);
    const kind = c.diff.kind?.[1];
    if (kind === 'blocks') return far ? `marked as blocked by ${other}` : `marked as blocking ${other}`;
    if (kind === 'duplicate_of') return far ? `marked ${other} as a duplicate of this` : `marked as duplicate of ${other}`;
    return `related to ${other}`;
  }
  if (c.op === 'insert' && c.entityType === 'attachments') return `attached "${short(String(c.diff.title?.[1] ?? ''))}"`;
  if (c.entityType === 'attachments' && c.diff.deletedAt) {
    return `removed attachment "${short(String(s.get('attachments', c.entityId)?.title ?? ''))}"`;
  }
  if (c.entityType === 'issues' && c.op === 'update' && c.diff.projectId) return describeMove(s, c);
  const kind = NAMED[c.entityType];
  if (c.op === 'insert' && kind) return `created ${kind} "${short(String(c.diff.name?.[1] ?? ''))}"`;
  if (c.op === 'insert') return c.entityType === 'issues' ? 'created the issue' : `created ${c.entityType.replace(/s$/, '')}`;
  if (c.diff.deletedAt && c.entityType === 'labels') {
    // Labels have no trash: a deleted label is gone for good (taken off every issue).
    const name = short(String(c.diff.name?.[1] ?? s.get('labels', c.entityId)?.name ?? ''));
    return c.diff.deletedAt[1] === null ? `restored label "${name}"` : `deleted label "${name}"`;
  }
  if (c.entityType === 'relations' && c.diff.deletedAt) {
    const { other } = relationEnds(s, c, viewerIssueId, seesAll);
    return `${c.diff.deletedAt[1] === null ? 'restored' : 'removed'} relation to ${other}`;
  }
  if (kind && c.diff.deletedAt) {
    // These have no restore: a deletedAt change is always a delete. (How many issues moved is not in a single change.)
    const row = s.get(c.entityType, c.entityId) as { name?: string } | undefined;
    return `deleted ${kind} "${short(String(row?.name ?? ''))}"`;
  }
  if (c.diff.deletedAt) return c.diff.deletedAt[1] === null ? 'restored it from the trash' : 'moved it to the trash';
  const parts = Object.entries(c.diff)
    .filter(([field]) => !SKIP.has(field) && field !== 'parentId' && field !== 'milestoneId' && !(kind && field === 'name'))
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([field, [before, after]]) => fieldChange(s, field, before, after))
    .filter((p): p is string => p !== null);
  // The parent reads as its own clause: "set parent to SLATE-1" / "removed the parent".
  const parent = c.diff.parentId;
  const parentPart = parent ? (typeof parent[1] === 'string' ? `set parent to ${namedIssue(s, parent[1], seesAll)}` : 'removed the parent') : null;
  const ms = c.diff.milestoneId;
  const milestonePart = ms ? (typeof ms[1] === 'string' ? `set milestone to ${s.get('milestones', ms[1])?.name ?? 'a deleted milestone'}` : 'removed the milestone') : null;
  const renamed = kind && c.diff.name ? `renamed ${kind} to "${short(String(c.diff.name[1]))}"` : null;
  const sentence = [renamed, parts.length ? `changed ${parts.join(', ')}` : null, parentPart, milestonePart].filter(Boolean).join('; ');
  return sentence || 'updated it';
}

export const DESCRIPTION_EDIT = 'changed the description';
const COALESCE_MS = 10 * 60 * 1000;

export interface ActivityLine {
  at: number;
  actorName: string;
  actorKind: string;
  summary: string;
}

/**
 * The description saves itself while someone types (800 ms after each pause), so one sitting leaves many
 * "changed the description" entries. Consecutive ones by the same actor, each within 10 minutes of the previous one,
 * collapse into one: the latest, passed through `merge(first, latest)` (the issue page keeps the first row's React key).
 * `items` are oldest first; `line` reads an item's activity, or undefined for items that never coalesce (comments).
 * Display only: the activity log keeps every change. Used by the issue page and MCP `get_issue`.
 */
export function coalesceDescriptionEdits<T>(items: T[], line: (item: T) => ActivityLine | undefined, merge: (first: T, latest: T) => T = (_first, latest) => latest): T[] {
  const out: T[] = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    const a = line(item);
    const p = prev === undefined ? undefined : line(prev);
    if (
      a && p &&
      a.summary === DESCRIPTION_EDIT && p.summary === DESCRIPTION_EDIT &&
      a.actorName === p.actorName && a.actorKind === p.actorKind && a.at - p.at <= COALESCE_MS
    ) {
      out[out.length - 1] = merge(prev, item);
      continue;
    }
    out.push(item);
  }
  return out;
}
