import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import type { Snapshot } from '../shared/schema';
import { syncMirror, workspaceStub } from '../worker/directory';
import { TOOL_ACCESS, accessRefusal, effectiveRole, grantLevel, guardTools } from '../worker/mcp/access';
import { toolContext } from '../worker/mcp/context';
import { buildServer } from '../worker/mcp/handler';
import { McpServer } from '@modelcontextprotocol/server';
import { SEES_ALL, ORIGIN, callTool, createToken, mcp, seedIssue, seedProject, signIn } from './helpers';

const READ_ONLY = "This connection is read-only. Change its access in Slate → Settings → API tokens.";
const CANT_MANAGE = "This connection can't manage the workspace. Change its access in Slate → Settings → API tokens.";

const setAccess = (name: string, access: string) => env.DB.prepare('UPDATE apiTokens SET access = ? WHERE name = ?').bind(access, name).run();
const setRole = (workspaceId: string, userId: string, role: string) =>
  env.DB.prepare('UPDATE memberships SET role = ? WHERE workspaceId = ? AND userId = ?').bind(role, workspaceId, userId).run();

async function owner() {
  const me = await signIn();
  const ws = me.workspaces[0];
  await seedProject(ws.id, 'Slate', 'SLATE');
  return { me, ws };
}

/** Adds `person` to the workspace as a member in D1 and pushes the list into the Durable Object's mirror. */
async function addMember(workspaceId: string, userId: string, role = 'member') {
  await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(workspaceId, userId, role, Date.now()).run();
  await syncMirror(env, workspaceId);
}

describe('MCP access levels', () => {
  it('every registered tool is classified (FM-110)', async () => {
    const { me } = await owner();
    const token = await createToken(me.cookie, me.workspaces[0].slug, 'Lister', 'read');
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; inputSchema?: unknown }>;
    expect(new Set(tools.map((t) => t.name))).toEqual(new Set(Object.keys(TOOL_ACCESS)));
    for (const t of tools) expect(t.inputSchema, t.name).toBeTruthy();
    const guarded = guardTools(new McpServer({ name: 'x', version: '0' }));
    expect(() => guarded.registerTool('mystery_tool', { inputSchema: undefined as never }, (async () => ({ content: [] })) as never)).toThrow('Unclassified MCP tool: mystery_tool');
    // The real server registers only classified tools (it would have thrown above).
    expect(() => buildServer(env, { userId: 'u', workspaceId: 'w', clientId: 'c', clientName: 'C' })).not.toThrow();
  });

  it("FM-110: a Read token's write tool is refused, and a level change applies to the next call", async () => {
    const { me, ws } = await owner();
    const token = await createToken(me.cookie, ws.slug, 'Reader', 'read');
    const refused = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Nope' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe(READ_ONLY);
    expect((await callTool(token, 'search_issues', {})).isError).toBeFalsy();
    await setAccess('Reader', 'edit');
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Now fine' });
    expect(created.isError).toBeFalsy();
  });

  it("FM-110: an Edit connection can't run admin tools", async () => {
    const { me, ws } = await owner();
    const token = await createToken(me.cookie, ws.slug, 'Editor', 'edit');
    const r = await callTool(token, 'create_project', { name: 'Other', key: 'OTHER' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe(CANT_MANAGE);
  });

  it('FM-111: the effective level is the lower of level and role', async () => {
    const { me, ws } = await owner();
    const token = await createToken(me.cookie, ws.slug, 'Manager', 'manage');
    await setRole(ws.id, me.user.id, 'member');
    const refused = await callTool(token, 'create_project', { name: 'Other', key: 'OTHER' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe('Only workspace admins can do that.');
    expect((await callTool(token, 'create_issue', { project: 'SLATE', title: 'Still works' })).isError).toBeFalsy();
    await setRole(ws.id, me.user.id, 'admin');
    expect((await callTool(token, 'create_project', { name: 'Other', key: 'OTHER' })).isError).toBeFalsy();
  });

  it('FM-108: a direct DO mutate from an Edit connection of an admin is still member-level', async () => {
    const { ws } = await owner();
    expect(effectiveRole('edit', 'admin')).toBe('member');
    expect(effectiveRole('read', 'owner')).toBe('read');
    expect(effectiveRole('manage', 'admin')).toBe('admin');
    const stub = workspaceStub(env, ws.id);
    const r = await stub.mutate(
      { mid: newId(), name: 'project.create', args: { id: newId(), name: 'Nope', key: 'NOPE', statusIds: [] } },
      { kind: 'agent', id: 'token:x', name: 'X' },
      effectiveRole('edit', 'admin'),
      SEES_ALL,
    );
    expect(r).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('FM-110: the order of refusals', () => {
    expect(accessRefusal('manage', 'read', 'member', 'token')).toBe('Only workspace admins can do that.');
    expect(accessRefusal('manage', 'read', 'admin', 'token')).toBe(READ_ONLY);
    expect(accessRefusal('edit', 'read', 'owner', 'grant')).toBe('This connection is read-only. Change its access in Slate → Settings → Connected apps.');
    expect(accessRefusal('manage', 'edit', 'owner', 'grant')).toBe("This connection can't manage the workspace. Change its access in Slate → Settings → Connected apps.");
    expect(accessRefusal('read', 'read', 'member', 'token')).toBeNull();
    expect(accessRefusal('manage', 'manage', 'admin', 'token')).toBeNull();
  });

  it('FM-124: grant levels before and after the deploy', async () => {
    const props = { userId: 'u', workspaceId: 'w', clientId: 'c1', clientName: 'X' };
    expect(grantLevel(null, props)).toBe('manage');
    expect(grantLevel(null, { ...props, accessTracked: true })).toBe('edit');
    expect(grantLevel('read', props)).toBe('read');
    expect(grantLevel('read', { ...props, accessTracked: true })).toBe('read');

    const { me, ws } = await owner();
    const real = { userId: me.user.id, workspaceId: ws.id, clientId: 'c1', clientName: 'X', grantId: 'g1' };
    expect(await toolContext(env, real, 'manage')).toMatchObject({ access: 'manage', role: 'owner', callerRole: 'owner' });
    expect(await toolContext(env, { ...real, accessTracked: true }, 'read')).toMatchObject({ access: 'edit', callerRole: 'member' });
    await env.DB.prepare('INSERT INTO grantAccess (grantId, userId, workspaceId, access) VALUES (?, ?, ?, ?)').bind('g1', me.user.id, ws.id, 'read').run();
    await expect(toolContext(env, real, 'manage')).rejects.toThrow('This connection is read-only. Change its access in Slate → Settings → Connected apps.');
    expect(await toolContext(env, real, 'read')).toMatchObject({ access: 'read', callerRole: 'read' });
  });

  it('a grant with no grant id fails closed to Read, whatever its props say (FM-110)', async () => {
    const { me, ws } = await owner();
    const noId = { userId: me.user.id, workspaceId: ws.id, clientId: 'c1', clientName: 'X' };
    expect(await toolContext(env, noId, 'read')).toMatchObject({ access: 'read', callerRole: 'read' });
    expect(await toolContext(env, { ...noId, accessTracked: true }, 'read')).toMatchObject({ access: 'read', callerRole: 'read' });
    await expect(toolContext(env, noId, 'edit')).rejects.toThrow('This connection is read-only. Change its access in Slate → Settings → Connected apps.');
  });

  it('a token that has no row fails closed', async () => {
    const { me, ws } = await owner();
    await expect(toolContext(env, { userId: me.user.id, workspaceId: ws.id, clientId: 'token:missing', clientName: 'Gone' }, 'edit')).rejects.toThrow('read-only');
  });

  it('agent changes name the person they act for', async () => {
    const { me, ws } = await owner();
    const dillon = await signIn();
    await addMember(ws.id, dillon.user.id);
    const token = await createToken(dillon.cookie, ws.slug, 'Test token', 'edit');
    expect((await callTool(token, 'create_issue', { project: 'SLATE', title: 'By agent' })).isError).toBeFalsy();
    const snapshot = (await workspaceStub(env, ws.id).snapshot()) as unknown as Snapshot;
    const issueId = MemoryStore.fromRows(snapshot.rows).find('issues')[0].id;
    const activity = async (cookie: string) =>
      ((await (await SELF.fetch(`${ORIGIN}/api/w/${ws.slug}/issues/${issueId}/activity`, { headers: { Cookie: cookie } })).json()) as { activity: { actorName: string }[] }).activity;
    expect((await activity(me.cookie))[0].actorName).toBe(`Test token (${dillon.user.name})`);
    expect((await activity(dillon.cookie))[0].actorName).toBe('Test token');
    const viaMcp = await callTool(await createToken(me.cookie, ws.slug, 'Mine', 'read'), 'get_activity', { issue: 'SLATE-1' });
    expect(viaMcp.content[0].text).toContain(`Test token (${dillon.user.name})`);
  });
});

describe('MCP project access (SLATE-93, FM-137)', () => {
  /** Miles owns SLATE and SECRET (restricted, one issue, nobody added); Dillon is a member. */
  async function team() {
    const { me, ws } = await owner();
    const dillon = await signIn();
    await addMember(ws.id, dillon.user.id);
    const secret = await seedProject(ws.id, 'Secret', 'SECRET');
    await seedIssue(ws.id, secret, 'Hidden plan zebra');
    const miles = await createToken(me.cookie, ws.slug, 'Miles manage', 'manage');
    const milesRead = await createToken(me.cookie, ws.slug, 'Miles read', 'read');
    const milesEdit = await createToken(me.cookie, ws.slug, 'Miles edit', 'edit');
    const dill = await createToken(dillon.cookie, ws.slug, 'Dillon edit', 'edit');
    const restricted = await callTool(miles, 'set_project_access', { project: 'SECRET', visibility: 'restricted' });
    expect(restricted.isError).toBeFalsy();
    return { me, ws, dillon, miles, milesRead, milesEdit, dill };
  }

  it('a member without access sees nothing of a restricted project, and its absence reads like a nonexistent one', async () => {
    const { dill, milesRead } = await team();
    const keys = (await callTool(dill, 'list_projects')).structuredContent!.projects.map((p: { key: string }) => p.key);
    expect(keys).toEqual(['SLATE']);
    // The owner's Read token sees it, with its visibility.
    const mine = (await callTool(milesRead, 'list_projects')).structuredContent!.projects;
    expect(mine.find((p: { key: string }) => p.key === 'SECRET')).toMatchObject({ visibility: 'restricted' });
    expect(mine.find((p: { key: string }) => p.key === 'SLATE')).toMatchObject({ visibility: 'open' });
    expect((await callTool(milesRead, 'get_issue', { issue: 'SECRET-1' })).isError).toBeFalsy();

    // Same text as never-existing ones.
    const hiddenIssue = await callTool(dill, 'get_issue', { issue: 'SECRET-1' });
    const missingIssue = await callTool(dill, 'get_issue', { issue: 'NOPE-1' });
    expect(hiddenIssue.isError).toBe(true);
    expect(hiddenIssue.content[0].text.replaceAll('SECRET', 'NOPE')).toBe(missingIssue.content[0].text);
    expect(hiddenIssue.content[0].text).not.toMatch(/zebra/i);
    const hiddenProject = await callTool(dill, 'get_project', { project: 'SECRET' });
    const missingProject = await callTool(dill, 'get_project', { project: 'NOPE' });
    expect(hiddenProject.isError).toBe(true);
    expect(hiddenProject.content[0].text.replaceAll('SECRET', 'NOPE')).toBe(missingProject.content[0].text);
    // A hidden number in a visible project's sibling key behaves the same way.
    expect((await callTool(dill, 'get_issue', { issue: 'SECRET-999' })).content[0].text.replaceAll('SECRET', 'NOPE')).toBe((await callTool(dill, 'get_issue', { issue: 'NOPE-999' })).content[0].text);

    expect((await callTool(dill, 'search_issues', { text: 'zebra' })).structuredContent!.issues).toEqual([]);
    expect((await callTool(milesRead, 'search_issues', { text: 'zebra' })).structuredContent!.issues).toHaveLength(1);
    const activity = await callTool(dill, 'get_activity', {});
    expect(activity.content[0].text).not.toMatch(/SECRET|zebra/i);
    expect(JSON.stringify((await callTool(dill, 'get_insights', {})).structuredContent)).not.toMatch(/SECRET|Secret/);
    const write = await callTool(dill, 'update_issue', { issue: 'SECRET-1', title: 'Mine now' });
    expect(write.isError).toBe(true);
    expect(write.content[0].text).toBe((await callTool(dill, 'update_issue', { issue: 'NOPE-1', title: 'x' })).content[0].text.replaceAll('NOPE', 'SECRET'));
  });

  it('set_project_access needs a Manage connection, restricts, adds and removes by email, and shows members', async () => {
    const { dillon, miles, milesEdit, dill } = await team();
    const refused = await callTool(milesEdit, 'set_project_access', { project: 'SECRET', add: [dillon.email] });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content[0].text).toBe(CANT_MANAGE);
    // A member's Manage-or-not connection can't run it either.
    const memberRefused = await callTool(dill, 'set_project_access', { project: 'SECRET', visibility: 'open' });
    expect(memberRefused.isError).toBe(true);

    const unknown = await callTool(miles, 'set_project_access', { project: 'SECRET', add: [dillon.email, 'ghost@x.test'] });
    expect(unknown).toMatchObject({ isError: true });
    expect(unknown.content[0].text).toBe('No current member has that email.');
    // Nothing was written: Dillon still can't see it.
    expect((await callTool(dill, 'get_issue', { issue: 'SECRET-1' })).isError).toBe(true);

    const added = await callTool(miles, 'set_project_access', { project: 'SECRET', add: [dillon.email], idempotency_key: 'k1' });
    expect(added.structuredContent).toEqual({ project: 'SECRET', visibility: 'restricted', members: [{ name: dillon.user.name, email: dillon.email }] });
    const replay = await callTool(miles, 'set_project_access', { project: 'SECRET', add: [dillon.email], idempotency_key: 'k1' });
    expect(replay.structuredContent).toEqual(added.structuredContent);
    const project = (await callTool(miles, 'get_project', { project: 'SECRET' })).structuredContent!;
    expect(project).toMatchObject({ visibility: 'restricted', members: [{ name: dillon.user.name, email: dillon.email }] });
    expect((await callTool(miles, 'get_project', { project: 'SLATE' })).structuredContent).not.toHaveProperty('members');
    expect((await callTool(dill, 'get_issue', { issue: 'SECRET-1' })).isError).toBeFalsy();

    const removed = await callTool(miles, 'set_project_access', { project: 'SECRET', remove: [dillon.email] });
    expect(removed.structuredContent!.members).toEqual([]);
    expect((await callTool(dill, 'get_issue', { issue: 'SECRET-1' })).isError).toBe(true);
    const opened = await callTool(miles, 'set_project_access', { project: 'SECRET', visibility: 'open' });
    expect(opened.structuredContent).toMatchObject({ visibility: 'open' });
    expect(opened.structuredContent).toMatchObject({ members: [] });
    expect((await callTool(dill, 'get_issue', { issue: 'SECRET-1' })).isError).toBeFalsy();
  });

  it('assignees need access, and one who loses it reads "(no access)"', async () => {
    const { dillon, miles } = await team();
    const refused = await callTool(miles, 'update_issue', { issue: 'SECRET-1', assignee: dillon.email });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content[0].text).toBe('Assign to someone with access to this project.');
    await callTool(miles, 'set_project_access', { project: 'SECRET', add: [dillon.email] });
    expect((await callTool(miles, 'update_issue', { issue: 'SECRET-1', assignee: dillon.email })).structuredContent!.assignee).toBe(dillon.email);
    await callTool(miles, 'set_project_access', { project: 'SECRET', remove: [dillon.email] });
    expect((await callTool(miles, 'get_issue', { issue: 'SECRET-1' })).structuredContent!.assignee).toBe(`${dillon.user.name} (no access)`);
  });

  it("an Edit connection can't make a workspace label (admin only)", async () => {
    const { milesEdit } = await team();
    const r = await callTool(milesEdit, 'create_label', { name: 'Everywhere' });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0].text).toBe('Only workspace admins can do that.');
  });
});
