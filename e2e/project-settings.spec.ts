import type { Locator, Page } from '@playwright/test';
import { createIssue, createProject, createTokenInUi, deleteIssue, expect, groupHeader, issueRow, mcpClient, setProperty, shot, signUp, test, tool } from './helpers';

const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Project views' }).getByRole('tab', { name, exact: true });
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
/** The page header: the project's mark, name, key chip and tabs. */
const header = (page: Page) => page.locator('header', { has: page.getByRole('heading', { level: 1 }) });

/** The rows of a status category, in order, by their name fields' values. */
async function statusNames(page: Page, category: string): Promise<string[]> {
  const group = region(page, 'Statuses').getByRole('group', { name: category, exact: true });
  return group.getByRole('textbox', { name: /^Name of / }).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
}

/** Keyboard drag by a row's grip: Space picks up, an arrow moves, Space drops; each step waits for its effect. */
async function keyboardMove(page: Page, grip: Locator, name: string, key: 'ArrowUp' | 'ArrowDown', from: string, position: string) {
  await grip.focus();
  await page.keyboard.press('Space');
  await expect(grip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(`${name} is at ${from}.`)).toBeAttached();
  // dnd-kit's keyboard sensor starts listening for arrows in a setTimeout(0) after the pickup. Timers run in order, so
  // once a timer queued now has fired, so has the sensor's.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await page.keyboard.press(key);
  await expect(page.getByText(`${name} is at ${position}.`)).toBeAttached();
  await page.keyboard.press('Space');
  await expect(page.getByText(`Dropped ${name} at ${position}.`)).toBeAttached();
}

/** Opens an issue's page from the list, sets a property, and comes back to the Issues tab. */
async function setOnIssue(page: Page, title: string, name: string, value: string) {
  await issueRow(page, title).getByRole('link').click();
  await setProperty(page, name, value);
  await page.goBack();
  await expect(issueRow(page, title)).toBeVisible();
}

test('key rename: EVERDRIFT → DRIFT; old URLs, ids and MCP keep resolving; another key is refused; renaming back works', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Other', 'OTHER');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Alpha');
  await tab(page, 'Settings').click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT/settings$`));
  const key = region(page, 'Key');
  await expect(key).toContainText('EVERDRIFT');
  await expect(key).toContainText('No old keys');

  await key.getByRole('button', { name: 'Rename key' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename key' });
  const input = dialog.getByLabel('New key');
  const submit = dialog.getByRole('button', { name: 'Rename key' });
  // Live validation with the mutator's own rules and messages.
  await input.fill('1x');
  await expect(dialog).toContainText('Key must be 1–24 letters or digits and start with a letter.');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(submit).toBeDisabled();
  await input.fill('other');
  await expect(dialog).toContainText('Key OTHER is already used by Other.');
  await expect(submit).toBeDisabled();
  await input.fill('drift');
  await expect(dialog).toContainText('EVERDRIFT-1 becomes DRIFT-1. Old IDs and branch names keep working.');
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await shot(page, '2c-04c-rename-key', { settle: true });
  await submit.click();
  await expect(dialog).toHaveCount(0);

  // The URL follows the new key; the old one is listed.
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/DRIFT/settings$`));
  await expect(key.getByRole('list', { name: 'Old keys' }).getByRole('listitem')).toHaveText(['EVERDRIFT']);
  await expect(header(page).getByText('DRIFT', { exact: true })).toBeVisible();

  // Old links: the issue opens under its new id, and the project URL is canonicalised (replace).
  await page.goto(`/w/${slug}/i/EVERDRIFT-1`);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/DRIFT-1$`));
  await expect(page.getByLabel('Title')).toHaveValue('Alpha');
  await page.goto(`/w/${slug}/i/everdrift-1-alpha`);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/DRIFT-1$`));
  await page.goto(`/w/${slug}/p/EVERDRIFT/milestones?layout=board`);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/DRIFT/milestones\\?layout=board$`));
  await expect(tab(page, 'Milestones')).toHaveAttribute('aria-selected', 'true');

  // MCP with the old id.
  const token = await createTokenInUi(page, 'Key rename (e2e)');
  const agent = await mcpClient(token);
  const viaOld = await tool(agent, 'get_issue', { issue: 'EVERDRIFT-1' });
  expect(JSON.stringify(viaOld)).toContain('DRIFT-1');
  expect(JSON.stringify(viaOld)).toContain('Alpha');

  // Another project's old key is refused, with the project named.
  await page.goto(`/w/${slug}/p/OTHER/settings`);
  await key.getByRole('button', { name: 'Rename key' }).click();
  await dialog.getByLabel('New key').fill('EVERDRIFT');
  await expect(dialog).toContainText('Key EVERDRIFT is an old key of Everdrift.');
  await expect(dialog.getByRole('button', { name: 'Rename key' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // Renaming back reuses the alias; the key being left becomes the old key.
  await page.goto(`/w/${slug}/p/DRIFT/settings`);
  await key.getByRole('button', { name: 'Rename key' }).click();
  await dialog.getByLabel('New key').fill('EVERDRIFT');
  await expect(dialog).toContainText('DRIFT-1 becomes EVERDRIFT-1. Old IDs and branch names keep working.');
  await dialog.getByRole('button', { name: 'Rename key' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT/settings$`));
  await expect(key.getByRole('list', { name: 'Old keys' }).getByRole('listitem')).toHaveText(['DRIFT']);
  await page.goto(`/w/${slug}/i/DRIFT-1`);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/EVERDRIFT-1$`));
  const back = await tool(agent, 'get_issue', { issue: 'DRIFT-1' });
  expect(JSON.stringify(back)).toContain('EVERDRIFT-1');
  await agent.close();
});

test('key rename the server refuses (another project took the key meanwhile): the page goes back to the current key, not "Project not found"', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Other', 'OTHER');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const agent = await mcpClient(await createTokenInUi(page, 'Key race (e2e)'));
  await page.goto(`/w/${slug}/p/EVERDRIFT/settings`);
  const key = region(page, 'Key');
  await expect(key).toContainText('EVERDRIFT');

  // Cut this tab off from the server, then let the agent take DRIFT for Other: the tab can't know.
  let blocked = true;
  await page.routeWebSocket(/\/sync$/, (ws) => {
    if (blocked) ws.close();
    else ws.connectToServer();
  });
  await page.evaluate(() => {
    dispatchEvent(new Event('offline'));
    dispatchEvent(new Event('online'));
  });
  await expect(page.getByRole('status', { name: 'Connection' })).not.toHaveText('Online');
  await tool(agent, 'update_project', { project: 'OTHER', key: 'DRIFT' });

  await key.getByRole('button', { name: 'Rename key' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename key' });
  await dialog.getByLabel('New key').fill('DRIFT');
  await dialog.getByRole('button', { name: 'Rename key' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/DRIFT/settings$`));

  // Back online: the server refuses the rename, the key reverts, and the page follows Everdrift to its key.
  blocked = false;
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT/settings$`), { timeout: 10_000 });
  await expect(page.getByRole('heading', { level: 1, name: 'Everdrift' })).toBeVisible();
  await expect(page.getByText('Project not found')).toHaveCount(0);
  await expect(key).toContainText('No old keys');
  await page.mouse.move(0, 0);
  await shot(page, '2c-04d-rename-key-refused', { settle: true });
  // DRIFT is Other's key now: opening Other goes there, not back to Everdrift.
  await sidebar(page).getByRole('link', { name: /^Other/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/DRIFT$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Other' })).toBeVisible();
  await page.waitForTimeout(500); // a wrong follow would have swapped the URL by now
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/DRIFT$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Other' })).toBeVisible();
  await agent.close();
});

test('general settings: name, description, colour, icon, state; the archived banner and the sidebar Archived section', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Alpha');
  await tab(page, 'Settings').click();
  const general = region(page, 'General');

  await general.getByLabel('Project name').fill('Everdrift Engine');
  await general.getByLabel('Project name').press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Everdrift Engine' })).toBeVisible();
  await expect(sidebar(page).getByRole('link', { name: /Everdrift Engine/ })).toBeVisible();
  await general.getByLabel('Description').fill('The sync engine.');
  await general.getByLabel('Description').blur();

  // Colour: a swatch, then a custom hex (invalid first).
  await general.getByRole('radiogroup', { name: 'Project colour' }).getByRole('radio', { name: 'Mint' }).click();
  await expect(general.getByRole('radio', { name: 'Mint' })).toHaveAttribute('aria-checked', 'true');
  // The inline group follows the radio pattern: an arrow key moves and picks.
  await page.keyboard.press('ArrowRight');
  await expect(general.getByRole('radio', { name: 'Amber' })).toBeFocused();
  await expect(general.getByRole('radio', { name: 'Amber' })).toHaveAttribute('aria-checked', 'true');
  await expect(sidebar(page).getByRole('link', { name: /Everdrift Engine/ }).locator('[style*="rgb(255, 209, 102)"]')).toHaveCount(1);
  const hex = general.getByLabel('Hex colour');
  await hex.fill('#12');
  await hex.press('Enter');
  await expect(general).toContainText('Use a hex colour like #8b7bff.');
  await hex.fill('#ff8800');
  await hex.press('Enter');
  await expect(general.getByRole('radiogroup', { name: 'Project colour' }).getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(general.getByText('Use a hex colour like #8b7bff.')).toHaveCount(0);

  // Icon: an emoji shows before the name in the sidebar and the header; Clear removes it.
  await general.getByLabel('Project icon').fill('🚀');
  await general.getByLabel('Project icon').press('Enter');
  await expect(sidebar(page).getByRole('link', { name: /Everdrift Engine/ })).toContainText('🚀');
  await expect(header(page)).toContainText('🚀');
  await page.reload();
  await expect(general.getByLabel('Project name')).toHaveValue('Everdrift Engine');
  await expect(general.getByLabel('Description')).toHaveValue('The sync engine.');
  await expect(general.getByLabel('Hex colour')).toHaveValue('#ff8800');
  await expect(general.getByLabel('Project icon')).toHaveValue('🚀');
  await page.mouse.move(0, 0);
  await shot(page, '2c-04-project-settings', { settle: true });
  await general.getByRole('button', { name: 'Clear icon' }).click();
  await expect(general.getByLabel('Project icon')).toHaveValue('');
  await expect(sidebar(page).getByRole('link', { name: /Everdrift Engine/ })).not.toContainText('🚀');

  // State: Paused, then Archived from the segmented control.
  const state = general.getByRole('radiogroup', { name: 'State' });
  await state.getByRole('radio', { name: 'Paused' }).click();
  await expect(state.getByRole('radio', { name: 'Paused' })).toHaveAttribute('aria-checked', 'true');
  await expect(sidebar(page).getByRole('button', { name: /^Archived/ })).toHaveCount(0);

  // Archive the project in view from the danger zone (review focus 5): the page stays, with a banner.
  await region(page, 'Danger zone').getByRole('button', { name: 'Archive project' }).click();
  const banner = page.getByRole('status').filter({ hasText: 'Everdrift Engine is archived.' });
  await expect(banner).toBeVisible();
  await expect(state.getByRole('radio', { name: 'Archived' })).toHaveAttribute('aria-checked', 'true');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVERDRIFT/settings$`));
  // The sidebar moves it under Archived (open, since it is the project in view); the main list keeps Slate.
  const archived = sidebar(page).getByRole('button', { name: /^Archived/ });
  await expect(archived).toHaveAttribute('aria-expanded', 'true');
  const archivedList = sidebar(page).getByRole('list', { name: 'Archived projects' });
  await expect(archivedList.getByRole('link', { name: /Everdrift Engine/ })).toBeVisible();
  await expect(sidebar(page).getByRole('list', { name: 'Projects', exact: true }).getByRole('link')).toHaveText([/Slate/]);
  await archived.click();
  await expect(archived).toHaveAttribute('aria-expanded', 'false');
  await expect(archivedList).toHaveCount(0);
  await archived.click();

  // Archived projects stay reachable from the palette, labelled and listed last.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('everdrift');
  await expect(page.getByRole('option', { name: /^Everdrift Engine \(Archived\)/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Editing still works on an archived project.
  await tab(page, 'Issues').click();
  await expect(banner).toBeVisible();
  await createIssue(page, 'Bravo');
  await expect(issueRow(page, 'Bravo')).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, '2c-04b-archived-banner', { settle: true });

  // Unarchive from the banner.
  await banner.getByRole('button', { name: 'Unarchive' }).click();
  await expect(banner).toHaveCount(0);
  await expect(sidebar(page).getByRole('button', { name: /^Archived/ })).toHaveCount(0);
  await expect(sidebar(page).getByRole('list', { name: 'Projects', exact: true }).getByRole('link')).toHaveText([/Slate/, /Everdrift Engine/]);
});

test('statuses: add, rename, recolour, reorder, change category; delete a used status into a target; the last Done-type stays', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Alpha');
  await createIssue(page, 'Bravo');
  await setOnIssue(page, 'Bravo', 'Status', 'In Review');
  await tab(page, 'Settings').click();
  const statuses = region(page, 'Statuses');
  await expect(statuses.getByRole('group')).toHaveCount(5);
  await expect(statuses.getByRole('group').locator('h3')).toHaveText(['Backlog', 'Todo', 'In Progress', 'Done', 'Canceled']);
  expect(await statusNames(page, 'In Progress')).toEqual(['In Progress', 'In Review']);

  // Add "QA" to In Progress; it lands last in its category.
  const started = statuses.getByRole('group', { name: 'In Progress', exact: true });
  await started.getByRole('button', { name: 'Add status' }).click();
  await started.getByLabel('New status name').fill('QA');
  await started.getByLabel('New status name').press('Enter');
  await expect.poll(() => statusNames(page, 'In Progress')).toEqual(['In Progress', 'In Review', 'QA']);

  // Rename it, and recolour it from the swatch popover.
  await started.getByLabel('Name of QA').fill('Testing');
  await started.getByLabel('Name of QA').press('Enter');
  await expect.poll(() => statusNames(page, 'In Progress')).toEqual(['In Progress', 'In Review', 'Testing']);
  await started.getByRole('button', { name: 'Colour of Testing' }).click();
  await page.getByRole('dialog', { name: 'Colour' }).getByRole('radio', { name: 'Pink' }).click();
  await expect(page.getByRole('dialog', { name: 'Colour' })).toHaveCount(0);
  await expect(started.getByRole('button', { name: 'Colour of Testing' })).toHaveAttribute('data-color', '#ff7ac6');
  // Focus goes back to the swatch button once the popover has closed.
  await expect(started.getByRole('button', { name: 'Colour of Testing' })).toBeFocused();

  // Reorder with the keyboard: Testing moves up past In Review.
  await keyboardMove(page, started.getByRole('button', { name: 'Reorder Testing' }), 'Testing', 'ArrowUp', 'position 3 of 3', 'position 2 of 3');
  await expect.poll(() => statusNames(page, 'In Progress')).toEqual(['In Progress', 'Testing', 'In Review']);
  // And with the mouse: In Review back above Testing.
  await started.getByRole('button', { name: 'Reorder In Review' }).dragTo(started.getByLabel('Name of Testing'), { targetPosition: { x: 10, y: 4 }, steps: 12 });
  await expect.poll(() => statusNames(page, 'In Progress')).toEqual(['In Progress', 'In Review', 'Testing']);

  // The last Done-type status can't be deleted, and says why.
  const done = statuses.getByRole('group', { name: 'Done', exact: true });
  const deleteDone = done.getByRole('button', { name: 'Delete Done' });
  await expect(deleteDone).toHaveAttribute('aria-disabled', 'true');
  await expect(deleteDone).toHaveAccessibleDescription('Everdrift needs at least one Done-type status.');
  await deleteDone.click({ force: true });
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.mouse.move(0, 0);
  await shot(page, '2c-05-statuses', { settle: true });

  // Delete In Review (Bravo uses it): the target defaults to the first other In Progress status; pick Testing.
  await started.getByRole('button', { name: 'Delete In Review' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete status' });
  const target = dialog.getByLabel('Move 1 issue to…');
  await expect(target).toHaveValue(await target.locator('option', { hasText: 'In Progress' }).getAttribute('value') as string);
  await target.selectOption({ label: 'Testing' });
  await dialog.getByRole('button', { name: 'Delete status' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => statusNames(page, 'In Progress')).toEqual(['In Progress', 'Testing']);

  // An unused status deletes with no target to choose.
  await statuses.getByRole('group', { name: 'Backlog', exact: true }).getByRole('button', { name: 'Add status' }).click();
  await statuses.getByLabel('New status name').fill('Icebox');
  await statuses.getByLabel('New status name').press('Enter');
  await statuses.getByRole('button', { name: 'Delete Icebox' }).click();
  await expect(page.getByRole('dialog', { name: 'Delete status' })).toContainText('No issues use it.');
  await page.getByRole('dialog', { name: 'Delete status' }).getByRole('button', { name: 'Delete status' }).click();
  await expect.poll(() => statusNames(page, 'Backlog')).toEqual(['Backlog']);

  // On a phone every control stays reachable.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(started.getByRole('button', { name: 'Delete Testing' })).toBeVisible();
  await shot(page, '2c-05b-statuses-phone', { settle: true });
  await page.setViewportSize({ width: 1280, height: 720 });

  // A category change moves the status to the end of its new category (FM-51): Backlog becomes Canceled-type.
  await statuses.getByLabel('Category of Backlog').selectOption({ label: 'Canceled' });
  await expect.poll(() => statusNames(page, 'Canceled')).toEqual(['Canceled', 'Backlog']);
  expect(await statusNames(page, 'Backlog')).toEqual([]);

  // The issues moved: Bravo is in Testing on the Issues tab.
  await tab(page, 'Issues').click();
  await expect(groupHeader(page, 'Testing')).toContainText('1');
  await expect(groupHeader(page, 'In Review')).toHaveCount(0);
  await expect(issueRow(page, 'Bravo')).toHaveAttribute('data-group', 'Testing');
  await expect(issueRow(page, 'Alpha')).toHaveAttribute('data-group', 'Todo');
  // The board's columns follow the new order: Backlog sits after Canceled, not before Todo.
  await page.goto(`${page.url().split('?')[0]}?layout=board`);
  const columns = page.getByRole('region', { name: 'Board' }).getByRole('list');
  await expect.poll(() => columns.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))).toEqual(['Todo', 'In Progress', 'Testing', 'Done', 'Canceled', 'Backlog']);
  await page.goto(`/w/${slug}/i/EVERDRIFT-2`);
  await expect(page.getByLabel('Title')).toHaveValue('Bravo');
  await expect(page.getByRole('button', { name: 'Status: Testing', exact: true })).toBeVisible();
});

test('labels in project settings (rename, recolour, delete with confirm); workspace issue types and labels', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Alpha');
  await createIssue(page, 'Bravo');

  // Project labels: add Crash, use it on Alpha, rename it, delete it with its usage count.
  await tab(page, 'Settings').click();
  const labels = region(page, 'Labels');
  await expect(labels).toContainText('No labels in Everdrift yet.');
  await labels.getByRole('button', { name: 'Add label' }).click();
  await labels.getByLabel('New label name').fill('Crash');
  await labels.getByLabel('New label name').press('Enter');
  await expect(labels.getByLabel('Name of Crash')).toBeVisible();
  await tab(page, 'Issues').click();
  // Labels is a multi-select picker: it stays open until Escape.
  await issueRow(page, 'Alpha').getByRole('link').click();
  await page.getByRole('button', { name: /^Labels:/ }).click();
  await page.getByRole('option', { name: /^Crash/ }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Labels: Crash', exact: true })).toBeVisible();
  await page.goBack();
  await expect(issueRow(page, 'Alpha')).toContainText('Crash');
  await tab(page, 'Settings').click();
  await expect(labels.getByRole('listitem').filter({ hasText: '1 issue' })).toHaveCount(1);
  await labels.getByLabel('Name of Crash').fill('Defect');
  await labels.getByLabel('Name of Crash').press('Enter');
  await expect(labels.getByLabel('Name of Defect')).toBeVisible();
  await labels.getByRole('button', { name: 'Colour of Defect' }).click();
  await page.getByRole('dialog', { name: 'Colour' }).getByLabel('Hex colour').fill('#ff8800');
  await page.getByRole('dialog', { name: 'Colour' }).getByLabel('Hex colour').press('Enter');
  await expect(labels.getByRole('button', { name: 'Colour of Defect' })).toHaveAttribute('data-color', '#ff8800');
  await labels.getByRole('button', { name: 'Delete Defect' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete label' });
  await expect(confirm).toContainText('Remove "Defect" from 1 issue?');
  await confirm.getByRole('button', { name: 'Delete label' }).click();
  await expect(labels.getByLabel('Name of Defect')).toHaveCount(0);
  await tab(page, 'Issues').click();
  await expect(issueRow(page, 'Alpha')).not.toContainText('Defect');

  // Workspace settings: issue types.
  await page.goto(`/w/${slug}/settings`);
  const types = region(page, 'Issue types');
  const typeNames = () => types.getByRole('textbox', { name: /^Name of / }).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  await expect.poll(typeNames).toEqual(['Feature', 'Bug', 'Task', 'Chore', 'Improvement']);
  await types.getByRole('button', { name: 'Add issue type' }).click();
  await types.getByLabel('New issue type name').fill('Spike');
  await types.getByLabel('New issue type name').press('Enter');
  await expect.poll(typeNames).toEqual(['Feature', 'Bug', 'Task', 'Chore', 'Improvement', 'Spike']);
  await types.getByRole('button', { name: 'Icon of Spike' }).click();
  await page.getByRole('dialog', { name: 'Icon' }).getByRole('radio', { name: 'Beaker' }).click();
  await expect(types.getByRole('button', { name: 'Icon of Spike' })).toHaveAttribute('data-icon', 'beaker');
  await expect(types.getByRole('button', { name: 'Icon of Spike' })).toBeFocused();
  // Reorder: Spike up one.
  await keyboardMove(page, types.getByRole('button', { name: 'Reorder Spike' }), 'Spike', 'ArrowUp', 'position 6 of 6', 'position 5 of 6');
  await expect.poll(typeNames).toEqual(['Feature', 'Bug', 'Task', 'Chore', 'Spike', 'Improvement']);

  // Workspace labels.
  const wsLabels = region(page, 'Workspace labels');
  await wsLabels.getByRole('button', { name: 'Add label' }).click();
  await wsLabels.getByLabel('New label name').fill('Perf');
  await wsLabels.getByLabel('New label name').press('Enter');
  await expect(wsLabels.getByLabel('Name of Perf')).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, '2c-06-workspace-settings', { settle: true });

  // Use Spike on Alpha and on Bravo, then trash Bravo. Deleting Spike with Task as the replacement moves both: the
  // dialog counts the trashed one too.
  for (const ref of ['EVERDRIFT-1', 'EVERDRIFT-2']) {
    await page.goto(`/w/${slug}/i/${ref}`);
    await setProperty(page, 'Type', 'Spike');
    await expect(page.getByRole('button', { name: 'Type: Spike', exact: true })).toBeVisible();
  }
  await deleteIssue(page);
  await expect(issueRow(page, 'Alpha')).toBeVisible();
  await page.goto(`/w/${slug}/settings`);
  await types.getByRole('button', { name: 'Delete Spike' }).click();
  const del = page.getByRole('dialog', { name: 'Delete issue type' });
  await del.getByLabel('Move 1 issue and 1 in Trash to…').selectOption({ label: 'Task' });
  await del.getByRole('button', { name: 'Delete issue type' }).click();
  await expect.poll(typeNames).toEqual(['Feature', 'Bug', 'Task', 'Chore', 'Improvement']);
  await page.goto(`/w/${slug}/i/EVERDRIFT-1`);
  await expect(page.getByRole('button', { name: 'Type: Task', exact: true })).toBeVisible();
});

