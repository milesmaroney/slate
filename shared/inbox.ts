import { actorLabel } from './members';
import { coalesceDescriptionEdits, describeChange, type ActivityLine } from './activity';
import { issueLabel } from './mutators/issue';
import type { MemoryStore } from './memory-store';
import type { Actor, Change } from './tx';

export const INBOX_MAX_ISSUES = 200;
export const INBOX_MAX_ENTRIES = 5;
export const INBOX_MAX_ACTORS = 3;
/** The most recent changes the Durable Object scans for one inbox. Older ones in the window are not shown, and `count` understates. */
export const INBOX_SCAN_LIMIT = 5000;

export interface InboxItem {
  issueId: string;
  issueRef: string;
  title: string;
  projectKey: string;
  inTrash: boolean;
  latestSeq: number;
  latestAt: number;
  /** Qualifying changes in the window, a sitting's description saves counting once. */
  count: number;
  /** Distinct, newest first, at most 3. */
  actors: { kind: Actor['kind']; name: string }[];
  /** Newest first, at most 5, worded from this issue's side. */
  entries: { seq: number; at: number; actorName: string; actorKind: string; summary: string }[];
}

/** The issues a change is about: the issue itself, a comment's or attachment's issue, both ends of a relation. Empty once the rows are purged. */
export function issuesOf(s: MemoryStore, c: Change): string[] {
  if (c.op === 'delete') return [];
  switch (c.entityType) {
    case 'issues':
      return s.get('issues', c.entityId) ? [c.entityId] : [];
    case 'comments':
    case 'attachments': {
      const issueId = s.get(c.entityType, c.entityId)?.issueId;
      return issueId && s.get('issues', issueId) ? [issueId] : [];
    }
    case 'relations': {
      const row = s.get('relations', c.entityId);
      return row ? [row.issueId, row.relatedIssueId].filter((id, i, all) => all.indexOf(id) === i && s.get('issues', id)) : [];
    }
    default:
      return [];
  }
}

/** The tables whose changes are news about an issue. */
export const INBOX_TABLES: readonly string[] = ['issues', 'comments', 'relations', 'attachments'];

/**
 * True when a change belongs in `userId`'s inbox: made by an agent, GitHub or another person (never the user, never the
 * system's housekeeping) to an issue, its comments, relations or attachments, and not a `skip` placeholder. The Durable
 * Object's scan (`WorkspaceDO.inbox`) pre-filters in SQL with the same rule; `buildInbox`'s callers and the client's live
 * merge (`mergeInbox`) apply this.
 */
export function isInboxChange(c: Change, userId: string): boolean {
  if (c.op === 'skip' || !INBOX_TABLES.includes(c.entityType)) return false;
  return c.actor.kind === 'agent' || c.actor.kind === 'github' || (c.actor.kind === 'user' && c.actor.id !== userId);
}

/**
 * When `userId`'s inbox starts: their `members` row's `createdAt` (when they joined), or 0 with no row (no filter). A
 * new member's first inbox isn't the workspace's last 30 days; changes from before they joined never reach it.
 * `buildInbox` and `mergeInbox` apply it, so the server and the client's live merge agree.
 */
export function inboxStart(s: Pick<MemoryStore, 'get'>, userId: string): number {
  return s.get('members', userId)?.createdAt ?? 0;
}

type Entry = InboxItem['entries'][number];

function entryOf(s: MemoryStore, c: Change, issueId: string, viewerId: string, seesAll: boolean): Entry {
  return { seq: c.seq, at: c.ts, actorName: actorLabel(s, c.actor, viewerId), actorKind: c.actor.kind, summary: describeChange(s, c, issueId, seesAll) };
}

const sameActor = (a: { kind: string; name: string }, kind: string, name: string) => a.kind === kind && a.name === name;

/** The item for an issue from its entries (newest first, description saves already coalesced). */
function itemFor(s: MemoryStore, issueId: string, newestFirst: Entry[], count: number): InboxItem {
  const issue = s.get('issues', issueId)!;
  const project = s.get('projects', issue.projectId);
  // Actors are de-duplicated by (kind, name) on purpose: two tokens or sessions with the same display name read as one actor.
  const actors: InboxItem['actors'] = [];
  for (const e of newestFirst) {
    if (actors.length < INBOX_MAX_ACTORS && !actors.some((a) => sameActor(a, e.actorKind, e.actorName))) actors.push({ kind: e.actorKind as Actor['kind'], name: e.actorName });
  }
  const latest = newestFirst[0];
  return {
    issueId,
    issueRef: issueLabel(s, issueId),
    title: issue.title,
    projectKey: project?.key ?? '',
    inTrash: issue.deletedAt !== null,
    latestSeq: latest.seq,
    latestAt: latest.at,
    count,
    actors,
    entries: newestFirst.slice(0, INBOX_MAX_ENTRIES),
  };
}

/**
 * One item per issue from the changes someone else made to it (oldest first or any order; they are sorted by seq).
 * Issues the store no longer has (purged) are skipped, as are changes whose row is gone, and changes from before the
 * viewer joined (`inboxStart`).
 */
export function buildInbox(s: MemoryStore, changes: Change[], viewerId: string, maxIssues = INBOX_MAX_ISSUES, seesAll = false): InboxItem[] {
  const byIssue = new Map<string, Change[]>();
  const start = inboxStart(s, viewerId);
  for (const c of [...changes].sort((a, b) => a.seq - b.seq)) {
    if (c.ts < start) continue;
    for (const issueId of issuesOf(s, c)) {
      const list = byIssue.get(issueId);
      if (list) list.push(c);
      else byIssue.set(issueId, [c]);
    }
  }
  const items: InboxItem[] = [];
  for (const [issueId, list] of byIssue) {
    const merged = coalesceDescriptionEdits(list.map((c) => entryOf(s, c, issueId, viewerId, seesAll)), (e): ActivityLine => e);
    items.push(itemFor(s, issueId, [...merged].reverse(), merged.length));
  }
  return items.sort((a, b) => b.latestSeq - a.latestSeq).slice(0, maxIssues);
}

/** `item` with one newer change folded in, as `buildInbox` would have built it with that change included. */
function withChange(s: MemoryStore, item: InboxItem, c: Change, issueId: string, viewerId: string, seesAll: boolean): InboxItem {
  const entry = entryOf(s, c, issueId, viewerId, seesAll);
  const [newest] = item.entries;
  // The same coalescing rule as buildInbox: a description save right after the same actor's last one replaces it.
  const coalesced = newest !== undefined && coalesceDescriptionEdits([newest, entry], (e) => e).length === 1;
  const older = coalesced ? item.entries.slice(1) : item.entries;
  const actors = [{ kind: c.actor.kind, name: entry.actorName }, ...item.actors.filter((a) => !sameActor(a, c.actor.kind, entry.actorName))].slice(0, INBOX_MAX_ACTORS);
  const fresh = itemFor(s, issueId, [entry], 1);
  return { ...fresh, count: item.count + (coalesced ? 0 : 1), actors, entries: [entry, ...older].slice(0, INBOX_MAX_ENTRIES) };
}

/**
 * The live counterpart of `buildInbox`: folds changes a replica has just applied into `items`. `s` is the store after
 * them. A change already in an item (seq at or below its latestSeq), at or below `seenSeq` (the newest change the
 * fetch had seen), or from before the viewer joined (`inboxStart`), is skipped. A purged issue (a `delete` of its
 * row) loses its item. Returns `items` itself when nothing changed.
 */
export function mergeInbox(s: MemoryStore, items: InboxItem[], changes: Change[], userId: string, seenSeq = 0, seesAll = false): InboxItem[] {
  const byIssue = new Map(items.map((i) => [i.issueId, i]));
  const start = inboxStart(s, userId);
  let changed = false;
  for (const c of [...changes].sort((a, b) => a.seq - b.seq)) {
    if (c.op === 'delete' && c.entityType === 'issues') {
      changed = byIssue.delete(c.entityId) || changed;
      continue;
    }
    if (c.seq <= seenSeq || c.ts < start || !isInboxChange(c, userId)) continue;
    for (const issueId of issuesOf(s, c)) {
      const item = byIssue.get(issueId);
      if (item && c.seq <= item.latestSeq) continue;
      byIssue.set(issueId, item ? withChange(s, item, c, issueId, userId, seesAll) : itemFor(s, issueId, [entryOf(s, c, issueId, userId, seesAll)], 1));
      changed = true;
    }
  }
  if (!changed) return items;
  return [...byIssue.values()].sort((a, b) => b.latestSeq - a.latestSeq).slice(0, INBOX_MAX_ISSUES);
}
