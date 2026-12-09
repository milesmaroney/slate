import type { MemoryStore } from '../memory-store';
import type { MilestoneRow } from '../schema';
import { burndown, type Burndown, type Measure } from './burndown';
import type { Calendar } from './calendar';
import { forecast, type Forecast } from './forecast';
import { categoryOf, type IssueTimeline } from './timeline';

export interface MilestoneInsights {
  burndown: Burndown;
  forecast: Forecast;
}

/** The milestone page, its card and MCP `get_milestone` all call this, so they agree (spec §1). */
export function milestoneInsights(input: { store: MemoryStore; timelines: Map<string, IssueTimeline>; milestone: MilestoneRow; calendar: Calendar; now: number; measure: Measure }): MilestoneInsights {
  const { store, timelines, milestone, calendar, now, measure } = input;
  const b = burndown({ timelines, categoryOf: categoryOf(store), milestone, calendar, now, measure });
  const remaining = b.days[b.days.length - 1]?.remaining ?? 0;
  return { burndown: b, forecast: forecast({ milestone, remaining, scope: b.inScope, issues: store.find('issues'), calendar, now, measure, unestimated: b.unestimated }) };
}
