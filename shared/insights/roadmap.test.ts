import { describe, expect, it } from 'vitest';
import type { IssueRow, MilestoneRow, ProjectRow } from '../schema';
import { utcCalendar } from './calendar';
import { roadmap } from './roadmap';
import { issueRow, milestoneRow, projectRow, statusRow, storeOf } from './testing';

const NOW = Date.UTC(2026, 9, 14, 15); // today 2026-10-14
const statuses = [statusRow({ id: 'todo', category: 'unstarted' }), statusRow({ id: 'done', category: 'completed' })];
const day = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 9);

function run(rows: { projects?: ProjectRow[]; milestones: MilestoneRow[]; issues?: IssueRow[] }) {
  const store = storeOf({ projects: rows.projects ?? [projectRow()], statuses, milestones: rows.milestones, issues: rows.issues ?? [] });
  return roadmap({ store, calendar: utcCalendar, now: NOW });
}
const openIssue = (milestoneId: string, id = `open-${milestoneId}`) => issueRow({ id, milestoneId, statusId: 'todo' });
const doneIssue = (milestoneId: string, id = `done-${milestoneId}`) => issueRow({ id, milestoneId, statusId: 'done' });
const bars = (r: ReturnType<typeof run>) => r.rows.flatMap((row) => row.bars.map((b) => b.milestoneId));

describe('roadmap: which milestones show', () => {
  it('shows a milestone with open issues and a target', () => {
    const r = run({ milestones: [milestoneRow({ id: 'm1', targetDate: '2026-11-20' })], issues: [openIssue('m1')] });
    expect(bars(r)).toEqual(['m1']);
    expect(r.rows[0].bars[0].open).toBe(1);
  });
  it('hides a complete milestone whose target is more than 30 days ago, shows one within 30', () => {
    const r = run({
      milestones: [milestoneRow({ id: 'old', targetDate: '2026-09-13', sortOrder: 'a0' }), milestoneRow({ id: 'recent', targetDate: '2026-09-14', sortOrder: 'a1' })],
      issues: [doneIssue('old'), doneIssue('recent')],
    });
    expect(bars(r)).toEqual(['recent']);
  });
  it('shows an old milestone that still has open issues', () => {
    expect(bars(run({ milestones: [milestoneRow({ id: 'late', targetDate: '2026-08-01' })], issues: [openIssue('late')] }))).toEqual(['late']);
  });
  it('counts milestones without a target (any state, live, non-archived projects) as undated', () => {
    const r = run({
      projects: [projectRow({ id: 'p1' }), projectRow({ id: 'p2', sortOrder: 'a1', state: 'archived' })],
      milestones: [
        milestoneRow({ id: 'u1' }), milestoneRow({ id: 'u2' }), milestoneRow({ id: 'u3', deletedAt: 5 }), milestoneRow({ id: 'u4', projectId: 'p2' }),
        milestoneRow({ id: 'dated', targetDate: '2026-11-01' }),
      ],
      issues: [doneIssue('u2'), openIssue('dated')],
    });
    expect(r.undated).toBe(2);
    expect(bars(r)).toEqual(['dated']);
  });
});

describe('roadmap: bar start and progress', () => {
  it('starts a milestone with no start date on its creation day', () => {
    const r = run({ milestones: [milestoneRow({ id: 'm1', createdAt: day(2026, 10, 1), targetDate: '2026-11-20' })], issues: [openIssue('m1')] });
    expect(r.rows[0].bars[0]).toMatchObject({ start: '2026-10-01', target: '2026-11-20' });
  });
  it('sets a start after the target to the target', () => {
    const r = run({ milestones: [milestoneRow({ id: 'm1', startDate: '2026-12-05', targetDate: '2026-11-20' })], issues: [openIssue('m1')] });
    expect(r.rows[0].bars[0]).toMatchObject({ start: '2026-11-20', target: '2026-11-20' });
  });
  it('takes percent from milestoneProgress (null with no issues)', () => {
    const r = run({
      milestones: [milestoneRow({ id: 'm1', startDate: '2026-10-01', targetDate: '2026-11-20', sortOrder: 'a0' }), milestoneRow({ id: 'm2', startDate: '2026-10-01', targetDate: '2026-11-21', sortOrder: 'a1' })],
      issues: [doneIssue('m1'), openIssue('m1')],
    });
    // m2 has no issues and its target is ahead, so it shows with open 0 and percent null.
    expect(r.rows[0].bars.map((b) => [b.milestoneId, b.percent, b.open])).toEqual([['m1', 50, 1], ['m2', null, 0]]);
  });
});

describe('roadmap: window', () => {
  it('covers the bars from the earliest start to the latest target, and contains today', () => {
    const r = run({ milestones: [milestoneRow({ id: 'm1', startDate: '2026-09-01', targetDate: '2026-12-20' })], issues: [openIssue('m1')] });
    expect([r.from, r.to, r.today]).toEqual(['2026-09-01', '2026-12-20', '2026-10-14']);
  });
  it('clamps to 90 days back and 180 days ahead', () => {
    const r = run({ milestones: [milestoneRow({ id: 'm1', startDate: '2025-01-01', targetDate: '2028-01-01' })], issues: [openIssue('m1')] });
    expect([r.from, r.to]).toEqual(['2026-07-16', '2027-04-12']);
    expect(bars(r)).toEqual(['m1']);
  });
  it('FM-92: one milestone 300 days ahead gives from = today, to = today + 180, and keeps the bar', () => {
    const r = run({ milestones: [milestoneRow({ id: 'far', startDate: '2027-07-01', targetDate: '2027-08-10' })], issues: [openIssue('far')] });
    expect([r.from, r.to]).toEqual(['2026-10-14', '2027-04-12']);
    expect(bars(r)).toEqual(['far']);
    expect(r.rows[0].bars[0].target).toBe('2027-08-10');
  });
  it('with no bars, from = to = today', () => {
    const r = run({ milestones: [] });
    expect([r.from, r.to, r.today, r.rows, r.undated]).toEqual(['2026-10-14', '2026-10-14', '2026-10-14', [], 0]);
  });
});

describe('roadmap: rows', () => {
  it('groups by project in sort order, skips archived and deleted projects and projects without bars, and sorts bars by start then target', () => {
    const r = run({
      projects: [
        projectRow({ id: 'pb', sortOrder: 'a2' }), projectRow({ id: 'pa', sortOrder: 'a1' }), projectRow({ id: 'arch', sortOrder: 'a0', state: 'archived' }),
        projectRow({ id: 'del', sortOrder: 'a3', deletedAt: 5 }), projectRow({ id: 'empty', sortOrder: 'a4' }),
      ],
      milestones: [
        milestoneRow({ id: 'b1', projectId: 'pb', startDate: '2026-10-10', targetDate: '2026-11-30' }),
        milestoneRow({ id: 'a2', projectId: 'pa', startDate: '2026-10-05', targetDate: '2026-12-01' }),
        milestoneRow({ id: 'a1', projectId: 'pa', startDate: '2026-10-05', targetDate: '2026-11-01' }),
        milestoneRow({ id: 'a0', projectId: 'pa', startDate: '2026-09-20', targetDate: '2026-12-15' }),
        milestoneRow({ id: 'x', projectId: 'arch', startDate: '2026-10-05', targetDate: '2026-12-01' }),
        milestoneRow({ id: 'y', projectId: 'del', startDate: '2026-10-05', targetDate: '2026-12-01' }),
        milestoneRow({ id: 'z', projectId: 'pa', startDate: '2026-10-05', targetDate: '2026-12-01', deletedAt: 5 }),
      ],
      issues: ['b1', 'a2', 'a1', 'a0', 'x', 'y', 'z'].map((m) => openIssue(m)),
    });
    expect(r.rows.map((row) => [row.projectId, row.bars.map((b) => b.milestoneId)])).toEqual([['pa', ['a0', 'a1', 'a2']], ['pb', ['b1']]]);
  });
});
