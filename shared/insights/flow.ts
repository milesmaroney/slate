import { valueOf, type Measure } from './burndown';
import { addDays, eachDay, type Calendar } from './calendar';
import { categoryAt, isTrashedAt, stateAt, type CategoryOf, type IssueTimeline } from './timeline';

/** Stacked bottom to top (spec §4). Canceled is not flow. */
export const FLOW_CATEGORIES = ['completed', 'started', 'unstarted', 'backlog'] as const;
export type FlowCategory = (typeof FLOW_CATEGORIES)[number];
export type FlowDay = { date: string } & Record<FlowCategory, number>;

/**
 * The project's issues per status category at the end of each of the last `days` days, oldest first. An issue counts
 * where its rewound row says it was (FM-86): moves in and out, the trash and the lifecycle all come from the rewind.
 */
export function cumulativeFlow(input: { timelines: Map<string, IssueTimeline>; categoryOf: CategoryOf; projectId: string; calendar: Calendar; now: number; days: number; measure: Measure }): FlowDay[] {
  const { timelines, categoryOf, projectId, calendar, now, days, measure } = input;
  const today = calendar.dayOf(now);
  const candidates = [...timelines.values()].filter((tl) => tl.states.some((s) => s.projectId === projectId));
  return eachDay(addDays(today, -(days - 1)), today).map((date) => {
    const t = calendar.endOf(date) - 1;
    const out: FlowDay = { date, completed: 0, started: 0, unstarted: 0, backlog: 0 };
    for (const tl of candidates) {
      const s = stateAt(tl, t);
      if (!s || s.projectId !== projectId || isTrashedAt(s, t)) continue;
      const category = categoryAt(s, t, categoryOf);
      if (category === 'canceled') continue;
      out[category] += valueOf(s, measure);
    }
    return out;
  });
}
