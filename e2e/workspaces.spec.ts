import { devices, type Page } from '@playwright/test';
import { expect, shot, signUp, test } from './helpers';

/** Opens the switcher (the sidebar button named by the current workspace) and returns the dialog of "New workspace" typed with `name`. */
async function openNewWorkspace(page: Page, current: string, name: string) {
  await page.getByRole('button', { name: current }).first().click();
  await page.getByRole('menuitem', { name: 'New workspace' }).click();
  const dialog = page.getByRole('dialog', { name: 'New workspace' });
  await dialog.getByLabel('Name').fill(name);
  return dialog;
}

/** The slug the dialog suggests, once the server has answered. */
async function shownSlug(dialog: ReturnType<Page['getByRole']>): Promise<string> {
  const preview = dialog.getByTestId('slug-preview');
  await expect(preview).toHaveText(/\/w\/[a-z0-9-]+$/);
  return ((await preview.textContent()) ?? '').split('/w/')[1];
}

test('creates a team workspace from the switcher and lands there next time', async ({ page }) => {
  const { slug: personal } = await signUp(page);
  await page.getByRole('button', { name: 'Personal' }).click();
  await expect(page.getByRole('menuitem', { name: 'Personal' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'New workspace' })).toBeVisible();
  await shot(page, 'switcher-menu');
  await page.keyboard.press('Escape');

  const dialog = await openNewWorkspace(page, 'Personal', 'Anytime');
  const slug = await shownSlug(dialog);
  expect(slug).toMatch(/^anytime(-[0-9a-f]{4})?$/);
  await shot(page, 'new-workspace');
  await dialog.getByRole('button', { name: 'Create workspace' }).click();

  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));
  await expect(page.getByText('Create your first project')).toBeVisible();
  // The switcher is named by the workspace alone (the logo inside stays an image named "Slate").
  await expect(page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Anytime', exact: true })).toBeVisible();

  // The last-used workspace opens from the bare address.
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));
  await page.getByRole('button', { name: 'Anytime' }).click();
  await page.getByRole('menuitem', { name: 'Personal' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${personal}$`));
  await expect(page.getByRole('button', { name: 'Personal' })).toBeVisible();
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/w/${personal}$`));

  // The palette lists both and switches.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('option', { name: /Switch workspace/ }).click();
  await expect(page.getByRole('option', { name: /Personal/ })).toBeVisible();
  await page.getByRole('option', { name: /Anytime/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));
});

test('a name with no Latin letters still gets a slug, and control characters are refused (Review Focus)', async ({ page }) => {
  await signUp(page);

  let dialog = await openNewWorkspace(page, 'Personal', '🚀 Launch');
  expect(await shownSlug(dialog)).toMatch(/^launch(-[0-9a-f]{4})?$/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  dialog = await openNewWorkspace(page, 'Personal', '日本');
  const slug = await shownSlug(dialog);
  expect(slug).toMatch(/^workspace(-[0-9a-f]{4})?$/);
  await dialog.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));

  dialog = await openNewWorkspace(page, '日本', 'Bad\u0007Name');
  await dialog.getByRole('button', { name: 'Create workspace' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Names can’t contain control or invisible characters.');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));
  const me = (await (await page.request.get('/api/me')).json()) as { workspaces: { name: string }[] };
  expect(me.workspaces.map((w) => w.name)).toEqual(['Personal', '日本']);
});

test('a taken address shows its suffixed slug, and creating uses exactly that slug', async ({ page }) => {
  await signUp(page);
  let dialog = await openNewWorkspace(page, 'Personal', 'Orbit');
  const first = await shownSlug(dialog);
  await dialog.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${first}$`));

  dialog = await openNewWorkspace(page, 'Orbit', 'Orbit');
  const second = await shownSlug(dialog);
  expect(second).toMatch(/^orbit-[0-9a-f]{4}$/);
  expect(second).not.toBe(first);
  await dialog.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${second}$`));
});

test('a previewed address taken meanwhile is refused with the new one shown', async ({ page }) => {
  await signUp(page);
  const dialog = await openNewWorkspace(page, 'Personal', 'Studio');
  const previewed = await shownSlug(dialog);
  // Someone else's request takes it first (the same account here, which is enough to occupy the slug).
  const taken = await page.request.post('/api/workspaces', { data: { name: 'Studio', slug: previewed }, headers: { Origin: new URL(page.url()).origin } });
  expect(taken.status()).toBe(201);
  await dialog.getByRole('button', { name: 'Create workspace' }).click();
  await expect(dialog.getByRole('alert')).toContainText('taken');
  await expect(dialog.getByTestId('slug-preview')).not.toHaveText(new RegExp(`/w/${previewed}$`));
  const next = await shownSlug(dialog);
  expect(next).toMatch(/^studio-[0-9a-f]{4}$/);
  await dialog.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${next}$`));
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: devices['iPhone 13'].userAgent });

  test('the phone drawer has the switcher', async ({ page }) => {
    const { slug: personal } = await signUp(page);
    await page.getByRole('button', { name: 'Menu' }).click();
    const drawer = page.locator('#workspace-drawer');
    await drawer.getByRole('button', { name: 'Personal' }).click();
    await expect(page.getByRole('menuitem', { name: 'New workspace' })).toBeVisible();
    await shot(page, 'switcher-phone');
    await page.getByRole('menuitem', { name: 'New workspace' }).click();
    const dialog = page.getByRole('dialog', { name: 'New workspace' });
    await dialog.getByLabel('Name').fill('Anytime');
    await shownSlug(dialog);
    await dialog.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page.getByRole('dialog', { name: 'New workspace' })).toBeHidden();
    await page.getByRole('button', { name: 'Menu' }).click();
    await drawer.getByRole('button', { name: 'Anytime' }).click();
    await page.getByRole('menuitem', { name: 'Personal' }).click();
    await expect(page).toHaveURL(new RegExp(`/w/${personal}$`));
    await expect(page.getByRole('banner').getByText('Personal')).toBeVisible();
    await expect(drawer).toBeHidden();
  });
});
