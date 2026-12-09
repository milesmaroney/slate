import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DEFAULT_STATUSES } from '../../shared/defaults';
import { MutationError } from '../../shared/errors';
import { formatIssueId, newId } from '../../shared/ids';
import type { MemoryStore } from '../../shared/memory-store';
import { ResolveError, parsePriority, resolveIssue, resolveLabels, resolveMilestone, resolveProject, resolveStatus, resolveType } from '../../shared/resolve';
import type { IssueRow, ProjectRow } from '../../shared/schema';
import type { Change } from '../../shared/tx';
import type { Env } from '../env';
import type { McpProps } from '../oauth/provider';
import { IDEM_REUSED, IdemKey, ToolInputError, ctxRunner, loadStore, mutate, ok, type ToolCall, type ToolContext } from './context';
import { commentOut, issueDetail, projectUrl } from './format';
import { projectAccessMembers, resolveAssignee } from './read-tools';

const Priority = z.union([z.enum(['none', 'urgent', 'high', 'medium', 'low']), z.number().int().min(0).max(4)]);

async function detailOf(ctx: ToolContext, issueId: string) {
  const s = await loadStore(ctx);
  const issue = s.get('issues', issueId)!;
  return { s, detail: issueDetail(s, ctx, issue, (await ctx.stub.activity({ issueId, limit: 60 }, ctx.viewer)) as unknown as Change[]) };
}

interface IssuePatchInput {
  title?: string;
  description?: string;
  status?: string;
  type?: string;
  priority?: string | number;
  estimate?: number | null;
  due_date?: string | null;
  assignee?: string | null;
  labels?: string[];
  add_labels?: string[];
  remove_labels?: string[];
  parent?: string | null;
  milestone?: string | null;
}

/** undefined leaves the parent alone, null clears it, a string sets it (live issues only). */
function parentIdOf(s: MemoryStore, parent: string | null | undefined): string | null | undefined {
  return parent === undefined || parent === null ? parent : resolveIssue(s, parent).id;
}

/** undefined leaves the milestone alone, null clears it, a string sets it (looked up in the issue's own project). */
function milestoneIdOf(s: MemoryStore, project: ProjectRow, milestone: string | null | undefined): string | null | undefined {
  return milestone === undefined || milestone === null ? milestone : resolveMilestone(s, milestone, project).id;
}

async function issuePatch(ctx: ToolContext, s: MemoryStore, issue: IssueRow, a: IssuePatchInput) {
  const project = s.get('projects', issue.projectId)!;
  if (a.labels !== undefined && (a.add_labels !== undefined || a.remove_labels !== undefined)) {
    throw new ToolInputError('Use labels, or add_labels/remove_labels, not both.');
  }
  let addLabelIds: string[] | undefined;
  let removeLabelIds: string[] | undefined;
  if (a.labels !== undefined) {
    // The mutator removes first, then adds, so an id in both lists ends up removed: remove only what is not in the new set.
    addLabelIds = resolveLabels(s, a.labels, project).map((l) => l.id);
    removeLabelIds = issue.labelIds.filter((id) => !addLabelIds!.includes(id));
  } else {
    if (a.add_labels !== undefined) addLabelIds = resolveLabels(s, a.add_labels, project).map((l) => l.id);
    if (a.remove_labels !== undefined) removeLabelIds = resolveLabels(s, a.remove_labels, project).map((l) => l.id);
  }
  return {
    addLabelIds,
    removeLabelIds,
    title: a.title,
    description: a.description,
    statusId: a.status !== undefined ? resolveStatus(s, project, a.status).id : undefined,
    typeId: a.type !== undefined ? resolveType(s, a.type).id : undefined,
    priority: a.priority !== undefined ? parsePriority(a.priority) : undefined,
    estimate: a.estimate,
    dueDate: a.due_date,
    assigneeId: a.assignee !== undefined ? await resolveAssignee(ctx, a.assignee) : undefined,
    parentId: parentIdOf(s, a.parent),
    milestoneId: milestoneIdOf(s, project, a.milestone),
  };
}

const PatchFields = {
  title: z.string().optional(),
  description: z.string().optional().describe('Markdown.'),
  status: z.string().optional().describe('Status name ("In Progress") or category ("started", "completed").'),
  type: z.string().optional(),
  priority: Priority.optional(),
  estimate: z.number().int().min(0).max(100).nullable().optional(),
  due_date: z.string().nullable().optional().describe('YYYY-MM-DD, or null to clear.'),
  assignee: z.string().nullable().optional().describe('"me", a member email, or null/"none".'),
  labels: z.array(z.string()).optional().describe('Replace all labels (names).'),
  add_labels: z.array(z.string()).optional().describe('Label names to add.'),
  remove_labels: z.array(z.string()).optional().describe('Label names to remove.'),
  parent: z.string().nullable().optional().describe('Issue id of the parent, making this a sub-issue; null clears it. A parent can\'t sit under its own sub-issues.'),
  milestone: z.string().nullable().optional().describe('Milestone name (or id) in the issue\'s project; null clears it.'),
};

export function registerWriteTools(server: McpServer, env: Env, props: McpProps) {
  const withCtx = ctxRunner(env, props);

  server.registerTool(
    'create_issue',
    {
      title: 'Create issue',
      description: 'Create an issue in a project. Defaults: type Task, the project\'s first to-do status, no priority.',
      inputSchema: z.object({ ...PatchFields, project: z.string(), title: z.string(), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: IssuePatchInput & { project: string; title: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const project = resolveProject(s, a.project);
      const r = await mutate(
        ctx,
        'issue.create',
        {
          id: newId(),
          projectId: project.id,
          title: a.title,
          description: a.description,
          statusId: a.status !== undefined ? resolveStatus(s, project, a.status).id : undefined,
          typeId: a.type !== undefined ? resolveType(s, a.type).id : undefined,
          priority: a.priority !== undefined ? parsePriority(a.priority) : undefined,
          estimate: a.estimate,
          dueDate: a.due_date,
          assigneeId: a.assignee !== undefined ? await resolveAssignee(ctx, a.assignee) : undefined,
          labelIds: resolveLabels(s, [...(a.labels ?? []), ...(a.add_labels ?? [])], project).map((l) => l.id),
          parentId: parentIdOf(s, a.parent),
          milestoneId: milestoneIdOf(s, project, a.milestone),
        },
        { tool: 'create_issue', input: a },
      );
      const { detail } = await detailOf(ctx, r.entityId!);
      return ok(`Created ${detail.id}: ${detail.title}\nBranch: \`${detail.branchName}\`\n${detail.url}`, detail);
    }),
  );

  server.registerTool(
    'update_issue',
    { title: 'Update issue', description: 'Change any fields of an issue. Status accepts a name or a category.', inputSchema: z.object({ issue: z.string(), ...PatchFields, idempotency_key: IdemKey }) },
    withCtx(async (ctx, a: IssuePatchInput & { issue: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue);
      await mutate(ctx, 'issue.update', { id: issue.id, ...(await issuePatch(ctx, s, issue, a)) }, { tool: 'update_issue', input: a }, issue.id);
      const { detail } = await detailOf(ctx, issue.id);
      return ok(`Updated ${detail.id}: ${detail.status} · ${detail.type} · ${detail.priority}`, detail);
    }),
  );

  server.registerTool(
    'bulk_update_issues',
    {
      title: 'Bulk update issues',
      description: 'Apply the same change to up to 200 issues. Reports success or the error per issue.',
      inputSchema: z.object({ issues: z.array(z.string()).min(1).max(200), status: PatchFields.status, type: PatchFields.type, priority: PatchFields.priority, assignee: PatchFields.assignee, milestone: PatchFields.milestone, add_labels: PatchFields.add_labels, remove_labels: PatchFields.remove_labels, idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: IssuePatchInput & { issues: string[]; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const results: Array<{ issue: string; ok: boolean; error?: string }> = [];
      for (const ref of a.issues) {
        try {
          const issue = resolveIssue(s, ref);
          await mutate(ctx, 'issue.update', { id: issue.id, ...(await issuePatch(ctx, s, issue, a)) }, { tool: 'bulk_update_issues', input: a, issueId: issue.id }, issue.id);
          results.push({ issue: ref, ok: true });
        } catch (e) {
          if (!(e instanceof ResolveError || e instanceof MutationError || e instanceof ToolInputError)) throw e;
          results.push({ issue: ref, ok: false, error: e.message });
        }
      }
      const okCount = results.filter((r) => r.ok).length;
      const failures = results.filter((r) => !r.ok).map((r) => `- ${r.issue}: ${r.error}`);
      return ok([`Updated ${okCount} of ${results.length} issues.`, ...failures].join('\n'), { results });
    }),
  );

  server.registerTool(
    'delete_issue',
    { title: 'Delete issue', description: 'Move an issue to the trash. It can be restored with restore_issue.', inputSchema: z.object({ issue: z.string(), idempotency_key: IdemKey }), annotations: { destructiveHint: true } },
    withCtx(async (ctx, a: { issue: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      // includeDeleted so a retry with the same key renders the trashed issue instead of failing to find it.
      const issue = resolveIssue(s, a.issue, { includeDeleted: true });
      await mutate(ctx, 'issue.delete', { id: issue.id }, { tool: 'delete_issue', input: a }, issue.id);
      const { detail } = await detailOf(ctx, issue.id);
      return ok(`Moved ${detail.id} to the trash. Restore it with restore_issue.`, detail);
    }),
  );

  server.registerTool(
    'restore_issue',
    { title: 'Restore issue', description: 'Bring an issue back from the trash.', inputSchema: z.object({ issue: z.string(), idempotency_key: IdemKey }) },
    withCtx(async (ctx, a: { issue: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue, { includeDeleted: true });
      await mutate(ctx, 'issue.restore', { id: issue.id }, { tool: 'restore_issue', input: a }, issue.id);
      const { detail } = await detailOf(ctx, issue.id);
      return ok(`Restored ${detail.id}.`, detail);
    }),
  );

  server.registerTool(
    'add_comment',
    { title: 'Add comment', description: 'Comment on an issue (markdown).', inputSchema: z.object({ issue: z.string(), body: z.string(), reply_to: z.string().optional().describe('Comment id to reply to.'), idempotency_key: IdemKey }) },
    withCtx(async (ctx, a: { issue: string; body: string; reply_to?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue);
      const r = await mutate(ctx, 'comment.create', { id: newId(), issueId: issue.id, body: a.body, parentCommentId: a.reply_to ?? null }, { tool: 'add_comment', input: a });
      const after = await loadStore(ctx);
      const stored = after.get('comments', r.entityId!);
      if (!stored || stored.issueId !== issue.id) throw new MutationError('conflict', IDEM_REUSED);
      const project = after.get('projects', issue.projectId)!;
      const comment = commentOut(stored);
      return ok(`Commented on ${formatIssueId(project.key, issue.number)}.`, { issue: formatIssueId(project.key, issue.number), comment });
    }),
  );

  server.registerTool(
    'edit_comment',
    { title: 'Edit comment', description: 'Edit one of your own comments.', inputSchema: z.object({ comment: z.string().describe('Comment id.'), body: z.string(), idempotency_key: IdemKey }) },
    withCtx(async (ctx, a: { comment: string; body: string; idempotency_key?: string }) => {
      await mutate(ctx, 'comment.update', { id: a.comment, body: a.body }, { tool: 'edit_comment', input: a }, a.comment);
      const comment = commentOut((await loadStore(ctx)).get('comments', a.comment)!);
      return ok('Comment updated.', { comment });
    }),
  );

  server.registerTool(
    'delete_comment',
    { title: 'Delete comment', description: 'Delete one of your own comments.', inputSchema: z.object({ comment: z.string(), idempotency_key: IdemKey }), annotations: { destructiveHint: true } },
    withCtx(async (ctx, a: { comment: string; idempotency_key?: string }) => {
      await mutate(ctx, 'comment.delete', { id: a.comment }, { tool: 'delete_comment', input: a }, a.comment);
      return ok('Comment deleted.', { comment: a.comment, deleted: true });
    }),
  );

  server.registerTool(
    'create_project',
    {
      title: 'Create project',
      description: 'Create a project (one per repo). The key becomes the issue prefix, e.g. APP-12.',
      inputSchema: z.object({ name: z.string(), key: z.string().describe('1–24 letters or digits, starting with a letter.'), description: z.string().optional(), color: z.string().optional(), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { name: string; key: string; description?: string; color?: string; idempotency_key?: string }) => {
      const r = await mutate(ctx, 'project.create', { id: newId(), name: a.name, key: a.key, description: a.description, color: a.color, statusIds: DEFAULT_STATUSES.map(() => newId()) }, { tool: 'create_project', input: a });
      const p = (await loadStore(ctx)).get('projects', r.entityId!)!;
      return ok(`Created project ${p.name} (${p.key}).\n${projectUrl(ctx, p)}`, { key: p.key, name: p.name, description: p.description, color: p.color, url: projectUrl(ctx, p) });
    }),
  );

  server.registerTool(
    'set_project_access',
    {
      title: 'Set project access',
      description: 'Make a project open (every member sees it) or restricted (only admins, the owner and the people added), and add or remove people by email. Admins and the owner always see every project. Admin only.',
      inputSchema: z.object({
        project: z.string().describe('Project key or name.'),
        visibility: z.enum(['open', 'restricted']).optional(),
        add: z.array(z.string()).optional().describe('Member emails to add to the project.'),
        remove: z.array(z.string()).optional().describe('Member emails to take off the project.'),
        idempotency_key: IdemKey,
      }),
    },
    withCtx(async (ctx, a: { project: string; visibility?: 'open' | 'restricted'; add?: string[]; remove?: string[]; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const project = resolveProject(s, a.project);
      // Resolve every email first: an unknown one refuses the whole call before anything is written.
      const resolveAll = async (emails: string[] | undefined) => {
        const ids: string[] = [];
        for (const e of emails ?? []) {
          const id = await resolveAssignee(ctx, e);
          if (!id) throw new ToolInputError('No current member has that email.');
          ids.push(id);
        }
        return ids;
      };
      const add = await resolveAll(a.add);
      const remove = await resolveAll(a.remove);
      const keyed = (suffix: string): ToolCall => ({ tool: 'set_project_access', input: { ...a, idempotency_key: a.idempotency_key ? `${a.idempotency_key}:${suffix}` : undefined } });
      // Adds first, then visibility, then removes: restricting before adding would reset an added person twice and briefly hide the project.
      for (const userId of add) await mutate(ctx, 'project.addMember', { projectId: project.id, userId }, keyed(`add:${userId}`), project.id);
      if (a.visibility !== undefined) await mutate(ctx, 'project.setVisibility', { id: project.id, visibility: a.visibility }, keyed('visibility'), project.id);
      for (const userId of remove) await mutate(ctx, 'project.removeMember', { projectId: project.id, userId }, keyed(`remove:${userId}`), project.id);
      const after = await loadStore(ctx);
      const p = after.get('projects', project.id)!;
      const members = projectAccessMembers(after, p.id);
      const data = { project: p.key, visibility: p.visibility, members };
      const who = p.visibility === 'restricted' ? (members.length ? `Added: ${members.map((m) => m.name).join(', ')}.` : 'Nobody added yet.') : 'Every member can see it.';
      return ok(`${p.key} is ${p.visibility}. ${who}`, data);
    }),
  );
}
