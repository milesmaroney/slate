import type { MemoryStore } from '../memory-store';
import type { IssueRow } from '../schema';
import { openWork, type OpenWork } from './breakdown';
import type { Measure } from './burndown';
import type { Calendar } from './calendar';
import { cycleTime, type CycleTime } from './cycle-time';
import { weeklyThroughput, type ThroughputWeek } from './throughput';
import { categoryOf } from './timeline';

export interface ProjectInsights {
  throughput: ThroughputWeek[];
  cycleTime: CycleTime;
  openWork: OpenWork;
}

/**
 * The Insights tab's throughput, cycle time and open work, and MCP `get_insights` (spec §4), so they agree. A project:
 * its issues, throughput stacked by type. The workspace (`projectId` null): non-archived projects' issues (FM-89),
 * stacked by project. All from current rows; cumulative flow, which needs history, is separate.
 */
export function projectInsights(input: { store: MemoryStore; projectId: string | null; calendar: Calendar; now: number; measure: Measure }): ProjectInsights {
  const { store, projectId, calendar, now, measure } = input;
  const live = new Set(store.find('projects').filter((p) => p.deletedAt === null && (projectId === null ? p.state !== 'archived' : p.id === projectId)).map((p) => p.id));
  const issues: IssueRow[] = store.find('issues').filter((i) => i.deletedAt === null && live.has(i.projectId));
  return {
    throughput: weeklyThroughput({ issues, keyOf: projectId === null ? (i) => i.projectId : (i) => i.typeId, calendar, now, measure }),
    cycleTime: cycleTime({ issues, now }),
    openWork: openWork({ issues, categoryOf: categoryOf(store), measure }),
  };
}
