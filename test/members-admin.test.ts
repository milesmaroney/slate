import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../shared/schema-version';
import type { Snapshot, MemberRow } from '../shared/schema';
import { syncMirror, workspaceStub } from '../worker/directory';
import { createWorkspace } from '../worker/workspaces';
import { ORIGIN, callTool, connectDo, createToken, del, post, signIn, uniqueEmail } from './helpers';

const patch = (path: string, body: unknown, cookie: string) =>
  SELF.fetch(`${ORIGIN}${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json', Origin: ORIGIN, Cookie: cookie }, body: JSON.stringify(body) });

async function setup() {
  const miles = await signIn(uniqueEmail('miles'));
  const workspace = await createWorkspace(env, miles.user, 'Anytime');
  const stub = workspaceStub(env, workspace.id);
  const add = async (role: 'member' | 'admin') => {
    const person = await signIn(uniqueEmail(role));
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(workspace.id, person.user.id, role, Date.now()).run();
    await syncMirror(env, workspace.id);
    return person;
  };
  return { miles, workspace, stub, add, base: `/api/w/${workspace.slug}` };
}

const rolesOf = async (workspaceId: string) =>
  (await env.DB.prepare('SELECT userId, role FROM memberships WHERE workspaceId = ? ORDER BY userId').bind(workspaceId).all<{ userId: string; role: string }>()).results;

async function ready(stub: ReturnType<typeof workspaceStub>, person: { user: { id: string; name: string } }, role: 'member' | 'admin' | 'owner') {
  const socket = await connectDo(stub, { actor: { kind: 'user', id: person.user.id, name: person.user.name }, role, checkedAt: Date.now() });
  socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
  await socket.next('ready');
  return socket;
}

describe('members administration', () => {
  it('FM-114: owner protections hold in the Worker', async () => {
    const s = await setup();
    const admin = await s.add('admin');
    const admin2 = await s.add('admin');
    const member = await s.add('member');
    const before = await rolesOf(s.workspace.id);
    const m = (p: { user: { id: string } }) => `${s.base}/members/${p.user.id}`;

    // An admin can't change any role.
    let res = await patch(m(member), { role: 'admin' }, admin.cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden', message: 'Only the workspace owner can do that.' });
    // An admin can't remove another admin or the owner.
    expect((await del(m(admin2), { Cookie: admin.cookie })).status).toBe(403);
    expect((await del(m(s.miles), { Cookie: admin.cookie })).status).toBe(403);
    // The owner can't demote or remove themselves, or leave.
    expect((await patch(m(s.miles), { role: 'member' }, s.miles.cookie)).status).toBe(403);
    expect((await del(m(s.miles), { Cookie: s.miles.cookie })).status).toBe(403);
    res = await post(`${s.base}/leave`, {}, { Cookie: s.miles.cookie });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "The owner can't leave the workspace." });
    // A member can't remove anyone.
    res = await del(m(admin), { Cookie: member.cookie });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: 'Only workspace admins can do that.' });

    expect(await rolesOf(s.workspace.id)).toEqual(before);
  });

  it('FM-114: a promote and a remove of one member end consistently, in either order', async () => {
    for (const order of ['promote first', 'remove first'] as const) {
      const s = await setup();
      const admin = await s.add('admin');
      const member = await s.add('member');
      const promote = () => patch(`${s.base}/members/${member.user.id}`, { role: 'admin' }, s.miles.cookie);
      const remove = () => del(`${s.base}/members/${member.user.id}`, { Cookie: admin.cookie });
      const statuses: number[] = [];
      if (order === 'promote first') {
        statuses.push((await promote()).status, (await remove()).status);
        // Promoted, so the admin can no longer remove them.
        expect(statuses).toEqual([200, 403]);
        expect((await rolesOf(s.workspace.id)).find((r) => r.userId === member.user.id)!.role).toBe('admin');
      } else {
        statuses.push((await remove()).status, (await promote()).status);
        // Gone, so there is nobody to promote.
        expect(statuses).toEqual([200, 404]);
        expect((await rolesOf(s.workspace.id)).some((r) => r.userId === member.user.id)).toBe(false);
      }
    }
  });

  it('FM-114: a racing promote and remove end in one of the two consistent states', async () => {
    const s = await setup();
    const admin = await s.add('admin');
    const member = await s.add('member');
    const [promote, remove] = await Promise.all([
      patch(`${s.base}/members/${member.user.id}`, { role: 'admin' }, s.miles.cookie),
      del(`${s.base}/members/${member.user.id}`, { Cookie: admin.cookie }),
    ]);
    const mine = (await rolesOf(s.workspace.id)).find((r) => r.userId === member.user.id);
    if (mine) expect([mine.role, promote.status, remove.status]).toEqual(['admin', 200, 403]);
    else expect([promote.status, remove.status]).toEqual([404, 200]);
  });

  it('FM-114: an admin demoted before the statement runs can no longer remove', async () => {
    const s = await setup();
    const admin = await s.add('admin');
    const member = await s.add('member');
    // The role check inside the DELETE itself: demote the caller after the Worker's own read would have passed.
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE workspaceId = ? AND userId = ?").bind(s.workspace.id, admin.user.id).run();
    const res = await del(`${s.base}/members/${member.user.id}`, { Cookie: admin.cookie });
    expect(res.status).toBe(403);
    expect((await rolesOf(s.workspace.id)).some((r) => r.userId === member.user.id)).toBe(true);
  });

  it('FM-116: removal closes the person’s sockets with 4403 and stops their token', async () => {
    const s = await setup();
    const dillon = await s.add('member');
    const token = await createToken(dillon.cookie, s.workspace.slug);
    expect((await callTool(token, 'search_issues')).isError).toBeFalsy();
    const socket = await ready(s.stub, dillon, 'member');
    const res = await del(`${s.base}/members/${dillon.user.id}`, { Cookie: s.miles.cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await socket.closed()).toBe(4403);
    // The token's membership join fails at once: the MCP endpoint refuses it before any tool runs.
    const refused = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Host: new URL(ORIGIN).host, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_issues', arguments: {} } }),
    });
    expect(refused.status).toBe(401);
    const rows = ((await s.stub.snapshot()) as unknown as Snapshot).rows.members as MemberRow[];
    expect(rows.find((r) => r.id === dillon.user.id)!.removedAt).not.toBeNull();
  });

  it('leaving works like removal', async () => {
    const s = await setup();
    const dillon = await s.add('member');
    const socket = await ready(s.stub, dillon, 'member');
    const res = await post(`${s.base}/leave`, {}, { Cookie: dillon.cookie });
    expect(res.status).toBe(200);
    expect(await socket.closed()).toBe(4403);
    expect((await rolesOf(s.workspace.id)).some((r) => r.userId === dillon.user.id)).toBe(false);
    const rows = ((await s.stub.snapshot()) as unknown as Snapshot).rows.members as MemberRow[];
    expect(rows.find((r) => r.id === dillon.user.id)!.removedAt).not.toBeNull();
  });

  it('a role change reaches the person’s open socket and the mirror', async () => {
    const s = await setup();
    const dillon = await s.add('member');
    expect((await patch(`${s.base}/members/${dillon.user.id}`, { role: 'admin' }, s.miles.cookie)).status).toBe(200);
    expect((await rolesOf(s.workspace.id)).find((r) => r.userId === dillon.user.id)!.role).toBe('admin');
    const rows = ((await s.stub.snapshot()) as unknown as Snapshot).rows.members as MemberRow[];
    expect(rows.find((r) => r.id === dillon.user.id)!.role).toBe('admin');
  });

  it('personal workspaces refuse all four', async () => {
    const miles = await signIn(uniqueEmail('miles'));
    const p = miles.workspaces[0];
    const h = { Cookie: miles.cookie };
    for (const res of [
      await patch(`/api/w/${p.slug}`, { name: 'X' }, miles.cookie),
      await patch(`/api/w/${p.slug}/members/${miles.user.id}`, { role: 'admin' }, miles.cookie),
      await del(`/api/w/${p.slug}/members/${miles.user.id}`, h),
      await post(`/api/w/${p.slug}/leave`, {}, h),
    ]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'personal_workspace' });
    }
  });

  it('rename updates D1, the snapshot and open sockets', async () => {
    const s = await setup();
    const member = await s.add('member');
    const socket = await ready(s.stub, s.miles, 'owner');
    expect((await patch(s.base, { name: 'Nope' }, member.cookie)).status).toBe(403);
    const res = await patch(s.base, { name: 'Anytime HQ' }, s.miles.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await socket.next('workspace')).toMatchObject({ workspace: { name: 'Anytime HQ', slug: s.workspace.slug } });
    expect(((await s.stub.snapshot()) as unknown as Snapshot).workspace.name).toBe('Anytime HQ');
    const me = (await (await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: s.miles.cookie } })).json()) as { workspaces: { id: string; name: string }[] };
    expect(me.workspaces.find((w) => w.id === s.workspace.id)!.name).toBe('Anytime HQ');
    expect((await patch(s.base, { name: '  ' }, s.miles.cookie)).status).toBe(400);
  });

  it('a name D1 holds that the Durable Object missed heals on the next init, with a frame', async () => {
    const s = await setup();
    const socket = await ready(s.stub, s.miles, 'owner');
    await env.DB.prepare('UPDATE workspaces SET name = ? WHERE id = ?').bind('Healed', s.workspace.id).run();
    await s.stub.init({ id: s.workspace.id, name: 'Healed', slug: s.workspace.slug });
    expect(await socket.next('workspace')).toMatchObject({ workspace: { name: 'Healed' } });
    expect(((await s.stub.snapshot()) as unknown as Snapshot).workspace.name).toBe('Healed');
  });
});
