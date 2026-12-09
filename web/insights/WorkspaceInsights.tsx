import { useNavigate } from '@tanstack/react-router';
import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { HEATMAP_WEEKS, heatmap as buildHeatmap } from '../../shared/insights/activity';
import { localCalendar } from '../../shared/insights/calendar';
import { workspaceHealth } from '../../shared/insights/health';
import { roadmap as buildRoadmap } from '../../shared/insights/roadmap';
import { THROUGHPUT_WEEKS, weeklyThroughput } from '../../shared/insights/throughput';
import { workIndex } from '../../shared/insights/work-index';
import { projectsList } from '../../shared/queries';
import { ChartIcon } from '../app/icons';
import { asOfTime } from '../charts/format';
import { HeatmapChart, HeatmapSlot, INSIGHTS_CHART_HEIGHT, RoadmapChart, ThroughputChart, type ThroughputSeries } from '../charts';
import { useSync, useView } from '../sync/react';
import { PageHeader } from '../ui/screens';
import { useMedia } from '../ui/useMedia';
import { useActivity } from './activity-store';
import { ChartCard, Headline } from './ChartCard';
import { HealthBoard } from './HealthBoard';
import { useToday } from './hooks';
import { MeasureToggle } from './MeasureToggle';
import { hasEstimates, useMeasure } from './measure';

/**
 * Workspace Insights at `/w/$slug/insights` (spec §5.2): the project health board, the roadmap, the activity heatmap
 * and throughput across projects. Archived projects are left out of all of them (FM-89). Everything reads the
 * confirmed store, as the charts do.
 */
export function WorkspaceInsights() {
  const { replica, workspace } = useSync();
  const seq = useSyncExternalStore(replica.subscribe, () => replica.seq);
  const store = replica.confirmedStore;
  const today = useToday();
  const activity = useActivity();
  const isPhone = useMedia('(max-width: 767px)');
  const height = isPhone ? 220 : INSIGHTS_CHART_HEIGHT;

  // The measure drives throughput only; health counts are always issues. Points mean nothing without an estimate.
  const [chosen, setMeasure] = useMeasure();
  const estimated = useView((s) => {
    const listed = new Set(projectsList(s).filter((p) => p.state !== 'archived').map((p) => p.id));
    return hasEstimates(s.find('issues').filter((i) => listed.has(i.projectId)));
  }, []);
  const measure = estimated ? chosen : 'count';

  // `seq` is the dependency that changes: the confirmed store is one object, updated in place.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const projects = useMemo(() => projectsList(store).filter((p) => p.state !== 'archived'), [store, seq]);
  // The workspace scope of `projectInsights` (FM-89: live issues in non-archived projects, stacked by project), without
  // the cycle time and open work it would compute and this page would throw away on every confirmed change.
  const throughput = useMemo(() => {
    const listed = new Set(projects.map((p) => p.id));
    const issues = store.find('issues').filter((i) => i.deletedAt === null && listed.has(i.projectId));
    // `now` is read fresh: a completion confirmed a moment ago is later than any cached clock. `today` re-runs it after midnight.
    return weeklyThroughput({ issues, keyOf: (i) => i.projectId, calendar: localCalendar, now: Date.now(), measure });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, seq, projects, measure, today]);
  // The projects with something done in these weeks, in sidebar order (bottom of the stack first), in their colours.
  const series = useMemo<ThroughputSeries[]>(() => {
    const seen = new Set(throughput.flatMap((w) => Object.keys(w.byKey).filter((k) => w.byKey[k] > 0)));
    return projects.filter((p) => seen.has(p.id)).map((p) => ({ key: p.id, name: p.name, color: p.color }));
  }, [throughput, projects]);
  // Open and blocked issues and milestone progress, counted once per confirmed change for the board and the roadmap.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const index = useMemo(() => workIndex(store), [store, seq]);
  const health = useMemo(() => workspaceHealth(store, projects.map((p) => p.id), index), [store, projects, index]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const roadmap = useMemo(() => buildRoadmap({ store, calendar: localCalendar, now: Date.now(), index }), [store, index, today]);
  // Every live project by id (a row names its project; archived ones have no rows).
  const projectInfo = useMemo(() => new Map(projects.map((p) => [p.id, { name: p.name, color: p.color, key: p.key }])), [projects]);
  const navigate = useNavigate();
  const openMilestone = (key: string, milestoneId: string) => void navigate({ to: '/w/$slug/p/$key/m/$milestoneId', params: { slug: workspace.slug, key, milestoneId } });
  // Local days from the hourly counts; `today` moves the window at midnight.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const heat = useMemo(() => buildHeatmap({ hours: activity.hours, calendar: localCalendar, now: Date.now() }), [activity.hours, today]);
  const total = throughput.reduce((sum, w) => sum + w.total, 0);
  const unit = measure === 'count' ? (total === 1 ? 'issue' : 'issues') : total === 1 ? 'point' : 'points';

  return (
    <div className="h-full overflow-y-auto">
      <PageHeader
        title="Insights"
        lead={<ChartIcon className="size-5 text-violet" />}
        actions={estimated && <MeasureToggle value={measure} onChange={setMeasure} className="ml-auto" />}
      />
      <div className="grid gap-5 p-4 pb-24 md:gap-6 md:p-6">
        <HealthBoard projects={projects} health={health} slug={workspace.slug} activity={activity} />
        <ChartCard title="Roadmap" caption="Milestones with a target date: those with open issues, and those due in the last 30 days. A bar opens its milestone.">
          <RoadmapChart roadmap={roadmap} projects={projectInfo} onOpen={openMilestone} />
        </ChartCard>
        <ChartCard
          title="Activity"
          // Until activity loads the headline keeps its line (a dash), so nothing below it moves when it arrives.
          headline={
            activity.loaded ? (
              <>
                <Headline value={heat.total.toLocaleString()} unit={`${heat.total === 1 ? 'change' : 'changes'} in ${HEATMAP_WEEKS} weeks`} />
                {/* The last fetch failed (offline): these are the counts from then. */}
                {activity.stale && (
                  <span data-testid="activity-as-of" className="ml-2 text-xs font-normal tracking-normal text-faint">
                    As of {asOfTime(activity.fetchedAt)}
                  </span>
                )}
              </>
            ) : (
              <span className="text-faint">—</span>
            )
          }
          caption="Changes per day, coloured by who made most of them."
        >
          {activity.loaded ? (
            <HeatmapChart heatmap={heat} />
          ) : (
            <Placeholder>
              {activity.error === null ? 'Loading activity…' : activity.retrying ? "Couldn't load activity — retrying…" : 'Activity needs a connection.'}
            </Placeholder>
          )}
        </ChartCard>
        <ChartCard
          title="Throughput across projects"
          headline={<Headline value={total} unit={`${unit} in ${THROUGHPUT_WEEKS} weeks`} />}
          caption="Issues completed per week in each project (Monday start). Archived projects are left out."
        >
          <ThroughputChart weeks={throughput} series={series} measure={measure} label="Workspace" height={height} />
        </ChartCard>
      </div>
    </div>
  );
}

/** Where the heatmap goes until activity has loaded, at the height it will draw at, so the page doesn't jump. */
function Placeholder({ children }: { children: ReactNode }) {
  return (
    <HeatmapSlot>
      <p role="status" className="grid h-full place-items-center rounded-lg border border-dashed border-line px-4 text-center text-sm text-faint">
        {children}
      </p>
    </HeatmapSlot>
  );
}
