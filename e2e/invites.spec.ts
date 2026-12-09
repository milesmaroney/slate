import { type Page } from '@playwright/test';
import { createProject, enableVirtualAuthenticator, expect, shot, signUp, test } from './helpers';

const hex8 = () => crypto.randomUUID().slice(0, 8);

/** The invite link from the dev outbox (the mail is the only way to get the token). */
async function inviteLink(page: Page, email: string): Promise<string> {
  let link = '';
  await expect
    .poll(
      async () => {
        const mail = (await (await page.request.get(`/api/dev/outbox?to=${encodeURIComponent(email)}`)).json()) as { text: string } | null;
        link = mail?.text.match(/https?:\/\/\S+\/invite#token=[\w-]+/)?.[0] ?? '';
        return link;
      },
      { timeout: 5_000 },
    )
    .not.toBe('');
  return link;
}

async function invite(page: Page, email: string): Promise<void> {
  const workspace = page.getByRole('region', { name: 'Workspace' });
  await workspace.getByLabel('Email to invite').fill(email);
  await workspace.getByRole('button', { name: 'Send invite' }).click();
  await expect(workspace.getByRole('list', { name: 'Pending invites' }).getByText(email)).toBeVisible();
}

test('an admin invites by email and the invitee signs up through the link', async ({ page, browser }) => {
  // Miles owns the new team workspace "Anytime", with one project.
  await signUp(page);
  const created = await page.request.post('/api/workspaces', { data: { name: 'Anytime' }, headers: { Origin: new URL(page.url()).origin } });
  const { slug } = ((await created.json()) as { workspace: { slug: string } }).workspace;
  await page.goto(`/w/${slug}`);
  await createProject(page, 'Orbit', 'ORBIT');

  // Settings → Workspace: the name, the members, the invite form.
  await page.goto(`/w/${slug}/settings`);
  const workspace = page.getByRole('region', { name: 'Workspace' });
  await expect(workspace.getByLabel('Name')).toHaveValue('Anytime');
  const members = workspace.getByRole('list', { name: 'Members' });
  await expect(members.getByRole('listitem')).toHaveCount(1);
  await expect(members).toContainText('Owner');
  await expect(members).toContainText('Joined');
  await expect(workspace.getByRole('heading', { name: 'Invite by email' })).toBeVisible();
  await shot(page, 'members-owner');

  // Invite Dillon (an address that is not on the allowlist).
  const dillonEmail = `dillon-${hex8()}@example.test`;
  await invite(page, dillonEmail);
  const pending = workspace.getByRole('list', { name: 'Pending invites' });
  await expect(pending).toContainText('Sent');
  await expect(pending).toContainText('Expires');
  await expect(workspace.getByRole('button', { name: `Resend invite to ${dillonEmail}` })).toBeVisible();
  await expect(workspace.getByRole('button', { name: `Cancel invite to ${dillonEmail}` })).toBeVisible();
  await shot(page, 'invite-pending');

  // Dillon opens the link in a fresh browser and adds a passkey.
  const dillon = await (await browser.newContext()).newPage();
  await enableVirtualAuthenticator(dillon);
  const link = await inviteLink(page, dillonEmail);
  await dillon.goto(link);
  await dillon.getByRole('button', { name: 'Add passkey' }).click();
  await expect(dillon).toHaveURL(new RegExp(`/w/${slug}$|/w/${slug}/p/ORBIT`));
  await expect(dillon.getByRole('button', { name: 'Anytime' }).first()).toBeVisible();
  await shot(dillon, 'invite-landed');

  // Miles sees Dillon join, live; the invite leaves the pending list.
  await expect(members.getByRole('listitem')).toHaveCount(2);
  const row = members.getByRole('listitem').filter({ hasText: dillonEmail });
  await expect(row).toContainText('Member');
  await expect(pending).not.toContainText(dillonEmail);
  await expect(workspace.getByText('No pending invites.')).toBeVisible();

  // Dillon is a member: admin-only controls are disabled with the reason, everyday ones still work.
  const reason = 'Only admins can change this';
  await expect(dillon.getByRole('button', { name: 'New project' })).toBeDisabled();
  await dillon.getByRole('button', { name: 'New project' }).hover();
  await expect(dillon.getByRole('tooltip')).toHaveText(reason);
  await dillon.keyboard.press('Escape');

  await dillon.goto(`/w/${slug}/p/ORBIT/settings`);
  const keySection = dillon.getByRole('region', { name: 'Key' });
  await expect(keySection.getByRole('button', { name: 'Rename key' })).toBeDisabled();
  await keySection.getByRole('button', { name: 'Rename key' }).hover();
  await expect(dillon.getByRole('tooltip')).toHaveText(reason);
  await dillon.keyboard.press('Escape');
  const statuses = dillon.getByRole('region', { name: 'Statuses' });
  await expect(statuses.getByRole('button', { name: 'Add status' }).first()).toBeDisabled();
  await statuses.getByRole('button', { name: 'Add status' }).first().hover();
  await expect(dillon.getByRole('tooltip')).toHaveText(reason);
  await dillon.keyboard.press('Escape');

  const labels = dillon.getByRole('region', { name: 'Labels' });
  await labels.getByRole('button', { name: 'Add label' }).click();
  await labels.getByLabel('New label name').fill('Crash');
  await labels.getByLabel('New label name').press('Enter');
  await expect(labels.getByLabel('Name of Crash')).toBeVisible();

  await dillon.goto(`/w/${slug}/p/ORBIT/milestones`);
  await dillon.getByRole('button', { name: 'New milestone' }).first().click();
  const dialog = dillon.getByRole('dialog', { name: 'New milestone' });
  await dialog.getByLabel('Name').fill('Beta');
  await dialog.getByRole('button', { name: 'Create milestone' }).click();
  await expect(dillon.getByRole('article', { name: 'Beta', exact: true })).toBeVisible();

  await dillon.goto(`/w/${slug}/settings`);
  const types = dillon.getByRole('region', { name: 'Issue types' });
  await expect(types.getByRole('button', { name: 'Add issue type' })).toBeDisabled();
  await types.getByRole('button', { name: 'Add issue type' }).hover();
  await expect(dillon.getByRole('tooltip')).toHaveText(reason);
  await dillon.keyboard.press('Escape');
  // A member sees the members, but not the invites.
  await expect(dillon.getByRole('region', { name: 'Workspace' }).getByRole('heading', { name: 'Invite by email' })).toHaveCount(0);
  await shot(dillon, 'member-controls');

  // The link works once.
  await dillon.goto(link);
  await expect(dillon.getByText(/This invite has expired or was cancelled\. Ask .+ for a new one\./)).toBeVisible();

  // Signed in as someone else: nothing changes until Miles chooses to sign out and accept.
  await page.goto(`/w/${slug}/settings`);
  const thirdEmail = `third-${hex8()}@example.test`;
  await invite(page, thirdEmail);
  const milesDb = await page.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()) as { user: { id: string } };
    return `slate:${me.user.id}`;
  });
  expect(await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))).toContain(milesDb);
  await page.goto(await inviteLink(page, thirdEmail));
  await expect(page.getByText(`This invite is for ${thirdEmail}. You're signed in as`)).toBeVisible();
  await shot(page, 'invite-other-account');
  await page.getByRole('button', { name: 'Sign out and accept' }).click();
  await expect(page.getByRole('button', { name: 'Add passkey' })).toBeVisible();
  expect(await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))).not.toContain(milesDb);
  await page.getByRole('button', { name: 'Add passkey' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}`));
  await expect(page.getByRole('button', { name: 'Anytime' }).first()).toBeVisible();
});
