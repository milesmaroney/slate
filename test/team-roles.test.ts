import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import type { MemberInfo } from '../shared/members';
import type { SocketAttachment } from '../shared/protocol';
import type { MemberRow, Snapshot } from '../shared/schema';
import { SCHEMA_VERSION } from '../shared/schema-version';
import type { Change } from '../shared/tx';
import { createSession } from '../worker/auth/session';
import { sha256Hex } from '../worker/http';
import { SEES_ALL, ORIGIN, actor, connectDo, createProject, freshWorkspace, signIn } from './helpers';

const projectMutation = () => ({
  t: 'mutate',
  mid: newId(),
  name: 'project.create',
  args: { id: newId(), name: 'Seating', key: `K${newId().slice(-6).toUpperCase()}`, statusIds: DEFAULT_STATUSES.map(() => newId()) },
});

async function ready() {
  const { stub, info } = freshWorkspace();
  await stub.init(info);
  return { stub, info };
}

const member = (id: string, o: Partial<MemberInfo> = {}): MemberInfo => ({ id, name: `Name ${id}`, email: `${id}@x.test`, role: 'member', joinedAt: 1000, ...o });
const asUser = (id: string) => ({ kind: 'user' as const, id, name: `Name ${id}` });

async function helloed(stub: Awaited<ReturnType<typeof ready>>['stub'], overrides: Partial<SocketAttachment>) {
  const socket = await connectDo(stub, overrides);
  socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
  await socket.next('ready');
  return socket;
}

const memberRows = async (stub: Awaited<ReturnType<typeof ready>>['stub']) =>
  ((await stub.snapshot()) as unknown as Snapshot).rows.members as MemberRow[];
const memberChanges = async (stub: Awaited<ReturnType<typeof ready>>['stub']) =>
  ((await stub.changesSince(0)) as unknown as Change[]).filter((c) => c.entityType === 'members');

describe('roles in the Durable Object', () => {
  it("FM-108: a member's hand-made socket mutate of an admin mutation is rejected", async () => {
    const { stub } = await ready();
    const projectId = await createProject(stub, 'OWNED');
    const socket = await helloed(stub, { role: 'member' });
    const before = await stub.activity({});
    const seq = await stub.currentSeq();
    const m = projectMutation();
    socket.send(m);
    expect(await socket.next('reject')).toMatchObject({ mid: m.mid, code: 'forbidden', message: 'Only workspace admins can do that.' });
    expect(await stub.activity({})).toEqual(before);
    expect(await stub.currentSeq()).toBe(seq);
    const issue = { t: 'mutate', mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'Filed' } };
    socket.send(issue);
    expect(await socket.next('ack')).toMatchObject({ mid: issue.mid });
  });

  it('FM-108: stub.mutate checks the caller role', async () => {
    const { stub } = await ready();
    const projectId = await createProject(stub, 'CHECKED');
    const refused = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'Nope' } }, actor, 'read', SEES_ALL);
    expect(refused).toEqual({ ok: false, code: 'forbidden', message: 'This connection is read-only.' });
    const created = await stub.mutate(
      { mid: newId(), name: 'status.create', args: { id: newId(), projectId, name: 'Review', color: '#888888', category: 'started' } },
      actor,
      'admin',
      SEES_ALL,
    );
    expect(created.ok).toBe(true);
    const memberTry = await stub.mutate(
      { mid: newId(), name: 'status.create', args: { id: newId(), projectId, name: 'Other', color: '#888888', category: 'started' } },
      actor,
      'member',
      SEES_ALL,
    );
    expect(memberTry).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('FM-127: a member cannot create, edit or delete workspace-wide labels or views, but can for a project', async () => {
    const { stub } = await ready();
    const projectId = await createProject(stub, 'LABELS');
    const socket = await helloed(stub, { role: 'member' });
    const create = (args: object) => ({ t: 'mutate', mid: newId(), name: 'label.create', args: { id: newId(), name: `L${newId().slice(-6)}`, color: '#888888', ...args } });
    const wide = create({ projectId: null });
    socket.send(wide);
    expect(await socket.next('reject')).toMatchObject({ mid: wide.mid, code: 'forbidden', message: 'Only workspace admins can do that.' });
    const scoped = create({ projectId });
    socket.send(scoped);
    expect(await socket.next('ack')).toMatchObject({ mid: scoped.mid });
    // The admin makes a workspace label and view; the member can't update or delete them.
    const labelId = newId();
    expect((await stub.mutate({ mid: newId(), name: 'label.create', args: { id: labelId, name: 'Wide', color: '#888888', projectId: null } }, actor, 'admin', SEES_ALL)).ok).toBe(true);
    const viewId = newId();
    const query = { filters: {}, sort: 'manual', groupBy: 'none' };
    const viewMade = await stub.mutate({ mid: newId(), name: 'view.create', args: { id: viewId, name: 'Wide', projectId: null, query } }, actor, 'admin', SEES_ALL);
    expect(viewMade.ok).toBe(true);
    for (const [name, args] of [['label.update', { id: labelId, name: 'X' }], ['label.delete', { id: labelId }], ['view.update', { id: viewId, name: 'X' }], ['view.delete', { id: viewId }]] as const) {
      expect(await stub.mutate({ mid: newId(), name, args }, actor, 'member', SEES_ALL)).toMatchObject({ ok: false, code: 'forbidden', message: 'Only workspace admins can do that.' });
    }
    expect((await stub.mutate({ mid: newId(), name: 'label.update', args: { id: labelId, name: 'Renamed' } }, actor, 'admin', SEES_ALL)).ok).toBe(true);
  });

  it('FM-128: removing or promoting a member soft-deletes their project access rows in the same members.sync batch', async () => {
    const { stub } = await ready();
    const projectId = await createProject(stub, 'SECRET');
    const [a, b, c] = [newId(), newId(), newId()];
    await stub.syncMembers([member(a), member(b), member(c)]);
    for (const userId of [a, b, c]) {
      expect((await stub.mutate({ mid: newId(), name: 'project.addMember', args: { projectId, userId } }, actor, 'admin', SEES_ALL)).ok).toBe(true);
    }
    const liveRows = async () => (((await stub.snapshot()) as unknown as Snapshot).rows.projectMembers as { userId: string; deletedAt: number | null }[]);
    expect((await liveRows()).filter((r) => r.deletedAt === null).map((r) => r.userId).sort()).toEqual([a, b, c].sort());
    const before = await stub.currentSeq();
    // a is removed from the list, b is promoted, c is untouched.
    await stub.syncMembers([member(b, { role: 'admin' }), member(c)]);
    const rows = await liveRows();
    expect(rows.filter((r) => r.deletedAt === null).map((r) => r.userId)).toEqual([c]);
    const changes = ((await stub.changesSince(before)) as unknown as Change[]);
    expect(changes.map((c) => c.entityType).sort()).toEqual(['members', 'members', 'projectMembers', 'projectMembers']);
    expect(new Set(changes.map((c) => c.ts)).size).toBe(1);
    expect(changes.filter((c) => c.entityType === 'projectMembers').map((c) => c.entityId).sort()).toEqual([`${projectId}:${a}`, `${projectId}:${b}`].sort());
    expect(changes.every((c) => c.mutation === 'members.sync')).toBe(true);
    // Coming back as a plain member does not restore access.
    await stub.syncMembers([member(a), member(b), member(c)]);
    expect((await liveRows()).filter((r) => r.deletedAt === null).map((r) => r.userId)).toEqual([c]);
  });

  it('FM-115: only the Worker writes the mirror', async () => {
    const { stub } = await ready();
    const list = [member('a'), member('b', { role: 'admin' })];
    expect(await stub.syncMembers(list)).toBe(2);
    const rows = await memberRows(stub);
    expect(rows.map((r) => r.id).sort()).toEqual(['a', 'b']);
    expect(rows.find((r) => r.id === 'b')).toMatchObject({ role: 'admin', removedAt: null, createdAt: 1000, deletedAt: null });
    const changes = await memberChanges(stub);
    expect(changes).toHaveLength(2);
    for (const c of changes) {
      expect(c.actor.kind).toBe('system');
      expect(c.mutation).toBe('members.sync');
    }

    const socket = await helloed(stub, { role: 'owner' });
    const m = { t: 'mutate', mid: newId(), name: 'members.sync', args: { list: [] } };
    socket.send(m);
    expect(await socket.next('reject')).toMatchObject({ mid: m.mid, code: 'invalid' });

    expect(await stub.syncMembers(list)).toBe(0);
    expect(await stub.syncMembers([member('a')])).toBe(1);
    const after = await memberRows(stub);
    expect(after.find((r) => r.id === 'b')).toMatchObject({ name: 'Name b', removedAt: expect.any(Number) });
  });

  it('FM-115: mirror rows stay out of activity, inbox and counts', async () => {
    const { stub } = await ready();
    await stub.syncMembers([member('a'), member('b')]);
    await stub.syncMembers([member('a')]);
    expect(await stub.activity({})).toSatisfy((cs: Change[]) => cs.every((c) => c.entityType !== 'members'));
    expect(((await stub.activityCounts({ since: 0 })) as { hours: unknown[] }).hours).toEqual([]);
    expect(((await stub.inbox({ userId: 'a', since: 0 })) as { items: unknown[] }).items).toEqual([]);
    expect(await stub.issueHistory({ since: 0 })).toMatchObject({ events: [] });
  });

  it('FM-115: init applies a member list even when the workspace already exists', async () => {
    const { stub, info } = await ready();
    await stub.init(info, [member('a')]);
    expect((await memberRows(stub)).map((r) => r.id)).toEqual(['a']);
    await stub.init(info, [member('a'), member('b')]);
    expect((await memberRows(stub)).map((r) => r.id).sort()).toEqual(['a', 'b']);
  });

  it('FM-115: the mirror heals on the next connection', async () => {
    const owner = await signIn();
    const ws = owner.workspaces[0];
    const other = await signIn();
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
    const addMembership = (userId: string) =>
      env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(ws.id, userId, 'member', Date.now()).run();

    await addMembership(other.user.id); // D1 only: nothing synced the mirror
    const res = await SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/snapshot`, { headers: { Cookie: owner.cookie } });
    expect(res.status).toBe(200);
    const snapshot = (await res.json()) as Snapshot;
    expect(snapshot.rows.members.map((m) => m.id).sort()).toEqual([owner.user.id, other.user.id].sort());
    expect(snapshot.rows.members.find((m) => m.id === owner.user.id)).toMatchObject({ role: 'owner', email: owner.email });

    const third = await signIn();
    await addMembership(third.user.id);
    const upgrade = await SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/sync`, { headers: { Cookie: owner.cookie, Upgrade: 'websocket', Origin: ORIGIN } });
    expect(upgrade.status).toBe(101);
    upgrade.webSocket!.accept();
    expect((await memberRows(stub)).map((m) => m.id).sort()).toEqual([owner.user.id, other.user.id, third.user.id].sort());
    upgrade.webSocket!.close();
  });

  it("FM-109: refreshMember changes open sockets' role at once", async () => {
    const { stub } = await ready();
    const x = await helloed(stub, { role: 'admin', actor: asUser('x'), sessionId: 'sx' });
    const y = await helloed(stub, { role: 'admin', actor: asUser('y'), sessionId: 'sy' });
    await stub.refreshMember('x', 'member');
    const mx = projectMutation();
    x.send(mx);
    expect(await x.next('reject')).toMatchObject({ mid: mx.mid, code: 'forbidden' });
    const my = projectMutation();
    y.send(my);
    expect(await y.next('ack')).toMatchObject({ mid: my.mid });
  });

  it('FM-109: refreshMember(userId, null) closes that user’s sockets with 4403', async () => {
    const { stub } = await ready();
    const x = await helloed(stub, { role: 'admin', actor: asUser('x'), sessionId: 'sx' });
    const y = await helloed(stub, { role: 'admin', actor: asUser('y'), sessionId: 'sy' });
    await stub.refreshMember('x', null);
    expect(await x.closed()).toBe(4403);
    const my = projectMutation();
    y.send(my);
    expect(await y.next('ack')).toMatchObject({ mid: my.mid });
    expect(y.count('reject')).toBe(0);
  });

  describe('the minute recheck reads the membership', () => {
    async function setup() {
      const me = await signIn();
      const ws = me.workspaces[0];
      const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
      await stub.init(ws);
      const cookie = (await createSession(env, me.user.id, null, null)).split(';')[0];
      const sessionId = await sha256Hex(cookie.split('=')[1]);
      const setAttachment = (patch: (a: SocketAttachment) => SocketAttachment) =>
        runInDurableObject(stub, (_i, state) => {
          for (const w of state.getWebSockets(`session:${sessionId}`)) w.serializeAttachment(patch(w.deserializeAttachment() as SocketAttachment));
        });
      const socket = await helloed(stub, { actor: { kind: 'user', id: me.user.id, name: me.user.name }, sessionId, role: 'admin' });
      const setRole = (role: string) =>
        env.DB.prepare('UPDATE memberships SET role = ? WHERE workspaceId = ? AND userId = ?').bind(role, ws.id, me.user.id).run();
      return { me, ws, stub, socket, setAttachment, setRole };
    }

    it('a stale admin socket becomes a member, then is closed 4403 when the membership is gone', async () => {
      const t = await setup();
      await t.setRole('member');
      await t.setAttachment((a) => ({ ...a, checkedAt: 0, role: 'admin' }));
      const m = projectMutation();
      t.socket.send(m);
      expect(await t.socket.next('reject')).toMatchObject({ mid: m.mid, code: 'forbidden' });

      await env.DB.prepare('DELETE FROM memberships WHERE workspaceId = ? AND userId = ?').bind(t.ws.id, t.me.user.id).run();
      await t.setAttachment((a) => ({ ...a, checkedAt: 0 }));
      const before = await t.stub.currentSeq();
      t.socket.send(projectMutation());
      expect(await t.socket.closed()).toBe(4403);
      expect(await t.stub.currentSeq()).toBe(before);
    });

    it('a socket with no role in its attachment is rechecked before its first mutate is applied', async () => {
      const t = await setup();
      await t.setRole('member');
      await t.setAttachment((a) => {
        const { role: _role, ...rest } = a;
        return { ...rest, checkedAt: Date.now() };
      });
      const m = projectMutation();
      t.socket.send(m);
      expect(await t.socket.next('reject')).toMatchObject({ mid: m.mid, code: 'forbidden', message: 'Only workspace admins can do that.' });
    });

    it('a socket with no role is given D1’s role by the recheck, so an admin’s mutate is applied', async () => {
      const t = await setup();
      await t.setRole('admin');
      await t.setAttachment((a) => {
        const { role: _role, ...rest } = a;
        return { ...rest, checkedAt: Date.now() };
      });
      const m = projectMutation();
      t.socket.send(m);
      expect(await t.socket.next('ack')).toMatchObject({ mid: m.mid });
    });

    it('FM-109: a role refreshMember sets while the recheck lookup is out is not overwritten by the stale one read', async () => {
      const t = await setup(); // D1 says owner; the socket says admin
      await t.setRole('admin');
      await t.setAttachment((a) => ({ ...a, checkedAt: 0, role: 'admin' }));
      await runInDurableObject(t.stub, (instance) => {
        const inst = instance as unknown as { env: Record<string, unknown> };
        const original = inst.env;
        const DB = {
          prepare: (sql: string) => {
            const stmt = (original.DB as D1Database).prepare(sql);
            return {
              bind: (...a: unknown[]) => {
                const bound = stmt.bind(...a);
                return {
                  first: async <T,>() => {
                    const result = await bound.first<T>(); // reads 'admin' now...
                    await new Promise((r) => setTimeout(r, 250)); // ...and returns it late
                    return result;
                  },
                };
              },
            };
          },
        };
        inst.env = new Proxy(original, { get: (target, key) => (key === 'DB' ? DB : target[key as string]) }) as never;
      });
      const m = projectMutation();
      t.socket.send(m);
      await new Promise((r) => setTimeout(r, 100));
      await t.stub.refreshMember(t.me.user.id, 'member');
      expect(await t.socket.next('reject', 4000)).toMatchObject({ mid: m.mid, code: 'forbidden', message: 'Only workspace admins can do that.' });
    });
  });
});
