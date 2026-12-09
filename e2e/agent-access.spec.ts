import type { Page } from '@playwright/test';
import { inviteAndAccept } from './fixtures/team';
import { createProject, expect, issueLink, mcpClient, shot, signUp, test, tool, uniqueEmail } from './helpers';

const origin = (page: Page) => new URL(page.url()).origin;

test("a token's level is chosen, shown and changed in Settings", async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  await page.getByRole('link', { name: 'Settings' }).click();

  // The form defaults to Edit and offers Manage, because the user owns the workspace.
  const form = page.locator('form').filter({ hasText: 'Token name' }).locator('select');
  await expect(form).toHaveValue('edit');
  await expect(form.locator('option')).toHaveText(['Read', 'Edit', 'Manage']);

  await page.getByLabel('Token name').fill('Reader');
  await form.selectOption('read');
  await page.getByRole('button', { name: 'Create token' }).click();
  const token = (await page.getByRole('region', { name: 'New token' }).locator('code').textContent())!.trim();
  const row = page.getByLabel(/^Access for Reader \(slate_/);
  await expect(row).toHaveValue('read');
  await shot(page, 'token-access-read');

  const agent = await mcpClient(token);
  await expect(tool(agent, 'create_issue', { project: 'SLATE', title: 'Filed by an agent' })).rejects.toThrow(
    'This connection is read-only. Change its access in Slate → Settings → API tokens.',
  );
  expect((await tool(agent, 'search_issues', { project: 'SLATE' })).issues).toEqual([]);

  // The level changes with no new token, and applies to the next call.
  await row.selectOption('edit');
  await expect(row).toHaveValue('edit');
  await page.reload();
  await expect(page.getByLabel(/^Access for Reader \(slate_/)).toHaveValue('edit');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  const created = await tool(agent, 'create_issue', { project: 'SLATE', title: 'Filed by an agent' });
  expect(created.id).toBe('SLATE-1');
  await expect(issueLink(page, 'Filed by an agent')).toBeVisible();
  await shot(page, 'token-access-edit-issue-live');
  await agent.close();
});

test("\"Acts as Edit\" shows only while the person is a member", async ({ page: miles, browser }) => {
  await signUp(miles);
  const created = await miles.request.post('/api/workspaces', { data: { name: 'Crew' }, headers: { Origin: origin(miles) } });
  expect(created.status()).toBe(201);
  const crew = ((await created.json()) as { workspace: { slug: string } }).workspace;
  const dillon = await (await browser.newContext()).newPage();
  await inviteAndAccept(miles, dillon, crew.slug, uniqueEmail('dillon'));
  const me = (await (await dillon.request.get('/api/me')).json()) as { user: { id: string }; workspaces: { slug: string; kind: string }[] };
  const setRole = async (role: 'admin' | 'member') =>
    expect((await miles.request.patch(`/api/w/${crew.slug}/members/${me.user.id}`, { data: { role }, headers: { Origin: origin(miles) } })).status()).toBe(200);

  // As an admin, Dillon makes a Manage token for Crew; then he is made a member again.
  await setRole('admin');
  const token = await dillon.request.post('/api/tokens', { data: { name: 'Ops', workspaceSlug: crew.slug, access: 'manage' }, headers: { Origin: origin(dillon) } });
  expect(token.status()).toBe(201);
  await setRole('member');
  const tokens = dillon.getByRole('region', { name: 'API tokens' });
  const row = tokens.getByRole('listitem').filter({ hasText: 'Ops' });
  await dillon.goto(`/w/${crew.slug}/settings`);
  await expect(row).toContainText("Acts as Edit while you're a member.");
  await shot(dillon, 'token-acts-as-edit-member');

  // Removed from Crew, he is no member at all: the note would be untrue, so it goes.
  expect((await miles.request.delete(`/api/w/${crew.slug}/members/${me.user.id}`, { headers: { Origin: origin(miles) } })).status()).toBe(200);
  const personal = me.workspaces.find((w) => w.kind === 'personal')!;
  await dillon.goto(`/w/${personal.slug}/settings`);
  await expect(row).toBeVisible();
  await expect(row).not.toContainText('Acts as Edit');
  await shot(dillon, 'token-former-member');
  await dillon.context().close();
});
