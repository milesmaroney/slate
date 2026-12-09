import type { Page } from '@playwright/test';
import { createIssue, createProject, createTokenInUi, editTitle, expect, mcpClient, savedReplica, shot, signInWithLink, signUp, test, tool } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
const EMPTY = "You're all caught up. Changes by agents and GitHub show up here.";

const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
const inboxLink = (page: Page) => sidebar(page).getByRole('link', { name: /^Inbox\b/ });
const inbox = (page: Page) => page.getByRole('grid', { name: 'Inbox' });
/** The inbox's rows in display order, by issue ID. */
const rowIds = (page: Page) => inbox(page).getByRole('row').evaluateAll((rows) => rows.map((r) => (r.getAttribute('aria-label') ?? '').split(' ')[0]));
const row = (page: Page, id: string) => inbox(page).getByRole('row', { name: new RegExp(`^${id} `) });

/** The sidebar's Inbox link carries the unread count ("Inbox 3 unread"); with nothing unread it is plain "Inbox". */
async function expectBadge(page: Page, n: number, timeout?: number) {
  if (n === 0) await expect(inboxLink(page)).toHaveAccessibleName('Inbox', { timeout });
  else await expect(inboxLink(page)).toHaveAccessibleName(`Inbox ${n} unread`, { timeout });
}

test('Inbox: agent changes arrive live, unread count syncs across browsers, U, E, Mark all read; my own edits never show (review focus 1)', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email, slug } = await signUp(a);
  await createProject(a, 'Harbor', 'INB');
  for (const title of ['Alpha', 'Bravo', 'Charlie', 'Delta']) await createIssue(a, title);
  const agent = await mcpClient(await createTokenInUi(a, 'Inbox agent'));

  // Nothing yet: the issues I created are not news.
  await sidebar(a).getByRole('link', { name: 'Inbox' }).click();
  await expect(a).toHaveURL(new RegExp(`/w/${slug}/inbox$`));
  await expect(a.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  await expect(a.getByText(EMPTY)).toBeVisible();
  await expectBadge(a, 0);

  // A second browser on the same account, also on the Inbox.
  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await b.goto(`/w/${slug}/inbox`);
  await expect(b.getByText(EMPTY)).toBeVisible();

  // The agent edits three issues and comments on the first. No reload anywhere.
  await tool(agent, 'update_issue', { issue: 'INB-1', priority: 'high' });
  await tool(agent, 'update_issue', { issue: 'INB-2', status: 'In Progress' });
  await tool(agent, 'update_issue', { issue: 'INB-3', title: 'Charlie renamed' });
  await tool(agent, 'add_comment', { issue: 'INB-1', body: 'Looked into this.' });

  await expect.poll(() => rowIds(a)).toEqual(['INB-1', 'INB-3', 'INB-2']);
  await expectBadge(a, 3);
  await expect(row(a, 'INB-1')).toContainText('commented: "Looked into this."');
  await expect(row(a, 'INB-1')).toContainText('+1 more');
  await expect(row(a, 'INB-1')).toContainText('Inbox agent');
  await expect(row(a, 'INB-3')).toContainText('Charlie renamed');
  for (const id of ['INB-1', 'INB-3', 'INB-2']) await expect(row(a, id)).toHaveAttribute('data-unread', 'true');
  await expect(inbox(a).getByRole('rowheader', { name: 'Today' })).toBeVisible();
  await expectBadge(b, 3);

  // My own edit (from the other browser) never appears: Delta stays out.
  await b.goto(`/w/${slug}/i/INB-4`);
  await editTitle(b, 'Delta by me');
  await b.goto(`/w/${slug}/inbox`);
  await expect.poll(() => rowIds(b)).toEqual(['INB-1', 'INB-3', 'INB-2']);
  await expect.poll(() => rowIds(a)).toEqual(['INB-1', 'INB-3', 'INB-2']);

  // Opening one (a click: the peek, on desktop) reads it here and, within 2 s, in the other browser.
  await row(a, 'INB-3').click();
  await expect(a.getByRole('complementary', { name: 'Issue peek' })).toBeVisible();
  await expect(a.getByRole('complementary', { name: 'Issue peek' }).getByLabel('Title')).toHaveValue('Charlie renamed');
  await expectBadge(a, 2);
  await expect(row(a, 'INB-3')).toHaveAttribute('data-unread', 'false');
  await expectBadge(b, 2, 2_000);
  await expect(row(b, 'INB-3')).toHaveAttribute('data-unread', 'false', { timeout: 2_000 });
  await a.keyboard.press('Escape');
  await expect(a.getByRole('complementary', { name: 'Issue peek' })).toHaveCount(0);
  await expect(row(a, 'INB-3')).toBeFocused();
  await shot(a, '2d-03-inbox', { settle: true });

  // U makes it unread again (everywhere).
  await a.keyboard.press('u');
  await expectBadge(a, 3);
  await expect(row(a, 'INB-3')).toHaveAttribute('data-unread', 'true');
  await expectBadge(b, 3, 2_000);

  // E reads the focused row and moves to the next; J/K move.
  await a.keyboard.press('e');
  await expectBadge(a, 2);
  await expect(row(a, 'INB-2')).toBeFocused();
  await a.keyboard.press('k');
  await a.keyboard.press('k');
  await expect(row(a, 'INB-1')).toBeFocused();
  await a.keyboard.press('j');
  await expect(row(a, 'INB-3')).toBeFocused();

  // Shift+E: Mark all read.
  await a.keyboard.press('Shift+E');
  await expectBadge(a, 0);
  for (const id of ['INB-1', 'INB-3', 'INB-2']) await expect(row(a, id)).toHaveAttribute('data-unread', 'false');
  await expectBadge(b, 0, 2_000);

  // My own edit to an issue the agent touched doesn't make it unread again.
  await b.goto(`/w/${slug}/i/INB-1`);
  await editTitle(b, 'Alpha by me');
  await expect(row(a, 'INB-1')).toContainText('Alpha by me');
  await expectBadge(a, 0);
  await expect(row(a, 'INB-1')).toHaveAttribute('data-unread', 'false');
  await expectBadge(b, 0);

  // A newer change makes a read issue unread again, live; the palette's Mark all read reads it.
  await tool(agent, 'add_comment', { issue: 'INB-2', body: 'One more thing.' });
  await expect.poll(() => rowIds(a)).toEqual(['INB-2', 'INB-1', 'INB-3']);
  await expectBadge(a, 1);
  await expectBadge(b, 1);
  await b.keyboard.press('ControlOrMeta+k');
  const palette = b.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('mark all');
  await palette.getByRole('option', { name: /Mark all read/ }).click();
  await expectBadge(b, 0);
  await expectBadge(a, 0, 2_000);

  // A reload refetches from the server: the rows read exactly as the live merge built them, and stay read.
  const live = await inbox(a).innerText();
  await a.reload();
  await expect.poll(() => rowIds(a)).toEqual(['INB-2', 'INB-1', 'INB-3']);
  await expect.poll(() => inbox(a).innerText()).toBe(live);
  await expectBadge(a, 0);
  await agent.close();
});

test('Inbox: Enter opens the issue page on a phone; a purged issue leaves the inbox live', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Harbor', 'INB');
  const agent = await mcpClient(await createTokenInUi(page, 'Inbox agent'));
  await tool(agent, 'create_issue', { project: 'INB', title: 'Keep me' });
  await tool(agent, 'create_issue', { project: 'INB', title: 'Purge me' });
  await tool(agent, 'delete_issue', { issue: 'INB-2' });

  const inboxRequests = () => requests.filter((u) => /\/api\/w\/[^/]+\/inbox$/.test(new URL(u).pathname)).length;
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(`/w/${slug}/inbox`);
  await expect.poll(() => rowIds(page)).toEqual(['INB-2', 'INB-1']);

  // Focus refetches only when the last fetch is more than 30 s old.
  const fetched = inboxRequests();
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.waitForTimeout(500);
  expect(inboxRequests()).toBe(fetched);

  // A month on, the purge takes the trashed one: its row goes without a reload.
  const status = await page.evaluate(
    async ({ slug, now }) => (await fetch('/api/dev/purge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, now }) })).status,
    { slug, now: Date.now() + 31 * DAY },
  );
  expect(status).toBe(200);
  await expect.poll(() => rowIds(page)).toEqual(['INB-1']);

  // On a phone, opening an item goes to the issue page (there is no peek), and reads it.
  await page.setViewportSize({ width: 375, height: 812 });
  await shot(page, '2d-03-inbox-phone', { settle: true });
  await expect(page.getByRole('button', { name: 'Menu, 1 unread', exact: true })).toBeVisible();
  await row(page, 'INB-1').click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/INB-1$`));
  await page.goto(`/w/${slug}/inbox`);
  await expect(row(page, 'INB-1')).toHaveAttribute('data-unread', 'false');
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  await agent.close();
});

test('Inbox: a reload onto a cached replica never shows a count the server did not give, even if the inbox fetch fails', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Harbor', 'INB');
  for (const title of ['Alpha', 'Bravo']) await createIssue(page, title);
  const agent = await mcpClient(await createTokenInUi(page, 'Inbox agent'));
  // Every value the sidebar's Inbox link shows, from the first paint of each load.
  await page.addInitScript(() => {
    const seen: string[] = ((window as unknown as { badges: string[] }).badges = []);
    new MutationObserver(() => {
      const text = document.querySelector('nav[aria-label="Workspace"] a[href$="/inbox"]')?.textContent ?? '';
      if (text && seen.at(-1) !== text) seen.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const badges = () => page.evaluate(() => (window as unknown as { badges: string[] }).badges);

  // The agent changes INB-1 while the tab is open: the cached replica will hold it.
  await sidebar(page).getByRole('link', { name: 'Inbox' }).click();
  await tool(agent, 'update_issue', { issue: 'INB-1', priority: 'high' });
  await expectBadge(page, 1);
  // The replica is saved 300 ms after a change: wait until the saved copy holds the agent's priority (High).
  await expect.poll(async () => ((await savedReplica(page))?.rows.issues ?? []).some((i: { number: number; priority: number }) => i.number === 1 && i.priority === 2)).toBe(true);
  await page.goto('about:blank');

  // While it's closed, the agent changes INB-2. The reload's catch-up brings only that change; the fetch is held back
  // until well after it, and the badge goes straight from nothing to the server's 2.
  await tool(agent, 'update_issue', { issue: 'INB-2', title: 'Bravo renamed' });
  await page.route('**/api/w/*/inbox', async (route) => {
    await new Promise((r) => setTimeout(r, 2_000));
    await route.continue().catch(() => {}); // a request still held at unroute was already let through
  });
  await page.goto(`/w/${slug}/inbox`);
  await expectBadge(page, 2, 10_000);
  expect(await badges()).toEqual(['Inbox', 'Inbox2 unread']);
  await page.unroute('**/api/w/*/inbox');

  // All read; closed again; the agent changes INB-1. This time the inbox fetch fails: the catch-up alone counts nothing.
  await page.keyboard.press('Shift+E');
  await expectBadge(page, 0);
  // Both read markers confirmed and saved.
  await expect.poll(async () => ((await savedReplica(page))?.rows.inboxReads ?? []).filter((r: { readSeq: number }) => r.readSeq > 0).length).toBe(2);
  await page.goto('about:blank');
  await tool(agent, 'update_issue', { issue: 'INB-1', title: 'Alpha renamed' });
  await page.route('**/api/w/*/inbox', (route) => route.abort());
  await page.goto(`/w/${slug}/p/INB`);
  await expect(page.getByRole('row', { name: /Alpha renamed/ })).toBeVisible(); // the catch-up has applied
  await page.waitForTimeout(500);
  await expectBadge(page, 0);
  expect(await badges()).toEqual(['Inbox']);
  // The next fetch (focus, with no fetch answered yet) counts it.
  await page.unroute('**/api/w/*/inbox');
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await expectBadge(page, 1);
  await agent.close();
});
