import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import { findIssue } from '../shared/queries';
import { SCHEMA_VERSION as BUNDLE_SCHEMA_VERSION } from '../shared/schema-version';
import { DO_MIGRATIONS, SCHEMA_VERSION, migrate } from '../worker/workspace/migrations';
import { SqliteTx } from '../worker/workspace/sqlite-tx';
import { SEES_ALL, OWNER, actor, createProject, freshWorkspace } from './helpers';

describe('WorkspaceDO', () => {
  it('init seeds the five issue types exactly once', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    await stub.init(info);
    const snap = await stub.snapshot();
    expect(snap.workspace).toEqual(info);
    expect(snap.rows.issueTypes.map((t) => t.name).sort()).toEqual(['Bug', 'Chore', 'Feature', 'Improvement', 'Task']);
    expect(snap.seq).toBe(5);
  });

  it('applies a mutation, assigns the issue number, and logs changes with mid and actor', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const mid = newId();
    const issueId = newId();
    const result = await stub.mutate({ mid, name: 'issue.create', args: { id: issueId, projectId, title: 'First' } }, actor, OWNER, SEES_ALL);
    expect(result).toMatchObject({ ok: true, duplicate: false });
    if (!result.ok) throw new Error('expected ok');
    expect(result.changes.length).toBe(2);
    expect(result.changes.every((c) => c.mid === mid && c.actor.id === 'user-1' && c.mutation === 'issue.create')).toBe(true);
    const snap = await stub.snapshot();
    expect(snap.rows.issues).toMatchObject([{ id: issueId, number: 1, title: 'First' }]);
    expect(snap.seq).toBe(result.seq);
  });

  it('FM-1: a resent mid is applied once and answered with the original seq', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const envelope = { mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'Once' } };
    const first = await stub.mutate(envelope, actor, OWNER, SEES_ALL);
    const second = await stub.mutate(envelope, actor, OWNER, SEES_ALL);
    expect(second).toMatchObject({ ok: true, duplicate: true, changes: [] });
    expect(second.ok && first.ok && second.seq === first.seq).toBe(true);
    expect((await stub.snapshot()).rows.issues).toHaveLength(1);
  });

  it('FM-2: a failure after a partial write persists nothing', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const before = await stub.snapshot();
    const dup = newId();
    const result = await stub.mutate(
      { mid: newId(), name: 'project.create', args: { id: newId(), name: 'Broken', key: 'BROKEN', statusIds: [dup, dup, newId(), newId(), newId(), newId()] } },
      actor, OWNER, SEES_ALL,
    );
    expect(result).toMatchObject({ ok: false, code: 'conflict' });
    const after = await stub.snapshot();
    expect(after.rows.projects).toEqual([]);
    expect(after.rows.statuses).toEqual([]);
    expect(after.seq).toBe(before.seq);
  });

  it('FM-3: invalid args are rejected with the field path and nothing is logged', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const seq = await stub.currentSeq();
    const result = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: '' } }, actor, OWNER, SEES_ALL);
    expect(result).toMatchObject({ ok: false, code: 'invalid', message: 'title: Title is required.' });
    expect(await stub.currentSeq()).toBe(seq);
  });

  it('FM-6: concurrent creates in one project get distinct sequential numbers', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: `#${i}` } }, actor, OWNER, SEES_ALL)),
    );
    const numbers = (await stub.snapshot()).rows.issues.map((i) => i.number).sort((a, b) => a! - b!);
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('FM-9: changesSince returns null past the catch-up limit and the tail otherwise', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    expect(await stub.changesSince(0, 2)).toBeNull();
    expect((await stub.changesSince(3, 2))!.map((c) => c.seq)).toEqual([4, 5]);
  });
});

describe('WorkspaceDO idempotency and activity', () => {
  const agent = { kind: 'agent', id: 'client-1', name: 'Claude Code' } as const;

  it('returns entityId for creates and replays an idempotent write without applying it twice (review focus 1)', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const first = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'Once' } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:k1', fingerprint: 'fp-once' });
    expect(first).toMatchObject({ ok: true, duplicate: false });
    if (!first.ok) throw new Error('expected ok');
    // A retry generates a fresh mid and a fresh issue id: only the key ties it to the first call.
    const retry = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId, title: 'Once' } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:k1', fingerprint: 'fp-once' });
    expect(retry).toMatchObject({ ok: true, duplicate: true, entityId: first.entityId, seq: first.seq, changes: [] });
    expect((await stub.snapshot()).rows.issues).toHaveLength(1);
  });

  it('refuses an idempotency key reused for a different mutation', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const issueId = newId();
    const first = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issueId, projectId, title: 'Keyed' } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:shared', fingerprint: 'fp-shared' });
    expect(first).toMatchObject({ ok: true });
    const other = await stub.mutate({ mid: newId(), name: 'comment.create', args: { id: newId(), issueId, body: 'hi' } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:shared', fingerprint: 'fp-shared' });
    expect(other).toEqual({ ok: false, code: 'conflict', message: 'That idempotency_key was already used for a different change. Use a new key.' });
    expect((await stub.snapshot()).rows.comments).toHaveLength(0);
  });

  it('refuses an idempotency key reused for the same mutation with a different fingerprint (final review)', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const issueId = newId();
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issueId, projectId, title: 'Keyed' } }, actor, OWNER, SEES_ALL);
    const first = await stub.mutate({ mid: newId(), name: 'issue.update', args: { id: issueId, priority: 2 } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:upd', fingerprint: 'fp-high' });
    expect(first).toMatchObject({ ok: true, duplicate: false });
    const replay = await stub.mutate({ mid: newId(), name: 'issue.update', args: { id: issueId, priority: 2 } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:upd', fingerprint: 'fp-high' });
    expect(replay).toMatchObject({ ok: true, duplicate: true });
    const other = await stub.mutate({ mid: newId(), name: 'issue.update', args: { id: issueId, priority: 4 } }, agent, OWNER, SEES_ALL, { idempotencyKey: 'client-1:upd', fingerprint: 'fp-low' });
    expect(other).toEqual({ ok: false, code: 'conflict', message: 'That idempotency_key was already used for a different change. Use a new key.' });
    expect((await stub.snapshot()).rows.issues.find((i) => i.id === issueId)!.priority).toBe(2);
  });

  it('activity for an issue includes its comments, newest first, filterable by actor kind and time', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const issueId = newId();
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issueId, projectId, title: 'Track me' } }, actor, OWNER, SEES_ALL);
    await stub.mutate({ mid: newId(), name: 'comment.create', args: { id: newId(), issueId, body: 'On it' } }, agent, OWNER, SEES_ALL);
    await stub.mutate({ mid: newId(), name: 'issue.update', args: { id: issueId, priority: 2 } }, agent, OWNER, SEES_ALL);
    const all = await stub.activity({ issueId });
    expect(all.map((c) => c.mutation)).toEqual(['issue.update', 'comment.create', 'issue.create']);
    expect((await stub.activity({ issueId, actorKind: 'agent' })).map((c) => c.mutation)).toEqual(['issue.update', 'comment.create']);
    expect(await stub.activity({ issueId, since: Date.now() + 60_000 })).toEqual([]);
    expect(await stub.activity({ issueId, limit: 1 })).toHaveLength(1);
  });

  it('activity for a project covers its issues and comments but not other projects', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const a = await createProject(stub, 'AAA');
    const b = await createProject(stub, 'BBB');
    const issueA = newId();
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issueA, projectId: a, title: 'In A' } }, actor, OWNER, SEES_ALL);
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId: b, title: 'In B' } }, actor, OWNER, SEES_ALL);
    await stub.mutate({ mid: newId(), name: 'comment.create', args: { id: newId(), issueId: issueA, body: 'note' } }, actor, OWNER, SEES_ALL);
    const changes = await stub.activity({ projectId: a });
    expect(changes.some((c) => c.entityType === 'issues' && c.diff.title?.[1] === 'In B')).toBe(false);
    expect(changes.some((c) => c.entityType === 'comments')).toBe(true);
    expect(changes.some((c) => c.entityType === 'issues' && c.entityId === issueA)).toBe(true);
  });

  it('v3: issues carry labelIds as an array and labels sync in the snapshot', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const issueId = newId();
    const r = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issueId, projectId, title: 'Labelled' } }, actor, OWNER, SEES_ALL);
    expect(r.ok).toBe(true);
    const snap = await stub.snapshot();
    expect(snap.rows.issues[0].labelIds).toEqual([]);
    expect(snap.rows.labels).toEqual([]);
  });

  it('v4: the snapshot carries relations, attachments and issueAliases (empty)', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const snap = await stub.snapshot();
    expect(snap.rows.relations).toEqual([]);
    expect(snap.rows.attachments).toEqual([]);
    expect(snap.rows.issueAliases).toEqual([]);
  });

  it('v4: attachments.meta reads back as an object and defaults to {}; legacyId is unique', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO attachments (id, issueId, kind, title, url, meta, createdAt, updatedAt) VALUES ('a1', 'i', 'pull_request', 'PR', 'https://x/pr/1', '{"state":"open"}', 1, 1)`,
      );
      sql.exec(`INSERT INTO attachments (id, issueId, kind, title, url, createdAt, updatedAt) VALUES ('a2', 'i', 'link', 'L', 'https://x', 1, 1)`);
      sql.exec(`INSERT INTO issueAliases (id, legacyId, issueId, createdAt, updatedAt) VALUES ('al1', 'OLD-1', 'i', 1, 1)`);
      expect(() => sql.exec(`INSERT INTO issueAliases (id, legacyId, issueId, createdAt, updatedAt) VALUES ('al2', 'OLD-1', 'j', 1, 1)`)).toThrow(/UNIQUE/);
    });
    const snap = await stub.snapshot();
    const byId = Object.fromEntries(snap.rows.attachments.map((a) => [a.id, a]));
    expect(byId.a1.meta).toEqual({ state: 'open' });
    expect(byId.a2.meta).toEqual({});
    expect(snap.rows.issueAliases).toMatchObject([{ legacyId: 'OLD-1', issueId: 'i' }]);
  });

  it('v5: the snapshot carries milestones, keyAliases and views (empty)', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const snap = await stub.snapshot();
    expect(snap.rows.milestones).toEqual([]);
    expect(snap.rows.keyAliases).toEqual([]);
    expect(snap.rows.views).toEqual([]);
  });

  it('v5: a view query reads back as an object (default {}), milestone description defaults to empty, alias is unique', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO views (id, name, projectId, query, sortOrder, createdAt, updatedAt) VALUES ('v1', 'Mine', NULL, '{"filters":{"assignee":"me"},"groupBy":"status","orderBy":"manual","layout":"list"}', 'a0', 1, 1)`,
      );
      sql.exec(`INSERT INTO views (id, name, sortOrder, createdAt, updatedAt) VALUES ('v2', 'Bare', 'a1', 1, 1)`);
      sql.exec(`INSERT INTO milestones (id, projectId, name, sortOrder, createdAt, updatedAt) VALUES ('m1', 'p', 'Beta', 'a0', 1, 1)`);
      sql.exec(`INSERT INTO keyAliases (id, alias, projectId, createdAt, updatedAt) VALUES ('k1', 'OLD', 'p', 1, 1)`);
      expect(() => sql.exec(`INSERT INTO keyAliases (id, alias, projectId, createdAt, updatedAt) VALUES ('k2', 'OLD', 'q', 1, 1)`)).toThrow(/UNIQUE/);
    });
    const snap = await stub.snapshot();
    const byId = Object.fromEntries(snap.rows.views.map((v) => [v.id, v]));
    expect(byId.v1.query).toEqual({ filters: { assignee: 'me' }, groupBy: 'status', orderBy: 'manual', layout: 'list' });
    expect(byId.v1.projectId).toBeNull();
    expect(byId.v2.query).toEqual({});
    expect(snap.rows.milestones).toMatchObject([{ id: 'm1', projectId: 'p', name: 'Beta', description: '', startDate: null, targetDate: null }]);
    expect(snap.rows.keyAliases).toMatchObject([{ alias: 'OLD', projectId: 'p' }]);
  });

  it('v5: activity for a project includes its milestone changes; for an issue, only its own milestoneId changes, not the milestone\'s; keyAliases never', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const otherProject = await createProject(stub, 'OTH');
    const [inMs, outMs, msIn, msOut, msOther] = [newId(), newId(), newId(), newId(), newId()];
    const run = (name: string, args: Record<string, unknown>) => stub.mutate({ mid: newId(), name, args }, actor, OWNER, SEES_ALL);
    for (const id of [inMs, outMs]) await run('issue.create', { id, projectId, title: id });
    await run('milestone.create', { id: msIn, projectId, name: 'In' });
    await run('milestone.create', { id: msOut, projectId, name: 'Out' });
    await run('milestone.create', { id: msOther, projectId: otherProject, name: 'Other' });
    await run('issue.update', { id: inMs, milestoneId: msIn });
    // A change to the milestone itself (after the issue joined it) belongs to the milestone, not the issue.
    await run('milestone.update', { id: msIn, name: 'In, renamed' });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO changes (ts, mid, actor, mutation, entityType, entityId, op, diff) VALUES (?, 'm', ?, 'x', 'keyAliases', 'ka', 'insert', '{}')`,
        Date.now(), JSON.stringify(actor),
      );
    });
    const forProject = (await stub.activity({ projectId })).filter((c) => c.entityType === 'milestones').map((c) => c.entityId).sort();
    expect(forProject).toEqual([msIn, msIn, msOut].sort());
    const forIssue = await stub.activity({ issueId: inMs });
    expect(forIssue.filter((c) => c.entityType === 'milestones')).toEqual([]);
    expect(forIssue.some((c) => c.entityType === 'issues' && c.entityId === inMs && 'milestoneId' in (c.diff ?? {}))).toBe(true);
    expect((await stub.activity({ issueId: outMs })).filter((c) => c.entityType === 'milestones')).toEqual([]);
    expect((await stub.activity({})).some((c) => c.entityType === 'keyAliases')).toBe(false);
  });

  it('FM-41: activity for an issue (and its project) includes relation and attachment changes touching it, and none for others', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const [a, b, c] = [newId(), newId(), newId()];
    for (const id of [a, b, c]) await stub.mutate({ mid: newId(), name: 'issue.create', args: { id, projectId, title: id } }, actor, OWNER, SEES_ALL);
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`INSERT INTO relations (id, issueId, relatedIssueId, kind, createdAt, updatedAt) VALUES ('r-ab', ?, ?, 'blocks', 1, 1)`, a, b);
      sql.exec(`INSERT INTO attachments (id, issueId, kind, title, url, createdAt, updatedAt) VALUES ('att-c', ?, 'link', 'L', 'https://x', 1, 1)`, c);
      const log = (type: string, id: string) =>
        sql.exec(
          `INSERT INTO changes (ts, mid, actor, mutation, entityType, entityId, op, diff) VALUES (?, 'm', ?, 'x', ?, ?, 'insert', '{}')`,
          Date.now(), JSON.stringify(actor), type, id,
        );
      log('relations', 'r-ab');
      log('attachments', 'att-c');
    });
    const forA = await stub.activity({ issueId: a });
    expect(forA.some((x) => x.entityType === 'relations' && x.entityId === 'r-ab')).toBe(true);
    expect(forA.some((x) => x.entityType === 'attachments')).toBe(false);
    const forB = await stub.activity({ issueId: b });
    expect(forB.some((x) => x.entityType === 'relations' && x.entityId === 'r-ab')).toBe(true);
    const forC = await stub.activity({ issueId: c });
    expect(forC.some((x) => x.entityType === 'attachments' && x.entityId === 'att-c')).toBe(true);
    expect(forC.some((x) => x.entityType === 'relations')).toBe(false);
    const forProject = await stub.activity({ projectId });
    expect(forProject.filter((x) => x.entityType === 'relations' || x.entityType === 'attachments')).toHaveLength(2);
    const other = await createProject(stub, 'OTH');
    expect((await stub.activity({ projectId: other })).some((x) => x.entityType === 'relations' || x.entityType === 'attachments')).toBe(false);
    // Trash the issues the rows point at: activity must still list the relation (both ends) and the attachment (its owner).
    for (const id of [b, c]) await stub.mutate({ mid: newId(), name: 'issue.delete', args: { id } }, actor, OWNER, SEES_ALL);
    const afterA = await stub.activity({ issueId: a });
    expect(afterA.some((x) => x.entityType === 'relations' && x.entityId === 'r-ab')).toBe(true);
    const afterB = await stub.activity({ issueId: b });
    expect(afterB.some((x) => x.entityType === 'relations' && x.entityId === 'r-ab')).toBe(true);
    const afterC = await stub.activity({ issueId: c });
    expect(afterC.some((x) => x.entityType === 'attachments' && x.entityId === 'att-c')).toBe(true);
    expect((await stub.activity({ projectId })).filter((x) => x.entityType === 'relations' || x.entityType === 'attachments')).toHaveLength(2);
  });

  it('FM-37: a parent cycle is rejected by the server and nothing is written', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const projectId = await createProject(stub);
    const [a, b, c] = [newId(), newId(), newId()];
    for (const id of [a, b, c]) await stub.mutate({ mid: newId(), name: 'issue.create', args: { id, projectId, title: id } }, actor, OWNER, SEES_ALL);
    const setParent = (id: string, parentId: string) => stub.mutate({ mid: newId(), name: 'issue.update', args: { id, parentId } }, actor, OWNER, SEES_ALL);
    expect(await setParent(b, a)).toMatchObject({ ok: true });
    expect(await setParent(c, b)).toMatchObject({ ok: true });
    const before = await stub.snapshot();
    // Each client saw an acyclic tree; the server sees the real one and refuses the edge that closes the loop.
    expect(await setParent(a, c)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringMatching(/loop/) });
    expect(await setParent(a, a)).toMatchObject({ ok: false, code: 'invalid', message: "An issue can't be its own parent." });
    const after = await stub.snapshot();
    expect(after.seq).toBe(before.seq);
    expect(after.rows.issues.find((i) => i.id === a)!.parentId).toBeNull();
  });

  it('FM-38: moving an issue gives it a new number and makes the old id resolvable from the snapshot', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const from = await createProject(stub);
    const to = await createProject(stub, 'REKKY');
    const [first, moved] = [newId(), newId()];
    for (const id of [first, moved]) await stub.mutate({ mid: newId(), name: 'issue.create', args: { id, projectId: from, title: id } }, actor, OWNER, SEES_ALL);
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: newId(), projectId: to, title: 'already there' } }, actor, OWNER, SEES_ALL);
    const aliasId = newId();
    const mid = newId();
    const result = await stub.mutate({ mid, name: 'issue.move', args: { id: moved, projectId: to, aliasId } }, actor, OWNER, SEES_ALL);
    expect(result).toMatchObject({ ok: true, duplicate: false });
    // The result is about the issue, not the alias row the move also inserted.
    expect(result.ok && result.entityId).toBe(moved);
    // A resend of the same move is applied once: one alias, one number.
    expect(await stub.mutate({ mid, name: 'issue.move', args: { id: moved, projectId: to, aliasId } }, actor, OWNER, SEES_ALL)).toMatchObject({ ok: true, duplicate: true });
    const snap = await stub.snapshot();
    expect(snap.rows.issues.find((i) => i.id === moved)).toMatchObject({ projectId: to, number: 2 });
    expect(snap.rows.projects.find((p) => p.id === to)!.nextNumber).toBe(3);
    expect(snap.rows.issueAliases).toMatchObject([{ id: aliasId, legacyId: 'EVERDRIFT-2', issueId: moved }]);
    const store = MemoryStore.fromRows(snap.rows);
    expect(findIssue(store, 'EVERDRIFT-2')?.id).toBe(moved);
    expect(findIssue(store, 'EVERDRIFT-1')?.id).toBe(first);
    // The move appears in the moved issue's own activity.
    const feed = await stub.activity({ issueId: moved });
    expect(feed.some((c) => c.mutation === 'issue.move' && c.entityType === 'issues')).toBe(true);
    // Workspace- and project-wide listings show the move once, on the issue: never the alias row it inserted.
    expect((await stub.activity({})).some((c) => c.mutation === 'issue.move' && c.entityType === 'issues')).toBe(true);
    for (const q of [{}, { projectId: from }, { projectId: to }]) {
      expect((await stub.activity(q)).filter((c) => c.entityType === 'issueAliases'), JSON.stringify(q)).toEqual([]);
    }
  });

  it('FM-38: a move refused on the server (same project, trashed issue) writes no alias and burns no number', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const from = await createProject(stub);
    const to = await createProject(stub, 'REKKY');
    const id = newId();
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id, projectId: from, title: 'x' } }, actor, OWNER, SEES_ALL);
    expect(await stub.mutate({ mid: newId(), name: 'issue.move', args: { id, projectId: from, aliasId: newId() } }, actor, OWNER, SEES_ALL)).toMatchObject({ ok: false, code: 'invalid' });
    await stub.mutate({ mid: newId(), name: 'issue.delete', args: { id } }, actor, OWNER, SEES_ALL);
    expect(await stub.mutate({ mid: newId(), name: 'issue.move', args: { id, projectId: to, aliasId: newId() } }, actor, OWNER, SEES_ALL)).toMatchObject({ ok: false, code: 'invalid' });
    const snap = await stub.snapshot();
    expect(snap.rows.issueAliases).toEqual([]);
    expect(snap.rows.projects.find((p) => p.id === to)!.nextNumber).toBe(1);
  });

  it('v3 migration backfills labelIds = [] on issues that existed at v2', async () => {
    const { stub } = freshWorkspace();
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() => {
        // Rebuild the production v2 state: drop everything the constructor migrated, replay entries 0-1 only.
        const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").toArray();
        for (const { name } of tables) sql.exec(`DROP TABLE ${name}`);
        sql.exec('CREATE TABLE _schema (version INTEGER NOT NULL)');
        sql.exec('INSERT INTO _schema (version) VALUES (0)');
        DO_MIGRATIONS.slice(0, 2).forEach((m, v) => {
          sql.exec(m);
          sql.exec('UPDATE _schema SET version = ?', v + 1);
        });
        sql.exec(
          `INSERT INTO issues (id, projectId, number, title, description, typeId, statusId, priority, creatorId, sortOrder, createdAt, updatedAt)
           VALUES ('old-issue', 'p', 1, 'Old', '', 't', 's', 0, 'u', 'a0', 1, 1)`,
        );
      });
      expect(sql.exec<{ version: number }>('SELECT version FROM _schema').one().version).toBe(2);
      expect(sql.exec("SELECT 1 FROM pragma_table_info('issues') WHERE name = 'labelIds'").toArray()).toEqual([]);

      state.storage.transactionSync(() => migrate(sql));

      expect(sql.exec<{ version: number }>('SELECT version FROM _schema').one().version).toBe(SCHEMA_VERSION);
      const issue = new SqliteTx(sql).get('issues', 'old-issue');
      expect(issue?.title).toBe('Old');
      expect(issue?.labelIds).toEqual([]);
    });
  });

  it('v8 migration: every project is open, and change rows are stamped with their entity’s current project(s)', async () => {
    const { stub } = freshWorkspace();
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() => {
        // Rebuild the production v7 state: drop everything the constructor migrated, replay entries 0-6 only.
        const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").toArray();
        for (const { name } of tables) sql.exec(`DROP TABLE ${name}`);
        sql.exec('CREATE TABLE _schema (version INTEGER NOT NULL)');
        sql.exec('INSERT INTO _schema (version) VALUES (0)');
        DO_MIGRATIONS.slice(0, 7).forEach((m, v) => {
          sql.exec(m);
          sql.exec('UPDATE _schema SET version = ?', v + 1);
        });
        const t = 'createdAt, updatedAt';
        sql.exec(`INSERT INTO projects (id, name, key, description, color, state, nextNumber, sortOrder, ${t}) VALUES
          ('p1', 'One', 'ONE', '', '#fff', 'active', 3, 'a0', 1, 1), ('p2', 'Two', 'TWO', '', '#fff', 'active', 2, 'a1', 1, 1)`);
        sql.exec(`INSERT INTO statuses (id, projectId, name, color, category, sortOrder, ${t}) VALUES ('s1', 'p1', 'Todo', '#fff', 'unstarted', 'a0', 1, 1)`);
        sql.exec(`INSERT INTO issueTypes (id, name, icon, color, sortOrder, ${t}) VALUES ('t1', 'Task', 'check', '#fff', 'a0', 1, 1)`);
        sql.exec(`INSERT INTO issues (id, projectId, number, title, description, typeId, statusId, priority, creatorId, sortOrder, ${t}) VALUES
          ('i1', 'p1', 1, 'A', '', 't1', 's1', 0, 'u', 'a0', 1, 1), ('i2', 'p2', 1, 'B', '', 't1', 's1', 0, 'u', 'a0', 1, 1)`);
        sql.exec(`INSERT INTO comments (id, issueId, authorKind, authorId, authorName, body, ${t}) VALUES ('c1', 'i1', 'user', 'u', 'U', 'hi', 1, 1)`);
        sql.exec(`INSERT INTO attachments (id, issueId, kind, title, url, ${t}) VALUES ('a1', 'i2', 'link', 'L', 'https://x', 1, 1)`);
        sql.exec(`INSERT INTO relations (id, issueId, relatedIssueId, kind, ${t}) VALUES ('r1', 'i1', 'i2', 'blocks', 1, 1), ('r2', 'i1', 'i1', 'related', 1, 1), ('r3', 'i1', 'purged', 'related', 1, 1)`);
        // ia1: i1 came from TWO (both projects). ia2: DEUX is an old (soft-deleted) key of i2's own project. ia3: unknown key.
        sql.exec(`INSERT INTO issueAliases (id, legacyId, issueId, ${t}) VALUES ('ia1', 'TWO-9', 'i1', 1, 1), ('ia2', 'DEUX-4', 'i2', 1, 1), ('ia3', 'NOPE-1', 'i1', 1, 1)`);
        sql.exec(`INSERT INTO keyAliases (id, alias, projectId, ${t}, deletedAt) VALUES ('ka1', 'DEUX', 'p2', 1, 1, 5)`);
        sql.exec(`INSERT INTO milestones (id, projectId, name, sortOrder, ${t}) VALUES ('m1', 'p2', 'M', 'a0', 1, 1)`);
        sql.exec(`INSERT INTO labels (id, name, color, projectId, ${t}) VALUES ('l-ws', 'W', '#fff', NULL, 1, 1), ('l-p', 'P', '#fff', 'p1', 1, 1)`);
        sql.exec(`INSERT INTO views (id, name, projectId, sortOrder, ${t}) VALUES ('v-ws', 'W', NULL, 'a0', 1, 1), ('v-p', 'P', 'p2', 'a1', 1, 1)`);
        sql.exec(`INSERT INTO inboxReads (id, userId, issueId, readSeq, ${t}) VALUES ('u:i2', 'u', 'i2', 3, 1, 1)`);
        sql.exec(`INSERT INTO members (id, name, email, role, ${t}) VALUES ('u', 'U', 'u@x', 'owner', 1, 1)`);
        const changes: [string, string, string][] = [
          ['projects', 'p1', 'insert'], ['statuses', 's1', 'insert'], ['issueTypes', 't1', 'insert'], ['issues', 'i1', 'update'],
          ['comments', 'c1', 'insert'], ['attachments', 'a1', 'insert'], ['relations', 'r1', 'insert'], ['relations', 'r2', 'insert'], ['relations', 'r3', 'insert'],
          ['issueAliases', 'ia1', 'insert'], ['issueAliases', 'ia2', 'insert'], ['issueAliases', 'ia3', 'insert'], ['keyAliases', 'ka1', 'update'],
          ['milestones', 'm1', 'insert'], ['labels', 'l-ws', 'insert'], ['labels', 'l-p', 'insert'], ['views', 'v-ws', 'insert'], ['views', 'v-p', 'insert'],
          ['inboxReads', 'u:i2', 'insert'], ['members', 'u', 'insert'],
          // A purged issue and its comment: the rows are gone, so no stamp (fail closed). Redacted rows are 'skip'.
          ['issues', 'purged', 'skip'], ['comments', 'purged-comment', 'skip'],
        ];
        changes.forEach(([entityType, entityId, op], i) =>
          sql.exec(`INSERT INTO changes (seq, ts, actor, mutation, entityType, entityId, op, diff) VALUES (?, 1, '{}', 'x', ?, ?, ?, '{}')`, i + 1, entityType, entityId, op),
        );
      });
      expect(sql.exec<{ version: number }>('SELECT version FROM _schema').one().version).toBe(7);

      state.storage.transactionSync(() => migrate(sql));

      expect(sql.exec<{ version: number }>('SELECT version FROM _schema').one().version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(8);
      const tx = new SqliteTx(sql);
      expect(tx.find('projects').map((p) => p.visibility)).toEqual(['open', 'open']);
      expect(tx.find('projectMembers')).toEqual([]);
      expect(sql.exec('SELECT * FROM accessResets').toArray()).toEqual([]);
      const stamps = Object.fromEntries(
        sql.exec<{ entityId: string; scopeBefore: string | null; scopeAfter: string | null }>('SELECT entityId, scopeBefore, scopeAfter FROM changes').toArray().map((r) => {
          expect(r.scopeBefore, r.entityId).toBe(r.scopeAfter);
          return [r.entityId, r.scopeAfter === null ? null : JSON.parse(r.scopeAfter)];
        }),
      );
      expect(stamps).toEqual({
        p1: ['p1'], s1: ['p1'], t1: [], i1: ['p1'], c1: ['p1'], a1: ['p2'], r1: ['p1', 'p2'], r2: ['p1'], r3: null,
        ia1: ['p1', 'p2'], ia2: ['p2'], ia3: ['p1'], ka1: ['p2'], m1: ['p2'], 'l-ws': [], 'l-p': ['p1'], 'v-ws': [], 'v-p': ['p2'],
        'u:i2': ['p2'], u: [], purged: null, 'purged-comment': null,
      });
    });
  });
});

describe('project key aliases', () => {
  it('FM-46: X to Y to X to Y renames succeed in real SQLite, and old ids resolve from the snapshot', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const project = await createProject(stub, 'EVERDRIFT');
    const other = await createProject(stub, 'REKKY');
    const issue = newId();
    await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issue, projectId: project, title: 'First' } }, actor, OWNER, SEES_ALL);
    const rename = (key: string) => stub.mutate({ mid: newId(), name: 'project.update', args: { id: project, key, aliasId: newId() } }, actor, OWNER, SEES_ALL);
    for (const key of ['DRIFT', 'EVERDRIFT', 'DRIFT', 'EVERDRIFT', 'DRIFT']) expect(await rename(key), key).toMatchObject({ ok: true });
    // Another project may not take either key, and a second live row for an alias cannot exist.
    expect(await stub.mutate({ mid: newId(), name: 'project.update', args: { id: other, key: 'EVERDRIFT', aliasId: newId() } }, actor, OWNER, SEES_ALL)).toMatchObject({
      ok: false, code: 'conflict', message: 'Key EVERDRIFT is an old key of EVERDRIFT.',
    });
    const snap = await stub.snapshot();
    expect(snap.rows.projects.find((p) => p.id === project)!.key).toBe('DRIFT');
    // One row per alias, ever (revived, never duplicated); the live one is the key just left.
    expect(snap.rows.keyAliases.map((a) => a.alias).sort()).toEqual(['DRIFT', 'EVERDRIFT']);
    expect(snap.rows.keyAliases.filter((a) => a.deletedAt === null).map((a) => a.alias)).toEqual(['EVERDRIFT']);
    const store = MemoryStore.fromRows(snap.rows);
    for (const ref of ['EVERDRIFT-1', 'DRIFT-1', 'everdrift-1-first']) expect(findIssue(store, ref)?.id, ref).toBe(issue);
    // A moved-out issue keeps its original id through the renames (I2).
    expect(await stub.mutate({ mid: newId(), name: 'issue.move', args: { id: issue, projectId: other, aliasId: newId() } }, actor, OWNER, SEES_ALL)).toMatchObject({ ok: true });
    expect(await rename('EVERDRIFT')).toMatchObject({ ok: true });
    const after = MemoryStore.fromRows((await stub.snapshot()).rows);
    for (const ref of ['EVERDRIFT-1', 'DRIFT-1']) expect(findIssue(after, ref)?.id, ref).toBe(issue);
  });
});

describe('inbox reads (v6)', () => {
  it('the snapshot carries inboxReads (empty) at schemaVersion 8', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const snap = await stub.snapshot();
    expect(snap.schemaVersion).toBe(8);
    expect(snap.rows.inboxReads).toEqual([]);
  });

  it('markRead through the DO writes one row per user and issue; the id is the primary key', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const issueId = newId();
    const projectId = await createProject(stub);
    expect(await stub.mutate({ mid: newId(), name: 'issue.create', args: { id: issueId, projectId, title: 'Read me' } }, actor, OWNER, SEES_ALL)).toMatchObject({ ok: true });
    const send = (args: unknown) => stub.mutate({ mid: newId(), name: 'inbox.markRead', args }, actor, OWNER, SEES_ALL);
    // FM-70: no marker for an issue that doesn't exist.
    expect(await send({ issueIds: [newId()], seqs: [5] })).toMatchObject({ ok: false, code: 'not_found' });
    expect(await send({ issueIds: [issueId], seqs: [5] })).toMatchObject({ ok: true });
    expect(await send({ issueIds: [issueId], seqs: [3] })).toMatchObject({ ok: true, changes: [] });
    expect(await send({ issueIds: [issueId], seqs: [9] })).toMatchObject({ ok: true });
    const snap = await stub.snapshot(SEES_ALL);
    expect(snap.rows.inboxReads).toMatchObject([{ id: `${actor.id}:${issueId}`, userId: actor.id, issueId, readSeq: 9 }]);
    await runInDurableObject(stub, (_instance, state) => {
      expect(() =>
        state.storage.sql.exec(`INSERT INTO inboxReads (id, userId, issueId, readSeq, createdAt, updatedAt) VALUES (?, 'u', 'i', 1, 1, 1)`, `${actor.id}:${issueId}`),
      ).toThrow(/UNIQUE|PRIMARY/);
    });
    // Agents have no inbox.
    const agent = { kind: 'agent' as const, id: 'claude', name: 'Claude' };
    expect(await stub.mutate({ mid: newId(), name: 'inbox.markRead', args: { issueIds: [issueId], seqs: [1] } }, agent, OWNER, SEES_ALL)).toMatchObject({
      ok: false,
      code: 'forbidden',
    });
  });

  it('inbox bookkeeping never appears in activity', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    await stub.mutate({ mid: newId(), name: 'inbox.markRead', args: { issueIds: [newId()], seqs: [2] } }, actor, OWNER, SEES_ALL);
    expect((await stub.activity({})).filter((c) => c.entityType === 'inboxReads')).toEqual([]);
  });

  it('SqliteTx.remove deletes a row and is a no-op for a missing one', async () => {
    const { stub, info } = freshWorkspace();
    await stub.init(info);
    const issueId = newId();
    await stub.mutate({ mid: newId(), name: 'inbox.markRead', args: { issueIds: [issueId], seqs: [2] } }, actor, OWNER, SEES_ALL);
    await runInDurableObject(stub, (_instance, state) => {
      const tx = new SqliteTx(state.storage.sql);
      tx.remove('inboxReads', `${actor.id}:${issueId}`);
      tx.remove('inboxReads', 'nope');
      expect(tx.find('inboxReads')).toEqual([]);
    });
  });
});

describe('schema version', () => {
  it('the version browsers are built for (shared/schema-version.ts) matches the DO migrations: bump it with every migration', () => {
    expect(SCHEMA_VERSION).toBe(DO_MIGRATIONS.length);
    expect(BUNDLE_SCHEMA_VERSION).toBe(SCHEMA_VERSION);
  });
});
