import { createIssue, createProject, expect, issueLink, shot, signInWithLink, signUp, test } from './helpers';

test('comments appear live in another browser and authors can delete their own', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  await createProject(a, 'Slate', 'SLATE');
  await createIssue(a, 'Comment here');
  await issueLink(a, 'Comment here').click();
  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await b.goto(a.url());

  await a.getByLabel('Add a comment').fill('First thoughts 🚀');
  await a.getByRole('button', { name: 'Comment', exact: true }).click();
  const onB = b.getByRole('article', { name: /Comment by/ });
  await expect(onB).toContainText('First thoughts 🚀', { timeout: 1_000 });
  await expect(a.getByRole('region', { name: 'Activity' })).toContainText('created the issue');

  await a.getByRole('article', { name: /Comment by/ }).getByRole('button', { name: 'Delete comment' }).click();
  await expect(onB).toHaveCount(0, { timeout: 1_000 });
});

test('API tokens are shown once, listed by prefix, and revocable', async ({ page }) => {
  const { slug } = await signUp(page);
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  // A browser that refuses clipboard writes: Copy says so instead of failing silently.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
  });
  await page.getByLabel('Token name').fill('CI agent');
  await page.getByRole('button', { name: 'Create token' }).click();
  const shown = page.getByRole('region', { name: 'New token' });
  await expect(shown).toContainText(/slate_[A-Za-z0-9_-]{43}/);
  const token = (await shown.locator('code').textContent())!;
  await shown.getByRole('button', { name: 'Copy' }).click();
  await expect(page.getByText("Couldn't copy. Select the token and copy it yourself.")).toBeVisible();
  const tokens = page.getByRole('region', { name: 'API tokens' });
  await expect(tokens).toContainText(token.slice(0, 12));
  await expect(tokens).toContainText(`${slug} · created`);
  await page.reload();
  await expect(page.getByRole('region', { name: 'New token' })).toHaveCount(0);

  const revoke = page.getByRole('button', { name: `Revoke CI agent (${token.slice(0, 12)}…)` });
  await revoke.click();
  const dialog = page.getByRole('dialog', { name: 'Revoke CI agent?' });
  await expect(dialog).toContainText("Scripts and agents using it stop working at once. This can't be undone.");
  await shot(page, 'token-revoke-confirm');
  await dialog.getByRole('button', { name: 'Revoke token' }).click();
  await expect(revoke).toHaveCount(0);
  await expect(dialog).toHaveCount(0);

  // Two tokens with one name stay apart by their prefix.
  for (let i = 0; i < 2; i++) {
    await page.getByLabel('Token name').fill('CI agent');
    await page.getByRole('button', { name: 'Create token' }).click();
    await expect(page.getByRole('region', { name: 'New token' })).toBeVisible();
  }
  const buttons = page.getByRole('button', { name: /^Revoke CI agent \(slate_/ });
  await expect(buttons).toHaveCount(2);
  const names = await buttons.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(new Set(names).size).toBe(2);
});
