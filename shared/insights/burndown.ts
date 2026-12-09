import type { MilestoneRow } from '../schema';
import { eachDay, type Calendar } from './calendar';
import { DAY_MS, HISTORY_DAYS } from './history';
import { categoryAt, isTrashedAt, stateAt, type CategoryOf, type IssueTimeline, type TrackedState } from './timeline';

export type Measure = 'count' | 'points';

export interface BurndownDay {
  date: string;
  /** Issues in the milestone that day, completed included, canceled not. */
  scope: number;
  /** Of those, not completed. */
  remaining: number;
}

export interface Burndown {
  start: string;
  today: string;
  target: string | null;
  days: BurndownDay[];
  /** From the start day's remaining to 0 on the target date; null without a target (or a target before the start). */
  ideal: { from: { date: string; value: number }; to: { date: string; value: number } } | null;
  /** Points mode: open issues in scope today that have no estimate (they count 0). Always 0 in count mode. */
  unestimated: number;
  /** Issues in scope today (canceled not), in either measure: 0 means an empty milestone, never a complete one (FM-85). */
  inScope: number;
}

export const valueOf = (s: TrackedState, measure: Measure): number => (measure === 'count' ? 1 : (s.estimate ?? 0));

/** Issues that were in the milestone at some point in their history. */
export function milestoneCandidates(timelines: Map<string, IssueTimeline>, milestoneId: string): IssueTimeline[] {
  return [...timelines.values()].filter((tl) => tl.states.some((s) => s.milestoneId === milestoneId));
}

/** When the issue first entered the milestone: its creation if it started there, else the change that put it there. */
function firstIn(tl: IssueTimeline, milestoneId: string): number {
  if (tl.states[0].milestoneId === milestoneId) return tl.issue.createdAt;
  const k = tl.states.findIndex((s) => s.milestoneId === milestoneId);
  return tl.events[k - 1].ts;
}

/**
 * The milestone's daily scope and remaining from its start (its start date, else the day an issue first entered it,
 * no earlier than HISTORY_DAYS ago and no later than today) to today. Each day is read at its end.
 */
export function burndown(input: { timelines: Map<string, IssueTimeline>; categoryOf: CategoryOf; milestone: MilestoneRow; calendar: Calendar; now: number; measure: Measure }): Burndown {
  const { timelines, categoryOf, milestone, calendar, now, measure } = input;
  const today = calendar.dayOf(now);
  const candidates = milestoneCandidates(timelines, milestone.id);
  const earliest = calendar.dayOf(now - HISTORY_DAYS * DAY_MS);
  const entered = candidates.length ? calendar.dayOf(Math.min(...candidates.map((tl) => firstIn(tl, milestone.id)))) : today;
  let start = milestone.startDate ?? entered;
  if (start < earliest) start = earliest;
  if (start > today) start = today;

  let inScope = 0;
  const days = eachDay(start, today).map((date): BurndownDay => {
    const t = calendar.endOf(date) - 1;
    let scope = 0;
    let remaining = 0;
    let issues = 0;
    for (const tl of candidates) {
      const s = stateAt(tl, t);
      if (!s || s.milestoneId !== milestone.id || isTrashedAt(s, t)) continue;
      const category = categoryAt(s, t, categoryOf);
      if (category === 'canceled') continue;
      const v = valueOf(s, measure);
      scope += v;
      issues += 1;
      if (category !== 'completed') remaining += v;
    }
    inScope = issues; // the last day's, today's
    return { date, scope, remaining };
  });

  let unestimated = 0;
  if (measure === 'points') {
    for (const tl of candidates) {
      const s = tl.states[tl.states.length - 1];
      if (s.milestoneId !== milestone.id || s.deletedAt !== null || s.estimate !== null) continue;
      const category = categoryAt(s, now, categoryOf);
      if (category !== 'completed' && category !== 'canceled') unestimated += 1;
    }
  }

  const target = milestone.targetDate;
  const ideal = target && target >= start ? { from: { date: start, value: days[0].remaining }, to: { date: target, value: 0 } } : null;
  return { start, today, target, days, ideal, unestimated, inScope };
}
