import { seesEverything } from '../../shared/access';
import { coalesceDescriptionEdits, describeChange } from '../../shared/activity';
import { branchName, formatIssueId } from '../../shared/ids';
import { actorLabel, assigneeOut } from '../../shared/members';
import type { MemoryStore } from '../../shared/memory-store';
import { childrenOf, commentsFor, issueRef, milestoneProgress, relationsFor, subIssueProgress, type RelatedIssue } from '../../shared/queries';
import { PRIORITY_LABELS, type AttachmentRow, type CommentRow, type IssueRow, type LabelRow, type MilestoneRow, type ProjectRow } from '../../shared/schema';
import { live } from '../../shared/mutators/common';
import type { Change } from '../../shared/tx';
import { ToolInputError, type ToolContext } from './context';

export interface IssueSummary {
  id: string;
  uuid: string;
  title: string;
  project: string;
  status: string;
  statusCategory: string;
  type: string;
  priority: string;
  assignee: string | null;
  labels: string[];
  milestone: string | null;
  inTrash: boolean;
  updatedAt: string;
  url: string;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export const issueUrl = (ctx: ToolContext, project: ProjectRow, issue: IssueRow) =>
  `${ctx.env.PUBLIC_ORIGIN}/w/${ctx.workspace.slug}/i/${issueRef(project, issue)}`;

export const projectUrl = (ctx: ToolContext, project: ProjectRow) => `${ctx.env.PUBLIC_ORIGIN}/w/${ctx.workspace.slug}/p/${project.key}`;

export function issueSummary(s: MemoryStore, ctx: ToolContext, issue: IssueRow): IssueSummary {
  const project = s.get('projects', issue.projectId)!;
  const status = s.get('statuses', issue.statusId);
  return {
    id: issueIdOf(s, issue),
    uuid: issue.id,
    title: issue.title,
    project: project.key,
    status: status?.name ?? 'Unknown',
    statusCategory: status?.category ?? 'unstarted',
    type: s.get('issueTypes', issue.typeId)?.name ?? 'Unknown',
    priority: PRIORITY_LABELS[issue.priority],
    assignee: assigneeOut(s, issue.assigneeId, ctx.props.userId, issue.projectId),
    labels: issue.labelIds.map((id) => s.get('labels', id)).filter((l): l is LabelRow => !!l && l.deletedAt === null).map((l) => l.name),
    milestone: issue.milestoneId === null ? null : (s.get('milestones', issue.milestoneId)?.name ?? null),
    inTrash: issue.deletedAt !== null,
    updatedAt: iso(issue.updatedAt)!,
    url: issueUrl(ctx, project, issue),
  };
}

/** "SLATE-12" for an issue, in whatever project it lives in now; the uuid before the server numbers it. */
export function issueIdOf(s: MemoryStore, issue: IssueRow): string {
  const project = s.get('projects', issue.projectId);
  return issue.number === null || !project ? issue.id : formatIssueId(project.key, issue.number);
}

/** An issue's relations as id lists. Trashed related issues are kept: they still render with their own id (FM-41). */
export function relationsOut(s: MemoryStore, issueId: string) {
  const ids = (list: RelatedIssue[]) => list.map((r) => issueIdOf(s, r.issue));
  const r = relationsFor(s, issueId);
  return { blocks: ids(r.blocks), blockedBy: ids(r.blockedBy), related: ids(r.related), duplicateOf: ids(r.duplicateOf), duplicates: ids(r.duplicates) };
}

/** Uploaded files are served from this app, so their stored path is made absolute for agents. */
export const attachmentOut = (ctx: ToolContext, a: AttachmentRow) => ({
  id: a.id,
  kind: a.kind,
  title: a.title,
  url: a.kind === 'file' ? `${ctx.env.PUBLIC_ORIGIN}${a.url}` : a.url,
  createdAt: iso(a.createdAt),
});

export const attachmentsOut = (s: MemoryStore, ctx: ToolContext, issueId: string) =>
  live(s.find('attachments', { issueId }))
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
    .map((a) => attachmentOut(ctx, a));

export const commentOut = (c: CommentRow) => ({
  id: c.id,
  author: c.authorName,
  authorKind: c.authorKind,
  body: c.body,
  createdAt: iso(c.createdAt),
  editedAt: iso(c.editedAt),
});

/** `viewerIssueId`: an issue's own activity, where relations read from that issue's side. */
export const activityOut = (s: MemoryStore, c: Change, viewerId: string, viewerIssueId?: string, seesAll = false) => ({
  at: iso(c.ts),
  actorName: actorLabel(s, c.actor, viewerId),
  actorKind: c.actor.kind,
  summary: describeChange(s, c, viewerIssueId, seesAll),
});

/** Newest first, at most 20, with a sitting's description saves as one entry (as on the issue page). */
function recentActivity(s: MemoryStore, issueId: string, newestFirst: Change[], viewerId: string, seesAll: boolean) {
  const lines = [...newestFirst].reverse().map((c) => ({ c, line: { at: c.ts, actorName: actorLabel(s, c.actor, viewerId), actorKind: c.actor.kind, summary: describeChange(s, c, issueId, seesAll) } }));
  return coalesceDescriptionEdits(lines, (x) => x.line)
    .reverse()
    .slice(0, 20)
    .map(({ c, line }) => ({ at: iso(c.ts), actorName: line.actorName, actorKind: line.actorKind, summary: line.summary }));
}

export function issueDetail(s: MemoryStore, ctx: ToolContext, issue: IssueRow, activity: Change[]) {
  const project = s.get('projects', issue.projectId)!;
  const parent = issue.parentId === null ? undefined : s.get('issues', issue.parentId);
  return {
    ...issueSummary(s, ctx, issue),
    description: issue.description,
    branchName: issue.number === null ? null : branchName(project.key, issue.number, issue.title),
    estimate: issue.estimate,
    dueDate: issue.dueDate,
    createdAt: iso(issue.createdAt),
    startedAt: iso(issue.startedAt),
    completedAt: iso(issue.completedAt),
    parent: parent ? issueIdOf(s, parent) : null,
    subIssues: childrenOf(s, issue.id).map((c) => ({ id: issueIdOf(s, c), title: c.title, status: s.get('statuses', c.statusId)?.name ?? 'Unknown' })),
    progress: subIssueProgress(s, issue.id),
    relations: relationsOut(s, issue.id),
    attachments: attachmentsOut(s, ctx, issue.id),
    comments: commentsFor(s, issue.id).map(commentOut),
    activity: recentActivity(s, issue.id, activity, ctx.props.userId, seesEverything(ctx.viewer.role)),
  };
}

export const issueLine = (i: IssueSummary) =>
  `- **${i.id}** ${i.title} — ${i.status} · ${i.type} · ${i.priority}${i.labels.length ? ` · ${i.labels.join(', ')}` : ''}${i.inTrash ? ' · in trash' : ''}`;

export const labelOut = (s: MemoryStore, l: LabelRow) => ({
  name: l.name,
  color: l.color,
  scope: l.projectId === null ? 'workspace' : (s.get('projects', l.projectId)?.key ?? 'unknown'),
});

/** A milestone with its dates and progress. `percent` is null when there is nothing to count (no issues, or all canceled). */
export const milestoneOut = (s: MemoryStore, m: MilestoneRow) => ({
  name: m.name,
  project: s.get('projects', m.projectId)?.key ?? 'unknown',
  description: m.description,
  startDate: m.startDate,
  targetDate: m.targetDate,
  progress: milestoneProgress(s, m.id),
});

export function progressText(p: ReturnType<typeof milestoneProgress>): string {
  if (p.total === 0) return 'No issues';
  if (p.percent === null) return `${p.total} issue${p.total === 1 ? '' : 's'}, all canceled`;
  return `${p.percent}% (${p.completed} of ${p.total - p.canceled} done${p.canceled ? `, ${p.canceled} canceled` : ''})`;
}

export function paginate<T>(items: T[], limit = 50, cursor?: string | null): { page: T[]; nextCursor: string | null } {
  const size = Math.min(Math.max(limit, 1), 200);
  let offset = 0;
  if (cursor) {
    offset = Number.parseInt(atob(cursor), 10);
    if (!Number.isInteger(offset) || offset < 0) throw new ToolInputError('That cursor is not valid. Start again without one.');
  }
  const page = items.slice(offset, offset + size);
  return { page, nextCursor: offset + size < items.length ? btoa(String(offset + size)) : null };
}
