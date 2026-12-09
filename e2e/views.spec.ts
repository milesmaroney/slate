import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Page } from '@playwright/test';
import { createProject, createTokenInUi, escapeRegex, expect, groupHeader, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

const filterBar = (page: Page) => page.getByRole('group', { name: 'Filters' });
const chip = (page: Page, name: string) => filterBar(page).getByRole('button', { name, exact: true });
const filterMenu = (page: Page) => page.getByRole('dialog', { name: 'Filter' });
const option = (page: Page, name: string) => filterMenu(page).getByRole('option', { name: new RegExp(`^${escapeRegex(name)}(?: selected)?$`) });
const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
const viewLink = (page: Page, name: string) => sidebar(page).getByRole('link', { name, exact: true });

/** The ID of every issue row on screen, in display order ("EVERDRIFT-1"). */
const rowIds = (page: Page) => page.getByRole('row').evaluateAll((rows) => rows.map((r) => (r.getAttribute('aria-label') ?? '').split(' ')[0]));
/** The titles on screen, sorted, so a check doesn't depend on grouping. */
const titles = (page: Page) =>
  page.getByRole('row').evaluateAll((rows) => rows.map((r) => (r.getAttribute('aria-label') ?? '').split(' ').slice(1).join(' ')).sort());
const filterParam = (page: Page) => new URL(page.url()).searchParams.get('f');

/** Filter → field → values (toggled, the menu stays open) → Escape. */
async function addFilter(page: Page, field: string, values: string[]) {
  await filterBar(page).getByRole('button', { name: 'Filter', exact: true }).click();
  await option(page, field).click();
  for (const v of values) await option(page, v).click();
  await page.keyboard.press('Escape');
  await expect(filterMenu(page)).toHaveCount(0);
}

async function display(page: Page, pick: { groupBy?: string; layout?: 'List' | 'Board' }) {
  await page.getByRole('button', { name: 'Display' }).click();
  if (pick.groupBy) await page.getByRole('menuitemradio', { name: pick.groupBy, exact: true }).first().click();
  if (pick.layout) await page.getByRole('menuitemradio', { name: pick.layout, exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function saveView(page: Page, name: string, scope: 'This project' | 'Workspace (all projects)' = 'This project') {
  await page.getByRole('button', { name: 'Save view', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Save view' });
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByRole('radio', { name: scope }).check();
  await dialog.getByRole('button', { name: 'Save view' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/v\/[0-9a-f-]{36}$/);
  await expect(page.getByLabel('View name')).toHaveValue(name);
}

async function viewAction(page: Page, view: string, action: string) {
  await sidebar(page).getByRole('button', { name: `View actions: ${view}` }).click();
  await page.getByRole('menuitem', { name: action }).click();
}

/** Everdrift with Alpha (In Progress, Bug), Bravo (In Progress), Charlie (Todo, Bug), Delta (Done), made by an agent. */
async function seed(page: Page): Promise<{ slug: string; agent: Client }> {
  const { slug } = await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const agent = await mcpClient(await createTokenInUi(page, 'Views (e2e)'));
  await tool(agent, 'create_label', { name: 'Bug' });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Alpha', status: 'In Progress', labels: ['Bug'] });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Bravo', status: 'In Progress' });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Charlie', status: 'Todo', labels: ['Bug'] });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Delta', status: 'Done' });
  await page.goto(`/w/${slug}/p/EVERDRIFT`);
  await expect(page.getByRole('row')).toHaveCount(4);
  return { slug, agent };
}

test('filter bar: chips narrow the list, Back and Forward restore filters, clearing the last chip shows everything (FM-50)', async ({ page }) => {
  const { agent } = await seed(page);
  // Nothing to save yet: the defaults are showing.
  await expect(page.getByRole('button', { name: 'Save view', exact: true })).toHaveCount(0);

  await addFilter(page, 'Status', ['In Progress']);
  await expect(chip(page, 'Status is In Progress')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  expect(JSON.parse(filterParam(page)!)).toEqual({ statusIds: [expect.any(String)] });

  await addFilter(page, 'Labels', ['Bug']);
  await expect(chip(page, 'Labels is Bug')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha']);
  await page.mouse.move(0, 0);
  await shot(page, '2c-07-filter-bar', { settle: true });

  // Back restores the previous filter; Forward brings the label back.
  await page.goBack();
  await expect(chip(page, 'Labels is Bug')).toHaveCount(0);
  await expect(chip(page, 'Status is In Progress')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  await page.goForward();
  await expect(chip(page, 'Labels is Bug')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha']);
  await filterBar(page).getByRole('button', { name: 'Remove Labels filter' }).click();

  // Clicking a chip reopens its values; more than two reads "is any of".
  await chip(page, 'Status is In Progress').click();
  await expect(filterMenu(page)).toBeVisible();
  await option(page, 'Todo').click();
  // Values read in the field's order (the statuses' order), not the order they were picked.
  await expect(chip(page, 'Status is Todo, In Progress')).toBeVisible();
  await option(page, 'Done').click();
  await expect(chip(page, 'Status is any of Todo, In Progress, Done')).toBeVisible();
  await expect(option(page, 'Done')).toHaveAccessibleName('Done selected');
  await shot(page, '2c-07b-filter-values', { settle: true });
  await page.keyboard.press('Escape');
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

  // Review focus 3: removing the last chip leaves a clean URL and the whole list, not nothing.
  await filterBar(page).getByRole('button', { name: 'Remove Status filter' }).click();
  await expect(chip(page, 'Status is any of Todo, In Progress, Done')).toHaveCount(0);
  expect(filterParam(page)).toBeNull();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

  // The text filter is a search field chip.
  await filterBar(page).getByRole('button', { name: 'Filter', exact: true }).click();
  await option(page, 'Text').click();
  await expect(filterMenu(page)).toHaveCount(0);
  const text = filterBar(page).getByRole('searchbox', { name: 'Text filter' });
  await expect(text).toBeFocused();
  await text.fill('char');
  await expect.poll(() => titles(page)).toEqual(['Charlie']);
  await text.press('Escape');
  await expect(text).not.toBeFocused();
  // Each visit to the field adds one history entry (its first change), not one per keystroke. Back undoes a search;
  // Back to no text drops the chip it left empty.
  await text.focus();
  await text.press('End');
  for (const key of ['Backspace', 'Backspace', 'Backspace', 'Backspace', 'a', 'l', 'p']) await text.press(key);
  await text.press('Enter');
  await expect.poll(() => titles(page)).toEqual(['Alpha']);
  await page.goBack();
  await expect(text).toHaveValue('char');
  await expect.poll(() => titles(page)).toEqual(['Charlie']);
  await page.goBack();
  await expect(text).toHaveCount(0);
  expect(filterParam(page)).toBeNull();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

  // F opens Filter; Shift+F clears every filter.
  await page.keyboard.press('f');
  await expect(filterMenu(page)).toBeVisible();
  await option(page, 'Priority').click();
  await option(page, 'No priority').click();
  await page.keyboard.press('Escape');
  await expect(chip(page, 'Priority is No priority')).toBeVisible();
  await expect(filterBar(page).getByRole('button', { name: 'Clear', exact: true })).toBeVisible();
  await page.keyboard.press('Shift+F');
  await expect(filterBar(page).getByRole('button', { name: /^(Priority|Text)/ })).toHaveCount(0);
  expect(filterParam(page)).toBeNull();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

  // On a phone the bar wraps under the header; the text field keeps 16 px type (no zoom on focus).
  await addFilter(page, 'Status', ['In Progress', 'Todo']);
  await addFilter(page, 'Labels', ['Bug']);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, '2c-07c-filter-bar-phone', { settle: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press('Shift+F');
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

  // The palette's Filter by… opens the same menu.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('filter by');
  await page.keyboard.press('Enter');
  await expect(filterMenu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await agent.close();
});

test('saved project view: sidebar, reopen restores filters and grouping, update, save as new, rename, reorder, delete, G V', async ({ page }) => {
  const { slug, agent } = await seed(page);
  await addFilter(page, 'Status', ['In Progress']);
  await display(page, { groupBy: 'Priority' });
  await saveView(page, 'In flight');
  const inFlightUrl = page.url();
  await expect(viewLink(page, 'In flight')).toBeVisible();
  await expect(chip(page, 'Status is In Progress')).toBeVisible();
  await expect(groupHeader(page, 'No priority')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  // Saved: nothing differs, so neither Update view nor Save view shows.
  await expect(page.getByRole('button', { name: 'Update view' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save view', exact: true })).toHaveCount(0);

  // Leave and come back from the sidebar: filters and grouping are the view's.
  await sidebar(page).getByRole('link', { name: /^Everdrift/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT(\\?[^f]*)?$`));
  await expect(chip(page, 'Status is In Progress')).toHaveCount(0);
  await viewLink(page, 'In flight').click();
  await expect(page).toHaveURL(inFlightUrl);
  await expect(chip(page, 'Status is In Progress')).toBeVisible();
  await expect(groupHeader(page, 'No priority')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  await page.mouse.move(0, 0);
  await shot(page, '2c-08-saved-view', { settle: true });

  // A change shows Update view and Save as new; Update view stores it and the URL is the view's again.
  await addFilter(page, 'Labels', ['Bug']);
  await expect.poll(() => titles(page)).toEqual(['Alpha']);
  await page.mouse.move(0, 0);
  await shot(page, '2c-08b-view-changed', { settle: true });
  await page.getByRole('button', { name: 'Update view' }).click();
  await expect(page.getByRole('button', { name: 'Update view' })).toHaveCount(0);
  await expect(page).toHaveURL(inFlightUrl);
  await page.reload();
  await expect(chip(page, 'Labels is Bug')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Alpha']);

  // Save as new: without the label, under a new name; the original keeps it.
  await filterBar(page).getByRole('button', { name: 'Remove Labels filter' }).click();
  await page.getByRole('button', { name: 'Save as new' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save view' });
  await dialog.getByLabel('Name').fill('All in flight');
  await dialog.getByRole('button', { name: 'Save view' }).click();
  await expect(page.getByLabel('View name')).toHaveValue('All in flight');
  await expect(page).not.toHaveURL(inFlightUrl);
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  const list = sidebar(page).getByRole('list', { name: 'Everdrift views' });
  await expect(list.getByRole('link')).toHaveText(['In flight', 'All in flight']);
  await viewLink(page, 'In flight').click();
  await expect.poll(() => titles(page)).toEqual(['Alpha']);

  // Rename from the page and from the sidebar; reorder; G V goes to a view from the palette.
  await page.getByLabel('View name').fill('Bugs in flight');
  await page.getByLabel('View name').press('Enter');
  await expect(viewLink(page, 'Bugs in flight')).toBeVisible();
  await viewAction(page, 'All in flight', 'Rename');
  const rename = sidebar(page).getByRole('textbox', { name: 'Rename view' });
  await rename.fill('Everything started');
  await rename.press('Enter');
  await viewAction(page, 'Everything started', 'Move up');
  await expect(list.getByRole('link')).toHaveText(['Everything started', 'Bugs in flight']);
  // A pointer drag reorders too, and letting go doesn't open the dragged view.
  const bugsUrl = page.url();
  const from = (await viewLink(page, 'Everything started').boundingBox())!;
  const to = (await viewLink(page, 'Bugs in flight').boundingBox())!;
  await page.mouse.move(from.x + 40, from.y + from.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + 40, from.y + from.height / 2 + ((to.y - from.y + to.height * 0.6) * i) / 8);
  await page.mouse.up();
  await expect(list.getByRole('link')).toHaveText(['Bugs in flight', 'Everything started']);
  await expect(page).toHaveURL(bugsUrl);
  await page.keyboard.press('g');
  await page.keyboard.press('v');
  await page.getByRole('combobox').fill('everything');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('View name')).toHaveValue('Everything started');
  const deletedUrl = page.url();

  // Deleting the view in view goes back to its project; its URL then says it's gone.
  await viewAction(page, 'Everything started', 'Delete');
  await page.getByRole('dialog', { name: 'Delete view' }).getByRole('button', { name: 'Delete view' }).click();
  await expect(viewLink(page, 'Everything started')).toHaveCount(0);
  await expect(viewLink(page, 'Bugs in flight')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT$`));
  await page.goto(deletedUrl);
  await expect(page.getByRole('heading', { name: 'View not found' })).toBeVisible();
  await agent.close();
});

test('workspace view: issues across projects with key chips, board by status category, MCP run_view matches the UI', async ({ page }) => {
  const { slug, agent } = await seed(page);
  await createProject(page, 'Slate', 'SLATE');
  await tool(agent, 'create_issue', { project: 'SLATE', title: 'Sync engine', status: 'In Review' });
  await tool(agent, 'create_issue', { project: 'SLATE', title: 'Palette', status: 'Backlog' });
  await page.goto(`/w/${slug}/p/EVERDRIFT`);

  await addFilter(page, 'Status category', ['In Progress', 'Todo']);
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie']);
  await saveView(page, 'Open work', 'Workspace (all projects)');
  await expect(sidebar(page).getByRole('list', { name: 'Workspace views' }).getByRole('link')).toHaveText(['Open work']);
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Sync engine']);
  // The chip names the project (the ID already carries its key).
  await expect(issueRow(page, 'Sync engine').locator('[data-project-chip]')).toHaveText('Slate');
  await expect(issueRow(page, 'Alpha').locator('[data-project-chip]')).toHaveText('Everdrift');

  // The UI and run_view list the same issues in the same order.
  const ui = await rowIds(page);
  const ran = await tool(agent, 'run_view', { view: 'Open work' });
  expect(ran.issues.map((i: { id: string }) => i.id)).toEqual(ui);
  expect(ui).toEqual(expect.arrayContaining(['EVERDRIFT-1', 'EVERDRIFT-2', 'EVERDRIFT-3', 'SLATE-1']));

  // The board groups by status category across projects; cards carry the key chip too.
  await display(page, { layout: 'Board' });
  const board = page.getByRole('region', { name: 'Board' });
  await expect(board.getByRole('list')).toHaveCount(2);
  const started = board.getByRole('list', { name: 'In Progress' });
  await expect(started.getByRole('listitem')).toHaveCount(3);
  await expect(started.getByRole('listitem', { name: /Sync engine/ }).locator('[data-project-chip]')).toHaveText('Slate');
  await page.getByRole('button', { name: 'Update view' }).click();
  await page.mouse.move(0, 0);
  await shot(page, '2c-09-workspace-view', { settle: true });

  // A project's Status filter saved for the workspace covers every project's status of that name: Backlog finds
  // nothing in Everdrift, and Slate's Palette in the workspace view.
  await page.goto(`/w/${slug}/p/EVERDRIFT`);
  await addFilter(page, 'Status', ['Backlog']);
  await expect(page.getByRole('heading', { name: 'No matching issues' })).toBeVisible();
  await saveView(page, 'Backlog everywhere', 'Workspace (all projects)');
  await expect(chip(page, 'Status is Backlog')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Palette']);
  expect((await tool(agent, 'run_view', { view: 'Backlog everywhere' })).issues.map((i: { id: string }) => i.id)).toEqual(await rowIds(page));

  // Same for a project label: each project's "Polish" counts, the chip names it once, and grouping by label puts
  // each project's label in its own "KEY · Polish" group instead of No label.
  await tool(agent, 'create_label', { name: 'Polish', project: 'EVERDRIFT' });
  await tool(agent, 'create_label', { name: 'Polish', project: 'SLATE' });
  await tool(agent, 'update_issue', { issue: 'EVERDRIFT-2', labels: ['Polish'] });
  await tool(agent, 'update_issue', { issue: 'SLATE-1', labels: ['Polish'] });
  await page.goto(`/w/${slug}/p/EVERDRIFT`);
  await addFilter(page, 'Labels', ['Polish']);
  await expect.poll(() => titles(page)).toEqual(['Bravo']);
  await saveView(page, 'Polish everywhere', 'Workspace (all projects)');
  await expect(chip(page, 'Labels is Polish')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Bravo', 'Sync engine']);
  await display(page, { groupBy: 'Label' });
  await expect(groupHeader(page, 'EVERDRIFT · Polish')).toBeVisible();
  await expect(groupHeader(page, 'SLATE · Polish')).toBeVisible();
  await expect(groupHeader(page, 'No label')).toHaveCount(0);
  await page.mouse.move(0, 0);
  await shot(page, '2c-09b-workspace-label-groups', { settle: true });

  // Archived projects drop out of workspace views; a project view of an archived project still opens.
  await page.goto(`/w/${slug}/p/SLATE`);
  await addFilter(page, 'Status', ['Backlog']);
  await saveView(page, 'Slate backlog');
  const slateView = page.url();
  await tool(agent, 'update_project', { project: 'SLATE', state: 'archived' });
  await viewLink(page, 'Open work').click();
  await expect(started.getByRole('listitem')).toHaveCount(2);
  await page.goto(slateView);
  await expect(page.getByLabel('View name')).toHaveValue('Slate backlog');
  await expect.poll(() => titles(page)).toEqual(['Palette']);
  await agent.close();
});

test('a view whose filter names a deleted status still opens and shows its remaining matches (FM-49, review focus 2)', async ({ page }) => {
  const { slug, agent } = await seed(page);
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Echo', status: 'In Review' });
  await page.goto(`/w/${slug}/p/EVERDRIFT`);
  await addFilter(page, 'Status', ['In Progress', 'In Review']);
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo', 'Echo']);
  await saveView(page, 'Started');

  // In Review is deleted; its issue moves to Todo, out of the view.
  await tool(agent, 'update_project', { project: 'EVERDRIFT', statuses: [{ name: 'In Review', delete: { move_to: 'Todo' } }] });
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  await expect(chip(page, 'Status is In Progress')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('View name')).toHaveValue('Started');
  await expect.poll(() => titles(page)).toEqual(['Alpha', 'Bravo']);
  const ran = await tool(agent, 'run_view', { view: 'Started', project: 'EVERDRIFT' });
  expect(ran.issues.map((i: { id: string }) => i.id)).toEqual(await rowIds(page));
  await agent.close();
});
