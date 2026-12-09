import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { ACTIVITY_MAX_DAYS, HOUR_MS, type ActivityHour } from '../shared/insights/activity';
import { DAY_MS } from '../shared/insights/history';
import type { Actor } from '../shared/tx';
import { SEES_ALL, OWNER, ORIGIN, actor, freshWorkspace, signIn } from './helpers';

const agent: Actor = { kind: 'agent', id: 'c1', name: 'Claude' };
const github: Actor = { kind: 'github', id: 'gh', name: 'GitHub' };
const STATUSES = DEFAULT_STATUSES.length;

type Counts = { hours: ActivityHour[]; latestSeq: number };

async function setup() {
  const { stub, info } = freshWorkspace();
  await stub.init(info);
  const statusIds = () => DEFAULT_STATUSES.map(() => newId());
  const at = async (ms: number, name: string, args: unknown, who: Actor = actor) => {
    const r = await stub.mutateAt({ mid: newId(), name, args }, who, OWNER, SEES_ALL, ms);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  };
  const counts = async (since: number) => (await stub.activityCounts({ since })) as unknown as Counts;
  return { stub, statusIds, at, counts };
}

const sorted = (hours: ActivityHour[]) =>
  [...hours].sort((a, b) => a.hour - b.hour || a.kind.localeCompare(b.kind) || String(a.projectId).localeCompare(String(b.projectId)));

describe('WorkspaceDO.activityCounts', () => {
  it('FM-90: counts changes per UTC hour, split people or automation, per project of the entity', async () => {
    const { stub, statusIds, at, counts } = await setup();
    const base = Math.floor((Date.now() - 3 * DAY_MS) / HOUR_MS) * HOUR_MS; // an hour boundary, 3 days ago
    const hourAt = (h: number) => base + h * HOUR_MS;
    const hourNo = (h: number) => hourAt(h) / HOUR_MS;
    const [p1, p2, i1, i2] = [newId(), newId(), newId(), newId()];

    await at(hourAt(0) + 5 * 60_000, 'project.create', { id: p1, name: 'Orbit', key: 'ORBIT', statusIds: statusIds() });
    await at(hourAt(1) + HOUR_MS - 1, 'project.create', { id: p2, name: 'Pulse', key: 'PULSE', statusIds: statusIds() }); // last ms of hour 1
    await at(hourAt(2), 'issue.create', { id: i1, projectId: p1, title: 'One' }); // first ms of hour 2
    await at(hourAt(3), 'issue.create', { id: i2, projectId: p1, title: 'Two' }, agent);
    await at(hourAt(4), 'comment.create', { id: newId(), issueId: i1, body: 'hi' });
    await at(hourAt(5), 'relation.create', { id: newId(), issueId: i1, relatedIssueId: i2, kind: 'blocks' }, github);
    await at(hourAt(6), 'milestone.create', { id: newId(), projectId: p1, name: 'Beta' });
    await at(hourAt(7), 'attachment.create', { id: newId(), issueId: i1, kind: 'link', title: 'PR', url: 'https://example.com/pr/1' }, agent);
    await at(hourAt(8), 'inbox.markRead', { issueIds: [i1], seqs: [0] }); // FM-90: private bookkeeping, never counted
    await at(hourAt(9), 'issue.move', { id: i2, projectId: p2, aliasId: newId() });

    const { hours, latestSeq } = await counts(base - HOUR_MS);
    expect(latestSeq).toBe(await stub.currentSeq());
    for (const h of hours) {
      expect(Number.isInteger(h.hour)).toBe(true);
      expect(typeof h.count).toBe('number');
    }
    // project.create writes the project and its statuses; the statuses belong to the project.
    expect(sorted(hours)).toEqual(
      sorted([
        { hour: hourNo(0), kind: 'people', projectId: p1, count: 1 + STATUSES },
        { hour: hourNo(1), kind: 'people', projectId: p2, count: 1 + STATUSES },
        { hour: hourNo(2), kind: 'people', projectId: p1, count: 1 }, // the issue; its project's number counter is not a change
        { hour: hourNo(3), kind: 'automation', projectId: p2, count: 1 }, // the issue, which has since moved to p2
        { hour: hourNo(4), kind: 'people', projectId: p1, count: 1 }, // comment -> its issue's project
        { hour: hourNo(5), kind: 'automation', projectId: p1, count: 1 }, // relation (GitHub) -> its issue's project
        { hour: hourNo(6), kind: 'people', projectId: p1, count: 1 }, // milestone -> its project
        { hour: hourNo(7), kind: 'automation', projectId: p1, count: 1 }, // attachment -> its issue's project
        // hour 8: the inbox marker, nothing
        { hour: hourNo(9), kind: 'people', projectId: p2, count: 1 }, // the move: the issue (now in p2); the alias row and p2's counter are not counted
      ]),
    );
    // FM-90: nothing the system did at init counts, and the init hour is in the future of `base`.
    expect(hours.every((h) => h.hour * HOUR_MS <= hourAt(9))).toBe(true);
  });

  it('FM-90: the agent seeding at workspace init is system activity, not counted', async () => {
    const { counts } = await setup();
    const { hours } = await counts(Date.now() - HOUR_MS * 2);
    expect(hours).toEqual([]);
  });

  it('FM-90: purged history (skip rows) and the purge itself are not counted', async () => {
    const { stub, statusIds, at, counts } = await setup();
    const now = Date.now();
    const [projectId, issueId] = [newId(), newId()];
    await at(now - 50 * DAY_MS, 'project.create', { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds: statusIds() });
    await at(now - 45 * DAY_MS, 'issue.create', { id: issueId, projectId, title: 'Doomed' });
    await at(now - 44 * DAY_MS, 'issue.update', { id: issueId, estimate: 3 });
    await at(now - 40 * DAY_MS, 'issue.delete', { id: issueId });
    const total = (hours: ActivityHour[]) => hours.reduce((n, h) => n + h.count, 0);
    expect(total((await counts(now - 60 * DAY_MS)).hours)).toBe(1 + STATUSES + 3); // project and statuses, issue create, update, delete
    await stub.purge(now);
    // The issue's own rows are redacted to skip and the purge's deletes are the system's: only the project remains.
    const after = (await counts(now - 60 * DAY_MS)).hours;
    expect(sorted(after)).toEqual([{ hour: Math.floor((now - 50 * DAY_MS) / HOUR_MS), kind: 'people', projectId, count: 1 + STATUSES }]);
  });

  it("does not count a project's number counter, but counts a real project edit", async () => {
    const { statusIds, at, counts } = await setup();
    const base = Math.floor((Date.now() - 5 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const projectId = newId();
    await at(base, 'project.create', { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds: statusIds() });
    await at(base + HOUR_MS, 'issue.create', { id: newId(), projectId, title: 'One' }); // issue + counter update
    await at(base + 2 * HOUR_MS, 'project.update', { id: projectId, name: 'Orbit 2' });
    expect(sorted((await counts(base)).hours)).toEqual([
      { hour: base / HOUR_MS, kind: 'people', projectId, count: 1 + STATUSES },
      { hour: base / HOUR_MS + 1, kind: 'people', projectId, count: 1 },
      { hour: base / HOUR_MS + 2, kind: 'people', projectId, count: 1 },
    ]);
  });

  it("FM-90: a project's labels and views count in that project; workspace ones in none", async () => {
    const { statusIds, at, counts } = await setup();
    const base = Math.floor((Date.now() - 4 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const projectId = newId();
    await at(base, 'project.create', { id: projectId, name: 'Orbit', key: 'ORBIT', statusIds: statusIds() });
    await at(base + HOUR_MS, 'label.create', { id: newId(), name: 'Bug', color: '#ff5d5d', projectId });
    await at(base + HOUR_MS, 'view.create', { id: newId(), name: 'Mine', projectId, query: {} }, agent);
    await at(base + 2 * HOUR_MS, 'label.create', { id: newId(), name: 'Everywhere', color: '#8b7bff', projectId: null });
    await at(base + 2 * HOUR_MS, 'view.create', { id: newId(), name: 'All', projectId: null, query: {} });
    expect(sorted((await counts(base)).hours)).toEqual(
      sorted([
        { hour: base / HOUR_MS, kind: 'people', projectId, count: 1 + STATUSES },
        { hour: base / HOUR_MS + 1, kind: 'people', projectId, count: 1 }, // the project's label
        { hour: base / HOUR_MS + 1, kind: 'automation', projectId, count: 1 }, // the project's view, by the agent
        { hour: base / HOUR_MS + 2, kind: 'people', projectId: null, count: 2 }, // the workspace label and view
      ]),
    );
  });

  it('counts a change at since and not one a millisecond before', async () => {
    const { statusIds, at, counts } = await setup();
    const since = Math.floor((Date.now() - 20 * DAY_MS) / HOUR_MS) * HOUR_MS + 1234;
    const [p1, p2] = [newId(), newId()];
    await at(since - 1, 'project.create', { id: p1, name: 'Old', key: 'OLD', statusIds: statusIds() });
    await at(since, 'project.create', { id: p2, name: 'New', key: 'NEW', statusIds: statusIds() });
    expect(sorted((await counts(since)).hours)).toEqual([{ hour: Math.floor(since / HOUR_MS), kind: 'people', projectId: p2, count: 1 + STATUSES }]);
  });
});

describe('GET /api/w/:slug/activity-counts', () => {
  it('needs a session and membership, validates since, clamps it to 260 days, and never caches', async () => {
    const me = await signIn();
    const ws = me.workspaces[0];
    const get = (q: string, cookie = me.cookie) => SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/activity-counts${q}`, { headers: { Cookie: cookie } });
    expect((await SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/activity-counts?since=0`)).status).toBe(401);
    const stranger = await signIn();
    expect((await get('?since=0', stranger.cookie)).status).toBe(404);
    for (const bad of ['', '?since=', '?since=abc', '?since=-1', '?since=1.5', '?since=1e3', '?since=0x10', '?since=99999999999999999999']) {
      const res = await get(bad);
      expect(res.status, bad).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid');
    }

    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    const now = Date.now();
    const [old, recent] = [newId(), newId()];
    const statusIds = DEFAULT_STATUSES.map(() => newId());
    await stub.mutateAt({ mid: newId(), name: 'project.create', args: { id: old, name: 'Old', key: 'OLD', statusIds } }, actor, OWNER, SEES_ALL, now - 300 * DAY_MS);
    await stub.mutateAt({ mid: newId(), name: 'project.create', args: { id: recent, name: 'Recent', key: 'RECENT', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, agent, OWNER, SEES_ALL, now - 10 * DAY_MS);

    const res = await get('?since=0');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = (await res.json()) as Counts;
    expect(body.hours).toEqual([{ hour: Math.floor((now - 10 * DAY_MS) / HOUR_MS), kind: 'automation', projectId: recent, count: 1 + STATUSES }]);
    expect(body.latestSeq).toBe(await stub.currentSeq());
    expect(now - 300 * DAY_MS).toBeLessThan(now - ACTIVITY_MAX_DAYS * DAY_MS);

    // A later since narrows the window.
    const narrow = (await (await get(`?since=${now - 5 * DAY_MS}`)).json()) as Counts;
    expect(narrow.hours).toEqual([]);
  });

  it("never returns another workspace's activity", async () => {
    const a = await signIn();
    const b = await signIn();
    const stubA = env.WORKSPACE.get(env.WORKSPACE.idFromName(a.workspaces[0].id));
    await stubA.mutateAt({ mid: newId(), name: 'project.create', args: { id: newId(), name: 'A', key: 'AAA', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, actor, OWNER, SEES_ALL, Date.now() - DAY_MS);
    const res = await SELF.fetch(`${ORIGIN}/api/w/${b.workspaces[0].slug}/activity-counts?since=0`, { headers: { Cookie: b.cookie } });
    expect(((await res.json()) as Counts).hours).toEqual([]);
  });
});
