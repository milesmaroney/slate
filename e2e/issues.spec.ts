import { expect, test, createIssue, createProject, deleteIssue, editTitle, issueLink, issueRow, setProperty, shot, signUp, editorsReady } from './helpers';

test('create a project and take an issue through its life', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'everdrift');
  await expect(page.getByText('EVERDRIFT', { exact: true })).toBeVisible();
  await createIssue(page, 'Drift sync reconciles offline edits');
  await expect(issueRow(page, 'Drift sync reconciles offline edits')).toContainText('EVERDRIFT-1');
  await shot(page, '04-issue-list');

  await issueLink(page, 'Drift sync reconciles offline edits').click();
  await expect(page).toHaveURL(/\/i\/EVERDRIFT-1$/);
  await editTitle(page, 'Drift sync reconciles offline edits on reconnect');
  await page.getByLabel('Description').fill('Queue edits in IndexedDB and replay them on reconnect.');
  await page.getByLabel('Description').blur();
  await setProperty(page, 'Status', 'In Progress');
  await setProperty(page, 'Type', 'Bug');
  await setProperty(page, 'Priority', 'High');
  await editorsReady(page);
  await shot(page, '05-issue-detail');

  await page.reload();
  await expect(page.getByLabel('Title')).toHaveValue('Drift sync reconciles offline edits on reconnect');
  await expect(page.getByLabel('Description')).toHaveText('Queue edits in IndexedDB and replay them on reconnect.');
  await expect(page.getByRole('button', { name: 'Status: In Progress', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Type: Bug', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Priority: High', exact: true })).toBeVisible();

  await deleteIssue(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Everdrift' })).toBeVisible();
  await expect(issueLink(page, 'Drift sync reconciles')).toHaveCount(0);
});

test('project keys are normalized, and duplicate or malformed keys are explained (review focus 3)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'everdrift');
  await page.getByRole('button', { name: 'New project' }).click();
  const dialog = page.getByRole('dialog', { name: 'New project' });
  await dialog.getByLabel('Name').fill('Everdrift Two');
  await dialog.getByLabel('Key').fill('EVERDRIFT');
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Key EVERDRIFT is already used by Everdrift.');
  await dialog.getByLabel('Key').fill('ever drift');
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Key must be 1–24 letters or digits and start with a letter.');
});

test('emoji and accented titles round-trip; over-long titles are refused (review focus 4)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Rekky', 'REKKY');
  await createIssue(page, '🚀 Ship v4 — naïve façade');
  await page.reload();
  await expect(issueRow(page, '🚀 Ship v4 — naïve façade')).toContainText('REKKY-1');
  await page.getByRole('button', { name: 'New issue' }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByLabel('Title').fill('x'.repeat(501));
  await dialog.getByRole('button', { name: 'Create issue' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Title must be 500 characters or fewer.');
});
