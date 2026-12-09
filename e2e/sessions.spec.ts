import type { Page } from '@playwright/test';
import { connection, expect, shot, signInWithLink, signUp, test } from './helpers';

async function openSettings(page: Page) {
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  return page.getByRole('region', { name: 'Sessions' });
}

/** Another browser, signed in to the same account by email link (no passkey), in its own context. */
async function otherBrowser(page: Page, email: string): Promise<Page> {
  const b = await (await page.context().browser()!.newContext()).newPage();
  await signInWithLink(b, email);
  return b;
}

test('lists your sessions and signs another one out (FM-96)', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  const b = await otherBrowser(a, email);

  const sessions = await openSettings(a);
  const items = sessions.getByRole('listitem');
  await expect(items).toHaveCount(2);
  const mine = items.filter({ hasText: 'This device' });
  const other = items.filter({ hasNotText: 'This device' });
  await expect(mine).toContainText('Passkey ·');
  await expect(other).not.toContainText('Passkey');
  await expect(mine).toContainText('Signed in');
  await expect(other).toContainText('Signed in');
  await expect(other).toContainText('Active just now');
  await sessions.scrollIntoViewIfNeeded();
  await shot(a, 'sessions-list');

  const button = other.getByRole('button', { name: /^Sign out .+, signed in / });
  const device = (await button.getAttribute('aria-label'))!.replace(/^Sign out /, '').replace(/, signed in .*$/, '');
  await button.click();
  const dialog = a.getByRole('dialog', { name: `Sign out ${device}?` });
  await expect(dialog).toBeVisible();
  await shot(a, 'sessions-confirm');
  await dialog.getByRole('button', { name: 'Sign out', exact: true }).click();

  await expect(b).toHaveURL(/\/login$/, { timeout: 10_000 });
  await expect(items).toHaveCount(1);
  await expect(sessions.getByRole('button', { name: 'Sign out all other sessions' })).toHaveCount(0);
  // No row or others button is left to take focus, so it lands on the section.
  await expect(a.locator('#sessions')).toBeFocused();
});

test('focus moves to the next session after one is signed out, and the others dialog counts one', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  const b = await otherBrowser(a, email);
  const c = await otherBrowser(a, email);

  const sessions = await openSettings(a);
  await expect(sessions.getByRole('listitem')).toHaveCount(3);
  const rowButtons = sessions.getByRole('button', { name: /^Sign out .+, signed in / });
  await rowButtons.first().click();
  await a.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(sessions.getByRole('listitem')).toHaveCount(2);
  // The remaining row's button sits where the removed one was.
  await expect(rowButtons).toHaveCount(1);
  await expect(rowButtons).toBeFocused();

  await sessions.getByRole('button', { name: 'Sign out all other sessions' }).click();
  await expect(a.getByRole('dialog', { name: 'Sign out 1 other session?' })).toBeVisible();
  await a.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(a.getByRole('dialog')).toHaveCount(0);
  await expect(sessions.getByRole('listitem')).toHaveCount(2);
  await Promise.all([b, c].map((p) => p.close()));
});

test('signs out all other sessions and keeps this one', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  const b = await otherBrowser(a, email);
  const c = await otherBrowser(a, email);

  const sessions = await openSettings(a);
  await expect(sessions.getByRole('listitem')).toHaveCount(3);
  await sessions.getByRole('button', { name: 'Sign out all other sessions' }).click();
  const dialog = a.getByRole('dialog', { name: 'Sign out 2 other sessions?' });
  await expect(dialog).toBeVisible();
  await shot(a, 'sessions-signout-others');
  await dialog.getByRole('button', { name: 'Sign out others' }).click();

  await expect(b).toHaveURL(/\/login$/, { timeout: 10_000 });
  await expect(c).toHaveURL(/\/login$/, { timeout: 10_000 });
  await expect(connection(a)).toHaveText('Online');
  await expect(sessions.getByRole('listitem')).toHaveCount(1);
});

test('a session another tab already signed out is not an error', async ({ browser }) => {
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  const { email } = await signUp(a);
  const b = await otherBrowser(a, email);

  const sessions = await openSettings(a);
  await expect(sessions.getByRole('listitem')).toHaveCount(2);

  const second = await ctx.newPage();
  await second.goto(a.url());
  const secondSessions = second.getByRole('region', { name: 'Sessions' });
  await expect(secondSessions.getByRole('listitem')).toHaveCount(2);
  await secondSessions.getByRole('button', { name: /^Sign out .+, signed in / }).click();
  await second.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(b).toHaveURL(/\/login$/, { timeout: 10_000 });
  await expect(secondSessions.getByRole('listitem')).toHaveCount(1);

  // The first tab's list is stale: it still shows B.
  await expect(sessions.getByRole('listitem')).toHaveCount(2);
  await sessions.getByRole('button', { name: /^Sign out .+, signed in / }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(sessions.getByRole('listitem')).toHaveCount(1);
  await expect(sessions.getByRole('alert')).toHaveCount(0);
});
