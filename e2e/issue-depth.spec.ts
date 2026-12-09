import type { Page } from '@playwright/test';
import { createIssue, createProject, createTokenInUi, editorsReady, expect, issueLink, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

const relations = (page: Page) => page.getByRole('region', { name: 'Relations' });
const relationGroup = (page: Page, name: string) => relations(page).getByRole('group', { name, exact: true });
const attachments = (page: Page) => page.getByRole('region', { name: 'Attachments' });
const activity = (page: Page) => page.getByRole('region', { name: 'Activity' });
const card = (page: Page, name: string) => attachments(page).getByRole('listitem').filter({ hasText: name });
/** The issue page glows while another actor's edit is fresh (the 2a remote-edit plumbing). */
const pageGlow = (page: Page) => page.getByTestId('issue-page');

/** Add relation → `kind` → pick the issue whose ID is `id`. */
async function addRelation(page: Page, kind: string, id: string, title: string) {
  await relations(page).getByRole('button', { name: 'Add relation' }).click();
  await page.getByRole('menuitem', { name: kind }).click();
  const picker = page.getByRole('dialog', { name: kind });
  await expect(picker).toBeVisible();
  await picker.getByRole('combobox').fill(id);
  await picker.getByRole('option', { name: new RegExp(`${id} ${title}`) }).click();
  await expect(picker).toHaveCount(0);
}

/** A 160 × 100 gradient PNG drawn by the browser, so the thumbnail in the screenshot shows something. */
async function gradientPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 100;
    const g = c.getContext('2d')!;
    const grad = g.createLinearGradient(0, 0, 160, 100);
    grad.addColorStop(0, '#8b7bff');
    grad.addColorStop(1, '#47d7ff');
    g.fillStyle = grad;
    g.fillRect(0, 0, 160, 100);
    return c.toDataURL('image/png');
  });
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

test('relations: blocks and blocked by, the Blocked chip on the page and in the list, remove; an agent link glows both ends', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  const token = await createTokenInUi(page, 'Claude Code (relations e2e)');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await createIssue(page, 'Design the API');
  await createIssue(page, 'Build the client');
  await createIssue(page, 'Write the guide');
  await createIssue(page, 'Old duplicate');

  // A blocks B, from A's page.
  await issueLink(page, 'Design the API').click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  await expect(relations(page).getByRole('group')).toHaveCount(0);
  await addRelation(page, 'Blocks…', 'SLATE-2', 'Build the client');
  await expect(relationGroup(page, 'Blocks').getByRole('listitem')).toContainText('SLATE-2');
  await expect(page.getByRole('img', { name: /^Blocked by/ })).toHaveCount(0);

  // B shows "Blocked by A" and the rose chip next to its title.
  await relationGroup(page, 'Blocks').getByRole('link', { name: 'Build the client' }).click();
  await expect(page).toHaveURL(/\/i\/SLATE-2$/);
  await expect(relationGroup(page, 'Blocked by').getByRole('listitem')).toContainText('SLATE-1');
  await expect(relationGroup(page, 'Blocked by')).toContainText('Design the API');
  await expect(page.getByLabel('Blocked by SLATE-1')).toBeVisible();
  // B's activity reads the relation from B's side (FM-44).
  await expect(activity(page)).toContainText('marked as blocked by SLATE-1');
  await expect(activity(page)).not.toContainText('marked as blocking SLATE-2');

  // The other kinds, with "Blocked by" stored the other way round, and one from the palette.
  await addRelation(page, 'Blocked by…', 'SLATE-3', 'Write the guide');
  await expect(relationGroup(page, 'Blocked by').getByRole('listitem')).toHaveCount(2);
  await expect(page.getByLabel('Blocked by SLATE-1, SLATE-3')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('link issue');
  await palette.getByRole('option', { name: 'Link issue…' }).click();
  await palette.getByRole('option', { name: 'Duplicate of…' }).click();
  const dupPicker = page.getByRole('dialog', { name: 'Duplicate of…' });
  await dupPicker.getByRole('combobox').fill('SLATE-4');
  await dupPicker.getByRole('option', { name: /SLATE-4 Old duplicate/ }).click();
  await expect(relationGroup(page, 'Duplicate of').getByRole('listitem')).toContainText('SLATE-4');
  await editorsReady(page);
  await shot(page, '2b-03-relations', { settle: true });
  // The picker leaves out the issue itself and issues already linked that way.
  await addRelationPickerExcludes(page);

  // C's page reads the swapped pair as "Blocks B".
  await relationGroup(page, 'Blocked by').getByRole('link', { name: 'Write the guide' }).click();
  await expect(page).toHaveURL(/\/i\/SLATE-3$/);
  await expect(relationGroup(page, 'Blocks')).toContainText('SLATE-2');
  await page.goBack();
  await expect(page).toHaveURL(/\/i\/SLATE-2$/);
  await page.getByRole('button', { name: 'Remove relation to SLATE-3' }).click();
  await expect(relationGroup(page, 'Blocked by').getByRole('listitem')).toHaveCount(1);
  await expect(page.getByLabel('Blocked by SLATE-1')).toBeVisible();

  // The list: B carries the chip, A does not; completing A clears it.
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await expect(issueRow(page, 'Build the client').getByLabel('Blocked by SLATE-1')).toBeVisible();
  await expect(issueRow(page, 'Design the API').getByLabel(/^Blocked by/)).toHaveCount(0);
  await shot(page, '2b-03-relations-list');
  // The peek lists them compactly, without Add relation.
  await issueRow(page, 'Build the client').getByText('SLATE-2', { exact: true }).click();
  await page.keyboard.press('Space');
  const peek = page.getByRole('complementary', { name: 'Issue peek' });
  await expect(peek.getByRole('region', { name: 'Relations' }).getByRole('group', { name: 'Blocked by', exact: true })).toContainText('SLATE-1');
  await expect(peek.getByRole('button', { name: 'Add relation' })).toHaveCount(0);
  await expect(peek.getByLabel('Blocked by SLATE-1')).toBeVisible();
  await editorsReady(page);
  await shot(page, '2b-03-relations-peek', { settle: true });
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);
  await issueRow(page, 'Design the API').getByRole('button', { name: /^Status:/ }).click();
  await page.getByRole('option', { name: /^Done/ }).click();
  await expect(issueRow(page, 'Build the client').getByLabel(/^Blocked by/)).toHaveCount(0);

  // Removing the relation from B's page empties the group; the chip stays gone.
  await issueLink(page, 'Build the client').click();
  await page.getByRole('button', { name: 'Remove relation to SLATE-1' }).click();
  await expect(relationGroup(page, 'Blocked by')).toHaveCount(0);
  await expect(relationGroup(page, 'Duplicate of')).toBeVisible();

  // An agent links C → B: B's open page glows (B is the relation's far end) and shows it.
  const agent = await mcpClient(token);
  await tool(agent, 'link_issues', { issue: 'SLATE-3', related: 'SLATE-2', kind: 'blocks' });
  await expect(relationGroup(page, 'Blocked by')).toContainText('SLATE-3', { timeout: 2_000 });
  await expect(pageGlow(page)).toHaveClass(/animate-glow/);
  await expect(page.getByLabel('Blocked by SLATE-3')).toBeVisible();
  await expect(activity(page)).toContainText('marked as blocked by SLATE-3');

  // A canceled or trashed blocker no longer blocks; reopening it does again.
  await tool(agent, 'update_issue', { issue: 'SLATE-3', status: 'Canceled' });
  await expect(page.getByRole('img', { name: /^Blocked by/ })).toHaveCount(0);
  await tool(agent, 'update_issue', { issue: 'SLATE-3', status: 'Todo' });
  await expect(page.getByLabel('Blocked by SLATE-3')).toBeVisible();
  await tool(agent, 'delete_issue', { issue: 'SLATE-3' });
  await expect(page.getByRole('img', { name: /^Blocked by/ })).toHaveCount(0);
  // The trashed blocker still shows in the group, struck through (FM-41).
  await expect(relationGroup(page, 'Blocked by').getByRole('link', { name: 'Write the guide' })).toHaveClass(/line-through/);
  await agent.close();
});

/** On SLATE-2 with SLATE-4 already "Duplicate of": the picker offers neither SLATE-2 nor SLATE-4. */
async function addRelationPickerExcludes(page: Page) {
  await relations(page).getByRole('button', { name: 'Add relation' }).click();
  await page.getByRole('menuitem', { name: 'Duplicate of…' }).click();
  const picker = page.getByRole('dialog', { name: 'Duplicate of…' });
  await picker.getByRole('combobox').fill('SLATE');
  await expect(picker.getByRole('option', { name: /SLATE-1 / })).toBeVisible();
  await expect(picker.getByRole('option', { name: /SLATE-2 / })).toHaveCount(0);
  await expect(picker.getByRole('option', { name: /SLATE-4 / })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
}

test('attachments: upload a file and an image, drop zone, PR link, remove; an agent attach_link glows', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  const token = await createTokenInUi(page, 'Claude Code (attachments e2e)');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await createIssue(page, 'Crash on launch');
  await issueLink(page, 'Crash on launch').click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  await expect(attachments(page).getByRole('listitem')).toHaveCount(0);

  // Upload a text file: its card shows the name and size, the file downloads, and it survives a reload.
  let chooser = page.waitForEvent('filechooser');
  await attachments(page).getByRole('button', { name: 'Upload' }).click();
  await (await chooser).setFiles({ name: 'crash.log', mimeType: 'text/plain', buffer: Buffer.from('panic: nil map\n') });
  await expect(card(page, 'crash.log')).toContainText('15 B');
  const fileLink = card(page, 'crash.log').getByRole('link');
  await expect(fileLink).toHaveAttribute('target', '_blank');
  await expect(fileLink).toHaveAttribute('rel', 'noopener noreferrer');
  const res = await page.request.get((await fileLink.getAttribute('href'))!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-disposition']).toMatch(/^attachment/);
  expect(await res.text()).toBe('panic: nil map\n');
  await page.reload();
  await expect(card(page, 'crash.log')).toBeVisible();

  // An image shows a thumbnail.
  chooser = page.waitForEvent('filechooser');
  await attachments(page).getByRole('button', { name: 'Upload' }).click();
  await (await chooser).setFiles({ name: 'screenshot.png', mimeType: 'image/png', buffer: await gradientPng(page) });
  const thumb = card(page, 'screenshot.png').getByRole('img', { name: 'screenshot.png' });
  await expect(thumb).toBeVisible();
  await expect.poll(() => thumb.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(160);
  // A text file never gets an <img>.
  await expect(card(page, 'crash.log').locator('img')).toHaveCount(0);

  // The drop zone highlights while files are dragged over it, and a drop uploads them.
  const drag = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['{"ok":true}'], 'trace.json', { type: 'application/json' }));
    return dt;
  });
  await attachments(page).dispatchEvent('dragenter', { dataTransfer: drag });
  await expect(attachments(page)).toHaveAttribute('data-dragging', 'true');
  await expect(attachments(page).getByText('Drop files to attach')).toBeVisible();
  await shot(page, '2b-04-attachments-drop', { settle: true });
  await attachments(page).dispatchEvent('drop', { dataTransfer: drag });
  await expect(attachments(page)).not.toHaveAttribute('data-dragging', 'true');
  await expect(card(page, 'trace.json')).toContainText('11 B');

  // A GitHub PR link reads as a pull request; a plain link shows its host.
  await attachments(page).getByRole('button', { name: 'Add link' }).click();
  await attachments(page).getByLabel('Link URL').fill('https://github.com/example/slate/pull/42');
  await attachments(page).getByLabel('Link URL').press('Enter');
  await expect(card(page, 'github.com/example/slate/pull/42')).toContainText('Pull request');
  await expect(card(page, 'github.com/example/slate/pull/42').getByRole('link')).toHaveAttribute('href', 'https://github.com/example/slate/pull/42');
  await expect(attachments(page).getByLabel('Link URL')).toHaveCount(0);

  // Only http and https: a javascript: URL is refused in the form, not turned into https://javascript:….
  await attachments(page).getByRole('button', { name: 'Add link' }).click();
  await attachments(page).getByLabel('Link URL').fill('javascript:alert(1)');
  await attachments(page).getByLabel('Link URL').press('Enter');
  await expect(attachments(page).getByRole('alert')).toHaveText('URL must be a full http:// or https:// address.');
  await expect(attachments(page).getByRole('listitem')).toHaveCount(4);
  await attachments(page).getByLabel('Link URL').press('Escape');
  await expect(attachments(page).getByLabel('Link URL')).toHaveCount(0);

  // The palette's Attach link… opens the same form as a dialog, with an optional title.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('attach link');
  await palette.getByRole('option', { name: 'Attach link…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Attach link' });
  await dialog.getByLabel('Link URL').fill('docs.example.com/crash-reporting');
  await dialog.getByLabel('Title').fill('Crash reporting guide');
  await dialog.getByRole('button', { name: 'Attach' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, 'Crash reporting guide')).toContainText('docs.example.com');

  // An agent attaches a link: the page glows and the card appears.
  const agent = await mcpClient(token);
  await tool(agent, 'attach_link', { issue: 'SLATE-1', url: 'https://github.com/example/slate/commit/0a1b2c3d' });
  await expect(card(page, 'github.com/example/slate/commit/0a1b2c3d')).toContainText('Commit', { timeout: 2_000 });
  await expect(pageGlow(page)).toHaveClass(/animate-glow/);
  // The activity feed picks it up without a reload.
  await expect(activity(page)).toContainText('attached "github.com/example/slate/commit/0a1b2c3d"');
  await editorsReady(page);
  // Tall enough for every card (the page scrolls inside <main>, so a full-page shot stops at the viewport).
  await page.setViewportSize({ width: 1280, height: 1000 });
  await shot(page, '2b-04-attachments', { settle: true });

  // Remove takes the card away, here and for the agent.
  await page.getByRole('button', { name: 'Remove attachment crash.log' }).click();
  await expect(card(page, 'crash.log')).toHaveCount(0);
  await expect.poll(async () => ((await tool(agent, 'get_issue', { issue: 'SLATE-1' })).attachments as { title: string }[]).map((a) => a.title)).not.toContain('crash.log');
  await agent.close();
});

test('move: Move to project… gives a new ID; the old URL and the old ID in MCP still resolve (review focus 2)', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Rekky', 'REKKY');
  await createIssue(page, 'Existing Rekky issue');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const token = await createTokenInUi(page, 'Claude Code (move e2e)');
  await page.getByRole('link', { name: 'Everdrift' }).first().click();
  await createIssue(page, 'Port the renderer');
  await issueLink(page, 'Port the renderer').click();
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-1$/);
  await page.getByRole('button', { name: /^Status:/ }).first().click();
  await page.getByRole('option', { name: /^In Progress/ }).click();

  await page.getByRole('button', { name: 'Issue actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Move to project…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Move EVERDRIFT-1' });
  const projectSelect = dialog.getByLabel('Project');
  await expect(projectSelect.locator('option')).toHaveText(['Rekky']);
  // The status defaults to the target's status of the same name.
  await expect(dialog.getByLabel('Status')).toHaveValue(await dialog.getByLabel('Status').locator('option', { hasText: 'In Progress' }).getAttribute('value') as string);
  await shot(page, '2b-05-move-dialog', { settle: true });
  await dialog.getByRole('button', { name: 'Move' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'Moved EVERDRIFT-1 to REKKY' })).toBeVisible();
  // The issue page follows the issue: by id until the server assigns the number, then by its new ID.
  await expect(page).toHaveURL(/\/i\/REKKY-2$/);
  await expect(page.getByLabel('Title')).toHaveValue('Port the renderer');
  await expect(page.getByRole('main')).toContainText('REKKY-2');
  await expect(page.getByRole('button', { name: 'Status: In Progress' }).first()).toBeVisible();
  await editorsReady(page);
  await shot(page, '2b-05-moved', { settle: true });

  // The old URL still opens the issue, and lands on its new ID.
  await page.goto(`/w/${slug}/i/EVERDRIFT-1`);
  await expect(page.getByLabel('Title')).toHaveValue('Port the renderer');
  await expect(page).toHaveURL(/\/i\/REKKY-2$/);

  // So does the old ID over MCP.
  const agent = await mcpClient(token);
  expect((await tool(agent, 'get_issue', { issue: 'EVERDRIFT-1' })).id).toBe('REKKY-2');

  // The palette moves it back; the newest number in Everdrift is 2.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('move');
  await palette.getByRole('option', { name: 'Move to project…' }).click();
  const back = page.getByRole('dialog', { name: 'Move REKKY-2' });
  await expect(back.getByLabel('Project').locator('option')).toHaveText(['Everdrift']);
  await back.getByRole('button', { name: 'Move' }).click();
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-2$/);
  expect((await tool(agent, 'get_issue', { issue: 'REKKY-2' })).id).toBe('EVERDRIFT-2');

  // The dialog closes when its issue goes to the trash meanwhile, and does not come back on restore.
  await page.getByRole('button', { name: 'Issue actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Move to project…' }).click();
  await expect(page.getByRole('dialog', { name: 'Move EVERDRIFT-2' })).toBeVisible();
  await tool(agent, 'delete_issue', { issue: 'EVERDRIFT-2' });
  await expect(page.getByRole('dialog', { name: 'Move EVERDRIFT-2' })).toHaveCount(0);
  await tool(agent, 'restore_issue', { issue: 'EVERDRIFT-2' });
  await expect(page.getByText('In the trash — restore to edit')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: /^Move / })).toHaveCount(0);
  await agent.close();
});

test('move by an agent while the issue page is open: the page shows the new ID and the URL follows, live (review focus 2)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Rekky', 'REKKY');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const token = await createTokenInUi(page, 'Claude Code (live move e2e)');
  await page.getByRole('link', { name: 'Everdrift' }).first().click();
  await createIssue(page, 'Moved under my feet');
  await issueLink(page, 'Moved under my feet').click();
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-1$/);
  await expect(page.getByRole('main')).toContainText('EVERDRIFT-1');
  const agent = await mcpClient(token);
  const moved = await tool(agent, 'move_issue', { issue: 'EVERDRIFT-1', project: 'REKKY' });
  expect(moved.id).toBe('REKKY-1');
  await expect(page).toHaveURL(/\/i\/REKKY-1$/, { timeout: 2_000 });
  await expect(page.getByRole('main')).toContainText('REKKY-1');
  await expect(page.getByLabel('Title')).toHaveValue('Moved under my feet');
  await expect(activity(page)).toContainText('moved from EVERDRIFT to REKKY (was EVERDRIFT-1)');
  await editorsReady(page);
  await shot(page, '2b-05-moved-by-agent', { settle: true });
  await agent.close();
});
