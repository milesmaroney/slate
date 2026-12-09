import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import type { Snapshot } from '../shared/schema';
import { evaluate } from '../shared/view-query';
import { normalizeStoredQuery } from '../shared/view-schema';
import { SEES_ALL, OWNER, callTool, createToken, mcp, seedProject, signIn } from './helpers';

let token: string;
let me: Awaited<ReturnType<typeof signIn>>;
const stub = () => env.WORKSPACE.get(env.WORKSPACE.idFromName(me.workspaces[0].id));
const store = async () => MemoryStore.fromRows(((await stub().snapshot()) as unknown as Snapshot).rows);

beforeAll(async () => {
  me = await signIn();
  await seedProject(me.workspaces[0].id, 'Slate', 'SLATE');
  await seedProject(me.workspaces[0].id, 'Other', 'OTHER');
  token = await createToken(me.cookie, me.workspaces[0].slug, 'Claude Code test', 'manage');
});

const call = async (name: string, args: Record<string, unknown> = {}) => callTool(token, name, args);
/** A call that must succeed; returns its structured content. */
const okCall = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.content[0].text}`).toBeFalsy();
  return r.structuredContent!;
};
const issue = async (title: string, extra: Record<string, unknown> = {}, project = 'SLATE') => (await okCall('create_issue', { project, title, ...extra })).id as string;

describe('MCP planning: tool metadata', () => {
  it('marks the destructive tools and takes idempotency_key on every new write tool', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean }; inputSchema: { properties: Record<string, unknown> } }>;
    const named = (name: string) => tools.find((t) => t.name === name)!;
    for (const name of ['delete_milestone', 'delete_issue_type', 'delete_view']) expect(named(name)?.annotations?.destructiveHint, name).toBe(true);
    for (const name of ['create_milestone', 'update_milestone', 'create_issue_type', 'update_issue_type', 'save_view', 'update_project']) {
      expect(named(name), name).toBeDefined();
      expect(named(name).annotations?.destructiveHint, name).toBeFalsy();
    }
    for (const name of ['create_milestone', 'update_milestone', 'delete_milestone', 'create_issue_type', 'update_issue_type', 'delete_issue_type', 'save_view', 'delete_view', 'update_project']) {
      expect(named(name).inputSchema.properties, name).toHaveProperty('idempotency_key');
    }
    for (const name of ['get_milestone', 'list_views', 'run_view']) expect(named(name)?.annotations?.readOnlyHint, name).toBe(true);
    expect(Object.keys(named('update_project').inputSchema.properties)).toEqual(expect.arrayContaining(['key', 'icon', 'state', 'statuses']));
  });
});

describe('MCP milestones', () => {
  it('creates, updates, reports progress, and deletes a milestone', async () => {
    const created = await okCall('create_milestone', { project: 'SLATE', name: 'Beta', description: 'First public build', target_date: '2026-12-01' });
    expect(created).toMatchObject({ name: 'Beta', project: 'SLATE', startDate: null, targetDate: '2026-12-01', progress: { total: 0, completed: 0, canceled: 0, open: 0, percent: null } });
    const empty = await call('get_milestone', { milestone: 'beta' });
    expect(empty.content[0].text).toContain('Progress: No issues');
    // FM-85: nothing in scope is not complete.
    expect(empty.content[0].text).toContain('Forecast: not enough history. Nothing in scope yet.');
    expect(empty.content[0].text).not.toContain('Forecast: complete');
    expect(empty.structuredContent).toMatchObject({ issues: [], forecast: { status: 'not_enough_history', reason: 'empty', likely: null }, burndown: { measure: 'count', daysAreUtc: true } });
    expect(empty.structuredContent).not.toHaveProperty('note');

    const a = await issue('Ship the build', { milestone: 'Beta' });
    const b = await issue('Write the notes', { milestone: 'beta' });
    const c = await issue('Dropped idea', { milestone: 'Beta' });
    const d = await issue('Later work');
    expect((await okCall('get_issue', { issue: a })).milestone).toBe('Beta');
    await okCall('update_issue', { issue: a, status: 'Done' });
    await okCall('update_issue', { issue: c, status: 'Canceled' });
    const got = await okCall('get_milestone', { milestone: 'Beta', project: 'SLATE' });
    expect(got.progress).toEqual({ total: 3, completed: 1, canceled: 1, open: 1, percent: 50 });
    expect(got.issues.map((i: { id: string }) => i.id).sort()).toEqual([a, b, c].sort());
    expect(got.issues[0]).toMatchObject({ milestone: 'Beta' });

    // All canceled is not 100%: percent is null and the text says so.
    await okCall('create_milestone', { project: 'SLATE', name: 'Cancelled lot' });
    const lone = await issue('Only one', { milestone: 'Cancelled lot', status: 'Canceled' });
    const allCanceled = await call('get_milestone', { milestone: 'Cancelled lot' });
    expect(allCanceled.structuredContent!.progress).toEqual({ total: 1, completed: 0, canceled: 1, open: 0, percent: null });
    expect(allCanceled.content[0].text).toContain('all canceled');
    expect(allCanceled.content[0].text).toContain('Forecast: not enough history. Nothing in scope yet.');
    expect(allCanceled.structuredContent!.forecast).toMatchObject({ status: 'not_enough_history', reason: 'empty' });

    // Bulk, search, update and clear.
    const bulk = await okCall('bulk_update_issues', { issues: [d, lone], milestone: 'Beta' });
    expect(bulk.results).toEqual([{ issue: d, ok: true }, { issue: lone, ok: true }]);
    const found = await okCall('search_issues', { project: 'SLATE', milestone: 'Beta' });
    expect(found.issues.map((i: { id: string }) => i.id).sort()).toEqual([a, b, c, d, lone].sort());
    expect((await okCall('update_issue', { issue: d, milestone: null })).milestone).toBeNull();

    const renamed = await okCall('update_milestone', { milestone: 'Beta', name: 'Beta 1', start_date: '2026-11-01', target_date: null });
    expect(renamed).toMatchObject({ name: 'Beta 1', startDate: '2026-11-01', targetDate: null });
    const badDates = await call('update_milestone', { milestone: 'Beta 1', start_date: '2027-01-01', target_date: '2026-01-01' });
    expect(badDates).toMatchObject({ isError: true });
    expect(badDates.content[0].text).toBe('Start date must be on or before the target date.');

    const deleted = await okCall('delete_milestone', { milestone: 'Beta 1' });
    expect(deleted).toMatchObject({ deleted: 'Beta 1', project: 'SLATE', issuesCleared: 4 });
    expect((await okCall('get_issue', { issue: a })).milestone).toBeNull();
    const gone = await call('get_milestone', { milestone: 'Beta 1' });
    expect(gone).toMatchObject({ isError: true });
    expect(gone.content[0].text).toMatch(/^No milestone "Beta 1"\. Valid: Cancelled lot \(SLATE\)\.$/);
  });

  it('returns the burndown series and a seeded forecast, the same on a repeat call', async () => {
    const s = await store();
    const project = s.find('projects').find((p) => p.key === 'SLATE')!;
    const done = s.find('statuses').find((st) => st.projectId === project.id && st.category === 'completed')!;
    const milestoneId = newId();
    const DAY = 86_400_000;
    const now = Date.now();
    const at = (ms: number, name: string, args: unknown) => stub().mutateAt({ mid: newId(), name, args }, { kind: 'user', id: me.user.id, name: 'Miles' }, OWNER, SEES_ALL, ms);
    await at(now - 30 * DAY, 'milestone.create', { id: milestoneId, projectId: project.id, name: 'Forecasted', targetDate: new Date(now + 60 * DAY).toISOString().slice(0, 10) });
    for (let i = 0; i < 14; i++) {
      const id = newId();
      await at(now - 30 * DAY, 'issue.create', { id, projectId: project.id, title: `F${i}`, milestoneId });
      if (i < 12) await at(now - (25 - i * 2) * DAY, 'issue.update', { id, statusId: done.id });
    }
    const got = await okCall('get_milestone', { milestone: 'Forecasted' });
    expect(got.burndown.days.at(-1)).toMatchObject({ scope: 14, remaining: 2 });
    expect(got.burndown.days[0].remaining).toBe(14);
    expect(got.forecast).toMatchObject({ status: 'on_track', basis: 'milestone', completions: 12, windowDays: 42, remaining: 2 });
    expect(got.forecast.range).toHaveLength(2);
    expect(await okCall('get_milestone', { milestone: 'Forecasted' })).toEqual(got);
    const text = (await call('get_milestone', { milestone: 'Forecasted' })).content[0].text;
    expect(text).toMatch(/Forecast: on track, likely \d{4}-\d{2}-\d{2} \(70% between \d{4}-\d{2}-\d{2} and \d{4}-\d{2}-\d{2}\)/);
    expect(text).toContain('Days are UTC.');
    // The daily series is in structuredContent only; the text's JSON has the rest of the burndown.
    const textJson = JSON.parse(text.slice(text.indexOf('```json\n') + 8, text.lastIndexOf('\n```')));
    expect(textJson.burndown).toEqual({ measure: 'count', start: got.burndown.start, target: got.burndown.target, ideal: got.burndown.ideal, unestimated: 0, daysAreUtc: true });
    expect(textJson.forecast).toEqual(got.forecast);
    expect(got.burndown.days).toHaveLength(31);
    const points = await call('get_milestone', { milestone: 'Forecasted', measure: 'points' });
    expect(points.structuredContent!.burndown).toMatchObject({ measure: 'points', unestimated: 2 });
    // Nothing is estimated, so no points remain, but work is open: not 'complete', and the text says why.
    expect(points.structuredContent!.forecast).toMatchObject({ status: 'not_enough_history', reason: 'unestimated', remaining: 0 });
    expect(points.content[0].text).toContain('Forecast: not enough history. The open issues have no estimates, so there is nothing to forecast in points.');
  });

  it('charts from the start date when the milestone has one: history before it is not read, yet the first day is right', async () => {
    const s = await store();
    const project = s.find('projects').find((p) => p.key === 'SLATE')!;
    const statuses = s.find('statuses').filter((st) => st.projectId === project.id);
    const done = statuses.find((st) => st.category === 'completed')!;
    const todo = statuses.find((st) => st.category === 'unstarted')!;
    const milestoneId = newId();
    const DAY = 86_400_000;
    const now = Date.now();
    const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const start = utcDay(now - 20 * DAY);
    const at = (ms: number, name: string, args: unknown) => stub().mutateAt({ mid: newId(), name, args }, { kind: 'user', id: me.user.id, name: 'Miles' }, OWNER, SEES_ALL, ms);
    await at(now - 30 * DAY, 'milestone.create', { id: milestoneId, projectId: project.id, name: 'Started', startDate: start });
    const ids = Array.from({ length: 6 }, () => newId());
    for (const [n, id] of ids.entries()) await at(now - 30 * DAY, 'issue.create', { id, projectId: project.id, title: `S${n}`, milestoneId });
    // Before the start: two done (one of them reopened after it), one moved out. After it: two done, one added.
    await at(now - 25 * DAY, 'issue.update', { id: ids[0], statusId: done.id });
    await at(now - 25 * DAY, 'issue.update', { id: ids[1], statusId: done.id });
    await at(now - 24 * DAY, 'issue.update', { id: ids[2], milestoneId: null });
    await at(now - 10 * DAY, 'issue.update', { id: ids[1], statusId: todo.id });
    await at(now - 8 * DAY, 'issue.update', { id: ids[3], statusId: done.id });
    await at(now - 6 * DAY, 'issue.update', { id: ids[4], statusId: done.id });
    await at(now - 5 * DAY, 'issue.update', { id: ids[2], milestoneId });
    const got = await okCall('get_milestone', { milestone: 'Started' });
    expect(got.burndown.start).toBe(start);
    expect(got.burndown.days).toHaveLength(21);
    // At the end of the start day: 5 in scope (S2 had left), 3 open (S1 still done then, S0 done).
    expect(got.burndown.days[0]).toEqual({ date: start, scope: 5, remaining: 3 });
    expect(got.burndown.days.at(-1)).toEqual({ date: utcDay(now), scope: 6, remaining: 3 });
    expect(got.burndown.ideal).toBeNull();
  });

  it('lists the choices when a milestone name is used in two projects, and checks the issue\'s own project', async () => {
    await okCall('create_milestone', { project: 'SLATE', name: 'Launch' });
    await okCall('create_milestone', { project: 'OTHER', name: 'launch' });
    const ambiguous = await call('get_milestone', { milestone: 'Launch' });
    expect(ambiguous).toMatchObject({ isError: true });
    expect(ambiguous.content[0].text).toBe('"Launch" is a milestone in several projects: Launch (SLATE), launch (OTHER). Pass project.');
    expect((await okCall('get_milestone', { milestone: 'Launch', project: 'OTHER' })).name).toBe('launch');
    // The issue's project decides which "Launch" it means, and a milestone only OTHER has is refused for a SLATE issue.
    const mine = await issue('Launch checklist', { milestone: 'Launch' });
    expect((await okCall('get_issue', { issue: mine })).milestone).toBe('Launch');
    await okCall('create_milestone', { project: 'OTHER', name: 'Only other' });
    const refused = await call('update_issue', { issue: mine, milestone: 'Only other' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content[0].text).toMatch(/^No milestone "Only other" in Slate\. Valid: .*Launch/);
    const dup = await call('create_milestone', { project: 'SLATE', name: 'LAUNCH' });
    expect(dup.content[0].text).toBe('Slate already has a milestone named "Launch".');
  });

  it('does not set a milestone on a trashed issue', async () => {
    await okCall('create_milestone', { project: 'SLATE', name: 'Trash test' });
    const id = await issue('Soon trashed');
    await okCall('delete_issue', { issue: id });
    const r = await call('update_issue', { issue: id, milestone: 'Trash test' });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0].text).toContain('is in the trash');
  });

  it('replays create and delete with the same idempotency_key', async () => {
    const first = await okCall('create_milestone', { project: 'SLATE', name: 'Replay', idempotency_key: 'ms-1' });
    const again = await okCall('create_milestone', { project: 'SLATE', name: 'Replay', idempotency_key: 'ms-1' });
    expect(again).toEqual(first);
    expect(((await store()).find('milestones')).filter((m) => m.name === 'Replay')).toHaveLength(1);
    const reused = await call('create_milestone', { project: 'SLATE', name: 'Different', idempotency_key: 'ms-1' });
    expect(reused.content[0].text).toBe('That idempotency_key was already used for a different change. Use a new key.');

    await okCall('delete_milestone', { milestone: 'Replay', idempotency_key: 'ms-del' });
    // A retry finds the milestone gone, yet is a replay (not "No milestone"); and a new milestone of that name is left alone.
    const retry = await call('delete_milestone', { milestone: 'Replay', idempotency_key: 'ms-del' });
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent).toMatchObject({ deleted: 'Replay', issuesCleared: 0 });
    await okCall('create_milestone', { project: 'SLATE', name: 'Replay' });
    const fresh = await call('delete_milestone', { milestone: 'Replay', idempotency_key: 'ms-del-2' });
    expect(fresh.isError).toBeFalsy();
    const late = await call('create_milestone', { project: 'SLATE', name: 'Replay', idempotency_key: 'ms-1' });
    expect(late.content[0].text).toMatch(/^That milestone \(Replay\) was created earlier and has since been deleted\./);
  });
});

describe('MCP issue types', () => {
  it('creates, updates and deletes a type, moving its issues to the replacement', async () => {
    const created = await okCall('create_issue_type', { name: 'Spike', icon: 'beaker', color: '#ff7ac6' });
    expect(created).toEqual({ name: 'Spike', icon: 'beaker', color: '#ff7ac6' });
    const plain = await okCall('create_issue_type', { name: 'Research' });
    expect(plain).toMatchObject({ icon: 'flag', color: expect.stringMatching(/^#[0-9a-f]{6}$/) });
    const dup = await call('create_issue_type', { name: 'spike' });
    expect(dup.content[0].text).toBe('An issue type named "Spike" already exists.');
    const updated = await okCall('update_issue_type', { type: 'spike', name: 'Experiment', icon: 'star' });
    expect(updated).toMatchObject({ name: 'Experiment', icon: 'star', color: '#ff7ac6' });
    expect((await okCall('list_issue_types')).types.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['Experiment', 'Research']));

    const id = await issue('Try a thing', { type: 'Experiment' });
    const same = await call('delete_issue_type', { type: 'Experiment', replacement: 'experiment' });
    expect(same).toMatchObject({ isError: true });
    expect(same.content[0].text).toMatch(/^Pick a different issue type to move the issues to\. Valid: .*Task/);
    expect(same.content[0].text).not.toContain('Experiment,');
    const missing = await call('delete_issue_type', { type: 'Experiment', replacement: 'Nope' });
    expect(missing.content[0].text).toMatch(/^No issue type "Nope"\. Valid: .*Task/);
    const deleted = await okCall('delete_issue_type', { type: 'Experiment', replacement: 'Task', idempotency_key: 'ty-1' });
    expect(deleted).toEqual({ deleted: 'Experiment', replacement: 'Task', issuesMoved: 1 });
    expect((await okCall('get_issue', { issue: id })).type).toBe('Task');
    const retry = await call('delete_issue_type', { type: 'Experiment', replacement: 'Task', idempotency_key: 'ty-1' });
    expect(retry.isError).toBeFalsy();
  });
});

describe('MCP update_project', () => {
  it('renames the key and the old key keeps resolving', async () => {
    await seedProject(me.workspaces[0].id, 'Everdrift', 'EVERDRIFT');
    const id = await issue('Old id', {}, 'EVERDRIFT');
    expect(id).toBe('EVERDRIFT-1');
    const renamed = await okCall('update_project', { project: 'EVERDRIFT', key: 'DRIFT', icon: '🌊', name: 'Everdrift app', description: 'The app' });
    expect(renamed).toMatchObject({ key: 'DRIFT', name: 'Everdrift app', icon: '🌊', keyAliases: ['EVERDRIFT'] });
    expect(renamed.steps[0].result).toContain('EVERDRIFT still resolves');
    const viaOld = await okCall('get_issue', { issue: 'EVERDRIFT-1' });
    expect(viaOld).toMatchObject({ id: 'DRIFT-1', project: 'DRIFT' });
    expect((await okCall('get_issue', { issue: 'everdrift-1-old-id' })).id).toBe('DRIFT-1');
    expect((await okCall('get_project', { project: 'EVERDRIFT' }))).toMatchObject({ key: 'DRIFT', keyAliases: ['EVERDRIFT'], icon: '🌊' });
    // The old key is another project's alias now: taking it is refused, naming the owner.
    const clash = await call('update_project', { project: 'SLATE', key: 'EVERDRIFT' });
    expect(clash).toMatchObject({ isError: true });
    expect(clash.content[0].text).toContain('Key EVERDRIFT is an old key of Everdrift app.');
    // Renaming back works.
    expect(await okCall('update_project', { project: 'DRIFT', key: 'EVERDRIFT' })).toMatchObject({ key: 'EVERDRIFT', keyAliases: ['DRIFT'] });
    expect((await okCall('get_issue', { issue: 'DRIFT-1' })).id).toBe('EVERDRIFT-1');
    // Replaying the rename's key does not mint another alias.
    await okCall('update_project', { project: 'EVERDRIFT', key: 'DRIFT', idempotency_key: 'key-1' });
    const replay = await okCall('update_project', { project: 'EVERDRIFT', key: 'DRIFT', idempotency_key: 'key-1' });
    expect(replay.steps[0].result).toMatch(/^Already applied/);
    expect(replay.key).toBe('DRIFT');
  });

  it('upserts statuses by name: update, rename, create, and delete with move_to', async () => {
    await seedProject(me.workspaces[0].id, 'Statuses', 'STAT');
    const a = await issue('In review one', { status: 'In Review' }, 'STAT');
    const b = await issue('In review two', { status: 'In Review' }, 'STAT');
    const result = await okCall('update_project', {
      project: 'STAT',
      statuses: [
        { name: 'Backlog', rename_to: 'Icebox', color: '#112233' },
        { name: 'Blocked', category: 'started' },
        { name: 'Todo' },
        { name: 'In Review', delete: { move_to: 'In Progress' } },
      ],
    });
    expect(result.steps.map((x: { result: string }) => x.result)).toEqual([
      'Updated status "Backlog": name, color.',
      'Created status "Blocked" (started).',
      'Status "Todo" left as it is (nothing to change).',
      'Deleted status "In Review"; 2 issues moved to "In Progress".',
    ]);
    expect(result.statuses.map((x: { name: string }) => x.name)).toEqual(['Icebox', 'Todo', 'In Progress', 'Blocked', 'Done', 'Canceled']);
    expect(result.statuses[0]).toMatchObject({ name: 'Icebox', color: '#112233', category: 'backlog' });
    expect(result.statuses[3]).toMatchObject({ name: 'Blocked', category: 'started', color: expect.stringMatching(/^#[0-9a-f]{6}$/) });
    expect((await okCall('get_issue', { issue: a })).status).toBe('In Progress');
    expect((await okCall('get_issue', { issue: b })).status).toBe('In Progress');
    // The project's statuses are what get_project shows, with colors.
    expect((await okCall('get_project', { project: 'STAT' })).statuses).toEqual(result.statuses);
  });

  it('stops at the first failing step and reports what was applied', async () => {
    await seedProject(me.workspaces[0].id, 'Partial', 'PART');
    const r = await call('update_project', {
      project: 'PART',
      description: 'Changed',
      statuses: [{ name: 'Review2', category: 'started' }, { name: 'Missing', rename_to: 'Whatever' }, { name: 'Never', category: 'backlog' }],
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Stopped at Status "Missing": Can\'t rename status "Missing": Partial has no such status. Valid: Backlog, Todo, In Progress, In Review, Review2, Done, Canceled.');
    expect(r.content[0].text).toContain('Project settings (description)');
    expect(r.content[0].text).toContain('Created status "Review2" (started).');
    expect(r.content[0].text).toContain('Not run: Status "Never".');
    expect(r.structuredContent).toMatchObject({
      steps: [{ step: 'Project settings (description)' }, { step: 'Status "Review2"' }],
      failed: { step: 'Status "Missing"' },
      notRun: ['Status "Never"'],
      description: 'Changed',
    });
    const names = (await okCall('get_project', { project: 'PART' })).statuses.map((x: { name: string }) => x.name);
    expect(names).toContain('Review2');
    expect(names).not.toContain('Never');
    // Refused before anything runs.
    const bad = await call('update_project', { project: 'PART', name: 'Renamed', statuses: [{ name: 'Todo', rename_to: 'X', delete: { move_to: 'Backlog' } }] });
    expect(bad.content[0].text).toBe('Status "Todo": delete can\'t be combined with rename_to, color or category.');
    expect((await okCall('get_project', { project: 'PART' })).name).toBe('Partial');
    const newNoCategory = await call('update_project', { project: 'PART', statuses: [{ name: 'Fresh' }] });
    expect(newNoCategory.content[0].text).toContain('a new status needs a category');
    expect((await call('update_project', { project: 'PART' })).content[0].text).toMatch(/^Nothing to change/);
    const lastDone = await call('update_project', { project: 'PART', statuses: [{ name: 'Done', delete: { move_to: 'Canceled' } }] });
    expect(lastDone.content[0].text).toContain('needs at least one Done-type status');
  });

  it('replays a whole call under one idempotency_key, status steps included', async () => {
    await seedProject(me.workspaces[0].id, 'Replayed', 'REPL');
    const issueId = await issue('Reviewing', { status: 'In Review' }, 'REPL');
    const args = {
      project: 'REPL',
      statuses: [{ name: 'Todo', rename_to: 'Ready' }, { name: 'Parked', category: 'backlog' }, { name: 'In Review', delete: { move_to: 'In Progress' } }],
      idempotency_key: 'proj-1',
    };
    await okCall('update_project', args);
    const again = await okCall('update_project', args);
    expect(again.steps.map((x: { result: string }) => x.result)).toEqual(['Updated status "Todo" (already applied).', 'Created status "Parked" (already applied).', 'Deleted status "In Review" (already applied).']);
    expect(again.statuses.map((x: { name: string }) => x.name)).toEqual(['Backlog', 'Parked', 'Ready', 'In Progress', 'Done', 'Canceled']);
    expect((await okCall('get_issue', { issue: issueId })).status).toBe('In Progress');
    const reused = await call('update_project', { ...args, statuses: [{ name: 'Ready', rename_to: 'Go' }] });
    expect(reused.content[0].text).toContain('already used for a different change');
  });

  it('archives and restores a project; list_projects hides archived unless asked', async () => {
    await seedProject(me.workspaces[0].id, 'Shelved', 'SHELF');
    expect((await okCall('update_project', { project: 'SHELF', state: 'archived' })).state).toBe('archived');
    const keys = async (args = {}) => (await okCall('list_projects', args)).projects.map((p: { key: string }) => p.key);
    expect(await keys()).not.toContain('SHELF');
    expect(await keys({ include_archived: true })).toContain('SHELF');
    expect((await okCall('get_project', { project: 'SHELF' })).state).toBe('archived');
    expect((await okCall('update_project', { project: 'SHELF', state: 'active' })).state).toBe('active');
    expect(await keys()).toContain('SHELF');
  });
});

describe('MCP views', () => {
  it('saves a view by names and runs it to the same issues as evaluate on the stored query', async () => {
    await okCall('create_label', { name: 'viewlabel' });
    await okCall('create_milestone', { project: 'SLATE', name: 'View milestone' });
    const keep1 = await issue('View: urgent bug', { priority: 'urgent', type: 'Bug', labels: ['viewlabel'], milestone: 'View milestone', assignee: 'me' });
    const keep2 = await issue('View: high bug', { priority: 'high', type: 'Bug', labels: ['viewlabel'], milestone: 'View milestone', assignee: 'me' });
    await issue('View: wrong type', { priority: 'urgent', type: 'Task', labels: ['viewlabel'], milestone: 'View milestone', assignee: 'me' });
    await issue('View: unassigned', { priority: 'urgent', type: 'Bug', labels: ['viewlabel'], milestone: 'View milestone' });
    await issue('View: done', { priority: 'urgent', type: 'Bug', labels: ['viewlabel'], milestone: 'View milestone', assignee: 'me', status: 'Done' });

    const saved = await okCall('save_view', {
      name: 'My urgent bugs',
      project: 'SLATE',
      filters: { statuses: ['Todo', 'In Progress'], types: ['bug'], labels: ['VIEWLABEL'], milestones: ['view milestone'], priorities: ['urgent', 'high'], assignee: 'me', text: 'view:', include_completed: false },
      group_by: 'priority',
      order_by: 'updated',
      show_sub_issues: false,
    });
    expect(saved).toMatchObject({
      name: 'My urgent bugs',
      project: 'SLATE',
      group_by: 'priority',
      order_by: 'updated',
      layout: 'list',
      show_sub_issues: false,
      filters: { statuses: ['Todo', 'In Progress'], types: ['Bug'], labels: ['viewlabel'], milestones: ['View milestone'], priorities: ['urgent', 'high'], assignee: 'me', text: 'view:', include_completed: false },
    });

    const run = await okCall('run_view', { view: 'my urgent bugs' });
    const s = await store();
    const row = s.find('views').find((v) => v.name === 'My urgent bugs')!;
    // The stored query holds ids, not names.
    expect(row.query.filters.statusIds).toHaveLength(2);
    expect(row.query.filters.assignee).toBe('me');
    const expected = evaluate(s, { projectId: row.projectId, ...normalizeStoredQuery(row.query) }, { meId: me.user.id }).flatMap((g) => g.issues.map((i) => i.id));
    expect(expected.length).toBe(2);
    expect(run.issues.map((i: { uuid: string }) => i.uuid)).toEqual(expected);
    expect(run.issues.map((i: { id: string }) => i.id)).toEqual([keep1, keep2]);
    expect(run.issues.map((i: { group: string }) => i.group)).toEqual(['Urgent', 'High']);
    expect(run).toMatchObject({ view: 'My urgent bugs', total: 2, groups: [{ group: 'Urgent', count: 1 }, { group: 'High', count: 1 }] });

    // Paging walks the same flattened list.
    const p1 = await okCall('run_view', { view: 'My urgent bugs', limit: 1 });
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await okCall('run_view', { view: 'My urgent bugs', limit: 1, cursor: p1.nextCursor });
    expect([...p1.issues, ...p2.issues].map((i: { id: string }) => i.id)).toEqual([keep1, keep2]);
    expect(p2.nextCursor).toBeNull();

    // Listed in list_views and get_project.
    expect((await okCall('list_views', { project: 'SLATE' })).views.map((v: { name: string }) => v.name)).toContain('My urgent bugs');
    expect((await okCall('get_project', { project: 'SLATE' })).views.map((v: { name: string }) => v.name)).toContain('My urgent bugs');
  });

  it('a creator filter ("me" or an email) is stored as "me" or the id and runs to the issues that person made', async () => {
    const mine = newId();
    const projectId = (await store()).find('projects').find((p) => p.key === 'OTHER')!.id;
    const r = await stub().mutate({ mid: newId(), name: 'issue.create', args: { id: mine, projectId, title: 'Creator: made by hand' } }, { kind: 'user', id: me.user.id, name: 'Me' }, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    await issue('Creator: made by the agent');
    const saved = await okCall('save_view', { name: 'Made by me', filters: { creator: 'me', text: 'creator:' } });
    expect(saved.filters).toEqual({ creator: 'me', text: 'creator:' });
    expect((await store()).find('views').find((v) => v.name === 'Made by me')!.query.filters.creator).toBe('me');
    const run = await okCall('run_view', { view: 'Made by me' });
    expect(run.issues.map((i: { title: string }) => i.title)).toEqual(['Creator: made by hand']);
    const byEmail = await okCall('save_view', { name: 'Made by email', filters: { creator: me.email } });
    expect(byEmail.filters).toEqual({ creator: 'me' });
    expect((await store()).find('views').find((v) => v.name === 'Made by email')!.query.filters.creator).toBe(me.user.id);
    expect((await call('save_view', { name: 'Bad', filters: { creator: 'none' } })).content[0].text).toBe('Creator must be "me" or a member\'s email.');
    // Creator has no "none": the error offers only what creator takes.
    expect((await call('save_view', { name: 'Bad', filters: { creator: 'nobody@example.com' } })).content[0].text).toBe('No current member has that email.');
  });

  it('search_issues takes creator too: "me" or a member email, the same as a view; "none" and strangers are refused', async () => {
    const mine = newId();
    const projectId = (await store()).find('projects').find((p) => p.key === 'OTHER')!.id;
    const r = await stub().mutate({ mid: newId(), name: 'issue.create', args: { id: mine, projectId, title: 'Searchcreator: by hand' } }, { kind: 'user', id: me.user.id, name: 'Me' }, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    await issue('Searchcreator: by the agent');
    const titles = (found: { issues: Array<{ title: string }> }) => found.issues.map((i) => i.title);
    expect(titles(await okCall('search_issues', { creator: 'me', text: 'searchcreator:' }))).toEqual(['Searchcreator: by hand']);
    expect(titles(await okCall('search_issues', { creator: me.email.toUpperCase(), text: 'searchcreator:' }))).toEqual(['Searchcreator: by hand']);
    expect(titles(await okCall('search_issues', { text: 'searchcreator:' })).sort()).toEqual(['Searchcreator: by hand', 'Searchcreator: by the agent']);
    expect((await call('search_issues', { creator: 'none' })).content[0].text).toBe('Creator must be "me" or a member\'s email.');
    expect((await call('search_issues', { creator: 'nobody@example.com' })).content[0].text).toBe('No current member has that email.');
  });

  it('updates a view by name, keeps what it is not told to change, and refuses a project change', async () => {
    await okCall('save_view', { name: 'To edit', project: 'SLATE', filters: { priorities: ['low'] }, layout: 'board', group_by: 'type' });
    const edited = await okCall('save_view', { view: 'to edit', name: 'Edited', filters: { text: 'zzz' } });
    expect(edited).toMatchObject({ name: 'Edited', layout: 'board', group_by: 'type', filters: { text: 'zzz' } });
    expect(edited.filters).not.toHaveProperty('priorities');
    const kept = await okCall('save_view', { view: 'Edited', order_by: 'priority' });
    expect(kept).toMatchObject({ order_by: 'priority', layout: 'board', filters: { text: 'zzz' } });
    // Clearing every filter shows everything again.
    const cleared = await okCall('save_view', { view: 'Edited', filters: {} });
    expect(cleared.filters).toEqual({});
    const moved = await call('save_view', { view: 'Edited', project: 'OTHER' });
    expect(moved.content[0].text).toBe('View "Edited" belongs to Slate; a view can\'t change project. Create a new view instead.');
    expect((await call('save_view', { view: 'Edited' })).content[0].text).toMatch(/^Nothing to change/);
    expect((await call('save_view', { project: 'SLATE' })).content[0].text).toBe('A new view needs a name. To change an existing view, pass view.');
    const dup = await call('save_view', { name: 'edited', project: 'SLATE' });
    expect(dup.content[0].text).toBe('Slate already has a view named "Edited".');
  });

  it('workspace views span projects, resolve names across them, and check names with the valid choices', async () => {
    await issue('Everywhere one');
    await issue('Everywhere two', {}, 'OTHER');
    const saved = await okCall('save_view', { name: 'Everything todo', filters: { statuses: ['Todo'], text: 'everywhere' }, group_by: 'none' });
    expect(saved.project).toBeNull();
    const run = await okCall('run_view', { view: 'Everything todo' });
    expect(run.issues.map((i: { title: string }) => i.title).sort()).toEqual(['Everywhere one', 'Everywhere two']);
    expect(run.issues[0].group).toBe('All issues');
    expect((await okCall('list_views')).views.map((v: { name: string }) => v.name)).toContain('Everything todo');
    expect((await okCall('list_views', { project: 'OTHER' })).views.map((v: { name: string }) => v.name)).toContain('Everything todo');

    const badStatus = await call('save_view', { name: 'Bad', project: 'SLATE', filters: { statuses: ['Doing'] } });
    expect(badStatus).toMatchObject({ isError: true });
    expect(badStatus.content[0].text).toMatch(/^No status "Doing" in Slate\. Valid: Backlog, Todo, .*status_categories/);
    expect((await call('save_view', { name: 'Bad', filters: { types: ['Nope'] } })).content[0].text).toMatch(/^No issue type "Nope"\. Valid: /);
    expect((await call('save_view', { name: 'Bad', filters: { priorities: ['soon'] } })).content[0].text).toMatch(/^No priority "soon"/);
    expect((await call('save_view', { name: 'Bad', filters: { assignee: 'nobody@example.com' } })).content[0].text).toBe('No current member has that email.');
    expect((await call('save_view', { name: 'Bad', filters: { labels: ['nolabel'] } })).content[0].text).toMatch(/^No label "nolabel"/);
    expect((await call('save_view', { name: 'Bad', filters: { milestones: ['nomilestone'] } })).content[0].text).toMatch(/^No milestone "nomilestone"/);
    const noneMilestone = await okCall('save_view', { name: 'No milestone', project: 'OTHER', filters: { milestones: [null], status_categories: ['unstarted'] } });
    expect(noneMilestone.filters).toMatchObject({ milestones: [null], status_categories: ['unstarted'] });
    expect((await okCall('run_view', { view: 'No milestone' })).issues.map((i: { title: string }) => i.title)).toContain('Everywhere two');
    // An unknown filter key is refused, not silently dropped.
    const typo = await mcp(token, 'tools/call', { name: 'save_view', arguments: { name: 'Typo', filters: { statuss: ['Todo'] } } });
    expect(JSON.stringify(typo)).toMatch(/statuss|Unrecognized|unrecognized/);
  });

  it('empty filter lists mean no filter, and a view whose status was deleted still runs', async () => {
    await seedProject(me.workspaces[0].id, 'Stale', 'STALE');
    const id = await issue('Stale issue', { status: 'In Review' }, 'STALE');
    await okCall('save_view', { name: 'Empty lists', project: 'STALE', filters: { statuses: [], labels: [], text: ' ' } });
    const empty = (await okCall('list_views', { project: 'STALE' })).views.find((v: { name: string }) => v.name === 'Empty lists');
    expect(empty.filters).toEqual({});
    expect((await okCall('run_view', { view: 'Empty lists', project: 'STALE' })).issues.map((i: { id: string }) => i.id)).toEqual([id]);
    await okCall('save_view', { name: 'In review only', project: 'STALE', filters: { statuses: ['In Review'] } });
    expect((await okCall('run_view', { view: 'In review only', project: 'STALE' })).total).toBe(1);
    await okCall('update_project', { project: 'STALE', statuses: [{ name: 'In Review', delete: { move_to: 'In Progress' } }] });
    // The deleted status is named "(deleted)"; the view matches nothing rather than crashing or widening.
    const listed = (await okCall('list_views', { project: 'STALE' })).views.find((v: { name: string }) => v.name === 'In review only');
    expect(listed.filters).toEqual({ statuses: ['(deleted)'] });
    const run = await call('run_view', { view: 'In review only', project: 'STALE' });
    expect(run.isError).toBeFalsy();
    expect(run.structuredContent).toMatchObject({ total: 0, issues: [] });
    expect(run.content[0].text).toMatch(/^In review only: no issues match\./);
  });

  it('deletes a view and replays the delete; run_view on a missing view lists the valid ones', async () => {
    await okCall('save_view', { name: 'Short lived', project: 'SLATE' });
    await okCall('delete_view', { view: 'Short lived', project: 'SLATE', idempotency_key: 'vw-1' });
    const retry = await call('delete_view', { view: 'Short lived', project: 'SLATE', idempotency_key: 'vw-1' });
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent).toEqual({ deleted: 'Short lived', project: 'SLATE' });
    const gone = await call('run_view', { view: 'Short lived' });
    expect(gone).toMatchObject({ isError: true });
    expect(gone.content[0].text).toMatch(/^No view "Short lived"\. Valid: /);
    const noKey = await call('delete_view', { view: 'Short lived' });
    expect(noKey).toMatchObject({ isError: true });
    // A project view and a workspace view may share a name: the project wins when it is given.
    await okCall('save_view', { name: 'Shared name' });
    await okCall('save_view', { name: 'Shared name', project: 'SLATE' });
    const ambiguous = await call('run_view', { view: 'Shared name' });
    expect(ambiguous.content[0].text).toBe('"Shared name" is the name of several views: Shared name (workspace), Shared name (SLATE). Pass project, or use the view\'s id.');
    expect((await okCall('run_view', { view: 'Shared name', project: 'SLATE' })).view).toBe('Shared name');
  });
});


describe('MCP retries of renames and edits (I1)', () => {
  it('update_milestone: the same key after a rename replays instead of failing', async () => {
    await okCall('create_milestone', { project: 'SLATE', name: 'Rename me' });
    const args = { milestone: 'Rename me', name: 'Renamed milestone', idempotency_key: 'rn-ms' };
    const first = await okCall('update_milestone', args);
    expect(first.name).toBe('Renamed milestone');
    expect(await okCall('update_milestone', args)).toEqual(first);
    // Not a free pass: a different key (or no key) against the old name is still an error.
    expect((await call('update_milestone', { ...args, idempotency_key: 'rn-ms-2' })).content[0].text).toMatch(/^No milestone "Rename me"/);
    expect((await call('update_milestone', { milestone: 'Rename me', name: 'Other' })).isError).toBe(true);
  });

  it('update_issue_type: the same key after a rename replays', async () => {
    await okCall('create_issue_type', { name: 'Rename type' });
    const args = { type: 'Rename type', name: 'Renamed type', color: '#112233', idempotency_key: 'rn-ty' };
    const first = await okCall('update_issue_type', args);
    expect(first).toMatchObject({ name: 'Renamed type', color: '#112233' });
    expect(await okCall('update_issue_type', args)).toEqual(first);
    expect((await call('update_issue_type', { ...args, idempotency_key: 'rn-ty-2' })).isError).toBe(true);
  });

  it('save_view: the same key after a rename replays', async () => {
    await okCall('save_view', { name: 'Rename view', project: 'SLATE' });
    const args = { view: 'Rename view', name: 'Renamed view', layout: 'board', idempotency_key: 'rn-vw' };
    const first = await okCall('save_view', args);
    expect(first).toMatchObject({ name: 'Renamed view', layout: 'board' });
    expect(await okCall('save_view', args)).toEqual(first);
    expect((await call('save_view', { ...args, idempotency_key: 'rn-vw-2' })).isError).toBe(true);
  });

  it('update_project: the same key after a rename addressed by the old name replays, status steps included', async () => {
    await seedProject(me.workspaces[0].id, 'Before name', 'BNAME');
    const args = { project: 'Before name', name: 'After name', statuses: [{ name: 'Backlog', rename_to: 'Icebox2' }], idempotency_key: 'rn-pr' };
    const first = await okCall('update_project', args);
    expect(first).toMatchObject({ name: 'After name', key: 'BNAME' });
    const again = await okCall('update_project', args);
    expect(again.name).toBe('After name');
    expect(again.steps.map((x: { result: string }) => x.result)).toEqual([expect.stringMatching(/^Already applied/), 'Updated status "Backlog" (already applied).']);
    expect(again.statuses.map((x: { name: string }) => x.name)).toContain('Icebox2');
    expect((await call('update_project', { ...args, idempotency_key: 'rn-pr-2' })).isError).toBe(true);
  });
});

describe('MCP planning review fixes', () => {
  it('dedupes filter names and ids, and says so in the output', async () => {
    await okCall('create_label', { name: 'dupe label' });
    const view = await okCall('save_view', { name: 'Dupes', project: 'SLATE', filters: { statuses: ['Todo', 'todo'], labels: ['dupe label', 'DUPE LABEL'], priorities: ['high', 2], types: ['bug', 'Bug'], status_categories: ['started', 'started'] } });
    expect(view.filters).toEqual({ statuses: ['Todo'], labels: ['dupe label'], priorities: ['high'], types: ['Bug'], status_categories: ['started'] });
    const row = (await store()).find('views').find((v) => v.name === 'Dupes')!;
    expect(row.query.filters.statusIds).toHaveLength(1);
    expect(row.query.filters.labelIds).toHaveLength(1);
    // A workspace view holding the same name from two projects lists the name once.
    const ws = await okCall('save_view', { name: 'Dupes everywhere', filters: { statuses: ['Todo'] } });
    expect(ws.filters).toEqual({ statuses: ['Todo'] });
    expect((await store()).find('views').find((v) => v.name === 'Dupes everywhere')!.query.filters.statusIds!.length).toBeGreaterThan(1);
  });

  it('milestones: [null] means no milestone, and a milestone named None stays reachable', async () => {
    await okCall('create_milestone', { project: 'OTHER', name: 'None' });
    const inNone = await issue('In the milestone called None', { milestone: 'None' }, 'OTHER');
    const bare = await issue('Without any milestone', {}, 'OTHER');
    const named = await okCall('save_view', { name: 'Named None', project: 'OTHER', filters: { milestones: ['None'], text: 'milestone' } });
    expect(named.filters.milestones).toEqual(['None']);
    expect((await okCall('run_view', { view: 'Named None' })).issues.map((i: { id: string }) => i.id)).toEqual([inNone]);
    for (const none of [null, 'No milestone']) {
      const v = await okCall('save_view', { name: `Nothing ${none}`, project: 'OTHER', filters: { milestones: [none], text: 'milestone' } });
      expect(v.filters.milestones).toEqual([null]);
      expect((await okCall('run_view', { view: v.name })).issues.map((i: { id: string }) => i.id)).toEqual([bare]);
    }
  });

  it('run_view grouped by label on a workspace view groups project labels under "KEY · Name"', async () => {
    await okCall('create_label', { name: 'Grp shared' });
    await okCall('create_label', { name: 'Grp slate', project: 'SLATE' });
    await okCall('create_label', { name: 'Grp other', project: 'OTHER' });
    await issue('Grouped A', { labels: ['Grp shared', 'Grp slate'] });
    await issue('Grouped B', { labels: ['Grp other'] }, 'OTHER');
    await issue('Grouped C', {}, 'OTHER');
    await okCall('save_view', { name: 'Grouped by label', filters: { text: 'grouped' }, group_by: 'label' });
    const run = await okCall('run_view', { view: 'Grouped by label' });
    expect(run.groups).toEqual([
      { group: 'Grp shared', count: 1 },
      { group: 'SLATE · Grp slate', count: 1 },
      { group: 'OTHER · Grp other', count: 1 },
      { group: 'No label', count: 1 },
    ]);
    expect(run.issues.map((i: { group: string; title: string }) => [i.group, i.title])).toEqual([
      ['Grp shared', 'Grouped A'],
      ['SLATE · Grp slate', 'Grouped A'],
      ['OTHER · Grp other', 'Grouped B'],
      ['No label', 'Grouped C'],
    ]);
  });

  it('describes the tools it should (get_project views, run_view deleted entries, workspace status ids)', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }>;
    const named = (n: string) => tools.find((t) => t.name === n)!;
    expect(named('run_view').description).toContain('Deleted entries are skipped; a filter whose entries are all deleted matches nothing.');
    expect(named('get_project').description).toContain("only that project's own views");
    expect(named('get_project').description).toContain('list_views');
    const statusesHelp = JSON.stringify(named('save_view').inputSchema);
    expect(statusesHelp).toContain('stores ids per existing project');
    expect(statusesHelp).toContain('status_categories');
  });
});
