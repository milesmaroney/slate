import type { Page } from '@playwright/test';
import { createIssue, createProject, expect, issueRow, setProperty, shot, signUp, test, editorsReady } from './helpers';

test('properties column edits every property; Space peeks and J/K follow', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'First');
  await createIssue(page, 'Second');
  await page.keyboard.press('j');
  await page.keyboard.press('Space');
  const peek = page.getByRole('complementary', { name: 'Issue peek' });
  await expect(peek.getByLabel('Title')).toHaveValue('Second');
  await page.keyboard.press('j');
  await expect(peek.getByLabel('Title')).toHaveValue('First');
  await editorsReady(page);
  await shot(page, '2a-06-peek');
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);

  await issueRow(page, 'First').getByRole('link').click();
  await setProperty(page, 'Status', 'In Progress');
  await setProperty(page, 'Priority', 'Urgent');
  await setProperty(page, 'Type', 'Bug');
  await page.getByRole('button', { name: /^Labels:/ }).click();
  await page.getByPlaceholder('Add labels…').fill('Drift');
  await page.getByRole('option', { name: 'Create label "Drift"' }).click();
  await page.keyboard.press('Escape');
  await setProperty(page, 'Estimate', '3');
  await setProperty(page, 'Due date', 'Tomorrow');
  await setProperty(page, 'Assignee', 'Me');
  await page.reload();
  for (const [k, v] of [['Status', 'In Progress'], ['Priority', 'Urgent'], ['Type', 'Bug'], ['Labels', 'Drift'], ['Estimate', '3'], ['Assignee', 'Me']]) {
    await expect(page.getByRole('button', { name: new RegExp(`^${k}: ${v}`) })).toBeVisible();
  }
  await expect(page.getByRole('region', { name: 'Activity' })).toContainText('labels (added Drift)');
  await editorsReady(page);
  await shot(page, '2a-07-issue-properties');
});

const CHIPS = ['Status', 'Priority', 'Type', 'Labels', 'Estimate', 'Due date', 'Assignee'];
const chip = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^${name}:`) });
/** Two animation frames: long enough for a keypress to have rendered whatever it was going to render. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

test('a trashed issue is read-only until restored (SLATE-24, SLATE-58)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Doomed');
  await issueRow(page, 'Doomed').getByRole('link').click();
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await composer.fill('Last words');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete comment' })).toBeVisible();
  await page.getByRole('button', { name: 'Issue actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.goBack();
  await expect(page.getByText('In the trash — restore to edit')).toBeVisible();
  await expect(page.getByLabel('Title')).toBeDisabled();
  await expect(page.getByLabel('Description')).toBeDisabled();
  await expect(page.getByLabel('Description')).toHaveAttribute('contenteditable', 'false');
  for (const name of CHIPS) await expect(chip(page, name)).toBeDisabled();
  await expect(composer).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Delete comment' })).toHaveCount(0);
  await page.keyboard.press('s');
  await settle(page);
  await expect(page.getByPlaceholder('Set status…')).toHaveCount(0);
  await editorsReady(page);
  await shot(page, '2a-08-trashed-readonly');

  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByLabel('Title')).toBeEnabled();
  await expect(page.getByLabel('Description')).toBeEnabled();
  await expect(page.getByLabel('Description')).toHaveAttribute('contenteditable', 'true');
  for (const name of CHIPS) await expect(chip(page, name)).toBeEnabled();
  await expect(composer).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Delete comment' })).toBeVisible();
  await page.keyboard.press('s');
  await expect(page.getByPlaceholder('Set status…')).toBeVisible();
});

test('with a selection, the peek leaves property keys and Escape to the list', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'First');
  await createIssue(page, 'Second');
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toContainText('2 selected');
  await page.keyboard.press('Space');
  const peek = page.getByRole('complementary', { name: 'Issue peek' });
  await expect(peek.getByLabel('Title')).toHaveValue('First');

  await page.keyboard.press('s');
  await page.getByRole('option', { name: 'In Progress' }).click();
  for (const t of ['First', 'Second']) await expect(issueRow(page, t)).toHaveAttribute('data-group', 'In Progress');
  await expect(peek.getByRole('button', { name: 'Status: In Progress' })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expect(peek).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);
  await expect(issueRow(page, 'First')).toHaveAttribute('data-focused', 'true');

  // Closing with the peek's own button hands focus back to the list's focused row.
  await page.keyboard.press('Space');
  await peek.getByRole('button', { name: 'Close peek' }).click();
  await expect(peek).toHaveCount(0);
  await expect(issueRow(page, 'First')).toBeFocused();
  await page.keyboard.press('k');
  await expect(issueRow(page, 'Second')).toHaveAttribute('data-focused', 'true');
});

test('copy ID, branch name and link', async ({ page }) => {
  const { slug } = await signUp(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://localhost:8787' });
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await createIssue(page, 'Copy me, please!');
  await issueRow(page, 'Copy me, please!').getByRole('link').click();
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

  await page.getByRole('button', { name: 'Copy ID' }).click();
  await expect.poll(clipboard).toBe('EVERDRIFT-1');
  await expect(page.getByRole('alert').filter({ hasText: 'Copied' })).toBeVisible();

  const copy = async (item: string) => {
    await page.getByRole('button', { name: 'Issue actions' }).click();
    await page.getByRole('menuitem', { name: item }).click();
  };
  await copy('Copy branch name');
  await expect.poll(clipboard).toBe('everdrift-1-copy-me-please');
  await copy('Copy link');
  await expect.poll(clipboard).toBe(`http://localhost:8787/w/${slug}/i/EVERDRIFT-1`);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await copy('Copy ID');
  await expect.poll(clipboard).toBe('EVERDRIFT-1');
});
