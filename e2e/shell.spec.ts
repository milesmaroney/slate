import { createIssue, createProject, expect, issueRow, shot, signUp, test } from './helpers';

test('sidebar: nav links, open counts, g-shortcuts to placeholder routes, project tabs, trash restore, palette button', async ({ page }) => {
  const { slug } = await signUp(page);
  await createProject(page, 'Fleetdeck', 'FLEET');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  for (const t of ['Alpha', 'Bravo', 'Charlie', 'Delta']) await createIssue(page, t);

  // Delta → Done: no longer open. Rows read Charlie, Bravo, Alpha (Todo), then Delta (Done).
  await page.keyboard.press('j');
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('s');
  await page.getByRole('option', { name: 'Done' }).click();
  await expect(issueRow(page, 'Delta')).toHaveAttribute('data-group', 'Done');

  const nav = page.getByRole('navigation');
  for (const name of ['Inbox', 'My Issues', 'Insights', 'Trash', 'Settings']) await expect(nav.getByRole('link', { name, exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Everdrift 3', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Fleetdeck 0', exact: true })).toBeVisible();
  // The route in view is marked current.
  await expect(nav.getByRole('link', { name: 'Everdrift 3', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: 'Inbox', exact: true })).not.toHaveAttribute('aria-current', 'page');

  // Project header: name, key, a tab list with Issues selected, Display and New issue.
  const tabs = page.getByRole('tablist', { name: 'Project views' });
  await expect(tabs.getByRole('tab', { name: 'Issues' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: 'Display' })).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, '2a-11-shell', { settle: true });

  // Alpha → trash: trashed issues are not open either. Delta sits in Done, below Todo; one row up is Alpha.
  await page.keyboard.press('k');
  await expect(issueRow(page, 'Alpha')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('ControlOrMeta+Backspace');
  await expect(issueRow(page, 'Alpha')).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Everdrift 2', exact: true })).toBeVisible();

  // Hovering a nav item shows its shortcut.
  await nav.getByRole('link', { name: 'Inbox', exact: true }).hover();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toContainText('Inbox');
  // The keys come from the registry (the `g i` binding labelled Inbox), looked up when the tooltip opens.
  await expect(tooltip.locator('kbd')).toHaveText(['G', 'I']);
  await expect(tooltip).toContainText('then');
  await page.mouse.move(600, 600);

  // g i → Inbox, g m → My Issues.
  await page.locator('body').click({ position: { x: 900, y: 600 } });
  await page.keyboard.press('g');
  await page.keyboard.press('i');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/inbox$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  await expect(page.getByText("You're all caught up. Changes by agents and GitHub show up here.")).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Inbox', exact: true })).toHaveAttribute('aria-current', 'page');
  await shot(page, '2a-11-shell-inbox', { settle: true });
  await page.keyboard.press('g');
  await page.keyboard.press('m');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/my$`));
  await expect(page.getByRole('heading', { level: 1, name: 'My Issues' })).toBeVisible();

  // The palette's Go to items navigate to the same routes.
  await page.getByRole('button', { name: 'Search and commands' }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('trash');
  await palette.getByRole('option', { name: 'Trash' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/trash$`));

  // Trash lists the trashed issue; Restore brings it back.
  await expect(page.getByRole('heading', { level: 1, name: 'Trash' })).toBeVisible();
  const trashed = issueRow(page, 'Alpha');
  await expect(trashed).toContainText('EVERDRIFT-1');
  await expect(issueRow(page, 'Bravo')).toHaveCount(0);
  await shot(page, '2a-11-shell-trash', { settle: true });
  await trashed.getByRole('button', { name: 'Restore' }).click();
  await expect(trashed).toHaveCount(0);
  await expect(page.getByText('Trash is empty. Deleted issues stay here for 30 days.')).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Everdrift 3', exact: true })).toBeVisible();
  // The toast offers a way to the restored issue; on its page the sidebar still lights its project.
  await page.getByRole('alert').filter({ hasText: 'Restored EVERDRIFT-1' }).getByRole('button', { name: 'Open' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/EVERDRIFT-1$`));
  await expect(nav.getByRole('link', { name: 'Everdrift 3', exact: true })).toHaveAttribute('data-current', 'true');
  await nav.getByRole('link', { name: 'Everdrift 3', exact: true }).click();
  await expect(issueRow(page, 'Alpha')).toBeVisible();
});
