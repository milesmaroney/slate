import type { Page } from '@playwright/test';
import { createIssue, createProject, createTokenInUi, deleteIssue, expect, groupHeader, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

/** Everdrift with Alpha..Delta. New issues go on top, so the list reads Delta, Charlie, Bravo, Alpha. */
async function seed(page: Page) {
  const account = await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  for (const t of ['Alpha', 'Bravo', 'Charlie', 'Delta']) await createIssue(page, t);
  return account;
}

test('list groups by status, keyboard focus, multi-select, and bulk priority', async ({ page }) => {
  await seed(page);
  await expect(groupHeader(page, 'Todo')).toContainText('4');
  // The list hides empty groups (the board keeps empty columns).
  await expect(page.getByRole('rowheader')).toHaveCount(1);
  await expect(page.getByRole('grid', { name: 'Issues' })).toHaveAttribute('aria-multiselectable', 'true');
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Charlie')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('x');
  await issueRow(page, 'Alpha').click({ modifiers: ['Shift'] });
  for (const t of ['Charlie', 'Bravo', 'Alpha']) await expect(issueRow(page, t)).toHaveAttribute('aria-selected', 'true');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('aria-selected', 'false');
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toContainText('3 selected');
  await bar.getByRole('button', { name: 'Priority' }).click();
  await page.getByRole('option', { name: 'High' }).click();
  await shot(page, '2a-03-bulk-priority');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);

  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemradio', { name: 'Priority' }).first().click(); // Group by → Priority
  await expect(groupHeader(page, 'High')).toContainText('3');
  await expect(groupHeader(page, 'No priority')).toContainText('1');
  await page.reload();
  await expect(groupHeader(page, 'High')).toBeVisible(); // persisted (URL + localStorage)
  await shot(page, '2a-04-group-by-priority');
  // Without search params (the sidebar link) the stored choice still applies.
  await page.getByRole('navigation').getByRole('link', { name: 'Everdrift' }).click();
  await expect(page).toHaveURL(/\/p\/EVERDRIFT$/);
  await expect(groupHeader(page, 'High')).toContainText('3');
});

test('S opens the status picker for the focused issue; Enter opens it; Esc returns', async ({ page }) => {
  await seed(page);
  await page.keyboard.press('j');
  await page.keyboard.press('s');
  await page.getByRole('option', { name: 'In Progress' }).click();
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-group', 'In Progress');
  // The row remounted under its new group and keeps both the list focus and DOM focus.
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  await expect(issueRow(page, 'Delta')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-4$/);
});

test('Enter that chooses a picker option does not also open the focused issue', async ({ page }) => {
  await seed(page);
  const projectUrl = page.url();
  await page.keyboard.press('j');
  await page.keyboard.press('p');
  const picker = page.getByRole('dialog', { name: 'Set priority' });
  await picker.getByRole('combobox').fill('Urgent');
  await page.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(issueRow(page, 'Delta').getByRole('button', { name: 'Priority: Urgent' })).toBeVisible();
  await expect(page).toHaveURL(projectUrl);
  // The binding itself still works once the picker has gone.
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-4$/);
});

test('a label toggles on and off across a multi-selection from the selection bar', async ({ page }) => {
  await seed(page);
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toContainText('2 selected');
  await bar.getByRole('button', { name: 'Labels' }).click();
  const picker = page.getByRole('dialog', { name: 'Add labels' });
  await picker.getByRole('combobox').fill('bug');
  await picker.getByRole('option', { name: 'Create label "bug"' }).click();
  for (const t of ['Delta', 'Charlie']) await expect(issueRow(page, t)).toContainText('bug');
  await expect(issueRow(page, 'Bravo')).not.toContainText('bug');
  const option = picker.getByRole('option', { name: /^bug/ });
  await expect(option.getByRole('img', { name: 'selected' })).toBeVisible();
  await shot(page, '2a-05-bulk-label');
  await option.click();
  for (const t of ['Delta', 'Charlie']) await expect(issueRow(page, t)).not.toContainText('bug');
  await expect(option.getByRole('img', { name: 'selected' })).toHaveCount(0);
});

test('a selected issue deleted elsewhere drops out of the selection; bulk edits skip it (review focus 4)', async ({ page }) => {
  const { slug } = await seed(page);
  await issueRow(page, 'Alpha').click({ modifiers: ['ControlOrMeta'] });
  await issueRow(page, 'Bravo').click({ modifiers: ['ControlOrMeta'] });
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toContainText('2 selected');

  const other = await page.context().newPage();
  await other.goto(`/w/${slug}/i/EVERDRIFT-1`);
  await deleteIssue(other);
  await expect(other.getByRole('heading', { level: 1, name: 'Everdrift' })).toBeVisible();

  await expect(issueRow(page, 'Alpha')).toHaveCount(0, { timeout: 2_000 });
  await expect(bar).toContainText('1 selected');
  await bar.getByRole('button', { name: 'Priority' }).click();
  await page.getByRole('option', { name: 'Urgent' }).click();
  await expect(issueRow(page, 'Bravo').getByRole('button', { name: 'Priority: Urgent' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0); // nothing refused

  // The server agrees: Bravo changed, the trashed Alpha was never touched.
  await expect
    .poll(async () => {
      const snap = (await (await page.request.get(`/api/w/${slug}/snapshot`)).json()) as { rows: { issues: { title: string; priority: number }[] } };
      return Object.fromEntries(snap.rows.issues.map((i) => [i.title, i.priority]));
    })
    .toEqual({ Alpha: 0, Bravo: 1, Charlie: 0, Delta: 0 });
});

test('$mod+Backspace trashes the focused issue; Undo in the toast restores it', async ({ page }) => {
  await seed(page);
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('ControlOrMeta+Backspace');
  await expect(issueRow(page, 'Delta')).toHaveCount(0);
  const toast = page.getByRole('alert').filter({ hasText: 'Moved 1 issue to the trash' });
  await expect(toast).toBeVisible();
  await expect(issueRow(page, 'Charlie')).toHaveAttribute('data-focused', 'true'); // focus moved to the neighbour
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(issueRow(page, 'Delta')).toBeVisible();
  await expect(groupHeader(page, 'Todo')).toContainText('4');
});

test('a held $mod+Backspace (key auto-repeat) trashes only one issue; a held j keeps moving', async ({ page }) => {
  await seed(page);
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  // Playwright's keyboard never sets `repeat`, so send what a held key sends: one keydown, then repeats.
  const keydown = (key: string, code: string, opts: { repeat: boolean; mod?: boolean }) =>
    page.evaluate(
      ({ key, code, repeat, mod }) => {
        const mac = /Mac|iPhone|iPad/.test(navigator.platform);
        const target = document.activeElement ?? document.body;
        target.dispatchEvent(new KeyboardEvent('keydown', { key, code, repeat, bubbles: true, cancelable: true, metaKey: !!mod && mac, ctrlKey: !!mod && !mac }));
      },
      { key, code, ...opts },
    );
  await keydown('Backspace', 'Backspace', { repeat: false, mod: true });
  await expect(issueRow(page, 'Delta')).toHaveCount(0);
  await expect(issueRow(page, 'Charlie')).toHaveAttribute('data-focused', 'true');
  await keydown('Backspace', 'Backspace', { repeat: true, mod: true });
  await page.waitForTimeout(100);
  await keydown('Backspace', 'Backspace', { repeat: true, mod: true });
  await page.waitForTimeout(300);
  for (const t of ['Charlie', 'Bravo', 'Alpha']) await expect(issueRow(page, t)).toBeVisible();
  await expect(groupHeader(page, 'Todo')).toContainText('3');

  await keydown('j', 'KeyJ', { repeat: true });
  await expect(issueRow(page, 'Bravo')).toHaveAttribute('data-focused', 'true');
  await keydown('j', 'KeyJ', { repeat: true });
  await expect(issueRow(page, 'Alpha')).toHaveAttribute('data-focused', 'true');
});

test('an agent creating an issue above the focused row does not scroll the list back to it', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const agent = await mcpClient(await createTokenInUi(page, 'Claude Code (e2e)'));
  for (let n = 1; n <= 50; n++) await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: `Issue ${String(n).padStart(2, '0')}` });
  await page.getByRole('link', { name: 'Everdrift' }).first().click();
  await expect(groupHeader(page, 'Todo')).toContainText('50');
  for (let i = 0; i < 3; i++) await page.keyboard.press('j');
  await expect(issueRow(page, 'Issue 48')).toHaveAttribute('data-focused', 'true'); // newest first

  const grid = page.getByRole('grid', { name: 'Issues' });
  const scroller = grid.locator('xpath=..');
  await scroller.evaluate((el) => {
    el.scrollTop = 1200;
  });
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
  const before = await scroller.evaluate((el) => el.scrollTop);

  // New issues go on top of the group, so the focused row's index shifts by one.
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Remote insert' });
  await expect(grid).toHaveAttribute('aria-rowcount', '52'); // header + 51 rows
  await page.waitForTimeout(400); // give any effect-driven scroll time to land
  const after = await scroller.evaluate((el) => el.scrollTop);
  expect(Math.abs(after - before)).toBeLessThan(40);
  await shot(page, '2a-17-remote-insert-keeps-scroll');

  // My own move still brings the focused row into view.
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Issue 47')).toHaveAttribute('data-focused', 'true');
  await expect(issueRow(page, 'Issue 47')).toBeInViewport();
  await agent.close();
});

test('a long list is virtualized; j keeps the focused row in view under a sticky group header', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const agent = await mcpClient(await createTokenInUi(page, 'Seeder'));
  for (let n = 1; n <= 80; n++) await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: `Issue ${String(n).padStart(2, '0')}` });
  await agent.close();
  await page.getByRole('link', { name: 'Everdrift' }).first().click();
  await expect(groupHeader(page, 'Todo')).toContainText('80');
  // Only a window of rows is mounted, not all 80.
  expect(await page.getByRole('row').count()).toBeLessThan(60);

  for (let i = 0; i < 50; i++) await page.keyboard.press('j');
  const focused = issueRow(page, 'Issue 31'); // newest first: the 50th row is Issue 31
  await expect(focused).toHaveAttribute('data-focused', 'true');
  await expect(focused).toBeInViewport({ ratio: 1 });
  await expect(focused).toBeFocused();
  // The Todo header has scrolled away; its sticky copy (hidden from assistive tech) stays at the top.
  await expect(page.locator('[aria-hidden="true"].sticky')).toContainText('Todo');
  await shot(page, '2a-06-long-list-sticky-header');

  // With a selection, the floating bar covers the bottom of the list; a focused row is scrolled clear of it.
  await page.keyboard.press('x');
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toBeVisible();
  for (let i = 0; i < 5; i++) await page.keyboard.press('j');
  const row = issueRow(page, 'Issue 26');
  await expect(row).toHaveAttribute('data-focused', 'true');
  await expect(row).toHaveAttribute('aria-rowindex', '56'); // the Todo header is 1, Issue 80 is 2, so Issue n is 82 - n
  await expect
    .poll(async () => {
      const [r, b] = [await row.boundingBox(), await bar.boundingBox()];
      return r && b ? r.y + r.height <= b.y : false;
    })
    .toBe(true);

  // A drag that auto-scrolls the list lands where its placeholder showed it, between the rows that were mounted
  // under the pointer only after the scroll began.
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  const scroller = page.getByRole('grid', { name: 'Issues' }).locator('..');
  const scrollTop = () => scroller.evaluate((el) => el.scrollTop);
  const box = (await scroller.boundingBox())!;
  await row.hover();
  const grip = (await row.getByRole('button', { name: 'Drag to reorder' }).boundingBox())!;
  const x = grip.x + grip.width / 2;
  await page.mouse.move(x, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, grip.y - 20, { steps: 5 });
  const startTop = await scrollTop();
  await page.mouse.move(x, box.y + 45, { steps: 10 }); // near the top edge: auto-scroll up
  await expect.poll(scrollTop).toBeLessThan(startTop - 160);
  await page.mouse.move(x, box.y + box.height / 2, { steps: 10 }); // back to the middle: scrolling stops
  await expect
    .poll(async () => {
      const a = await scrollTop();
      await page.waitForTimeout(150);
      return (await scrollTop()) === a;
    })
    .toBe(true);
  const visual = await page.evaluate(() =>
    [...document.querySelectorAll('[role="row"]')]
      .map((r) => ({ name: r.getAttribute('aria-label') ?? '', y: r.getBoundingClientRect().top }))
      .sort((a, b) => a.y - b.y)
      .map((r) => r.name),
  );
  const at = visual.findIndex((n) => n.endsWith('Issue 26'));
  const [above, below] = [visual[at - 1], visual[at + 1]];
  expect(above && below).toBeTruthy();
  await page.mouse.up();
  await expect(page.locator('[data-drag-overlay]')).toHaveCount(0);
  const index = Number(await row.getAttribute('aria-rowindex'));
  expect(index).toBeLessThan(56); // it moved up from where it was
  await expect(page.locator(`[role="row"][aria-rowindex="${index - 1}"]`)).toHaveAccessibleName(above);
  await expect(page.locator(`[role="row"][aria-rowindex="${index + 1}"]`)).toHaveAccessibleName(below);
});

test('board: drag a card to In Progress; another browser sees it move', async ({ page, browser }) => {
  await seed(page);
  // The second browser opens before the first switches layout: storageState copies localStorage, which holds the
  // layout, and this browser stays on the list.
  const other = await (await browser.newContext({ storageState: await page.context().storageState() })).newPage();
  await other.goto(page.url().replace(/\?.*$/, ''));
  await expect(issueRow(other, 'Bravo')).toHaveAttribute('data-group', 'Todo');

  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemradio', { name: 'Board' }).click();
  await page.keyboard.press('Escape');
  const todo = page.getByRole('list', { name: 'Todo' });
  const doing = page.getByRole('list', { name: 'In Progress' });
  await expect(todo.getByRole('listitem')).toHaveCount(4);

  await todo.getByRole('listitem', { name: /Bravo/ }).dragTo(doing, { steps: 10 });
  await expect(doing.getByRole('listitem', { name: /Bravo/ })).toBeVisible();
  await expect(todo.getByRole('listitem')).toHaveCount(3);
  await expect(issueRow(other, 'Bravo')).toHaveAttribute('data-group', 'In Progress', { timeout: 2_000 });
  await expect(page.locator('[data-drag-overlay]')).toHaveCount(0); // the drop animation has settled
  await shot(page, '2a-05-board-after-drag');

  // Collection keys work on the board: j focuses the first card (column by column), x selects it.
  await page.keyboard.press('j');
  const delta = todo.getByRole('listitem', { name: /Delta/ });
  await expect(delta).toHaveAttribute('data-focused', 'true');
  await expect(delta).toBeFocused();
  await page.keyboard.press('j');
  await expect(todo.getByRole('listitem', { name: /Charlie/ })).toHaveAttribute('data-focused', 'true');
  // S moves the focused card to another column; it keeps both the board focus and DOM focus there.
  await page.keyboard.press('s');
  await page.getByRole('option', { name: 'Done' }).click();
  const charlie = page.getByRole('list', { name: 'Done' }).getByRole('listitem', { name: /Charlie/ });
  await expect(charlie).toHaveAttribute('data-focused', 'true');
  await expect(charlie).toBeFocused();

  // Keyboard drag from the card's grip: Space lifts, an arrow moves, Space drops. Each step waits for what a screen
  // reader hears, as a person would (an arrow in the same millisecond as the lift lands before the drag is measured).
  await delta.getByRole('button', { name: 'Drag to move' }).focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('EVERDRIFT-4 Delta is over Todo.')).toBeAttached(); // lifted, and its column measured
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('EVERDRIFT-4 Delta is over In Progress.')).toBeAttached();
  await page.keyboard.press('Space');
  await expect(page.getByText('Dropped EVERDRIFT-4 Delta in In Progress.')).toBeAttached();
  await expect(doing.getByRole('listitem', { name: /Delta/ })).toBeVisible();
  await expect(issueRow(other, 'Delta')).toHaveAttribute('data-group', 'In Progress');

  // A column's + opens New issue with that column's status chosen.
  await page.getByRole('button', { name: 'New issue in In Progress' }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await expect(dialog.getByLabel('Status').locator('option:checked')).toHaveText('In Progress');
  await dialog.getByLabel('Title').fill('Echo');
  await dialog.getByRole('button', { name: 'Create issue' }).click();
  await expect(doing.getByRole('listitem')).toHaveCount(3);
  await expect(doing.getByRole('listitem', { name: /Echo/ })).toBeVisible();
});

test('board: dragging one of several selected cards moves the whole selection', async ({ page }) => {
  await seed(page);
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemradio', { name: 'Board' }).click();
  await page.keyboard.press('Escape');
  const todo = page.getByRole('list', { name: 'Todo' });
  const doing = page.getByRole('list', { name: 'In Progress' });
  await page.keyboard.press('j');
  await expect(todo.getByRole('listitem', { name: /Delta/ })).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('x');
  await todo.getByRole('listitem', { name: /Bravo/ }).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toContainText('2 selected');
  for (const t of [/Delta/, /Bravo/]) await expect(todo.getByRole('listitem', { name: t })).toHaveAttribute('aria-selected', 'true');

  await todo.getByRole('listitem', { name: /Bravo/ }).dragTo(doing, { steps: 10 });
  await expect(doing.getByRole('listitem')).toHaveCount(2);
  for (const t of [/Delta/, /Bravo/]) await expect(doing.getByRole('listitem', { name: t })).toBeVisible();
  await expect(todo.getByRole('listitem')).toHaveCount(2);
  await expect(page.locator('[data-drag-overlay]')).toHaveCount(0);
  await shot(page, '2a-08-board-multi-select-drag');
});

test('list: manual reorder by drag survives reload; reorder is refused under priority order', async ({ page }) => {
  await seed(page); // order: Delta, Charlie, Bravo, Alpha
  const rows = page.getByRole('row');
  await issueRow(page, 'Alpha').getByRole('button', { name: 'Drag to reorder' }).dragTo(issueRow(page, 'Delta'), { targetPosition: { x: 10, y: 2 }, steps: 10 });
  await expect(rows.nth(0)).toHaveAccessibleName(/Alpha/);
  await page.reload();
  await expect(page.getByRole('row').nth(0)).toHaveAccessibleName(/Alpha/);
  await expect(page.getByRole('row').nth(1)).toHaveAccessibleName(/Delta/);

  // Under priority order a drop within a group cannot reorder: an inline hint says why, and nothing moves.
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemradio', { name: 'Priority' }).nth(1).click(); // Order by → Priority
  await page.keyboard.press('Escape');
  await issueRow(page, 'Bravo').getByRole('button', { name: 'Drag to reorder' }).dragTo(issueRow(page, 'Alpha'), { targetPosition: { x: 10, y: 2 }, steps: 10 });
  await expect(page.getByText('Switch to manual order to reorder')).toBeVisible();
  await expect(page.locator('[data-drag-overlay]')).toHaveCount(0);
  await shot(page, '2a-07-reorder-refused-under-priority');
  await expect(page.getByRole('row').nth(0)).toHaveAccessibleName(/Alpha/);
  await expect(page.getByRole('row').nth(3)).toHaveAccessibleName(/Bravo/);
  await expect(page.getByText('Switch to manual order to reorder')).toHaveCount(0, { timeout: 4_000 });
});
