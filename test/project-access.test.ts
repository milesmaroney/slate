import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { projectLookup, type Viewer } from '../shared/access';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { MutationError } from '../shared/errors';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import type { MemberInfo } from '../shared/members';
import type { InboxReadRow, IssueRow, Snapshot } from '../shared/schema';
import { SCHEMA_VERSION } from '../shared/schema-version';
import type { Actor } from '../shared/tx';
import { syncMirror, workspaceStub } from '../worker/directory';
import { VisibilityGuardTx } from '../worker/workspace/visibility-guard';
import { ORIGIN, callTool, connectDo, createToken, freshWorkspace, seedIssue, seedProject, signIn } from './helpers';

const MILES = newId();
const DILLON = newId();
const miles: Actor = { kind: 'user', id: MILES, name: 'Miles' };
const dillon: Actor = { kind: 'user', id: DILLON, name: 'Dillon' };
const milesSees: Viewer = { userId: MILES, role: 'owner' };
const dillonSees: Viewer = { userId: DILLON, role: 'member' };
const person = (id: string, name: string, role: MemberInfo['role']): MemberInfo => ({ id, name, email: `${id}@x.test`, role, joinedAt: 1000 });

type Stub = ReturnType<typeof freshWorkspace>['stub'];

/** A team workspace with OPEN and SECRET (restricted), Miles the owner and Dillon a member of neither project's list. */
async function seeded() {
  const { stub, info } = freshWorkspace();
  await stub.init(info);
  await stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'member')]);
  const asMiles = async (name: string, args: unknown) => {
    const r = await stub.mutate({ mid: newId(), name, args }, miles, 'owner', milesSees);
    expect(r, name).toMatchObject({ ok: true });
  };
  const project = async (key: string) => {
    const id = newId();
    await asMiles('project.create', { id, name: key, key, statusIds: DEFAULT_STATUSES.map(() => newId()) });
    return id;
  };
  const issue = async (projectId: string, title: string) => {
    const id = newId();
    await asMiles('issue.create', { id, projectId, title });
    return id;
  };
  const open = await project('OPEN');
  const secret = await project('SECRET');
  const openIssue = await issue(open, 'Open work');
  const secretIssue = await issue(secret, 'Secret work');
  await asMiles('project.setVisibility', { id: secret, visibility: 'restricted' });
  const asDillon = (name: string, args: unknown) => stub.mutate({ mid: newId(), name, args }, dillon, 'member', dillonSees);
  return { stub, open, secret, openIssue, secretIssue, issue, asMiles, asDillon };
}

const rows = async (stub: Stub, viewer: Viewer | null = null) => ((await stub.snapshot(viewer)) as unknown as Snapshot).rows;

describe("restricted callers' mutations (visibility guard)", () => {
  it("a SECRET issue doesn't exist for Dillon: update, comment, relation, move into, parent are not_found and write nothing", async () => {
    const t = await seeded();
    const seq = await t.stub.currentSeq();
    const attempts: [string, unknown][] = [
      ['issue.update', { id: t.secretIssue, title: 'Peek' }],
      ['comment.create', { id: newId(), issueId: t.secretIssue, body: 'hi' }],
      ['relation.create', { id: newId(), issueId: t.openIssue, relatedIssueId: t.secretIssue, kind: 'blocks' }],
      ['issue.move', { id: t.openIssue, projectId: t.secret, aliasId: newId() }],
      ['issue.update', { id: t.openIssue, parentId: t.secretIssue }],
    ];
    for (const [name, args] of attempts) {
      const r = await t.asDillon(name, args);
      expect(r, name).toMatchObject({ ok: false, code: 'not_found' });
      expect(JSON.stringify(r), name).not.toContain('SECRET');
    }
    expect(await t.stub.currentSeq()).toBe(seq);
    // The same edits by Miles (owner) succeed.
    for (const [name, args] of attempts.slice(0, 3)) await t.asMiles(name, args);
    await t.asMiles('issue.update', { id: t.openIssue, parentId: t.secretIssue });
    await t.asMiles('issue.move', { id: t.openIssue, projectId: t.secret, aliasId: newId() });
  });

  it('a hidden id and a nonexistent one get the same answer', async () => {
    const t = await seeded();
    const ghost = newId();
    const hidden = await t.asDillon('issue.update', { id: t.secretIssue, title: 'x' });
    const missing = await t.asDillon('issue.update', { id: ghost, title: 'x' });
    expect(hidden).toMatchObject({ ok: false, code: 'not_found' });
    expect(missing).toMatchObject({ ok: false, code: 'not_found' });
    expect((hidden as { message: string }).message.replace(t.secretIssue, '<id>')).toBe((missing as { message: string }).message.replace(ghost, '<id>'));
  });

  it("Dillon's edits in OPEN still work, and once added to SECRET he can edit it", async () => {
    const t = await seeded();
    expect(await t.asDillon('issue.update', { id: t.openIssue, title: 'Renamed' })).toMatchObject({ ok: true });
    expect(await t.asDillon('issue.update', { id: t.openIssue, assigneeId: DILLON })).toMatchObject({ ok: true });
    await t.asMiles('project.addMember', { projectId: t.secret, userId: DILLON });
    expect(await t.asDillon('issue.update', { id: t.secretIssue, title: 'Now visible' })).toMatchObject({ ok: true });
    expect(await t.asDillon('issue.update', { id: t.secretIssue, assigneeId: DILLON })).toMatchObject({ ok: true });
  });

  it('a parent loop through a hidden issue is refused on full data, naming nothing hidden', async () => {
    const t = await seeded();
    const a = await t.issue(t.open, 'A');
    const b = await t.issue(t.open, 'B');
    const p = await t.issue(t.secret, 'P');
    // OPEN-A is a child of SECRET-P, which is a child of OPEN-B.
    await t.asMiles('issue.update', { id: a, parentId: p });
    await t.asMiles('issue.update', { id: p, parentId: b });
    const seq = await t.stub.currentSeq();
    const r = await t.asDillon('issue.update', { id: b, parentId: a });
    expect(r).toEqual({ ok: false, code: 'invalid', message: 'That would make a loop.' });
    expect(await t.stub.currentSeq()).toBe(seq);
    const issues = (await rows(t.stub)).issues as IssueRow[];
    expect(issues.find((i) => i.id === b)!.parentId).toBeNull();
    // A parent that makes no loop is fine.
    const c = await t.issue(t.open, 'C');
    expect(await t.asDillon('issue.update', { id: c, parentId: a })).toMatchObject({ ok: true });
    // Miles sees P, so his own check names the issues as before.
    const mine = await t.stub.mutate({ mid: newId(), name: 'issue.update', args: { id: b, parentId: a } }, miles, 'owner', milesSees);
    expect(mine).toMatchObject({ ok: false, code: 'invalid' });
    expect((mine as { message: string }).message).toMatch(/^That would make a loop: /);
  });

  it('inbox.markAllRead marks only the visible issue; only hidden ids are refused like missing ones (FM-70)', async () => {
    const t = await seeded();
    const seq = await t.stub.currentSeq();
    expect(await t.asDillon('inbox.markAllRead', { upToSeq: seq, issueIds: [t.openIssue, t.secretIssue] })).toMatchObject({ ok: true });
    const reads = (await rows(t.stub, dillonSees)).inboxReads as InboxReadRow[];
    expect(reads.map((r) => r.issueId)).toEqual([t.openIssue]);
    const hidden = await t.asDillon('inbox.markAllRead', { upToSeq: seq, issueIds: [t.secretIssue] });
    expect(hidden).toMatchObject({ ok: false, code: 'not_found' });
    expect(await t.asDillon('inbox.markRead', { issueIds: [t.secretIssue], seqs: [seq] })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it("a Read connection of Miles's is still refused forbidden", async () => {
    const t = await seeded();
    const agent: Actor = { kind: 'agent', id: 'token:reader', name: 'Reader', userId: MILES };
    const r = await t.stub.mutate({ mid: newId(), name: 'issue.update', args: { id: t.secretIssue, title: 'x' } }, agent, 'read', milesSees);
    expect(r).toEqual({ ok: false, code: 'forbidden', message: 'This connection is read-only.' });
  });

  it("a member's socket goes through the guard (viewer from the attachment)", async () => {
    const t = await seeded();
    const socket = await connectDo(t.stub, { actor: dillon, role: 'member' });
    // From the current seq: a replica from before the restriction would be reset (FM-134).
    socket.send({ t: 'hello', seq: await t.stub.currentSeq(), schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');
    const hidden = { t: 'mutate', mid: newId(), name: 'issue.update', args: { id: t.secretIssue, title: 'Peek' } };
    socket.send(hidden);
    expect(await socket.next('reject')).toMatchObject({ mid: hidden.mid, code: 'not_found' });
    const visible = { t: 'mutate', mid: newId(), name: 'issue.update', args: { id: t.openIssue, title: 'Fine' } };
    socket.send(visible);
    expect(await socket.next('ack')).toMatchObject({ mid: visible.mid });
    socket.close();
  });

  it("an admin's socket sees everything", async () => {
    const t = await seeded();
    const socket = await connectDo(t.stub, { actor: miles, role: 'admin' });
    socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');
    const edit = { t: 'mutate', mid: newId(), name: 'issue.update', args: { id: t.secretIssue, title: 'Admin edit' } };
    socket.send(edit);
    expect(await socket.next('ack')).toMatchObject({ mid: edit.mid });
    socket.close();
  });

  it("a member's MCP write tool goes through the guard (viewer from the person's D1 role)", async () => {
    const owner = await signIn();
    const ws = owner.workspaces[0];
    const open = await seedProject(ws.id, 'Open', 'OPEN');
    const secret = await seedProject(ws.id, 'Secret', 'SECRET');
    await seedIssue(ws.id, open, 'Open work');
    await seedIssue(ws.id, secret, 'Secret work');
    const member = await signIn();
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(ws.id, member.user.id, 'member', Date.now()).run();
    await syncMirror(env, ws.id);
    const stub = workspaceStub(env, ws.id);
    const set = await stub.mutate({ mid: newId(), name: 'project.setVisibility', args: { id: secret, visibility: 'restricted' } }, miles, 'owner', milesSees);
    expect(set.ok).toBe(true);
    const token = await createToken(member.cookie, ws.slug, 'Dillon agent', 'edit');
    const hidden = await callTool(token, 'update_issue', { issue: 'SECRET-1', title: 'Peek' });
    expect(hidden.isError).toBe(true);
    expect((await callTool(token, 'update_issue', { issue: 'OPEN-1', title: 'Fine' })).isError).toBeFalsy();
  });
});

describe('VisibilityGuardTx (hand-crafted writes)', () => {
  function store() {
    const s = new MemoryStore();
    const now = 1000;
    const base = { createdAt: now, updatedAt: now, deletedAt: null };
    for (const [id, key, visibility] of [['p-open', 'OPEN', 'open'], ['p-secret', 'SECRET', 'restricted']] as const) {
      s.insert('projects', { id, key, name: key, visibility, nextNumber: 2, sortOrder: 0, archivedAt: null, ...base } as never);
    }
    for (const [id, projectId] of [['i-open', 'p-open'], ['i-secret', 'p-secret']] as const) {
      s.insert('issues', { id, projectId, number: 1, title: id, parentId: null, ...base } as never);
    }
    s.insert('comments', { id: 'c-secret', issueId: 'i-secret', body: 'x', ...base } as never);
    const hidden = new Set(['p-secret']);
    return { s, guard: new VisibilityGuardTx(s, hidden, projectLookup(s)) };
  }
  const refused = (f: () => void) => {
    try {
      f();
    } catch (e) {
      expect(e).toBeInstanceOf(MutationError);
      expect((e as MutationError).code).toBe('not_found');
      expect((e as MutationError).message).toBe("That doesn't exist or isn't in a project you can see.");
      return;
    }
    throw new Error('expected a refusal');
  };

  it('hides rows of hidden projects from get and find', () => {
    const { guard } = store();
    expect(guard.get('issues', 'i-secret')).toBeUndefined();
    expect(guard.get('comments', 'c-secret')).toBeUndefined();
    expect(guard.get('projects', 'p-secret')).toBeUndefined();
    expect(guard.get('issues', 'i-open')?.id).toBe('i-open');
    expect(guard.find('issues').map((i) => i.id)).toEqual(['i-open']);
    expect(guard.find('projects').map((p) => p.id)).toEqual(['p-open']);
  });

  it('refuses an insert or update whose row is hidden before or after', () => {
    const { s, guard } = store();
    const base = { createdAt: 1, updatedAt: 1, deletedAt: null };
    refused(() => guard.insert('comments', { id: 'c-new', issueId: 'i-secret', body: 'x', ...base } as never));
    refused(() => guard.insert('relations', { id: 'r-new', issueId: 'i-open', relatedIssueId: 'i-secret', kind: 'blocks', ...base } as never));
    refused(() => guard.update('issues', 'i-open', { projectId: 'p-secret' }));
    refused(() => guard.update('issues', 'i-secret', { title: 'x' }));
    expect(s.get('comments', 'c-new')).toBeUndefined();
    expect(s.get('issues', 'i-open')?.projectId).toBe('p-open');
    guard.insert('comments', { id: 'c-ok', issueId: 'i-open', body: 'x', ...base } as never);
    guard.update('issues', 'i-open', { title: 'ok' });
    expect(s.get('issues', 'i-open')?.title).toBe('ok');
  });
});

const ANN = newId();
const placeholderOf = (seq: number) => ({ seq, ts: 0, mid: null, actor: { kind: 'system', id: 'system', name: 'Slate' }, mutation: '', entityType: 'inboxReads', entityId: '', op: 'skip', diff: {} });
const ACCESS_RESET = { t: 'reset', reason: 'access' };

/** seeded() plus one of everything SECRET can hold, and the ties between OPEN and SECRET a snapshot must cut. */
async function full() {
  const t = await seeded();
  await t.stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'member'), person(ANN, 'Ann', 'member')]);
  const [comment, attachment, milestone, label, view, relation] = [newId(), newId(), newId(), newId(), newId(), newId()];
  await t.asMiles('comment.create', { id: comment, issueId: t.secretIssue, body: 'Hush comment' });
  await t.asMiles('attachment.create', { id: attachment, issueId: t.secretIssue, kind: 'link', title: 'Hush link', url: 'https://example.com/hush' });
  await t.asMiles('milestone.create', { id: milestone, projectId: t.secret, name: 'Hush milestone' });
  await t.asMiles('label.create', { id: label, projectId: t.secret, name: 'Hush label', color: '#ff0000' });
  await t.asMiles('view.create', { id: view, projectId: t.secret, name: 'Hush view', query: {} });
  await t.asMiles('relation.create', { id: relation, issueId: t.openIssue, relatedIssueId: t.secretIssue, kind: 'blocks' });
  await t.asMiles('project.addMember', { projectId: t.secret, userId: ANN });
  // Dillon reads a SECRET issue while he has access, then loses it: his own marker for it is hidden too.
  await t.asMiles('project.addMember', { projectId: t.secret, userId: DILLON });
  const seen = await t.stub.currentSeq();
  expect(await t.asDillon('inbox.markRead', { issueIds: [t.secretIssue], seqs: [seen] })).toMatchObject({ ok: true });
  await t.asMiles('project.removeMember', { projectId: t.secret, userId: DILLON });
  // An issue moved out of SECRET keeps its old id SECRET-2 as an alias; then SECRET's key is renamed (a key alias).
  const movedOut = await t.issue(t.secret, 'Moved out');
  await t.asMiles('issue.move', { id: movedOut, projectId: t.open, aliasId: newId() });
  await t.asMiles('project.update', { id: t.secret, key: 'HUSH', aliasId: newId() });
  const openChild = await t.issue(t.open, 'Open child');
  await t.asMiles('issue.update', { id: openChild, parentId: t.secretIssue });
  return { ...t, comment, attachment, milestone, label, view, relation, movedOut, openChild };
}

/** A socket for `who` (role from its attachment), said hello at the current seq. */
async function live(stub: Stub, who: Actor, role: 'owner' | 'admin' | 'member', sessionId = `s-${who.id}`) {
  const socket = await connectDo(stub, { actor: who, role, sessionId });
  socket.send({ t: 'hello', seq: await stub.currentSeq(), schemaVersion: SCHEMA_VERSION });
  await socket.next('ready');
  return socket;
}

/** A fresh socket's answer to hello from `seq`: the first of reset, or changes then ready. */
async function helloFrom(stub: Stub, who: Actor, role: 'owner' | 'admin' | 'member', seq: number) {
  const socket = await connectDo(stub, { actor: who, role, sessionId: `h-${newId()}` });
  socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
  const deadline = Date.now() + 2000;
  for (;;) {
    if (socket.count('reset') > 0) return { socket, reset: await socket.next('reset') };
    if (socket.count('ready') > 0) {
      const changes = socket.count('changes') > 0 ? (await socket.next('changes')).changes : [];
      return { socket, changes, ready: await socket.next('ready') };
    }
    if (Date.now() > deadline) throw new Error('no answer to hello');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const quiet = () => new Promise((r) => setTimeout(r, 150));

describe('FM-131: snapshot leak', () => {
  it("Dillon's snapshot holds nothing of SECRET; Miles's holds it all", async () => {
    const t = await full();
    const d = await rows(t.stub, dillonSees);
    const m = await rows(t.stub, milesSees);
    const ids = (r: { id: string }[]) => r.map((x) => x.id);
    const secretStatuses = ids(m.statuses.filter((s) => s.projectId === t.secret));
    expect(secretStatuses.length).toBeGreaterThan(0);
    const hidden: [keyof typeof d, string[]][] = [
      ['projects', [t.secret]],
      ['statuses', secretStatuses],
      ['issues', [t.secretIssue]],
      ['comments', [t.comment]],
      ['attachments', [t.attachment]],
      ['milestones', [t.milestone]],
      ['labels', [t.label]],
      ['views', [t.view]],
      ['relations', [t.relation]],
      ['keyAliases', ids(m.keyAliases.filter((a) => a.projectId === t.secret))],
      ['projectMembers', ids(m.projectMembers.filter((p) => p.projectId === t.secret))],
      ['issueAliases', ids(m.issueAliases.filter((a) => a.legacyId.startsWith('SECRET-')))],
    ];
    for (const [table, list] of hidden) {
      expect(list.length, table).toBeGreaterThan(0);
      for (const id of list) {
        expect(ids(d[table] as { id: string }[]), `${table} ${id}`).not.toContain(id);
        expect(ids(m[table] as { id: string }[]), `${table} ${id}`).toContain(id);
      }
    }
    // Dillon's own marker for the SECRET issue is left out; Miles (no markers of his) has none either way.
    expect((await rows(t.stub, { userId: DILLON, role: 'admin' })).inboxReads.map((r) => r.issueId)).toEqual([t.secretIssue]);
    expect(d.inboxReads).toEqual([]);
    // The OPEN child of a SECRET parent keeps its parentId; the moved-out issue is there under OPEN.
    expect((d.issues as IssueRow[]).find((i) => i.id === t.openChild)!.parentId).toBe(t.secretIssue);
    expect((d.issues as IssueRow[]).find((i) => i.id === t.movedOut)!.projectId).toBe(t.open);
    const text = JSON.stringify(d);
    for (const word of ['SECRET', 'HUSH', 'Hush']) expect(text).not.toContain(word);
    // System and tests (no viewer) get everything, without markers.
    const all = await rows(t.stub);
    expect(ids(all.issues)).toContain(t.secretIssue);
    expect(all.inboxReads).toEqual([]);
  });
});

describe('FM-132: stream leak', () => {
  it('broadcast: Dillon gets a SECRET edit as a placeholder with the same seq; OPEN edits arrive intact; no stamps', async () => {
    const t = await seeded();
    const m = await live(t.stub, miles, 'owner');
    const d = await live(t.stub, dillon, 'member');
    await t.asMiles('issue.update', { id: t.secretIssue, title: 'Hush hush' });
    const [mine, his] = [await m.next('changes'), await d.next('changes')];
    expect(his.seq).toBe(mine.seq);
    expect(mine.changes).toMatchObject([{ entityId: t.secretIssue, op: 'update' }]);
    expect(his.changes).toEqual([placeholderOf(mine.changes[0].seq)]);
    await t.asMiles('issue.update', { id: t.openIssue, title: 'Open and plain' });
    const [mine2, his2] = [await m.next('changes'), await d.next('changes')];
    expect(his2).toEqual(mine2);
    expect(his2.changes).toMatchObject([{ entityId: t.openIssue, op: 'update', diff: { title: ['Open work', 'Open and plain'] } }]);
    for (const frame of [mine, his, mine2, his2]) expect(JSON.stringify(frame)).not.toContain('scope');
  });

  it('catch-up: hello from Dillon after SECRET edits gets placeholders, contiguous with the OPEN ones', async () => {
    const t = await seeded();
    const from = await t.stub.currentSeq();
    await t.asMiles('issue.update', { id: t.secretIssue, title: 'One' });
    await t.asMiles('comment.create', { id: newId(), issueId: t.secretIssue, body: 'Two' });
    await t.asMiles('issue.update', { id: t.openIssue, title: 'Three' });
    const answer = await helloFrom(t.stub, dillon, 'member', from);
    expect(answer.reset).toBeUndefined();
    const changes = answer.changes!;
    expect(changes.map((c) => c.seq)).toEqual([from + 1, from + 2, from + 3]);
    expect(changes.slice(0, 2)).toEqual([placeholderOf(from + 1), placeholderOf(from + 2)]);
    expect(changes[2]).toMatchObject({ entityId: t.openIssue, op: 'update' });
    expect(JSON.stringify(changes)).not.toContain('scope');
    // Miles gets the real thing.
    const his = await helloFrom(t.stub, miles, 'owner', from);
    expect(his.changes!.map((c) => c.op)).toEqual(['update', 'insert', 'update']);
  });

  it('a member who joined after the restriction says hello from 0: full history, SECRET only as placeholders', async () => {
    const t = await seeded();
    const late: Actor = { kind: 'user', id: ANN, name: 'Ann' };
    await t.stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'member'), person(ANN, 'Ann', 'member')]);
    const current = await t.stub.currentSeq();
    const answer = await helloFrom(t.stub, late, 'member', 0);
    expect(answer.reset).toBeUndefined();
    expect(answer.changes!.map((c) => c.seq)).toEqual(Array.from({ length: current }, (_, i) => i + 1));
    const text = JSON.stringify(answer.changes);
    expect(text).not.toContain(t.secret);
    expect(text).not.toContain(t.secretIssue);
    expect(text).not.toContain('SECRET');
    expect(text).toContain(t.openIssue);
  });

  it('purge deletes of a SECRET issue are stamped from the rows before removal and reach Dillon only as placeholders', async () => {
    const t = await seeded();
    const comment = newId();
    await t.asMiles('comment.create', { id: comment, issueId: t.secretIssue, body: 'Gone soon' });
    await t.asMiles('issue.delete', { id: t.secretIssue });
    const d = await live(t.stub, dillon, 'member');
    const m = await live(t.stub, miles, 'owner');
    const from = await t.stub.currentSeq();
    const result = await t.stub.purge(Date.now() + 31 * 24 * 60 * 60 * 1000);
    expect(result.purgedIssues).toBe(1);
    const mine = await m.next('changes');
    expect(mine.changes.some((c) => c.op === 'delete' && c.entityId === comment)).toBe(true);
    const his = await d.next('changes');
    expect(his.changes).toEqual(mine.changes.map((c) => placeholderOf(c.seq)));
    const log = (await t.stub.changesSince(from)) as unknown as { entityId: string; op: string; scopeBefore: string[] | null; scopeAfter: string[] | null }[];
    for (const c of log.filter((x) => x.op === 'delete')) {
      expect(c.scopeBefore, c.entityId).toEqual([t.secret]);
      expect(c.scopeAfter, c.entityId).toEqual([t.secret]);
    }
  });

  it("a restricted project's move out reaches Dillon only as placeholders, and its key's tombstone stays hidden from him", async () => {
    const t = await seeded();
    const d = await live(t.stub, dillon, 'member');
    const m = await live(t.stub, miles, 'owner');
    const moveId = newId();
    expect(await t.stub.exportProject(t.secret, moveId, 'here')).toMatchObject({ ok: true });
    expect(await t.stub.finishMoveOut(t.secret, moveId)).toMatchObject({ removedRows: expect.any(Number) });
    const mine = await m.next('changes');
    expect(mine.changes.some((c) => c.entityType === 'keyAliases' && c.op === 'insert')).toBe(true);
    const his = await d.next('changes');
    expect(his.changes).toEqual(mine.changes.map((c) => placeholderOf(c.seq)));
    const snapshot = await rows(t.stub, dillonSees);
    expect(JSON.stringify(snapshot)).not.toContain('SECRET');
    expect((await rows(t.stub, milesSees)).keyAliases.map((a) => a.alias)).toContain('SECRET');
    // A replica from before the move catches up on placeholders too.
    const answer = await helloFrom(t.stub, dillon, 'member', mine.changes[0].seq - 1);
    expect(JSON.stringify(answer.changes)).not.toContain('SECRET');
    expect(JSON.stringify(answer.changes)).not.toContain(t.secretIssue);
  });

  it("an import's change rows are stamped from the imported rows", async () => {
    const src = await seeded();
    const moveId = newId();
    expect(await src.stub.exportProject(src.secret, moveId, 'here')).toMatchObject({ ok: true });
    const { stub: dst, info } = freshWorkspace();
    await dst.init(info);
    const imported = (await dst.importProject(moveId, info.slug, [DILLON])) as { ok: boolean; seq: number };
    expect(imported.ok).toBe(true);
    const log = (await dst.changesSince(0)) as unknown as { entityType: string; entityId: string; scopeBefore: string[] | null; scopeAfter: string[] | null }[];
    const moved = log.filter((c) => c.entityId === src.secretIssue || c.entityId === src.secret);
    expect(moved.length).toBeGreaterThan(0);
    for (const c of moved) expect([c.scopeBefore, c.scopeAfter], c.entityType).toEqual([[src.secret], [src.secret]]);
  });
});

describe('FM-133: transition', () => {
  it("Miles moving an OPEN issue into SECRET resets Dillon's socket; a hello from before it resets too", async () => {
    const t = await seeded();
    const m = await live(t.stub, miles, 'owner');
    const d = await live(t.stub, dillon, 'member');
    const before = await t.stub.currentSeq();
    await t.asMiles('issue.move', { id: t.openIssue, projectId: t.secret, aliasId: newId() });
    expect(await d.next('reset')).toEqual(ACCESS_RESET);
    expect(d.count('changes')).toBe(0);
    expect((await m.next('changes')).changes.some((c) => c.entityId === t.openIssue)).toBe(true);
    expect((await helloFrom(t.stub, dillon, 'member', before)).reset).toEqual(ACCESS_RESET);
    // From the current seq there's nothing to replay; his fresh snapshot no longer holds the issue.
    expect((await helloFrom(t.stub, dillon, 'member', await t.stub.currentSeq())).ready).toBeDefined();
    expect((await rows(t.stub, dillonSees)).issues.map((i) => i.id)).not.toContain(t.openIssue);
    // Miles never resets.
    expect((await helloFrom(t.stub, miles, 'owner', before)).reset).toBeUndefined();
    expect(m.count('reset')).toBe(0);
  });

  it('moving a SECRET issue into OPEN is a transition for Dillon too', async () => {
    const t = await seeded();
    const d = await live(t.stub, dillon, 'member');
    await t.asMiles('issue.move', { id: t.secretIssue, projectId: t.open, aliasId: newId() });
    expect(await d.next('reset')).toEqual(ACCESS_RESET);
    expect((await rows(t.stub, dillonSees)).issues.map((i) => i.id)).toContain(t.secretIssue);
  });
});

describe('FM-134: access change', () => {
  it("setVisibility resets Dillon's socket (not Miles's); a hello older than it resets too", async () => {
    const t = await seeded();
    const m = await live(t.stub, miles, 'owner');
    const d = await live(t.stub, dillon, 'member');
    const before = await t.stub.currentSeq();
    await t.asMiles('project.setVisibility', { id: t.secret, visibility: 'open' });
    expect(await d.next('reset')).toEqual(ACCESS_RESET);
    await m.next('changes');
    expect(m.count('reset')).toBe(0);
    expect((await helloFrom(t.stub, dillon, 'member', before)).reset).toEqual(ACCESS_RESET);
    expect((await helloFrom(t.stub, dillon, 'member', await t.stub.currentSeq())).ready).toBeDefined();
    expect((await rows(t.stub, dillonSees)).issues.map((i) => i.id)).toContain(t.secretIssue);
  });

  it('restricting resets the members it affects, even one with no socket open', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    await stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'member')]);
    const project = newId();
    const r = await stub.mutate({ mid: newId(), name: 'project.create', args: { id: project, name: 'Later', key: 'LATER', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 'owner', milesSees);
    expect(r.ok).toBe(true);
    const before = await stub.currentSeq();
    expect((await stub.mutate({ mid: newId(), name: 'project.setVisibility', args: { id: project, visibility: 'restricted' } }, miles, 'owner', milesSees)).ok).toBe(true);
    expect((await helloFrom(stub, dillon, 'member', before)).reset).toEqual(ACCESS_RESET);
    expect((await helloFrom(stub, miles, 'owner', before)).reset).toBeUndefined();
  });

  it("addMember resets Dillon and his next snapshot holds SECRET; removeMember resets him again", async () => {
    const t = await seeded();
    const d = await live(t.stub, dillon, 'member');
    await t.asMiles('project.addMember', { projectId: t.secret, userId: DILLON });
    expect(await d.next('reset')).toEqual(ACCESS_RESET);
    expect((await rows(t.stub, dillonSees)).issues.map((i) => i.id)).toContain(t.secretIssue);
    const d2 = await live(t.stub, dillon, 'member', 's-dillon-2');
    const before = await t.stub.currentSeq();
    await t.asMiles('project.removeMember', { projectId: t.secret, userId: DILLON });
    expect(await d2.next('reset')).toEqual(ACCESS_RESET);
    expect((await helloFrom(t.stub, dillon, 'member', before)).reset).toEqual(ACCESS_RESET);
    expect((await rows(t.stub, dillonSees)).issues.map((i) => i.id)).not.toContain(t.secretIssue);
  });

  it('refreshMember: member → admin and admin → member reset; admin → owner does not', async () => {
    const t = await seeded();
    const d = await live(t.stub, dillon, 'member');
    await t.stub.refreshMember(DILLON, 'admin');
    expect(await d.next('reset')).toEqual(ACCESS_RESET);
    await t.stub.refreshMember(DILLON, 'owner');
    await quiet();
    expect(d.count('reset')).toBe(0);
    await t.stub.refreshMember(DILLON, 'member');
    expect(await d.next('reset')).toEqual(ACCESS_RESET);
    // As a member again, a SECRET edit reaches him as a placeholder.
    await t.asMiles('issue.update', { id: t.secretIssue, title: 'After demotion' });
    expect((await d.next('changes')).changes[0]).toMatchObject({ op: 'skip', entityId: '' });
  });

  it("refreshMember across the line: a socket that hasn't said hello yet is reset on its first hello, even from the current seq", async () => {
    const t = await seeded();
    // The mirror already says admin, so only the socket's own role tells the crossing apart.
    await t.stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'admin')]);
    const socket = await connectDo(t.stub, { actor: dillon, role: 'member', sessionId: 's-pending' });
    await t.stub.refreshMember(DILLON, 'admin');
    const seq = await t.stub.currentSeq();
    socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
    expect(await socket.next('reset')).toEqual(ACCESS_RESET);
    expect(socket.count('ready')).toBe(0);
    socket.send({ t: 'hello', seq, schemaVersion: SCHEMA_VERSION });
    expect(await socket.next('ready')).toEqual({ t: 'ready', seq });
  });

  it('refreshMember with no socket open still resets an older replica (the mirror says the old role)', async () => {
    const t = await seeded();
    await t.asMiles('issue.update', { id: t.openIssue, title: 'Bump' });
    const before = (await t.stub.currentSeq()) - 1;
    await t.stub.refreshMember(DILLON, 'admin');
    expect((await helloFrom(t.stub, dillon, 'admin', before)).reset).toEqual(ACCESS_RESET);
    // The mirror catching up writes a reset at its own change, so even a replica at the old current seq refetches.
    const atRefresh = await t.stub.currentSeq();
    await t.stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'admin')]);
    expect((await helloFrom(t.stub, dillon, 'admin', atRefresh)).reset).toEqual(ACCESS_RESET);
    expect((await helloFrom(t.stub, dillon, 'admin', await t.stub.currentSeq())).ready).toBeDefined();
  });
});

describe('broadcast frames', () => {
  const countFrames = async (run: () => Promise<unknown>) => {
    const real = JSON.stringify;
    let frames = 0;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
      if ((value as { t?: string } | null)?.t === 'changes') frames++;
      return (real as (...a: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return frames;
  };

  it('no restricted project: one shared frame for owner and member alike', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    await stub.syncMembers([person(MILES, 'Miles', 'owner'), person(DILLON, 'Dillon', 'member')]);
    const m = await live(stub, miles, 'owner');
    const d = await live(stub, dillon, 'member');
    const frames = await countFrames(() => stub.mutate({ mid: newId(), name: 'project.create', args: { id: newId(), name: 'Open', key: 'OPEN', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 'owner', milesSees));
    expect(frames).toBe(1);
    expect(await d.next('changes')).toEqual(await m.next('changes'));
  });

  it('with a restricted project: owner and admin share one frame; the member gets his own', async () => {
    const t = await seeded();
    const ADMIN: Actor = { kind: 'user', id: newId(), name: 'Ada' };
    await live(t.stub, miles, 'owner');
    await live(t.stub, ADMIN, 'admin');
    const d = await live(t.stub, dillon, 'member');
    const frames = await countFrames(() => t.asMiles('issue.update', { id: t.secretIssue, title: 'x' }));
    expect(frames).toBe(2);
    expect((await d.next('changes')).changes[0].op).toBe('skip');
  });
});

describe('FM-136: history, activity, activity counts and inbox leak', () => {
  const AGENT: Actor = { kind: 'agent', id: 'token:1', name: 'Claude Code' };

  it('history: Dillon gets no event of SECRET and the cursor still advances; Miles gets them', async () => {
    const t = await seeded();
    await t.asMiles('issue.update', { id: t.secretIssue, estimate: 1 });
    await t.asMiles('issue.update', { id: t.secretIssue, estimate: 2 });
    await t.asMiles('issue.update', { id: t.openIssue, estimate: 3 });
    const ids = (page: { events: { issueId: string }[] }) => page.events.map((e) => e.issueId);
    const m = (await t.stub.issueHistory({ since: 0 }, milesSees)) as unknown as { events: { issueId: string }[]; next: number | null };
    expect(ids(m)).toContain(t.secretIssue);
    const d = (await t.stub.issueHistory({ since: 0 }, dillonSees)) as unknown as { events: { issueId: string }[]; next: number | null };
    expect(ids(d)).toContain(t.openIssue);
    expect(ids(d)).not.toContain(t.secretIssue);
    // A page of one scanned row that is all hidden returns no events but a cursor to continue from.
    const first = (await t.stub.issueHistory({ since: 0, limit: 1 }, dillonSees)) as unknown as { events: unknown[]; next: number | null };
    expect(first.next).not.toBeNull();
    const all: string[] = [];
    let after = 0;
    for (let i = 0; i < 50; i++) {
      const p = (await t.stub.issueHistory({ since: 0, after, limit: 1 }, dillonSees)) as unknown as { events: { issueId: string }[]; next: number | null };
      all.push(...ids(p));
      if (p.next === null) break;
      after = p.next;
    }
    expect(all).toEqual(ids(d));
  });

  it('activity counts: no hour or total of SECRET for Dillon; Miles unchanged', async () => {
    const t = await seeded();
    await t.asMiles('issue.update', { id: t.secretIssue, title: 'Hush again' });
    const m = (await t.stub.activityCounts({ since: 0 }, milesSees)) as unknown as { hours: { projectId: string | null; count: number }[] };
    const d = (await t.stub.activityCounts({ since: 0 }, dillonSees)) as unknown as { hours: { projectId: string | null; count: number }[] };
    const none = (await t.stub.activityCounts({ since: 0 })) as unknown as { hours: { projectId: string | null; count: number }[] };
    expect(m).toEqual(none);
    const sum = (h: { count: number }[]) => h.reduce((n, x) => n + x.count, 0);
    const secretCount = m.hours.filter((h) => h.projectId === t.secret).reduce((n, h) => n + h.count, 0);
    expect(secretCount).toBeGreaterThan(0);
    expect(d.hours.some((h) => h.projectId === t.secret)).toBe(false);
    expect(sum(d.hours)).toBe(sum(m.hours) - secretCount);
  });

  it('activity: a SECRET issue has no changes for Dillon; the OPEN issue keeps its own; Miles sees both', async () => {
    const t = await seeded();
    await t.asMiles('comment.create', { id: newId(), issueId: t.secretIssue, body: 'Hush comment' });
    await t.asMiles('issue.update', { id: t.openIssue, title: 'Open renamed' });
    const ofIssue = async (id: string, viewer: Viewer | null) => (await t.stub.activity({ issueId: id, limit: 50 }, viewer)) as unknown as { seq: number; entityType: string }[];
    expect((await ofIssue(t.secretIssue, milesSees)).length).toBeGreaterThan(1);
    expect(await ofIssue(t.secretIssue, dillonSees)).toEqual([]);
    expect((await ofIssue(t.openIssue, dillonSees)).length).toBe((await ofIssue(t.openIssue, milesSees)).length);
    const everything = (await t.stub.activity({ limit: 200 }, dillonSees)) as unknown as object[];
    expect(JSON.stringify(everything)).not.toMatch(/SECRET|Hush|Secret work/);
    expect(JSON.stringify(everything)).not.toContain('scopeAfter');
    // Hidden rows don't eat the limit.
    for (let i = 0; i < 5; i++) await t.asMiles('issue.update', { id: t.secretIssue, title: `Hush ${i}` });
    expect((await t.stub.activity({ limit: 3 }, dillonSees)).length).toBe(3);
  });

  it('activity counts: a change visible when made, on an issue since moved into SECRET, does not name SECRET to Dillon', async () => {
    const t = await seeded();
    const moving = await t.issue(t.open, 'Moving');
    expect(await t.asDillon('issue.update', { id: moving, title: 'Dillon edit' })).toMatchObject({ ok: true });
    await t.asMiles('issue.move', { id: moving, projectId: t.secret, aliasId: newId() });
    const m = (await t.stub.activityCounts({ since: 0 }, milesSees)) as unknown as { hours: { projectId: string | null }[] };
    const d = (await t.stub.activityCounts({ since: 0 }, dillonSees)) as unknown as { hours: { projectId: string | null }[] };
    expect(m.hours.some((h) => h.projectId === t.secret)).toBe(true);
    expect(JSON.stringify(d)).not.toContain(t.secret);
  });

  it('activity: a restricted viewer scans at most 5,000 rows', async () => {
    const t = await seeded();
    await runInDurableObject(t.stub, (_i, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < 5200; i++) sql.exec("INSERT INTO changes (ts, mid, actor, mutation, entityType, entityId, op, diff, scopeBefore, scopeAfter) VALUES (1, NULL, '{\"kind\":\"user\",\"id\":\"x\",\"name\":\"X\"}', 'm', 'issues', 'hid', 'update', '{}', '[\"" + t.secret + "\"]', '[\"" + t.secret + "\"]')");
    });
    // The visible OPEN changes are older than 5,200 hidden rows: past the budget, so not found; Miles still finds them.
    const d = (await t.stub.activity({ limit: 200 }, dillonSees)) as unknown as unknown[];
    expect(d).toEqual([]);
    expect((await t.stub.activity({ limit: 200 }, milesSees)).length).toBe(200);
  });

  it('inbox: Dillon sees no SECRET issue though an agent changed it; with access he does', async () => {
    const t = await seeded();
    await t.stub.mutate({ mid: newId(), name: 'issue.update', args: { id: t.secretIssue, priority: 2 } }, AGENT, 'owner', milesSees);
    await t.stub.mutate({ mid: newId(), name: 'issue.update', args: { id: t.openIssue, priority: 2 } }, AGENT, 'owner', milesSees);
    const titles = async (viewer: Viewer) => ((await t.stub.inbox({ userId: viewer.userId, since: 0, viewer })) as unknown as { items: { title: string }[] }).items.map((i) => i.title);
    // Dillon joined at 1000 in the mirror, so everything counts for him.
    expect(await titles(dillonSees)).toEqual(['Open work']);
    await t.asMiles('project.addMember', { projectId: t.secret, userId: DILLON });
    expect((await titles(dillonSees)).sort()).toEqual(['Open work', 'Secret work']);
  });

  it('HTTP: a member gets 404 for a SECRET issue activity (like an unknown one), and snapshot, history, counts and inbox hold nothing of it', async () => {
    const owner = await signIn();
    const ws = owner.workspaces[0];
    const dana = await signIn();
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(ws.id, dana.user.id, 'member', Date.now()).run();
    const stub = workspaceStub(env, ws.id);
    await stub.init(ws);
    const me: Actor = { kind: 'user', id: owner.user.id, name: 'Owner' };
    const asOwner = async (name: string, args: unknown) => expect(await stub.mutate({ mid: newId(), name, args }, me, 'owner', { userId: owner.user.id, role: 'owner' }), name).toMatchObject({ ok: true });
    const secret = await seedProject(ws.id, 'Secret', 'SECRET');
    const open = await seedProject(ws.id, 'Open', 'OPEN');
    const secretIssue = await seedIssue(ws.id, secret, 'Secret work');
    const openIssue = await seedIssue(ws.id, open, 'Open work');
    await asOwner('project.setVisibility', { id: secret, visibility: 'restricted' });
    await asOwner('issue.update', { id: secretIssue, estimate: 1 });
    await stub.mutate({ mid: newId(), name: 'issue.update', args: { id: secretIssue, priority: 2 } }, AGENT, 'owner', { userId: owner.user.id, role: 'owner' });
    await stub.mutate({ mid: newId(), name: 'issue.update', args: { id: openIssue, priority: 2 } }, AGENT, 'owner', { userId: owner.user.id, role: 'owner' });
    const get = (cookie: string, path: string) => SELF.fetch(`${ORIGIN}/api/w/${ws.slug}${path}`, { headers: { Cookie: cookie } });
    expect((await get(owner.cookie, `/issues/${secretIssue}/activity`)).status).toBe(200);
    const hiddenRes = await get(dana.cookie, `/issues/${secretIssue}/activity`);
    const unknownRes = await get(dana.cookie, `/issues/${newId()}/activity`);
    expect(hiddenRes.status).toBe(404);
    expect(await hiddenRes.json()).toEqual(await unknownRes.json());
    expect((await get(dana.cookie, `/issues/${openIssue}/activity`)).status).toBe(200);
    for (const path of ['/snapshot', '/history?since=0', '/activity-counts?since=0', '/inbox']) {
      const text = await (await get(dana.cookie, path)).text();
      expect(text, path).not.toMatch(/Secret work/);
      expect(text, path).not.toContain(secretIssue);
      expect(text, path).not.toContain(secret);
      const own = await (await get(owner.cookie, path)).text();
      if (path !== '/snapshot') expect(own, path).toContain(path === '/activity-counts?since=0' ? secret : secretIssue);
    }
  });
});
