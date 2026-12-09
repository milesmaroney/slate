import { expect, test, connection, createIssue, createProject, editTitle, issueLink, signInWithLink, signUp } from './helpers';

test('FM-19: two tabs converge, and a closed tab’s unsent edit is delivered by the other tab exactly once', async ({ browser }) => {
  const ctx = await browser.newContext();
  const first = await ctx.newPage();
  const { email } = await signUp(first);
  await createProject(first, 'Seating', 'SEATING');
  await createIssue(first, 'Venue editor');
  const second = await ctx.newPage();
  await second.goto(first.url());
  await expect(issueLink(second, 'Venue editor')).toBeVisible();

  // Edits flow both ways between tabs.
  await issueLink(first, 'Venue editor').click();
  await editTitle(first, 'Venue editor v2');
  await expect(issueLink(second, 'Venue editor v2')).toBeVisible({ timeout: 1_000 });

  // Strand an edit in the first tab, then close it.
  await first.routeWebSocket(/\/sync$/, (ws) => ws.close());
  await first.evaluate(() => {
    dispatchEvent(new Event('offline'));
    dispatchEvent(new Event('online'));
  });
  await expect(connection(first)).not.toHaveText('Online');
  await editTitle(first, 'Venue editor from a closed tab');
  await first.waitForTimeout(500); // let IndexedDB commit the queued edit
  await first.close();

  await expect(issueLink(second, 'Venue editor from a closed tab')).toBeVisible({ timeout: 15_000 });
  await expect(second.getByRole('row', { name: /SEATING-/ })).toHaveCount(1);

  // The server, not just the second tab, has the edit: a fresh browser sees it, and still only one issue.
  const observer = await (await browser.newContext()).newPage();
  await signInWithLink(observer, email);
  await observer.getByRole('link', { name: 'Seating' }).first().click();
  await expect(issueLink(observer, 'Venue editor from a closed tab')).toBeVisible({ timeout: 10_000 });
  await expect(observer.getByRole('row', { name: /SEATING-/ })).toHaveCount(1);
});
