import { Link } from '@tanstack/react-router';
import { memo, useId, useMemo } from 'react';
import { dailyActivity, type ActivityHour } from '../../shared/insights/activity';
import { localCalendar } from '../../shared/insights/calendar';
import type { ProjectHealth } from '../../shared/insights/health';
import type { MilestoneProgress } from '../../shared/queries';
import type { MilestoneRow, ProjectRow } from '../../shared/schema';
import { Sparkline } from '../charts';
import { MilestoneIcon } from '../issues/pickers/icons';
import { dueLine } from '../milestones/MilestoneCard';
import { ProgressRing, isComplete, progressCounts } from '../milestones/ProgressRing';
import { ProjectMark } from '../projects/ProjectMark';
import { ForecastBadge, forecastText } from './ForecastBadge';
import { useMilestoneInsights, useToday } from './hooks';

/** The ring's row keeps its height without one, so the cards in a row line up. */
const MILESTONE_ROW = 'flex min-h-10 items-center';

/**
 * The project health board (spec §5.2): a card per non-archived project, in sidebar order. Each card opens its
 * project. Counts read today's confirmed rows; the sparklines wait for the activity counts.
 */
export function HealthBoard({ projects, health, slug, activity }: {
  projects: ProjectRow[];
  /** Every card's numbers, from one pass over the confirmed store (`workspaceHealth`), recounted when its seq moves. */
  health: Map<string, ProjectHealth>;
  slug: string;
  activity: { hours: ActivityHour[]; loaded: boolean };
}) {
  const titleId = useId();
  const today = useToday();
  return (
    <section aria-labelledby={titleId} className="min-w-0">
      <header className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 px-0.5">
        <h2 id={titleId} className="text-[13px] font-medium text-muted">
          Project health
        </h2>
        <p className="text-xs text-faint">Active milestone, the last 14 days of changes, open and blocked issues.</p>
      </header>
      {projects.length === 0 ? (
        <p className="glass grid min-h-28 place-items-center p-4 text-sm text-faint">No active projects.</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 md:gap-4 xl:grid-cols-3">
          {projects.map((p) => (
            <HealthCard key={p.id} project={p} health={health.get(p.id)!} slug={slug} hours={activity.hours} activityLoaded={activity.loaded} today={today} />
          ))}
        </div>
      )}
    </section>
  );
}

const HealthCard = memo(function HealthCard({ project, health, slug, hours, activityLoaded, today }: {
  project: ProjectRow; health: ProjectHealth; slug: string; hours: ActivityHour[]; activityLoaded: boolean; today: string;
}) {
  const nameId = useId();
  // `today` moves the window at midnight.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const days = useMemo(() => dailyActivity({ hours, calendar: localCalendar, now: Date.now(), projectId: project.id }).map((d) => d.count), [hours, project.id, today]);
  return (
    <article
      aria-labelledby={nameId}
      className="glass group @container relative flex min-w-0 flex-col gap-4 p-4 transition-[border-color,background-color] hover:border-wash/15 hover:bg-wash/[0.06] has-[a:focus-visible]:border-violet/50"
    >
      <header className="flex min-w-0 items-center gap-2">
        <ProjectMark project={project} />
        <h3 id={nameId} className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight">
          {/* The link's ::before covers the card, so a click anywhere opens the project. */}
          <Link to="/w/$slug/p/$key" params={{ slug, key: project.key }} className="outline-none before:absolute before:inset-0 before:rounded-panel">
            {project.name}
          </Link>
        </h3>
        <span className="shrink-0 text-[11px] font-medium tracking-[0.04em] text-faint tabular">{project.key}</span>
      </header>

      {health.active && health.progress ? (
        <ActiveMilestone milestone={health.active} progress={health.progress} />
      ) : (
        <div className={MILESTONE_ROW}>
          <p className="text-sm text-faint">No active milestone</p>
        </div>
      )}

      <footer className="mt-auto flex flex-col gap-2.5 border-t border-line pt-3">
        <div data-slot="sparkline" aria-hidden="true" className="h-7 min-w-0">
          {activityLoaded && <Sparkline values={days} label={`${project.name} activity`} />}
        </div>
        <div className="flex items-center gap-3 text-xs tabular">
          <span className="text-muted">{health.open} open</span>
          <span className={health.blocked > 0 ? 'font-medium text-rose' : 'text-faint'}>{health.blocked} blocked</span>
          {/* The sparkline's span; decorative like the sparkline, so the counts read alone. */}
          <span aria-hidden="true" className="ml-auto text-[11px] text-faint">
            14 days
          </span>
        </div>
      </footer>
    </article>
  );
});

/** The milestone the project is working toward: ring, name, counts and due line, and the forecast (count mode). */
function ActiveMilestone({ milestone, progress }: { milestone: MilestoneRow; progress: MilestoneProgress }) {
  // Health counts are always issues (spec §5.2), whatever the measure toggle says.
  const insight = useMilestoneInsights(milestone, 'count');
  const due = dueLine(milestone, progress);
  const showBadge = !isComplete(progress) && insight.forecast.status !== 'complete' && insight.forecast.reason !== 'empty';
  // Beside the name in a roomy card; under the counts in a narrow one (two columns beside the sidebar at `md`), so
  // the name keeps its room.
  return (
    <div className="grid min-h-10 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 @[17rem]:grid-cols-[auto_minmax(0,1fr)_auto]">
      {/* Under the card's link: positioned, the ring would otherwise sit above it and swallow clicks. */}
      <div className={`pointer-events-none ${showBadge ? 'row-span-2 @[17rem]:row-span-1' : ''}`}>
        <ProgressRing size="sm" progress={progress} label={`${milestone.name} progress`} />
      </div>
      <div className="min-w-0 space-y-0.5">
        <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-fg">
          <MilestoneIcon className="shrink-0" />
          <span className="truncate">{milestone.name}</span>
        </p>
        {/* Two pieces that wrap whole, with no separator to dangle at a line end in a narrow card. */}
        <p className="flex flex-wrap gap-x-2.5 text-xs text-muted tabular">
          <span className="whitespace-nowrap">{progressCounts(progress)}</span>
          {due && <span className={`whitespace-nowrap ${due.tone}`}>{due.text}</span>}
        </p>
      </div>
      {showBadge && (
        <div className="col-start-2 justify-self-start @[17rem]:col-start-3 @[17rem]:row-start-1 @[17rem]:justify-self-end">
          <ForecastBadge forecast={insight.forecast} />
          {/* The badge's title is out of reach under the card's link (touch, screen readers): the summary, read after it. */}{' '}
          <span data-testid="health-forecast" className="sr-only">
            {forecastText(insight.forecast).summary}
          </span>
        </div>
      )}
    </div>
  );
}
