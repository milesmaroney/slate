import { type Browser, type Page } from '@playwright/test';
import { createIssue, editorsReady, createProject, enableVirtualAuthenticator, escapeRegex, expect, issueRow, shot, signUp, test } from './helpers';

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

/** A new person joins through an invite from `owner`, on a fresh browser context. */
async function join(owner: Page, browser: Browser, slug: string, email: string): Promise<Page> {
  const res = await owner.request.post(`/api/w/${slug}/invites`, { data: { email }, headers: { Origin: new URL(owner.url()).origin } });
  expect(res.status()).toBe(201);
  const page = await (await browser.newContext()).newPage();
  await enableVirtualAuthenticator(page);
  await page.goto(await inviteLink(owner, email));
  await page.getByRole('button', { name: 'Add passkey' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}`));
  return page;
}

const filterMenu = (page: Page) => page.getByRole('dialog', { name: 'Filter' });

test('assignees: pick a member, filter by them, and a removed member reads as a former member', async ({ page, browser }) => {
  // Miles owns "Anytime" with project ANY; Dillon is a member. The name comes from the address.
  await signUp(page);
  const origin = new URL(page.url()).origin;
  const created = await page.request.post('/api/workspaces', { data: { name: 'Anytime' }, headers: { Origin: origin } });
  const slug = ((await created.json()) as { workspace: { slug: string } }).workspace.slug;
  const tag = hex8();
  const dillonEmail = `dillon.${tag}@example.test`;
  const dillonName = `Dillon ${tag.replace(/\b\w/, (c) => c.toUpperCase())}`;
  const dillon = await join(page, browser, slug, dillonEmail);
  await page.goto(`/w/${slug}`);
  await createProject(page, 'Anytime', 'ANY');
  await createIssue(page, 'Ship the thing');

  // 1. A opens the picker: Me, Unassigned, then Dillon. Pick him.
  await expect(issueRow(page, 'Ship the thing')).toContainText('ANY-1');
  await page.goto(`/w/${slug}/i/ANY-1`);
  await expect(page.getByRole('button', { name: /^Assignee: Unassigned$/ })).toBeVisible();
  await editorsReady(page);
  await page.keyboard.press('a');
  const listbox = page.getByRole('listbox');
  const names = listbox.getByRole('option');
  await expect(names).toHaveCount(3);
  await expect(names.nth(0)).toHaveText(/^Me/);
  await expect(names.nth(1)).toHaveText(/^Unassigned/);
  await expect(names.nth(2)).toContainText(dillonName);
  await shot(page, 'assignee-picker');
  await names.nth(2).click();
  await expect(page.getByRole('button', { name: new RegExp(`^Assignee: ${escapeRegex(dillonName)}$`) })).toBeVisible();

  // 2. Dillon's My Issues lists it, live.
  await dillon.goto(`/w/${slug}/my`);
  await expect(issueRow(dillon, 'Ship the thing')).toBeVisible();

  // 3. The Assignee filter: Me, Unassigned, Dillon.
  await page.goto(`/w/${slug}/p/ANY`);
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await filterMenu(page).getByRole('option', { name: /^Assignee/ }).click();
  const choices = filterMenu(page).getByRole('option');
  await expect(choices.nth(0)).toHaveText(/^Me/);
  await expect(choices.nth(1)).toHaveText(/^Unassigned/);
  await expect(choices.nth(2)).toContainText(dillonName);
  await expect(filterMenu(page).getByText('Former members')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 4. Miles removes Dillon.
  await page.goto(`/w/${slug}/settings`);
  const row = page.getByRole('region', { name: 'Workspace' }).getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: dillonEmail });
  await row.getByRole('button', { name: /^Remove / }).click();
  await page.getByRole('dialog', { name: /^Remove .+ from Anytime\?$/ }).getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(row).toHaveCount(0);

  await page.goto(`/w/${slug}/i/ANY-1`);
  await expect(page.getByRole('button', { name: new RegExp(`^Assignee: ${escapeRegex(dillonName)} \\(former member\\)$`) })).toBeVisible();
  await page.keyboard.press('a');
  await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(2);
  await expect(page.getByRole('listbox')).not.toContainText(dillonName);
  await page.keyboard.press('Escape');

  await page.goto(`/w/${slug}/p/ANY`);
  await expect(issueRow(page, 'Ship the thing')).toBeVisible();
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await filterMenu(page).getByRole('option', { name: /^Assignee/ }).click();
  await expect(filterMenu(page).getByText('Former members', { exact: true })).toBeVisible();
  await shot(page, 'former-member-filter');
  await filterMenu(page).getByRole('option', { name: new RegExp(`^${escapeRegex(dillonName)}`) }).click();
  await page.keyboard.press('Escape');
  await expect(issueRow(page, 'Ship the thing')).toBeVisible();

  // 5. Editing that issue's title still saves: no rejection.
  await page.goto(`/w/${slug}/i/ANY-1`);
  await page.getByRole('heading', { level: 1 }).getByRole('textbox').or(page.getByLabel('Title')).first().fill('Ship the thing, renamed');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Assign to a current member/)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Ship the thing, renamed').first()).toBeVisible();
  await dillon.context().close();
});
