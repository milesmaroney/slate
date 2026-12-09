import { type Page } from '@playwright/test';
import { daysAgo, mutateAt } from './fixtures/history';
import { createProject, expect, shot, signUp, test } from './helpers';

const origin = (page: Page) => new URL(page.url()).origin;

async function createTeam(page: Page, name: string): Promise<{ id: string; slug: string }> {
  const res = await page.request.post('/api/workspaces', { data: { name }, headers: { Origin: origin(page) } });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { workspace: { id: string; slug: string } }).workspace;
}

test('the owner deletes an empty workspace by typing its name', async ({ page }) => {
  const { slug: personal } = await signUp(page);
  const danger = page.getByRole('region', { name: 'Workspace', exact: true });
  const deleteButton = danger.getByRole('button', { name: 'Delete workspace', exact: true });

  // 1. A workspace with a project: Delete is disabled, with the reason.
  const scratch = await createTeam(page, 'Scratch');
  await page.goto(`/w/${scratch.slug}`);
  await createProject(page, 'Orbit', 'ORB');
  await page.goto(`/w/${scratch.slug}/settings`);
  await expect(deleteButton).toBeDisabled();
  await expect(danger).toContainText('Move out every project first, archived ones included.');
  await shot(page, 'delete-disabled');

  // 2. Archiving the project doesn't help: archived projects still count.
  const snap = await page.evaluate(async (slug) => (await fetch(`/api/w/${slug}/snapshot`)).json(), scratch.slug);
  const projectId = (snap as { rows: { projects: { id: string }[] } }).rows.projects[0].id;
  await mutateAt(page, scratch.slug, [{ at: daysAgo(0), mutation: { name: 'project.archive', args: { id: projectId, state: 'archived' } } }]);
  await expect(deleteButton).toBeDisabled();
  await expect(danger).toContainText('Move out every project first, archived ones included.');

  // 3. A workspace with no projects: the typed name enables the button.
  const empty = await createTeam(page, 'Scratch 2');
  await page.goto(`/w/${empty.slug}/settings`);
  await expect(deleteButton).toBeEnabled();
  await deleteButton.click();
  const dialog = page.getByRole('dialog', { name: 'Delete Scratch 2?' });
  const confirm = dialog.getByRole('button', { name: 'Delete workspace' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type Scratch 2 to confirm').fill('Scratch');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type Scratch 2 to confirm').fill('Scratch 2');
  await expect(confirm).toBeEnabled();
  await shot(page, 'delete-confirm');
  await confirm.click();

  await expect(page).toHaveURL(new RegExp(`/w/${personal}`));
  await expect(page.getByText('Deleted Scratch 2.')).toBeVisible();
  await expect(page.getByText(/You no longer have access/)).toHaveCount(0);
  // The switcher no longer lists it; the API agrees.
  const me = (await (await page.request.get('/api/me')).json()) as { workspaces: { slug: string }[] };
  expect(me.workspaces.map((w) => w.slug)).not.toContain(empty.slug);
  expect(me.workspaces.map((w) => w.slug)).toContain(scratch.slug);
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button').first().click();
  await expect(page.getByRole('menuitem', { name: 'Scratch', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Scratch 2' })).toHaveCount(0);
  await shot(page, 'delete-done');
});

test('a delete that fails after the sockets closed still says so', async ({ page }) => {
  const { slug: personal } = await signUp(page);
  const doomed = await createTeam(page, 'Scratch 3');
  await page.goto(`/w/${doomed.slug}/settings`);
  // The delete marks the workspace (closing this tab's socket with 4403, so the settings page goes away) and then fails:
  // the answer is held until the tab has left, then replaced by the failure a move opened during the dialog would cause.
  await page.route(`**/api/w/${doomed.slug}`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    await route.fetch();
    await expect.poll(() => page.url()).not.toContain(`/w/${doomed.slug}`);
    await route.fulfill({ status: 409, json: { error: 'move_in_progress', message: 'A project is moving in or out. Try again when it finishes.' } });
  });
  await page.getByRole('region', { name: 'Workspace', exact: true }).getByRole('button', { name: 'Delete workspace', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete Scratch 3?' });
  await dialog.getByLabel('Type Scratch 3 to confirm').fill('Scratch 3');
  await dialog.getByRole('button', { name: 'Delete workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${personal}`));
  await expect(page.getByText("Couldn't delete Scratch 3: A project is moving in or out. Try again when it finishes.")).toBeVisible();
  await expect(page.getByText(/You no longer have access/)).toHaveCount(0);
  await shot(page, 'delete-failed-toast');
});
