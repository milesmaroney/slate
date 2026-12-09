import { SELF, createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { newId } from '../shared/ids';
import { MemoryStore, applyChange } from '../shared/memory-store';
import { TABLE_NAMES } from '../shared/schema';
import { SCHEMA_VERSION } from '../worker/workspace/migrations';
import type { Actor, Change } from '../shared/tx';
import worker from '../worker/index';
import { SEES_ALL, OWNER, ORIGIN, callTool, connectDo, createToken, post, seedProject, signIn } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
const agent: Actor = { kind: 'agent', id: 'token:1', name: 'Claude Code' };
const sam: Actor = { kind: 'user', id: 'sam-the-reader', name: 'Sam' };

interface PurgeResult {
  purgedIssues: number;
  removedRows: number;
  changes: number;
  fileKeysDeleted: number;
  filesKept: number;
  orphansDeleted: number;
}

/** A signed-in person with a workspace and a project SLATE, and helpers to act in it. */
async function setup() {
  const me = await signIn();
  const ws = me.workspaces[0];
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
  await stub.init(ws);
  const mine: Actor = { kind: 'user', id: me.user.id, name: me.user.name };
  const projectId = await seedProject(ws.id, 'Slate', 'SLATE');
  const run = async (name: string, args: Record<string, unknown>, as: Actor = mine) => {
    const r = await stub.mutate({ mid: newId(), name, args }, as, OWNER, SEES_ALL);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  };
  const issue = async (title: string, extra: Record<string, unknown> = {}) => {
    const id = newId();
    await run('issue.create', { id, projectId, title, ...extra });
    return id;
  };
  const key = (attachmentId: string) => `ws/${ws.id}/${attachmentId}`;
  /** An uploaded file and its attachment row, as the browser makes them (PUT, then attachment.create). */
  const file = async (issueId: string, title = 'notes.txt') => {
    const id = newId();
    await env.FILES.put(key(id), `bytes of ${title}`);
    await run('attachment.create', { id, issueId, kind: 'file', title, url: `/api/w/${ws.slug}/files/${id}`, r2Key: key(id), size: 10, mime: 'text/plain' });
    return id;
  };
  const purge = async (now: number) => (await stub.purge(now)) as unknown as PurgeResult;
  const count = (sql: string, ...params: string[]) =>
    runInDurableObject(stub, (_i, state) => state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...params).one().n);
  const row = (table: string, id: string) =>
    runInDurableObject(stub, (_i, state) => state.storage.sql.exec<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = ?`, id).toArray()[0]);
  return { me, ws, stub, mine, run, issue, key, file, purge, count, row, projectId };
}

describe('trash purge', () => {
  it('hard-deletes an issue trashed over 30 days ago with its comments, relations, attachments, files, aliases and inbox markers', async () => {
    const t = await setup();
    const other = await seedProject(t.ws.id, 'Other', 'OTHER');
    const gone = await t.issue('Gone');
    const kept = await t.issue('Kept');
    const comment = newId();
    await t.run('comment.create', { id: comment, issueId: gone, body: 'first' });
    await t.run('comment.create', { id: newId(), issueId: gone, parentCommentId: comment, body: 'a reply' }, agent);
    const deletedComment = newId();
    await t.run('comment.create', { id: deletedComment, issueId: gone, body: 'deleted already' });
    await t.run('comment.delete', { id: deletedComment });
    await t.run('relation.create', { id: newId(), issueId: gone, relatedIssueId: kept, kind: 'blocks' });
    await t.run('relation.create', { id: newId(), issueId: kept, relatedIssueId: gone, kind: 'related' });
    const goneFile = await t.file(gone);
    const removedFile = await t.file(gone, 'removed.txt');
    await t.run('attachment.delete', { id: removedFile });
    await t.run('attachment.create', { id: newId(), issueId: gone, kind: 'link', title: 'Doc', url: 'https://example.com/doc' });
    const keptFile = await t.file(kept);
    await t.run('issue.move', { id: gone, projectId: other, aliasId: newId() });
    await t.run('inbox.markRead', { issueIds: [gone, kept], seqs: [1, 1] });
    await t.run('inbox.markRead', { issueIds: [gone], seqs: [1] }, sam);

    // Preconditions: everything the purge must remove exists.
    expect(await t.count('comments WHERE issueId = ?', gone)).toBe(3);
    expect(await t.count('relations WHERE issueId = ? OR relatedIssueId = ?', gone, gone)).toBe(2);
    expect(await t.count('attachments WHERE issueId = ?', gone)).toBe(3);
    expect(await t.count('issueAliases WHERE issueId = ?', gone)).toBe(1);
    expect(await t.count('inboxReads WHERE issueId = ?', gone)).toBe(2);
    expect(await env.FILES.head(t.key(goneFile))).not.toBeNull();
    expect(await env.FILES.head(t.key(removedFile))).not.toBeNull();

    await t.run('issue.delete', { id: gone });
    const result = await t.purge(Date.now() + 31 * DAY);

    expect(result).toMatchObject({ purgedIssues: 1, fileKeysDeleted: 2, filesKept: 0 });
    expect(await t.row('issues', gone)).toBeUndefined();
    expect(await t.count('comments WHERE issueId = ?', gone)).toBe(0);
    expect(await t.count('relations WHERE issueId = ? OR relatedIssueId = ?', gone, gone)).toBe(0);
    expect(await t.count('attachments WHERE issueId = ?', gone)).toBe(0);
    expect(await t.count('issueAliases WHERE issueId = ?', gone)).toBe(0);
    expect(await t.count('inboxReads WHERE issueId = ?', gone)).toBe(0);
    expect(await env.FILES.head(t.key(goneFile))).toBeNull();
    expect(await env.FILES.head(t.key(removedFile))).toBeNull();

    // The live issue it was related to is untouched apart from losing the relation rows.
    expect(await t.row('issues', kept)).toMatchObject({ title: 'Kept', deletedAt: null });
    expect(await t.count('attachments WHERE issueId = ?', kept)).toBe(1);
    expect(await env.FILES.head(t.key(keptFile))).not.toBeNull();
    expect(await t.count('inboxReads WHERE issueId = ?', kept)).toBe(1);
    // ...and it keeps working.
    await t.run('issue.update', { id: kept, priority: 2 });
    await t.run('relation.create', { id: newId(), issueId: kept, relatedIssueId: await t.issue('New friend'), kind: 'related' });
  });

  it('keeps issues trashed 30 days ago or less, and live issues', async () => {
    const t = await setup();
    const trashed = await t.issue('Trashed');
    const live = await t.issue('Live');
    await t.run('comment.create', { id: newId(), issueId: trashed, body: 'still here' });
    await t.run('issue.delete', { id: trashed });
    const deletedAt = (await t.row('issues', trashed)).deletedAt as number;

    expect(await t.purge(deletedAt + 30 * DAY)).toMatchObject({ purgedIssues: 0, changes: 0 });
    expect(await t.row('issues', trashed)).toBeDefined();
    expect(await t.count('comments WHERE issueId = ?', trashed)).toBe(1);

    expect(await t.purge(deletedAt + 30 * DAY + 1)).toMatchObject({ purgedIssues: 1 });
    expect(await t.row('issues', trashed)).toBeUndefined();
    expect(await t.row('issues', live)).toBeDefined();
    expect(await t.purge(Date.now() + 365 * DAY)).toMatchObject({ purgedIssues: 0, changes: 0 });
    expect(await t.row('issues', live)).toBeDefined();
  });

  it('clears parentId on the children that stay, live or trashed, and purges children that are due too', async () => {
    const t = await setup();
    const parent = await t.issue('Parent');
    const liveChild = await t.issue('Live child', { parentId: parent });
    const trashedChild = await t.issue('Recently trashed child', { parentId: parent });
    const dueChild = await t.issue('Due child', { parentId: parent });
    await t.run('issue.delete', { id: dueChild });
    await t.run('issue.delete', { id: parent });
    const now = Date.now() + 31 * DAY;
    // Trashed one day before `now`: not due yet.
    await t.run('issue.delete', { id: trashedChild });
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec('UPDATE issues SET deletedAt = ? WHERE id = ?', now - DAY, trashedChild);
    });

    expect(await t.purge(now)).toMatchObject({ purgedIssues: 2 });
    expect(await t.row('issues', parent)).toBeUndefined();
    expect(await t.row('issues', dueChild)).toBeUndefined();
    expect(await t.row('issues', liveChild)).toMatchObject({ parentId: null, deletedAt: null });
    expect(await t.row('issues', trashedChild)).toMatchObject({ parentId: null, deletedAt: now - DAY });
  });

  it('logs op:delete change rows by the system and broadcasts them, with other people’s markers as skips', async () => {
    const t = await setup();
    const gone = await t.issue('Gone');
    const child = await t.issue('Child', { parentId: gone });
    const commentId = newId();
    await t.run('comment.create', { id: commentId, issueId: gone, body: 'bye' });
    await t.run('inbox.markRead', { issueIds: [gone], seqs: [1] });
    await t.run('inbox.markRead', { issueIds: [gone], seqs: [1] }, sam);
    await t.run('issue.delete', { id: gone });

    const ws = await connectDo(t.stub, { actor: t.mine });
    ws.send({ t: 'hello', seq: await t.stub.currentSeq(), schemaVersion: SCHEMA_VERSION });
    const ready = await ws.next('ready');
    const before = ready.seq;

    const result = await t.purge(Date.now() + 31 * DAY);
    const frame = await ws.next('changes');
    expect(result.changes).toBe(5);
    expect(frame.seq).toBe(before + 5);
    expect(frame.changes.map((c) => c.seq)).toEqual([before + 1, before + 2, before + 3, before + 4, before + 5]);

    const visible = frame.changes.filter((c) => c.op !== 'skip');
    for (const c of visible) {
      expect(c.actor).toEqual({ kind: 'system', id: 'system', name: 'Slate' });
      expect(c.mutation).toBe('trash.purge');
      expect(c.mid).toBeNull();
    }
    const summary = (c: Change) => `${c.op} ${c.entityType} ${c.entityId}`;
    expect(visible.map(summary).sort()).toEqual(
      [
        `delete comments ${commentId}`,
        `delete inboxReads ${t.me.user.id}:${gone}`,
        `update issues ${child}`,
        `delete issues ${gone}`,
      ].sort(),
    );
    expect(visible.find((c) => c.op === 'update')!.diff.parentId).toEqual([gone, null]);
    // Sam's marker is a placeholder: no id, nothing about Sam.
    expect(frame.changes.filter((c) => c.op === 'skip')).toHaveLength(1);
    expect(JSON.stringify(frame)).not.toContain('sam-the-reader');
    // The issue row goes after everything that pointed at it.
    expect(summary(frame.changes.at(-1)!)).toBe(`delete issues ${gone}`);

    const logged = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql.exec<{ op: string; mutation: string; actor: string }>('SELECT op, mutation, actor FROM changes WHERE seq > ?', before).toArray(),
    );
    expect(logged.map((r) => r.op).sort()).toEqual(['delete', 'delete', 'delete', 'delete', 'update']);
    expect(new Set(logged.map((r) => r.mutation))).toEqual(new Set(['trash.purge']));
    expect(new Set(logged.map((r) => JSON.parse(r.actor).kind))).toEqual(new Set(['system']));

    // Purging again changes nothing and sends nothing.
    expect(await t.purge(Date.now() + 31 * DAY)).toMatchObject({ purgedIssues: 0, changes: 0 });
    expect(await t.stub.currentSeq()).toBe(before + 5);
  });

  it('derives file keys from the workspace, never from the row’s r2Key', async () => {
    const t = await setup();
    const gone = await t.issue('Gone');
    const id = newId();
    const foreign = `ws/another-workspace/${id}`;
    await env.FILES.put(foreign, 'not yours');
    await env.FILES.put(t.key(id), 'yours');
    await t.run('attachment.create', { id, issueId: gone, kind: 'file', title: 'x', url: `/api/w/${t.ws.slug}/files/${id}`, r2Key: foreign, size: 5, mime: 'text/plain' });
    await t.run('issue.delete', { id: gone });
    await t.purge(Date.now() + 31 * DAY);
    expect(await env.FILES.head(t.key(id))).toBeNull();
    expect(await env.FILES.head(foreign)).not.toBeNull();
  });

  it('sweeps files older than a day with no attachment row (FM-39), and keeps fresh uploads and files with rows', async () => {
    const t = await setup();
    const live = await t.issue('Live');
    const orphan = newId();
    await env.FILES.put(t.key(orphan), 'never attached');
    const attached = await t.file(live);
    const removed = await t.file(live, 'removed.txt');
    await t.run('attachment.delete', { id: removed });
    const elsewhere = `ws/another-workspace/${newId()}`;
    await env.FILES.put(elsewhere, 'someone else’s');

    // Just uploaded: an attachment.create may still be on its way.
    expect(await t.purge(Date.now())).toMatchObject({ orphansDeleted: 0 });
    expect(await env.FILES.head(t.key(orphan))).not.toBeNull();

    expect(await t.purge(Date.now() + 25 * 60 * 60 * 1000)).toMatchObject({ orphansDeleted: 1, changes: 0 });
    expect(await env.FILES.head(t.key(orphan))).toBeNull();
    expect(await env.FILES.head(t.key(attached))).not.toBeNull();
    expect(await env.FILES.head(t.key(removed))).not.toBeNull();
    expect(await env.FILES.head(elsewhere)).not.toBeNull();
  });
});

describe('purge alarm', () => {
  const alarmAt = (stub: ReturnType<typeof env.WORKSPACE.get>) => runInDurableObject(stub, (_i, state) => state.storage.getAlarm());

  it('is set by init and by a mutation when missing', async () => {
    const t = await setup();
    const at = await alarmAt(t.stub);
    expect(at).not.toBeNull();
    expect(Math.abs(at! - (Date.now() + DAY))).toBeLessThan(60_000);

    await runInDurableObject(t.stub, (_i, state) => state.storage.deleteAlarm());
    expect(await alarmAt(t.stub)).toBeNull();
    await t.issue('Any change');
    expect(await alarmAt(t.stub)).not.toBeNull();

    await runInDurableObject(t.stub, (_i, state) => state.storage.deleteAlarm());
    await t.stub.init(t.ws);
    expect(await alarmAt(t.stub)).not.toBeNull();
  });

  it('FM-68: a mutation commits and is answered, over RPC and over a socket, even when scheduling the purge fails', async () => {
    const t = await setup();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const socket = await connectDo(t.stub, { actor: t.mine, checkedAt: Date.now() });
    socket.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');
    await runInDurableObject(t.stub, async (_i, state) => {
      await state.storage.deleteAlarm();
      (state.storage as unknown as { setAlarm: () => Promise<void> }).setAlarm = () => Promise.reject(new Error('alarm storage unavailable'));
    });
    try {
      // RPC (MCP): returned as a success, and committed.
      const viaRpc = newId();
      const r = await t.stub.mutate({ mid: newId(), name: 'issue.create', args: { id: viaRpc, projectId: t.projectId, title: 'Over RPC' } }, t.mine, OWNER, SEES_ALL);
      expect(r.ok).toBe(true);
      expect(await t.row('issues', viaRpc)).toBeDefined();
      // Socket: acked, never rejected after the ack, and committed.
      const viaSocket = newId();
      const mid = newId();
      socket.send({ t: 'mutate', mid, name: 'issue.create', args: { id: viaSocket, projectId: t.projectId, title: 'Over a socket' } });
      expect(await socket.next('ack')).toMatchObject({ mid });
      await new Promise((r) => setTimeout(r, 100));
      expect(socket.count('reject')).toBe(0);
      expect(await t.row('issues', viaSocket)).toBeDefined();
      expect(errors).toHaveBeenCalledWith('Slate: could not schedule the trash purge', expect.stringContaining('alarm storage unavailable'));
    } finally {
      errors.mockRestore();
      await runInDurableObject(t.stub, (_i, state) => {
        delete (state.storage as unknown as { setAlarm?: unknown }).setAlarm;
      });
    }
  });

  it('purges what is due and schedules the next run a day later', async () => {
    const t = await setup();
    const due = await t.issue('Due');
    const recent = await t.issue('Recent');
    await t.run('issue.delete', { id: due });
    await t.run('issue.delete', { id: recent });
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec('UPDATE issues SET deletedAt = ? WHERE id = ?', Date.now() - 31 * DAY, due);
    });

    expect(await runDurableObjectAlarm(t.stub)).toBe(true);
    expect(await t.row('issues', due)).toBeUndefined();
    expect(await t.row('issues', recent)).toBeDefined();
    const next = await alarmAt(t.stub);
    expect(next).not.toBeNull();
    expect(Math.abs(next! - (Date.now() + DAY))).toBeLessThan(60_000);
  });
});

describe('POST /api/dev/purge', () => {
  it('runs the purge for a member, with an optional now', async () => {
    const t = await setup();
    const gone = await t.issue('Gone');
    await t.run('issue.delete', { id: gone });

    expect((await post('/api/dev/purge', { slug: t.ws.slug })).status).toBe(401);
    const noOrigin = await SELF.fetch(`${ORIGIN}/api/dev/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: t.me.cookie },
      body: JSON.stringify({ slug: t.ws.slug, now: Date.now() + 31 * DAY }),
    });
    expect(noOrigin.status).toBe(403);
    expect(await t.row('issues', gone)).toBeDefined();
    const stranger = await signIn();
    expect((await post('/api/dev/purge', { slug: t.ws.slug }, { Cookie: stranger.cookie })).status).toBe(404);
    expect((await post('/api/dev/purge', { slug: t.ws.slug, now: 'soon' }, { Cookie: t.me.cookie })).status).toBe(400);

    const now = await post('/api/dev/purge', { slug: t.ws.slug }, { Cookie: t.me.cookie });
    expect(now.status).toBe(200);
    expect(await now.json()).toMatchObject({ purgedIssues: 0 });
    expect(await t.row('issues', gone)).toBeDefined();

    const later = await post('/api/dev/purge', { slug: t.ws.slug, now: Date.now() + 31 * DAY }, { Cookie: t.me.cookie });
    expect(later.status).toBe(200);
    expect(await later.json()).toMatchObject({ purgedIssues: 1 });
    expect(await t.row('issues', gone)).toBeUndefined();
  });

  it('does not exist outside outbox mode', async () => {
    const me = await signIn();
    const request = new Request(`${ORIGIN}/api/dev/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: ORIGIN, Cookie: me.cookie },
      body: JSON.stringify({ slug: me.workspaces[0].slug, now: Date.now() + 31 * DAY }),
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(request, { ...env, EMAIL_MODE: 'resend' }, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found', message: 'No such endpoint.' });
    // Same route in outbox mode exists (sanity check that the 404 above is the mode, not the path).
    expect((await SELF.fetch(`${ORIGIN}/api/dev/purge`, { method: 'POST', headers: { Origin: ORIGIN } })).status).not.toBe(404);
  });
});

describe('purge history redaction', () => {
  it('leaves no text of purged rows in the change log, activity or get_activity, and a replica replaying from seq 0 ends with exactly the live rows', async () => {
    const t = await setup();
    const kept = await t.issue('Kept issue');
    const gone = await t.issue('SECRET-TITLE', { description: 'SECRET-DESCRIPTION' });
    await t.run('issue.update', { id: gone, title: 'SECRET-RENAMED' }, agent);
    await t.run('comment.create', { id: newId(), issueId: gone, body: 'SECRET-COMMENT' }, agent);
    await t.run('attachment.create', { id: newId(), issueId: gone, kind: 'link', title: 'SECRET-LINK', url: 'https://example.com/secret' });
    await t.run('relation.create', { id: newId(), issueId: kept, relatedIssueId: gone, kind: 'blocks' });
    await t.run('issue.move', { id: gone, projectId: await seedProject(t.ws.id, 'Other', 'OTHER'), aliasId: newId() });
    await t.run('inbox.markRead', { issueIds: [gone], seqs: [1] });
    await t.run('inbox.markRead', { issueIds: [gone], seqs: [1] }, sam);
    const liveComment = newId();
    await t.run('comment.create', { id: liveComment, issueId: kept, body: 'Still here' });
    await t.run('issue.delete', { id: gone });
    const seqBefore = await t.stub.currentSeq();

    const result = await t.purge(Date.now() + 31 * DAY);
    expect(result.purgedIssues).toBe(1);
    // Nothing is dropped from the log: seqs stay contiguous for catching-up replicas (FM-21).
    expect(await t.stub.currentSeq()).toBe(seqBefore + result.changes);

    const log = (await t.stub.changesSince(0)) as unknown as Change[];
    expect(log.map((c) => c.seq)).toEqual(log.map((_, i) => i + 1));
    const text = JSON.stringify(log);
    for (const secret of ['SECRET-TITLE', 'SECRET-DESCRIPTION', 'SECRET-RENAMED', 'SECRET-COMMENT', 'SECRET-LINK', 'SLATE-2']) expect(text).not.toContain(secret);
    // Sam's marker id survives only in the purge's own delete row, which sockets other than Sam's get as a skip.
    expect(JSON.stringify(log.filter((c) => c.mutation !== 'trash.purge'))).not.toContain('sam-the-reader:');
    // The purge's own rows are intact; the redacted history is skips, inbox markers without their id.
    const own = log.filter((c) => c.mutation === 'trash.purge');
    expect(own.length).toBe(result.changes);
    expect(own.every((c) => c.op === 'delete' || c.op === 'update')).toBe(true);
    const redacted = log.filter((c) => c.op === 'skip');
    expect(redacted.length).toBeGreaterThan(0);
    for (const c of redacted) expect(c.diff).toEqual({});
    for (const c of redacted.filter((c) => c.entityType === 'inboxReads')) expect(c.entityId).toBe('');
    expect(log.some((c) => c.op !== 'skip' && c.mutation !== 'trash.purge' && c.entityId === gone)).toBe(false);

    // A replica that replays everything ends up with exactly the Durable Object's rows: nothing purged, no junk.
    const replayed = new MemoryStore();
    for (const c of log) applyChange(replayed, c);
    const all = await runInDurableObject(t.stub, (_i, state) =>
      Object.fromEntries(TABLE_NAMES.map((table) => [table, state.storage.sql.exec<{ id: string }>(`SELECT id FROM ${table}`).toArray().map((r) => r.id).sort()])),
    );
    for (const table of TABLE_NAMES) expect(replayed.find(table).map((r) => r.id).sort(), table).toEqual(all[table]);
    expect(replayed.get('comments', liveComment)).toMatchObject({ body: 'Still here' });

    const activity = (await t.stub.activity({ limit: 200 })) as unknown as Change[];
    expect(activity.some((c) => c.op === 'skip')).toBe(false);
    expect(JSON.stringify(activity)).not.toContain('SECRET');
    // All that is left about the purged issue is the content-free fact of its deletion.
    expect(((await t.stub.activity({ issueId: gone, limit: 200 })) as unknown as Change[]).map((c) => [c.op, c.mutation, c.diff])).toEqual([['delete', 'trash.purge', {}]]);

    const token = await createToken(t.me.cookie, t.ws.slug);
    const tool = await callTool(token, 'get_activity', { limit: 200 });
    expect(tool.isError).toBeFalsy();
    expect(JSON.stringify(tool)).not.toContain('SECRET');
  });
});

describe('purge in the activity feeds', () => {
  it('shows the purged issue’s deletion in the global feed, but not the delete rows of its comments, relations and attachments', async () => {
    const t = await setup();
    const kept = await t.issue('Kept');
    const gone = await t.issue('Gone');
    await t.run('comment.create', { id: newId(), issueId: gone, body: 'on the way out' });
    await t.run('attachment.create', { id: newId(), issueId: gone, kind: 'link', title: 'Spec', url: 'https://example.com/spec' });
    await t.run('relation.create', { id: newId(), issueId: kept, relatedIssueId: gone, kind: 'blocks' });
    await t.run('inbox.markRead', { issueIds: [gone], seqs: [1] }, sam);
    await t.run('issue.delete', { id: gone });
    const result = await t.purge(Date.now() + 31 * DAY);
    expect(result.purgedIssues).toBe(1);

    const log = (await t.stub.changesSince(0)) as unknown as Change[];
    const deletes = log.filter((c) => c.mutation === 'trash.purge' && c.op === 'delete');
    // Precondition: the purge logged delete rows for the dependents as well as the issue.
    expect(new Set(deletes.map((c) => c.entityType))).toEqual(new Set(['issues', 'comments', 'attachments', 'relations', 'inboxReads']));

    const purgeRows = async (q: object) => ((await t.stub.activity(q)) as unknown as Change[]).filter((c) => c.mutation === 'trash.purge');
    expect((await purgeRows({ limit: 200 })).map((c) => [c.entityType, c.entityId, c.op])).toEqual([['issues', gone, 'delete']]);
    // The project feed finds an issue's rows through the issue, which is gone, so it shows none of the purge's rows (as before).
    expect(await purgeRows({ projectId: t.projectId, limit: 200 })).toEqual([]);
    // The issue's own feed is unchanged.
    expect(((await t.stub.activity({ issueId: gone, limit: 200 })) as unknown as Change[]).map((c) => [c.entityType, c.op, c.mutation])).toEqual([['issues', 'delete', 'trash.purge']]);
  });
});

describe('purge of removed rows on surviving issues', () => {
  it('hard-deletes comments, relations and attachments removed over 30 days ago, with their history, and keeps recent ones', async () => {
    const t = await setup();
    const live = await t.issue('Live');
    const other = await t.issue('Other');
    const now = Date.now() + 31 * DAY;
    const oldComment = newId();
    const recentComment = newId();
    const oldRelation = newId();
    const oldLink = newId();
    await t.run('comment.create', { id: oldComment, issueId: live, body: 'SECRET-OLD-COMMENT' });
    await t.run('comment.create', { id: recentComment, issueId: live, body: 'recently removed' });
    await t.run('relation.create', { id: oldRelation, issueId: live, relatedIssueId: other, kind: 'related' });
    await t.run('attachment.create', { id: oldLink, issueId: live, kind: 'link', title: 'SECRET-OLD-LINK', url: 'https://example.com/old' });
    const oldFile = await t.file(live, 'old.txt');
    for (const [name, id] of [['comment.delete', oldComment], ['comment.delete', recentComment], ['relation.delete', oldRelation], ['attachment.delete', oldLink], ['attachment.delete', oldFile]]) {
      await t.run(name, { id });
    }
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec('UPDATE comments SET deletedAt = ? WHERE id = ?', now - DAY, recentComment);
    });
    const liveKeep = await t.file(live, 'kept.txt');

    const result = await t.purge(now);
    expect(result).toMatchObject({ purgedIssues: 0, removedRows: 4, fileKeysDeleted: 1, filesKept: 0 });
    expect(await t.row('comments', oldComment)).toBeUndefined();
    expect(await t.row('relations', oldRelation)).toBeUndefined();
    expect(await t.row('attachments', oldLink)).toBeUndefined();
    expect(await t.row('attachments', oldFile)).toBeUndefined();
    expect(await env.FILES.head(t.key(oldFile))).toBeNull();
    expect(await t.row('comments', recentComment)).toBeDefined();
    expect(await t.row('issues', live)).toMatchObject({ deletedAt: null });
    expect(await env.FILES.head(t.key(liveKeep))).not.toBeNull();

    const log = (await t.stub.changesSince(0)) as unknown as Change[];
    expect(JSON.stringify(log)).not.toContain('SECRET-OLD');
    expect(log.filter((c) => c.mutation === 'trash.purge').map((c) => `${c.op} ${c.entityType}`).sort()).toEqual(
      ['delete attachments', 'delete attachments', 'delete comments', 'delete relations'],
    );
  });

  it('keeps a removed comment that still has a reply, and removes it once the replies are gone too', async () => {
    const t = await setup();
    const live = await t.issue('Live');
    const parent = newId();
    const reply = newId();
    await t.run('comment.create', { id: parent, issueId: live, body: 'parent' });
    await t.run('comment.create', { id: reply, issueId: live, parentCommentId: parent, body: 'reply' });
    await t.run('comment.delete', { id: parent });
    const now = Date.now() + 31 * DAY;

    expect(await t.purge(now)).toMatchObject({ removedRows: 0 });
    expect(await t.row('comments', parent)).toBeDefined();

    await t.run('comment.delete', { id: reply });
    expect(await t.purge(now + 31 * DAY)).toMatchObject({ removedRows: 2 });
    expect(await t.row('comments', parent)).toBeUndefined();
    expect(await t.row('comments', reply)).toBeUndefined();
  });

  it('keeps the file of a removed attachment while a description or live comment still links to it, and the sweep keeps it too', async () => {
    const t = await setup();
    const live = await t.issue('Live');
    const inDescription = await t.file(live, 'pasted.png');
    const inComment = await t.file(live, 'shared.png');
    const inRemovedComment = await t.file(live, 'forgotten.png');
    await t.run('issue.update', { id: await t.issue('Elsewhere'), description: `See ![shot](/api/w/${t.ws.slug}/files/${inDescription})` });
    await t.run('comment.create', { id: newId(), issueId: live, body: `Here: https://slate.test/api/w/${t.ws.slug}/files/${inComment.toUpperCase()}` });
    const removedComment = newId();
    await t.run('comment.create', { id: removedComment, issueId: live, body: `[old](/api/w/${t.ws.slug}/files/${inRemovedComment})` });
    await t.run('comment.delete', { id: removedComment });
    const now = Date.now() + 31 * DAY;
    // Removed, but not long enough ago to be purged itself: its link no longer counts.
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec('UPDATE comments SET deletedAt = ? WHERE id = ?', now - DAY, removedComment);
    });
    for (const id of [inDescription, inComment, inRemovedComment]) await t.run('attachment.delete', { id });

    const result = await t.purge(now);
    expect(result).toMatchObject({ fileKeysDeleted: 1, filesKept: 2 });
    for (const id of [inDescription, inComment, inRemovedComment]) expect(await t.row('attachments', id)).toBeUndefined();
    expect(await env.FILES.head(t.key(inDescription))).not.toBeNull();
    expect(await env.FILES.head(t.key(inComment))).not.toBeNull();
    expect(await env.FILES.head(t.key(inRemovedComment))).toBeNull();

    // Rowless now, but still linked: the sweep leaves them alone.
    expect(await t.purge(Date.now() + 62 * DAY)).toMatchObject({ orphansDeleted: 0 });
    expect(await env.FILES.head(t.key(inDescription))).not.toBeNull();
    expect(await env.FILES.head(t.key(inComment))).not.toBeNull();
  });
});

describe('files linked from project and milestone descriptions', () => {
  it('keeps the file of a purged attachment while a project or milestone description links to it, and the sweep keeps it too', async () => {
    const t = await setup();
    const gone = await t.issue('Gone');
    const inProject = await t.file(gone, 'logo.png');
    const inMilestone = await t.file(gone, 'plan.png');
    const unlinked = await t.file(gone, 'junk.png');
    const link = (id: string) => `![x](/api/w/${t.ws.slug}/files/${id})`;
    await t.run('project.update', { id: t.projectId, description: `Brand ${link(inProject.toUpperCase())}` });
    await t.run('milestone.create', { id: newId(), projectId: t.projectId, name: 'Beta', description: `Plan ${link(inMilestone)}` });
    await t.run('issue.delete', { id: gone });

    expect(await t.purge(Date.now() + 31 * DAY)).toMatchObject({ purgedIssues: 1, fileKeysDeleted: 1, filesKept: 2 });
    expect(await env.FILES.head(t.key(inProject))).not.toBeNull();
    expect(await env.FILES.head(t.key(inMilestone))).not.toBeNull();
    expect(await env.FILES.head(t.key(unlinked))).toBeNull();

    // Rowless now, but still linked from a description: the sweep leaves them alone.
    expect(await t.purge(Date.now() + 62 * DAY)).toMatchObject({ orphansDeleted: 0 });
    expect(await env.FILES.head(t.key(inProject))).not.toBeNull();
    expect(await env.FILES.head(t.key(inMilestone))).not.toBeNull();
  });
});

describe('file ids and case', () => {
  it('matches attachment rows to R2 keys case-insensitively, in the sweep and in the purge', async () => {
    const t = await setup();
    const live = await t.issue('Live');
    const gone = await t.issue('Gone');
    const legacy = (issueId: string) => {
      const id = newId();
      return { id, upper: id.toUpperCase(), issueId };
    };
    const onLive = legacy(live);
    const onGone = legacy(gone);
    for (const f of [onLive, onGone]) {
      await env.FILES.put(t.key(f.id), 'bytes');
      // A row written before ids were required to be lowercase.
      await runInDurableObject(t.stub, (_i, state) => {
        state.storage.sql.exec(
          `INSERT INTO attachments (id, issueId, kind, title, url, r2Key, size, mime, meta, createdAt, updatedAt, deletedAt)
           VALUES (?, ?, 'file', 'legacy', ?, ?, 5, 'text/plain', '{}', 0, 0, NULL)`,
          f.upper, f.issueId, `/api/w/${t.ws.slug}/files/${f.id}`, t.key(f.id),
        );
      });
    }
    await t.run('issue.delete', { id: gone });
    const result = await t.purge(Date.now() + 31 * DAY);
    expect(result).toMatchObject({ purgedIssues: 1, orphansDeleted: 0 });
    expect(await env.FILES.head(t.key(onLive.id))).not.toBeNull();
    expect(await env.FILES.head(t.key(onGone.id))).toBeNull();
  });
});

describe('purge alarm failures', () => {
  it('keeps the database purge and reschedules when R2 deletes fail', async () => {
    const t = await setup();
    const gone = await t.issue('Gone');
    const file = await t.file(gone);
    await t.run('issue.delete', { id: gone });
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec('UPDATE issues SET deletedAt = ? WHERE id = ?', Date.now() - 31 * DAY, gone);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runInDurableObject(t.stub, async (instance, state) => {
        await state.storage.deleteAlarm();
        const real = env.FILES;
        const failing = { list: real.list.bind(real), head: real.head.bind(real), delete: () => Promise.reject(new Error('R2 is down')) };
        Object.defineProperty(instance, 'env', { value: { ...env, FILES: failing }, configurable: true, writable: true });
        try {
          await instance.alarm();
        } finally {
          Object.defineProperty(instance, 'env', { value: env, configurable: true, writable: true });
        }
      });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect(await t.row('issues', gone)).toBeUndefined();
    expect(await env.FILES.head(t.key(file))).not.toBeNull();
    const next = await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm());
    expect(Math.abs(next! - (Date.now() + DAY))).toBeLessThan(60_000);
    // The file is rowless now; a later sweep removes it.
    expect(await t.purge(Date.now() + 2 * DAY)).toMatchObject({ orphansDeleted: 1 });
    expect(await env.FILES.head(t.key(file))).toBeNull();
  });

  it('reschedules when the purge itself throws', async () => {
    const t = await setup();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runInDurableObject(t.stub, async (instance, state) => {
        await state.storage.deleteAlarm();
        Object.defineProperty(instance, 'purge', { value: () => Promise.reject(new Error('boom')), configurable: true, writable: true });
        try {
          await instance.alarm();
        } finally {
          delete (instance as unknown as Record<string, unknown>).purge;
        }
      });
      expect(errors).toHaveBeenCalledWith('Slate: trash purge failed', expect.stringContaining('boom'));
    } finally {
      errors.mockRestore();
    }
    const next = await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm());
    expect(Math.abs(next! - (Date.now() + DAY))).toBeLessThan(60_000);
  });
});
