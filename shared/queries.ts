import { formatIssueId, isUuid, parseIssueRef } from './ids';
import type { MemoryStore } from './memory-store';
import { bySortOrder, live } from './mutators/common';
import type { CommentRow, IssueRow, IssueTypeRow, LabelRow, MilestoneRow, Priority, ProjectRow, RelationRow, StatusCategory, StatusRow } from './schema';

export const projectsList = (s: MemoryStore): ProjectRow[] => live(s.find('projects')).sort(bySortOrder);

/** Projects in sidebar order with archived ones last: they stay valid targets (move, create) but never the default. */
export const projectsArchivedLast = (s: MemoryStore): ProjectRow[] => {
  const all = projectsList(s);
  return [...all.filter((p) => p.state !== 'archived'), ...all.filter((p) => p.state === 'archived')];
};

/** The project to open or create in when none is asked for: the first non-archived one, else the first at all. */
export const firstActiveProject = (s: MemoryStore): ProjectRow | undefined => projectsArchivedLast(s)[0];

/** A project's name for a list of choices: "App (Archived)" when archived. */
export const projectChoiceLabel = (p: ProjectRow): string => (p.state === 'archived' ? `${p.name} (Archived)` : p.name);

/** The live project whose current key this is. */
const projectByCurrentKey = (s: MemoryStore, key: string): ProjectRow | undefined =>
  live(s.find('projects', { key: key.toUpperCase() }))[0];

/** The live project that used to have this key, via a live `keyAliases` row (FM-46). */
export function projectByKeyAlias(s: MemoryStore, key: string): ProjectRow | undefined {
  for (const alias of live(s.find('keyAliases', { alias: key.toUpperCase() }))) {
    const project = s.get('projects', alias.projectId);
    if (project && project.deletedAt === null) return project;
  }
  return undefined;
}

/** A project by its current key, else by an old key it was renamed from. */
export const projectByKey = (s: MemoryStore, key: string): ProjectRow | undefined => projectByCurrentKey(s, key) ?? projectByKeyAlias(s, key);

export const statusesFor = (s: MemoryStore, projectId: string): StatusRow[] =>
  live(s.find('statuses', { projectId })).sort(bySortOrder);

export const milestonesFor = (s: MemoryStore, projectId: string): MilestoneRow[] =>
  live(s.find('milestones', { projectId })).sort(bySortOrder);

export const issueTypesList = (s: MemoryStore): IssueTypeRow[] => live(s.find('issueTypes')).sort(bySortOrder);

export const issuesFor = (s: MemoryStore, projectId: string): IssueRow[] =>
  live(s.find('issues', { projectId })).sort(bySortOrder);

export const labelsFor = (s: MemoryStore, projectId: string | null): LabelRow[] => {
  const byName = (a: LabelRow, b: LabelRow) => a.name.localeCompare(b.name);
  const workspace = live(s.find('labels', { projectId: null })).sort(byName);
  return projectId ? [...workspace, ...live(s.find('labels', { projectId })).sort(byName)] : workspace;
};

export const commentsFor = (s: MemoryStore, issueId: string): CommentRow[] =>
  live(s.find('comments', { issueId })).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

/** The issue an old id (from before a move) points at, via a live `issueAliases` row. Includes deleted issues. */
export function issueByAlias(s: MemoryStore, key: string, number: number): IssueRow | undefined {
  const alias = live(s.find('issueAliases', { legacyId: formatIssueId(key, number).toUpperCase() }))[0];
  return alias ? s.get('issues', alias.issueId) : undefined;
}

/**
 * Accepts `KEY-n` or an issue id (optimistic issues have no number yet), or an old id from before a move or a key
 * rename. In the order of spec §5: the current key, then an exact moved-issue alias, then the project's other keys.
 * Includes deleted issues.
 *
 * A project's keys (its current one and every alias row, soft-deleted too: those are keys it once had) share one
 * numbering, so once KEY names a project, `KEY-n` may also be a moved-out issue whose alias was written under a
 * different key of that project (APP-1 moved out while the key was CORE, then renamed back).
 */
export function findIssue(s: MemoryStore, ref: string): IssueRow | undefined {
  if (isUuid(ref)) return s.get('issues', ref);
  const parsed = parseIssueRef(ref);
  if (!parsed) return undefined;
  const numbered = (projectId: string) => s.find('issues', { projectId, number: parsed.number })[0];
  const home = projectByCurrentKey(s, parsed.key);
  const exact = (home ? numbered(home.id) : undefined) ?? issueByAlias(s, parsed.key, parsed.number);
  if (exact) return exact;
  const project = home ?? projectByKeyAlias(s, parsed.key);
  if (!project) return undefined;
  const renamed = home ? undefined : numbered(project.id);
  if (renamed) return renamed;
  for (const key of [project.key, ...s.find('keyAliases', { projectId: project.id }).map((a) => a.alias)]) {
    const moved = issueByAlias(s, key, parsed.number);
    if (moved) return moved;
  }
  return undefined;
}

export const issueRef = (project: ProjectRow, issue: IssueRow): string =>
  issue.number === null ? issue.id : formatIssueId(project.key, issue.number);

export interface IssueFilter {
  projectIds?: string[];
  statusIds?: string[];
  categories?: StatusCategory[];
  typeIds?: string[];
  /** Matches issues carrying any of these labels. */
  labelIds?: string[];
  priorities?: Priority[];
  assigneeId?: string | null;
  /** Issues this user (or actor id) created. */
  creatorId?: string;
  milestoneId?: string;
  text?: string;
  updatedSince?: number;
  includeDeleted?: boolean;
}

export function searchIssues(s: MemoryStore, f: IssueFilter): IssueRow[] {
  const needle = f.text?.trim().toLowerCase();
  return s
    .find('issues')
    .filter((i) => f.includeDeleted || i.deletedAt === null)
    .filter((i) => !f.projectIds || f.projectIds.includes(i.projectId))
    .filter((i) => !f.statusIds || f.statusIds.includes(i.statusId))
    .filter((i) => !f.categories || f.categories.includes(s.get('statuses', i.statusId)?.category as StatusCategory))
    .filter((i) => !f.typeIds || f.typeIds.includes(i.typeId))
    .filter((i) => !f.priorities || f.priorities.includes(i.priority))
    .filter((i) => !f.labelIds || f.labelIds.some((id) => i.labelIds.includes(id)))
    .filter((i) => f.assigneeId === undefined || i.assigneeId === f.assigneeId)
    .filter((i) => f.creatorId === undefined || i.creatorId === f.creatorId)
    .filter((i) => f.milestoneId === undefined || i.milestoneId === f.milestoneId)
    .filter((i) => f.updatedSince === undefined || i.updatedAt >= f.updatedSince)
    .filter((i) => !needle || i.title.toLowerCase().includes(needle) || i.description.toLowerCase().includes(needle))
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
}

/** Live children of an issue, in list order. */
export const childrenOf = (s: MemoryStore, issueId: string): IssueRow[] =>
  live(s.find('issues', { parentId: issueId })).sort(bySortOrder);

/** Sub-issue progress: canceled and trashed children are not counted at all. */
export function subIssueProgress(s: MemoryStore, issueId: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const child of childrenOf(s, issueId)) {
    const category = s.get('statuses', child.statusId)?.category;
    if (category === 'canceled') continue;
    total += 1;
    if (category === 'completed') done += 1;
  }
  return { done, total };
}

export interface RelatedIssue {
  issue: IssueRow;
  relationId: string;
}

export interface IssueRelations {
  blocks: RelatedIssue[];
  blockedBy: RelatedIssue[];
  related: RelatedIssue[];
  duplicateOf: RelatedIssue[];
  duplicates: RelatedIssue[];
}

/** Relations of one issue, grouped from its point of view. Trashed related issues are kept (FM-41). */
export function relationsFor(s: MemoryStore, issueId: string): IssueRelations {
  const out: IssueRelations = { blocks: [], blockedBy: [], related: [], duplicateOf: [], duplicates: [] };
  const byAge = (a: RelationRow, b: RelationRow) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
  const push = (bucket: RelatedIssue[], relation: RelationRow, otherId: string) => {
    // A row whose other issue is missing is skipped. Issues are only ever soft-deleted, so that cannot happen today.
    const issue = s.get('issues', otherId);
    if (issue) bucket.push({ issue, relationId: relation.id });
  };
  for (const r of live(s.find('relations', { issueId })).sort(byAge)) {
    if (r.kind === 'blocks') push(out.blocks, r, r.relatedIssueId);
    else if (r.kind === 'related') push(out.related, r, r.relatedIssueId);
    else push(out.duplicateOf, r, r.relatedIssueId);
  }
  for (const r of live(s.find('relations', { relatedIssueId: issueId })).sort(byAge)) {
    if (r.kind === 'blocks') push(out.blockedBy, r, r.issueId);
    else if (r.kind === 'related') push(out.related, r, r.issueId);
    else push(out.duplicates, r, r.issueId);
  }
  return out;
}

/** Whether an issue still holds up what it blocks: live, and neither completed nor canceled. */
export function isOpenIssue(s: MemoryStore, issue: IssueRow): boolean {
  const category = s.get('statuses', issue.statusId)?.category;
  return issue.deletedAt === null && category !== 'completed' && category !== 'canceled';
}

/** The open issues blocking this one (a live `blocks` relation pointing at it), oldest relation first. Empty: not blocked. */
export function blockersOf(s: MemoryStore, issueId: string): IssueRow[] {
  return live(s.find('relations', { relatedIssueId: issueId, kind: 'blocks' }))
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
    .flatMap((r) => {
      const blocker = s.get('issues', r.issueId);
      return blocker && isOpenIssue(s, blocker) ? [blocker] : [];
    });
}

export interface MilestoneProgress {
  total: number;
  completed: number;
  canceled: number;
  open: number;
  /** completed / (total - canceled), rounded; null when nothing is left to count (no issues, or all canceled). */
  percent: number | null;
}

/** Progress of a milestone over its live issues. Trashed issues are not counted; canceled ones count in `total` only. */
export function milestoneProgress(s: MemoryStore, milestoneId: string): MilestoneProgress {
  let completed = 0;
  let canceled = 0;
  const issues = live(s.find('issues', { milestoneId }));
  for (const issue of issues) {
    const category = s.get('statuses', issue.statusId)?.category;
    if (category === 'completed') completed += 1;
    else if (category === 'canceled') canceled += 1;
  }
  return progressFrom(issues.length, completed, canceled);
}

/** A milestone's progress from its live issue counts (`milestoneProgress`, and the insights index that counts in one pass). */
export function progressFrom(total: number, completed: number, canceled: number): MilestoneProgress {
  const counted = total - canceled;
  return { total, completed, canceled, open: total - completed - canceled, percent: counted === 0 ? null : Math.round((completed / counted) * 100) };
}
