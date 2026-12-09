import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { enableVirtualAuthenticator, expect, test, requestLink, shot, signInWithLink, signUp, uniqueEmail, waitForLink } from './helpers';

test('sign up with an email link, add a passkey, sign out, and sign back in with the passkey', async ({ page }) => {
  await enableVirtualAuthenticator(page);
  await page.goto('/login');
  await shot(page, '01-login');
  const email = uniqueEmail('auth');
  await requestLink(page, email);
  await page.goto(await waitForLink(page, email));
  await expect(page.getByRole('heading', { name: "You're signed in" })).toBeVisible();
  await shot(page, '02-add-passkey');
  await page.getByRole('button', { name: 'Add passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Create your first project' })).toBeVisible();
  await shot(page, '03-empty-workspace');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Create your first project' })).toBeVisible();
});

test('FM-23: a sign-in link works once', async ({ page }) => {
  const email = uniqueEmail('once');
  await requestLink(page, email);
  const link = await waitForLink(page, email);
  await page.goto(link);
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(page).toHaveURL(/\/w\//);
  await page.goto(link);
  await expect(page.getByRole('alert')).toHaveText('This sign-in link was already used. Request a new one.');
  await expect(page.getByRole('link', { name: 'Back to sign in' })).toBeVisible();
});

test('FM-23: an email link signs the same account in on a second device', async ({ browser }) => {
  const first = await (await browser.newContext()).newPage();
  const { email } = await signUp(first);
  const second = await (await browser.newContext()).newPage();
  await signInWithLink(second, email);
  await expect(second.getByRole('heading', { name: 'Create your first project' })).toBeVisible();
});

test('FM-24: a passkey Slate does not know is refused with a way forward', async ({ page }) => {
  const { cdp, authenticatorId } = await enableVirtualAuthenticator(page);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: {
      credentialId: randomBytes(16).toString('base64'),
      isResidentCredential: true,
      rpId: 'localhost',
      privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      userHandle: Buffer.from('ghost-user').toString('base64'),
      signCount: 0,
    },
  });
  const warnings: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'warning') warnings.push(m.text());
  });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expect(page.getByRole('alert')).toHaveText("This passkey isn't registered with Slate. Sign in with an email link instead.");
  // The raw failure is logged so a device check can tell a cancel from a refusal.
  expect(warnings.some((w) => w.startsWith('Slate passkey sign-in failed: '))).toBe(true);
});
