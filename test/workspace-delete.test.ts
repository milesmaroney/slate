import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { SCHEMA_VERSION } from '../shared/schema-version';
import { syncMirror, workspaceStub } from '../worker/directory';
import { createWorkspace } from '../worker/workspaces';
import type { WorkspaceDO } from '../worker/workspace/do';
import { SEES_ALL, ORIGIN, OWNER, actor, callTool, connectDo, createToken, del, seedProject, signIn, uniqueEmail } from './helpers';

const remove = (slug: string, body: unknown, cookie: string) =>
  SELF.fetch(`${ORIGIN}/api/w/${slug}`, { method: 'DELETE', headers: { 'content-type': 'application/json', Origin: ORIGIN, Cookie: cookie }, body: JSON.stringify(body) });

async function setup() {
  const miles = await signIn(uniqueEmail('miles'));
  const workspace = await createWorkspace(env, miles.user, 'Scratch');
  const stub = workspaceStub(env, workspace.id);
  return { miles, workspace, stub };
}

const count = async (table: string, column: string, id: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).bind(id).first<{ n: number }>())!.n;

/** Tables in the Durable Object's storage, the runtime's own (`_cf_…`) left out. */
const userTables = (stub: ReturnType<typeof workspaceStub>) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").one().n);

const createProject = (stub: ReturnType<typeof workspaceStub>, key: string) =>
  stub.mutate({ mid: newId(), name: 'project.create', args: { id: newId(), name: key, key, statusIds: DEFAULT_STATUSES.map(() => newId()) } }, actor, OWNER, SEES_ALL);

describe('deleting a workspace', () => {
  it('FM-121: refused while any project row exists, archived included', async () => {
    const s = await setup();
    const projectId = await seedProject(s.workspace.id, 'Orbit', 'ORBIT');
    let res = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'workspace_not_empty', message: 'Move out every project first, archived ones included.' });
    const archived = await s.stub.mutate({ mid: newId(), name: 'project.archive', args: { id: projectId, state: 'archived' } }, actor, OWNER, SEES_ALL);
    expect(archived.ok).toBe(true);
    res = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'workspace_not_empty' });
    // Nothing was deleted, and the workspace still accepts work.
    expect(await count('workspaces', 'id', s.workspace.id)).toBe(1);
    expect(await count('memberships', 'workspaceId', s.workspace.id)).toBe(1);
    expect((await createProject(s.stub, 'LATER')).ok).toBe(true);
  });

  it('FM-121: a project created after the dialog opened makes the delete fail', async () => {
    const s = await setup();
    // The D1 checks would pass: no project existed when the dialog opened. Then one lands before the DO is asked.
    expect((await createProject(s.stub, 'RACE')).ok).toBe(true);
    const res = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'workspace_not_empty' });
    expect(await count('workspaces', 'id', s.workspace.id)).toBe(1);
    // The DO is not marked deleting: it still takes writes.
    expect((await createProject(s.stub, 'MORE')).ok).toBe(true);
  });

  it('FM-121: once marked deleting, mutations, imports and init are refused', async () => {
    const s = await setup();
    expect(await s.stub.beginDelete()).toEqual({ ok: true });
    const r = await createProject(s.stub, 'LATE');
    expect(r).toMatchObject({ ok: false, code: 'not_found', message: 'This workspace was deleted.' });
    expect(await s.stub.importProject(newId(), s.workspace.slug, [])).toMatchObject({ ok: false, code: 'not_found', message: 'This workspace was deleted.' });
    const init = await runInDurableObject(s.stub, (instance: WorkspaceDO) => instance.init({ id: s.workspace.id, name: 'Scratch', slug: s.workspace.slug }).then(() => null, (e: Error) => e.message));
    expect(init).toBe('This workspace was deleted.');
    // Marking twice is fine (a repeated delete).
    expect(await s.stub.beginDelete()).toEqual({ ok: true });
  });

  it('FM-121: non-owners and personal workspaces are refused', async () => {
    const s = await setup();
    const admin = await signIn(uniqueEmail('admin'));
    const member = await signIn(uniqueEmail('member'));
    for (const [person, role] of [[admin, 'admin'], [member, 'member']] as const) {
      await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(s.workspace.id, person.user.id, role, Date.now()).run();
    }
    await syncMirror(env, s.workspace.id);
    for (const person of [admin, member]) {
      const res = await remove(s.workspace.slug, { confirm: 'Scratch' }, person.cookie);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ message: 'Only the workspace owner can do that.' });
    }
    // Someone who isn't a member at all.
    const stranger = await signIn(uniqueEmail('stranger'));
    expect((await remove(s.workspace.slug, { confirm: 'Scratch' }, stranger.cookie)).status).toBeGreaterThanOrEqual(400);
    // A personal workspace.
    const personal = s.miles.workspaces.find((w) => w.id !== s.workspace.id)!;
    const res = await remove(personal.slug, { confirm: personal.name }, s.miles.cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'personal_workspace', message: "Your personal workspace can't be deleted." });
    // A wrong name.
    const wrong = await remove(s.workspace.slug, { confirm: 'scratch' }, s.miles.cookie);
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: 'confirm_mismatch', message: 'Type the workspace name to confirm.' });
    expect(await count('workspaces', 'id', s.workspace.id)).toBe(1);
  });

  it('FM-121: an open move in either direction refuses', async () => {
    const s = await setup();
    const other = newId();
    for (const [from, to] of [[s.workspace.id, other], [other, s.workspace.id]]) {
      const id = newId();
      await env.DB.prepare('INSERT INTO projectMoves (id, fromWorkspaceId, toWorkspaceId, projectId, key, keys, movedBy, step, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, from, to, newId(), 'K', '["K"]', s.miles.user.id, 'frozen', Date.now(), Date.now()).run();
      const res = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'move_in_progress', message: 'A project is moving in or out. Try again when it finishes.' });
      await env.DB.prepare("UPDATE projectMoves SET step = 'done' WHERE id = ?").bind(id).run();
    }
  });

  it('deletes D1 rows, DO storage and R2 files, and closes sockets with 4403', async () => {
    const s = await setup();
    const dillon = await signIn(uniqueEmail('dillon'));
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(s.workspace.id, dillon.user.id, 'member', Date.now()).run();
    await syncMirror(env, s.workspace.id);
    await env.DB.prepare('INSERT INTO invites (id, workspaceId, email, tokenHash, invitedBy, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), s.workspace.id, 'x@slate.test', newId(), s.miles.user.id, Date.now(), Date.now() + 1e6).run();
    await env.DB.prepare('INSERT INTO grantAccess (grantId, userId, workspaceId, access) VALUES (?, ?, ?, ?)').bind(newId(), dillon.user.id, s.workspace.id, 'edit').run();
    const token = await createToken(dillon.cookie, s.workspace.slug);
    expect((await callTool(token, 'search_issues')).isError).toBeFalsy();
    await env.FILES.put(`ws/${s.workspace.id}/file-a`, 'a');
    await env.FILES.put(`ws/${s.workspace.id}/file-b`, 'b');
    await env.FILES.put(`ws/${newId()}/other`, 'keep');
    const socket = await connectDo(s.stub, { actor: { kind: 'user', id: dillon.user.id, name: dillon.user.name }, role: 'member', checkedAt: Date.now() });
    socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');

    const res = await remove(s.workspace.slug, { confirm: ' Scratch ' }, s.miles.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    for (const [table, column] of [['workspaces', 'id'], ['memberships', 'workspaceId'], ['invites', 'workspaceId'], ['apiTokens', 'workspaceId'], ['grantAccess', 'workspaceId']]) {
      expect(await count(table, column, s.workspace.id), table).toBe(0);
    }
    expect(await socket.closed()).toBe(4403);
    expect((await env.FILES.list({ prefix: `ws/${s.workspace.id}/` })).objects).toEqual([]);
    expect((await env.FILES.list({ prefix: 'ws/' })).objects.length).toBeGreaterThan(0);
    // The token is refused.
    const refused = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Host: new URL(ORIGIN).host, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_issues', arguments: {} } }),
    });
    expect(refused.status).toBe(401);
    // The DO's storage is empty: a fresh instance would have no workspace id.
    const tables = await runInDurableObject(s.stub, (_i, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").one().n);
    expect(tables).toBe(0);
  });

  it('a repeated delete finishes the job: D1 goes last, so a retry still finds the workspace', async () => {
    const s = await setup();
    await env.FILES.put(`ws/${s.workspace.id}/leftover`, 'x');
    const spy = vi.spyOn(env.DB, 'batch').mockRejectedValueOnce(new Error('D1 unavailable'));
    const first = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
    spy.mockRestore();
    expect(first.status).toBe(500);
    // The D1 rows are still there; the Durable Object and R2 are already clean.
    expect(await count('workspaces', 'id', s.workspace.id)).toBe(1);
    expect((await env.FILES.list({ prefix: `ws/${s.workspace.id}/` })).objects).toEqual([]);
    // Meanwhile the workspace answers 404 (the lost-access path), and nothing re-seeds the wiped Durable Object.
    const snapshot = await SELF.fetch(`${ORIGIN}/api/w/${s.workspace.slug}/snapshot`, { headers: { Cookie: s.miles.cookie } });
    expect(snapshot.status).toBe(404);
    expect(await snapshot.json()).toMatchObject({ error: 'not_found', message: 'This workspace was deleted.' });
    expect(await userTables(s.stub)).toBe(0);
    // The second call goes through.
    const second = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
    expect(second.status).toBe(200);
    expect(await count('workspaces', 'id', s.workspace.id)).toBe(0);
    expect(await count('memberships', 'workspaceId', s.workspace.id)).toBe(0);
    expect((await env.FILES.list({ prefix: `ws/${s.workspace.id}/` })).objects).toEqual([]);
  });

  it('FM-121: while deleting, the snapshot and the socket upgrade are 404, not 500', async () => {
    const s = await setup();
    expect(await s.stub.beginDelete()).toEqual({ ok: true });
    const snapshot = await SELF.fetch(`${ORIGIN}/api/w/${s.workspace.slug}/snapshot`, { headers: { Cookie: s.miles.cookie } });
    expect(snapshot.status).toBe(404);
    expect(await snapshot.json()).toMatchObject({ error: 'not_found', message: 'This workspace was deleted.' });
    const upgrade = await SELF.fetch(`${ORIGIN}/api/w/${s.workspace.slug}/sync`, { headers: { Cookie: s.miles.cookie, Origin: ORIGIN, Upgrade: 'websocket' } });
    expect(upgrade.status).toBe(404);
  });

  it('FM-121: after the wipe a tombstone refuses everything without re-seeding', async () => {
    const s = await setup();
    expect(await s.stub.beginDelete()).toEqual({ ok: true });
    await s.stub.wipe();
    const refused = (p: Promise<unknown>) => p.then(() => 'went through', (e: Error) => e.message);
    expect(await refused(s.stub.init({ id: s.workspace.id, name: 'Scratch', slug: s.workspace.slug }, []))).toBe('This workspace was deleted.');
    expect(await refused(s.stub.syncMembers([]))).toBe('This workspace was deleted.');
    expect(await refused(s.stub.snapshot())).toBe('This workspace was deleted.');
    expect(await createProject(s.stub, 'LATE')).toMatchObject({ ok: false, code: 'not_found', message: 'This workspace was deleted.' });
    expect(await s.stub.importProject(newId(), s.workspace.slug, [])).toMatchObject({ ok: false, code: 'not_found', message: 'This workspace was deleted.' });
    expect(await s.stub.abandonImport(newId())).toBe('stopped');
    expect(await s.stub.isDeleting()).toBe(true);
    // Still deleting on a repeat, and still nothing but the tombstone.
    expect(await s.stub.beginDelete()).toEqual({ ok: true });
    expect(await s.stub.cancelDelete()).toBe(false);
    expect(await userTables(s.stub)).toBe(0);
  });

  it('FM-121: a move opened after the check, before the mark, makes the delete fail and lifts the mark', async () => {
    const s = await setup();
    const real = env.DB.prepare.bind(env.DB);
    let opened = false;
    // The open-move check finds nothing; a move into the workspace is opened right after it, before the Durable Object is marked.
    vi.spyOn(env.DB, 'prepare').mockImplementation((query: string) => {
      const stmt = real(query);
      if (opened || !query.includes('FROM projectMoves') || !query.includes("NOT IN ('done', 'failed')")) return stmt;
      opened = true;
      return {
        bind: (...args: unknown[]) => ({
          first: async () => {
            const row = await stmt.bind(...args).first();
            await real('INSERT INTO projectMoves (id, fromWorkspaceId, toWorkspaceId, projectId, key, keys, movedBy, step, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .bind(newId(), newId(), s.workspace.id, newId(), 'K', '["K"]', s.miles.user.id, 'copied', Date.now(), Date.now()).run();
            return row;
          },
        }),
      } as unknown as D1PreparedStatement;
    });
    const res = await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie);
    vi.restoreAllMocks();
    expect(opened).toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'move_in_progress' });
    // The mark is lifted: the workspace takes writes again, and nothing was deleted.
    expect(await s.stub.isDeleting()).toBe(false);
    expect((await createProject(s.stub, 'BACK')).ok).toBe(true);
    expect(await count('workspaces', 'id', s.workspace.id)).toBe(1);
    expect(await count('projectMoves', 'toWorkspaceId', s.workspace.id)).toBe(1);
  });

  it('keeps an open move row of another workspace; removes finished ones', async () => {
    const s = await setup();
    const insert = (step: string) =>
      env.DB.prepare('INSERT INTO projectMoves (id, fromWorkspaceId, toWorkspaceId, projectId, key, keys, movedBy, step, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(newId(), newId(), s.workspace.id, newId(), 'K', '["K"]', s.miles.user.id, step, Date.now(), Date.now()).run();
    await insert('done');
    await insert('failed');
    expect((await remove(s.workspace.slug, { confirm: 'Scratch' }, s.miles.cookie)).status).toBe(200);
    expect(await count('projectMoves', 'toWorkspaceId', s.workspace.id)).toBe(0);
  });

  it('FM-121: uploads are refused once the workspace is deleting', async () => {
    const s = await setup();
    expect(await s.stub.beginDelete()).toEqual({ ok: true });
    const id = newId();
    const res = await SELF.fetch(`${ORIGIN}/api/w/${s.workspace.slug}/files/${id}`, {
      method: 'PUT',
      headers: { Cookie: s.miles.cookie, Origin: ORIGIN, 'content-type': 'image/png', 'content-length': '3' },
      body: 'png',
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not_found', message: 'This workspace was deleted.' });
    expect(await env.FILES.head(`ws/${s.workspace.id}/${id}`)).toBeNull();
  });
});
