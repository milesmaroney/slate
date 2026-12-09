import { useSyncExternalStore } from 'react';
import type { Measure } from '../../shared/insights/burndown';
import type { IssueRow } from '../../shared/schema';
import { useView } from '../sync/react';

const KEY = 'slate:insights:measure';
const listeners = new Set<() => void>();
const read = (): Measure => {
  try {
    return localStorage.getItem(KEY) === 'points' ? 'points' : 'count';
  } catch {
    return 'count';
  }
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => e.key === KEY && fn();
  addEventListener('storage', onStorage);
  return () => {
    listeners.delete(fn);
    removeEventListener('storage', onStorage);
  };
};

/** The global Count/Points choice (spec §2.6), remembered on this device and shared by every tab. */
export function useMeasure(): [Measure, (m: Measure) => void] {
  const value = useSyncExternalStore(subscribe, read);
  const set = (m: Measure) => {
    try {
      localStorage.setItem(KEY, m);
    } catch {
      // private mode: the choice lasts for this page only
    }
    for (const fn of listeners) fn();
  };
  return [value, set];
}

/** Whether points mean anything here: some live issue has an estimate. */
export const hasEstimates = (issues: readonly IssueRow[]): boolean => issues.some((i) => i.deletedAt === null && i.estimate !== null);

/**
 * The measure a project's charts use: the global choice, but always `count` where no live issue has an estimate
 * (points would be all zero). `estimated` says whether the toggle belongs on screen. Shared by the milestone page and
 * the Milestones tab, so a card never charts in a different unit than the page it opens.
 */
export function useProjectMeasure(projectId: string): { measure: Measure; estimated: boolean; setMeasure: (m: Measure) => void } {
  const [chosen, setMeasure] = useMeasure();
  const estimated = useView((s) => hasEstimates(s.find('issues', { projectId })), [projectId]);
  return { measure: estimated ? chosen : 'count', estimated, setMeasure };
}
