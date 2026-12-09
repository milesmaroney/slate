import { createProject, expect, shot, signUp, test } from './helpers';

test('? opens the shortcut sheet; letters typed in inputs never trigger shortcuts (review focus 3)', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  await page.keyboard.press('Shift+Slash');
  const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('Command palette')).toBeVisible();
  await shot(page, '2a-02-shortcut-sheet');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  await page.getByRole('button', { name: 'New issue' }).click();
  const title = page.getByRole('dialog', { name: 'New issue' }).getByLabel('Title');
  await title.pressSequentially('sxj ?c');
  await expect(title).toHaveValue('sxj ?c');
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0);
});

test('G then S goes to Settings', async ({ page }) => {
  await signUp(page);
  // Bindings register once the workspace has loaded; the URL changes before that.
  await expect(page.getByRole('status', { name: 'Connection' })).toHaveText('Online');
  await page.keyboard.press('g');
  await page.keyboard.press('s');
  await expect(page).toHaveURL(/\/settings$/);
});

test('typing guard holds with no popup open: Settings token-name input takes every key', async ({ page }) => {
  const { slug } = await signUp(page);
  await expect(page.getByRole('status', { name: 'Connection' })).toHaveText('Online');
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/settings$/);
  const name = page.getByLabel('Token name');
  await name.click();
  // Letters and `?` (which would open the sheet).
  await name.pressSequentially('sxj ?cgs');
  await expect(name).toHaveValue('sxj ?cgs');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/settings$`));

  // Same guard for a sequence that navigates away: `g i` typed in the input must not move the page.
  await name.pressSequentially(' gi');
  await expect(name).toHaveValue('sxj ?cgs gi');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/settings$`));
});

test('shortcuts work again after a popup closes (popup counter does not drift)', async ({ page }) => {
  await signUp(page);
  await expect(page.getByRole('status', { name: 'Connection' })).toHaveText('Online');
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Shift+Slash');
    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(sheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  }
  await page.keyboard.press('g');
  await page.keyboard.press('s');
  await expect(page).toHaveURL(/\/settings$/);
});
