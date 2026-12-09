import type { IssueRow } from '../schema';
import { DAY_MS } from './history';
import { nearestRank } from './stats';

export const CYCLE_DAYS = 90;

export interface CyclePoint {
  issueId: string;
  completedAt: number;
  /** completedAt − startedAt in days, never negative. */
  days: number;
}

export interface CycleTime {
  points: CyclePoint[];
  p50: number | null;
  p85: number | null;
  /** Completed in the window without ever starting: counted, not drawn (FM-87). */
  neverStarted: number;
}

/** Cycle time of live issues completed in the last `windowDays` days (spec §12), oldest completion first. */
export function cycleTime(input: { issues: readonly IssueRow[]; now: number; windowDays?: number }): CycleTime {
  const { issues, now, windowDays = CYCLE_DAYS } = input;
  const since = now - windowDays * DAY_MS;
  const points: CyclePoint[] = [];
  let neverStarted = 0;
  for (const issue of issues) {
    if (issue.completedAt === null || issue.deletedAt !== null || issue.completedAt < since || issue.completedAt > now) continue;
    if (issue.startedAt === null) {
      neverStarted += 1;
      continue;
    }
    points.push({ issueId: issue.id, completedAt: issue.completedAt, days: Math.max(0, (issue.completedAt - issue.startedAt) / DAY_MS) });
  }
  points.sort((a, b) => a.completedAt - b.completedAt);
  const sorted = points.map((p) => p.days).sort((a, b) => a - b);
  return { points, p50: sorted.length ? nearestRank(sorted, 0.5) : null, p85: sorted.length ? nearestRank(sorted, 0.85) : null, neverStarted };
}
