import type { Page } from '@playwright/test';
import { createProject, createTokenInUi, expect, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
const trashGrid = (page: Page) => page.getByRole('grid', { name: 'Trashed issues' });
const EMPTY = 'Trash is empty. Deleted issues stay here for 30 days.';

/** Whole local calendar days from `a` to `b`: the oracle for "Deleted …". */
const calendarDays = (a: number, b: number) => Math.round((new Date(b).setHours(0, 0, 0, 0) - new Date(a).setHours(0, 0, 0, 0)) / DAY);
const deletedText = (n: number) => (n === 0 ? 'Deleted today' : n === 1 ? 'Deleted yesterday' : `Deleted ${n} days ago`);

/** Rows' titles in display order. */
const order = (page: Page) => trashGrid(page).getByRole('row').evaluateAll((rows) => rows.map((r) => (r.getAttribute('aria-label') ?? '').split(' ').slice(1).join(' ')));

/** The browser's clock jumps to `at`; Trash reads the time when it renders, so it is opened again. */
async function browserTimeIs(page: Page, at: number) {
  await page.clock.setSystemTime(at);
  await page.reload();
  await expect(trashGrid(page)).toBeVisible();
}

test('Trash: newest deleted first, days left, restore one, multi-select restore, open read-only', async ({ page }) => {
  // A controllable clock in the browser (it runs normally until moved) for "Deleted 3 days ago".
  await page.clock.install();
  const { slug } = await signUp(page);
  await createProject(page, 'Fleetdeck', 'FLEET');
  await createProject(page, 'Everdrift', 'EVERDRIFT');

  await sidebar(page).getByRole('link', { name: 'Trash', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/trash$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Trash' })).toBeVisible();
  await expect(page.getByText(EMPTY, { exact: true })).toBeVisible();

  const agent = await mcpClient(await createTokenInUi(page, 'Trash (e2e)'));
  for (const title of ['Alpha', 'Bravo', 'Charlie']) await tool(agent, 'create_issue', { project: 'EVERDRIFT', title });
  await tool(agent, 'create_issue', { project: 'FLEET', title: 'Delta' });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Echo stays' });
  const deletedAt = Date.now();
  for (const id of ['EVERDRIFT-1', 'EVERDRIFT-2', 'EVERDRIFT-3', 'FLEET-1']) await tool(agent, 'delete_issue', { issue: id });

  await sidebar(page).getByRole('link', { name: 'Trash', exact: true }).click();
  // Newest deleted first; each row has its project chip, ID and title; live issues are not here.
  await expect.poll(() => order(page)).toEqual(['Delta', 'Charlie', 'Bravo', 'Alpha']);
  const delta = issueRow(page, 'Delta');
  await expect(delta).toHaveAccessibleName('FLEET-1 Delta');
  await expect(delta.locator('[data-project-chip]')).toHaveText('Fleetdeck');
  await expect(delta).toContainText('Deleted today');
  await expect(delta).toContainText('30 days left');

  // Three days on: 27 days left, in the quiet colour.
  await browserTimeIs(page, deletedAt + 3 * DAY + HOUR);
  // "Deleted …" counts local calendar days (deleted at 23:00 is "yesterday" the next morning); days left is elapsed time.
  await expect(delta).toContainText(deletedText(calendarDays(deletedAt, deletedAt + 3 * DAY + HOUR)));
  await expect(delta.getByText('27 days left')).toHaveAttribute('data-tone', 'normal');
  await page.mouse.move(0, 0);
  await shot(page, '2d-02-trash', { settle: true });
  // A week or less: amber. The last day: rose.
  await browserTimeIs(page, deletedAt + 23 * DAY + HOUR);
  await expect(delta.getByText('7 days left')).toHaveAttribute('data-tone', 'amber');
  await browserTimeIs(page, deletedAt + 29 * DAY + HOUR);
  await expect(delta.getByText('1 day left')).toHaveAttribute('data-tone', 'rose');
  await browserTimeIs(page, Date.now());

  // Restore one.
  await issueRow(page, 'Alpha').getByRole('button', { name: 'Restore' }).click();
  await expect(issueRow(page, 'Alpha')).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'Restored EVERDRIFT-1' })).toBeVisible();
  // Focus goes to the row that took its place (Alpha was last: the one above it), not to the page.
  await expect(issueRow(page, 'Bravo')).toBeFocused();
  await expect(issueRow(page, 'Bravo')).toHaveAttribute('data-focused', 'true');

  // Shift-click selects a range; Escape clears it.
  await issueRow(page, 'Delta').click({ position: { x: 4, y: 4 } });
  await issueRow(page, 'Bravo').click({ position: { x: 4, y: 4 }, modifiers: ['Shift'] });
  for (const t of ['Delta', 'Charlie', 'Bravo']) await expect(issueRow(page, t)).toHaveAttribute('aria-selected', 'true');
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toContainText('3 selected');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expect(issueRow(page, 'Delta')).toHaveAttribute('aria-selected', 'false');

  // X selects the focused row (J moves focus), ⌘-click adds another; Restore in the bar brings both back.
  await page.keyboard.press('k');
  await expect(issueRow(page, 'Charlie')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('x');
  await issueRow(page, 'Delta').click({ position: { x: 4, y: 4 }, modifiers: ['ControlOrMeta'] });
  await expect(bar).toContainText('2 selected');
  await expect(issueRow(page, 'Bravo')).toHaveAttribute('aria-selected', 'false');
  // From the keyboard: the bar's Restore, then focus lands on the row useCollection hands focus to.
  await bar.getByRole('button', { name: 'Restore 2 issues' }).focus();
  await page.keyboard.press('Enter');
  await expect(issueRow(page, 'Delta')).toHaveCount(0);
  await expect(issueRow(page, 'Charlie')).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'Restored 2 issues' })).toBeVisible();
  await expect.poll(() => order(page)).toEqual(['Bravo']);
  await expect(issueRow(page, 'Bravo')).toBeFocused();

  // The server agrees: they are live again.
  const restored = await tool(agent, 'get_issue', { issue: 'FLEET-1' });
  expect(restored.inTrash).toBe(false);

  // Enter opens the focused row's read-only issue page.
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/EVERDRIFT-2$`));
  await expect(page.getByText('In the trash — restore to edit')).toBeVisible();

  // Back in Trash, restoring the last row from the keyboard leaves focus on the empty state.
  await page.goBack();
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Bravo')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(issueRow(page, 'Bravo').getByRole('link', { name: 'Bravo' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(issueRow(page, 'Bravo').getByRole('button', { name: 'Restore' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(EMPTY, { exact: true })).toBeFocused();
  await agent.close();
});

test('a purged issue vanishes live from Trash and from its open page in another tab (review focus 2)', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const agent = await mcpClient(await createTokenInUi(page, 'Purge (e2e)'));
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Purge me' });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Survivor' });
  await tool(agent, 'add_comment', { issue: 'EVERDRIFT-1', body: 'A comment that goes too.' });
  await tool(agent, 'link_issues', { issue: 'EVERDRIFT-2', related: 'EVERDRIFT-1', kind: 'related' });
  await tool(agent, 'delete_issue', { issue: 'EVERDRIFT-1' });

  // Tab one: Trash. Tab two: the trashed issue's (read-only) page.
  await sidebar(page).getByRole('link', { name: 'Trash', exact: true }).click();
  await expect(issueRow(page, 'Purge me')).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(`/w/${slug}/i/EVERDRIFT-1`);
  await expect(other.getByText('In the trash — restore to edit')).toBeVisible();

  // A month on, the purge runs (the test-only route, called from the page so it carries the app's origin and cookie).
  const status = await page.evaluate(
    async ({ slug, now }) => (await fetch('/api/dev/purge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, now }) })).status,
    { slug, now: Date.now() + 31 * DAY },
  );
  expect(status).toBe(200);

  // Both tabs drop it without a reload.
  await expect(issueRow(page, 'Purge me')).toHaveCount(0);
  await expect(page.getByText(EMPTY, { exact: true })).toBeVisible();
  await expect(other.getByRole('heading', { name: 'Issue not found' })).toBeVisible();
  // The live issue it was related to still opens and works.
  await other.goto(`/w/${slug}/i/EVERDRIFT-2`);
  await expect(other.getByLabel('Title')).toHaveValue('Survivor');
  expect((await tool(agent, 'search_issues', { text: 'Purge me', include_trashed: true })).issues).toHaveLength(0);
  await agent.close();
});
