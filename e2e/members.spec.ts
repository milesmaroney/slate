import { type Browser, type Page } from '@playwright/test';
import { enableVirtualAuthenticator, expect, shot, signUp, test } from './helpers';

const hex8 = () => crypto.randomUUID().slice(0, 8);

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

const invite = (owner: Page, slug: string, email: string) =>
  owner.request.post(`/api/w/${slug}/invites`, { data: { email }, headers: { Origin: new URL(owner.url()).origin } });

/** A new person joins through an invite from `owner`, on a fresh browser context. */
async function join(owner: Page, browser: Browser, slug: string, email: string): Promise<Page> {
  expect((await invite(owner, slug, email)).status()).toBe(201);
  const page = await (await browser.newContext()).newPage();
  await enableVirtualAuthenticator(page);
  await page.goto(await inviteLink(owner, email));
  await page.getByRole('button', { name: 'Add passkey' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}`));
  return page;
}

/** The workspace ids found in this browser's IndexedDB (replica, history and activity keys; pending edits). */
async function storedWorkspaces(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const found = new Set<string>();
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('slate:')) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const all = <T,>(store: string, kind: 'keys' | 'values') =>
          new Promise<T[]>((resolve, reject) => {
            const req = db.transaction(store).objectStore(store)[kind === 'keys' ? 'getAllKeys' : 'getAll']();
            req.onsuccess = () => resolve(req.result as T[]);
            req.onerror = () => reject(req.error);
          });
        for (const key of await all<string>('replicas', 'keys')) found.add(String(key).replace(/^(history|activity):/, ''));
        for (const row of await all<{ workspaceId: string }>('pending', 'values')) found.add(row.workspaceId);
      } finally {
        db.close();
      }
    }
    return [...found];
  });
}

test('members: roles, remove, leave and rename; losing a workspace closes and wipes the tab', async ({ page, browser }) => {
  // Miles owns "Anytime"; Dillon and Erin are invited and accepted.
  await signUp(page);
  const origin = new URL(page.url()).origin;
  const created = await page.request.post('/api/workspaces', { data: { name: 'Anytime' }, headers: { Origin: origin } });
  const anytime = ((await created.json()) as { workspace: { id: string; slug: string } }).workspace;
  const dillonEmail = `dillon-${hex8()}@example.test`;
  const erinEmail = `erin-${hex8()}@example.test`;
  const dillon = await join(page, browser, anytime.slug, dillonEmail);
  const erin = await join(page, browser, anytime.slug, erinEmail);

  // 1. Miles: Dillon's row has a role menu and Remove; Miles's own row has neither.
  await page.goto(`/w/${anytime.slug}/settings`);
  const workspace = page.getByRole('region', { name: 'Workspace' });
  const members = workspace.getByRole('list', { name: 'Members' });
  await expect(members.getByRole('listitem')).toHaveCount(3);
  const dillonRow = members.getByRole('listitem').filter({ hasText: dillonEmail });
  const erinRow = members.getByRole('listitem').filter({ hasText: erinEmail });
  const milesRow = members.getByRole('listitem').filter({ hasText: 'Owner' });
  await expect(dillonRow.getByRole('button', { name: /^Role for / })).toBeVisible();
  await expect(dillonRow.getByRole('button', { name: /^Remove / })).toBeVisible();
  await expect(milesRow.getByRole('button', { name: /^Role for / })).toHaveCount(0);
  await expect(milesRow.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await dillonRow.getByRole('button', { name: /^Role for / }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Admin' })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: 'Member' })).toBeChecked();
  await shot(page, 'members-owner-menu');

  // 2. Dillon, a member: no role menus, no Remove, no invite form; the name is read-only with the reason.
  await dillon.goto(`/w/${anytime.slug}/settings`);
  const dWorkspace = dillon.getByRole('region', { name: 'Workspace' });
  await expect(dWorkspace.getByRole('list', { name: 'Members' }).getByRole('listitem')).toHaveCount(3);
  await expect(dWorkspace.getByRole('button', { name: /^Role for / })).toHaveCount(0);
  await expect(dWorkspace.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await expect(dWorkspace.getByRole('heading', { name: 'Invite by email' })).toHaveCount(0);
  await expect(dWorkspace.getByLabel('Name')).toBeDisabled();
  await dWorkspace.getByLabel('Name').hover({ force: true });
  await expect(dillon.getByRole('tooltip')).toHaveText('Only admins can change this');
  await dillon.keyboard.press('Escape');
  await shot(dillon, 'members-member-view');

  // 3. Miles makes Dillon an admin; Dillon's page follows live. He renames the workspace; Miles's sidebar follows.
  await page.keyboard.press('Escape');
  await dillonRow.getByRole('button', { name: /^Role for / }).click();
  await page.getByRole('menuitemradio', { name: 'Admin' }).click();
  await expect(dWorkspace.getByLabel('Name')).toBeEnabled();
  const dErin = dWorkspace.getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: erinEmail });
  await expect(dErin.getByRole('button', { name: /^Remove / })).toBeVisible();
  await expect(dWorkspace.getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: 'Owner' }).getByRole('button', { name: /^Remove / })).toHaveCount(0);
  // An admin has no Remove on their own row, and no role menu anywhere.
  await expect(dWorkspace.getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: dillonEmail }).getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await expect(dWorkspace.getByRole('button', { name: /^Role for / })).toHaveCount(0);
  // Another admin: Dillon sees no Remove on that row. Erin goes back to member for what follows.
  await erinRow.getByRole('button', { name: /^Role for / }).click();
  await page.getByRole('menuitemradio', { name: 'Admin' }).click();
  await expect(dErin.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await erinRow.getByRole('button', { name: /^Role for / }).click();
  await page.getByRole('menuitemradio', { name: 'Member' }).click();
  await expect(dErin.getByRole('button', { name: /^Remove / })).toBeVisible();
  await dWorkspace.getByLabel('Name').fill('Anytime HQ');
  await dWorkspace.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: 'Anytime HQ' }).first()).toBeVisible();
  await expect(dillon.getByRole('button', { name: 'Anytime HQ' }).first()).toBeVisible();

  // 4. Review focus: Dillon opens Remove on Erin; Miles demotes Dillon; Dillon confirms and is refused.
  await dErin.getByRole('button', { name: /^Remove / }).click();
  const removeDialog = dillon.getByRole('dialog', { name: /^Remove .+ from Anytime HQ\?$/ });
  await expect(removeDialog).toContainText('They lose access at once, on every device. Their issues stay assigned to them.');
  await dillonRow.getByRole('button', { name: /^Role for / }).click();
  await page.getByRole('menuitemradio', { name: 'Member' }).click();
  await expect(dWorkspace.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await removeDialog.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(removeDialog.getByRole('alert')).toHaveText('Only workspace admins can do that.');
  await expect(erinRow).toBeVisible(); // Erin is still a member
  await removeDialog.getByRole('button', { name: 'Close' }).click();

  // 5. Dillon leaves: he lands on his personal workspace, and nothing of Anytime stays on his device.
  expect(await storedWorkspaces(dillon)).toContain(anytime.id);
  await dWorkspace.getByRole('button', { name: 'Leave workspace' }).click();
  await expect(dillon.getByRole('dialog', { name: 'Leave Anytime HQ?' })).toContainText('You lose access at once. Ask an admin to invite you back.');
  await dillon.getByRole('dialog').getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(dillon.getByText('You no longer have access to Anytime HQ.')).toBeVisible();
  await expect(dillon).not.toHaveURL(new RegExp(`/w/${anytime.slug}`));
  await expect(dillon.getByRole('button', { name: 'Personal' }).first()).toBeVisible();
  await expect.poll(() => storedWorkspaces(dillon)).not.toContain(anytime.id);
  await shot(dillon, 'left-workspace');
  await expect(members.getByRole('listitem')).toHaveCount(2); // Miles's list follows

  // 6. Re-invited, Dillon rejoins; Miles removes him and his open tab is closed and wiped.
  expect((await invite(page, anytime.slug, dillonEmail)).status()).toBe(201);
  await dillon.goto(await inviteLink(page, dillonEmail));
  await expect(dillon).toHaveURL(new RegExp(`/w/${anytime.slug}`));
  await expect(dillon.getByRole('button', { name: 'Anytime HQ' }).first()).toBeVisible();
  await expect.poll(() => storedWorkspaces(dillon)).toContain(anytime.id);
  await expect(members.getByRole('listitem')).toHaveCount(3);
  await dillonRow.getByRole('button', { name: /^Remove / }).click();
  const confirm = page.getByRole('dialog', { name: /^Remove .+ from Anytime HQ\?$/ });
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(dillon.getByText('You no longer have access to Anytime HQ.')).toBeVisible();
  await expect(dillon.getByRole('button', { name: 'Personal' }).first()).toBeVisible();
  await expect.poll(() => storedWorkspaces(dillon)).not.toContain(anytime.id);
  await shot(dillon, 'removed-from-workspace');
  await Promise.all([dillon.context().close(), erin.context().close()]);
});
