import { type Page } from '@playwright/test';
import { enableVirtualAuthenticator, expect, shot, signUp, test } from './helpers';

const hex8 = () => crypto.randomUUID().slice(0, 8);

async function inviteLink(page: Page, email: string): Promise<string> {
  let link = '';
  await expect
    .poll(async () => {
      const mail = (await (await page.request.get(`/api/dev/outbox?to=${encodeURIComponent(email)}`)).json()) as { text: string } | null;
      link = mail?.text.match(/https?:\/\/\S+\/invite#token=[\w-]+/)?.[0] ?? '';
      return link;
    }, { timeout: 5_000 })
    .not.toBe('');
  return link;
}

test('the owner invites someone straight in as an admin (SLATE-90)', async ({ page, browser }) => {
  await signUp(page);
  const created = await page.request.post('/api/workspaces', { data: { name: 'Anytime' }, headers: { Origin: new URL(page.url()).origin } });
  const { slug } = ((await created.json()) as { workspace: { slug: string } }).workspace;
  await page.goto(`/w/${slug}/settings`);
  const workspace = page.getByRole('region', { name: 'Workspace' });

  // The owner's form has a Role choice, Member by default.
  const role = workspace.getByLabel('Role for the invite');
  await expect(role).toHaveValue('member');
  const email = `dillon-${hex8()}@example.test`;
  await workspace.getByLabel('Email to invite').fill(email);
  await role.selectOption('admin');
  await expect(workspace.getByText('They join as an admin.', { exact: false })).toBeVisible();
  await workspace.getByRole('button', { name: 'Send invite' }).click();
  const pending = workspace.getByRole('list', { name: 'Pending invites' });
  const row = pending.getByRole('listitem').filter({ hasText: email });
  await expect(row).toContainText('Admin');
  await shot(page, 'invite-as-admin');

  // Dillon accepts and lands as an admin: the members list says so, and his admin controls work.
  const dillon = await (await browser.newContext()).newPage();
  await enableVirtualAuthenticator(dillon);
  await dillon.goto(await inviteLink(page, email));
  await dillon.getByRole('button', { name: 'Add passkey' }).click();
  await expect(dillon).toHaveURL(new RegExp(`/w/${slug}`));
  const members = workspace.getByRole('list', { name: 'Members' });
  await expect(members.getByRole('listitem').filter({ hasText: email })).toContainText('Admin');
  await expect(dillon.getByRole('button', { name: 'New project' })).toBeEnabled();

  // As an admin, Dillon's own invite form has no Role choice: only the owner makes admins.
  await dillon.goto(`/w/${slug}/settings`);
  const his = dillon.getByRole('region', { name: 'Workspace' });
  await expect(his.getByLabel('Email to invite')).toBeVisible();
  await expect(his.getByLabel('Role for the invite')).toHaveCount(0);
  await expect(his.getByText('They join as a member.', { exact: false })).toBeVisible();
  await shot(dillon, 'admin-invite-form');
  await dillon.context().close();
});
