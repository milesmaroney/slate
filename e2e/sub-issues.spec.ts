import type { Page } from '@playwright/test';
import { createIssue, createProject, createTokenInUi, expect, issueLink, issueRow, mcpClient, shot, signUp, test, tool, editorsReady, deleteIssue } from './helpers';

const section = (page: Page) => page.getByRole('region', { name: 'Sub-issues' });
const progress = (page: Page) => section(page).getByRole('progressbar', { name: 'Sub-issue progress' });
const subRow = (page: Page, title: string) => section(page).getByRole('listitem').filter({ hasText: title });

async function expectProgress(page: Page, done: number, total: number) {
  await expect(progress(page)).toHaveAttribute('aria-valuenow', String(done));
  await expect(progress(page)).toHaveAttribute('aria-valuemax', String(total));
  await expect(section(page)).toContainText(`${done}/${total}`);
}

/** Opens the status picker from a sub-issue row and picks `status`. */
async function setSubStatus(page: Page, title: string, status: string) {
  await subRow(page, title).getByRole('button', { name: /status:/ }).click();
  await page.getByRole('option', { name: new RegExp(`^${status}(?: selected)?$`) }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

test('sub-issues: inline create, progress, list chips, Show sub-issues, Shift+P parent picker, loop refusal', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  const token = await createTokenInUi(page, 'Claude Code (sub-issues e2e)');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await createIssue(page, 'Launch checklist');
  // A label on the parent is copied onto sub-issues created inline.
  await page.keyboard.press('j');
  await page.keyboard.press('l');
  await page.getByPlaceholder('Add labels…').fill('Launch');
  await page.getByRole('option', { name: 'Create label "Launch"' }).click();
  await page.keyboard.press('Escape');
  await issueLink(page, 'Launch checklist').click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);

  // Inline create: Enter creates and keeps the input open; Escape closes it.
  await expect(progress(page)).toHaveCount(0);
  await section(page).getByRole('button', { name: 'Add sub-issue' }).click();
  const input = section(page).getByRole('textbox', { name: 'New sub-issue title' });
  for (const title of ['Write release notes', 'Record demo', 'Update docs']) {
    await input.fill(title);
    await input.press('Enter');
    await expect(subRow(page, title)).toBeVisible();
    await expect(input).toBeFocused();
  }
  await input.fill('Announce');
  await editorsReady(page);
  await shot(page, '2b-02-sub-issues-add', { settle: true });
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(section(page).getByRole('button', { name: 'Add sub-issue' })).toBeFocused();
  await expect(section(page).getByRole('listitem')).toHaveCount(3);
  await expect(subRow(page, 'Record demo')).toContainText(/SLATE-\d/);
  await expectProgress(page, 0, 3);

  // Done counts; canceled leaves the total and shows struck through.
  await setSubStatus(page, 'Write release notes', 'Done');
  await expectProgress(page, 1, 3);
  await setSubStatus(page, 'Record demo', 'Canceled');
  await expectProgress(page, 1, 2);
  await expect(subRow(page, 'Record demo').getByRole('link')).toHaveClass(/line-through/);

  // The title links to the sub-issue, which shows its parent chip and inherited label.
  await subRow(page, 'Update docs').getByRole('link').click();
  await expect(page).toHaveURL(/\/i\/SLATE-4$/);
  await expect(page.getByRole('link', { name: 'Parent: SLATE-1' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Labels: Launch' }).first()).toBeVisible();
  await page.getByRole('link', { name: 'Parent: SLATE-1' }).first().click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  await expect(page.getByRole('button', { name: 'Parent: None' }).first()).toBeVisible();

  // Rows: the parent carries a count chip, each child a faint parent prefix.
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await expect(issueRow(page, 'Launch checklist').getByLabel('Sub-issues: 1 of 2 done')).toContainText('1/2');
  for (const title of ['Write release notes', 'Record demo', 'Update docs']) await expect(issueRow(page, title)).toContainText('SLATE-1 ›');
  await expect(issueRow(page, 'Launch checklist')).not.toContainText('›');
  await shot(page, '2b-02-sub-issues-list');

  // The peek's section is compact: the rows and their links, no adding.
  await issueRow(page, 'Launch checklist').getByText('SLATE-1', { exact: true }).click();
  await page.keyboard.press('Space');
  const peek = page.getByRole('complementary', { name: 'Issue peek' });
  await expect(peek.getByRole('region', { name: 'Sub-issues' }).getByRole('listitem')).toHaveCount(3);
  await expect(peek.getByRole('progressbar', { name: 'Sub-issue progress' })).toHaveAttribute('aria-valuenow', '1');
  await expect(peek.getByRole('button', { name: 'Add sub-issue' })).toHaveCount(0);
  await editorsReady(page);
  await shot(page, '2b-02-sub-issues-peek', { settle: true });
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);

  // Display → Show sub-issues off hides the children, in the URL and across a reload.
  await page.getByRole('button', { name: 'Display' }).click();
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Show sub-issues' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');
  await expect(issueRow(page, 'Write release notes')).toHaveCount(0);
  await expect(issueRow(page, 'Launch checklist')).toBeVisible();
  await expect(page).toHaveURL(/[?&]sub=hide/);
  await page.reload();
  await expect(issueRow(page, 'Launch checklist')).toBeVisible();
  await expect(issueRow(page, 'Update docs')).toHaveCount(0);
  await page.getByRole('button', { name: 'Display' }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Show sub-issues' })).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');

  // A fourth issue: Shift+P in the list → pick the parent → it leaves the list (sub-issues hidden) and joins the section.
  await createIssue(page, 'Ship it');
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Ship it')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('Shift+P');
  const picker = page.getByRole('dialog', { name: 'Set parent…' });
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('option', { name: /Ship it/ })).toHaveCount(0);
  await picker.getByRole('combobox').fill('slate-1');
  await expect(picker.getByRole('option', { name: /SLATE-1 Launch checklist/ })).toBeVisible();
  await shot(page, '2b-02-sub-issues-parent-picker', { settle: true });
  await picker.getByRole('option', { name: /SLATE-1 Launch checklist/ }).click();
  await expect(picker).toHaveCount(0);
  await expect(issueRow(page, 'Ship it')).toHaveCount(0);
  await expect(issueRow(page, 'Launch checklist').getByLabel('Sub-issues: 1 of 3 done')).toBeVisible();
  await issueLink(page, 'Launch checklist').click();
  await expect(subRow(page, 'Ship it')).toBeVisible();
  await expectProgress(page, 1, 3);
  await editorsReady(page);
  await shot(page, '2b-02-sub-issues');

  // Shift+P on the issue page excludes the issue and its descendants.
  await page.keyboard.press('Shift+P');
  await expect(picker).toBeVisible();
  await picker.getByRole('combobox').fill('SLATE');
  await expect(picker.getByRole('option')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // Loop refusal: the picker on "Ship it" still lists its sibling "Update docs"; an agent then puts "Update docs" under
  // "Ship it". Choosing it now would make a loop, and the toast says so.
  await subRow(page, 'Ship it').getByRole('link').click();
  await expect(page).toHaveURL(/\/i\/SLATE-5$/);
  await page.keyboard.press('Shift+P');
  await expect(picker.getByRole('option', { name: /SLATE-4 Update docs/ })).toBeVisible();
  const agent = await mcpClient(token);
  await tool(agent, 'update_issue', { issue: 'SLATE-4', parent: 'SLATE-5' });
  await expect(section(page).getByRole('listitem').filter({ hasText: 'Update docs' })).toBeVisible();
  await picker.getByRole('option', { name: /SLATE-4 Update docs/ }).click();
  await expect(page.getByText('That would make a loop: SLATE-4 is already under SLATE-5.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Parent: SLATE-1' }).first()).toBeVisible();
  await agent.close();

  // Clearing the parent from the chip.
  await page.getByRole('button', { name: 'Clear parent' }).first().click();
  await expect(page.getByRole('button', { name: 'Parent: None' }).first()).toBeVisible();
});

test('a sub-issue in another project shows its own ID; a trashed one leaves the section and the count (review focus 5)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  const token = await createTokenInUi(page, 'Claude Code (sub-issues e2e)');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await createIssue(page, 'Cross-project parent');
  await issueLink(page, 'Cross-project parent').click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);

  const agent = await mcpClient(token);
  await tool(agent, 'create_project', { name: 'Docs', key: 'DOCS' });
  await tool(agent, 'create_issue', { project: 'DOCS', title: 'Docs site', parent: 'SLATE-1' });
  await tool(agent, 'create_issue', { project: 'SLATE', title: 'Local child', parent: 'SLATE-1' });
  await expect(subRow(page, 'Docs site')).toContainText('DOCS-1');
  await expect(subRow(page, 'Local child')).toContainText('SLATE-2');
  await expectProgress(page, 0, 2);

  await subRow(page, 'Docs site').getByRole('link').click();
  await expect(page).toHaveURL(/\/i\/DOCS-1$/);
  await expect(page.getByRole('link', { name: 'Parent: SLATE-1' }).first()).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);

  // Palette → Add sub-issue opens New issue for a sub-issue of this one.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('sub-issue');
  await palette.getByRole('option', { name: 'Add sub-issue' }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await expect(dialog).toContainText('Sub-issue of SLATE-1');
  await dialog.getByLabel('Title').fill('From the palette');
  await dialog.getByRole('button', { name: 'Create issue' }).click();
  await expect(subRow(page, 'From the palette')).toBeVisible();
  await expectProgress(page, 0, 3);

  await tool(agent, 'delete_issue', { issue: 'DOCS-1' });
  await expect(subRow(page, 'Docs site')).toHaveCount(0);
  await expectProgress(page, 0, 2);
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await expect(issueRow(page, 'Cross-project parent').getByLabel('Sub-issues: 0 of 2 done')).toBeVisible();

  // A parent whose only sub-issue is canceled shows no chip (no "0/0"), like the section shows no progress bar.
  await tool(agent, 'create_issue', { project: 'SLATE', title: 'All canceled' });
  await tool(agent, 'create_issue', { project: 'SLATE', title: 'Dropped', parent: 'SLATE-4', status: 'Canceled' });
  await expect(issueRow(page, 'Dropped')).toContainText('SLATE-4 ›');
  await expect(issueRow(page, 'All canceled').getByLabel(/^Sub-issues:/)).toHaveCount(0);

  // Palette → Set parent… has no chip to hang from: the picker opens centred, and the pick sets the parent.
  await issueLink(page, 'All canceled').click();
  await expect(page).toHaveURL(/\/i\/SLATE-4$/);
  await expect(progress(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('combobox').fill('parent');
  await palette.getByRole('option', { name: /^Set parent…/ }).click();
  const picker = page.getByRole('dialog', { name: 'Set parent…' });
  await expect(picker).toBeVisible();
  const box = (await picker.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - page.viewportSize()!.width / 2)).toBeLessThan(40);
  await picker.getByRole('combobox').fill('SLATE-1');
  await picker.getByRole('option', { name: /SLATE-1 Cross-project parent/ }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Parent: SLATE-1' }).first()).toBeVisible();

  // A trashed parent is read-only: no adding, and its sub-issues' status buttons are disabled.
  await page.getByRole('link', { name: 'Parent: SLATE-1' }).first().click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  await expect(section(page).getByRole('button', { name: 'Add sub-issue' })).toBeVisible();
  await deleteIssue(page);
  await page.goBack();
  await expect(page.getByText('In the trash — restore to edit')).toBeVisible();
  await expect(subRow(page, 'Local child')).toBeVisible();
  await expect(section(page).getByRole('button', { name: 'Add sub-issue' })).toHaveCount(0);
  for (const title of ['Local child', 'From the palette', 'All canceled']) {
    await expect(subRow(page, title).getByRole('button', { name: /status:/ })).toBeDisabled();
  }
  await expect(page.getByRole('button', { name: 'Parent: None' }).first()).toBeDisabled();
  await editorsReady(page);
  await shot(page, '2b-02-sub-issues-trashed-parent');
  await agent.close();
});
