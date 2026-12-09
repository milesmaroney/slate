import type { Visibility } from './access';
import type { Role } from './roles';
import type { GroupBy, Layout, OrderBy, ViewFilters } from './view-query';

export const STATUS_CATEGORIES = ['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

export const ISSUE_TYPE_ICONS = ['sparkles', 'bug', 'check', 'wrench', 'arrow-up', 'flag', 'bolt', 'book', 'beaker', 'shield', 'star'] as const;
export type IssueTypeIcon = (typeof ISSUE_TYPE_ICONS)[number];

export const PRIORITIES = [0, 1, 2, 3, 4] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_LABELS: Record<Priority, string> = { 0: 'No priority', 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };

interface BaseRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface ProjectRow extends BaseRow {
  name: string;
  key: string;
  description: string;
  icon: string | null;
  color: string;
  state: 'active' | 'paused' | 'archived';
  nextNumber: number;
  sortOrder: string;
  /** Open: every workspace member sees it. Restricted: only the owner, admins and the people in `projectMembers`. */
  visibility: Visibility;
}

export interface StatusRow extends BaseRow {
  projectId: string;
  name: string;
  color: string;
  category: StatusCategory;
  sortOrder: string;
}

export interface IssueTypeRow extends BaseRow {
  name: string;
  icon: IssueTypeIcon;
  color: string;
  sortOrder: string;
}

export interface IssueRow extends BaseRow {
  projectId: string;
  number: number | null;
  title: string;
  description: string;
  typeId: string;
  statusId: string;
  priority: Priority;
  estimate: number | null;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  milestoneId: string | null;
  labelIds: string[];
  dueDate: string | null;
  sortOrder: string;
  startedAt: number | null;
  completedAt: number | null;
  canceledAt: number | null;
}

export interface CommentRow extends BaseRow {
  issueId: string;
  parentCommentId: string | null;
  authorKind: 'user' | 'agent' | 'github' | 'system';
  authorId: string;
  authorName: string;
  body: string;
  editedAt: number | null;
}

export interface LabelRow extends BaseRow {
  name: string;
  color: string;
  /** null = workspace-wide label. */
  projectId: string | null;
}

export const RELATION_KINDS = ['blocks', 'related', 'duplicate_of'] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];
export interface RelationRow extends BaseRow {
  issueId: string;
  relatedIssueId: string;
  kind: RelationKind;
}

export type AttachmentKind = 'file' | 'link' | 'pull_request' | 'commit';
export interface AttachmentRow extends BaseRow {
  issueId: string;
  kind: AttachmentKind;
  title: string;
  url: string;
  r2Key: string | null;
  size: number | null;
  mime: string | null;
  meta: Record<string, unknown>;
}

/** Old issue IDs (from before a move between projects) that keep resolving to the moved issue. */
export interface IssueAliasRow extends BaseRow {
  /** Uppercase, e.g. "APP-12". */
  legacyId: string;
  issueId: string;
}

export interface MilestoneRow extends BaseRow {
  projectId: string;
  name: string;
  description: string;
  /** YYYY-MM-DD. */
  startDate: string | null;
  /** YYYY-MM-DD. */
  targetDate: string | null;
  sortOrder: string;
}

/** Old project keys (from before a rename) that keep resolving to the renamed project. */
export interface KeyAliasRow extends BaseRow {
  /** Uppercase, e.g. "APP". */
  alias: string;
  projectId: string;
}

/** What a saved view stores. The project scope lives on the row, not in the query. */
export type StoredViewQuery = { filters: ViewFilters; groupBy: GroupBy; orderBy: OrderBy; layout: Layout; showSubIssues?: boolean };
export interface ViewRow extends BaseRow {
  name: string;
  /** null = workspace-wide view. */
  projectId: string | null;
  query: StoredViewQuery;
  sortOrder: string;
}

/** One person's read marker for one issue's inbox row. id = `${userId}:${issueId}` (the primary key). */
export interface InboxReadRow extends BaseRow {
  userId: string;
  issueId: string;
  /** The highest change seq on the issue the person has seen. The issue is unread while a newer change exists. */
  readSeq: number;
}

/**
 * A display mirror of D1's memberships (FM-115): `id` is the user id, `createdAt` when they joined. Only the Worker
 * writes it. A removed person keeps their name with `removedAt` set; `deletedAt` is always null.
 */
export interface MemberRow extends BaseRow {
  name: string;
  email: string;
  role: Role;
  removedAt: number | null;
}

/**
 * A person added to a project (id = `${projectId}:${userId}`). Removing sets `deletedAt`; adding again revives the row.
 * Grants access only while the project is restricted, and never matters for admins or the owner.
 */
export interface ProjectMemberRow extends BaseRow {
  projectId: string;
  userId: string;
}

export interface Tables {
  projects: ProjectRow;
  statuses: StatusRow;
  issueTypes: IssueTypeRow;
  issues: IssueRow;
  comments: CommentRow;
  labels: LabelRow;
  relations: RelationRow;
  attachments: AttachmentRow;
  issueAliases: IssueAliasRow;
  milestones: MilestoneRow;
  keyAliases: KeyAliasRow;
  views: ViewRow;
  inboxReads: InboxReadRow;
  members: MemberRow;
  projectMembers: ProjectMemberRow;
}
export type TableName = keyof Tables;

const BASE = ['id', 'createdAt', 'updatedAt', 'deletedAt'] as const;

export const TABLE_COLUMNS: { [T in TableName]: readonly (keyof Tables[T] & string)[] } = {
  projects: [...BASE, 'name', 'key', 'description', 'icon', 'color', 'state', 'nextNumber', 'sortOrder', 'visibility'],
  statuses: [...BASE, 'projectId', 'name', 'color', 'category', 'sortOrder'],
  issueTypes: [...BASE, 'name', 'icon', 'color', 'sortOrder'],
  issues: [
    ...BASE, 'projectId', 'number', 'title', 'description', 'typeId', 'statusId', 'priority', 'estimate',
    'assigneeId', 'creatorId', 'parentId', 'milestoneId', 'labelIds', 'dueDate', 'sortOrder', 'startedAt', 'completedAt', 'canceledAt',
  ],
  comments: [...BASE, 'issueId', 'parentCommentId', 'authorKind', 'authorId', 'authorName', 'body', 'editedAt'],
  labels: [...BASE, 'name', 'color', 'projectId'],
  relations: [...BASE, 'issueId', 'relatedIssueId', 'kind'],
  attachments: [...BASE, 'issueId', 'kind', 'title', 'url', 'r2Key', 'size', 'mime', 'meta'],
  issueAliases: [...BASE, 'legacyId', 'issueId'],
  milestones: [...BASE, 'projectId', 'name', 'description', 'startDate', 'targetDate', 'sortOrder'],
  keyAliases: [...BASE, 'alias', 'projectId'],
  views: [...BASE, 'name', 'projectId', 'query', 'sortOrder'],
  inboxReads: [...BASE, 'userId', 'issueId', 'readSeq'],
  members: [...BASE, 'name', 'email', 'role', 'removedAt'],
  projectMembers: [...BASE, 'projectId', 'userId'],
};
export const TABLE_NAMES = Object.keys(TABLE_COLUMNS) as TableName[];

/** Columns stored as JSON TEXT in SQLite; everywhere else they are plain arrays/objects. */
export const JSON_COLUMNS: { [T in TableName]?: readonly (keyof Tables[T] & string)[] } = {
  issues: ['labelIds'],
  attachments: ['meta'],
  views: ['query'],
};

export function isJsonColumn(table: TableName, column: string): boolean {
  return (JSON_COLUMNS[table] as readonly string[] | undefined)?.includes(column) ?? false;
}

/** SQLite row → typed row: parses JSON columns. */
export function decodeRow<T extends TableName>(table: T, raw: Record<string, unknown>): Tables[T] {
  const cols = JSON_COLUMNS[table] as readonly string[] | undefined;
  if (!cols) return raw as unknown as Tables[T];
  const out: Record<string, unknown> = { ...raw };
  for (const c of cols) if (typeof out[c] === 'string') out[c] = JSON.parse(out[c] as string);
  return out as unknown as Tables[T];
}

/** Typed value → SQLite value. */
export function encodeValue(table: TableName, column: string, value: unknown): unknown {
  return isJsonColumn(table, column) && value !== null && value !== undefined ? JSON.stringify(value) : value;
}

export type SnapshotRows = { [T in TableName]: Tables[T][] };

export interface WorkspaceInfo {
  id: string;
  name: string;
  slug: string;
}

export interface Snapshot {
  schemaVersion: number;
  seq: number;
  workspace: WorkspaceInfo;
  rows: SnapshotRows;
}
