import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { SEES_ALL, OWNER, actor, callTool, createToken, mcp, seedProject, signIn } from './helpers';

let token: string;
let me: Awaited<ReturnType<typeof signIn>>;
const stub = () => env.WORKSPACE.get(env.WORKSPACE.idFromName(me.workspaces[0].id));

beforeAll(async () => {
  me = await signIn();
  await seedProject(me.workspaces[0].id, 'Slate', 'SLATE');
  await seedProject(me.workspaces[0].id, 'Other', 'OTHER');
  token = await createToken(me.cookie, me.workspaces[0].slug, 'Claude Code test');
});

const create = async (title: string, extra: Record<string, unknown> = {}) => {
  const r = await callTool(token, 'create_issue', { project: 'SLATE', title, ...extra });
  expect(r.isError, r.content[0].text).toBeFalsy();
  return r.structuredContent!.id as string;
};
const detail = async (issue: string) => (await callTool(token, 'get_issue', { issue })).structuredContent!;
const rows = async (table: 'relations' | 'attachments') => ((await stub().snapshot()).rows[table] as Array<{ deletedAt: number | null }>).filter((r) => r.deletedAt === null);

describe('MCP issue depth: tool metadata', () => {
  it('sets destructive hints and takes idempotency_key on every new write tool', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; annotations?: { destructiveHint?: boolean }; inputSchema: { properties: Record<string, unknown> } }>;
    for (const name of ['unlink_issues', 'delete_attachment']) expect(tools.find((t) => t.name === name)?.annotations?.destructiveHint, name).toBe(true);
    for (const name of ['link_issues', 'unlink_issues', 'attach_link', 'delete_attachment', 'move_issue']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.inputSchema.properties, name).toHaveProperty('idempotency_key');
    }
    for (const name of ['link_issues', 'attach_link', 'move_issue']) expect(tools.find((t) => t.name === name)?.annotations?.destructiveHint, name).toBeFalsy();
  });
});

describe('MCP relations', () => {
  it('blocked_by swaps the pair and shows on both issues; linking twice is one relation', async () => {
    const a = await create('Blocked one');
    const b = await create('Blocker');
    const before = (await rows('relations')).length;
    const linked = await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocked_by' });
    expect(linked.isError, linked.content[0].text).toBeFalsy();
    expect(linked.content[0].text).toContain(`${a} is blocked by ${b}`);
    expect((await detail(a)).relations).toEqual({ blocks: [], blockedBy: [b], related: [], duplicateOf: [], duplicates: [] });
    expect((await detail(b)).relations).toEqual({ blocks: [a], blockedBy: [], related: [], duplicateOf: [], duplicates: [] });
    await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocked_by' });
    await callTool(token, 'link_issues', { issue: b, related: a, kind: 'blocks' });
    expect((await rows('relations')).length).toBe(before + 1);
  });

  it('relates and marks duplicates, both ways, by id or branch name', async () => {
    const a = await create('Original');
    const b = await create('Copy');
    const c = await create('Sibling');
    await callTool(token, 'link_issues', { issue: b, related: a, kind: 'duplicate_of' });
    await callTool(token, 'link_issues', { issue: a, related: c, kind: 'related' });
    expect((await detail(a)).relations).toMatchObject({ duplicates: [b], related: [c], duplicateOf: [] });
    expect((await detail(b)).relations).toMatchObject({ duplicateOf: [a] });
    expect((await detail(c)).relations).toMatchObject({ related: [a] });
    // Related reads the same both ways: linking from the other side adds nothing.
    const before = (await rows('relations')).length;
    await callTool(token, 'link_issues', { issue: c, related: a, kind: 'related' });
    expect((await rows('relations')).length).toBe(before);
  });

  it('refuses self-links and trashed issues with a message', async () => {
    const a = await create('Lonely');
    const b = await create('Trashed soon');
    const self = await callTool(token, 'link_issues', { issue: a, related: a, kind: 'related' });
    expect(self).toMatchObject({ isError: true });
    expect(self.content[0].text).toBe("An issue can't relate to itself.");
    await callTool(token, 'delete_issue', { issue: b });
    const trashed = await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocks' });
    expect(trashed).toMatchObject({ isError: true });
    expect(trashed.content[0].text).toContain('is in the trash');
    const badKind = await mcp(token, 'tools/call', { name: 'link_issues', arguments: { issue: a, related: b, kind: 'parent_of' } });
    expect(JSON.stringify(badKind)).toContain('blocked_by');
  });

  it('unlinks the matching relation, optionally by kind, and lists what exists when nothing matches', async () => {
    const a = await create('Unlink A');
    const b = await create('Unlink B');
    const none = await callTool(token, 'unlink_issues', { issue: a, related: b });
    expect(none).toMatchObject({ isError: true });
    expect(none.content[0].text).toBe(`${a} and ${b} have no relations.`);
    await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocks' });
    await callTool(token, 'link_issues', { issue: a, related: b, kind: 'related' });
    const wrong = await callTool(token, 'unlink_issues', { issue: a, related: b, kind: 'blocked_by' });
    expect(wrong).toMatchObject({ isError: true });
    expect(wrong.content[0].text).toBe(`${a} is not blocked by ${b}. Existing: ${a} blocks ${b}; ${a} is related to ${b}.`);
    await callTool(token, 'unlink_issues', { issue: b, related: a, kind: 'related' });
    expect((await detail(a)).relations).toMatchObject({ blocks: [b], related: [] });
    const all = await callTool(token, 'unlink_issues', { issue: b, related: a });
    expect(all.isError, all.content[0].text).toBeFalsy();
    expect((await detail(a)).relations).toEqual({ blocks: [], blockedBy: [], related: [], duplicateOf: [], duplicates: [] });
    expect((await detail(b)).relations).toEqual({ blocks: [], blockedBy: [], related: [], duplicateOf: [], duplicates: [] });
  });

  it('unlinks from a trashed issue, and a retried unlink with the same key succeeds', async () => {
    const a = await create('Keep');
    const b = await create('Gone');
    await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocks' });
    await callTool(token, 'delete_issue', { issue: b });
    // The trashed side still renders, with its own id (FM-41).
    expect((await detail(a)).relations.blocks).toEqual([b]);
    const first = await callTool(token, 'unlink_issues', { issue: a, related: b, idempotency_key: 'ul-1' });
    expect(first.isError, first.content[0].text).toBeFalsy();
    const retry = await callTool(token, 'unlink_issues', { issue: a, related: b, idempotency_key: 'ul-1' });
    expect(retry.isError, retry.content[0].text).toBeFalsy();
    expect((await detail(a)).relations.blocks).toEqual([]);
    const again = await callTool(token, 'unlink_issues', { issue: a, related: b });
    expect(again).toMatchObject({ isError: true });
  });
});

describe('MCP retries of removals', () => {
  it('a fresh key against an already-removed relation is an error; only the true retry replays; link replay after removal says so', async () => {
    const a = await create('Retry A');
    const b = await create('Retry B');
    const first = await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocks', idempotency_key: 'lk-1' });
    expect(first.content[0].text.startsWith(`${a} blocks ${b}.`)).toBe(true);
    await callTool(token, 'link_issues', { issue: a, related: b, kind: 'related' });
    await callTool(token, 'unlink_issues', { issue: a, related: b, kind: 'related' });
    const removed = await callTool(token, 'unlink_issues', { issue: a, related: b, kind: 'blocks', idempotency_key: 'rm-1' });
    expect(removed.content[0].text.startsWith(`Removed 1 relation between ${a} and ${b}.`)).toBe(true);
    // Historical deleted rows must not inflate the count or make a fresh key succeed.
    const fresh = await callTool(token, 'unlink_issues', { issue: a, related: b, idempotency_key: 'rm-fresh' });
    expect(fresh).toMatchObject({ isError: true });
    expect(fresh.content[0].text).toBe(`${a} and ${b} have no relations.`);
    const freshKind = await callTool(token, 'unlink_issues', { issue: a, related: b, kind: 'blocks', idempotency_key: 'rm-fresh-2' });
    expect(freshKind.isError).toBe(true);
    const retry = await callTool(token, 'unlink_issues', { issue: a, related: b, kind: 'blocks', idempotency_key: 'rm-1' });
    expect(retry.isError, retry.content[0].text).toBeFalsy();
    expect(retry.content[0].text).toBe(removed.content[0].text);
    const replayedLink = await callTool(token, 'link_issues', { issue: a, related: b, kind: 'blocks', idempotency_key: 'lk-1' });
    expect(replayedLink.isError).toBeFalsy();
    expect(replayedLink.content[0].text).toContain('has since been removed');
    expect(replayedLink.structuredContent).toMatchObject({ removed: true });
    expect((await detail(a)).relations.blocks).toEqual([]);
  });

  it('delete_attachment retried by a title that deleted rows share replays; a fresh key does not', async () => {
    const id = await create('Repeated titles');
    for (const n of [1, 2]) {
      await callTool(token, 'attach_link', { issue: id, url: `https://example.com/old${n}`, title: 'Dup' });
      const del = await callTool(token, 'delete_attachment', { issue: id, attachment: 'Dup', idempotency_key: `old-${n}` });
      expect(del.isError, del.content[0].text).toBeFalsy();
    }
    await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/new', title: 'Dup' });
    const last = await callTool(token, 'delete_attachment', { issue: id, attachment: 'Dup', idempotency_key: 'last' });
    expect(last.isError).toBeFalsy();
    const retry = await callTool(token, 'delete_attachment', { issue: id, attachment: 'Dup', idempotency_key: 'last' });
    expect(retry.isError, retry.content[0].text).toBeFalsy();
    expect(retry.content[0].text).toBe(last.content[0].text);
    const fresh = await callTool(token, 'delete_attachment', { issue: id, attachment: 'Dup', idempotency_key: 'never-used' });
    expect(fresh).toMatchObject({ isError: true });
    expect(fresh.content[0].text).toBe('No attachment "Dup" on this issue. It has no attachments.');
    // A key that did succeed earlier, retried for the same title, still replays its own delete only.
    const retryOld = await callTool(token, 'delete_attachment', { issue: id, attachment: 'Dup', idempotency_key: 'old-1' });
    expect(retryOld.isError, retryOld.content[0].text).toBeFalsy();
  });
});

describe('MCP attachments', () => {
  it('attach_link infers pull request, commit and plain link kinds and defaults the title', async () => {
    const id = await create('Attach to me');
    const pr = await callTool(token, 'attach_link', { issue: id, url: 'https://github.com/miles/slate/pull/12' });
    expect(pr.isError, pr.content[0].text).toBeFalsy();
    expect(pr.structuredContent).toMatchObject({ kind: 'pull_request', title: 'github.com/miles/slate/pull/12', url: 'https://github.com/miles/slate/pull/12' });
    const commit = await callTool(token, 'attach_link', { issue: id, url: 'https://github.com/miles/slate/commit/0a1b2c3d4e5f', title: 'The fix' });
    expect(commit.structuredContent).toMatchObject({ kind: 'commit', title: 'The fix' });
    await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/spec/?q=1#top' });
    const attachments = (await detail(id)).attachments;
    expect(attachments.map((a: { kind: string }) => a.kind)).toEqual(['pull_request', 'commit', 'link']);
    expect(attachments[2]).toMatchObject({ title: 'example.com/spec', url: 'https://example.com/spec/?q=1#top', createdAt: expect.any(String), id: expect.any(String) });
  });

  it('refuses bad urls with the mutator message; a retried key attaches once', async () => {
    const id = await create('Attach once');
    const bad = await callTool(token, 'attach_link', { issue: id, url: 'ftp://example.com/x' });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.content[0].text).toBe('URL must be a full http:// or https:// address.');
    const first = await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/a', idempotency_key: 'at-1' });
    const retry = await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/a', idempotency_key: 'at-1' });
    expect(retry.structuredContent).toEqual(first.structuredContent);
    expect((await detail(id)).attachments).toHaveLength(1);
  });

  it('delete_attachment removes by id or by title; says what exists when nothing matches', async () => {
    const id = await create('Delete attachments');
    const a = await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/one', title: 'Spec' });
    await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/two', title: 'Design' });
    await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/three', title: 'design' });
    const missing = await callTool(token, 'delete_attachment', { issue: id, attachment: 'Nope' });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.content[0].text).toBe('No attachment "Nope" on this issue. Attachments: Spec, Design, design.');
    const ambiguous = await callTool(token, 'delete_attachment', { issue: id, attachment: 'DESIGN' });
    expect(ambiguous).toMatchObject({ isError: true });
    expect(ambiguous.content[0].text).toContain('matches several attachments');
    const byTitle = await callTool(token, 'delete_attachment', { issue: id, attachment: 'spec', idempotency_key: 'da-1' });
    expect(byTitle.isError, byTitle.content[0].text).toBeFalsy();
    const retry = await callTool(token, 'delete_attachment', { issue: id, attachment: 'spec', idempotency_key: 'da-1' });
    expect(retry.isError, retry.content[0].text).toBeFalsy();
    const left = (await detail(id)).attachments as Array<{ id: string; title: string }>;
    expect(left.map((x) => x.title)).toEqual(['Design', 'design']);
    await callTool(token, 'delete_attachment', { issue: id, attachment: left[0].id });
    expect(((await detail(id)).attachments as unknown[]).length).toBe(1);
    const gone = await callTool(token, 'delete_attachment', { issue: id, attachment: (a.structuredContent as { id: string }).id });
    expect(gone).toMatchObject({ isError: true });
  });

  it('get_issue shows uploaded files with an absolute url', async () => {
    const id = await create('Has a file');
    const uuid = (await detail(id)).uuid as string;
    const fileId = newId();
    const workspaceId = me.workspaces[0].id;
    const r = await stub().mutate(
      { mid: newId(), name: 'attachment.create', args: { id: fileId, issueId: uuid, kind: 'file', title: 'shot.png', url: `/api/w/${me.workspaces[0].slug}/files/${fileId}`, r2Key: `ws/${workspaceId}/${fileId}`, size: 12, mime: 'image/png' } },
      actor, OWNER, SEES_ALL,
    );
    expect(r.ok).toBe(true);
    await callTool(token, 'attach_link', { issue: id, url: 'https://example.com/doc' });
    const attachments = (await detail(id)).attachments;
    expect(attachments[0]).toMatchObject({ id: fileId, kind: 'file', title: 'shot.png', url: `${env.PUBLIC_ORIGIN}/api/w/${me.workspaces[0].slug}/files/${fileId}` });
    expect(attachments[1].url).toBe('https://example.com/doc');
  });
});

describe('MCP move_issue', () => {
  it('moves between projects; the old id keeps resolving, by id and by branch name', async () => {
    const oldId = await create('Move me, please');
    const moved = await callTool(token, 'move_issue', { issue: oldId, project: 'OTHER', status: 'In Progress' });
    expect(moved.isError, moved.content[0].text).toBeFalsy();
    const out = moved.structuredContent!;
    expect(out.previousId).toBe(oldId);
    expect(out.alias).toBe(oldId);
    expect(out.id).toMatch(/^OTHER-\d+$/);
    expect(out.url).toBe(`${env.PUBLIC_ORIGIN}/w/${me.workspaces[0].slug}/i/${out.id}`);
    expect(moved.content[0].text).toContain(`${oldId}`);
    for (const ref of [oldId, oldId.toLowerCase(), `${oldId.toLowerCase()}-move-me-please`, out.id as string]) {
      const d = await detail(ref);
      expect(d, ref).toMatchObject({ id: out.id, project: 'OTHER', status: 'In Progress' });
    }
    // An update through the old id lands on the moved issue.
    await callTool(token, 'update_issue', { issue: oldId, priority: 'high' });
    expect((await detail(out.id as string)).priority).toBe('High');
    // Workspace activity tells of the move on the issue, never of the alias row behind it.
    const feed = (await callTool(token, 'get_activity', {})).structuredContent!.activity as Array<{ summary: string }>;
    expect(feed.some((x) => x.summary.startsWith('moved from SLATE to OTHER'))).toBe(true);
    expect(feed.filter((x) => /issueAlias/.test(x.summary))).toEqual([]);
  });

  it('maps the status when none is given, refuses a same-project move, and replays a retried key', async () => {
    const oldId = await create('Move twice', { status: 'In Progress' });
    const same = await callTool(token, 'move_issue', { issue: oldId, project: 'slate' });
    expect(same).toMatchObject({ isError: true });
    expect(same.content[0].text).toBe('Already in Slate.');
    const bad = await callTool(token, 'move_issue', { issue: oldId, project: 'OTHER', status: 'Doing' });
    expect(bad.content[0].text).toBe('No status "Doing" in Other. Valid: Backlog, Todo, In Progress, In Review, Done, Canceled.');
    const first = await callTool(token, 'move_issue', { issue: oldId, project: 'OTHER', idempotency_key: 'mv-1' });
    expect(first.structuredContent).toMatchObject({ previousId: oldId });
    expect((await detail(oldId)).status).toBe('In Progress');
    const retry = await callTool(token, 'move_issue', { issue: oldId, project: 'OTHER', idempotency_key: 'mv-1' });
    expect(retry.isError, retry.content[0].text).toBeFalsy();
    expect(retry.structuredContent).toEqual(first.structuredContent);
    const noProject = await callTool(token, 'move_issue', { issue: oldId, project: 'NOPE' });
    expect(noProject.content[0].text).toMatch(/^No project "NOPE"\. Projects: /);
  });
});

describe('MCP get_issue activity', () => {
  it('coalesces a run of description saves by one actor into its latest, like the issue page', async () => {
    const id = await create('Autosaved');
    for (const d of ['a', 'ab', 'abc']) await callTool(token, 'update_issue', { issue: id, description: d });
    await callTool(token, 'update_issue', { issue: id, priority: 'low' });
    await callTool(token, 'update_issue', { issue: id, description: 'abcd' });
    const summaries = ((await detail(id)).activity as Array<{ summary: string }>).map((x) => x.summary);
    expect(summaries).toEqual(['changed the description', 'changed priority No priority → Low', 'changed the description', 'created the issue']);
  });
});

describe('MCP parent and sub-issues', () => {
  it('sets a parent on create and update, clears it with null, and lists children', async () => {
    const parent = await create('Epic');
    const child = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Part one', parent });
    expect(child.isError, child.content[0].text).toBeFalsy();
    expect(child.structuredContent!.parent).toBe(parent);
    const loose = await create('Part two');
    expect((await detail(loose)).parent).toBeNull();
    const set = await callTool(token, 'update_issue', { issue: loose, parent });
    expect(set.structuredContent!.parent).toBe(parent);
    const kept = await callTool(token, 'update_issue', { issue: loose, priority: 'low' });
    expect(kept.structuredContent!.parent).toBe(parent);
    const children = await callTool(token, 'search_issues', { parent });
    expect(children.structuredContent!.issues.map((i: { id: string }) => i.id).sort()).toEqual([child.structuredContent!.id, loose].sort());
    const cleared = await callTool(token, 'update_issue', { issue: loose, parent: null });
    expect(cleared.structuredContent!.parent).toBeNull();
    expect((await callTool(token, 'search_issues', { parent })).structuredContent!.issues).toHaveLength(1);
    expect((await callTool(token, 'search_issues', { parent: loose })).structuredContent!.issues).toEqual([]);
  });

  it('refuses a loop and a self-parent with the mutator message; a trashed parent is refused', async () => {
    const a = await create('Top');
    const b = await create('Middle', { parent: a });
    const c = await create('Bottom', { parent: b });
    const loop = await callTool(token, 'update_issue', { issue: a, parent: c });
    expect(loop).toMatchObject({ isError: true });
    expect(loop.content[0].text).toBe(`That would make a loop: ${c} is already under ${a}.`);
    const self = await callTool(token, 'update_issue', { issue: a, parent: a });
    expect(self.content[0].text).toBe("An issue can't be its own parent.");
    expect((await detail(a)).parent).toBeNull();
    const gone = await create('Trashed parent');
    await callTool(token, 'delete_issue', { issue: gone });
    const trashed = await callTool(token, 'update_issue', { issue: c, parent: gone });
    expect(trashed).toMatchObject({ isError: true });
    expect(trashed.content[0].text).toContain('is in the trash');
    const unknown = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Orphan', parent: 'SLATE-9999' });
    expect(unknown.content[0].text).toMatch(/^No issue SLATE-9999\./);
  });

  it('get_issue lists sub-issues with progress that ignores canceled and trashed children', async () => {
    const parent = await create('Counting');
    const done = await create('Done child', { parent, status: 'Done' });
    const open = await create('Open child', { parent });
    const canceled = await create('Canceled child', { parent, status: 'Canceled' });
    const trashed = await create('Trashed child', { parent, status: 'Done' });
    await callTool(token, 'delete_issue', { issue: trashed });
    const other = await callTool(token, 'create_issue', { project: 'OTHER', title: 'Elsewhere', parent, status: 'Done' });
    const d = await detail(parent);
    const byId = Object.fromEntries((d.subIssues as Array<{ id: string; title: string; status: string }>).map((s) => [s.id, s]));
    expect(Object.keys(byId).sort()).toEqual([done, open, canceled, other.structuredContent!.id].sort());
    expect(byId[done]).toEqual({ id: done, title: 'Done child', status: 'Done' });
    expect(byId[other.structuredContent!.id as string]).toMatchObject({ title: 'Elsewhere', status: 'Done' });
    expect(d.progress).toEqual({ done: 2, total: 3 });
    const leaf = await detail(open);
    expect(leaf).toMatchObject({ parent, subIssues: [], progress: { done: 0, total: 0 } });
  });

  it('a moved parent keeps its children and an old-id parent reference resolves', async () => {
    const parent = await create('Will move');
    const child = await create('Stays', { parent });
    const moved = await callTool(token, 'move_issue', { issue: parent, project: 'OTHER' });
    expect((await detail(child)).parent).toBe(moved.structuredContent!.id);
    const viaAlias = await create('Added via old id', { parent });
    expect((await detail(viaAlias)).parent).toBe(moved.structuredContent!.id);
  });
});
