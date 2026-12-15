import { devices, type Page } from '@playwright/test';
import { connection, createIssue, createProject, editorsReady, expect, issueLink, issueRow, setProperty, shot, signUp, test } from './helpers';

// iPhone-sized screen on Chromium (the virtual authenticator needs CDP): 375 x 812 points, touch, mobile viewport.
test.use({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: devices['iPhone 13'].userAgent });

test('on a phone-width screen: create a project and an issue, read its whole title, change its status', async ({ page }) => {
  const { slug } = await signUp(page);

  // The compact top bar carries the connection and sign-out; projects live behind the menu.
  await expect(connection(page)).toHaveText('Online');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeInViewport();
  await expect(page.getByRole('button', { name: 'New project' })).toBeHidden();
  await page.getByRole('button', { name: 'Menu' }).click();
  await createProject(page, 'Everdrift', 'EVER');
  await expect(page.getByRole('link', { name: 'Everdrift' })).toBeHidden(); // the drawer closed behind the dialog

  const title = 'Fix sync on iPhone Safari';
  await createIssue(page, title);
  const titleText = issueLink(page, title).getByText(title, { exact: true });
  await expect(titleText).toBeInViewport({ ratio: 1 });
  expect(await titleText.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientWidth > 0)).toBe(true); // not truncated
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375); // no sideways scroll
  await shot(page, '08-mobile-issues');

  await issueLink(page, title).click();
  // Below md the properties are a chip row under the title, in view without scrolling.
  await expect(page.getByRole('button', { name: /^Status:/ })).toBeInViewport();
  await setProperty(page, 'Status', 'In Progress');
  await expect(page.getByRole('button', { name: 'Status: In Progress', exact: true })).toBeInViewport();

  // The change reached the server, not just this phone's replica.
  await expect
    .poll(async () => {
      const snap = (await (await page.request.get(`/api/w/${slug}/snapshot`)).json()) as {
        rows: { issues: { title: string; statusId: string }[]; statuses: { id: string; name: string }[] };
      };
      const issue = snap.rows.issues.find((i) => i.title === title);
      return snap.rows.statuses.find((s) => s.id === issue?.statusId)?.name;
    })
    .toBe('In Progress');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await shot(page, '08-mobile');

  // A bad project link points at the menu, since there is no sidebar on a phone (SLATE-28).
  await page.goto(`/w/${slug}/p/NOPE`);
  const notFound = page.getByRole('heading', { name: 'Project not found' });
  await expect(notFound).toBeVisible();
  await expect(notFound.locator('+ div')).toHaveText('Check the link, or pick a project from the menu.', { useInnerText: true });
  await shot(page, '08-mobile-project-not-found');
});

test('on a phone: list rows open the issue, the board shows a column per screen and scrolls sideways, the menu lists every place', async ({ page }) => {
  await signUp(page);
  await expect(connection(page)).toHaveText('Online');
  await page.getByRole('button', { name: 'Menu' }).click();
  await createProject(page, 'Everdrift', 'EVER');
  for (const t of ['Alpha', 'Bravo', 'Charlie']) await createIssue(page, t);

  // List: one row per issue; tapping a row's link opens the issue page.
  await expect(page.getByRole('row')).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expect(page.getByRole('tablist', { name: 'Project views' }).getByRole('tab', { name: 'Issues' })).toHaveAttribute('aria-selected', 'true');
  await shot(page, '2a-12-phone-list', { settle: true });
  await issueLink(page, 'Bravo').tap();
  await expect(page).toHaveURL(/\/i\/EVER-2$/);
  await page.goBack();
  await expect(issueRow(page, 'Bravo')).toBeVisible();

  // Board: each column is about a screen wide, and the board scrolls sideways (the page itself does not).
  await page.getByRole('button', { name: 'Display' }).tap();
  await page.getByRole('menuitemradio', { name: 'Board' }).tap();
  const board = page.getByRole('region', { name: 'Board' });
  await expect(board.getByRole('list', { name: 'Todo' })).toBeVisible();
  const { scrollWidth, clientWidth, column } = await board.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    column: el.firstElementChild!.getBoundingClientRect().width,
  }));
  expect(scrollWidth).toBeGreaterThan(clientWidth);
  expect(column).toBeGreaterThan(clientWidth * 0.75);
  expect(column).toBeLessThanOrEqual(clientWidth);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await shot(page, '2a-13-phone-board', { settle: true });

  // The top bar's controls have 44 px hit areas.
  for (const name of ['Menu', 'Search and commands', 'Sign out']) {
    const box = (await page.getByRole('button', { name }).boundingBox())!;
    expect(Math.round(Math.min(box.width, box.height)), name).toBeGreaterThanOrEqual(44);
  }

  // The palette has a tap target in the top bar.
  await page.getByRole('button', { name: 'Search and commands' }).tap();
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

  // The menu drawer lists the workspace places and the projects.
  await page.getByRole('button', { name: 'Menu' }).tap();
  const drawer = page.getByRole('navigation', { name: 'Workspace' });
  for (const name of ['Inbox', 'My Issues', 'Insights', 'Trash', 'Settings']) await expect(drawer.getByRole('link', { name, exact: true })).toBeVisible();
  await expect(drawer.getByRole('link', { name: 'Everdrift 3', exact: true })).toBeVisible();
  // Touch targets in the drawer are at least 44 px tall.
  for (const el of [drawer.getByRole('link', { name: 'Inbox', exact: true }), drawer.getByRole('button', { name: 'New project' })]) {
    expect(Math.round((await el.boundingBox())!.height)).toBeGreaterThanOrEqual(44);
  }
  await shot(page, '2a-14-phone-drawer', { settle: true });
  await drawer.getByRole('link', { name: 'Inbox', exact: true }).tap();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
});

/** A one-finger swipe through Chromium's touch input (it fires pointer events and scrolls like a real finger). */
async function swipe(page: Page, from: [number, number], to: [number, number], steps = 10): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] });
  for (let i = 1; i <= steps; i++) {
    const x = from[0] + ((to[0] - from[0]) * i) / steps;
    const y = from[1] + ((to[1] - from[1]) * i) / steps;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/**
 * Neither the document nor `<main>` (the page's own scroller) scrolls sideways. Inner scrollers such as the board's
 * columns are their own overflow containers, so they don't count.
 */
async function noSidewaysScroll(page: Page, where: string): Promise<void> {
  const m = await page.evaluate(() => {
    const main = document.querySelector('main')!;
    return { doc: document.scrollingElement!.scrollWidth, innerWidth, main: main.scrollWidth, mainClient: main.clientWidth };
  });
  expect(m.doc, `${where}: the document scrolls sideways`).toBeLessThanOrEqual(m.innerWidth);
  expect(m.main, `${where}: <main> scrolls sideways`).toBeLessThanOrEqual(m.mainClient);
}

const focusInside = (drawer: ReturnType<Page['getByRole']>) => drawer.evaluate((el) => el.contains(document.activeElement));

test('phone drawer: the menu button and a left-edge swipe open it; it traps focus; Escape, a swipe and navigation close it', async ({ page }) => {
  await signUp(page);
  await expect(connection(page)).toHaveText('Online');
  await page.getByRole('button', { name: 'Menu' }).tap();
  await createProject(page, 'Everdrift', 'EVER');
  const menuButton = page.getByRole('button', { name: 'Menu' });
  const drawer = page.getByRole('dialog', { name: 'Menu' });
  const nav = drawer.getByRole('navigation', { name: 'Workspace' });

  // Menu button: a modal drawer that keeps focus inside it, in both directions.
  await menuButton.tap();
  await expect(nav).toBeVisible();
  expect(await focusInside(drawer)).toBe(true);
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press('Tab');
    expect(await focusInside(drawer), `Tab ${i + 1}`).toBe(true);
  }
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Shift+Tab');
    expect(await focusInside(drawer), `Shift+Tab ${i + 1}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(menuButton).toBeFocused();

  // A swipe in from the left edge opens it.
  await swipe(page, [4, 420], [220, 430]);
  await expect(nav).toBeVisible();
  await expect(drawer).toBeInViewport({ ratio: 1 });
  await shot(page, '2d-05-phone-drawer', { settle: true });

  // A swipe to the left on the drawer closes it.
  await swipe(page, [240, 420], [30, 425]);
  await expect(drawer).toHaveCount(0);

  // A short sideways drag on the drawer snaps back instead.
  await swipe(page, [4, 420], [220, 430]);
  await expect(nav).toBeVisible();
  await swipe(page, [240, 420], [225, 420], 3);
  await expect(drawer).toBeVisible();
  await expect.poll(() => drawer.evaluate((el) => Math.round(el.getBoundingClientRect().left))).toBe(0);

  // Navigating from it closes it.
  await nav.getByRole('link', { name: 'Settings', exact: true }).tap();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();

  // Widening past md with the drawer open closes it: no invisible modal left blocking clicks and shortcuts.
  await menuButton.tap();
  await expect(nav).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 812 });
  await expect(drawer).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).pointerEvents)).not.toBe('none');
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Inbox', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  await page.keyboard.press('g');
  await page.keyboard.press('m');
  await expect(page.getByRole('heading', { level: 1, name: 'My Issues' })).toBeVisible();
});

test('phone issue page: an action bar with Status, Priority, Labels and More opens bottom sheets above the keyboard', async ({ page }) => {
  const { slug } = await signUp(page);
  await expect(connection(page)).toHaveText('Online');
  await page.getByRole('button', { name: 'Menu' }).tap();
  await createProject(page, 'Everdrift', 'EVER');
  await createIssue(page, 'Tidy the phone sheets');
  await issueLink(page, 'Tidy the phone sheets').tap();
  await expect(page).toHaveURL(/\/i\/EVER-1$/);
  await editorsReady(page);

  // The bar sits at the bottom of the screen; each control is at least 44 px; nothing scrolls sideways.
  const bar = page.getByRole('toolbar', { name: 'Issue actions' });
  await expect(bar).toBeInViewport({ ratio: 1 });
  const barBox = (await bar.boundingBox())!;
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(812);
  expect(barBox.y + barBox.height).toBeGreaterThan(800);
  for (const name of ['Status', 'Priority', 'Labels', 'More actions']) {
    const box = (await bar.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(Math.round(Math.min(box.width, box.height)), name).toBeGreaterThanOrEqual(44);
  }
  await noSidewaysScroll(page, 'issue');
  // Scrolled to the end, the last content (the comment box) is above the bar, not under it.
  await page.locator('main').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const composer = (await page.getByRole('textbox', { name: 'Add a comment' }).boundingBox())!;
  expect(composer.y + composer.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
  await page.locator('main').evaluate((el) => el.scrollTo(0, 0));
  await shot(page, '2d-07-phone-issue', { settle: true });

  // Status: a bottom sheet with the list in view (no keyboard: the search field isn't focused); a pick applies and closes.
  await bar.getByRole('button', { name: 'Status', exact: true }).tap();
  const statusSheet = page.getByRole('dialog', { name: 'Set status' });
  await expect(statusSheet).toBeVisible();
  await expect(statusSheet.getByRole('option', { name: /^In Progress/ })).toBeInViewport();
  await expect(page.getByPlaceholder('Set status…')).not.toBeFocused();
  await expect.poll(async () => {
    const b = (await statusSheet.boundingBox())!;
    return [Math.round(b.x), Math.round(b.width), Math.round(b.y + b.height)];
  }).toEqual([0, 375, 812]);
  expect((await statusSheet.boundingBox())!.height).toBeLessThanOrEqual(812 * 0.85 + 1);
  await shot(page, '2d-06-phone-sheet', { settle: true });
  await statusSheet.getByRole('option', { name: /^In Progress/ }).tap();
  await expect(statusSheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Status: In Progress', exact: true })).toBeVisible();

  // A swipe down on the sheet's header closes it, without picking anything.
  await bar.getByRole('button', { name: 'Priority', exact: true }).tap();
  const prioritySheet = page.getByRole('dialog', { name: 'Set priority' });
  await expect(prioritySheet).toBeVisible();
  await expect.poll(async () => Math.round((await prioritySheet.boundingBox())!.y + (await prioritySheet.boundingBox())!.height)).toBe(812);
  const header = (await prioritySheet.getByRole('heading', { name: 'Set priority' }).boundingBox())!;
  await swipe(page, [header.x + 40, header.y + header.height / 2], [header.x + 45, header.y + 260]);
  await expect(prioritySheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Priority: No priority', exact: true })).toBeVisible();

  // Labels: the search field takes focus (the keyboard comes up), and the sheet rides above the keyboard.
  await bar.getByRole('button', { name: 'Labels', exact: true }).tap();
  const labelSheet = page.getByRole('dialog', { name: 'Add labels' });
  await expect(labelSheet).toBeVisible();
  await expect(page.getByPlaceholder('Add labels…')).toBeFocused();
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, 'height', { configurable: true, get: () => 420 });
    vv.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => {
    const b = (await labelSheet.boundingBox())!;
    return b.y + b.height;
  }).toBeLessThanOrEqual(420);
  expect((await labelSheet.boundingBox())!.y).toBeGreaterThanOrEqual(0);
  await page.keyboard.type('phone');
  await labelSheet.getByRole('option', { name: 'Create label "phone"' }).tap();
  await expect(labelSheet).toBeVisible(); // labels pick several
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    delete (vv as unknown as Record<string, unknown>).height;
    vv.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => {
    const b = (await labelSheet.boundingBox())!;
    return Math.round(b.y + b.height);
  }).toBe(812);
  await page.keyboard.press('Escape');
  await expect(labelSheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Labels: phone', exact: true })).toBeVisible();

  // More: the rest of the properties and the issue actions, as a sheet; its pickers open as sheets too.
  await bar.getByRole('button', { name: 'More actions', exact: true }).tap();
  const more = page.getByRole('dialog', { name: 'More actions' });
  await expect(more).toBeVisible();
  await expect.poll(async () => {
    const b = (await more.boundingBox())!;
    return Math.round(b.y + b.height);
  }).toBe(812);
  for (const name of ['Type', 'Estimate', 'Due date', 'Assignee', 'Milestone', 'Parent', 'Move to project…', 'Copy ID', 'Copy branch name', 'Copy link', 'Delete']) {
    const item = more.getByRole('button', { name, exact: true });
    await expect(item).toBeVisible();
    expect(Math.round((await item.boundingBox())!.height), name).toBeGreaterThanOrEqual(44);
  }
  await more.getByRole('button', { name: 'Type', exact: true }).tap();
  await expect(more).toHaveCount(0);
  const typeSheet = page.getByRole('dialog', { name: 'Set type' });
  await typeSheet.getByRole('option', { name: /^Bug/ }).tap();
  await expect(typeSheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Type: Bug', exact: true })).toBeVisible();

  // Delete follows the usual flow: the toast with Undo, and back to the project's issues.
  await bar.getByRole('button', { name: 'More actions', exact: true }).tap();
  await more.getByRole('button', { name: 'Delete', exact: true }).tap();
  await expect(page.getByText('Moved EVER-1 to the trash')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EVER$`));
  await expect(bar).toHaveCount(0);
});

test('phone board: one column per screen, snapping, with position dots; no page scrolls sideways', async ({ page }) => {
  await signUp(page);
  await expect(connection(page)).toHaveText('Online');
  await page.getByRole('button', { name: 'Menu' }).tap();
  await createProject(page, 'Everdrift', 'EVER');
  for (const t of ['Alpha', 'Bravo']) await createIssue(page, t);
  await noSidewaysScroll(page, 'list');

  await page.getByRole('button', { name: 'Display' }).tap();
  await page.getByRole('menuitemradio', { name: 'Board' }).tap();
  await page.keyboard.press('Escape');
  const board = page.getByRole('region', { name: 'Board' });
  await expect(board.getByRole('list', { name: 'Backlog' })).toBeVisible();
  const layout = await board.evaluate((el) => ({
    snap: getComputedStyle(el).scrollSnapType,
    column: el.firstElementChild!.getBoundingClientRect().width / innerWidth,
  }));
  expect(layout.snap).toBe('x mandatory');
  expect(layout.column).toBeGreaterThanOrEqual(0.85);
  expect(layout.column).toBeLessThanOrEqual(1);

  // Dots show which column is in view; a swipe that starts away from the edge scrolls the board one column.
  const dots = page.getByRole('group', { name: 'Board columns' });
  await expect(dots.getByRole('button', { name: 'Backlog' })).toHaveAttribute('aria-current', 'true');
  await swipe(page, [300, 400], [120, 400]);
  await expect(dots.getByRole('button', { name: 'Todo' })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('dialog', { name: 'Menu' })).toHaveCount(0); // not the drawer's edge swipe
  await expect.poll(() => board.evaluate((el) => {
    const second = el.children[1].getBoundingClientRect();
    return Math.round(second.left - el.getBoundingClientRect().left);
  })).toBe(16);
  await dots.getByRole('button', { name: 'Done' }).tap();
  await expect(dots.getByRole('button', { name: 'Done' })).toHaveAttribute('aria-current', 'true');
  await expect(board.getByRole('list', { name: 'Done' })).toBeInViewport({ ratio: 0.9 });
  for (const name of ['Backlog', 'Done']) {
    const box = (await dots.getByRole('button', { name }).boundingBox())!;
    expect(Math.round(box.height), name).toBeGreaterThanOrEqual(44);
  }
  await noSidewaysScroll(page, 'board');
  await dots.getByRole('button', { name: 'Backlog' }).tap();
  await expect(dots.getByRole('button', { name: 'Backlog' })).toHaveAttribute('aria-current', 'true');
  await shot(page, '2d-08-phone-board', { settle: true });

  // A saved view, the project's settings and a milestone page don't scroll sideways either.
  await page.getByRole('button', { name: 'Save view', exact: true }).tap();
  const save = page.getByRole('dialog', { name: 'Save view' });
  await save.getByLabel('Name').fill('Phone board');
  await save.getByRole('button', { name: 'Save view' }).tap();
  await expect(page).toHaveURL(/\/v\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('region', { name: 'Board' })).toBeVisible();
  await noSidewaysScroll(page, 'view');
  await page.getByRole('button', { name: 'Menu' }).tap();
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: /^Everdrift/ }).tap();
  const tabs = page.getByRole('tablist', { name: 'Project views' });
  await tabs.getByRole('tab', { name: 'Settings', exact: true }).tap();
  await expect(tabs.getByRole('tab', { name: 'Settings', exact: true })).toHaveAttribute('aria-selected', 'true');
  await noSidewaysScroll(page, 'project settings');
  await tabs.getByRole('tab', { name: 'Milestones', exact: true }).tap();
  await page.getByRole('button', { name: 'Create a milestone' }).tap();
  const milestone = page.getByRole('dialog', { name: 'New milestone' });
  await milestone.getByLabel('Name').fill('Phone beta');
  await milestone.getByRole('button', { name: 'Create milestone' }).tap();
  await expect(milestone).toHaveCount(0);
  await noSidewaysScroll(page, 'milestones');
  await page.getByRole('article', { name: 'Phone beta', exact: true }).getByRole('link', { name: 'Phone beta' }).tap();
  await expect(page.getByLabel('Milestone name')).toHaveValue('Phone beta');
  await noSidewaysScroll(page, 'milestone page');

  for (const [name, heading] of [['Inbox', 'Inbox'], ['My Issues', 'My Issues'], ['Insights', 'Insights'], ['Trash', 'Trash'], ['Settings', 'Settings']] as const) {
    await page.getByRole('button', { name: 'Menu' }).tap();
    await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name, exact: true }).tap();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await noSidewaysScroll(page, name);
  }
});

test('multi-select is desktop only: a selection made wide leaves no bar on a phone, and x selects nothing there', async ({ page }) => {
  await signUp(page);
  await expect(connection(page)).toHaveText('Online');
  await page.getByRole('button', { name: 'Menu' }).tap();
  await createProject(page, 'Everdrift', 'EVER');
  for (const t of ['Alpha', 'Bravo']) await createIssue(page, t);

  await page.setViewportSize({ width: 1024, height: 812 });
  await issueRow(page, 'Alpha').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toBeVisible();
  await expect(issueRow(page, 'Alpha')).toHaveAttribute('aria-selected', 'true');

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toHaveCount(0);
  await expect(issueRow(page, 'Alpha')).toHaveAttribute('aria-selected', 'false');
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toHaveCount(0);
  await expect(page.locator('[role="row"][aria-selected="true"]')).toHaveCount(0);

  // Back at desktop width the old selection doesn't come back.
  await page.setViewportSize({ width: 1024, height: 812 });
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toHaveCount(0);
});

test('phone filter sheets for short fields keep the keyboard down: the list takes focus, from the Filter menu and from a chip', async ({ page }) => {
  await signUp(page);
  await expect(connection(page)).toHaveText('Online');
  await page.getByRole('button', { name: 'Menu' }).tap();
  await createProject(page, 'Everdrift', 'EVER');
  await createIssue(page, 'Alpha');

  // Filter → Priority: the values are in view and the search field is not focused (no keyboard).
  await page.getByRole('button', { name: 'Filter', exact: true }).tap();
  const sheet = page.getByRole('dialog', { name: 'Filter' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('option', { name: 'Priority', exact: true }).tap();
  await expect(sheet.getByRole('option', { name: /^Urgent/ })).toBeInViewport();
  await expect(page.getByPlaceholder('Priority…')).not.toBeFocused();
  await expect(sheet.locator('[cmdk-root]')).toBeFocused();
  await sheet.getByRole('option', { name: /^High/ }).tap();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // The chip reopens it the same way.
  await page.getByRole('group', { name: 'Filters' }).getByRole('button', { name: /^Priority/ }).tap();
  const chipSheet = page.getByRole('dialog', { name: 'Filter: Priority' });
  await expect(chipSheet).toBeVisible();
  await expect(page.getByPlaceholder('Priority…')).not.toBeFocused();
  await expect(chipSheet.locator('[cmdk-root]')).toBeFocused();
  await page.keyboard.press('Escape');

  // Status and Creator too.
  for (const field of ['Status', 'Creator']) {
    await page.getByRole('button', { name: 'Filter', exact: true }).tap();
    await sheet.getByRole('option', { name: field, exact: true }).tap();
    await expect(page.getByPlaceholder(`${field}…`)).toBeVisible();
    await expect(page.getByPlaceholder(`${field}…`)).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  }
});
