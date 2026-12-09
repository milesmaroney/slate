import type { CDPSession, Locator, Page } from '@playwright/test';
import { connection, createIssue, createProject, enableVirtualAuthenticator, expect, issueLink, issueRow, shot, signInWithLink, signUp, test } from './helpers';

/** Playwright's Desktop Chrome reports Windows, so a passkey named from the user agent reads like this. */
const UA_NAME = 'Chrome on Windows';

type Authenticator = { cdp: CDPSession; authenticatorId: string };

/** A passkey's row, found by its (editable) name. */
function row(list: Locator, name: string) {
  return list.getByRole('listitem').filter({ has: list.page().getByRole('textbox', { name: `Rename ${name}`, exact: true }) });
}

async function openSettings(page: Page) {
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
}

/**
 * A fresh browser whose virtual authenticator holds a copy of `from`'s passkey, signed in with it. Each copy starts its
 * signature counter `ahead` of the original's, or the server would refuse the second copy's counter as a regression.
 */
async function signInWithCopiedPasskey(page: Page, from: Authenticator, ahead: number): Promise<Authenticator> {
  const { credentials } = await from.cdp.send('WebAuthn.getCredentials', { authenticatorId: from.authenticatorId });
  const authenticator = await enableVirtualAuthenticator(page);
  const credential = { ...credentials[0], signCount: credentials[0].signCount + ahead };
  await authenticator.cdp.send('WebAuthn.addCredential', { authenticatorId: authenticator.authenticatorId, credential });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expect(page).toHaveURL(/\/w\/[^/]+/);
  return authenticator;
}

/**
 * Swaps the page's virtual authenticator for an empty one: registration excludes the account's existing passkeys, so
 * an authenticator that already holds one refuses to make another.
 */
async function replaceAuthenticator({ cdp, authenticatorId }: Authenticator): Promise<void> {
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

test('Profile: the name saves inline, shows the server’s refusal, and signs new comments, after a reload too', async ({ page }) => {
  const { email } = await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  await createIssue(page, 'Say hello');
  const issueUrl = await issueLink(page, 'Say hello').getAttribute('href');
  await openSettings(page);

  const profile = page.getByRole('region', { name: 'Profile' });
  await expect(profile).toContainText(email);
  const name = profile.getByRole('textbox', { name: 'Name' });

  await name.fill('   ');
  await name.press('Enter');
  await expect(profile.getByRole('alert')).toHaveText('Enter your name.');
  // The server's rules, shown as it words them.
  await name.fill('Ada\u202Eecalevol');
  await name.press('Enter');
  await expect(profile.getByRole('alert')).toHaveText('Names can’t contain control or invisible characters.');

  await name.fill('Ada Lovelace');
  await name.press('Enter');
  await expect(profile.getByRole('alert')).toHaveCount(0);
  await expect(profile.getByRole('status')).toHaveText('Saved.');

  // Without a reload: client-side navigation to the issue (a marker on window proves the page never reloaded), and
  // the next comment carries the new name, locally and as the server stores it.
  await page.evaluate(() => ((window as unknown as { sameDocument: boolean }).sameDocument = true));
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: /^Slate\b/ }).click();
  await issueLink(page, 'Say hello').click();
  await expect(page).toHaveURL(new RegExp(`${issueUrl}$`));
  await page.getByLabel('Add a comment').fill('Hello from Ada');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByRole('article', { name: 'Comment by Ada Lovelace' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true);

  // After a reload: the server stored the comment under the new name, and the profile reads it back.
  await page.reload();
  await expect(page.getByRole('article', { name: 'Comment by Ada Lovelace' })).toContainText('Hello from Ada');
  await openSettings(page);
  await expect(page.getByRole('region', { name: 'Profile' }).getByRole('textbox', { name: 'Name' })).toHaveValue('Ada Lovelace');
});

test('Passkeys: add a second and rename it, remove the first while signed in with it, and the last can’t go', async ({ browser }) => {
  test.setTimeout(120_000); // four browsers
  // A signs up, which registers passkey 1 on this device.
  const a = await (await browser.newContext()).newPage();
  const { email, authenticator: first } = await signUp(a);
  await createProject(a, 'Slate', 'SLATE');
  // B and C are two more devices holding passkey 1, both signed in with it.
  const b = await (await browser.newContext()).newPage();
  const bAuthenticator = await signInWithCopiedPasskey(b, first, 100);
  const c = await (await browser.newContext()).newPage();
  await signInWithCopiedPasskey(c, first, 200);

  // B: one passkey, used just now, and it can't be removed.
  await openSettings(b);
  const bList = b.getByRole('list', { name: 'Passkeys' });
  const firstOnB = bList.getByRole('listitem').first();
  await expect(bList.getByRole('listitem')).toHaveCount(1);
  await expect(firstOnB).toContainText('This device');
  await expect(firstOnB).toContainText(/Added \w{3} \d{1,2}/);
  await expect(firstOnB).toContainText('Last used just now');
  const lastRemove = firstOnB.getByRole('button', { name: `Remove ${UA_NAME}` });
  await expect(lastRemove).toHaveAttribute('aria-disabled', 'true');
  await expect(lastRemove).toHaveAccessibleDescription('Add another passkey before removing your last one.');

  // B adds passkey 2 on a new authenticator (the first one already holds a passkey for this account).
  await replaceAuthenticator(bAuthenticator);
  await b.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(bList.getByRole('listitem')).toHaveCount(2);
  const second = bList.getByRole('listitem').nth(1);
  await expect(second.getByRole('textbox', { name: `Rename ${UA_NAME}` })).toHaveValue(UA_NAME);
  await expect(second).toContainText('Never used');
  // B signed in with passkey 1 and stays tied to it: adding passkey 2 doesn't move "This device" (FM-66).
  await expect(firstOnB).toContainText('This device');
  await expect(second).not.toContainText('This device');

  // Rename inline.
  await second.getByRole('textbox', { name: `Rename ${UA_NAME}` }).fill('Work laptop');
  await second.getByRole('textbox', { name: `Rename ${UA_NAME}` }).press('Enter');
  await expect(second.getByRole('textbox', { name: 'Rename Work laptop' })).toHaveValue('Work laptop');
  await b.reload();
  await expect(bList.getByRole('textbox', { name: 'Rename Work laptop' })).toHaveValue('Work laptop');
  await shot(b, '2d-04-settings');

  // D signs in with an email link (no passkey), and its list shows both passkeys.
  const d = await (await browser.newContext()).newPage();
  await signInWithLink(d, email);
  await openSettings(d);
  const dList = d.getByRole('list', { name: 'Passkeys' });
  await expect(dList.getByRole('listitem')).toHaveCount(2);
  await expect(dList).not.toContainText('This device');

  // A: passkey 1 is this device's. Remove it, after a confirmation that says what happens to other devices.
  await openSettings(a);
  const aList = a.getByRole('list', { name: 'Passkeys' });
  await expect(aList.getByRole('listitem')).toHaveCount(2);
  await expect(row(aList, UA_NAME)).toContainText('This device');
  await aList.getByRole('button', { name: `Remove ${UA_NAME}` }).click();
  const confirm = a.getByRole('dialog', { name: 'Remove passkey?' });
  await expect(confirm).toContainText('Devices signed in with this passkey will be signed out.');
  await confirm.getByRole('button', { name: 'Remove passkey' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(aList.getByRole('listitem')).toHaveCount(1);
  await expect(row(aList, 'Work laptop')).toBeVisible();
  // Its row is gone, so focus lands on Add a passkey rather than the page.
  await expect(a.getByRole('button', { name: 'Add a passkey' })).toBeFocused();

  // C and B, signed in with passkey 1 elsewhere, are signed out: B too, though it added passkey 2 (a thief who adds
  // a key of their own is still cut off when the stolen one goes).
  await expect(c).toHaveURL(/\/login$/, { timeout: 10_000 });
  await expect(b).toHaveURL(/\/login$/, { timeout: 10_000 });

  // A removed the passkey it signed in with and keeps working: it syncs, and survives a reload.
  await expect(connection(a)).toContainText(/online/i);
  await a.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: /^Slate\b/ }).click();
  await createIssue(a, 'Still signed in');
  await a.reload();
  await expect(issueRow(a, 'Still signed in')).toBeVisible();

  // The last passkey can't go: disabled with the reason on A…
  await openSettings(a);
  const lastOnA = aList.getByRole('button', { name: 'Remove Work laptop' });
  await expect(lastOnA).toHaveAttribute('aria-disabled', 'true');
  await expect(lastOnA).toHaveAccessibleDescription('Add another passkey before removing your last one.');

  // …and refused by the server on D, whose list still shows passkey 1 from before.
  await expect(dList.getByRole('listitem')).toHaveCount(2);
  await d.getByRole('button', { name: 'Remove Work laptop' }).click();
  await d.getByRole('dialog', { name: 'Remove passkey?' }).getByRole('button', { name: 'Remove passkey' }).click();
  await expect(d.getByRole('region', { name: 'Passkeys' }).getByRole('alert')).toHaveText('Add another passkey before removing your last one.');
  await expect(dList.getByRole('listitem')).toHaveCount(1);
  await expect(row(dList, 'Work laptop')).toBeVisible();
  // Its row stayed, so focus goes back to its Remove button.
  await expect(d.getByRole('button', { name: 'Remove Work laptop' })).toBeFocused();
});

test('Settings on a phone: a select jumps between sections', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signUp(page);
  await page.goto(page.url().replace(/\/w\/([^/]+).*/, '/w/$1/settings'));
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  const jump = page.getByRole('combobox', { name: 'Section' });
  await jump.selectOption('Connected apps');
  await expect(page.getByRole('heading', { level: 2, name: 'Connected apps' })).toBeInViewport();
  // The last section can't scroll to the top; the select still names it once the scroll has settled (the main
  // area's scroll position unchanged over a few frames).
  await expect
    .poll(async () => {
      const settled = await page.locator('main').evaluate(async (el) => {
        const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
        const before = el.scrollTop;
        await frames();
        return el.scrollTop === before;
      });
      return settled ? jump.inputValue() : 'scrolling';
    })
    .toBe('connected-apps');
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeHidden();
});
