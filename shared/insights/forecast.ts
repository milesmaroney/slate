import type { IssueRow, MilestoneRow } from '../schema';
import type { Measure } from './burndown';
import { addDays, daysBetween, type Calendar } from './calendar';
import { fnv1a, mulberry32 } from './prng';
import { nearestRank } from './stats';

export const FORECAST_WINDOW_DAYS = 42;
export const FORECAST_SIMULATIONS = 2000;
export const MIN_MILESTONE_SAMPLE = 10;
export const MIN_COMPLETIONS = 5;
export const MAX_FORECAST_DAYS = 3650;

export type ForecastStatus = 'on_track' | 'at_risk' | 'off_track' | 'no_target' | 'not_enough_history' | 'complete';

/**
 * Why there is no forecast (`not_enough_history`): nothing in scope (FM-85), open points work all unestimated, fewer
 * than 5 completions in the sample, or a points sample that sums to 0 (FM-78). Null when there is a forecast or the
 * milestone is complete.
 */
export type ForecastReason = 'empty' | 'unestimated' | 'sample' | 'zero_points';

export interface Forecast {
  status: ForecastStatus;
  /** p50, p15 and p85 dates (YYYY-MM-DD); null when there is no forecast (complete, not enough history). */
  likely: string | null;
  low: string | null;
  high: string | null;
  /** p85 hit the ten-year cap (FM-79): read "more than ten years". */
  beyond: boolean;
  basis: 'milestone' | 'project';
  /** Completions in the chosen 42-day sample. */
  completions: number;
  remaining: number;
  reason: ForecastReason | null;
}

const REASON_TEXT: Record<ForecastReason, string> = {
  empty: 'Nothing in scope yet.',
  unestimated: 'The open issues have no estimates, so there is nothing to forecast in points.',
  sample: 'Fewer than 5 issues were done in the last 6 weeks, so there is nothing to forecast from yet.',
  zero_points: 'The issues done in the last 6 weeks have no estimates, so there is nothing to forecast in points.',
};

/** The sentence for why there is no forecast; the milestone page and MCP `get_milestone` both say it, so they agree. */
export const forecastReason = (f: Pick<Forecast, 'reason'>): string | null => (f.reason ? REASON_TEXT[f.reason] : null);

/**
 * Throughput per day over the 42 full days ending yesterday (index 0 = yesterday), from row `completedAt` (spec §2.1:
 * that is what an import preserves). Trashed issues don't count. Points mode sums estimates (unestimated count 0).
 */
export function completionSample(issues: readonly IssueRow[], calendar: Calendar, today: string, measure: Measure): { daily: number[]; completions: number } {
  const daily = new Array<number>(FORECAST_WINDOW_DAYS).fill(0);
  let completions = 0;
  for (const issue of issues) {
    if (issue.completedAt === null || issue.deletedAt !== null) continue;
    const back = daysBetween(calendar.dayOf(issue.completedAt), today); // 1 = yesterday
    if (back < 1 || back > FORECAST_WINDOW_DAYS) continue;
    daily[back - 1] += measure === 'count' ? 1 : (issue.estimate ?? 0);
    completions += 1;
  }
  return { daily, completions };
}

/** Simulations already run, newest last. Charts re-render on every confirmed issue change, on every milestone card. */
const SIMULATION_CACHE_SIZE = 128;
const simulations = new Map<string, [number, number, number]>();

/**
 * p15, p50 and p85 of days to finish `remaining`, from 2,000 seeded walks over `daily`. A pure function of its inputs
 * (the seed is the milestone and today, FM-77), so a repeat with the same sample and remaining reuses the answer.
 */
function simulate(seed: string, remaining: number, daily: readonly number[]): [number, number, number] {
  const key = `${seed}|${remaining}|${daily.join(',')}`;
  const hit = simulations.get(key);
  if (hit) {
    simulations.delete(key);
    simulations.set(key, hit);
    return hit;
  }
  const random = mulberry32(fnv1a(seed));
  const results: number[] = [];
  for (let sim = 0; sim < FORECAST_SIMULATIONS; sim++) {
    let done = 0;
    let days = 0;
    while (done < remaining && days < MAX_FORECAST_DAYS) {
      days += 1;
      done += daily[Math.floor(random() * FORECAST_WINDOW_DAYS)];
    }
    results.push(days);
  }
  results.sort((a, b) => a - b);
  const value = [0.15, 0.5, 0.85].map((p) => nearestRank(results, p)) as [number, number, number];
  simulations.set(key, value);
  if (simulations.size > SIMULATION_CACHE_SIZE) simulations.delete(simulations.keys().next().value!);
  return value;
}

/**
 * Monte Carlo forecast (spec §2.5): 2,000 walks over future days from tomorrow, each day drawing a random day of the
 * sample, until the remaining scope is done. Seeded from the milestone and today (FM-77).
 * `scope` is how many issues are in the milestone today (canceled not): with none, there is nothing to finish, which is
 * not "complete" (FM-85). In points mode, open issues without an estimate count 0, so `remaining` can be 0 while work
 * is left; `unestimated` (open issues with no estimate) then makes the answer `not_enough_history` rather than a false
 * `complete`. A walk stops at ten years (FM-79): a percentile there is "more than ten years", later than any target.
 */
export function forecast(input: { milestone: MilestoneRow; remaining: number; scope: number; issues: readonly IssueRow[]; calendar: Calendar; now: number; measure: Measure; unestimated?: number }): Forecast {
  const { milestone, remaining, scope, issues, calendar, now, measure, unestimated = 0 } = input;
  const today = calendar.dayOf(now);
  const own = completionSample(issues.filter((i) => i.milestoneId === milestone.id), calendar, today, measure);
  const useOwn = own.completions >= MIN_MILESTONE_SAMPLE;
  const sample = useOwn ? own : completionSample(issues.filter((i) => i.projectId === milestone.projectId), calendar, today, measure);
  const base = { basis: useOwn ? ('milestone' as const) : ('project' as const), completions: sample.completions, remaining, beyond: false };
  const none = (status: ForecastStatus, reason: ForecastReason | null): Forecast => ({ ...base, status, reason, likely: null, low: null, high: null });
  if (scope <= 0) return none('not_enough_history', 'empty');
  if (remaining <= 0 && unestimated > 0) return none('not_enough_history', 'unestimated');
  if (remaining <= 0) return none('complete', null);
  if (sample.completions < MIN_COMPLETIONS) return none('not_enough_history', 'sample');
  if (sample.daily.every((d) => d === 0)) return none('not_enough_history', 'zero_points');

  const [p15, p50, p85] = simulate(`${milestone.id}:${today}`, remaining, sample.daily);
  const likely = addDays(today, p50);
  const high = addDays(today, p85);
  const target = milestone.targetDate;
  // At the cap the real date is unknown and later than any target: p85 there can't be on track, p50 there is off.
  const p85Before = (t: string) => p85 < MAX_FORECAST_DAYS && high <= t;
  const p50Before = (t: string) => p50 < MAX_FORECAST_DAYS && likely <= t;
  const status: ForecastStatus = target === null ? 'no_target' : p85Before(target) ? 'on_track' : p50Before(target) ? 'at_risk' : 'off_track';
  return { ...base, reason: null, beyond: p85 >= MAX_FORECAST_DAYS, status, likely, low: addDays(today, p15), high };
}
