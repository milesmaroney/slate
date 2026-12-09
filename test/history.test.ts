import { SELF, createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import type { HistoryPage } from '../shared/insights/history';
import worker from '../worker/index';
import { WorkspaceDO } from '../worker/workspace/do';
import { SEES_ALL, OWNER, ORIGIN, actor, freshWorkspace, post, signIn } from './helpers';

const DAY = 86_400_000;
const agent = { kind: 'agent' as const, id: 'c1', name: 'Claude' };

async function setup() {
  const { stub, info } = freshWorkspace();
  await stub.init(info);
  const projectId = newId();
  const statusIds = DEFAULT_STATUSES.map(() => newId());
  const at = (ms: number, name: string, args: unknown, who = actor) => stub.mutateAt({ mid: newId(), name, args }, who, OWNER, SEES_ALL, ms);
  return { stub, projectId, statusIds, at };
}

describe('WorkspaceDO.issueHistory', () => {
  it('FM-80: returns only issue updates touching tracked fields, cut down, in seq order', async () => {
    const { stub, projectId, statusIds, at } = await setup();
    const now = Date.now();
    expect((await at(now - 10 * DAY, 'project.create', { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds })).ok).toBe(true);
    const issueId = newId();
    await at(now - 9 * DAY, 'issue.create', { id: issueId, projectId, title: 'One' });
    await at(now - 8 * DAY, 'issue.update', { id: issueId, title: 'Renamed' }); // untracked only
    await at(now - 7 * DAY, 'issue.update', { id: issueId, statusId: statusIds[2] }, agent); // In Progress
    await at(now - 6 * DAY, 'comment.create', { id: newId(), issueId, body: 'hi' });
    await at(now - 5 * DAY, 'issue.update', { id: issueId, statusId: statusIds[4] }); // Done
    const page = (await stub.issueHistory({ since: now - 30 * DAY })) as unknown as HistoryPage;
    expect(page.next).toBeNull();
    expect(page.events.map((e) => Object.keys(e.diff).sort())).toEqual([
      ['startedAt', 'statusId'],
      ['completedAt', 'statusId'],
    ]);
    expect(page.events[0]).toMatchObject({ issueId, ts: now - 7 * DAY, actor: { kind: 'agent', name: 'Claude' }, diff: { statusId: [statusIds[1], statusIds[2]], startedAt: [null, now - 7 * DAY] } });
    expect(page.events[0].seq).toBeLessThan(page.events[1].seq);
    expect(page.latestSeq).toBe(await stub.currentSeq());
  });

  it('honours since and after, and pages contiguously', async () => {
    const { stub, projectId, statusIds, at } = await setup();
    const now = Date.now();
    await at(now - 20 * DAY, 'project.create', { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds });
    const ids = [newId(), newId(), newId()];
    for (const [n, id] of ids.entries()) {
      await at(now - 19 * DAY, 'issue.create', { id, projectId, title: `I${n}` });
      await at(now - (15 - n) * DAY, 'issue.update', { id, estimate: n + 1 });
    }
    const all = (await stub.issueHistory({ since: now - 30 * DAY })) as unknown as HistoryPage;
    expect(all.events).toHaveLength(3);
    const recent = (await stub.issueHistory({ since: now - 14 * DAY })) as unknown as HistoryPage;
    expect(recent.events.map((e) => e.diff.estimate)).toEqual([[null, 2], [null, 3]]);
    const first = (await stub.issueHistory({ since: now - 30 * DAY, limit: 2 })) as unknown as HistoryPage;
    expect(first.events).toHaveLength(2);
    expect(first.next).toBe(first.events[1].seq);
    const rest = (await stub.issueHistory({ since: now - 30 * DAY, after: first.next!, limit: 2 })) as unknown as HistoryPage;
    expect(rest.events.map((e) => e.seq)).toEqual([all.events[2].seq]);
    expect(rest.next).toBeNull();
  });

  it('FM-80: never returns purged history (skip rows) or deletes', async () => {
    const { stub, projectId, statusIds, at } = await setup();
    const now = Date.now();
    await at(now - 50 * DAY, 'project.create', { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds });
    const issueId = newId();
    await at(now - 45 * DAY, 'issue.create', { id: issueId, projectId, title: 'Doomed' });
    await at(now - 44 * DAY, 'issue.update', { id: issueId, statusId: statusIds[2] });
    await at(now - 40 * DAY, 'issue.delete', { id: issueId });
    expect(((await stub.issueHistory({ since: now - 60 * DAY })) as unknown as HistoryPage).events).toHaveLength(2);
    await stub.purge(now);
    expect(((await stub.issueHistory({ since: now - 60 * DAY })) as unknown as HistoryPage).events).toEqual([]);
  });
});

describe('GET /api/w/:slug/history', () => {
  it('needs a session and membership, validates since, and clamps it to 365 days', async () => {
    const me = await signIn();
    const ws = me.workspaces[0];
    const get = (q: string, cookie = me.cookie) => SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/history${q}`, { headers: { Cookie: cookie } });
    expect((await SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/history?since=0`)).status).toBe(401);
    expect((await get('?since=0', (await signIn()).cookie)).status).toBe(404);
    expect((await get('')).status).toBe(400);
    expect((await get('?since=abc')).status).toBe(400);
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    const projectId = newId();
    const statusIds = DEFAULT_STATUSES.map(() => newId());
    const now = Date.now();
    await stub.mutateAt({ mid: newId(), name: 'project.create', args: { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds } }, actor, OWNER, SEES_ALL, now - 400 * DAY);
    const issueId = newId();
    await stub.mutateAt({ mid: newId(), name: 'issue.create', args: { id: issueId, projectId, title: 'Old' } }, actor, OWNER, SEES_ALL, now - 399 * DAY);
    await stub.mutateAt({ mid: newId(), name: 'issue.update', args: { id: issueId, estimate: 1 } }, actor, OWNER, SEES_ALL, now - 380 * DAY);
    await stub.mutateAt({ mid: newId(), name: 'issue.update', args: { id: issueId, estimate: 2 } }, actor, OWNER, SEES_ALL, now - 10 * DAY);
    const res = await get('?since=0');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const page = (await res.json()) as HistoryPage;
    expect(page.events.map((e) => e.diff.estimate)).toEqual([[1, 2]]);
  });
});

describe('POST /api/dev/mutate-at', () => {
  it('runs steps back-dated, as the session user or a test agent', async () => {
    const me = await signIn();
    const ws = me.workspaces[0];
    const projectId = newId();
    const statusIds = DEFAULT_STATUSES.map(() => newId());
    const at = Date.now() - 30 * DAY;
    const res = await post('/api/dev/mutate-at', {
      slug: ws.slug,
      steps: [
        { at, mutation: { name: 'project.create', args: { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds } } },
        { at: at + DAY, actor: 'agent', mutation: { name: 'issue.create', args: { id: newId(), projectId, title: 'By agent' } } },
      ],
    }, { Cookie: me.cookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { ok: boolean }[] };
    expect(body.results.map((r) => r.ok)).toEqual([true, true]);
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    const issues = (await stub.snapshot()).rows.issues;
    expect(issues[0].createdAt).toBe(at + DAY);
    const changes = (await stub.activity({ projectId, limit: 10 })) as unknown as { ts: number; actor: { kind: string; name: string } }[];
    expect(changes.some((c) => c.ts === at + DAY && c.actor.kind === 'agent' && c.actor.name === 'Claude Code (e2e)')).toBe(true);
  });

  it('FM-81: 404s in production (resend mode)', async () => {
    const me = await signIn();
    const request = new Request(`${ORIGIN}/api/dev/mutate-at`, {
      method: 'POST',
      headers: { Cookie: me.cookie, Origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ slug: me.workspaces[0].slug, steps: [] }),
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(request, { ...env, EMAIL_MODE: 'resend' }, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(404);
  });

  it('FM-81: WorkspaceDO.mutateAt refuses outside outbox mode and writes nothing', async () => {
    const { stub } = await setup();
    const before = await stub.currentSeq();
    const projectId = newId();
    const statusIds = DEFAULT_STATUSES.map(() => newId());
    const result = await runInDurableObject(stub, (_instance, state) =>
      new WorkspaceDO(state, { ...env, EMAIL_MODE: 'resend' }).mutateAt({ mid: newId(), name: 'project.create', args: { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds } }, actor, OWNER, SEES_ALL, Date.now() - DAY),
    );
    expect(result).toEqual({ ok: false, code: 'not_found', message: 'No such endpoint.' });
    expect(await stub.currentSeq()).toBe(before);
    expect((await stub.snapshot()).rows.projects).toEqual([]);
  });
});
