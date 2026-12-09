import { seesEverything } from '../../shared/access';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { MemoryStore } from '../../shared/memory-store';
import type { MemberRow } from '../../shared/schema';
import { bySortOrder, live } from '../../shared/mutators/common';
import { commentsFor, issueTypesList, labelsFor, milestonesFor, projectsList, searchIssues, statusesFor, type IssueFilter } from '../../shared/queries';
import { parsePriority, resolveIssue, resolveLabel, resolveMilestone, resolveProject, resolveStatus, resolveType } from '../../shared/resolve';
import { STATUS_CATEGORIES, type StatusCategory } from '../../shared/schema';
import type { Change } from '../../shared/tx';
import type { Env } from '../env';
import type { ActivityQuery } from '../workspace/do';
import type { McpProps } from '../oauth/provider';
import { ToolInputError, ctxRunner, loadStore, ok, type ToolContext } from './context';
import { activityOut, commentOut, issueDetail, issueLine, issueSummary, labelOut, milestoneOut, paginate, projectUrl } from './format';
import { viewOut } from './view-format';

const READ = { readOnlyHint: true } as const;
const Limit = z.number().int().min(1).max(200).optional().describe('Page size (default 50, max 200).');
const Cursor = z.string().optional().describe('nextCursor from the previous page.');

export async function resolveAssignee(ctx: ToolContext, ref: string | null): Promise<string | null> {
  if (ref === null || ref.toLowerCase() === 'none') return null;
  if (ref.toLowerCase() === 'me') return ctx.props.userId;
  const row = await ctx.env.DB.prepare('SELECT u.id FROM users u JOIN memberships m ON m.userId = u.id WHERE m.workspaceId = ? AND lower(u.email) = lower(?)')
    .bind(ctx.workspace.id, ref.trim())
    .first<{ id: string }>();
  if (!row) throw new ToolInputError('No current member has that email.');
  return row.id;
}

/**
 * A creator filter's reference: "me" (returned as "me", meaning whoever asks) or a member's email (their id). There is
 * no "none": every issue has a creator. Shared by search_issues, save_view and run_view.
 */
export async function resolveCreator(ctx: ToolContext, ref: string): Promise<string> {
  const r = ref.trim().toLowerCase();
  if (r === 'none') throw new ToolInputError('Creator must be "me" or a member\'s email.');
  if (r === 'me') return 'me';
  try {
    const id = await resolveAssignee(ctx, ref);
    if (id) return id;
  } catch (e) {
    if (!(e instanceof ToolInputError)) throw e;
  }
  throw new ToolInputError('No current member has that email.');
}

/** The people added to a restricted project, by name (current members only). */
export function projectAccessMembers(s: MemoryStore, projectId: string): Array<{ name: string; email: string }> {
  return live(s.find('projectMembers', { projectId }))
    .map((m) => s.get('members', m.userId))
    .filter((m): m is MemberRow => !!m && m.removedAt === null)
    .map((m) => ({ name: m.name, email: m.email }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
}

export function registerReadTools(server: McpServer, env: Env, props: McpProps) {
  const withCtx = ctxRunner(env, props);

  server.registerTool(
    'whoami',
    { title: 'Who am I', description: 'The Slate user, workspace, and client this connection acts as.', inputSchema: z.object({}), annotations: READ },
    withCtx(async (ctx) => {
      const user = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(ctx.props.userId).first<{ email: string; name: string }>();
      const data = { user: { email: user!.email, name: user!.name }, workspace: { name: ctx.workspace.name, slug: ctx.workspace.slug }, client: { id: ctx.props.clientId, name: ctx.props.clientName }, access: ctx.access, role: ctx.role };
      const label = (x: string) => x[0].toUpperCase() + x.slice(1);
      return ok(`Signed in as ${user!.email} in workspace ${ctx.workspace.name} (${ctx.workspace.slug}), via ${ctx.props.clientName} (access: ${label(ctx.access)}, role: ${ctx.role}).`, data);
    }),
  );

  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'All projects with their keys, state, and open-issue counts.', inputSchema: z.object({ include_archived: z.boolean().optional() }), annotations: READ },
    withCtx(async (ctx, args: { include_archived?: boolean }) => {
      const s = await loadStore(ctx);
      const projects = projectsList(s)
        .filter((p) => args.include_archived || p.state !== 'archived')
        .map((p) => ({
          key: p.key,
          name: p.name,
          state: p.state,
          visibility: p.visibility,
          openIssues: searchIssues(s, { projectIds: [p.id], categories: ['backlog', 'unstarted', 'started'] }).length,
          url: projectUrl(ctx, p),
        }));
      const summary = projects.length ? projects.map((p) => `- **${p.key}** ${p.name} — ${p.openIssues} open`).join('\n') : 'No projects yet. Create one with create_project.';
      return ok(summary, { projects });
    }),
  );

  server.registerTool(
    'get_project',
    { title: 'Get project', description: 'One project: visibility (and, for a restricted project, the people added to it), statuses (with categories), issue types, labels, milestones with progress, saved views (only that project\'s own views; list_views with project also includes workspace views), old keys that still resolve, and issue counts by status category.', inputSchema: z.object({ project: z.string().describe('Project key or name, e.g. APP or App.') }), annotations: READ },
    withCtx(async (ctx, args: { project: string }) => {
      const s = await loadStore(ctx);
      const p = resolveProject(s, args.project);
      const counts = Object.fromEntries(STATUS_CATEGORIES.map((c) => [c, searchIssues(s, { projectIds: [p.id], categories: [c] }).length]));
      const data = {
        key: p.key,
        name: p.name,
        description: p.description,
        icon: p.icon,
        color: p.color,
        state: p.state,
        visibility: p.visibility,
        // Who was added to a restricted project; admins and the owner always see it and aren't listed.
        ...(p.visibility === 'restricted' ? { members: projectAccessMembers(s, p.id) } : {}),
        keyAliases: live(s.find('keyAliases', { projectId: p.id })).map((a) => a.alias).sort(),
        statuses: statusesFor(s, p.id).map((x) => ({ name: x.name, category: x.category, color: x.color })),
        issueTypes: issueTypesList(s).map((t) => t.name),
        labels: labelsFor(s, p.id).map((l) => labelOut(s, l)),
        milestones: milestonesFor(s, p.id).map((m) => milestoneOut(s, m)),
        views: live(s.find('views', { projectId: p.id })).sort(bySortOrder).map((v) => viewOut(s, v, ctx.props.userId)),
        counts,
        url: projectUrl(ctx, p),
      };
      return ok(`**${p.name}** (${p.key}) — ${counts.started} in progress, ${counts.unstarted} to do, ${counts.backlog} in backlog, ${counts.completed} done.`, data);
    }),
  );

  server.registerTool(
    'search_issues',
    {
      title: 'Search issues',
      description: 'Find issues by project, status or status category, type, label, priority, assignee, creator, text, or recency. Newest activity first.',
      inputSchema: z.object({
        project: z.string().optional(),
        status: z.string().optional().describe('Status name, e.g. "In Progress".'),
        status_category: z.enum(STATUS_CATEGORIES).optional(),
        type: z.string().optional(),
        label: z.string().optional().describe('Label name; with project, project labels apply too.'),
        priority: z.union([z.string(), z.number()]).optional(),
        assignee: z.string().optional().describe('"me", a member email, or "none".'),
        creator: z.string().optional().describe('Who created the issue: "me" or a member email. Issues an agent created belong to the agent, not to you.'),
        text: z.string().optional().describe('Case-insensitive match in title or description.'),
        updated_since: z.string().optional().describe('ISO date or datetime.'),
        parent: z.string().optional().describe('Issue id; lists that issue\'s sub-issues.'),
        milestone: z.string().optional().describe('Milestone name or id; with project, that project\'s milestone.'),
        include_trashed: z.boolean().optional(),
        limit: Limit,
        cursor: Cursor,
      }),
      annotations: READ,
    },
    withCtx(async (ctx, a: { project?: string; status?: string; status_category?: StatusCategory; type?: string; label?: string; priority?: string | number; assignee?: string; creator?: string; text?: string; updated_since?: string; parent?: string; milestone?: string; include_trashed?: boolean; limit?: number; cursor?: string }) => {
      const s = await loadStore(ctx);
      const filter: IssueFilter = { includeDeleted: a.include_trashed, text: a.text };
      const project = a.project ? resolveProject(s, a.project) : undefined;
      if (project) filter.projectIds = [project.id];
      if (a.status) {
        if (project) filter.statusIds = [resolveStatus(s, project, a.status).id];
        else {
          const matches = live(s.find('statuses')).filter((x) => x.name.toLowerCase() === a.status!.trim().toLowerCase());
          if (!matches.length) throw new ToolInputError(`No status named "${a.status}" in any project. Pass project to see its statuses.`);
          filter.statusIds = matches.map((x) => x.id);
        }
      }
      if (a.status_category) filter.categories = [a.status_category];
      if (a.type) filter.typeIds = [resolveType(s, a.type).id];
      if (a.label) filter.labelIds = [resolveLabel(s, a.label, project ?? null).id];
      if (a.priority !== undefined) filter.priorities = [parsePriority(a.priority)];
      if (a.milestone) filter.milestoneId = resolveMilestone(s, a.milestone, project ?? null).id;
      if (a.assignee !== undefined) filter.assigneeId = await resolveAssignee(ctx, a.assignee);
      if (a.creator !== undefined) {
        const creator = await resolveCreator(ctx, a.creator);
        filter.creatorId = creator === 'me' ? ctx.props.userId : creator;
      }
      if (a.updated_since) {
        const since = Date.parse(a.updated_since);
        if (Number.isNaN(since)) throw new ToolInputError('updated_since must be an ISO date like 2026-10-13 or 2026-10-13T09:00:00Z.');
        filter.updatedSince = since;
      }
      const parent = a.parent ? resolveIssue(s, a.parent, { includeDeleted: true }) : undefined;
      const matches = searchIssues(s, filter).filter((i) => !parent || i.parentId === parent.id);
      const { page, nextCursor } = paginate(matches, a.limit, a.cursor);
      const issues = page.map((i) => issueSummary(s, ctx, i));
      const summary = issues.length ? `Found ${issues.length}${nextCursor ? '+' : ''} issue(s):\n${issues.map(issueLine).join('\n')}` : 'No issues match.';
      return ok(summary, { issues, nextCursor });
    }),
  );

  server.registerTool(
    'get_issue',
    { title: 'Get issue', description: 'Everything about one issue: fields, description, parent and sub-issues, relations, attachments, comments, recent activity, git branch name, and URL. Accepts APP-12, app-12, or a branch name.', inputSchema: z.object({ issue: z.string() }), annotations: READ },
    withCtx(async (ctx, a: { issue: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue, { includeDeleted: true });
      const detail = issueDetail(s, ctx, issue, (await ctx.stub.activity({ issueId: issue.id, limit: 60 }, ctx.viewer)) as unknown as Change[]);
      const lines = [`**${detail.id}** ${detail.title}`, `${detail.status} · ${detail.type} · ${detail.priority}${detail.labels.length ? ` · ${detail.labels.join(', ')}` : ''}${detail.inTrash ? ' · in trash' : ''}`];
      if (detail.branchName) lines.push(`Branch: \`${detail.branchName}\``);
      if (detail.parent) lines.push(`Parent: ${detail.parent}`);
      if (detail.subIssues.length) lines.push(`Sub-issues: ${detail.progress.done}/${detail.progress.total} done (${detail.subIssues.map((x) => x.id).join(', ')})`);
      const rel = detail.relations;
      const relationLines: Array<[string, string[]]> = [['Blocks', rel.blocks], ['Blocked by', rel.blockedBy], ['Related', rel.related], ['Duplicate of', rel.duplicateOf], ['Duplicates', rel.duplicates]];
      for (const [name, ids] of relationLines) if (ids.length) lines.push(`${name}: ${ids.join(', ')}`);
      if (detail.attachments.length) lines.push(`Attachments: ${detail.attachments.map((x) => x.title).join(', ')}`);
      lines.push(detail.url);
      return ok(lines.join('\n'), detail);
    }),
  );

  server.registerTool(
    'list_comments',
    { title: 'List comments', description: 'Comments on an issue, oldest first.', inputSchema: z.object({ issue: z.string(), limit: Limit, cursor: Cursor }), annotations: READ },
    withCtx(async (ctx, a: { issue: string; limit?: number; cursor?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue, { includeDeleted: true });
      const { page, nextCursor } = paginate(commentsFor(s, issue.id), a.limit, a.cursor);
      const comments = page.map(commentOut);
      return ok(comments.length ? comments.map((c) => `- ${c.author}: ${c.body.split('\n')[0]}`).join('\n') : 'No comments yet.', { comments, nextCursor });
    }),
  );

  server.registerTool(
    'get_activity',
    {
      title: 'Get activity',
      description: 'Recent changes, newest first, for the workspace, a project, or an issue. Filter by actor kind or time.',
      inputSchema: z.object({ project: z.string().optional(), issue: z.string().optional(), actor_kind: z.enum(['user', 'agent', 'github', 'system']).optional(), since: z.string().optional(), limit: Limit }),
      annotations: READ,
    },
    withCtx(async (ctx, a: { project?: string; issue?: string; actor_kind?: 'user' | 'agent' | 'github' | 'system'; since?: string; limit?: number }) => {
      const s = await loadStore(ctx);
      const since = a.since ? Date.parse(a.since) : undefined;
      if (since !== undefined && Number.isNaN(since)) throw new ToolInputError('since must be an ISO date like 2026-10-13.');
      const query: ActivityQuery = {
        projectId: a.project ? resolveProject(s, a.project).id : undefined,
        issueId: a.issue ? resolveIssue(s, a.issue, { includeDeleted: true }).id : undefined,
        actorKind: a.actor_kind,
        since,
        limit: a.limit,
      };
      // The DO's RPC typing collapses Change[] to never (its Serializable check rejects EntityChange); the value is a plain Change[].
      const changes = (await ctx.stub.activity(query, ctx.viewer)) as unknown as Change[];
      const activity = changes.map((c) => activityOut(s, c, ctx.props.userId, query.issueId, seesEverything(ctx.viewer.role)));
      return ok(activity.length ? activity.map((x) => `- ${x.at} ${x.actorName} ${x.summary}`).join('\n') : 'No activity matches.', { activity });
    }),
  );

  server.registerTool(
    'list_issue_types',
    { title: 'List issue types', description: 'The issue types in this workspace.', inputSchema: z.object({}), annotations: READ },
    withCtx(async (ctx) => {
      const types = issueTypesList(await loadStore(ctx)).map((t) => ({ name: t.name, icon: t.icon, color: t.color }));
      return ok(types.map((t) => t.name).join(', '), { types });
    }),
  );
}
