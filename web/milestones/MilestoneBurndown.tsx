import { useId, useMemo, useState } from 'react';
import { scopeLog } from '../../shared/insights/scope-log';
import type { MilestoneRow, ProjectRow } from '../../shared/schema';
import { BurndownChart } from '../charts';
import { ForecastBadge, forecastText } from '../insights/ForecastBadge';
import { historyMissing, useMilestoneInsights, useTimelines } from '../insights/hooks';
import { MeasureToggle } from '../insights/MeasureToggle';
import { useProjectMeasure } from '../insights/measure';
import { useMedia } from '../ui/useMedia';
import { ScopeLog } from './ScopeLog';

/** A boolean remembered on this device (the section's open state); a storage failure keeps it for this page only. */
function useOpenState(key: string, initial: boolean): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      return stored === null ? initial : stored === 'true';
    } catch {
      return initial;
    }
  });
  const set = (next: boolean) => {
    setOpen(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {
      // private mode: remembered until the page goes
    }
  };
  return [open, set];
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={`text-faint transition-transform duration-200 ${open ? 'rotate-90' : ''}`}>
      <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const disclosure =
  'flex items-center gap-1.5 rounded-md px-1.5 py-1 -mx-1.5 outline-none transition hover:bg-wash/[0.04] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60';

/**
 * The milestone page's Burndown section (spec §3): a disclosure (open by default, remembered per device), the measure
 * toggle where estimates exist, the forecast badge, the chart, the forecast in words, and the scope-change log.
 */
export function MilestoneBurndown({ milestone, project }: { milestone: MilestoneRow; project: ProjectRow }) {
  const { measure, estimated, setMeasure } = useProjectMeasure(project.id);
  const insight = useMilestoneInsights(milestone, measure);
  const { timelines } = useTimelines();
  // The chart and the scope log rewind history, so they wait for it to reach the replica (FM-84); the forecast doesn't.
  const { complete } = insight;
  const entries = useMemo(() => (complete ? scopeLog(timelines, milestone.id) : []), [complete, timelines, milestone.id]);
  const isPhone = useMedia('(max-width: 767px)');
  const [open, setOpen] = useOpenState('slate:milestone:burndown-open', true);
  const [logOpen, setLogOpen] = useState(false);
  const bodyId = useId();
  const logId = useId();
  const { status, summary } = forecastText(insight.forecast);
  const unestimated = measure === 'points' ? insight.burndown.unestimated : 0;
  const height = isPhone ? 200 : 240;
  // Behind the replica and the last fetch failed: say why instead of drawing a wrong chart. Otherwise a fetch is on its
  // way: a blank box of the chart's height, so the chart appears once, without morphing through partial history.
  const missing = historyMissing(insight);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)} className={`${disclosure} text-sm font-medium text-fg`}>
          <Chevron open={open} />
          Burndown
        </button>
        <ForecastBadge forecast={insight.forecast} />
        {estimated && <MeasureToggle value={measure} onChange={setMeasure} className="ml-auto" />}
      </div>
      {open && (
        <div id={bodyId} className="mt-3">
          {missing ? (
            <p role="status" className="grid place-items-center rounded-lg border border-dashed border-line px-4 text-center text-sm text-faint" style={{ height }}>
              {missing}
            </p>
          ) : complete ? (
            <BurndownChart burndown={insight.burndown} forecast={insight.forecast} measure={measure} label={milestone.name} height={height} />
          ) : (
            <div data-testid="burndown-waiting" aria-hidden="true" style={{ height }} />
          )}
          <p data-testid="forecast-summary" className="mt-2 text-[13px] text-muted">
            <span className="font-medium text-fg">{status}</span>
            <span aria-hidden="true" className="text-faint">
              {' · '}
            </span>
            <span className="tabular">{summary}</span>
          </p>
          {unestimated > 0 && (
            <p className="mt-1 text-xs text-faint">
              {unestimated === 1 ? '1 open issue has no estimate (it counts 0).' : `${unestimated} open issues have no estimate (they count 0).`}
            </p>
          )}
          {complete && (
            <button
              type="button"
              aria-expanded={logOpen}
              aria-controls={logId}
              onClick={() => setLogOpen(!logOpen)}
              className={`${disclosure} mt-2 text-xs text-muted`}
            >
              <Chevron open={logOpen} />
              Scope changes <span className="text-faint tabular">({entries.length})</span>
            </button>
          )}
          {complete && logOpen && (
            <div id={logId} className="mt-1 max-h-72 overflow-y-auto pr-1">
              <ScopeLog entries={entries} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
