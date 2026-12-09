import type { MemoryStore } from '../memory-store';
import { bySortOrder, live } from '../mutators/common';
import type { MilestoneRow } from '../schema';
import { addDays, type Calendar } from './calendar';
import { progressOf, workIndex, type WorkIndex } from './work-index';

export interface RoadmapBar {
  milestoneId: string;
  name: string;
  /** YYYY-MM-DD; the start date, else the creation day, never after `target`. */
  start: string;
  target: string;
  percent: number | null;
  open: number;
}

export interface Roadmap {
  from: string;
  to: string;
  today: string;
  rows: { projectId: string; bars: RoadmapBar[] }[];
  /** Milestones without a target date (any state) in non-archived projects. */
  undated: number;
}

export const ROADMAP_BACK_DAYS = 90;
export const ROADMAP_AHEAD_DAYS = 180;
/** A finished milestone stays on the chart this long after its target. */
export const ROADMAP_RECENT_DAYS = 30;

/**
 * The roadmap (spec §5.2): dated milestones of non-archived projects, grouped by project. The window covers the bars,
 * clamped to 90 days back and 180 ahead, and always contains today; a bar outside it is kept to be drawn clipped (FM-92).
 */
export function roadmap(input: { store: MemoryStore; calendar: Calendar; now: number; index?: WorkIndex }): Roadmap {
  const { store, calendar, now, index = workIndex(store) } = input;
  const today = calendar.dayOf(now);
  const recent = addDays(today, -ROADMAP_RECENT_DAYS);
  let undated = 0;
  const rows: Roadmap['rows'] = [];
  const projects = live(store.find('projects')).filter((p) => p.state !== 'archived').sort(bySortOrder);
  const milestones = new Map<string, MilestoneRow[]>();
  for (const m of live(store.find('milestones'))) {
    const list = milestones.get(m.projectId);
    if (list) list.push(m);
    else milestones.set(m.projectId, [m]);
  }
  for (const project of projects) {
    const bars: RoadmapBar[] = [];
    for (const m of milestones.get(project.id) ?? []) {
      if (m.targetDate === null) {
        undated += 1;
        continue;
      }
      const progress = progressOf(index, m.id);
      if (progress.open === 0 && m.targetDate < recent) continue;
      const start = m.startDate ?? calendar.dayOf(m.createdAt);
      bars.push({ milestoneId: m.id, name: m.name, start: start > m.targetDate ? m.targetDate : start, target: m.targetDate, percent: progress.percent, open: progress.open });
    }
    if (bars.length === 0) continue;
    bars.sort((a, b) => a.start.localeCompare(b.start) || a.target.localeCompare(b.target));
    rows.push({ projectId: project.id, bars });
  }
  const all = rows.flatMap((r) => r.bars);
  const earliest = all.reduce((min, b) => (b.start < min ? b.start : min), today);
  const latest = all.reduce((max, b) => (b.target > max ? b.target : max), today);
  const backLimit = addDays(today, -ROADMAP_BACK_DAYS);
  const aheadLimit = addDays(today, ROADMAP_AHEAD_DAYS);
  return { from: earliest < backLimit ? backLimit : earliest, to: latest > aheadLimit ? aheadLimit : latest, today, rows, undated };
}
