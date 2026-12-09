import { expect, test, createIssue, createProject, editTitle, issueLink, shot, signInWithLink, signUp } from './helpers';

test('an edit in one browser appears in another within a second, both ways', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const { email } = await signUp(a);
  await createProject(a, 'Fleetdeck', 'FLEETDECK');
  await createIssue(a, 'Tauri polish');

  const b = await (await browser.newContext()).newPage();
  await signInWithLink(b, email);
  await expect(issueLink(b, 'Tauri polish')).toBeVisible();

  await issueLink(a, 'Tauri polish').click();
  await editTitle(a, 'Tauri 2 polish');
  await expect(issueLink(b, 'Tauri 2 polish')).toBeVisible({ timeout: 1_000 });

  await createIssue(b, 'Menu bar icon');
  await a.goBack();
  await expect(issueLink(a, 'Menu bar icon')).toBeVisible({ timeout: 1_000 });
  await shot(a, '06-live-sync-a');
  await shot(b, '06-live-sync-b');
});
