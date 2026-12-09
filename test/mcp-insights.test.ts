import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import type { Snapshot } from '../shared/schema';
import { SEES_ALL, OWNER, callTool, createToken, mcp, seedProject, signIn } from './helpers';

const DAY = 86_400_000;
let token: string;
let me: Awaited<ReturnType<typeof signIn>>;
const stub = () => env.WORKSPACE.get(env.WORKSPACE.idFromName(me.workspaces[0].id));
const store = async () => MemoryStore.fromRows(((await stub().snapshot()) as unknown as Snapshot).rows);
const call = (name: string, args: Record<string, unknown> = {}) => callTool(token, name, args);
const okCall = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.content[0].text}`).toBeFalsy();
  return r.structuredContent!;
};
const sumBy = (weeks: Array<{ by: Record<string, number> }>) => {
  const out: Record<string, number> = {};
  for (const w of weeks) for (const [k, v] of Object.entries(w.by)) out[k] = (out[k] ?? 0) + v;
  return out;
};

let slateId: string;
let otherId: string;
let bug1: string;
const now = Date.now();
const at = (ms: number, name: string, args: unknown) => stub().mutateAt({ mid: newId(), name, args }, { kind: 'user', id: me.user.id, name: 'Miles' }, OWNER, SEES_ALL, ms);
const setState = (state: 'active' | 'archived') => stub().mutate({ mid: newId(), name: 'project.archive', args: { id: otherId, state } }, { kind: 'user', id: me.user.id, name: 'Miles' }, OWNER, SEES_ALL);

beforeAll(async () => {
  me = await signIn();
  slateId = await seedProject(me.workspaces[0].id, 'Slate', 'SLATE');
  otherId = await seedProject(me.workspaces[0].id, 'Other', 'OTHER');
  token = await createToken(me.cookie, me.workspaces[0].slug, 'Claude Code test');

  const s = await store();
  const type = (name: string) => s.find('issueTypes').find((t) => t.name === name)!.id;
  const status = (projectId: string, category: string) => s.find('statuses').find((st) => st.projectId === projectId && st.category === category)!.id;
  const started = status(slateId, 'started');
  const done = status(slateId, 'completed');

  // SLATE: Bug 1 (urgent) done 2 days ago, started 3 days before; Bug 2 (high) the same 10 days ago; Bug 3 (high) open;
  // Feature 1 done directly 5 days ago (never started); Feature 2 open.
  const make = async (title: string, typeName: string, priority: number) => {
    const id = newId();
    await at(now - 20 * DAY, 'issue.create', { id, projectId: slateId, title, typeId: type(typeName), priority });
    return id;
  };
  bug1 = await make('Bug 1', 'Bug', 1);
  const bug2 = await make('Bug 2', 'Bug', 2);
  await make('Bug 3', 'Bug', 2);
  const feature1 = await make('Feature 1', 'Feature', 0);
  await make('Feature 2', 'Feature', 0);
  await at(now - 5 * DAY, 'issue.update', { id: bug1, statusId: started });
  await at(now - 2 * DAY, 'issue.update', { id: bug1, statusId: done });
  await at(now - 13 * DAY, 'issue.update', { id: bug2, statusId: started });
  await at(now - 10 * DAY, 'issue.update', { id: bug2, statusId: done });
  await at(now - 5 * DAY, 'issue.update', { id: feature1, statusId: done });

  // OTHER: one Task done last week.
  const task = newId();
  await at(now - 20 * DAY, 'issue.create', { id: task, projectId: otherId, title: 'Task 1', typeId: type('Task') });
  await at(now - 7 * DAY, 'issue.update', { id: task, statusId: status(otherId, 'completed') });
});

describe('MCP get_insights', () => {
  it('is a read-only tool', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    expect(tools.find((t) => t.name === 'get_insights')?.annotations?.readOnlyHint).toBe(true);
  });

  it('reports a project: throughput by type, cycle time, open work', async () => {
    const r = await call('get_insights', { project: 'SLATE' });
    expect(r.isError, r.content[0].text).toBeFalsy();
    const d = r.structuredContent!;
    expect(d).toMatchObject({ scope: 'project', project: 'SLATE', measure: 'count', weeksAreUtc: true });
    expect(d.throughput.weeks).toHaveLength(12);
    expect(d.throughput.total).toBe(3);
    expect(sumBy(d.throughput.weeks)).toEqual({ Bug: 2, Feature: 1 });
    expect(d.cycleTime).toEqual({ windowDays: 90, count: 2, p50Days: 3, p85Days: 3, neverStarted: 1 });
    expect(d.openWork).toEqual({
      total: 2,
      count: 2,
      byType: { Bug: 1, Feature: 1 },
      byPriority: { High: 1, 'No priority': 1 },
      byCategory: { unstarted: 2 },
    });
    const text = r.content[0].text;
    expect(text).toContain('**Insights — Slate**');
    expect(text).toContain('Throughput: 3 done in the last 12 weeks');
    expect(text).toContain('Cycle time (90 days): p50 3 days, p85 3 days over 2 issues; 1 never started.');
    expect(text).toContain('Open work: 2 open — by type: Bug 1, Feature 1; by priority: High 1, No priority 1');
    expect(text).toContain('Weeks are UTC (Monday start).');
  });

  it('excludes archived projects from the workspace, but not from a project call (FM-89)', async () => {
    await setState('archived');
    try {
      const w = await okCall('get_insights', {});
      expect(w).toMatchObject({ scope: 'workspace', project: null });
      expect(w.throughput.total).toBe(3);
      expect(sumBy(w.throughput.weeks)).toEqual({ SLATE: 3 });
      expect((await call('get_insights', {})).content[0].text).toContain('**Insights — Workspace**');

      const archived = await okCall('get_insights', { project: 'OTHER' });
      expect(archived).toMatchObject({ scope: 'project', project: 'OTHER' });
      expect(archived.throughput.total).toBe(1);
      expect(sumBy(archived.throughput.weeks)).toEqual({ Task: 1 });
    } finally {
      await setState('active');
    }
    const w = await okCall('get_insights', {});
    expect(w.throughput.total).toBe(4);
    expect(sumBy(w.throughput.weeks)).toEqual({ SLATE: 3, OTHER: 1 });
    expect(w.cycleTime.neverStarted).toBe(2);
  });

  it('measures points: unestimated issues count 0', async () => {
    await at(Date.now() - 1000, 'issue.update', { id: bug1, estimate: 5 });
    const d = await okCall('get_insights', { project: 'SLATE', measure: 'points' });
    expect(d.measure).toBe('points');
    expect(d.throughput.total).toBe(5);
    expect(sumBy(d.throughput.weeks)).toEqual({ Bug: 5, Feature: 0 });
    // Cycle time is days whatever the measure; open work counts the issues and sums nothing.
    expect(d.cycleTime.count).toBe(2);
    expect(d.openWork).toMatchObject({ total: 0, count: 2 });
  });

  it('says so when nothing was completed, and refuses an unknown project', async () => {
    const empty = await seedProject(me.workspaces[0].id, 'Empty', 'EMPTY');
    expect(empty).toBeTruthy();
    const r = await call('get_insights', { project: 'EMPTY' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent!.cycleTime).toEqual({ windowDays: 90, count: 0, p50Days: null, p85Days: null, neverStarted: 0 });
    expect(r.content[0].text).toContain('Cycle time: no issues completed in the last 90 days.');
    const bad = await call('get_insights', { project: 'NOPE' });
    expect(bad.isError).toBe(true);
  });

  it('refuses an empty project rather than widening to the workspace', async () => {
    for (const project of ['', '   ']) {
      const r = await call('get_insights', { project });
      expect(r.isError, project).toBe(true);
      expect(r.content[0].text).toContain('Give a project key or name');
    }
  });

  it('breaks open-work type ties by count, then name, and says points in points mode', async () => {
    // Open now: Bug 3 (high) and Feature 2 (no priority), both unestimated; a third unestimated Feature ties Bug and
    // Feature at 0 points, and Feature's 2 issues put it first (the Insights tab's donut order).
    const s = await store();
    await at(Date.now() - 1000, 'issue.create', { id: newId(), projectId: slateId, title: 'Feature 3', typeId: s.find('issueTypes').find((t) => t.name === 'Feature')!.id, priority: 0 });
    const d = await okCall('get_insights', { project: 'SLATE', measure: 'points' });
    expect(Object.entries(d.openWork.byType)).toEqual([
      ['Feature', 0],
      ['Bug', 0],
    ]);
    const text = (await call('get_insights', { project: 'SLATE', measure: 'points' })).content[0].text;
    expect(text).toContain('Open work: 3 open (0 points) — points by type: Feature 0, Bug 0; points by priority: High 0, No priority 0');
    // In count mode the ties are by name.
    const c = await okCall('get_insights', { project: 'SLATE' });
    expect(Object.entries(c.openWork.byType)).toEqual([
      ['Feature', 2],
      ['Bug', 1],
    ]);
  });
});
