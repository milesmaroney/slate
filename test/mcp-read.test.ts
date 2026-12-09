import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, callTool, createToken, mcp, seedIssue, seedProject, signIn } from './helpers';

let token: string;
let me: Awaited<ReturnType<typeof signIn>>;

beforeAll(async () => {
  me = await signIn();
  const ws = me.workspaces[0];
  const everdrift = await seedProject(ws.id, 'Everdrift', 'EVERDRIFT');
  await seedIssue(ws.id, everdrift, 'Drift sync reconciles offline edits');
  await seedIssue(ws.id, everdrift, 'Photo mode');
  token = await createToken(me.cookie, ws.slug, 'Claude Code test');
});

describe('MCP read tools', () => {
  it('lists every read tool with readOnlyHint', async () => {
    const { result } = await mcp(token, 'tools/list');
    const tools = (result!.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>);
    const read = ['whoami', 'list_projects', 'get_project', 'search_issues', 'get_issue', 'list_comments', 'get_activity', 'list_issue_types'];
    for (const name of read) expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
  });

  it('whoami names the user, workspace, and client', async () => {
    const r = await callTool(token, 'whoami');
    expect(r.structuredContent).toEqual({ user: { email: me.email, name: me.user.name }, workspace: { name: 'Personal', slug: me.workspaces[0].slug }, client: { id: expect.stringMatching(/^token:/), name: 'Claude Code test' }, access: 'edit', role: 'owner' });
    expect(r.content[0].text.startsWith('Signed in as')).toBe(true);
  });

  it('list_projects and get_project describe projects with counts and statuses', async () => {
    const projects = (await callTool(token, 'list_projects')).structuredContent!.projects;
    expect(projects).toEqual([expect.objectContaining({ key: 'EVERDRIFT', name: 'Everdrift', openIssues: 2, url: `${ORIGIN}/w/${me.workspaces[0].slug}/p/EVERDRIFT` })]);
    const project = (await callTool(token, 'get_project', { project: 'everdrift' })).structuredContent!;
    expect(project.statuses.map((s: { name: string }) => s.name)).toEqual(['Backlog', 'Todo', 'In Progress', 'In Review', 'Done', 'Canceled']);
    expect(project.counts).toMatchObject({ unstarted: 2 });
  });

  it('get_issue accepts loose identifiers and returns branch name, url, comments and activity (review focus 4)', async () => {
    const r = await callTool(token, 'get_issue', { issue: 'everdrift-1-drift-sync' });
    expect(r.structuredContent).toMatchObject({
      id: 'EVERDRIFT-1',
      title: 'Drift sync reconciles offline edits',
      status: 'Todo',
      statusCategory: 'unstarted',
      type: 'Task',
      branchName: 'everdrift-1-drift-sync-reconciles-offline-edits',
      url: `${ORIGIN}/w/${me.workspaces[0].slug}/i/EVERDRIFT-1`,
      comments: [],
      inTrash: false,
    });
    expect(r.structuredContent!.activity[0]).toMatchObject({ actorName: 'Miles', summary: 'created the issue' });
  });

  it('search_issues filters and paginates', async () => {
    const all = (await callTool(token, 'search_issues', { project: 'EVERDRIFT', limit: 1 })).structuredContent!;
    expect(all.issues).toHaveLength(1);
    expect(all.nextCursor).toEqual(expect.any(String));
    const page2 = (await callTool(token, 'search_issues', { project: 'EVERDRIFT', limit: 1, cursor: all.nextCursor })).structuredContent!;
    expect(page2.issues[0].id).not.toBe(all.issues[0].id);
    expect(page2.nextCursor).toBeNull();
    const text = (await callTool(token, 'search_issues', { text: 'photo', status_category: 'unstarted' })).structuredContent!;
    expect(text.issues.map((i: { id: string }) => i.id)).toEqual(['EVERDRIFT-2']);
  });

  it('unknown identifiers are tool errors that list what exists', async () => {
    const r = await callTool(token, 'get_project', { project: 'Seating' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('No project "Seating". Projects: Everdrift (EVERDRIFT).');
  });

  it('rejects calls without a valid bearer token', async () => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer slate_nope' }, body: '{}' });
    expect(res.status).toBe(401);
  });
});
