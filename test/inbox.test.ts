import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { mergeInbox, type InboxItem } from '../shared/inbox';
import { MemoryStore } from '../shared/memory-store';
import type { Snapshot } from '../shared/schema';
import { syncMirror } from '../worker/directory';
import { newId } from '../shared/ids';
import type { Actor, Change } from '../shared/tx';
import { SEES_ALL, OWNER, ORIGIN, seedProject, signIn } from './helpers';

const agent: Actor = { kind: 'agent', id: 'token:1', name: 'Claude Code' };
const github: Actor = { kind: 'github', id: 'gh', name: 'GitHub' };
const system: Actor = { kind: 'system', id: 'system', name: 'Slate' };

/** A signed-in person with a workspace, a project SLATE, and helpers to act as them, as an agent, or as another person. */
async function setup() {
  const me = await signIn();
  const ws = me.workspaces[0];
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(ws.id));
  await stub.init(ws);
  const mine: Actor = { kind: 'user', id: me.user.id, name: me.user.name };
  await seedProject(ws.id, 'Slate', 'SLATE');
  // A long-standing member: the window tests age changes by up to 400 days, all after the viewer joined.
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec('UPDATE members SET createdAt = createdAt - ? WHERE id = ?', 800 * 86_400_000, me.user.id);
  });
  const projectId = (await stub.snapshot()).rows.projects[0].id;
  const run = async (as: Actor, name: string, args: Record<string, unknown>) => {
    const r = await stub.mutate({ mid: newId(), name, args }, as, OWNER, SEES_ALL);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  };
  const issue = async (title: string, as: Actor = mine) => {
    const id = newId();
    await run(as, 'issue.create', { id, projectId, title });
    return id;
  };
  const inbox = async (query = '', cookie = me.cookie) => {
    const res = await SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/inbox${query}`, { headers: { Cookie: cookie } });
    return res;
  };
  const items = async (query = '') => ((await (await inbox(query)).json()) as { items: InboxItem[]; latestSeq: number }).items;
  return { me, ws, stub, mine, run, issue, inbox, items, projectId };
}

describe('GET /api/w/:slug/inbox', () => {
  it('needs a session and membership', async () => {
    const t = await setup();
    expect((await SELF.fetch(`${ORIGIN}/api/w/${t.ws.slug}/inbox`)).status).toBe(401);
    const other = await signIn();
    expect((await t.inbox('', other.cookie)).status).toBe(404);
    const res = await t.inbox();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('shows what agents changed and never the viewer’s own changes', async () => {
    const t = await setup();
    const mineOnly = await t.issue('Mine only');
    await t.run(t.mine, 'issue.update', { id: mineOnly, priority: 2 });
    expect(await t.items()).toEqual([]);

    const touched = await t.issue('Touched by an agent');
    await t.run(agent, 'issue.update', { id: touched, priority: 2 });
    const res = (await (await t.inbox()).json()) as { items: InboxItem[]; latestSeq: number };
    expect(res.latestSeq).toBe((await t.stub.currentSeq()));
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({
      issueId: touched,
      issueRef: 'SLATE-2',
      title: 'Touched by an agent',
      projectKey: 'SLATE',
      inTrash: false,
      count: 1,
      actors: [{ kind: 'agent', name: 'Claude Code' }],
      entries: [{ actorName: 'Claude Code', actorKind: 'agent', summary: 'changed priority No priority → High' }],
    });
    expect(res.items[0].latestSeq).toBe(res.latestSeq);
    expect(res.items[0].latestAt).toBeGreaterThan(0);
  });

  it('another person’s changes count; the viewer’s changes on the same issue do not', async () => {
    const t = await setup();
    const id = await t.issue('Shared');
    await t.run({ kind: 'user', id: 'someone-else', name: 'Sam' }, 'issue.update', { id, priority: 3 });
    await t.run(t.mine, 'issue.update', { id, priority: 1 });
    const [item] = await t.items();
    expect(item).toMatchObject({ count: 1, actors: [{ kind: 'user', name: 'Sam' }] });
  });

  it('groups by issue, newest change first, with entries and actors newest first', async () => {
    const t = await setup();
    const a = await t.issue('A');
    const b = await t.issue('B');
    const c = await t.issue('C');
    await t.run(agent, 'issue.update', { id: a, priority: 2 });
    await t.run(agent, 'issue.update', { id: b, priority: 2 });
    await t.run(github, 'issue.update', { id: a, priority: 3 });
    await t.run(agent, 'issue.update', { id: a, title: 'A renamed' });
    const items = await t.items();
    expect(items.map((i) => i.issueId)).toEqual([a, b]);
    expect(items.some((i) => i.issueId === c)).toBe(false);
    expect(items[0].count).toBe(3);
    expect(items[0].entries.map((e) => e.summary)).toEqual(['changed title to "A renamed"', 'changed priority High → Medium', 'changed priority No priority → High']);
    expect(items[0].entries.map((e) => e.seq)).toEqual([...items[0].entries.map((e) => e.seq)].sort((x, y) => y - x));
    expect(items[0].actors).toEqual([
      { kind: 'agent', name: 'Claude Code' },
      { kind: 'github', name: 'GitHub' },
    ]);
    expect(items[1].count).toBe(1);
    expect(items[0].latestSeq).toBeGreaterThan(items[1].latestSeq);
  });

  it('keeps at most 5 entries and 3 actors, but counts every change', async () => {
    const t = await setup();
    const id = await t.issue('Busy');
    const actors: Actor[] = ['a', 'b', 'c', 'd'].map((n) => ({ kind: 'agent', id: `token:${n}`, name: `Agent ${n}` }));
    for (let i = 0; i < 7; i++) await t.run(actors[i % 4], 'issue.update', { id, estimate: i + 1 });
    const [item] = await t.items();
    expect(item.count).toBe(7);
    expect(item.entries).toHaveLength(5);
    expect(item.entries[0].summary).toBe('changed estimate 6 → 7');
    expect(item.actors.map((a) => a.name)).toEqual(['Agent c', 'Agent b', 'Agent a']);
  });

  it('maps a comment to its issue', async () => {
    const t = await setup();
    const a = await t.issue('A');
    const b = await t.issue('B');
    await t.run(agent, 'comment.create', { id: newId(), issueId: a, body: 'Started on this' });
    const items = await t.items();
    expect(items.map((i) => i.issueId)).toEqual([a]);
    expect(items[0].entries[0].summary).toBe('commented: "Started on this"');
    await t.run(agent, 'comment.create', { id: newId(), issueId: b, body: 'And this' });
    expect((await t.items()).map((i) => i.issueId)).toEqual([b, a]);
  });

  it('counts a relation on both of its issues, worded from each side', async () => {
    const t = await setup();
    const a = await t.issue('Blocker');
    const b = await t.issue('Blocked');
    await t.run(agent, 'relation.create', { id: newId(), issueId: a, relatedIssueId: b, kind: 'blocks' });
    const items = await t.items();
    expect(items.map((i) => i.issueId).sort()).toEqual([a, b].sort());
    expect(items.find((i) => i.issueId === a)!.entries[0].summary).toBe('marked as blocking SLATE-2');
    expect(items.find((i) => i.issueId === b)!.entries[0].summary).toBe('marked as blocked by SLATE-1');
  });

  it('covers attachments', async () => {
    const t = await setup();
    const a = await t.issue('A');
    await t.run(agent, 'attachment.create', { id: newId(), issueId: a, kind: 'link', title: 'Design doc', url: 'https://example.com/doc' });
    const [item] = await t.items();
    expect(item).toMatchObject({ issueId: a, entries: [{ summary: 'attached "Design doc"' }] });
  });

  it('reports a trashed issue as in the trash, and still lists it', async () => {
    const t = await setup();
    const a = await t.issue('A');
    await t.run(agent, 'issue.delete', { id: a });
    const [item] = await t.items();
    expect(item).toMatchObject({ issueId: a, inTrash: true, entries: [{ summary: 'moved it to the trash' }] });
  });

  it('cuts off at the window and defaults to 30 days', async () => {
    const t = await setup();
    const old = await t.issue('Old news');
    const fresh = await t.issue('Fresh');
    await t.run(agent, 'issue.update', { id: old, priority: 2 });
    await t.run(agent, 'issue.update', { id: fresh, priority: 2 });
    const age = (days: number) =>
      runInDurableObject(t.stub, (_i, state) => {
        state.storage.sql.exec(`UPDATE changes SET ts = ts - ? WHERE entityId = ? AND json_extract(actor, '$.kind') = 'agent'`, days * 86_400_000, old);
      });
    await age(10);
    expect((await t.items('?days=7')).map((i) => i.issueId)).toEqual([fresh]);
    expect((await t.items('?days=30')).map((i) => i.issueId)).toEqual([fresh, old]);
    await age(25);
    expect((await t.items()).map((i) => i.issueId)).toEqual([fresh]);
    expect((await t.items('?days=90')).map((i) => i.issueId)).toEqual([fresh, old]);
  });

  it('skips purged issues, and the comments, relations and attachments that went with them', async () => {
    const t = await setup();
    const gone = await t.issue('Purged');
    const kept = await t.issue('Kept');
    const child = await t.issue('Child');
    await t.run(t.mine, 'issue.update', { id: child, parentId: gone });
    await t.run(agent, 'comment.create', { id: newId(), issueId: gone, body: 'bye' });
    await t.run(agent, 'relation.create', { id: newId(), issueId: gone, relatedIssueId: kept, kind: 'related' });
    await t.run(agent, 'attachment.create', { id: newId(), issueId: gone, kind: 'link', title: 'Doc', url: 'https://example.com/doc' });
    await t.run(agent, 'issue.update', { id: gone, priority: 2 });
    expect((await t.items()).map((i) => i.issueId).sort()).toEqual([gone, kept].sort());
    await t.run(agent, 'issue.update', { id: kept, priority: 3 });
    await t.run(agent, 'issue.delete', { id: gone });
    const purged = (await t.stub.purge(Date.now() + 31 * 86_400_000)) as unknown as { purgedIssues: number; changes: number };
    expect(purged.purgedIssues).toBe(1);
    // The purge's own change rows (deletes, and the child's cleared parent) are system housekeeping, never news.
    const ops = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql.exec<{ op: string }>(`SELECT op FROM changes WHERE mutation = 'trash.purge'`).toArray().map((r) => r.op).sort(),
    );
    expect(ops).toEqual(['delete', 'delete', 'delete', 'delete', 'update']);
    const items = await t.items();
    // The relation row left with the purged issue, so the surviving end has only its own edit to show.
    expect(items.map((i) => i.issueId)).toEqual([kept]);
    expect(items[0]).toMatchObject({ count: 1, entries: [{ summary: 'changed priority No priority → Medium' }] });
  });

  it('collapses one sitting of description saves into a single entry', async () => {
    const t = await setup();
    const id = await t.issue('Writing');
    for (const text of ['One', 'One two', 'One two three']) await t.run(agent, 'issue.update', { id, description: text });
    await t.run(agent, 'issue.update', { id, priority: 2 });
    const [item] = await t.items();
    expect(item.entries.map((e) => e.summary)).toEqual(['changed priority No priority → High', 'changed the description']);
    expect(item.count).toBe(2);
  });
  it('leaves out system housekeeping (a purge clearing a parent is not news) but keeps GitHub', async () => {
    const t = await setup();
    const id = await t.issue('Quiet');
    await t.run(system, 'issue.update', { id, priority: 2 });
    expect(await t.items()).toEqual([]);
    await t.run(github, 'issue.update', { id, priority: 3 });
    const [item] = await t.items();
    expect(item).toMatchObject({ count: 1, actors: [{ kind: 'github', name: 'GitHub' }] });
  });

  it('scans only the newest changes up to the cap, so older ones in the window drop out', async () => {
    const t = await setup();
    const old = await t.issue('Old');
    const busy = await t.issue('Busy');
    await t.run(agent, 'issue.update', { id: old, priority: 2 });
    for (let i = 1; i <= 4; i++) await t.run(agent, 'issue.update', { id: busy, estimate: i });
    const ask = async (scanLimit?: number) =>
      (await t.stub.inbox({ userId: t.me.user.id, since: 0, scanLimit })) as unknown as { items: InboxItem[]; latestSeq: number };
    const full = await ask();
    expect(full.items.map((i) => i.issueId)).toEqual([busy, old]);
    const capped = await ask(3);
    expect(capped.items.map((i) => i.issueId)).toEqual([busy]);
    expect(capped.items[0].count).toBe(3);
    expect(capped.items[0].entries[0].summary).toBe('changed estimate 3 → 4');
    expect(capped.latestSeq).toBe(await t.stub.currentSeq());
  });

  it('indexes changes by time (v6)', async () => {
    const t = await setup();
    const names = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'changes'`).toArray().map((r) => r.name),
    );
    expect(names).toContain('changes_ts');
  });

  it('reads only the window: the scan is a seq range found through the ts index', async () => {
    const t = await setup();
    const plan = await runInDurableObject(t.stub, (instance, state) => {
      const original = state.storage.sql.exec.bind(state.storage.sql);
      let inboxSql = '';
      state.storage.sql.exec = ((query: string, ...params: unknown[]) => {
        if (query.includes('FROM changes') && query.includes('MIN(seq)')) inboxSql = query;
        return original(query, ...(params as SqlStorageValue[]));
      }) as typeof state.storage.sql.exec;
      try {
        instance.inbox({ userId: t.me.user.id, since: 0 });
      } finally {
        state.storage.sql.exec = original;
      }
      return original(`EXPLAIN QUERY PLAN ${inboxSql}`, 0, 0, t.me.user.id, 10)
        .toArray()
        .map((r) => String(r.detail));
    });
    // The outer walk is a rowid range (no temp sort), and the window start comes from the ts index, not a scan of history.
    expect(plan).toEqual(['SEARCH changes USING INTEGER PRIMARY KEY (rowid>?)', 'SCALAR SUBQUERY 1', 'SEARCH changes USING COVERING INDEX changes_ts (ts>?)']);
  });

  it('lists at most 200 issues, newest first', async () => {
    const t = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 201; i++) ids.push(await t.issue(`Issue ${i}`, agent));
    const items = await t.items();
    expect(items).toHaveLength(200);
    expect(items[0].issueId).toBe(ids[200]);
    expect(items.some((i) => i.issueId === ids[0])).toBe(false);
  });

  it('takes the window in whole days, capped at 365; zero, negatives, fractions and non-numbers mean 30', async () => {
    const t = await setup();
    const ages = { fresh: 0, ten: 10, forty: 40, long: 400 };
    const by: Record<string, string> = {};
    for (const [name, days] of Object.entries(ages)) {
      const id = await t.issue(name);
      await t.run(agent, 'issue.update', { id, priority: 2 });
      by[id] = name;
      await runInDurableObject(t.stub, (_i, state) => {
        state.storage.sql.exec(`UPDATE changes SET ts = ts - ? WHERE entityId = ? AND json_extract(actor, '$.kind') = 'agent'`, days * 86_400_000, id);
      });
    }
    const names = async (q: string) => (await t.items(q)).map((i) => by[i.issueId]).sort();
    for (const q of ['', '?days=0', '?days=-3', '?days=2.5', '?days=abc', '?days=']) expect(await names(q), q).toEqual(['fresh', 'ten']);
    expect(await names('?days=1')).toEqual(['fresh']);
    expect(await names('?days=365')).toEqual(['forty', 'fresh', 'ten']);
    expect(await names('?days=1000')).toEqual(['forty', 'fresh', 'ten']);
  });

  it('never carries anyone else’s read markers', async () => {
    const t = await setup();
    const id = await t.issue('Read by Sam');
    await t.run(agent, 'issue.update', { id, priority: 2 });
    await t.run({ kind: 'user', id: 'sam-the-reader', name: 'Sam' }, 'inbox.markRead', { issueIds: [id], seqs: [999] });
    // Precondition: Sam's marker exists, so its absence below is the filter at work.
    const samRows = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inboxReads WHERE userId = 'sam-the-reader' AND issueId = ?`, id).one().n,
    );
    expect(samRows).toBe(1);
    const res = await t.inbox();
    const text = await res.text();
    expect(text).not.toContain('sam-the-reader');
    expect(text).not.toContain('inboxReads');
    expect(JSON.parse(text).items).toHaveLength(1);
  });

  it('words a removed relation from each side', async () => {
    const t = await setup();
    const a = await t.issue('A');
    const b = await t.issue('B');
    const relationId = newId();
    await t.run(agent, 'relation.create', { id: relationId, issueId: a, relatedIssueId: b, kind: 'blocks' });
    await t.run(agent, 'relation.delete', { id: relationId });
    const items = await t.items();
    expect(items.find((i) => i.issueId === a)!.entries[0].summary).toBe('removed relation to SLATE-2');
    expect(items.find((i) => i.issueId === b)!.entries[0].summary).toBe('removed relation to SLATE-1');
  });

  it('words a duplicate from each side', async () => {
    const t = await setup();
    const original = await t.issue('Original');
    const copy = await t.issue('Copy');
    await t.run(agent, 'relation.create', { id: newId(), issueId: copy, relatedIssueId: original, kind: 'duplicate_of' });
    const items = await t.items();
    expect(items.find((i) => i.issueId === copy)!.entries[0].summary).toBe('marked as duplicate of SLATE-1');
    expect(items.find((i) => i.issueId === original)!.entries[0].summary).toBe('marked SLATE-2 as a duplicate of this');
  });

  it('a new member’s inbox starts when they joined; the live merge agrees', async () => {
    const t = await setup();
    const before = await t.issue('Before Dillon');
    await t.run(agent, 'issue.update', { id: before, priority: 2 });
    // Everything so far happened ten minutes ago; Dillon joined five minutes ago.
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec('UPDATE changes SET ts = ts - ?', 10 * 60_000);
    });
    const dillon = await signIn();
    const joinedAt = Date.now() - 5 * 60_000;
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(t.ws.id, dillon.user.id, 'member', joinedAt).run();
    await syncMirror(env, t.ws.id);
    const after = await t.issue('After Dillon', agent);
    await t.run(agent, 'issue.update', { id: before, title: 'Before Dillon, renamed' });

    const dillons = ((await (await t.inbox('', dillon.cookie)).json()) as { items: InboxItem[] }).items;
    expect(dillons.map((i) => i.issueId).sort()).toEqual([after, before].sort());
    // Only the change after he joined counts on the older issue.
    expect(dillons.find((i) => i.issueId === before)).toMatchObject({ count: 1, entries: [{ summary: 'changed title to "Before Dillon, renamed"' }] });
    // The long-standing member still sees the earlier change; someone with no members row (no mirror yet) is not filtered.
    expect((await t.items()).find((i) => i.issueId === before)!.count).toBe(2);
    const unlisted = (await t.stub.inbox({ userId: 'not-a-member', since: 0 })) as unknown as { items: InboxItem[] };
    // (3: for them Miles's create counts too.)
    expect(unlisted.items.find((i) => i.issueId === before)!.count).toBe(3);

    // The client's live merge applies the same rule to the same changes.
    const store = MemoryStore.fromRows(((await t.stub.snapshot()) as unknown as Snapshot).rows);
    const mk = (seq: number, ts: number): Change => ({ seq, ts, mid: null, mutation: 'issue.update', actor: agent, entityType: 'issues', entityId: after, op: 'update', diff: { priority: [0, seq] } });
    const merged = mergeInbox(store, [], [mk(9_001, joinedAt - 1), mk(9_002, joinedAt)], dillon.user.id);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ issueId: after, count: 1, latestSeq: 9_002 });
    expect(mergeInbox(store, [], [mk(9_001, joinedAt - 1)], 'not-a-member')).toHaveLength(1);
  });
});
