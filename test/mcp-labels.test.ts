import { beforeAll, describe, expect, it } from 'vitest';
import { callTool, createToken, mcp, seedProject, signIn } from './helpers';

let token: string;

beforeAll(async () => {
  const me = await signIn();
  await seedProject(me.workspaces[0].id, 'Slate', 'SLATE');
  token = await createToken(me.cookie, me.workspaces[0].slug, 'Claude Code test', 'manage'); // workspace-wide labels are admin-only (FM-127): an Edit token acts as a member
});

describe('MCP labels', () => {
  it('creates, lists, renames, and deletes labels', async () => {
    const bug = await callTool(token, 'create_label', { name: 'Bug', color: '#ff5f8f' });
    expect(bug.structuredContent).toMatchObject({ name: 'Bug', color: '#ff5f8f', scope: 'workspace' });
    const drift = await callTool(token, 'create_label', { name: 'Drift', project: 'SLATE' });
    expect(drift.structuredContent).toMatchObject({ name: 'Drift', scope: 'SLATE', color: expect.stringMatching(/^#[0-9a-f]{6}$/) });
    const list = await callTool(token, 'list_labels', { project: 'SLATE' });
    expect(list.structuredContent!.labels.map((l: { name: string }) => l.name)).toEqual(['Bug', 'Drift']);
    const dup = await callTool(token, 'create_label', { name: 'bug' });
    expect(dup).toMatchObject({ isError: true });
    expect(dup.content[0].text).toBe('A workspace label named "Bug" already exists.');
    await callTool(token, 'update_label', { label: 'Drift', project: 'SLATE', name: 'Drifting' });
    await callTool(token, 'delete_label', { label: 'Drifting', project: 'SLATE' });
    expect((await callTool(token, 'list_labels', { project: 'SLATE' })).structuredContent!.labels).toHaveLength(1);
  });

  it('sets labels on issues by name and filters by label', async () => {
    await callTool(token, 'create_label', { name: 'Perf' });
    const created = await callTool(token, 'create_issue', { project: 'SLATE', title: 'Faster sync', labels: ['bug', 'Perf'] });
    expect(created.structuredContent!.labels).toEqual(['Bug', 'Perf']);
    const id = created.structuredContent!.id as string;
    const updated = await callTool(token, 'update_issue', { issue: id, remove_labels: ['Bug'] });
    expect(updated.structuredContent!.labels).toEqual(['Perf']);
    const replaced = await callTool(token, 'update_issue', { issue: id, labels: ['Bug'] });
    expect(replaced.structuredContent!.labels).toEqual(['Bug']);
    // Replacing with a set that overlaps the current one keeps the shared label.
    const overlap = await callTool(token, 'update_issue', { issue: id, labels: ['Bug', 'Perf'] });
    expect(overlap.structuredContent!.labels).toEqual(['Bug', 'Perf']);
    const found = await callTool(token, 'search_issues', { project: 'SLATE', label: 'bug' });
    expect(found.structuredContent!.issues.map((i: { id: string }) => i.id)).toContain(id);
    expect(found.structuredContent!.issues[0].labels).toEqual(['Bug', 'Perf']);
    expect(found.content[0].text).toContain('Bug, Perf');
    const both = await callTool(token, 'update_issue', { issue: id, labels: ['Bug'], add_labels: ['Perf'] });
    expect(both).toMatchObject({ isError: true });
    expect(both.content[0].text).toBe('Use labels, or add_labels/remove_labels, not both.');
    const bad = await callTool(token, 'update_issue', { issue: id, add_labels: ['Nope'] });
    expect(bad.content[0].text).toBe('No label "Nope" in Slate. Valid: Bug, Perf.');
    const badRemove = await callTool(token, 'update_issue', { issue: id, remove_labels: ['Nope'] });
    expect(badRemove.content[0].text).toBe('No label "Nope" in Slate. Valid: Bug, Perf.');
    const bulk = await callTool(token, 'bulk_update_issues', { issues: [id], add_labels: ['Perf'] });
    expect(bulk.structuredContent!.results).toEqual([{ issue: id, ok: true }]);
    const bulkRemove = await callTool(token, 'bulk_update_issues', { issues: [id], remove_labels: ['Bug', 'Perf'] });
    expect(bulkRemove.structuredContent!.results).toEqual([{ issue: id, ok: true }]);
    expect((await callTool(token, 'get_issue', { issue: id })).structuredContent!.labels).toEqual([]);
  });

  it('create_label replayed after the label was deleted says so instead of "Created"', async () => {
    const first = await callTool(token, 'create_label', { name: 'Ephemeral', idempotency_key: 'eph-1' });
    expect(first.content[0].text).toMatch(/^Created label Ephemeral \(workspace\)\./);
    await callTool(token, 'delete_label', { label: 'Ephemeral' });
    const replay = await callTool(token, 'create_label', { name: 'Ephemeral', idempotency_key: 'eph-1' });
    expect(replay.isError).toBeFalsy();
    expect(replay.content[0].text).toMatch(/^That label \(Ephemeral\) was created earlier and has since been deleted\./);
    expect(replay.structuredContent).toMatchObject({ name: 'Ephemeral', deleted: true });
    const reused = await callTool(token, 'create_label', { name: 'Other', idempotency_key: 'eph-1' });
    expect(reused).toMatchObject({ isError: true });
    expect(reused.content[0].text).toBe('That idempotency_key was already used for a different change. Use a new key.');
  });

  it('update_label: the same key after a rename replays instead of failing', async () => {
    await callTool(token, 'create_label', { name: 'Rename label' });
    const args = { label: 'Rename label', name: 'Renamed label', idempotency_key: 'rn-lb' };
    const first = await callTool(token, 'update_label', args);
    expect(first.isError, first.content[0].text).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ name: 'Renamed label' });
    const again = await callTool(token, 'update_label', args);
    expect(again.isError, again.content[0].text).toBeFalsy();
    expect(again.structuredContent).toEqual(first.structuredContent);
    expect((await callTool(token, 'update_label', { ...args, idempotency_key: 'rn-lb-2' })).isError).toBe(true);
  });

  it('marks delete_label destructive and get_project lists labels', async () => {
    const tools = (await mcp(token, 'tools/list')).result!.tools as Array<{ name: string; annotations?: { destructiveHint?: boolean } }>;
    expect(tools.find((t) => t.name === 'delete_label')?.annotations?.destructiveHint).toBe(true);
    const project = await callTool(token, 'get_project', { project: 'SLATE' });
    expect(project.structuredContent!.labels).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Bug', scope: 'workspace' })]));
  });
});
