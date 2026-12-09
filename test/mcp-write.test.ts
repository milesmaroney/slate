import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { SEES_ALL, OWNER, actor, callTool, connectDo, createToken, mcp, seedIssue, seedProject, signIn } from './helpers';
import { SCHEMA_VERSION } from '../worker/workspace/migrations';
import { syncMirror } from '../worker/directory';
import { uniqueEmail } from './helpers';

let token: string;
let me: Awaited<ReturnType<typeof signIn>>;
let slateId: string;

beforeAll(async () => {
  me = await signIn();
  slateId = await seedProject(me.workspaces[0].id, 'Slate', 'SLATE');
  token = await createToken(me.cookie, me.workspaces[0].slug, 'Claude Code test', 'manage');
});

const issueCount = async () => (await env.WORKSPACE.get(env.WORKSPACE.idFromName(me.workspaces[0].id)).snapshot()).rows.issues.length;

describe('MCP write tools', () => {
  it('marks destructive tools', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; annotations?: { destructiveHint?: boolean } }>;
    for (const name of ['delete_issue', 'delete_comment']) expect(tools.find((t) => t.name === name)?.annotations?.destructiveHint).toBe(true);
  });

  it('runs the CLAUDE.md routine end to end with the agent credited', async () => {
    expect((await callTool(token, 'search_issues', { project: 'SLATE', text: 'MCP' })).structuredContent!.issues).toEqual([]);
    const created = await callTool(token, 'create_issue', { project: 'slate', title: 'Wire up MCP', type: 'Feature', priority: 'high', assignee: 'me' });
    expect(created.content[0].text.startsWith('Created SLATE-1: Wire up MCP')).toBe(true);
    expect(created.structuredContent).toMatchObject({ id: 'SLATE-1', type: 'Feature', priority: 'High', assignee: 'me', status: 'Todo', branchName: 'slate-1-wire-up-mcp' });
    await callTool(token, 'update_issue', { issue: 'SLATE-1', status: 'In Progress' });
    await callTool(token, 'add_comment', { issue: 'slate-1-wire-up-mcp', body: 'Started on branch `slate-1-wire-up-mcp`.' });
    const done = await callTool(token, 'update_issue', { issue: 'SLATE-1', status: 'Done' });
    expect(done.structuredContent).toMatchObject({ status: 'Done', statusCategory: 'completed', completedAt: expect.any(String) });
    const detail = (await callTool(token, 'get_issue', { issue: 'SLATE-1' })).structuredContent!;
    expect(detail.comments).toEqual([expect.objectContaining({ author: 'Claude Code test', authorKind: 'agent', body: 'Started on branch `slate-1-wire-up-mcp`.' })]);
    expect(detail.activity.map((x: { actorKind: string }) => x.actorKind)).toEqual(['agent', 'agent', 'agent', 'agent']);
    expect(detail.activity[0].summary).toBe('changed status In Progress → Done');
  });

  it('replays an idempotent create or comment instead of duplicating it (review focus 1)', async () => {
    const before = await issueCount();
    const a = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Retry me', idempotency_key: 'retry-1' });
    const b = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Retry me', idempotency_key: 'retry-1' });
    expect(b.structuredContent!.id).toBe(a.structuredContent!.id);
    expect(await issueCount()).toBe(before + 1);
    await callTool(token, 'add_comment', { issue: a.structuredContent!.id, body: 'once', idempotency_key: 'c-1' });
    await callTool(token, 'add_comment', { issue: a.structuredContent!.id, body: 'once', idempotency_key: 'c-1' });
    expect((await callTool(token, 'list_comments', { issue: a.structuredContent!.id })).structuredContent!.comments).toHaveLength(1);
  });

  it('scopes idempotency keys to the change and its target (fix round 1)', async () => {
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Key reuse', idempotency_key: 'shared-k' });
    const id = created.structuredContent!.id as string;
    const clash = await callTool(token, 'add_comment', { issue: id, body: 'nope', idempotency_key: 'shared-k' });
    expect(clash).toMatchObject({ isError: true });
    expect(clash.content[0].text).toBe('That idempotency_key was already used for a different change. Use a new key.');
    const other = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Key reuse two' });
    const otherId = other.structuredContent!.id as string;
    await callTool(token, 'update_issue', { issue: id, priority: 'low', idempotency_key: 'upd-k' });
    await callTool(token, 'update_issue', { issue: otherId, priority: 'low', idempotency_key: 'upd-k' });
    expect((await callTool(token, 'get_issue', { issue: id })).structuredContent!.priority).toBe('Low');
    expect((await callTool(token, 'get_issue', { issue: otherId })).structuredContent!.priority).toBe('Low');
    // The same comment key on a second issue must not silently return the first issue's comment.
    await callTool(token, 'add_comment', { issue: id, body: 'first', idempotency_key: 'cm-k' });
    const wrong = await callTool(token, 'add_comment', { issue: otherId, body: 'second', idempotency_key: 'cm-k' });
    expect(wrong.isError).toBe(true);
  });

  it('refuses a reused idempotency_key whose arguments differ; identical retries replay (final review)', async () => {
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Fingerprinted' });
    const id = created.structuredContent!.id as string;
    const first = await callTool(token, 'update_issue', { issue: id, status: 'In Progress', idempotency_key: 'fp-k' });
    expect(first.isError).toBeFalsy();
    const retry = await callTool(token, 'update_issue', { status: 'In Progress', issue: id, idempotency_key: 'fp-k' });
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent).toEqual(first.structuredContent);
    const changed = await callTool(token, 'update_issue', { issue: id, status: 'Done', idempotency_key: 'fp-k' });
    expect(changed).toMatchObject({ isError: true });
    expect(changed.content[0].text).toBe('That idempotency_key was already used for a different change. Use a new key.');
    expect((await callTool(token, 'get_issue', { issue: id })).structuredContent!.status).toBe('In Progress');
    // Same key, same issue, same mutation, but a different tool: bulk_update_issues may not replay update_issue's write.
    const bulk = await callTool(token, 'bulk_update_issues', { issues: [id], status: 'In Progress', idempotency_key: 'fp-k' });
    expect(bulk.structuredContent!.results).toEqual([{ issue: id, ok: false, error: 'That idempotency_key was already used for a different change. Use a new key.' }]);
  });

  it('accepts idempotency_key on every write tool; a retried delete returns the trashed issue', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    for (const t of tools.filter((x) => /^(create|update|bulk_update|delete|restore|add|edit)_/.test(x.name))) expect(t.inputSchema.properties, t.name).toHaveProperty('idempotency_key');
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Delete twice' });
    const id = created.structuredContent!.id as string;
    const first = await callTool(token, 'delete_issue', { issue: id, idempotency_key: 'del-1' });
    const retry = await callTool(token, 'delete_issue', { issue: id, idempotency_key: 'del-1' });
    expect(first.isError).toBeFalsy();
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent).toMatchObject({ id, inTrash: true });
    await callTool(token, 'restore_issue', { issue: id, idempotency_key: 'res-1' });
    const bulk = await callTool(token, 'bulk_update_issues', { issues: [id], priority: 'low', idempotency_key: 'bulk-1' });
    expect(bulk.structuredContent!.results).toEqual([{ issue: id, ok: true }]);
    const replay = await callTool(token, 'bulk_update_issues', { issues: [id], priority: 'low', idempotency_key: 'bulk-1' });
    expect(replay.structuredContent!.results).toEqual([{ issue: id, ok: true }]);
  });

  it('agent edits reach open browsers live, credited to the agent', async () => {
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(me.workspaces[0].id));
    const socket = await connectDo(stub);
    socket.send({ t: 'hello', seq: await stub.currentSeq(), schemaVersion: SCHEMA_VERSION });
    await socket.next('ready');
    await callTool(token, 'create_issue', { project: 'SLATE', title: 'Live from Claude' });
    const { changes } = await socket.next('changes');
    expect(changes.find((c) => c.entityType === 'issues')!.actor).toEqual({ kind: 'agent', id: expect.stringMatching(/^token:/), name: 'Claude Code test', userId: me.user.id });
  });

  it('errors name valid values; bulk updates report per issue', async () => {
    const bad = await callTool(token, 'update_issue', { issue: 'SLATE-1', status: 'Doing' });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.content[0].text).toBe('No status "Doing" in Slate. Valid: Backlog, Todo, In Progress, In Review, Done, Canceled.');
    const unknownAssignee = await callTool(token, 'update_issue', { issue: 'SLATE-1', assignee: 'nobody@example.com' });
    expect(unknownAssignee.content[0].text).toBe('No current member has that email.');
    const bulk = await callTool(token, 'bulk_update_issues', { issues: ['SLATE-1', 'SLATE-999'], priority: 'urgent' });
    expect(bulk.structuredContent!.results).toEqual([
      { issue: 'SLATE-1', ok: true },
      { issue: 'SLATE-999', ok: false, error: 'No issue SLATE-999. Search with search_issues, or use an id like SLATE-1.' },
    ]);
    expect(bulk.content[0].text.startsWith('Updated 1 of 2 issues.')).toBe(true);
  });

  it('trash and restore round-trip; agents cannot edit a human’s comment', async () => {
    const issueId = await seedIssue(me.workspaces[0].id, slateId, 'Trash me');
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(me.workspaces[0].id));
    const commentId = newId();
    await stub.mutate({ mid: newId(), name: 'comment.create', args: { id: commentId, issueId, body: 'human note' } }, actor, OWNER, SEES_ALL);
    const edit = await callTool(token, 'edit_comment', { comment: commentId, body: 'agent rewrite' });
    expect(edit.content[0].text).toBe('You can only edit your own comments.');
    await callTool(token, 'delete_issue', { issue: issueId });
    expect((await callTool(token, 'get_issue', { issue: issueId })).structuredContent!.inTrash).toBe(true);
    await callTool(token, 'restore_issue', { issue: issueId });
    expect((await callTool(token, 'get_issue', { issue: issueId })).structuredContent!.inTrash).toBe(false);
  });

  it('creates and updates projects with keys normalized', async () => {
    const p = await callTool(token, 'create_project', { name: 'Fleetdeck', key: 'fleetdeck' });
    expect(p.structuredContent).toMatchObject({ key: 'FLEETDECK', name: 'Fleetdeck' });
    const dup = await callTool(token, 'create_project', { name: 'Again', key: 'FLEETDECK' });
    expect(dup.content[0].text).toBe('Key FLEETDECK is already used by Fleetdeck.');
    const u = await callTool(token, 'update_project', { project: 'FLEETDECK', description: 'Tauri menu bar app' });
    expect(u.structuredContent).toMatchObject({ description: 'Tauri menu bar app' });
  });

  it('update_issue assignee to a non-member or former member is refused (FM-123)', async () => {
    const wsId = me.workspaces[0].id;
    const dana = await signIn(uniqueEmail('dana'));
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(wsId, dana.user.id, 'member', Date.now()).run();
    await syncMirror(env, wsId);
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'For Dana', assignee: dana.user.email });
    expect(created.structuredContent!.assignee).toBe(dana.user.email);
    await env.DB.prepare('DELETE FROM memberships WHERE workspaceId = ? AND userId = ?').bind(wsId, dana.user.id).run();
    await syncMirror(env, wsId);
    const refused = await callTool(token, 'update_issue', { issue: created.structuredContent!.id, assignee: dana.user.email });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe('No current member has that email.');
    const stranger = await signIn(uniqueEmail('stranger'));
    const nobody = await callTool(token, 'update_issue', { issue: created.structuredContent!.id, assignee: stranger.user.email });
    expect(nobody.content[0].text).toBe('No current member has that email.');
  });

  it('summaries never leak a raw user id (SLATE-52)', async () => {
    const wsId = me.workspaces[0].id;
    const dana = await signIn(uniqueEmail('dana'));
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(wsId, dana.user.id, 'member', Date.now()).run();
    await syncMirror(env, wsId);
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Leaky', assignee: dana.user.email });
    await env.DB.prepare('DELETE FROM memberships WHERE workspaceId = ? AND userId = ?').bind(wsId, dana.user.id).run();
    await syncMirror(env, wsId);
    const search = async () => (await callTool(token, 'search_issues', { project: 'SLATE', text: 'Leaky' })).structuredContent!.issues[0];
    expect((await search()).assignee).toBe(`${dana.user.name} (former member)`);
    // With no mirror row at all there is no name to show.
    const ghost = newId();
    await runInDurableObject(env.WORKSPACE.get(env.WORKSPACE.idFromName(wsId)), (_i, state) => {
      state.storage.sql.exec('UPDATE issues SET assigneeId = ? WHERE id = ?', ghost, created.structuredContent!.uuid);
      state.storage.sql.exec('DELETE FROM members WHERE id = ?', dana.user.id);
    });
    const orphan = await search();
    expect(orphan.assignee).toBe('former member');
    expect(JSON.stringify(orphan)).not.toContain(ghost);
  });
});
