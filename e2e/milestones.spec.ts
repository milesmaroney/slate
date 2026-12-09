import type { Locator, Page } from '@playwright/test';
import { createIssue, createProject, editorsReady, expect, groupHeader, issueRow, shot, signUp, test } from './helpers';

const year = new Date().getFullYear();

/** "New milestone" (or the empty state's button) → the dialog → Create milestone. */
async function newMilestone(page: Page, opener: Locator, name: string, dates: { start?: string; target?: string } = {}) {
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'New milestone' });
  await dialog.getByLabel('Name').fill(name);
  if (dates.start) await dialog.getByLabel('Start date').fill(dates.start);
  if (dates.target) await dialog.getByLabel('Target date').fill(dates.target);
  await dialog.getByRole('button', { name: 'Create milestone' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, name)).toBeVisible();
}

const card = (page: Page, name: string) => page.getByRole('article', { name, exact: true });
const tabs = (page: Page) => page.getByRole('tablist', { name: 'Project views' });
const tab = (page: Page, name: string) => tabs(page).getByRole('tab', { name, exact: true });

/** The display menu: a Group by choice (the first radio of that name), or a layout segment. */
async function display(page: Page, pick: { groupBy?: string; layout?: 'List' | 'Board' }) {
  await page.getByRole('button', { name: 'Display' }).click();
  if (pick.groupBy) await page.getByRole('menuitemradio', { name: pick.groupBy, exact: true }).first().click();
  if (pick.layout) await page.getByRole('menuitemradio', { name: pick.layout, exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('project tabs: route links with aria-selected from the route, roving focus with arrow keys, Home and End', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await expect(tab(page, 'Issues')).toHaveAttribute('aria-selected', 'true');
  for (const name of ['Milestones', 'Insights', 'Settings']) await expect(tab(page, name)).toHaveAttribute('aria-selected', 'false');
  // Roving tabindex: only the selected tab is in the tab order.
  await expect(tabs(page).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
  await expect(tab(page, 'Issues')).toHaveAttribute('tabindex', '0');

  await tab(page, 'Issues').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Milestones')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Insights')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Settings')).toBeFocused();
  await page.keyboard.press('ArrowRight'); // wraps
  await expect(tab(page, 'Issues')).toBeFocused();
  await page.keyboard.press('ArrowLeft'); // wraps back
  await expect(tab(page, 'Settings')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tab(page, 'Issues')).toBeFocused();
  await page.keyboard.press('End');
  await expect(tab(page, 'Settings')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tab(page, 'Insights')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tab(page, 'Milestones')).toBeFocused();
  // Moving focus does not navigate; Enter (or Space) does.
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT$`));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT/milestones$`));
  await expect(tab(page, 'Milestones')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'Issues')).toHaveAttribute('aria-selected', 'false');
  await expect(tab(page, 'Milestones')).toHaveAttribute('tabindex', '0');
  await expect(page.getByRole('tabpanel', { name: 'Milestones' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Plan with milestones' })).toBeVisible();

  await tab(page, 'Milestones').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tab(page, 'Issues')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT$`));
  await expect(tab(page, 'Issues')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'Issues' })).toBeVisible();

  // The palette goes to the project's milestones.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('go to milestones');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT/milestones$`));
});

test('milestones: create, assign by M and by board drag, progress rings, milestone page, group by milestone, delete', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  for (const t of ['Alpha', 'Bravo', 'Charlie', 'Delta']) await createIssue(page, t);

  // Two milestones: the first from the empty state, the second from the header button.
  await tab(page, 'Milestones').click();
  await expect(page.getByRole('heading', { name: 'Plan with milestones' })).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, '2c-01-milestones-empty', { settle: true });
  await newMilestone(page, page.getByRole('button', { name: 'Create a milestone' }), 'Beta', { start: `${year}-10-20`, target: `${year}-11-03` });
  await newMilestone(page, page.getByRole('button', { name: 'New milestone' }), 'GA');
  await expect(card(page, 'Beta')).toContainText('Oct 20 → Nov 3');
  await expect(card(page, 'GA')).toContainText('No dates');
  // Each card reserves an empty slot for Phase 4's burndown.
  await expect(card(page, 'Beta').locator('[data-slot="burndown"]')).toBeEmpty();
  for (const name of ['Beta', 'GA']) await expect(card(page, name).getByRole('progressbar')).toContainText('No issues');
  await expect(card(page, 'GA')).toContainText('No issues yet');

  // M on a selection: Delta and Charlie (selected with x) → Beta in one bulk edit. The picker lists "No milestone" and
  // the project's milestones.
  await tab(page, 'Issues').click();
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('x');
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Charlie')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('x');
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toContainText('2 selected');
  await page.keyboard.press('m');
  const picker = page.getByRole('listbox');
  await expect(picker.getByRole('option')).toHaveText([/^No milestone/, /^Beta/, /^GA/]);
  await page.getByRole('option', { name: 'Beta' }).click();
  await expect(picker).toHaveCount(0);
  await page.keyboard.press('Escape'); // clear the selection
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toHaveCount(0);

  // Group by milestone: list groups in milestone order, empty ones hidden; then the board, with an empty GA column.
  await display(page, { groupBy: 'Milestone' });
  await expect(groupHeader(page, 'Beta')).toContainText('2');
  await expect(groupHeader(page, 'No milestone')).toContainText('2');
  await expect(groupHeader(page, 'GA')).toHaveCount(0);
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-group', 'Beta');

  await display(page, { layout: 'Board' });
  const ga = page.getByRole('list', { name: 'GA' });
  const none = page.getByRole('list', { name: 'No milestone' });
  await expect(ga.getByRole('listitem')).toHaveCount(0);
  await none.getByRole('listitem', { name: /Bravo/ }).dragTo(ga, { steps: 10 });
  await expect(ga.getByRole('listitem', { name: /Bravo/ })).toBeVisible();
  await expect(none.getByRole('listitem')).toHaveCount(1);
  await expect(page.locator('[data-drag-overlay]')).toHaveCount(0);
  await page.mouse.move(0, 0);
  await shot(page, '2c-03-board-by-milestone', { settle: true });
  await display(page, { layout: 'List' });

  // Progress: Beta has two open issues → 0%.
  await tab(page, 'Milestones').click();
  await expect(card(page, 'Beta').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  await expect(card(page, 'Beta').getByRole('progressbar')).toContainText('0%');
  await expect(card(page, 'Beta')).toContainText('0 / 2 done');

  // Delta → Done (Beta 50%); Bravo, GA's only issue → Canceled (GA: nothing left to count, "All canceled", not 100%).
  await tab(page, 'Issues').click();
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('s');
  await page.getByRole('option', { name: 'Done' }).click();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Bravo')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('s');
  await page.getByRole('option', { name: 'Canceled' }).click();

  await tab(page, 'Milestones').click();
  const beta = card(page, 'Beta').getByRole('progressbar');
  await expect(beta).toHaveAttribute('aria-valuenow', '50');
  await expect(beta).toContainText('50%');
  await expect(card(page, 'Beta')).toContainText('1 / 2 done');
  const gaRing = card(page, 'GA').getByRole('progressbar');
  await expect(gaRing).toContainText('All canceled');
  await expect(gaRing).toHaveAttribute('aria-valuetext', 'All canceled');
  await expect(gaRing).not.toHaveAttribute('aria-valuenow');
  await expect(card(page, 'GA')).toContainText('0 / 1 done · 1 canceled');
  await page.mouse.move(0, 0);
  await shot(page, '2c-01-milestones', { settle: true });

  // Card menu → Edit renames GA.
  await card(page, 'GA').getByRole('button', { name: 'Milestone actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit milestone' });
  await edit.getByLabel('Name').fill('GA release');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(card(page, 'GA release')).toBeVisible();

  // The milestone page: its issues only, the ring, the name and dates, and the description editor.
  await card(page, 'Beta').getByRole('link', { name: 'Beta' }).click();
  await expect(page).toHaveURL(/\/p\/EVERDRIFT\/m\/[0-9a-f-]+$/);
  await expect(tab(page, 'Milestones')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('Milestone name')).toHaveValue('Beta');
  await expect(page.getByRole('button', { name: `Start date: Oct 20, ${year}` })).toBeVisible();
  await expect(page.getByRole('button', { name: `Target date: Nov 3, ${year}` })).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(2);
  await expect(issueRow(page, 'Delta')).toBeVisible();
  await expect(issueRow(page, 'Charlie')).toBeVisible();
  await expect(page.getByRole('main').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  const description = page.getByRole('textbox', { name: 'Milestone description' });
  await editorsReady(page);
  await description.click();
  await page.keyboard.type('Private beta for the first fleet.');
  await page.getByLabel('Milestone name').click(); // blur saves
  await page.keyboard.press('Escape'); // and leave the name field
  await page.mouse.move(0, 0);
  await shot(page, '2c-02-milestone-page', { settle: true });

  // Display options work here too, and keep to the milestone page.
  await display(page, { layout: 'Board' });
  await expect(page).toHaveURL(/\/p\/EVERDRIFT\/m\/[0-9a-f-]+\?.*layout=board/);
  const board = page.getByRole('region', { name: 'Board' });
  await expect(board.getByRole('list', { name: 'Done' }).getByRole('listitem', { name: /Delta/ })).toBeVisible();
  await expect(board.getByRole('listitem')).toHaveCount(2);
  await display(page, { layout: 'List' });
  await expect(page.getByRole('row')).toHaveCount(2);

  // New issue here preselects the milestone, from the button and from C (the palette context carries the milestone);
  // the list and the ring follow (1 of 3 done).
  await page.getByRole('button', { name: 'New issue' }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await expect(dialog.getByLabel('Milestone').locator('option:checked')).toHaveText('Beta');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('c');
  await expect(dialog.getByLabel('Milestone').locator('option:checked')).toHaveText('Beta');
  await dialog.getByLabel('Title').fill('Echo');
  await dialog.getByRole('button', { name: 'Create issue' }).click();
  await expect(issueRow(page, 'Echo')).toBeVisible();
  await expect(page.getByRole('main').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '33');

  // The issue page's chip reads "Milestone: Beta", and M opens the picker there.
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Milestone description' })).toContainText('Private beta for the first fleet.');
  await issueRow(page, 'Charlie').getByRole('link').click();
  await expect(page.getByRole('button', { name: 'Milestone: Beta' }).first()).toBeVisible();
  await page.keyboard.press('m');
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([/^No milestone/, /^Beta/, /^GA release/]);
  await page.keyboard.press('Escape');
  await page.goBack();

  // Delete Beta from the milestone page: back to the tab, and its issues show "Milestone: None".
  await page.getByRole('button', { name: 'Milestone actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete milestone' });
  await expect(confirm).toContainText('3 issues');
  await confirm.getByRole('button', { name: 'Delete milestone' }).click();
  await expect(page).toHaveURL(/\/p\/EVERDRIFT\/milestones$/);
  await expect(card(page, 'Beta')).toHaveCount(0);
  await tab(page, 'Issues').click();
  await expect(groupHeader(page, 'No milestone')).toContainText('4');
  await issueRow(page, 'Delta').getByRole('link').click();
  await expect(page.getByRole('button', { name: 'Milestone: None' }).first()).toBeVisible();
});

test('milestone cards: delete from the card menu with a confirm, and drag to reorder', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await tab(page, 'Milestones').click();
  await newMilestone(page, page.getByRole('button', { name: 'Create a milestone' }), 'One');
  await newMilestone(page, page.getByRole('button', { name: 'New milestone' }), 'Two');
  // The palette's New milestone opens the same dialog for the project in view.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('new milestone');
  await newMilestone(page, page.getByRole('option', { name: /^New milestone/ }), 'Three');
  const names = page.getByRole('article').locator('h3');
  await expect(names).toHaveText(['One', 'Two', 'Three']);

  await card(page, 'Three').getByRole('button', { name: 'Reorder Three' }).dragTo(card(page, 'One'), { targetPosition: { x: 20, y: 20 }, steps: 12 });
  await expect(names).toHaveText(['Three', 'One', 'Two']);
  await page.reload();
  await expect(names).toHaveText(['Three', 'One', 'Two']);

  await card(page, 'One').getByRole('button', { name: 'Milestone actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete milestone' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(card(page, 'One')).toBeVisible();
  await card(page, 'One').getByRole('button', { name: 'Milestone actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await confirm.getByRole('button', { name: 'Delete milestone' }).click();
  await expect(names).toHaveText(['Three', 'Two']);

  // On a phone the cards stack in one column, the tab row wraps its button under the tabs, and nothing scrolls sideways.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(card(page, 'Two')).toBeVisible();
  const [a, b] = await Promise.all([card(page, 'Three').boundingBox(), card(page, 'Two').boundingBox()]);
  expect(b!.y).toBeGreaterThan(a!.y + a!.height - 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await shot(page, '2c-01-milestones-phone', { settle: true });
});
