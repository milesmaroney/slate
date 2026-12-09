import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Measure } from '../../shared/insights/burndown';
import { utcCalendar } from '../../shared/insights/calendar';
import { CYCLE_DAYS } from '../../shared/insights/cycle-time';
import { projectInsights } from '../../shared/insights/project';
import type { MemoryStore } from '../../shared/memory-store';
import { resolveProject } from '../../shared/resolve';
import { PRIORITY_LABELS, type Priority } from '../../shared/schema';
import type { Env } from '../env';
import type { McpProps } from '../oauth/provider';
import { ctxRunner, loadStore, ok, ToolInputError } from './context';

const READ = { readOnlyHint: true } as const;

const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);
const record = (pairs: Array<[string, number]>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [k, v] of pairs) out[k] = (out[k] ?? 0) + v;
  return out;
};
const listed = (r: Record<string, number>) => Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';

export function registerInsightTools(server: McpServer, env: Env, props: McpProps) {
  const withCtx = ctxRunner(env, props);

  server.registerTool(
    'get_insights',
    {
      title: 'Get insights',
      description:
        'Throughput (issues completed per week, last 12 weeks, stacked by type for a project or by project for the workspace), cycle-time percentiles (started → completed, last 90 days) and the open-work breakdown (by type, priority and status category). Without project: every non-archived project. measure: count (default) or points. Weeks are UTC, starting Monday.',
      inputSchema: z.object({
        project: z.string().optional().describe('Project key or name. Omit for the whole workspace (archived projects excluded).'),
        measure: z.enum(['count', 'points']).optional().describe('count (default) or points: sums estimates; unestimated issues count 0.'),
      }),
      annotations: READ,
    },
    withCtx(async (ctx, a: { project?: string; measure?: Measure }) => {
      const s: MemoryStore = await loadStore(ctx);
      // Only an absent project means the workspace: an empty one is a mistake, not a wider question.
      if (a.project !== undefined && a.project.trim() === '') throw new ToolInputError('Give a project key or name, or leave project out for the whole workspace.');
      const project = a.project !== undefined ? resolveProject(s, a.project) : null;
      const measure: Measure = a.measure ?? 'count';
      const insights = projectInsights({ store: s, projectId: project?.id ?? null, calendar: utcCalendar, now: Date.now(), measure });
      const typeName = (id: string) => s.get('issueTypes', id)?.name ?? 'Unknown';
      const projectKey = (id: string) => s.get('projects', id)?.key ?? 'Unknown';
      const stackName = project ? typeName : projectKey;

      const weeks = insights.throughput.map((w) => ({ week: w.week, total: w.total, by: record(Object.entries(w.byKey).map(([k, v]) => [stackName(k), v])) }));
      const total = weeks.reduce((n, w) => n + w.total, 0);
      const ct = insights.cycleTime;
      const cycleTime = { windowDays: CYCLE_DAYS, count: ct.points.length, p50Days: round1(ct.p50), p85Days: round1(ct.p85), neverStarted: ct.neverStarted };
      const ow = insights.openWork;
      const openWork = {
        total: ow.total,
        count: ow.count,
        // Largest first, then most issues, then by name: the Insights tab's donut order (ids are random, so never by id).
        byType: record(
          ow.byType
            .map((x) => ({ name: typeName(x.key), value: x.value, count: x.count }))
            .sort((x, y) => y.value - x.value || y.count - x.count || x.name.localeCompare(y.name))
            .map((x): [string, number] => [x.name, x.value]),
        ),
        byPriority: record(ow.byPriority.map((x) => [PRIORITY_LABELS[Number(x.key) as Priority], x.value])),
        byCategory: record(ow.byCategory.map((x) => [x.key, x.value])),
      };

      const unit = measure === 'points' ? 'points ' : '';
      const never = cycleTime.neverStarted ? `; ${cycleTime.neverStarted} never started` : '';
      const cycleLine = cycleTime.count
        ? `Cycle time (${CYCLE_DAYS} days): p50 ${cycleTime.p50Days} days, p85 ${cycleTime.p85Days} days over ${cycleTime.count} issues${never}.`
        : cycleTime.neverStarted
          ? `Cycle time: no started issues completed in the last ${CYCLE_DAYS} days${never}.`
          : `Cycle time: no issues completed in the last ${CYCLE_DAYS} days.`;
      const lines = [
        `**Insights — ${project ? project.name : 'Workspace'}**`,
        `Throughput: ${total} ${unit}done in the last 12 weeks (this week ${weeks.at(-1)?.total ?? 0}).`,
        cycleLine,
        `Open work: ${openWork.count} open${measure === 'points' ? ` (${openWork.total} points)` : ''} — ${unit}by type: ${listed(openWork.byType)}; ${unit}by priority: ${listed(openWork.byPriority)}`,
        'Weeks are UTC (Monday start).',
      ];
      return ok(lines.join('\n'), {
        scope: project ? 'project' : 'workspace',
        project: project?.key ?? null,
        measure,
        weeksAreUtc: true,
        throughput: { weeks, total },
        cycleTime,
        openWork,
      });
    }),
  );
}
