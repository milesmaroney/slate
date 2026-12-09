import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import { findIssue } from '../shared/queries';
import { ADMIN_ONLY } from '../shared/roles';
import type { HistoryPage } from '../shared/insights/history';
import type { Snapshot } from '../shared/schema';
import { SCHEMA_VERSION } from '../shared/schema-version';
import type { Actor, Change } from '../shared/tx';
import { syncMirror, workspaceStub } from '../worker/directory';
import { openMove, resumeMoves, runMove, type MoveRow } from '../worker/moves';
import { createWorkspace } from '../worker/workspaces';
import { SEES_ALL, ORIGIN, callTool, connectDo, createToken, post, signIn, uniqueEmail } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
type Stub = ReturnType<typeof workspaceStub>;
type Person = Awaited<ReturnType<typeof signIn>>;

const get = (path: string, cookie: string) => SELF.fetch(`${ORIGIN}${path}`, { headers: { Cookie: cookie } });
const snapshotOf = async (stub: Stub) => (await stub.snapshot()) as unknown as Snapshot;
const storeOf = async (stub: Stub) => MemoryStore.fromRows((await snapshotOf(stub)).rows);
const sql = <T>(stub: Stub, query: string, ...params: (string | number)[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query, ...params).toArray() as T[]);
const moveRow = (id: string) => env.DB.prepare('SELECT * FROM projectMoves WHERE id = ?').bind(id).first<MoveRow>();
const userActor = (p: Person): Actor => ({ kind: 'user', id: p.user.id, name: p.user.name });

async function addMember(workspaceId: string, person: Person, role: 'member' | 'admin') {
  await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(workspaceId, person.user.id, role, Date.now()).run();
}

/** Miles owns his personal workspace (the source) and Anytime (the target). */
async function setup() {
  const miles = await signIn(uniqueEmail('miles'));
  const personal = miles.workspaces[0];
  const src = workspaceStub(env, personal.id);
  await src.init({ id: personal.id, name: personal.name, slug: personal.slug });
  const anytime = await createWorkspace(env, miles.user, 'Anytime');
  const dst = workspaceStub(env, anytime.id);
  const me = userActor(miles);
  const run = async (stub: Stub, name: string, args: Record<string, unknown>, at?: number) => {
    const m = { mid: newId(), name, args };
    const r = at === undefined ? await stub.mutate(m, me, 'owner', SEES_ALL) : await stub.mutateAt(m, me, 'owner', SEES_ALL, at);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  };
  const project = async (stub: Stub, key: string) => {
    const id = newId();
    await run(stub, 'project.create', { id, name: key === 'ANY' ? 'Anytime app' : key, key, statusIds: DEFAULT_STATUSES.map(() => newId()) });
    return id;
  };
  const issue = async (stub: Stub, projectId: string, title: string, extra: Record<string, unknown> = {}) => {
    const id = newId();
    await run(stub, 'issue.create', { id, projectId, title, ...extra });
    return id;
  };
  const label = async (stub: Stub, name: string, projectId: string | null = null) => {
    const id = newId();
    await run(stub, 'label.create', { id, name, color: '#8b7bff', projectId });
    return id;
  };
  return { miles, personal, anytime, src, dst, me, run, project, issue, label };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** ANY in the personal workspace, with everything a move has to carry or cut. */
async function seedAny(t: Setup) {
  const { src, dst, run, project, issue, label, personal } = t;
  const any = await project(src, 'ANY');
  const out = await project(src, 'OUT');
  const targetBug = await label(dst, 'Bug');
  const bug = await label(src, 'Bug');
  const idea = await label(src, 'Idea');
  const projectLabel = await label(src, 'Mine', any);
  const milestone = newId();
  await run(src, 'milestone.create', { id: milestone, projectId: any, name: 'Beta' });

  const first = await issue(src, any, 'First');
  const second = await issue(src, any, 'Second', { labelIds: [bug, idea, projectLabel], milestoneId: milestone });
  const trashed = await issue(src, any, 'Trashed');
  await run(src, 'issue.delete', { id: trashed });

  // An upload: the object under the source's prefix, its attachment row, and a back-dated description that shows it.
  const file = newId();
  const url = `/api/w/${personal.slug}/files/${file}`;
  await env.FILES.put(`ws/${personal.id}/${file}`, 'png bytes', { httpMetadata: { contentType: 'image/png' }, customMetadata: { name: 'shot.png' } });
  await run(src, 'attachment.create', { id: file, issueId: first, kind: 'file', title: 'shot.png', url, r2Key: `ws/${personal.id}/${file}`, size: 9, mime: 'image/png' });
  await run(src, 'issue.update', { id: first, description: `Look: ![shot](${url})` }, Date.now() - 3 * DAY);
  const comment = newId();
  await run(src, 'comment.create', { id: comment, issueId: first, body: `Same: ${url}` });

  // Back-dated status history on the second issue.
  const statuses = (await storeOf(src)).find('statuses', { projectId: any });
  const started = statuses.find((s) => s.category === 'started')!;
  const done = statuses.find((s) => s.category === 'completed')!;
  const startedAt = Date.now() - 2 * DAY;
  const doneAt = Date.now() - DAY;
  await run(src, 'issue.update', { id: second, statusId: started.id }, startedAt);
  await run(src, 'issue.update', { id: second, statusId: done.id }, doneAt);

  // What reaches outside: a relation to an outside issue and an outside sub-issue.
  const outside = await issue(src, out, 'Outside');
  const outsideChild = await issue(src, out, 'Outside child', { parentId: first });
  const cross = newId();
  await run(src, 'relation.create', { id: cross, issueId: first, relatedIssueId: outside, kind: 'blocks' });
  const view = newId();
  await run(src, 'view.create', { id: view, name: 'Open', projectId: any, query: { filters: { labelIds: [bug] }, groupBy: 'status', orderBy: 'manual', layout: 'list' } });
  const workspaceView = newId();
  await run(src, 'view.create', { id: workspaceView, name: 'Started anywhere', projectId: null, query: { filters: { statusIds: [started.id] }, groupBy: 'status', orderBy: 'manual', layout: 'list' } });
  return { any, out, targetBug, bug, idea, projectLabel, milestone, first, second, trashed, file, url, comment, outside, outsideChild, cross, view, workspaceView, started, startedAt, doneAt };
}

const moveVia = async (cookie: string, slug: string, projectId: string, targetSlug: string) => {
  const res = await post(`/api/w/${slug}/projects/${projectId}/move`, { targetSlug }, { Cookie: cookie });
  return { status: res.status, body: (await res.json()) as { move: { id: string; step: string; error: string | null }; message?: string } };
};

const startMove = (t: Setup, projectId: string) =>
  openMove(env, { fromWorkspaceId: t.personal.id, toWorkspaceId: t.anytime.id, projectId, key: 'ANY', movedBy: t.miles.user.id });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('moving a project between workspaces', () => {
  it('moves everything, keeps ids, numbers and history, and rewrites upload URLs', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const before = await storeOf(t.src);
    const issuesBefore = before.find('issues', { projectId: a.any });
    const projectBefore = before.get('projects', a.any)!;

    // An upload whose attachment row is gone (FM-56 kept its file) but which a comment still shows.
    const kept = newId();
    await env.FILES.put(`ws/${t.personal.id}/${kept}`, 'kept bytes');
    const keptComment = newId();
    await t.run(t.src, 'comment.create', { id: keptComment, issueId: a.second, body: `![kept](/api/w/${t.personal.slug}/files/${kept})` });
    // A deleted workspace label " bug" the second issue still names: it maps to the target's Bug, like the live one.
    const oldBug = newId();
    await runInDurableObject(t.src, (_i, state) => {
      state.storage.sql.exec("INSERT INTO labels (id, name, color, projectId, createdAt, updatedAt, deletedAt) VALUES (?, ' bug', '#8b7bff', NULL, 0, 0, 1)", oldBug);
      state.storage.sql.exec("UPDATE issues SET labelIds = json_insert(labelIds, '$[#]', ?) WHERE id = ?", oldBug, a.second);
    });

    const { status, body } = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.move).toMatchObject({ step: 'done', error: null });
    expect((await storeOf(t.dst)).get('comments', keptComment)!.body).toBe(`![kept](/api/w/${t.anytime.slug}/files/${kept})`);
    expect(await (await env.FILES.get(`ws/${t.anytime.id}/${kept}`))!.text()).toBe('kept bytes');
    expect(await env.FILES.head(`ws/${t.personal.id}/${kept}`)).toBeNull();

    // The target has the same rows, ids and numbers.
    const target = await storeOf(t.dst);
    expect(target.get('projects', a.any)).toMatchObject({ key: 'ANY', nextNumber: projectBefore.nextNumber });
    expect(target.find('issues', { projectId: a.any }).map((i) => [i.id, i.number]).sort()).toEqual(issuesBefore.map((i) => [i.id, i.number]).sort());
    expect(target.get('issues', a.trashed)!.deletedAt).not.toBeNull();
    expect(target.get('milestones', a.milestone)).toBeTruthy();
    expect(target.get('comments', a.comment)!.body).toBe(`Same: /api/w/${t.anytime.slug}/files/${a.file}`);
    expect(target.get('views', a.view)).toBeTruthy();
    // History moved with its original times and actor.
    const history = (await t.dst.issueHistory({ since: 0 })) as unknown as HistoryPage;
    const moved = history.events.filter((e) => e.issueId === a.second && 'statusId' in e.diff);
    expect(moved.map((e) => e.ts)).toEqual([a.startedAt, a.doneAt]);
    expect(moved[0].actor).toMatchObject({ kind: 'user', name: t.miles.user.name });

    // Upload URLs point at the target, in the rows and in the moved history.
    const newUrl = `/api/w/${t.anytime.slug}/files/${a.file}`;
    expect(target.get('issues', a.first)!.description).toBe(`Look: ![shot](${newUrl})`);
    expect(target.get('attachments', a.file)).toMatchObject({ url: newUrl, r2Key: `ws/${t.anytime.id}/${a.file}` });
    const diffs = await sql<{ diff: string }>(t.dst, "SELECT diff FROM changes WHERE entityType = 'issues' AND entityId = ? AND json_type(diff, '$.description') IS NOT NULL", a.first);
    expect(diffs.some((d) => d.diff.includes(newUrl))).toBe(true);
    expect(diffs.some((d) => d.diff.includes(`/api/w/${t.personal.slug}/`))).toBe(false);

    // Workspace labels: Bug reuses the target's, Idea is copied with its own id.
    expect(target.get('issues', a.second)!.labelIds.sort()).toEqual([a.targetBug, a.idea, a.projectLabel].sort());
    expect(target.get('labels', a.idea)).toMatchObject({ name: 'Idea', projectId: null });
    expect(target.get('labels', a.bug)).toBeUndefined();
    expect(target.get('views', a.view)!.query.filters.labelIds).toEqual([a.targetBug]);
    // Issue types are the target's own (by name).
    const types = new Set(target.find('issueTypes').map((x) => x.id));
    for (const i of target.find('issues', { projectId: a.any })) expect(types.has(i.typeId)).toBe(true);

    // R2: the copy exists; the source object and the bundle are gone.
    expect(await env.FILES.get(`ws/${t.anytime.id}/${a.file}`)).not.toBeNull();
    expect(await env.FILES.head(`ws/${t.personal.id}/${a.file}`)).toBeNull();
    expect(await env.FILES.head(`moves/${body.move.id}.json`)).toBeNull();

    // The source: nothing of the project remains, its history is redacted, and what reached outside is cut.
    const source = await storeOf(t.src);
    expect(source.get('projects', a.any)).toBeUndefined();
    expect(source.find('issues', { projectId: a.any })).toEqual([]);
    expect(source.find('statuses', { projectId: a.any })).toEqual([]);
    expect(source.get('comments', a.comment)).toBeUndefined();
    expect(source.get('attachments', a.file)).toBeUndefined();
    expect(source.get('labels', a.projectLabel)).toBeUndefined();
    expect(source.get('labels', a.bug)).toBeTruthy();
    const ids = [a.any, a.first, a.second, a.trashed, a.comment, a.file, a.milestone, a.view, a.cross];
    const leftovers = await sql<{ n: number }>(t.src, `SELECT COUNT(*) AS n FROM changes WHERE entityId IN (SELECT value FROM json_each(?)) AND op NOT IN ('skip', 'delete')`, JSON.stringify(ids));
    expect(leftovers[0].n).toBe(0);
    expect(source.get('issues', a.outsideChild)!.parentId).toBeNull();
    expect(source.get('relations', a.cross)).toBeUndefined();
    expect(target.get('relations', a.cross)).toBeUndefined();
    expect(source.get('views', a.workspaceView)!.query.filters.statusIds).toEqual([a.started.id]);
    expect(source.find('keyAliases', { alias: 'ANY' })).toMatchObject([{ projectId: a.any, deletedAt: null }]);
  });

  it('FM-117: a failure before the import rolls back', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const put = env.FILES.put.bind(env.FILES);
    vi.spyOn(env.FILES, 'put').mockImplementation(((key: string, ...rest: unknown[]) =>
      key.startsWith('ws/') ? Promise.reject(new Error('R2 is down')) : (put as (...args: unknown[]) => unknown)(key, ...rest)) as typeof env.FILES.put);

    const { status, body } = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(status).toBe(200);
    expect(body.move.step).toBe('failed');
    expect(body.move.error).toBeTruthy();
    vi.restoreAllMocks();

    // Unfrozen: an edit in the project goes through.
    const r = await t.src.mutate({ mid: newId(), name: 'issue.update', args: { id: a.first, title: 'Still here' } }, t.me, 'owner', SEES_ALL);
    expect(r.ok).toBe(true);
    expect((await storeOf(t.dst)).get('projects', a.any)).toBeUndefined();
    expect((await env.FILES.list({ prefix: `ws/${t.anytime.id}/` })).objects).toEqual([]);
    expect(await env.FILES.head(`moves/${body.move.id}.json`)).toBeNull();
    expect(await env.FILES.head(`ws/${t.personal.id}/${a.file}`)).not.toBeNull();
  });

  it('FM-117: a crash after the import resumes forward, and a repeat imports once', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    expect((await runMove(env, move.id, { stopAfter: 'imported' })).step).toBe('imported');
    const count = async (query: string) => (await sql<{ n: number }>(t.dst, query))[0].n;
    const changes = await count('SELECT COUNT(*) AS n FROM changes');
    const issues = await count('SELECT COUNT(*) AS n FROM issues');

    const [one, two] = await Promise.all([runMove(env, move.id), runMove(env, move.id)]);
    expect([one.step, two.step]).toEqual(['done', 'done']);
    expect(await count('SELECT COUNT(*) AS n FROM changes')).toBe(changes);
    expect(await count('SELECT COUNT(*) AS n FROM issues')).toBe(issues);
    expect(await count(`SELECT COUNT(*) AS n FROM projects`)).toBe(1);
    // The import is keyed by the move: asking again returns the first result and writes nothing.
    const again = (await t.dst.importProject(move.id, t.anytime.slug, [])) as { ok: boolean; seq: number };
    expect(again).toMatchObject({ ok: true });
    expect(await count('SELECT COUNT(*) AS n FROM changes')).toBe(changes);
    expect((await storeOf(t.src)).get('projects', a.any)).toBeUndefined();
  });

  it('FM-117: the cron resumes a move left behind', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'copied' });
    // Not yet stale: left alone.
    expect(await resumeMoves(env, Date.now())).toBe(0);
    expect((await moveRow(move.id))!.step).toBe('copied');
    expect(await resumeMoves(env, Date.now() + 11 * 60_000)).toBeGreaterThanOrEqual(1);
    expect((await moveRow(move.id))!.step).toBe('done');
    expect((await storeOf(t.dst)).get('projects', a.any)).toBeTruthy();
  });

  it('FM-117: an import that committed is never rolled back', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'copied' });
    // The import commits, but its answer is lost: the next attempt throws before the step is recorded.
    expect(await t.dst.importProject(move.id, t.anytime.slug, [])).toMatchObject({ ok: true });
    const get = env.WORKSPACE.get.bind(env.WORKSPACE);
    vi.spyOn(env.WORKSPACE, 'get').mockImplementation(((id: DurableObjectId) => {
      const stub = get(id);
      return new Proxy(stub, {
        get: (target, prop) => {
          if (prop === 'importProject') return () => Promise.reject(new Error('connection lost'));
          // The stub's own RPC callers, read from the stub itself (they are bound to it already).
          return Reflect.get(target, prop, target);
        },
      });
    }) as typeof env.WORKSPACE.get);

    const done = await runMove(env, move.id);
    expect(done).toMatchObject({ step: 'done', error: null });
    expect((await storeOf(t.src)).get('projects', a.any)).toBeUndefined();
    expect((await storeOf(t.dst)).get('projects', a.any)).toBeTruthy();
    expect(await env.FILES.head(`ws/${t.anytime.id}/${a.file}`)).not.toBeNull();
  });

  it('refuses an import without the target member list', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'copied' });
    const bad = (t.dst as unknown as { importProject(m: string, s: string, ids?: string[]): Promise<unknown> }).importProject(move.id, t.anytime.slug);
    expect(await bad).toMatchObject({ ok: false, code: 'not_found' });
    expect((await storeOf(t.dst)).get('projects', a.any)).toBeUndefined();
  });

  it('FM-117: a stopped import is refused, and the move rolls back', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'copied' });
    expect(await t.dst.abandonImport(move.id)).toBe('stopped');
    expect(await t.dst.importProject(move.id, t.anytime.slug, [])).toMatchObject({ ok: false, message: 'This move was stopped.' });

    expect(await runMove(env, move.id)).toMatchObject({ step: 'failed' });
    expect((await t.src.mutate({ mid: newId(), name: 'issue.update', args: { id: a.first, title: 'Thawed' } }, t.me, 'owner', SEES_ALL)).ok).toBe(true);
    expect((await storeOf(t.dst)).get('projects', a.any)).toBeUndefined();
    expect((await env.FILES.list({ prefix: `ws/${t.anytime.id}/` })).objects).toEqual([]);
  });

  it("FM-117: a file id the target already has is never overwritten or deleted", async () => {
    const t = await setup();
    const a = await seedAny(t);
    await env.FILES.put(`ws/${t.anytime.id}/${a.file}`, 'theirs');
    const { body } = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(body.move).toMatchObject({ step: 'failed', error: "Anytime already has a file with the same id as one of this project's. Nothing was moved." });
    expect(await (await env.FILES.get(`ws/${t.anytime.id}/${a.file}`))!.text()).toBe('theirs');
    expect((await storeOf(t.src)).get('projects', a.any)).toBeTruthy();
    expect((await t.src.mutate({ mid: newId(), name: 'issue.update', args: { id: a.first, title: 'Thawed' } }, t.me, 'owner', SEES_ALL)).ok).toBe(true);

    // An attachment row with that id in the target refuses it too.
    const u = await setup();
    const b = await seedAny(u);
    const there = await u.project(u.dst, 'THERE');
    const issue = await u.issue(u.dst, there, 'Theirs');
    await u.run(u.dst, 'attachment.create', { id: b.file, issueId: issue, kind: 'link', title: 'Same id', url: 'https://example.com' });
    expect((await moveVia(u.miles.cookie, u.personal.slug, b.any, u.anytime.slug)).body.move.step).toBe('failed');
    expect((await env.FILES.list({ prefix: `ws/${u.anytime.id}/` })).objects).toEqual([]);
  });

  it('refuses a key the target uses as an alias, and moves a project back home (Review Focus)', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const renamed = await t.project(t.dst, 'ANY');
    await t.run(t.dst, 'project.update', { id: renamed, key: 'ANYX', aliasId: newId() });

    const refused = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(refused.body.move).toMatchObject({ step: 'failed', error: 'Anytime already uses the key ANY.' });
    expect((await t.src.mutate({ mid: newId(), name: 'issue.update', args: { id: a.first, title: 'Edit after' } }, t.me, 'owner', SEES_ALL)).ok).toBe(true);
    expect((await storeOf(t.dst)).find('issues', { projectId: a.any })).toEqual([]);
    expect((await env.FILES.list({ prefix: `ws/${t.anytime.id}/` })).objects).toEqual([]);

    // Home and back.
    const u = await setup();
    const b = await seedAny(u);
    expect((await moveVia(u.miles.cookie, u.personal.slug, b.any, u.anytime.slug)).body.move.step).toBe('done');
    const back = await moveVia(u.miles.cookie, u.anytime.slug, b.any, u.personal.slug);
    expect(back.body.move, JSON.stringify(back.body)).toMatchObject({ step: 'done', error: null });
    const home = await storeOf(u.src);
    expect(home.find('keyAliases', { projectId: b.any }).every((x) => x.deletedAt !== null)).toBe(true);
    expect(findIssue(home, 'ANY-1')?.id).toBe(b.first);
    expect(home.get('issues', b.second)!.labelIds.sort()).toEqual([b.bug, b.idea, b.projectLabel].sort());
    expect(home.get('attachments', b.file)!.url).toBe(`/api/w/${u.personal.slug}/files/${b.file}`);
    expect(await env.FILES.head(`ws/${u.personal.id}/${b.file}`)).not.toBeNull();
    // Anytime keeps the key reserved now.
    expect((await storeOf(u.dst)).find('keyAliases', { alias: 'ANY' })).toMatchObject([{ projectId: b.any, deletedAt: null }]);
  });

  it('FM-118: edits to a frozen project are refused, others go through', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'exported' });
    const socket = await connectDo(t.src, { actor: t.me, role: 'owner', checkedAt: Date.now() });
    socket.send({ t: 'hello', seq: await t.src.currentSeq(), schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');

    const edit = { t: 'mutate', mid: newId(), name: 'issue.update', args: { id: a.first, title: 'During the move' } };
    socket.send(edit);
    expect(await socket.next('reject')).toMatchObject({ mid: edit.mid, code: 'conflict', message: 'This project is being moved.' });
    const into = await t.src.mutate({ mid: newId(), name: 'issue.move', args: { id: a.outside, projectId: a.any, aliasId: newId() } }, t.me, 'owner', SEES_ALL);
    expect(into).toMatchObject({ ok: false, code: 'conflict', message: 'This project is being moved.' });
    const comment = await t.src.mutate({ mid: newId(), name: 'comment.create', args: { id: newId(), issueId: a.second, body: 'hi' } }, t.me, 'owner', SEES_ALL);
    expect(comment).toMatchObject({ ok: false, code: 'conflict' });
    const elsewhere = { t: 'mutate', mid: newId(), name: 'issue.update', args: { id: a.outside, title: 'Elsewhere' } };
    socket.send(elsewhere);
    expect(await socket.next('ack')).toMatchObject({ mid: elsewhere.mid });
    socket.close();
  });

  it('the purge skips a frozen project (FM-118)', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const gone = await t.issue(t.src, a.out, 'Gone elsewhere');
    const toGone = newId();
    await t.run(t.src, 'relation.create', { id: toGone, issueId: a.second, relatedIssueId: gone, kind: 'related' });
    await t.run(t.src, 'issue.delete', { id: gone });
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'exported' });

    await t.src.purge(Date.now() + 31 * DAY);
    const s = await storeOf(t.src);
    expect(s.get('issues', a.trashed)).toBeTruthy();
    expect(s.get('issues', gone)).toBeUndefined();
    // A relation from the frozen project to a purged issue goes with that issue; it isn't in the bundle.
    expect(s.get('relations', toGone)).toBeUndefined();
    // And the move still completes with the trashed issue.
    expect((await runMove(env, move.id)).step).toBe('done');
    expect((await storeOf(t.dst)).get('issues', a.trashed)).toBeTruthy();
  });

  it('FM-118: after the move, a queued edit is not_found', async () => {
    const t = await setup();
    const a = await seedAny(t);
    expect((await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug)).body.move.step).toBe('done');
    const r = await t.src.mutate({ mid: newId(), name: 'issue.update', args: { id: a.first, title: 'Offline edit' } }, t.me, 'owner', SEES_ALL);
    expect(r).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('FM-118: open tabs end consistent', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const open = async (stub: Stub) => {
      const socket = await connectDo(stub, { actor: t.me, role: 'owner', checkedAt: Date.now() });
      socket.send({ t: 'hello', seq: await stub.currentSeq(), schemaVersion: SCHEMA_VERSION });
      await socket.next('ready');
      return socket;
    };
    const sourceTab = await open(t.src);
    const targetTab = await open(t.dst);
    const fence = await t.dst.currentSeq();

    expect((await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug)).body.move.step).toBe('done');

    const deletes: Change[] = [];
    for (let i = 0; i < 5 && !deletes.some((c) => c.entityType === 'projects'); i++) {
      const frame = await sourceTab.next('changes');
      deletes.push(...frame.changes.filter((c) => c.op === 'delete'));
    }
    expect(deletes.some((c) => c.entityType === 'projects' && c.entityId === a.any)).toBe(true);
    expect(deletes.some((c) => c.entityType === 'issues' && c.entityId === a.first)).toBe(true);
    expect(await targetTab.next('reset')).toEqual({ t: 'reset', reason: 'import' });

    // A tab that was offline through the import says hello from before it: it refetches.
    const late = await connectDo(t.dst, { actor: t.me, role: 'owner', checkedAt: Date.now() });
    late.send({ t: 'hello', seq: fence, schemaVersion: SCHEMA_VERSION });
    expect(await late.next('reset')).toEqual({ t: 'reset', reason: 'import' });
    // One with the snapshot taken after the import is current.
    const fresh = await connectDo(t.dst, { actor: t.me, role: 'owner', checkedAt: Date.now() });
    fresh.send({ t: 'hello', seq: (await snapshotOf(t.dst)).seq, schemaVersion: SCHEMA_VERSION });
    await fresh.next('ready');
    for (const s of [sourceTab, targetTab, late, fresh]) s.close();
  });

  it('FM-119: forwards name the target only to its members', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const dana = await signIn(uniqueEmail('dana'));
    await addMember(t.personal.id, dana, 'member');
    expect((await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug)).body.move.step).toBe('done');

    let res = await get(`/api/w/${t.personal.slug}/moved?key=ANY`, t.miles.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slug: t.anytime.slug });
    res = await get(`/api/w/${t.personal.slug}/moved?key=any`, dana.cookie);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ moved: true });
    expect(text).not.toContain(t.anytime.slug);
    expect(text).not.toContain('Anytime');
    expect((await get(`/api/w/${t.personal.slug}/moved?key=OUT`, t.miles.cookie)).status).toBe(404);

    const milesToken = await createToken(t.miles.cookie, t.personal.slug);
    const forMiles = await callTool(milesToken, 'get_issue', { issue: 'ANY-1' });
    expect(forMiles.isError).toBe(true);
    expect(forMiles.content[0].text).toBe('ANY-1 moved to the Anytime workspace. Connect Slate to that workspace to work on it.');
    const danaToken = await createToken(dana.cookie, t.personal.slug);
    const forDana = await callTool(danaToken, 'get_issue', { issue: 'any-1' });
    expect(forDana.content[0].text).toBe('ANY-1 moved to another workspace.');
    const project = await callTool(danaToken, 'get_project', { project: 'ANY' });
    expect(project.content[0].text).toBe('ANY moved to another workspace.');
  });

  it('FM-122: only the source owner moves out, only into workspaces they administer', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const dana = await signIn(uniqueEmail('dana'));
    await addMember(t.personal.id, dana, 'admin');
    const danas = await createWorkspace(env, dana.user, 'Dana team');

    let r = await moveVia(dana.cookie, t.personal.slug, a.any, danas.slug);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ message: 'Only the workspace owner can do that.' });
    await addMember(danas.id, t.miles, 'member');
    r = await moveVia(t.miles.cookie, t.personal.slug, a.any, danas.slug);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ message: ADMIN_ONLY });
    r = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.personal.slug);
    expect(r.status).toBe(400);
    expect((await storeOf(t.src)).get('projects', a.any)).toBeTruthy();

    const ops = await createWorkspace(env, dana.user, 'Ops');
    await addMember(ops.id, t.miles, 'admin');
    const res = await get(`/api/w/${t.personal.slug}/projects/${a.any}/move-preview`, t.miles.cookie);
    expect(res.status).toBe(200);
    const preview = (await res.json()) as { preview: Record<string, unknown>; targets: { slug: string; name: string }[] };
    expect(preview.targets.map((x) => x.slug).sort()).toEqual([t.anytime.slug, ops.slug].sort());
    expect(preview.preview).toMatchObject({
      name: 'Anytime app',
      key: 'ANY',
      counts: { issues: 3, comments: 1, attachments: 1, milestones: 1, labels: 3, views: 1 },
      cut: { relations: 1, subIssues: 1, workspaceViews: 1 },
      outsideLinks: 0,
    });
  });

  it("FM-119, FM-122: an open move is resumed only from its own workspace, toward its own target", async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'exported' });
    // Another owner who knows the project id can't drive (or read) Miles's move from their own workspace.
    const eve = await signIn(uniqueEmail('eve'));
    const eves = await createWorkspace(env, eve.user, 'Eve team');
    let r = await moveVia(eve.cookie, eve.workspaces[0].slug, a.any, eves.slug);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain('Anytime');
    // Miles can't redirect it to another target.
    const ops = await createWorkspace(env, t.miles.user, 'Ops');
    r = await moveVia(t.miles.cookie, t.personal.slug, a.any, ops.slug);
    expect(r.status).toBe(409);
    expect((await moveRow(move.id))!.step).toBe('exported');
  });

  it('FM-122: only the source owner sees the move preview', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const dana = await signIn(uniqueEmail('dana'));
    await addMember(t.personal.id, dana, 'admin');
    const res = await get(`/api/w/${t.personal.slug}/projects/${a.any}/move-preview`, dana.cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden', message: 'Only the workspace owner can do that.' });
  });

  it('FM-121: a workspace that is being deleted is neither a source nor a target', async () => {
    const t = await setup();
    const a = await seedAny(t);
    expect(await t.dst.beginDelete()).toEqual({ ok: true });
    let r = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ message: 'This workspace was deleted.' });
    // The source, too: an empty team workspace that is deleting moves nothing out.
    const scratch = await createWorkspace(env, t.miles.user, 'Scratch');
    expect(await workspaceStub(env, scratch.id).beginDelete()).toEqual({ ok: true });
    const ops = await createWorkspace(env, t.miles.user, 'Ops');
    r = await moveVia(t.miles.cookie, scratch.slug, a.any, ops.slug);
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ message: 'This workspace was deleted.' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM projectMoves WHERE projectId = ?').bind(a.any).first<{ n: number }>()).toEqual({ n: 0 });
    expect((await storeOf(t.src)).get('projects', a.any)).toBeTruthy();
  });

  it('FM-121: a move whose row is deleted under it (a workspace delete) stops cleanly', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'copied' });
    // The target is marked deleting, so the import is refused and the move rolls back; the delete's D1 batch then
    // removes the failed row before the rollback reads it back.
    expect(await t.dst.beginDelete()).toEqual({ ok: true });
    const real = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation((query: string) => {
      const stmt = real(query);
      if (!query.startsWith("UPDATE projectMoves SET step = 'failed'")) return stmt;
      return {
        bind: (...args: unknown[]) => ({
          run: async () => {
            const res = await stmt.bind(...args).run();
            await real('DELETE FROM projectMoves WHERE id = ?').bind(move.id).run();
            return res;
          },
        }),
      } as unknown as D1PreparedStatement;
    });
    expect(await runMove(env, move.id)).toBeNull();
    vi.restoreAllMocks();
    // The rollback finished: the source is thawed and keeps the project.
    expect((await storeOf(t.src)).get('projects', a.any)).toBeTruthy();
    expect(await sql(t.src, "SELECT key FROM meta WHERE key LIKE 'freeze:%'")).toEqual([]);
    // A move with no row at all is nothing to run.
    expect(await runMove(env, newId())).toBeNull();
  });

  it('one open move per project', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'exported' });
    expect((await startMove(t, a.any)).id).toBe(move.id);
    const again = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(again.body.move).toMatchObject({ id: move.id, step: 'done' });
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM projectMoves WHERE projectId = ?').bind(a.any).first<{ n: number }>();
    expect(rows!.n).toBe(1);
    expect((await get(`/api/moves/${move.id}`, t.miles.cookie)).status).toBe(200);
  });
});

describe('moving a restricted project (SLATE-93, FM-139)', () => {
  /**
   * ANY is restricted in Miles's personal workspace, with Dillon, Frank and Carol added. Dillon and Frank are members
   * of Anytime, Carol isn't. Erin is a member of both workspaces but was never added to ANY.
   */
  async function restricted() {
    const t = await setup();
    const a = await seedAny(t);
    const [dillon, frank, carol, erin] = await Promise.all(['dillon', 'frank', 'carol', 'erin'].map((n) => signIn(uniqueEmail(n))));
    for (const p of [dillon, frank, carol, erin]) await addMember(t.personal.id, p, 'member');
    for (const p of [dillon, frank, erin]) await addMember(t.anytime.id, p, 'member');
    await syncMirror(env, t.personal.id);
    await syncMirror(env, t.anytime.id);
    await t.run(t.src, 'project.setVisibility', { id: a.any, visibility: 'restricted' });
    for (const p of [dillon, frank, carol]) await t.run(t.src, 'project.addMember', { projectId: a.any, userId: p.user.id });
    return { t, a, dillon, frank, carol, erin };
  }

  it('the preview counts the people who lose access in the chosen target', async () => {
    const { t, a } = await restricted();
    const ops = await createWorkspace(env, t.miles.user, 'Ops');
    let res = await get(`/api/w/${t.personal.slug}/projects/${a.any}/move-preview?target=${t.anytime.slug}`, t.miles.cookie);
    expect(res.status).toBe(200);
    let body = (await res.json()) as { preview: { accessLost: number }; target: string };
    expect(body.target).toBe(t.anytime.slug);
    expect(body.preview.accessLost).toBe(1);
    // Nobody added to ANY is in Ops.
    res = await get(`/api/w/${t.personal.slug}/projects/${a.any}/move-preview?target=${ops.slug}`, t.miles.cookie);
    body = (await res.json()) as { preview: { accessLost: number }; target: string };
    expect(body).toMatchObject({ target: ops.slug, preview: { accessLost: 3 } });
  });

  it('keeps visibility and only the target members it can keep; records who could see it', async () => {
    const { t, a, dillon, frank, carol } = await restricted();
    const { status, body } = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.move.step).toBe('done');
    const row = (await moveRow(body.move.id)) as MoveRow & { sourceAccess: string | null };
    expect((JSON.parse(row.sourceAccess!) as string[]).sort()).toEqual([dillon, frank, carol].map((p) => p.user.id).sort());

    const target = await storeOf(t.dst);
    expect(target.get('projects', a.any)!.visibility).toBe('restricted');
    expect(target.find('projectMembers', { projectId: a.any }).map((m) => m.userId).sort()).toEqual([dillon.user.id, frank.user.id].sort());
    // Carol's row and its history stayed behind (and were removed with the project).
    const carolRow = `${a.any}:${carol.user.id}`;
    expect(await sql(t.dst, 'SELECT 1 FROM changes WHERE entityId = ?', carolRow)).toEqual([]);
    expect((await sql(t.dst, 'SELECT 1 FROM changes WHERE entityId = ?', `${a.any}:${dillon.user.id}`)).length).toBeGreaterThan(0);
    expect((await storeOf(t.src)).find('projectMembers', { projectId: a.any })).toEqual([]);
  });

  it('forwarding never reveals the project to someone who could not see it', async () => {
    const { t, a, dillon, frank, carol, erin } = await restricted();
    expect((await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug)).body.move.step).toBe('done');
    // In Anytime, Frank is taken off ANY.
    await t.run(t.dst, 'project.removeMember', { projectId: a.any, userId: frank.user.id });

    const moved = (p: Person, key = 'ANY') => get(`/api/w/${t.personal.slug}/moved?key=${key}`, p.cookie);
    const nothing = await (await moved(erin, 'NOPE')).text();
    // Erin never saw ANY: the same 404 as a key that never moved.
    let res = await moved(erin);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(nothing);
    // Carol saw it, but isn't in Anytime; Frank is in Anytime but not in ANY there.
    for (const p of [carol, frank]) {
      res = await moved(p);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ moved: true });
    }
    for (const p of [dillon, t.miles]) {
      res = await moved(p);
      expect(await res.json()).toEqual({ slug: t.anytime.slug });
    }

    // MCP: the same rule. Erin's answer is the one for a key that never existed.
    const erinToken = await createToken(erin.cookie, t.personal.slug);
    const never = await callTool(erinToken, 'get_issue', { issue: 'NOPE-1' });
    const forErin = await callTool(erinToken, 'get_issue', { issue: 'ANY-1' });
    expect(forErin.isError).toBe(true);
    expect(forErin.content[0].text).toBe(never.content[0].text.replaceAll('NOPE', 'ANY'));
    expect(forErin.content[0].text).not.toContain('moved');
    const frankToken = await createToken(frank.cookie, t.personal.slug);
    expect((await callTool(frankToken, 'get_issue', { issue: 'ANY-1' })).content[0].text).toBe('ANY-1 moved to another workspace.');
    const dillonToken = await createToken(dillon.cookie, t.personal.slug);
    expect((await callTool(dillonToken, 'get_issue', { issue: 'ANY-1' })).content[0].text).toBe('ANY-1 moved to the Anytime workspace. Connect Slate to that workspace to work on it.');
  });

  it('a project moved out and back, then restricted, is not forwarded to someone who cannot see it', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const erin = await signIn(uniqueEmail('erin'));
    await addMember(t.personal.id, erin, 'member');
    await addMember(t.anytime.id, erin, 'member');
    await syncMirror(env, t.personal.id);
    await syncMirror(env, t.anytime.id);
    expect((await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug)).body.move.step).toBe('done');
    expect((await moveVia(t.miles.cookie, t.anytime.slug, a.any, t.personal.slug)).body.move.step).toBe('done');
    await t.run(t.src, 'project.setVisibility', { id: a.any, visibility: 'restricted' });

    // ANY is live in the source again: the old A to B move says nothing about it.
    expect(await t.src.keyIsLive('ANY')).toBe(true);
    const nothing = await (await get(`/api/w/${t.personal.slug}/moved?key=NOPE`, erin.cookie)).text();
    const res = await get(`/api/w/${t.personal.slug}/moved?key=ANY`, erin.cookie);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(nothing);
    const token = await createToken(erin.cookie, t.personal.slug);
    const never = await callTool(token, 'get_issue', { issue: 'NOPE-1' });
    const hidden = await callTool(token, 'get_issue', { issue: 'ANY-1' });
    expect(hidden.content[0].text).toBe(never.content[0].text.replaceAll('NOPE', 'ANY'));
    expect(hidden.content[0].text).not.toContain('moved');
    // A key that only a tombstone holds (the project is gone from here) is not live.
    expect(await t.dst.keyIsLive('ANY')).toBe(false);
    expect(await t.src.keyIsLive('OUT')).toBe(true);
    expect(await t.src.keyIsLive('NOPE')).toBe(false);
  });

  it('an admin of the source could always see it', async () => {
    const { t, a } = await restricted();
    const gail = await signIn(uniqueEmail('gail'));
    await addMember(t.personal.id, gail, 'admin');
    await addMember(t.anytime.id, gail, 'member');
    await syncMirror(env, t.anytime.id);
    expect((await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug)).body.move.step).toBe('done');
    // Not added to ANY in Anytime, where she is a member: she learns it moved, not where.
    expect(await (await get(`/api/w/${t.personal.slug}/moved?key=ANY`, gail.cookie)).json()).toEqual({ moved: true });
  });

  it('an open project records no source access and forwards as before', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const res = await moveVia(t.miles.cookie, t.personal.slug, a.any, t.anytime.slug);
    expect(((await moveRow(res.body.move.id)) as MoveRow & { sourceAccess: string | null }).sourceAccess).toBeNull();
    const preview = await get(`/api/w/${t.personal.slug}/projects/${a.out}/move-preview`, t.miles.cookie);
    expect(((await preview.json()) as { preview: { accessLost: number } }).preview.accessLost).toBe(0);
  });

  it('a bundle exported before project access imports as open', async () => {
    const t = await setup();
    const a = await seedAny(t);
    const move = await startMove(t, a.any);
    await runMove(env, move.id, { stopAfter: 'copied' });
    const bundle = (await (await env.FILES.get(`moves/${move.id}.json`))!.json()) as { rows: Record<string, Record<string, unknown>[]> };
    delete bundle.rows.projectMembers;
    for (const p of bundle.rows.projects) delete p.visibility;
    await env.FILES.put(`moves/${move.id}.json`, JSON.stringify(bundle));
    expect((await runMove(env, move.id))!.step).toBe('done');
    expect((await storeOf(t.dst)).get('projects', a.any)!.visibility).toBe('open');
  });
});
