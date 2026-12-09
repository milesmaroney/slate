import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { labelColorFor } from '../../shared/defaults';
import { MutationError } from '../../shared/errors';
import { newId } from '../../shared/ids';
import type { MemoryStore } from '../../shared/memory-store';
import { bySortOrder, live } from '../../shared/mutators/common';
import { issueTypesList, projectsList, statusesFor } from '../../shared/queries';
import { ResolveError, parsePriority, resolveLabel, resolveMilestone, resolveProject, resolveStatus, resolveType, resolveView } from '../../shared/resolve';
import { ISSUE_TYPE_ICONS, STATUS_CATEGORIES, type ProjectRow, type StatusCategory, type StoredViewQuery } from '../../shared/schema';
import { type Measure } from '../../shared/insights/burndown';
import { utcCalendar } from '../../shared/insights/calendar';
import { historyHorizon } from '../../shared/insights/history';
import { milestoneInsights } from '../../shared/insights/milestone';
import { evaluate, CATEGORY_COLOR, type ViewFilters } from '../../shared/view-query';
import { normalizeFilters, normalizeStoredQuery } from '../../shared/view-schema';
import type { Env } from '../env';
import type { McpProps } from '../oauth/provider';
import { IDEM_REUSED, IdemKey, ToolInputError, alreadyApplied, appliedMutation, ctxRunner, loadSnapshotStore, loadStore, mutate, ok, resolveOrReplayed, type ToolCall, type ToolContext, type ToolResult } from './context';
import { issueLine, issueSummary, milestoneOut, paginate, progressText, projectUrl } from './format';
import { resolveAssignee, resolveCreator } from './read-tools';
import { forecastLine, loadTimelines } from './insights';
import { viewOut } from './view-format';
import type { MutationName } from '../../shared/mutators';

const READ = { readOnlyHint: true } as const;
const DESTRUCTIVE = { destructiveHint: true } as const;
const Limit = z.number().int().min(1).max(200).optional().describe('Page size (default 50, max 200).');
const Cursor = z.string().optional().describe('nextCursor from the previous page.');
const ProjectArg = z.string().optional().describe('Project key or name.');
const Hex = z.string().describe('#rrggbb.');
const Date_ = z.string().describe('YYYY-MM-DD.');

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const byIdOrName = <T extends { id: string; name: string }>(rows: T[], ref: string): T[] => rows.filter((r) => r.id === ref.trim() || sameName(r.name, ref));

/**
 * The row a removal tool already removed under this idempotency_key, if any. Checked before the live rows so a retry of
 * a delete that landed is replayed (not turned into a delete of a newer row with the same name).
 */
async function removedByThisCall<T extends { id: string; name: string; deletedAt: number | null }>(ctx: ToolContext, mutation: MutationName, call: ToolCall, rows: T[], ref: string): Promise<T | undefined> {
  for (const row of byIdOrName(rows.filter((r) => r.deletedAt !== null), ref)) {
    if (await alreadyApplied(ctx, mutation, call, row.id)) return row;
  }
  return undefined;
}

export function registerPlanningTools(server: McpServer, env: Env, props: McpProps) {
  const withCtx = ctxRunner(env, props);

  // ---------------------------------------------------------------- milestones

  server.registerTool(
    'create_milestone',
    {
      title: 'Create milestone',
      description: 'Create a milestone in a project. Names are unique within the project, case-insensitively. Put issues in it with create_issue / update_issue / bulk_update_issues (milestone).',
      inputSchema: z.object({ project: z.string().describe('Project key or name.'), name: z.string(), description: z.string().optional(), start_date: Date_.optional(), target_date: Date_.optional(), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { project: string; name: string; description?: string; start_date?: string; target_date?: string; idempotency_key?: string }) => {
      const project = resolveProject(await loadStore(ctx), a.project);
      const r = await mutate(
        ctx,
        'milestone.create',
        { id: newId(), projectId: project.id, name: a.name, description: a.description, startDate: a.start_date, targetDate: a.target_date },
        { tool: 'create_milestone', input: a },
        project.id,
      );
      const s = await loadStore(ctx);
      const stored = s.get('milestones', r.entityId!);
      if (!stored || stored.projectId !== project.id) throw new MutationError('conflict', IDEM_REUSED);
      const milestone = milestoneOut(s, stored);
      // A replayed key returns the original create; the milestone may have been deleted since.
      if (stored.deletedAt !== null) return ok(`That milestone (${milestone.name}) was created earlier and has since been deleted.`, { ...milestone, deleted: true });
      return ok(`Created milestone ${milestone.name} in ${project.name}.`, milestone);
    }),
  );

  server.registerTool(
    'update_milestone',
    {
      title: 'Update milestone',
      description: 'Rename a milestone or change its description or dates (null clears a date).',
      inputSchema: z.object({
        milestone: z.string().describe('Milestone name or id.'),
        project: ProjectArg.describe('Project key or name; needed when the name is used in several projects.'),
        name: z.string().optional(),
        description: z.string().optional(),
        start_date: Date_.nullable().optional(),
        target_date: Date_.nullable().optional(),
        idempotency_key: IdemKey,
      }),
    },
    withCtx(async (ctx, a: { milestone: string; project?: string; name?: string; description?: string; start_date?: string | null; target_date?: string | null; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const call: ToolCall = { tool: 'update_milestone', input: a };
      // A retry of a rename: the old name is gone, but this call already changed the milestone.
      const target = await resolveOrReplayed(ctx, 'milestone.update', call, s.find('milestones'), () => resolveMilestone(s, a.milestone, a.project ? resolveProject(s, a.project) : null));
      await mutate(ctx, 'milestone.update', { id: target.id, name: a.name, description: a.description, startDate: a.start_date, targetDate: a.target_date }, call, target.id);
      const after = await loadStore(ctx);
      const milestone = milestoneOut(after, after.get('milestones', target.id)!);
      return ok(`Updated milestone ${milestone.name} (${milestone.project}).`, milestone);
    }),
  );

  server.registerTool(
    'delete_milestone',
    {
      title: 'Delete milestone',
      description: 'Delete a milestone. Its issues stay, with no milestone.',
      inputSchema: z.object({ milestone: z.string().describe('Milestone name or id.'), project: ProjectArg.describe('Project key or name; needed when the name is used in several projects.'), idempotency_key: IdemKey }),
      annotations: DESTRUCTIVE,
    },
    withCtx(async (ctx, a: { milestone: string; project?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const project = a.project ? resolveProject(s, a.project) : null;
      const call: ToolCall = { tool: 'delete_milestone', input: a };
      const scoped = s.find('milestones').filter((m) => !project || m.projectId === project.id);
      const replayed = await removedByThisCall(ctx, 'milestone.delete', call, scoped, a.milestone);
      const target = replayed ?? resolveMilestone(s, a.milestone, project);
      const cleared = replayed ? 0 : live(s.find('issues', { milestoneId: target.id })).length;
      await mutate(ctx, 'milestone.delete', { id: target.id }, call, target.id);
      const note = cleared ? ` ${cleared} issue${cleared === 1 ? '' : 's'} no longer ${cleared === 1 ? 'has' : 'have'} a milestone.` : '';
      return ok(`Deleted milestone ${target.name}.${note}`, { deleted: target.name, project: s.get('projects', target.projectId)?.key ?? null, issuesCleared: cleared });
    }),
  );

  server.registerTool(
    'get_milestone',
    {
      title: 'Get milestone',
      description:
        "A milestone with its dates, progress (total, completed, canceled, open, percent; canceled issues don't count toward percent, which is null when nothing is left to count), its issues, its daily burndown (scope and remaining from its start to today) and a Monte Carlo forecast of when it finishes (likely date, 70% range, and on track / at risk / off track against the target; without dates, forecast.reason says why: empty, unestimated, sample or zero_points). The text gives the last 14 days; the full daily series is in structuredContent. measure: count (default) or points (estimates). Days are UTC.",
      inputSchema: z.object({
        milestone: z.string().describe('Milestone name or id.'),
        project: ProjectArg.describe('Project key or name; needed when the name is used in several projects.'),
        measure: z.enum(['count', 'points']).optional().describe('count (default) or points: sums estimates; unestimated issues count 0.'),
        limit: Limit,
        cursor: Cursor,
      }),
      annotations: READ,
    },
    withCtx(async (ctx, a: { milestone: string; project?: string; measure?: Measure; limit?: number; cursor?: string }) => {
      const { store: s, seq } = await loadSnapshotStore(ctx);
      const m = resolveMilestone(s, a.milestone, a.project ? resolveProject(s, a.project) : null);
      const milestone = milestoneOut(s, m);
      const { page, nextCursor } = paginate(live(s.find('issues', { milestoneId: m.id })).sort(bySortOrder), a.limit, a.cursor);
      const issues = page.map((i) => issueSummary(s, ctx, i));
      const now = Date.now();
      const measure = a.measure ?? 'count';
      const since = m.startDate ? utcCalendar.startOf(m.startDate) : historyHorizon(now);
      const timelines = await loadTimelines(ctx, s, seq, since);
      const insight = milestoneInsights({ store: s, timelines, milestone: m, calendar: utcCalendar, now, measure });
      const b = insight.burndown;
      const f = insight.forecast;
      const recent = b.days.slice(-14).map((d) => `${d.date.slice(5)} ${d.remaining}`).join(', ');
      const dates = [m.startDate && `from ${m.startDate}`, m.targetDate && `target ${m.targetDate}`].filter(Boolean).join(' ');
      const lines = [
        `**${m.name}** (${milestone.project})${dates ? ` — ${dates}` : ''}`,
        `Progress: ${progressText(milestone.progress)}`,
        forecastLine(f),
        `Remaining (${measure === 'points' ? 'points' : 'issues'}), last ${Math.min(14, b.days.length)} days: ${recent}. Days are UTC.`,
        ...(issues.length ? issues.map(issueLine) : ['No issues in this milestone.']),
      ];
      const burndown = { measure, start: b.start, target: b.target, days: b.days, ideal: b.ideal, unestimated: b.unestimated, daysAreUtc: true };
      const data = {
        ...milestone,
        issues,
        nextCursor,
        burndown,
        forecast: { status: f.status, reason: f.reason, likely: f.likely, range: f.low && f.high ? [f.low, f.high] : null, beyondTenYears: f.beyond, basis: f.basis, completions: f.completions, windowDays: 42, remaining: f.remaining },
      };
      // The text gives the last 14 days; the whole series (up to 366 days) is in structuredContent only.
      const { days: _days, ...rest } = burndown;
      return ok(lines.join('\n'), data, { ...data, burndown: rest });
    }),
  );

  // ---------------------------------------------------------------- issue types

  server.registerTool(
    'create_issue_type',
    {
      title: 'Create issue type',
      description: `Create an issue type (workspace-wide; names are unique case-insensitively). Icons: ${ISSUE_TYPE_ICONS.join(', ')}.`,
      inputSchema: z.object({ name: z.string(), icon: z.enum(ISSUE_TYPE_ICONS).optional().describe('Defaults to flag.'), color: Hex.optional().describe('Defaults to a color picked from the name.'), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { name: string; icon?: (typeof ISSUE_TYPE_ICONS)[number]; color?: string; idempotency_key?: string }) => {
      const r = await mutate(ctx, 'issueType.create', { id: newId(), name: a.name, icon: a.icon ?? 'flag', color: a.color ?? labelColorFor(a.name) }, { tool: 'create_issue_type', input: a });
      const stored = (await loadStore(ctx)).get('issueTypes', r.entityId!);
      if (!stored) throw new MutationError('conflict', IDEM_REUSED);
      const type = { name: stored.name, icon: stored.icon, color: stored.color };
      if (stored.deletedAt !== null) return ok(`That issue type (${type.name}) was created earlier and has since been deleted.`, { ...type, deleted: true });
      return ok(`Created issue type ${type.name}.`, type);
    }),
  );

  server.registerTool(
    'update_issue_type',
    {
      title: 'Update issue type',
      description: `Rename an issue type or change its icon (${ISSUE_TYPE_ICONS.join(', ')}) or color.`,
      inputSchema: z.object({ type: z.string().describe('Issue type name.'), name: z.string().optional(), icon: z.enum(ISSUE_TYPE_ICONS).optional(), color: Hex.optional(), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { type: string; name?: string; icon?: (typeof ISSUE_TYPE_ICONS)[number]; color?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const call: ToolCall = { tool: 'update_issue_type', input: a };
      const target = await resolveOrReplayed(ctx, 'issueType.update', call, s.find('issueTypes'), () => resolveType(s, a.type));
      await mutate(ctx, 'issueType.update', { id: target.id, name: a.name, icon: a.icon, color: a.color }, call, target.id);
      const t = (await loadStore(ctx)).get('issueTypes', target.id)!;
      return ok(`Updated issue type ${t.name}.`, { name: t.name, icon: t.icon, color: t.color });
    }),
  );

  server.registerTool(
    'delete_issue_type',
    {
      title: 'Delete issue type',
      description: 'Delete an issue type. Every issue of that type (trashed ones too) moves to the replacement type, which is required.',
      inputSchema: z.object({ type: z.string().describe('Issue type name.'), replacement: z.string().describe('Name of the issue type the issues move to.'), idempotency_key: IdemKey }),
      annotations: DESTRUCTIVE,
    },
    withCtx(async (ctx, a: { type: string; replacement: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const call: ToolCall = { tool: 'delete_issue_type', input: a };
      const replayed = await removedByThisCall(ctx, 'issueType.delete', call, s.find('issueTypes'), a.type);
      const target = replayed ?? resolveType(s, a.type);
      const replacement = resolveType(s, a.replacement);
      if (replacement.id === target.id) {
        throw new ToolInputError(`Pick a different issue type to move the issues to. Valid: ${issueTypesList(s).filter((t) => t.id !== target.id).map((t) => t.name).join(', ')}.`);
      }
      const moved = replayed ? 0 : s.find('issues', { typeId: target.id }).length;
      await mutate(ctx, 'issueType.delete', { id: target.id, replacementTypeId: replacement.id }, call, target.id);
      const note = moved ? ` ${moved} issue${moved === 1 ? '' : 's'} moved to ${replacement.name}.` : '';
      return ok(`Deleted issue type ${target.name}.${note}`, { deleted: target.name, replacement: replacement.name, issuesMoved: moved });
    }),
  );

  // ---------------------------------------------------------------- project settings

  const StatusEntry = z.object({
    name: z.string().describe('The status to change, by name; a name the project does not have creates it.'),
    color: Hex.optional(),
    category: z.enum(STATUS_CATEGORIES).optional().describe('Required when creating a status.'),
    rename_to: z.string().optional(),
    delete: z.object({ move_to: z.string().describe('Status the deleted status\'s issues move to.') }).optional(),
  });
  type StatusEntryInput = z.infer<typeof StatusEntry>;
  interface UpdateProjectInput {
    project: string;
    name?: string;
    description?: string;
    color?: string;
    icon?: string | null;
    key?: string;
    state?: 'active' | 'paused' | 'archived';
    statuses?: StatusEntryInput[];
    idempotency_key?: string;
  }

  const REPLAYED: Record<string, string> = { 'status.create': 'Created', 'status.update': 'Updated', 'status.delete': 'Deleted' };

  /** One status entry, applied against the store as it is right now (earlier steps may have created or renamed statuses). */
  async function applyStatusEntry(ctx: ToolContext, projectId: string, e: StatusEntryInput, index: number, call: ToolCall): Promise<string> {
    // Each entry has its own idempotency target (by position), so one key covers the whole sequence.
    const target = `${projectId}:status:${index}`;
    // A retry of a call that already landed this entry has nothing left to do, and the names it matched have since changed.
    const done = REPLAYED[(await appliedMutation(ctx, call, target)) ?? ''];
    if (done) return `${done} status "${e.name}" (already applied).`;
    const s = await loadStore(ctx);
    const project = s.get('projects', projectId)!;
    const statuses = statusesFor(s, projectId);
    const existing = byIdOrName(statuses, e.name)[0];
    const valid = statuses.map((x) => x.name).join(', ');
    if (e.delete) {
      if (!existing) throw new ToolInputError(`Can't delete status "${e.name}": ${project.name} has no such status. Valid: ${valid}.`);
      const moveTo = resolveStatus(s, project, e.delete.move_to);
      if (moveTo.id === existing.id) throw new ToolInputError(`move_to must be a different status than "${existing.name}". Valid: ${statuses.filter((x) => x.id !== existing.id).map((x) => x.name).join(', ')}.`);
      const moved = s.find('issues', { statusId: existing.id }).length;
      await mutate(ctx, 'status.delete', { id: existing.id, targetStatusId: moveTo.id }, call, target);
      return `Deleted status "${existing.name}"${moved ? `; ${moved} issue${moved === 1 ? '' : 's'} moved to "${moveTo.name}"` : ''}.`;
    }
    if (existing) {
      const patch = { name: e.rename_to, color: e.color, category: e.category };
      const changed = Object.entries(patch).filter(([, value]) => value !== undefined).map(([field]) => field);
      if (!changed.length) return `Status "${existing.name}" left as it is (nothing to change).`;
      await mutate(ctx, 'status.update', { id: existing.id, ...patch }, call, target);
      return `Updated status "${existing.name}": ${changed.join(', ')}.`;
    }
    if (e.rename_to !== undefined) throw new ToolInputError(`Can't rename status "${e.name}": ${project.name} has no such status. Valid: ${valid}.`);
    if (e.category === undefined) {
      throw new ToolInputError(`"${e.name}" is not a status of ${project.name}, so it would be created, and a new status needs a category (${STATUS_CATEGORIES.join(', ')}). Existing: ${valid}.`);
    }
    await mutate(ctx, 'status.create', { id: newId(), projectId, name: e.name, color: e.color ?? CATEGORY_COLOR[e.category], category: e.category }, call, target);
    return `Created status "${e.name}" (${e.category}).`;
  }

  const projectOut = (ctx: ToolContext, s: MemoryStore, p: ProjectRow) => ({
    key: p.key,
    name: p.name,
    description: p.description,
    icon: p.icon,
    color: p.color,
    state: p.state,
    keyAliases: live(s.find('keyAliases', { projectId: p.id })).map((a) => a.alias).sort(),
    statuses: statusesFor(s, p.id).map((x) => ({ name: x.name, category: x.category, color: x.color })),
    url: projectUrl(ctx, p),
  });

  server.registerTool(
    'update_project',
    {
      title: 'Update project',
      description:
        'Change a project: name, description, color, icon (an emoji), key, state (active, paused, archived), and its statuses. ' +
        'Changing the key keeps the old one working: old issue ids, branch names and project references still resolve. ' +
        'statuses is a list applied in order, each entry matching a status by name: an existing one is updated (color, category, rename_to) or deleted (delete: {move_to}, which moves its issues); a name the project does not have is created (category required). ' +
        'The steps run one after another; on the first failure it stops and reports what was applied and what was not.',
      inputSchema: z.object({
        project: z.string().describe('Project key (an old key works too) or name.'),
        name: z.string().optional(),
        description: z.string().optional(),
        color: Hex.optional(),
        icon: z.string().nullable().optional().describe('An emoji or a short symbol; null clears it.'),
        key: z.string().optional().describe('New issue prefix: 1–24 letters or digits, starting with a letter.'),
        state: z.enum(['active', 'paused', 'archived']).optional(),
        statuses: z.array(StatusEntry).max(50).optional(),
        idempotency_key: IdemKey,
      }),
    },
    withCtx(async (ctx, a: UpdateProjectInput) => {
      const s = await loadStore(ctx);
      const call: ToolCall = { tool: 'update_project', input: a };
      // A retry of a call that renamed the project, addressed by its old name: the name is gone, but the DO remembers one of its steps.
      let project: ProjectRow;
      try {
        project = resolveProject(s, a.project);
      } catch (e) {
        if (!(e instanceof ResolveError)) throw e;
        const targets = (p: ProjectRow) => [`${p.id}:settings`, `${p.id}:state`, ...(a.statuses ?? []).map((_, i) => `${p.id}:status:${i}`)];
        let replayed: ProjectRow | undefined;
        for (const p of s.find('projects')) {
          for (const target of targets(p)) if (await appliedMutation(ctx, call, target)) replayed = p;
          if (replayed) break;
        }
        if (!replayed) throw e;
        project = replayed;
      }
      // Everything that can be checked without touching anything is checked first, so a bad entry stops the call before step one.
      for (const e of a.statuses ?? []) {
        if (e.delete && (e.rename_to !== undefined || e.color !== undefined || e.category !== undefined)) {
          throw new ToolInputError(`Status "${e.name}": delete can't be combined with rename_to, color or category.`);
        }
      }
      const fields = { name: a.name, description: a.description, color: a.color, icon: a.icon, key: a.key };
      const changedFields = Object.entries(fields).filter(([, value]) => value !== undefined).map(([field]) => field);
      const steps: Array<{ label: string; run: () => Promise<string> }> = [];
      if (changedFields.length) {
        steps.push({
          label: `Project settings (${changedFields.join(', ')})`,
          run: async () => {
            const r = await mutate(ctx, 'project.update', { id: project.id, ...fields, aliasId: newId() }, call, `${project.id}:settings`);
            const keyNote = a.key !== undefined && a.key.toUpperCase() !== project.key ? ` ${project.key} still resolves to this project.` : '';
            return `${r.duplicate ? 'Already applied' : 'Updated'}: ${changedFields.join(', ')}.${r.duplicate ? '' : keyNote}`;
          },
        });
      }
      if (a.state !== undefined) {
        steps.push({
          label: `State (${a.state})`,
          run: async () => {
            const r = await mutate(ctx, 'project.archive', { id: project.id, state: a.state! }, call, `${project.id}:state`);
            return r.duplicate ? 'Already applied.' : `State is now ${a.state}.`;
          },
        });
      }
      (a.statuses ?? []).forEach((e, i) => steps.push({ label: `Status "${e.name}"`, run: () => applyStatusEntry(ctx, project.id, e, i, call) }));
      if (!steps.length) throw new ToolInputError('Nothing to change. Pass name, description, color, icon, key, state or statuses.');

      const applied: Array<{ step: string; result: string }> = [];
      let failure: { step: string; error: string } | null = null;
      for (const step of steps) {
        try {
          applied.push({ step: step.label, result: await step.run() });
        } catch (e) {
          // Anything can fail mid-sequence; what was applied is still reported. Unknown errors are logged, not shown.
          const known = e instanceof ResolveError || e instanceof MutationError || e instanceof ToolInputError;
          if (!known) console.error('Slate MCP update_project step failed', e instanceof Error ? e.stack : String(e));
          failure = { step: step.label, error: known ? (e as Error).message : 'Something went wrong in Slate. Try again.' };
          break;
        }
      }
      const after = await loadStore(ctx);
      const current = projectOut(ctx, after, after.get('projects', project.id)!);
      const notRun = steps.slice(applied.length + (failure ? 1 : 0)).map((x) => x.label);
      const lines = applied.map((x) => `- ${x.step}: ${x.result}`);
      if (!failure) return ok([`Updated project ${current.name} (${current.key}).`, ...lines].join('\n'), { ...current, steps: applied });
      const text = [
        `Stopped at ${failure.step}: ${failure.error}`,
        applied.length ? `Applied before that:\n${lines.join('\n')}` : 'Nothing was applied.',
        ...(notRun.length ? [`Not run: ${notRun.join('; ')}.`] : []),
      ].join('\n');
      const result: ToolResult = ok(text, { ...current, steps: applied, failed: failure, notRun });
      return { ...result, isError: true };
    }),
  );

  // ---------------------------------------------------------------- views

  const ViewFiltersInput = z
    .object({
      statuses: z.array(z.string()).optional().describe('Status names. In a project view, that project\'s statuses. In a workspace view, every existing project\'s status with that name: the view stores ids per existing project, so a project created later is not covered; status_categories is the durable choice for workspace views.'),
      status_categories: z.array(z.enum(STATUS_CATEGORIES)).optional(),
      types: z.array(z.string()).optional().describe('Issue type names.'),
      labels: z.array(z.string()).optional().describe('Label names.'),
      milestones: z.array(z.string().nullable()).optional().describe('Milestone names. null (or "No milestone") matches issues with no milestone; a milestone with that literal name is reached by id.'),
      priorities: z.array(z.union([z.string(), z.number()])).optional().describe('none, urgent, high, medium, low (or 0–4).'),
      assignee: z.string().optional().describe('"me" (whoever runs the view), "none", or a member email.'),
      creator: z.string().optional().describe('Who created the issue: "me" (whoever runs the view) or a member email. Issues an agent created belong to the agent, not to you.'),
      text: z.string().optional().describe('Case-insensitive match in title or description.'),
      include_completed: z.boolean().optional().describe('false hides done and canceled issues.'),
      include_archived: z.boolean().optional().describe('Workspace views only: include archived projects\' issues.'),
    })
    .strict();
  type ViewFiltersArg = z.infer<typeof ViewFiltersInput>;

  /** Human names to the ids a stored view holds. Empty lists are dropped by normalizeFilters ("no filter"). */
  async function resolveFilters(ctx: ToolContext, s: MemoryStore, project: ProjectRow | null, f: ViewFiltersArg): Promise<ViewFilters> {
    const projectIds = new Set(live(s.find('projects')).map((p) => p.id));
    const out: ViewFilters = {};
    if (f.statuses) {
      const pool = project ? statusesFor(s, project.id) : live(s.find('statuses')).filter((x) => projectIds.has(x.projectId));
      out.statusIds = f.statuses.flatMap((ref) => {
        const matches = byIdOrName(pool, ref);
        if (!matches.length) {
          const names = [...new Set(pool.map((x) => x.name))].join(', ');
          throw new ToolInputError(`No status "${ref}"${project ? ` in ${project.name}` : ' in any project'}. Valid: ${names}. To filter by kind of status, use status_categories (${STATUS_CATEGORIES.join(', ')}).`);
        }
        return matches.map((x) => x.id);
      });
    }
    if (f.status_categories) out.categories = [...f.status_categories] as StatusCategory[];
    if (f.types) out.typeIds = f.types.map((ref) => resolveType(s, ref).id);
    if (f.labels) {
      out.labelIds = f.labels.flatMap((ref) => {
        if (project) return [resolveLabel(s, ref, project).id];
        const matches = byIdOrName(live(s.find('labels')), ref);
        return matches.length ? matches.map((l) => l.id) : [resolveLabel(s, ref, null).id];
      });
    }
    if (f.milestones) {
      out.milestoneIds = f.milestones.flatMap((ref): Array<string | null> => {
        if (ref === null || ref.trim().toLowerCase() === 'no milestone') return [null];
        if (project) return [resolveMilestone(s, ref, project).id];
        const matches = byIdOrName(live(s.find('milestones')).filter((m) => projectIds.has(m.projectId)), ref);
        return matches.length ? matches.map((m) => m.id) : [resolveMilestone(s, ref, null).id];
      });
    }
    if (f.priorities) out.priorities = f.priorities.map(parsePriority);
    if (f.assignee !== undefined) {
      const ref = f.assignee.trim().toLowerCase();
      // "me" is stored as "me": the view shows each viewer their own issues.
      out.assignee = ref === 'me' || ref === 'none' ? ref : ((await resolveAssignee(ctx, f.assignee)) ?? 'none');
    }
    if (f.creator !== undefined) out.creator = await resolveCreator(ctx, f.creator);
    if (f.text !== undefined) out.text = f.text;
    if (f.include_completed !== undefined) out.includeCompleted = f.include_completed;
    if (f.include_archived !== undefined) out.includeArchived = f.include_archived;
    // The same thing named twice (or by id and name) is one entry.
    return normalizeFilters(Object.fromEntries(Object.entries(out).map(([key, value]) => [key, Array.isArray(value) ? [...new Set(value)] : value])) as ViewFilters);
  }

  const GroupBy = z.enum(['status', 'priority', 'type', 'label', 'milestone', 'none']);
  const OrderBy = z.enum(['manual', 'priority', 'updated', 'created']);
  const Layout = z.enum(['list', 'board']);

  server.registerTool(
    'list_views',
    {
      title: 'List views',
      description: 'Saved views, with their filters in human names. With a project: that project\'s views and the workspace\'s. Without: every view.',
      inputSchema: z.object({ project: ProjectArg }),
      annotations: READ,
    },
    withCtx(async (ctx, a: { project?: string }) => {
      const s = await loadStore(ctx);
      const project = a.project ? resolveProject(s, a.project) : null;
      const projects = new Set(projectsList(s).map((p) => p.id));
      const rank = (id: string | null) => (id === null ? -1 : [...projects].indexOf(id));
      const views = live(s.find('views'))
        .filter((v) => (project ? v.projectId === null || v.projectId === project.id : v.projectId === null || projects.has(v.projectId)))
        .sort((x, y) => rank(x.projectId) - rank(y.projectId) || bySortOrder(x, y))
        .map((v) => viewOut(s, v, ctx.props.userId));
      const summary = views.length ? views.map((v) => `- **${v.name}** (${v.project ?? 'workspace'}) — grouped by ${v.group_by}, ${v.layout}`).join('\n') : 'No saved views yet. Create one with save_view.';
      return ok(summary, { views });
    }),
  );

  /** The view named, preferring the project's own; a view of another scope still resolves so the caller can say why it can't be used. */
  function findView(s: MemoryStore, ref: string, project: ProjectRow | null) {
    try {
      return resolveView(s, ref, project);
    } catch (e) {
      if (!(e instanceof ResolveError) || !project) throw e;
      try {
        return resolveView(s, ref, null);
      } catch {
        throw e;
      }
    }
  }

  server.registerTool(
    'save_view',
    {
      title: 'Save view',
      description:
        'Create a saved view, or update one by passing view (its name or id). A view is a filter plus grouping, ordering and layout; with project it belongs to that project, without it spans the workspace (a workspace-wide view needs a workspace admin). ' +
        'Filters use names (statuses, types, labels, milestones), priority names, assignee "me" / "none" / an email, and creator "me" / an email; they are checked and stored as ids. ' +
        'When updating, filters replaces all the view\'s filters and the other fields change only if given.',
      inputSchema: z.object({
        name: z.string().optional().describe('Required when creating; when updating, renames the view.'),
        project: ProjectArg.describe('Project key or name. Omit for a workspace view.'),
        filters: ViewFiltersInput.optional(),
        group_by: GroupBy.optional().describe('Default status.'),
        order_by: OrderBy.optional().describe('Default manual.'),
        layout: Layout.optional().describe('Default list.'),
        show_sub_issues: z.boolean().optional().describe('Default true.'),
        view: z.string().optional().describe('An existing view\'s name or id: update it instead of creating one.'),
        idempotency_key: IdemKey,
      }),
    },
    withCtx(
      async (ctx, a: { name?: string; project?: string; filters?: ViewFiltersArg; group_by?: StoredViewQuery['groupBy']; order_by?: StoredViewQuery['orderBy']; layout?: StoredViewQuery['layout']; show_sub_issues?: boolean; view?: string; idempotency_key?: string }) => {
        const s = await loadStore(ctx);
        const project = a.project ? resolveProject(s, a.project) : null;
        const call: ToolCall = { tool: 'save_view', input: a };
        // A retry of a rename: the old name is gone, but this call already changed the view.
        const existing = a.view ? await resolveOrReplayed(ctx, 'view.update', call, s.find('views'), () => findView(s, a.view!, project)) : null;
        if (existing && project && existing.projectId !== project.id) {
          const home = existing.projectId === null ? 'the workspace' : s.get('projects', existing.projectId)?.name;
          throw new ToolInputError(`View "${existing.name}" belongs to ${home}; a view can't change project. Create a new view instead.`);
        }
        const scope = existing ? (existing.projectId === null ? null : (s.get('projects', existing.projectId) ?? null)) : project;
        const base = existing ? normalizeStoredQuery(existing.query) : null;
        const filters = a.filters ? await resolveFilters(ctx, s, scope, a.filters) : (base?.filters ?? {});
        const showSubIssues = a.show_sub_issues ?? base?.showSubIssues;
        const query = {
          filters,
          groupBy: a.group_by ?? base?.groupBy,
          orderBy: a.order_by ?? base?.orderBy,
          layout: a.layout ?? base?.layout,
          ...(showSubIssues === undefined ? {} : { showSubIssues }),
        };
        if (existing) {
          if (a.name === undefined && a.filters === undefined && a.group_by === undefined && a.order_by === undefined && a.layout === undefined && a.show_sub_issues === undefined) {
            throw new ToolInputError('Nothing to change. Pass name, filters, group_by, order_by, layout or show_sub_issues.');
          }
          await mutate(ctx, 'view.update', { id: existing.id, name: a.name, query }, call, existing.id);
          const after = await loadStore(ctx);
          const view = viewOut(after, after.get('views', existing.id)!, ctx.props.userId);
          return ok(`Updated view ${view.name}.`, view);
        }
        if (a.name === undefined) throw new ToolInputError('A new view needs a name. To change an existing view, pass view.');
        const r = await mutate(ctx, 'view.create', { id: newId(), name: a.name, projectId: scope?.id ?? null, query }, call, scope?.id);
        const after = await loadStore(ctx);
        const stored = after.get('views', r.entityId!);
        if (!stored) throw new MutationError('conflict', IDEM_REUSED);
        const view = viewOut(after, stored, ctx.props.userId);
        if (stored.deletedAt !== null) return ok(`That view (${view.name}) was saved earlier and has since been deleted.`, { ...view, deleted: true });
        return ok(`Saved view ${view.name} (${view.project ?? 'workspace'}). Run it with run_view.`, view);
      },
    ),
  );

  server.registerTool(
    'delete_view',
    {
      title: 'Delete view',
      description: 'Delete a saved view. The issues it showed are untouched. A workspace-wide view needs a workspace admin.',
      inputSchema: z.object({ view: z.string().describe('View name or id.'), project: ProjectArg.describe('Project key or name; picks the project\'s view when a workspace view has the same name.'), idempotency_key: IdemKey }),
      annotations: DESTRUCTIVE,
    },
    withCtx(async (ctx, a: { view: string; project?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const project = a.project ? resolveProject(s, a.project) : null;
      const call: ToolCall = { tool: 'delete_view', input: a };
      const replayed = await removedByThisCall(ctx, 'view.delete', call, s.find('views').filter((v) => !project || v.projectId === null || v.projectId === project.id), a.view);
      const target = replayed ?? resolveView(s, a.view, project);
      await mutate(ctx, 'view.delete', { id: target.id }, call, target.id);
      return ok(`Deleted view ${target.name}.`, { deleted: target.name, project: target.projectId === null ? null : (s.get('projects', target.projectId)?.key ?? null) });
    }),
  );

  server.registerTool(
    'run_view',
    {
      title: 'Run view',
      description:
        'The issues a saved view shows, in the view\'s order, each with the group it sits in (an issue with several labels appears once per label group when grouped by label). ' +
        'Deleted entries are skipped; a filter whose entries are all deleted matches nothing.',
      inputSchema: z.object({ view: z.string().describe('View name or id.'), project: ProjectArg.describe('Project key or name; picks the project\'s view when a workspace view has the same name.'), limit: Limit, cursor: Cursor }),
      annotations: READ,
    },
    withCtx(async (ctx, a: { view: string; project?: string; limit?: number; cursor?: string }) => {
      const s = await loadStore(ctx);
      const view = resolveView(s, a.view, a.project ? resolveProject(s, a.project) : null);
      const q = normalizeStoredQuery(view.query);
      const groups = evaluate(s, { projectId: view.projectId, ...q }, { meId: ctx.props.userId }).filter((g) => g.issues.length > 0);
      const rows = groups.flatMap((g) => g.issues.map((issue) => ({ group: g.label, issue })));
      const { page, nextCursor } = paginate(rows, a.limit, a.cursor);
      const issues = page.map(({ group, issue }) => ({ ...issueSummary(s, ctx, issue), group }));
      const lines = issues.map((i, n) => `${n === 0 || issues[n - 1].group !== i.group ? `\n## ${i.group}\n` : ''}${issueLine(i)}`);
      const summary = issues.length ? `${view.name}: ${rows.length} issue${rows.length === 1 ? '' : 's'}${nextCursor ? ` (showing ${issues.length})` : ''}\n${lines.join('\n')}` : `${view.name}: no issues match.`;
      return ok(summary, { view: view.name, total: rows.length, groups: groups.map((g) => ({ group: g.label, count: g.issues.length })), issues, nextCursor });
    }),
  );

}
