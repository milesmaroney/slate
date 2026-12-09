import { createIssue, createProject, expect, issueRow, shot, signUp, test } from './helpers';

test('palette: jump to an issue, set status on the focused issue, create an issue', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Alpha');
  await createIssue(page, 'Bravo');
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('everdrift-1');
  await palette.getByRole('option', { name: /EVERDRIFT-1 Alpha/ }).click();
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-1$/);

  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('combobox').fill('status');
  await palette.getByRole('option', { name: 'Set status…' }).click();
  await palette.getByRole('option', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: /^Status: Done/ })).toBeVisible();

  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('combobox').fill('new issue');
  await palette.getByRole('option', { name: /New issue/ }).click();
  await page.getByRole('dialog', { name: 'New issue' }).getByLabel('Title').fill('Charlie');
  await page.getByRole('dialog', { name: 'New issue' }).getByRole('button', { name: 'Create issue' }).click();
  await page.getByRole('link', { name: 'Everdrift' }).first().click();
  await expect(issueRow(page, 'Charlie')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(palette.getByRole('option', { name: /New issue/ })).toBeVisible();
  await shot(page, '2a-09-palette');

  // Inside a project, its Insights and the workspace's read apart: the project's key, and "Workspace".
  await palette.getByRole('combobox').fill('insights');
  await expect(palette.getByRole('option')).toHaveText(['Go to InsightsEVERDRIFT', 'InsightsWorkspace']);
  await palette.getByRole('option', { name: /^Insights/ }).click();
  await expect(page).toHaveURL(/\/insights$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Insights' })).toBeVisible();
});

test('palette: C opens New issue, labels a multi-selection, pages pop with Backspace and Escape, view commands', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Alpha');
  // `C` opens New issue for the project in view.
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByLabel('Title').fill('Bravo');
  await dialog.getByRole('button', { name: 'Create issue' }).click();
  await expect(issueRow(page, 'Bravo')).toBeVisible();

  // The palette acts on the selection: a label created from the palette lands on both issues, and the page stays open.
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('group', { name: '2 issues' })).toBeVisible();
  await palette.getByRole('combobox').fill('labels');
  await palette.getByRole('option', { name: 'Labels…' }).click();
  await palette.getByRole('combobox').fill('bug');
  await palette.getByRole('option', { name: 'Create label "bug"' }).click();
  // On both issues, so the label shows as current.
  await expect(palette.getByRole('option', { name: /^bug/ }).getByRole('img', { name: 'selected' })).toBeVisible();

  // Backspace on an empty query leaves the page; Escape on a page leaves it too, then closes the palette.
  await expect(palette.getByRole('combobox')).toHaveValue('');
  await page.keyboard.press('Backspace');
  await expect(palette.getByRole('option', { name: 'Set status…' })).toBeVisible();
  await palette.getByRole('combobox').fill('group');
  await palette.getByRole('option', { name: 'Group by…' }).click();
  await expect(palette.getByRole('option', { name: 'No grouping' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette.getByRole('option', { name: 'Group by…' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  for (const t of ['Alpha', 'Bravo']) await expect(issueRow(page, t)).toContainText('bug');

  // View commands change the project's display options.
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('combobox').fill('board');
  await palette.getByRole('option', { name: 'Layout: Board' }).click();
  await expect(page).toHaveURL(/layout=board/);
  await expect(page.getByRole('button', { name: 'New issue in Todo' })).toBeVisible();
});

test('palette issue search: exact ID first, then ID prefix by number, then title substring (spec §3.6)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const titles = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet', 'Kilo'];
  for (const t of titles) await createIssue(page, t);
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const results = palette.getByRole('group', { name: 'Issues' }).getByRole('option');

  await palette.getByRole('combobox').fill('everdrift-1');
  await expect(results.first()).toHaveAccessibleName('EVERDRIFT-1 Alpha');
  await expect(results.nth(1)).toHaveAccessibleName('EVERDRIFT-10 Juliet');
  await expect(results.nth(2)).toHaveAccessibleName('EVERDRIFT-11 Kilo');

  // A key prefix matches every issue of the project, in number order.
  await palette.getByRole('combobox').fill('EVER');
  await expect(results).toHaveCount(11);
  await expect(results.first()).toHaveAccessibleName('EVERDRIFT-1 Alpha');
  await expect(results.last()).toHaveAccessibleName('EVERDRIFT-11 Kilo');

  await palette.getByRole('combobox').fill('trot');
  await expect(results).toHaveCount(1);
  await expect(results.first()).toHaveAccessibleName('EVERDRIFT-6 Foxtrot');
  await results.first().click();
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-6$/);
});
