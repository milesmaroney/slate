import * as v from 'valibot';
import { generateKeyBetween } from 'fractional-indexing';
import { hasProjectAccess } from '../access';
import { MutationError } from '../errors';
import { formatIssueId } from '../ids';
import type { IssueRow, MilestoneRow, ProjectRow, StatusRow } from '../schema';
import type { Tx } from '../tx';
import { Description, DueDate, Estimate, Id, IdList, PrioritySchema, Title, bySortOrder, defineMutator, live, reorderKey } from './common';

type Timestamps = Pick<IssueRow, 'startedAt' | 'completedAt' | 'canceledAt'>;

export function statusTimestamps(prev: Timestamps | null, to: StatusRow, now: number): Timestamps {
  const p = prev ?? { startedAt: null, completedAt: null, canceledAt: null };
  return {
    startedAt:
      to.category === 'backlog' || to.category === 'unstarted' ? null : to.category === 'started' ? (p.startedAt ?? now) : p.startedAt,
    completedAt: to.category === 'completed' ? (p.completedAt ?? now) : null,
    canceledAt: to.category === 'canceled' ? (p.canceledAt ?? now) : null,
  };
}

export function projectOrThrow(tx: Tx, id: string): ProjectRow {
  const project = tx.get('projects', id);
  if (!project || project.deletedAt !== null) throw new MutationError('not_found', `No project with id ${id}.`);
  return project;
}

export function trashedMessage(project: ProjectRow, issue: IssueRow): string {
  return `${formatIssueId(project.key, issue.number)} is in the trash. Restore it first.`;
}

/** A live (not trashed) issue, or a MutationError: not_found if missing, invalid if trashed. */
export function liveIssueOrThrow(tx: Tx, id: string): IssueRow {
  const issue = tx.get('issues', id);
  if (!issue) throw new MutationError('not_found', `No issue with id ${id}.`);
  if (issue.deletedAt !== null) {
    const project = tx.get('projects', issue.projectId);
    throw new MutationError('invalid', project ? trashedMessage(project, issue) : `Issue ${id} is in the trash. Restore it first.`);
  }
  return issue;
}

/** "SLATE-3" for an issue (KEY-? before the server numbers it); falls back to the id if its project is missing. */
export function issueLabel(tx: Tx, issueId: string): string {
  const issue = tx.get('issues', issueId);
  const project = issue && tx.get('projects', issue.projectId);
  return issue && project ? formatIssueId(project.key, issue.number) : issueId;
}

/**
 * Validates `parentId` as the new parent of `issueId`: a live issue (any project) that is not the issue itself
 * and not one of its descendants. Walks up from the proposed parent, through trashed ancestors too, so a loop
 * cannot hide behind the trash. The server runs this against its own current state, so racing clients cannot
 * write a cycle (FM-37).
 */
function checkParent(tx: Tx, issueId: string, parentId: string): void {
  if (parentId === issueId) throw new MutationError('invalid', "An issue can't be its own parent.");
  const parent = liveIssueOrThrow(tx, parentId);
  const seen = new Set<string>();
  for (let up: IssueRow | undefined = parent; up && !seen.has(up.id); up = up.parentId ? tx.get('issues', up.parentId) : undefined) {
    if (up.id === issueId) {
      throw new MutationError('invalid', `That would make a loop: ${issueLabel(tx, parentId)} is already under ${issueLabel(tx, issueId)}.`);
    }
    seen.add(up.id);
  }
}

/** Validates label ids for an issue in `project`; returns them de-duplicated in first-seen order. */
export function checkLabels(tx: Tx, project: ProjectRow, ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (out.includes(id)) continue;
    const label = tx.get('labels', id);
    if (!label) throw new MutationError('not_found', `No label with id ${id}.`);
    if (label.deletedAt !== null) throw new MutationError('not_found', 'That label was deleted.');
    if (label.projectId !== null && label.projectId !== project.id) {
      const owner = tx.get('projects', label.projectId);
      throw new MutationError('invalid', `Label "${label.name}" belongs to ${owner?.name ?? 'another project'}, not ${project.name}.`);
    }
    out.push(id);
  }
  return out;
}

/** Validates a milestone for an issue in `project`: it must exist, be live, and belong to that project. */
export function checkMilestone(tx: Tx, project: ProjectRow, id: string): MilestoneRow {
  const milestone = tx.get('milestones', id);
  if (!milestone) throw new MutationError('not_found', `No milestone with id ${id}.`);
  if (milestone.deletedAt !== null) throw new MutationError('not_found', 'That milestone was deleted.');
  if (milestone.projectId !== project.id) {
    const owner = tx.get('projects', milestone.projectId);
    throw new MutationError('invalid', `Milestone "${milestone.name}" is in ${owner?.name ?? 'another project'}, not ${project.name}.`);
  }
  return milestone;
}

function resolveStatus(tx: Tx, project: ProjectRow, statusId?: string): StatusRow {
  const statuses = live(tx.find('statuses', { projectId: project.id })).sort(bySortOrder);
  if (statusId === undefined) {
    const fallback = statuses.find((s) => s.category === 'unstarted') ?? statuses[0];
    if (!fallback) throw new MutationError('invalid', `${project.name} has no statuses.`);
    return fallback;
  }
  const status = statuses.find((s) => s.id === statusId);
  if (!status) {
    throw new MutationError('invalid', `That status is not in ${project.name}. Valid: ${statuses.map((s) => s.name).join(', ')}.`);
  }
  return status;
}

function resolveType(tx: Tx, typeId?: string) {
  const types = live(tx.find('issueTypes')).sort(bySortOrder);
  const type = typeId === undefined ? (types.find((t) => t.name === 'Task') ?? types[0]) : types.find((t) => t.id === typeId);
  if (!type) throw new MutationError('invalid', `Unknown issue type. Valid: ${types.map((t) => t.name).join(', ')}.`);
  return type;
}

/** Only the authoritative store (the Durable Object) hands out numbers; clients show KEY-?. */
function allocateNumber(tx: Tx, project: ProjectRow): number | null {
  if (!tx.authoritative) return null;
  tx.update('projects', project.id, { nextNumber: project.nextNumber + 1 });
  return project.nextNumber;
}

/**
 * An assignee must be a current member (FM-123). Setting the issue's own current assignee again is a no-op and always
 * passes, so other edits to an issue assigned to a former member keep working. `issue` is null on create.
 */
export function checkAssignee(tx: Tx, issue: IssueRow | null, assigneeId: string | null, projectId: string): void {
  if (assigneeId === null || assigneeId === issue?.assigneeId) return;
  const member = tx.get('members', assigneeId);
  if (!member || member.removedAt !== null) throw new MutationError('invalid', 'Assign to a current member.');
  // SLATE-93: and they must be able to see the issue's project (judged from the members mirror and projectMembers).
  if (!hasProjectAccess(tx, assigneeId, projectId)) throw new MutationError('invalid', 'Assign to someone with access to this project.');
}

export const issueCreate = defineMutator({
  args: v.object({
    id: Id,
    projectId: Id,
    title: Title,
    description: v.optional(Description, ''),
    typeId: v.optional(Id),
    statusId: v.optional(Id),
    priority: v.optional(PrioritySchema, 0),
    estimate: v.optional(Estimate, null),
    dueDate: v.optional(DueDate, null),
    assigneeId: v.optional(v.nullable(Id), null),
    labelIds: v.optional(IdList, []),
    parentId: v.optional(v.nullable(Id), null),
    milestoneId: v.optional(v.nullable(Id), null),
  }),
  run({ tx, actor, now }, a) {
    const project = projectOrThrow(tx, a.projectId);
    if (a.parentId !== null) checkParent(tx, a.id, a.parentId);
    if (a.milestoneId !== null) checkMilestone(tx, project, a.milestoneId);
    checkAssignee(tx, null, a.assigneeId, a.projectId);
    const status = resolveStatus(tx, project, a.statusId);
    const type = resolveType(tx, a.typeId);
    const first = live(tx.find('issues', { projectId: project.id })).map((i) => i.sortOrder).sort()[0] ?? null;
    const number = allocateNumber(tx, project);
    tx.insert('issues', {
      id: a.id,
      projectId: project.id,
      number,
      title: a.title,
      description: a.description,
      typeId: type.id,
      statusId: status.id,
      priority: a.priority,
      estimate: a.estimate,
      assigneeId: a.assigneeId,
      creatorId: actor.id,
      parentId: a.parentId,
      milestoneId: a.milestoneId,
      labelIds: checkLabels(tx, project, a.labelIds),
      dueDate: a.dueDate,
      sortOrder: generateKeyBetween(null, first),
      ...statusTimestamps(null, status, now),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

export const issueUpdate = defineMutator({
  args: v.object({
    id: Id,
    title: v.optional(Title),
    description: v.optional(Description),
    typeId: v.optional(Id),
    statusId: v.optional(Id),
    priority: v.optional(PrioritySchema),
    estimate: v.optional(Estimate),
    dueDate: v.optional(DueDate),
    assigneeId: v.optional(v.nullable(Id)),
    addLabelIds: v.optional(IdList),
    removeLabelIds: v.optional(IdList),
    parentId: v.optional(v.nullable(Id)),
    milestoneId: v.optional(v.nullable(Id)),
  }),
  run({ tx, now }, a) {
    const issue = liveIssueOrThrow(tx, a.id);
    if (a.parentId) checkParent(tx, issue.id, a.parentId);
    const project = projectOrThrow(tx, issue.projectId);
    const patch: Partial<IssueRow> = {
      title: a.title,
      description: a.description,
      priority: a.priority,
      estimate: a.estimate,
      dueDate: a.dueDate,
      assigneeId: a.assigneeId,
      parentId: a.parentId,
      milestoneId: a.milestoneId,
    };
    if (a.milestoneId) checkMilestone(tx, project, a.milestoneId);
    if (a.assigneeId !== undefined) checkAssignee(tx, issue, a.assigneeId, issue.projectId);
    if (a.addLabelIds !== undefined || a.removeLabelIds !== undefined) {
      const added = checkLabels(tx, project, a.addLabelIds ?? []);
      const removed = new Set(a.removeLabelIds ?? []);
      const kept = issue.labelIds.filter((id) => !removed.has(id));
      patch.labelIds = [...kept, ...added.filter((id) => !kept.includes(id) && !removed.has(id))];
    }
    if (a.typeId !== undefined) patch.typeId = resolveType(tx, a.typeId).id;
    if (a.statusId !== undefined) {
      const to = resolveStatus(tx, project, a.statusId);
      Object.assign(patch, { statusId: to.id }, statusTimestamps(issue, to, now));
    }
    tx.update('issues', issue.id, patch);
  },
});

export const issueDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, now }, a) {
    const issue = tx.get('issues', a.id);
    if (!issue) throw new MutationError('not_found', `No issue with id ${a.id}.`);
    if (issue.deletedAt === null) tx.update('issues', a.id, { deletedAt: now });
  },
});

export const issueRestore = defineMutator({
  args: v.object({ id: Id }),
  run({ tx }, a) {
    const issue = tx.get('issues', a.id);
    if (!issue) throw new MutationError('not_found', `No issue with id ${a.id}.`);
    projectOrThrow(tx, issue.projectId);
    tx.update('issues', a.id, { deletedAt: null });
  },
});

const NEIGHBOUR = 'Can only reorder next to live issues in the same project.';

function neighbour(tx: Tx, id: string | null | undefined, projectId: string): IssueRow | null {
  if (!id) return null;
  const n = tx.get('issues', id);
  if (!n || n.deletedAt !== null || n.projectId !== projectId) throw new MutationError('invalid', NEIGHBOUR);
  return n;
}

export const issueReorder = defineMutator({
  args: v.object({ id: Id, beforeId: v.optional(v.nullable(Id)), afterId: v.optional(v.nullable(Id)) }),
  run({ tx }, a) {
    const issue = liveIssueOrThrow(tx, a.id);
    const above = neighbour(tx, a.beforeId, issue.projectId);
    const below = neighbour(tx, a.afterId, issue.projectId);
    const sortOrder = reorderKey(above?.sortOrder ?? null, below?.sortOrder ?? null, () =>
      live(tx.find('issues', { projectId: issue.projectId })).filter((i) => i.id !== issue.id).map((i) => i.sortOrder).sort()[0] ?? null,
    );
    tx.update('issues', issue.id, { sortOrder });
  },
});

const BulkPatch = v.object({
  statusId: v.optional(Id),
  typeId: v.optional(Id),
  priority: v.optional(PrioritySchema),
  estimate: v.optional(Estimate),
  dueDate: v.optional(DueDate),
  assigneeId: v.optional(v.nullable(Id)),
  milestoneId: v.optional(v.nullable(Id)),
  addLabelIds: v.optional(IdList),
  removeLabelIds: v.optional(IdList),
});

export const issueBulkUpdate = defineMutator({
  args: v.object({
    ids: v.pipe(v.array(Id), v.minLength(1, 'Pick at least one issue.'), v.maxLength(200, 'At most 200 issues at once.')),
    patch: BulkPatch,
  }),
  run(ctx, a) {
    const { tx } = ctx;
    if (Object.values(a.patch).every((x) => x === undefined)) throw new MutationError('invalid', 'Nothing to change.');
    const issues = [...new Set(a.ids)].map((id) => liveIssueOrThrow(tx, id));
    if (a.patch.statusId !== undefined && new Set(issues.map((i) => i.projectId)).size > 1) {
      throw new MutationError('invalid', 'Statuses belong to one project; set status per project or by category.');
    }
    if (typeof a.patch.milestoneId === 'string' && new Set(issues.map((i) => i.projectId)).size > 1) {
      throw new MutationError('invalid', 'Milestones belong to one project; set the milestone per project.');
    }
    // Validate everything first so a failure applies nothing.
    for (const issue of issues) {
      const project = projectOrThrow(tx, issue.projectId);
      if (a.patch.statusId !== undefined) resolveStatus(tx, project, a.patch.statusId);
      if (a.patch.addLabelIds) checkLabels(tx, project, a.patch.addLabelIds);
      if (a.patch.milestoneId) checkMilestone(tx, project, a.patch.milestoneId);
      if (a.patch.assigneeId !== undefined) checkAssignee(tx, issue, a.patch.assigneeId, issue.projectId);
    }
    if (a.patch.typeId !== undefined) resolveType(tx, a.patch.typeId);
    for (const issue of issues) issueUpdate.run(ctx, { id: issue.id, ...a.patch });
  },
});

/**
 * The status an issue carries into another project: the same name (case-insensitive), else the first status of the
 * same category, else the target's default (first unstarted). An explicit `statusId` in the target wins.
 */
function mapStatus(tx: Tx, from: StatusRow | undefined, target: ProjectRow, statusId?: string): StatusRow {
  if (statusId !== undefined || !from) return resolveStatus(tx, target, statusId);
  return matchingStatus(live(tx.find('statuses', { projectId: target.id })).sort(bySortOrder), from) ?? resolveStatus(tx, target);
}

/**
 * Of a project's live statuses in order, the one an issue with status `from` maps to by name, else by category. The
 * Move dialog preselects it; undefined means the target's default.
 */
export function matchingStatus(statuses: readonly StatusRow[], from: StatusRow): StatusRow | undefined {
  const name = from.name.trim().toLowerCase();
  return statuses.find((s) => s.name.trim().toLowerCase() === name) ?? statuses.find((s) => s.category === from.category);
}

/**
 * Moves an issue to another project: new number there (the Durable Object assigns it; a client shows KEY-?), status
 * mapped, old-project labels dropped, milestone cleared, sorted to the top. The old id keeps resolving through an
 * `issueAliases` row whose id (`aliasId`) the caller generated, so an optimistic client and the server write the
 * same row (FM-38). Parent and children stay as they are.
 */
export const issueMove = defineMutator({
  args: v.object({ id: Id, projectId: Id, statusId: v.optional(Id), aliasId: Id }),
  run({ tx, now }, a) {
    const issue = liveIssueOrThrow(tx, a.id);
    const target = projectOrThrow(tx, a.projectId);
    if (issue.projectId === target.id) throw new MutationError('invalid', `Already in ${target.name}.`);
    const status = mapStatus(tx, tx.get('statuses', issue.statusId), target, a.statusId);
    const labelIds = issue.labelIds.filter((id) => {
      const scope = tx.get('labels', id)?.projectId ?? null;
      return scope === null || scope === target.id;
    });
    const first = live(tx.find('issues', { projectId: target.id })).map((i) => i.sortOrder).sort()[0] ?? null;
    const previous = tx.get('projects', issue.projectId);
    if (issue.number !== null && previous) {
      tx.insert('issueAliases', {
        id: a.aliasId,
        legacyId: formatIssueId(previous.key, issue.number).toUpperCase(),
        issueId: issue.id,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
    }
    tx.update('issues', issue.id, {
      projectId: target.id,
      number: allocateNumber(tx, target),
      statusId: status.id,
      labelIds,
      milestoneId: null,
      sortOrder: generateKeyBetween(null, first),
      ...statusTimestamps(issue, status, now),
    });
  },
});
