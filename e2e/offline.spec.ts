import type { BrowserContext, Page } from '@playwright/test';
import { expect, test, connection, createIssue, createProject, editTitle, issueLink, issueRow, shot, signInWithLink, signUp } from './helpers';

async function twoBrowsers(browser: import('@playwright/test').Browser) {
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const { email } = await signUp(a);
  await createProject(a, 'Fleetdeck', 'FLEETDECK');
  await createIssue(a, 'Tray menu');
  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await expect(issueLink(b, 'Tray menu')).toBeVisible();
  return { ctxA, a, b };
}

async function goOffline(ctx: BrowserContext, page: Page) {
  await ctx.setOffline(true);
  await expect(connection(page)).toHaveText(/Offline/);
}

test('edits made offline appear elsewhere after reconnecting', async ({ browser }) => {
  const { ctxA, a, b } = await twoBrowsers(browser);
  await goOffline(ctxA, a);
  await issueLink(a, 'Tray menu').click();
  await editTitle(a, 'Tray menu, edited offline');
  await a.getByRole('link', { name: 'Fleetdeck' }).first().click();
  await createIssue(a, 'Created offline');
  await expect(issueRow(a, 'Created offline')).toContainText('FLEETDECK-?'); // FM-20
  await shot(a, '07-offline');

  await b.waitForTimeout(1_500);
  await expect(issueLink(b, 'edited offline')).toHaveCount(0);

  await ctxA.setOffline(false);
  await expect(issueLink(b, 'Tray menu, edited offline')).toBeVisible({ timeout: 10_000 });
  await expect(issueRow(b, 'Created offline')).toContainText('FLEETDECK-2');
  await expect(issueRow(a, 'Created offline')).toContainText('FLEETDECK-2');
  await expect(connection(a)).toHaveText('Online');
});

test('FM-18: unsent edits survive a reload while the server is unreachable (review focus 5)', async ({ browser }) => {
  const { a, b } = await twoBrowsers(browser);
  let blocked = true;
  await a.routeWebSocket(/\/sync$/, (ws) => {
    if (blocked) ws.close();
    else ws.connectToServer();
  });
  // Force a reconnect so the route takes effect.
  await a.evaluate(() => {
    dispatchEvent(new Event('offline'));
    dispatchEvent(new Event('online'));
  });
  await expect(connection(a)).not.toHaveText('Online');

  await issueLink(a, 'Tray menu').click();
  await editTitle(a, 'Survives a reload');
  await a.waitForTimeout(500); // let IndexedDB commit the queued edit
  await a.reload();
  await expect(a.getByLabel('Title')).toHaveValue('Survives a reload', { timeout: 10_000 });
  await b.waitForTimeout(1_500); // a late send would have reached b by now
  await expect(issueLink(b, 'Survives a reload')).toHaveCount(0);

  blocked = false;
  await a.evaluate(() => dispatchEvent(new Event('online')));
  await expect(issueLink(b, 'Survives a reload')).toBeVisible({ timeout: 10_000 });
});
