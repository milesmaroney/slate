import { useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo, type ReactNode } from 'react';
import { localCalendar } from '../../shared/insights/calendar';
import { cumulativeFlow } from '../../shared/insights/flow';
import { projectInsights } from '../../shared/insights/project';
import { OPEN_CATEGORIES, type Slice } from '../../shared/insights/breakdown';
import { THROUGHPUT_WEEKS } from '../../shared/insights/throughput';
import { categoryOf } from '../../shared/insights/timeline';
import { bySortOrder } from '../../shared/mutators/common';
import { issueRef } from '../../shared/queries';
import { PRIORITY_LABELS, type Priority } from '../../shared/schema';
import { CumulativeFlowChart, CycleTimeChart, DonutChart, ThroughputChart, type DonutSlice, type ThroughputSeries } from '../charts';
import { ProjectActions, useProject } from '../projects/ProjectIssues';
import { useSync, useView } from '../sync/react';
import { useMedia } from '../ui/useMedia';
import { ChartCard, Headline } from './ChartCard';
import { historyMissing, useTimelines, useToday } from './hooks';
import { MeasureToggle } from './MeasureToggle';
import { useProjectMeasure } from './measure';
import { Segmented } from './Segmented';

const RANGES = [
  { id: 30, label: '30 days' },
  { id: 90, label: '90 days' },
] as const;
type Range = (typeof RANGES)[number]['id'];

/** Priority slices' colours, Urgent to No priority. */
const PRIORITY_COLORS: Record<Priority, string> = { 1: '#ff5f8f', 2: '#ffd166', 3: '#8b7bff', 4: '#47d7ff', 0: '#6b7088' };

/**
 * Type slices, largest first; ties by count, then by name (ids are random UUIDs, so an id order would change between
 * workspaces). The MCP `get_insights` breakdown sorts the same way.
 */
const byValueThenName = (a: DonutSlice, b: DonutSlice) => b.value - a.value || b.count - a.count || a.name.localeCompare(b.name);

/** Every issue type, deleted ones too (completed issues may still carry one), in the pickers' order. */
function useTypes(): { id: string; name: string; color: string }[] {
  // A string, so the page re-renders only when a type's name, colour or order changes, not on every replica change.
  const key = useView((s) => JSON.stringify([...s.find('issueTypes')].sort(bySortOrder).map((t) => [t.id, t.name, t.color])), []);
  return useMemo(() => (JSON.parse(key) as [string, string, string][]).map(([id, name, color]) => ({ id, name, color })), [key]);
}

/**
 * A project's Insights tab (spec §4): cumulative flow, weekly throughput, cycle time and open work, each in a card.
 * The flow rewinds history, so it waits for it as the burndown does (FM-84); the others read today's rows.
 */
export function ProjectInsights() {
  const project = useProject();
  const { range: rangeParam } = useSearch({ from: '/w/$slug/p/$key/insights' });
  const range: Range = rangeParam === 90 ? 90 : 30;
  const navigate = useNavigate({ from: '/w/$slug/p/$key/insights' });
  const setRange = (v: Range) => void navigate({ search: (s) => ({ ...s, range: v === 90 ? 90 : undefined }), replace: true });
  const history = useTimelines();
  const { store, timelines, complete } = history;
  const today = useToday();
  const { measure, estimated, setMeasure } = useProjectMeasure(project.id);
  const types = useTypes();
  const { workspace } = useSync();
  const isPhone = useMedia('(max-width: 767px)');
  const height = isPhone ? 220 : 260;

  // `now` is read fresh in both: a change confirmed a moment ago is later than any cached clock. `timelines` changes
  // with the history and with every confirmed change to an issue or a status, which is all either reads besides the
  // project; `today` re-runs them after midnight.
  const flow = useMemo(
    () => (complete ? cumulativeFlow({ timelines, categoryOf: categoryOf(store), projectId: project.id, calendar: localCalendar, now: Date.now(), days: range, measure }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [complete, store, timelines, project.id, range, measure, today],
  );
  const insights = useMemo(
    () => projectInsights({ store, projectId: project.id, calendar: localCalendar, now: Date.now(), measure }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, timelines, project.id, measure, today],
  );

  // The types with something done in these weeks, in the pickers' order (bottom of the stack first). In points an
  // unestimated completion adds a 0 entry; a type with nothing but those has no bar to show, so it isn't in the legend.
  const series = useMemo<ThroughputSeries[]>(() => {
    const seen = new Set(insights.throughput.flatMap((w) => Object.keys(w.byKey).filter((k) => w.byKey[k] > 0)));
    const known = types.filter((t) => seen.has(t.id)).map((t) => ({ key: t.id, name: t.name, color: t.color }));
    const unknown = [...seen].filter((k) => !types.some((t) => t.id === k)).map((k) => ({ key: k, name: 'Other', color: '#6b7088' }));
    return [...known, ...unknown];
  }, [insights.throughput, types]);
  const throughputTotal = insights.throughput.reduce((sum, w) => sum + w.total, 0);

  // The cycle-time dots' names: each point's issue ref and title.
  const cycleIssues = useMemo(() => {
    const out = new Map<string, { ref: string; title: string }>();
    for (const p of insights.cycleTime.points) {
      const issue = store.get('issues', p.issueId);
      if (issue) out.set(p.issueId, { ref: issueRef(project, issue), title: issue.title });
    }
    return out;
  }, [insights.cycleTime, store, project]);
  const openIssue = (issueId: string) => {
    const ref = cycleIssues.get(issueId)?.ref;
    if (ref) void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref } });
  };
  const { p50, neverStarted } = insights.cycleTime;

  // A slice opens the Issues tab filtered to it and to the open categories, with sub-issues shown whatever the
  // project's remembered display says (open work counts them), so the list is exactly the slice (FM-88).
  const donuts = useMemo(() => {
    const params = { slug: workspace.slug, key: project.key };
    const href = (f: Record<string, unknown>) => ({ to: '/w/$slug/p/$key', params, search: { f: { ...f, categories: [...OPEN_CATEGORIES] }, sub: 'show' } });
    const typeOf = new Map(types.map((t) => [t.id, t]));
    const byType = insights.openWork.byType
      .map((s: Slice): DonutSlice => {
        const t = typeOf.get(s.key);
        return { ...s, name: t?.name ?? 'Other', color: t?.color ?? '#6b7088', href: href({ typeIds: [s.key] }) };
      })
      .sort(byValueThenName);
    const byPriority = insights.openWork.byPriority.map((s: Slice): DonutSlice => {
      const p = Number(s.key) as Priority;
      return { ...s, name: PRIORITY_LABELS[p], color: PRIORITY_COLORS[p], href: href({ priorities: [p] }) };
    });
    return { byType, byPriority };
  }, [insights.openWork, types, workspace.slug, project.key]);
  const unit = measure === 'count' ? 'issues' : 'points';
  const one = measure === 'count' ? 'issue' : 'point';

  // Behind the replica and the last fetch failed: say why instead of drawing a wrong chart. Otherwise a fetch is on its
  // way: a blank box of the chart's height, so the chart appears once, without morphing through partial history.
  const missing = historyMissing(history);

  return (
    <>
      {estimated && (
        <ProjectActions>
          <MeasureToggle value={measure} onChange={setMeasure} />
        </ProjectActions>
      )}
      <div className="h-full overflow-y-auto">
        <div className="grid gap-3 p-4 pb-24 md:gap-4 md:p-6 lg:grid-cols-2">
          <ChartCard
            title="Cumulative flow"
            headline={<Headline value={insights.openWork.total} unit={`${insights.openWork.total === 1 ? one : unit} open`} />}
            actions={<Segmented label="Range" options={RANGES} value={range} onChange={setRange} />}
            caption="Issues in this project by status at the end of each day. Canceled issues are left out."
          >
            {missing ? (
              <Placeholder height={height}>{missing}</Placeholder>
            ) : flow ? (
              <CumulativeFlowChart days={flow} measure={measure} label={project.name} height={height} />
            ) : (
              <div data-testid="flow-waiting" aria-hidden="true" style={{ height }} />
            )}
          </ChartCard>
          <ChartCard
            title="Weekly throughput"
            headline={<Headline value={throughputTotal} unit={`${throughputTotal === 1 ? one : unit} in ${THROUGHPUT_WEEKS} weeks`} />}
            caption="Issues now in this project, completed per week (Monday start)."
          >
            <ThroughputChart weeks={insights.throughput} series={series} measure={measure} label={project.name} height={height} />
          </ChartCard>
          <ChartCard
            title="Cycle time"
            headline={p50 === null ? '—' : <Headline value={p50.toFixed(1)} unit="days median" />}
            caption={
              <>
                Started → completed, last 90 days.
                {neverStarted > 0 && (
                  <>
                    {' '}
                    <span>{neverStarted} never started, not shown</span>.
                  </>
                )}
              </>
            }
          >
            <CycleTimeChart cycle={insights.cycleTime} issues={cycleIssues} label={project.name} onOpen={openIssue} height={height} />
          </ChartCard>
          {/* No headline: each donut's centre carries the total. */}
          <ChartCard title="Open work">
            <div className="grid gap-6 sm:grid-cols-2 sm:gap-4">
              <DonutChart slices={donuts.byType} total={insights.openWork.total} measure={measure} label="Open work by type" />
              <DonutChart slices={donuts.byPriority} total={insights.openWork.total} measure={measure} label="Open work by priority" />
            </div>
          </ChartCard>
        </div>
      </div>
    </>
  );
}

function Placeholder({ height, children }: { height: number; children: ReactNode }) {
  return (
    <p role="status" className="grid place-items-center rounded-lg border border-dashed border-line px-4 text-center text-sm text-faint" style={{ height }}>
      {children}
    </p>
  );
}
