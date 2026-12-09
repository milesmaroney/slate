import type { Page } from '@playwright/test';
import { expect, test, connection, createIssue, createProject, editTitle, issueLink, shot, signInWithLink, signUp } from './helpers';

const slateDatabases = (page: Page) => page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith('slate:')).length);
const signOutMark = (page: Page) => page.evaluate(() => localStorage.getItem('slate:signout-pending'));
const signedInUserId = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('slate:me')!) as { me: { user: { id: string } } }).me.user.id);
const COULD_NOT_SIGN_OUT = "Couldn't sign out. Check your connection and try again.";

test('FM-13: signing out in one tab signs out the other (review focus 2)', async ({ browser }) => {
  const ctx = await browser.newContext();
  const first = await ctx.newPage();
  await signUp(first);
  const second = await ctx.newPage();
  await second.goto(first.url());
  await expect(connection(second)).toHaveText('Online');
  await first.getByRole('button', { name: 'Sign out' }).click();
  await expect(first).toHaveURL(/\/login$/);
  await expect.poll(() => first.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith('slate:')).length)).toBe(0);
  await expect(second).toHaveURL(/\/login$/, { timeout: 5_000 });
});

test('a sign-out the server never receives keeps you signed in and syncing, and says what to do', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  await createProject(a, 'Signal', 'SIGNAL');
  await createIssue(a, 'Retry sign-out');
  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await expect(issueLink(b, 'Retry sign-out')).toBeVisible();

  await a.route('**/api/auth/signout', (route) =>
    route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable', message: 'Service unavailable.' }) }),
  );
  await a.getByRole('button', { name: 'Sign out' }).click();
  await expect(a.getByRole('alert').filter({ hasText: "Couldn't sign out. Check your connection and try again." })).toBeVisible();
  await expect(a).toHaveURL(/\/w\/[^/]+\/p\/SIGNAL$/);
  await expect(connection(a)).toHaveText('Online');
  expect(await a.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith('slate:')).length)).toBe(1);

  // Still syncing: an edit after the failed sign-out reaches the other browser.
  await issueLink(a, 'Retry sign-out').click();
  await editTitle(a, 'Retry sign-out later');
  await expect(issueLink(b, 'Retry sign-out later')).toBeVisible({ timeout: 2_000 });

  // Once the server is reachable, the same button signs out.
  await a.unroute('**/api/auth/signout');
  await a.getByRole('button', { name: 'Sign out' }).click();
  await expect(a).toHaveURL(/\/login$/);
});

test("FM-105: a 200 that isn't Slate's answer (a captive portal's page) is not a sign-out", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signUp(a);
  await expect(connection(a)).toHaveText('Online');
  await a.route('**/api/auth/signout', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Sign in to the Wi-Fi</body></html>' }));
  await a.getByRole('button', { name: 'Sign out' }).click();
  await expect(a.getByRole('alert').filter({ hasText: COULD_NOT_SIGN_OUT })).toBeVisible();
  await expect(a).toHaveURL(/\/w\/[^/]+/);
  await expect(connection(a)).toHaveText('Online');
  expect(await slateDatabases(a)).toBe(1);
  expect(await signOutMark(a)).toBeNull(); // /api/me said still signed in
});

test('FM-105: a sign-out whose answer is lost still signs out and wipes local data', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signUp(a);
  await expect(connection(a)).toHaveText('Online');
  expect(await slateDatabases(a)).toBe(1);

  // The server signs us out, but the answer never reaches the browser.
  let reachedServer = false;
  await a.route('**/api/auth/signout', async (route) => {
    const response = await route.fetch();
    reachedServer = response.ok();
    await route.abort();
  });
  await a.getByRole('button', { name: 'Sign out' }).click();
  await expect(a).toHaveURL(/\/login$/);
  expect(reachedServer).toBe(true);
  await expect.poll(() => slateDatabases(a)).toBe(0);
  expect(await signOutMark(a)).toBeNull();
  await expect(a.getByRole('alert').filter({ hasText: COULD_NOT_SIGN_OUT })).toHaveCount(0);
  await shot(a, 'fm105-answer-lost-login');
});

test('FM-105: a sign-out that times out with the server unreachable keeps syncing, then wipes when the session is ended', async ({ browser }) => {
  test.setTimeout(120_000); // two sign-outs that each wait out the 10 s timeout
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  await expect(connection(a)).toHaveText('Online');
  const userId = await signedInUserId(a);

  // While `cut`, the server is unreachable from this page: the sign-out POST never answers, /api/me fails and the
  // sync socket is closed as soon as it opens. Otherwise everything passes through.
  let cut = false;
  await a.route('**/api/auth/signout', async (route) => {
    if (!cut) return route.continue();
    // Never answered: the page gives up after 10 s.
  });
  await a.route('**/api/me', (route) => (cut ? route.abort() : route.continue()));
  await a.routeWebSocket(/\/api\/w\/[^/]+\/sync$/, (ws) => {
    if (cut) void ws.close();
    else ws.connectToServer();
  });
  const signOutButton = a.getByRole('button', { name: 'Sign out' });

  async function signOutUnreachable() {
    cut = true;
    await signOutButton.click();
    await expect(a.getByRole('button', { name: 'Signing out…' })).toBeDisabled();
    expect(await signOutMark(a)).toBe(userId); // remembered before the request goes out
    await expect(signOutButton).toBeEnabled({ timeout: 20_000 }); // 10 s timeout, then /api/me fails at once
    await expect(a.getByRole('alert').filter({ hasText: COULD_NOT_SIGN_OUT })).toBeVisible();
    await expect(a).toHaveURL(/\/w\/[^/]+/);
    await expect(connection(a)).toHaveText('Offline');
    expect(await signOutMark(a)).toBe(userId); // unknown outcome: the mark stays
    expect(await slateDatabases(a)).toBe(1);
  }

  // 1. Unknown outcome, then the server is back and the session is still valid: syncing resumes and the mark clears.
  await signOutUnreachable();
  await shot(a, 'fm105-unreachable-toast');
  cut = false;
  await expect(connection(a)).toHaveText('Online', { timeout: 15_000 });
  expect(await signOutMark(a)).toBeNull();
  expect(await slateDatabases(a)).toBe(1);

  // 2. Unknown outcome again, and this time the session is ended elsewhere while the page can't reach the server.
  await signOutUnreachable();
  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await b.getByRole('link', { name: 'Settings' }).click();
  const sessions = b.getByRole('region', { name: 'Sessions' });
  const other = sessions.getByRole('listitem').filter({ hasNotText: 'This device' });
  await expect(other).toHaveCount(1);
  await other.getByRole('button', { name: /^Sign out .+, signed in / }).click();
  await b.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(sessions.getByRole('listitem')).toHaveCount(1);

  // The server is reachable again: the next connection finds the session ended and, with the mark set, wipes.
  cut = false;
  await expect(a).toHaveURL(/\/login$/, { timeout: 20_000 });
  await expect.poll(() => slateDatabases(a)).toBe(0);
  expect(await signOutMark(a)).toBeNull();
  await shot(a, 'fm105-ended-elsewhere-login');
});

test('FM-105: a sign-out left unresolved wipes local data at the next launch once the session is ended', async ({ browser }) => {
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  const { email } = await signUp(a);
  await expect(connection(a)).toHaveText('Online');
  const workspace = a.url();
  const userId = await signedInUserId(a);
  // A sign-out on this device that never learned whether it worked (its tab closed before the session was found ended).
  await a.evaluate((id) => localStorage.setItem('slate:signout-pending', id), userId);
  await a.close();

  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await b.getByRole('link', { name: 'Settings' }).click();
  const sessions = b.getByRole('region', { name: 'Sessions' });
  await sessions.getByRole('listitem').filter({ hasNotText: 'This device' }).getByRole('button', { name: /^Sign out .+, signed in / }).click();
  await b.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(sessions.getByRole('listitem')).toHaveCount(1);

  const again = await ctx.newPage();
  await again.goto(workspace);
  await expect(again).toHaveURL(/\/login$/);
  await expect.poll(() => slateDatabases(again)).toBe(0);
  expect(await signOutMark(again)).toBeNull();
  await shot(again, 'fm105-boot-wipe-login');
});
