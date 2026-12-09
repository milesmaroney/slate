import type { Page } from '@playwright/test';
import { connection, createTokenInUi, expect, mcpClient, shot, shotElement, signUp, test, tool } from './helpers';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { completedThisWeek, controlled, dayKey, dayLabel, daysAgo, forgetActivity, mutateAt, savedActivityFetchedAt, savedActivityHours, seedOrbit } from './fixtures/history';

const board = (page: Page) => page.getByRole('region', { name: 'Project health', exact: true });
const card = (page: Page, name: string) => board(page).getByRole('article', { name, exact: true });

test('workspace Insights: the sidebar entry, the project health board, throughput across projects, and the palette', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  // A project with nothing in it, made 30 days ago so its creation is outside the sparkline's 14 days.
  await mutateAt(page, slug, [{ at: daysAgo(30), mutation: { name: 'project.create', args: { id: newId(), name: 'Empty', key: 'EMPTY', statusIds: DEFAULT_STATUSES.map(() => newId()) } } }]);
  await page.goto(`/w/${slug}/inbox`);

  // Insights sits between My Issues and the Views and projects below them.
  const nav = page.getByRole('navigation', { name: 'Workspace' });
  const insights = nav.getByRole('link', { name: 'Insights', exact: true });
  const my = (await nav.getByRole('link', { name: 'My Issues', exact: true }).boundingBox())!;
  const at = (await insights.boundingBox())!;
  const projects = (await nav.getByText('Projects', { exact: true }).boundingBox())!;
  expect(at.y).toBeGreaterThan(my.y);
  expect(at.y).toBeLessThan(projects.y);
  await insights.click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/insights$`));
  await expect(insights).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1, name: 'Insights' })).toBeVisible();

  // One card per project, in sidebar order.
  await expect(board(page).getByRole('article')).toHaveCount(3);
  await expect(board(page).getByRole('article').nth(0)).toHaveAccessibleName('Orbit');
  await expect(board(page).getByRole('article').nth(1)).toHaveAccessibleName('Quiet');
  await expect(board(page).getByRole('article').nth(2)).toHaveAccessibleName('Empty');

  // Orbit works toward Gamma (target in 5 days, before Beta's 45): 1 of 16 done, forecast Off track.
  const orbit = card(page, 'Orbit');
  await expect(orbit.getByText('Gamma', { exact: true })).toBeVisible();
  await expect(orbit.getByRole('progressbar', { name: 'Gamma progress' })).toHaveAttribute('aria-valuetext', '6% done');
  await expect(orbit.getByText(/^1 \/ 16 done/)).toBeVisible();
  await expect(orbit.getByText('Off track', { exact: true })).toBeVisible();
  await expect(orbit.getByText('24 open', { exact: true })).toBeVisible();
  await expect(orbit.getByText('1 blocked', { exact: true })).toBeVisible();
  // The sparkline waits for activity, then draws the last 14 days (37 changes: see seedOrbit).
  await expect(orbit.locator('[data-sparkline]')).toHaveAttribute('data-total', '37');

  // Quiet's only milestone has no target date but open work: it is the active one.
  const quiet = card(page, 'Quiet');
  await expect(quiet.getByText('Someday', { exact: true })).toBeVisible();
  await expect(quiet.getByText('2 open', { exact: true })).toBeVisible();
  await expect(quiet.getByText('0 blocked', { exact: true })).toBeVisible();
  await expect(quiet.locator('[data-sparkline]')).toHaveAttribute('data-total', '1');

  // A project with no milestones, no issues and no recent activity: a sensible card, not an error.
  const empty = card(page, 'Empty');
  await expect(empty.getByText('No active milestone', { exact: true })).toBeVisible();
  await expect(empty.getByRole('progressbar')).toHaveCount(0);
  await expect(empty.getByText('0 open', { exact: true })).toBeVisible();
  await expect(empty.getByText('0 blocked', { exact: true })).toBeVisible();
  await expect(empty.locator('[data-sparkline]')).toHaveAttribute('data-total', '0');
  await expect(empty.locator('[data-sparkline] line')).toHaveCount(1); // the dashed baseline, no trend line
  await expect(empty.locator('[data-sparkline] [data-series="line"]')).toHaveCount(0);

  // The span label is decorative: the counts read alone.
  await expect(orbit.getByText('14 days', { exact: true })).toHaveAttribute('aria-hidden', 'true');
  // At 1280 px, three cards a row: the forecast badge stays beside the milestone, not under its counts.
  const gammaName = (await orbit.getByText('Gamma', { exact: true }).boundingBox())!;
  const badge = (await orbit.getByText('Off track', { exact: true }).boundingBox())!;
  expect(badge.x).toBeGreaterThan(gammaName.x + gammaName.width);
  expect(Math.abs(badge.y + badge.height / 2 - (gammaName.y + gammaName.height))).toBeLessThan(16);

  // Throughput across projects: Orbit 25 + Quiet 1, stacked by project. "This week" depends on the weekday.
  const thisWeek = await completedThisWeek(page, slug, null);
  const throughput = page.getByRole('figure', { name: /Weekly throughput — Workspace/ });
  await expect(throughput).toHaveAttribute('aria-label', `Weekly throughput — Workspace. 26 issues done in 12 weeks, ${thisWeek} this week.`);
  await expect(throughput.locator('[data-week]')).toHaveCount(12);
  await expect(throughput.locator(`[data-series="${f.orbit.id}"]`).first()).toBeAttached();
  await expect(throughput.locator(`[data-series="${f.quiet.id}"]`)).toHaveCount(1);
  await expect(throughput.getByText('Orbit', { exact: true })).toBeVisible();
  await expect(throughput.getByText('Quiet', { exact: true })).toBeVisible();
  // The page scrolls inside its own container: a tall viewport gets every card into the screenshot.
  await page.setViewportSize({ width: 1280, height: 1320 });
  await page.mouse.move(0, 0);
  await shot(page, 'insights-workspace-health-throughput');
  await page.setViewportSize({ width: 1280, height: 720 });

  // The badge's summary (its title, which the card's link covers) is in the card's text for screen readers: the same
  // words as the milestone page's forecast.
  await page.goto(`/w/${slug}/p/ORBIT/m/${f.gamma}`);
  const forecast = (await page.getByTestId('forecast-summary').textContent())!;
  expect(forecast).toMatch(/^Off track · ./);
  await page.goBack();
  await expect(orbit.getByTestId('health-forecast')).toHaveText(forecast.replace(/^Off track · /, ''));
  await expect(orbit.getByTestId('health-forecast')).toHaveClass(/sr-only/);

  // A card opens its project, wherever it is clicked.
  await orbit.click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/ORBIT$`));

  // The palette goes there from anywhere (here beside the project's own "Go to Insights").
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('Insights');
  await palette.getByRole('option', { name: /^Insights\s*Workspace$/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/insights$`));
  await expect(board(page)).toBeVisible();
});

test('workspace Insights on a phone: one column of cards, no sideways scroll, Insights in the drawer', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  await seedOrbit(page, slug);
  await page.goto(`/w/${slug}/inbox`);
  await page.getByRole('button', { name: /^Menu/ }).click();
  const drawer = page.getByRole('navigation', { name: 'Workspace' });
  await drawer.getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/insights$`));
  await expect(card(page, 'Orbit').locator('[data-sparkline]')).toHaveAttribute('data-total', '37');
  const a = (await card(page, 'Orbit').boundingBox())!;
  const b = (await card(page, 'Quiet').boundingBox())!;
  expect(b.x).toBe(a.x);
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
  expect(a.x + a.width).toBeLessThanOrEqual(375);
  expect(await page.locator('main').evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 375, height: 1700 });
  await shot(page, 'insights-workspace-phone');
});

/** "Tue, Oct 3" for the local day `n` days ago, as the heatmap's readout writes it (longDay). */
async function longLabel(page: Page, n: number): Promise<string> {
  return page.evaluate((key) => {
    const [y, m, d] = key.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    const sameYear = y === new Date().getFullYear();
    return date.toLocaleDateString(undefined, sameYear ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }, dayKey(n));
}

test('workspace Insights: the roadmap opens a milestone; the heatmap colours each day by who made most of its changes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  // One change of the user's today, so today's cell has a colour (seedOrbit's last change is a day ago).
  await mutateAt(page, slug, [{ at: Date.now(), mutation: { name: 'comment.create', args: { id: newId(), issueId: f.blocked, body: 'Looking at this today.' } } }]);
  await page.goto(`/w/${slug}/insights`);

  // Roadmap: Beta and Gamma under Orbit; Quiet's Someday has no target date, so it is counted below instead.
  const roadmap = page.getByRole('figure', { name: /^Roadmap/ });
  await expect(roadmap).toHaveAttribute('aria-label', 'Roadmap. 2 milestones across 1 project.');
  await expect(roadmap.locator('[data-milestone]')).toHaveCount(2);
  const beta = roadmap.locator(`[data-milestone="${f.beta}"]`);
  const gamma = roadmap.locator(`[data-milestone="${f.gamma}"]`);
  // Beta runs from 40 days ago to 45 days ahead, Gamma from 20 days ago to 5 ahead (seedOrbit).
  // The project first (two projects may both have a Beta), "to" rather than an arrow a screen reader names.
  await expect(beta).toHaveAttribute('aria-label', `Orbit, Beta: ${await dayLabel(page, 40)} to ${await dayLabel(page, -45)}, 75% done, 8 open issues`);
  await expect(gamma).toHaveAttribute('aria-label', `Orbit, Gamma: ${await dayLabel(page, 20)} to ${await dayLabel(page, -5)}, 6% done, 15 open issues`);
  // The pointer's target is the bar and its name (inside it here) with 6 px around, not the empty rest of the row: a
  // click near the row's right end, past Gamma's target, opens nothing.
  const fig = (await roadmap.boundingBox())!;
  const span = (sel: string) => gamma.locator(sel).evaluate((r) => ({ x: Number(r.getAttribute('x')), width: Number(r.getAttribute('width')) }));
  const [barSpan, hitSpan] = [await span('[data-bar]'), await span('[data-hit]')];
  expect(hitSpan.x).toBeCloseTo(barSpan.x - 6, 6);
  expect(hitSpan.width).toBeCloseTo(barSpan.width + 12, 6);
  const gammaBar = (await gamma.locator('[data-bar]').boundingBox())!;
  const gammaHit = (await gamma.locator('[data-hit]').boundingBox())!;
  expect(fig.x + fig.width - 20).toBeGreaterThan(gammaHit.x + gammaHit.width);
  await page.mouse.click(fig.x + fig.width - 20, gammaBar.y + gammaBar.height / 2);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/insights$`));
  await expect(roadmap.locator(`[data-milestone="${f.someday}"]`)).toHaveCount(0);
  await expect(roadmap.getByText('1 milestone without a target date', { exact: true })).toBeVisible();
  await expect(roadmap.locator('[data-series="today"]')).toHaveCount(1);
  // One tab stop for the bars; the arrows move between them.
  await expect(roadmap.locator('[data-milestone][tabindex="0"]')).toHaveCount(1);

  // Heatmap: 36 weeks of 7 days, ending this week.
  const heat = page.getByRole('figure', { name: /^Activity/ });
  await expect(heat.locator('[data-date]')).toHaveCount(252);
  // An agent commented 4 times a day on days 2–6 ago; the most people changes on any of those days is 3 (seedOrbit).
  for (const n of [2, 3, 4, 5, 6]) await expect(heat.locator(`[data-date="${dayKey(n)}"]`)).toHaveAttribute('data-majority', 'automation');
  // Yesterday: Beta task 24 done, by the user alone. Today: the user's comment.
  await expect(heat.locator(`[data-date="${dayKey(1)}"]`)).toHaveAttribute('data-majority', 'people');
  const today = heat.locator(`[data-date="${dayKey(0)}"]`);
  await expect(today).toHaveAttribute('data-majority', 'people');
  await expect(today).not.toHaveAttribute('data-level', '0');
  await expect(today).toHaveAttribute('data-level', /^[1-4]$/);
  // The days after today in this week: drawn, without a level. How many depends on the weekday.
  const future = await page.evaluate(() => 6 - ((new Date().getDay() + 6) % 7));
  await expect(heat.locator('[data-future="true"]')).toHaveCount(future);
  await expect(heat.locator('[data-future="true"][data-level]')).toHaveCount(0);
  // 10 days ago only the agent changed anything. 80 days ago, before the projects existed, nothing: level 0, no majority.
  await expect(heat.locator(`[data-date="${dayKey(10)}"]`)).toHaveAttribute('data-majority', 'automation');
  await expect(heat.locator(`[data-date="${dayKey(80)}"]`)).toHaveAttribute('data-level', '0');
  await expect(heat.locator(`[data-date="${dayKey(80)}"][data-majority]`)).toHaveCount(0);

  // The summary: every change the server counted (the workspace is new, so all of it is in the window). The agent's
  // are seedOrbit's 20 comments and its one milestone removal.
  const counts = (await (await page.request.get(`/api/w/${slug}/activity-counts?since=0`)).json()) as { hours: { kind: string; count: number }[] };
  const total = counts.hours.reduce((n, h) => n + h.count, 0);
  const automation = counts.hours.filter((h) => h.kind === 'automation').reduce((n, h) => n + h.count, 0);
  expect(automation).toBe(21);
  await expect(heat).toHaveAttribute('aria-label', `Activity. ${total} changes in 36 weeks, ${total - automation} by people, ${automation} by agents and GitHub.`);

  // Keyboard: End is today, each Up a day earlier; the readout says who made the day's changes.
  await heat.focus();
  await page.keyboard.press('End');
  const readout = heat.getByTestId('heatmap-readout');
  await expect(readout).toHaveText(`${await longLabel(page, 0)}: 1 change, 0 by agents and GitHub`);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  // Day 2: Someday task 1 done by the user, 4 agent comments.
  await expect(readout).toHaveText(`${await longLabel(page, 2)}: 5 changes, 4 by agents and GitHub`);
  // Left is a week earlier, Down a day later: 2 → 9 → 16 → 15 days ago.
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  // 15 days ago: the three Late additions moved into Beta, and nothing else.
  await expect(readout).toHaveText(`${await longLabel(page, 15)}: 3 changes, 0 by agents and GitHub`);
  // Right is a week later (8 days ago), Up a day earlier: 10 days ago, only the agent's removal from Beta.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(readout).toHaveText(`${await longLabel(page, 10)}: 1 change, 1 by agents and GitHub`);

  // Roving focus: Beta (the earlier start) holds the tab stop; the arrows, Home and End move it; Enter opens the bar
  // that has it.
  await expect(beta).toHaveAttribute('tabindex', '0');
  await beta.focus();
  await page.keyboard.press('ArrowDown');
  await expect(gamma).toBeFocused();
  await expect(gamma).toHaveAttribute('tabindex', '0');
  await expect(beta).toHaveAttribute('tabindex', '-1');
  await page.keyboard.press('Home');
  await expect(beta).toBeFocused();
  await page.keyboard.press('End');
  await expect(gamma).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/ORBIT/m/${f.gamma}$`));
  await page.goBack();
  await page.getByRole('figure', { name: /^Roadmap/ }).locator(`[data-milestone="${f.beta}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/ORBIT/m/${f.beta}$`));
});

test('roadmap: a milestone wholly before or after the window is a readable stub at that edge (FM-92)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const projectId = newId();
  const past = newId();
  const future = newId();
  // The window is clamped to 90 days back and 180 ahead: one milestone ended 120 days ago (still open, so it shows) and
  // one starts in 200 days.
  await mutateAt(page, slug, [
    { at: daysAgo(160), mutation: { name: 'project.create', args: { id: projectId, name: 'Edge', key: 'EDGE', statusIds: DEFAULT_STATUSES.map(() => newId()) } } },
    { at: daysAgo(155), mutation: { name: 'milestone.create', args: { id: past, projectId, name: 'Long overdue', startDate: dayKey(150), targetDate: dayKey(120) } } },
    { at: daysAgo(155), mutation: { name: 'issue.create', args: { id: newId(), projectId, title: 'Still open', milestoneId: past } } },
    { at: daysAgo(1), mutation: { name: 'milestone.create', args: { id: future, projectId, name: 'Next year', startDate: dayKey(-200), targetDate: dayKey(-260) } } },
  ]);
  await page.goto(`/w/${slug}/insights`);
  const roadmap = page.getByRole('figure', { name: /^Roadmap/ });
  await expect(roadmap.locator('[data-milestone]')).toHaveCount(2);

  const inside = async (width: number) => {
    const fig = (await roadmap.boundingBox())!;
    for (const [id, name] of [[past, 'Long overdue'], [future, 'Next year']] as const) {
      const bar = (await roadmap.locator(`[data-milestone="${id}"] [data-bar]`).boundingBox())!;
      expect(bar.width, `${name} bar at ${width}`).toBeGreaterThanOrEqual(12);
      expect(bar.x, `${name} bar at ${width}`).toBeGreaterThanOrEqual(fig.x);
      expect(bar.x + bar.width, `${name} bar at ${width}`).toBeLessThanOrEqual(fig.x + fig.width);
      const text = roadmap.locator(`[data-milestone="${id}"] text`);
      await expect(text).toContainText(width >= 768 ? name : name.slice(0, 1));
      const box = (await text.boundingBox())!;
      expect(box.x, `${name} label at ${width}`).toBeGreaterThanOrEqual(fig.x);
      expect(box.x + box.width, `${name} label at ${width}`).toBeLessThanOrEqual(fig.x + fig.width);
    }
    // The past stub sits at the left edge of the plot, the future one at the right.
    const a = (await roadmap.locator(`[data-milestone="${past}"] [data-bar]`).boundingBox())!;
    const b = (await roadmap.locator(`[data-milestone="${future}"] [data-bar]`).boundingBox())!;
    expect(a.x).toBeLessThan(b.x);
    // Neither has anything done: no fill on either stub (a stub fills in proportion to its percent).
    for (const id of [past, future]) await expect(roadmap.locator(`[data-milestone="${id}"] [data-fill]`)).toHaveCount(0);
  };
  await inside(1280);
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(roadmap.locator('[data-milestone]')).toHaveCount(2);
  await inside(375);
  await page.setViewportSize({ width: 1280, height: 720 });
  await shotElement(page.getByRole('region', { name: 'Roadmap', exact: true }), 'insights-workspace-roadmap-edges');
  // A stub still opens its milestone.
  await roadmap.locator(`[data-milestone="${future}"] [data-bar]`).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/EDGE/m/${future}$`));
});

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true });
  test('workspace Insights on a phone: one column, the roadmap and heatmap fit 375 px, every chart in its final state under reduced motion; a tap reads a day out', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { slug } = await signUp(page);
    const f = await seedOrbit(page, slug);
    await page.goto(`/w/${slug}/insights`);
    const roadmap = page.getByRole('figure', { name: /^Roadmap/ });
    await expect(roadmap.locator('[data-milestone]')).toHaveCount(2);
    const heat = page.getByRole('figure', { name: /^Activity/ });
    await expect(heat.locator('[data-date]')).toHaveCount(252);
    for (const figure of [roadmap, heat]) {
      const box = (await figure.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(375);
    }
    // Every cell inside the figure.
    const last = (await heat.locator(`[data-date="${dayKey(0)}"]`).boundingBox())!;
    expect(last.x + last.width).toBeLessThanOrEqual(375);
    // The project's label sits above its bars on a phone.
    const label = (await roadmap.getByText('Orbit', { exact: true }).boundingBox())!;
    const bar = (await roadmap.locator(`[data-milestone="${f.beta}"] [data-bar]`).boundingBox())!;
    expect(label.y + label.height).toBeLessThanOrEqual(bar.y + 1);
    // The four sections in one column, in order.
    const sections = [];
    for (const name of ['Project health', 'Roadmap', 'Activity', 'Throughput across projects']) sections.push((await page.getByRole('region', { name, exact: true }).boundingBox())!);
    for (const [i, box] of sections.entries()) {
      expect(Math.abs(box.x - sections[0].x)).toBeLessThanOrEqual(1);
      expect(box.x + box.width).toBeLessThanOrEqual(375);
      if (i > 0) expect(box.y).toBeGreaterThanOrEqual(sections[i - 1].y + sections[i - 1].height);
    }
    // Reduced motion: the roadmap, the heatmap and the throughput are drawn in their final state at once.
    const figures = page.getByRole('figure');
    await expect(figures).toHaveCount(3);
    for (const figure of await figures.all()) await expect(figure).toHaveAttribute('data-motion', 'reduced');
    expect(await page.locator('main').evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    // Seeding's "updated 13 issues" toast lasts 6 s; the shots are of the charts, not of it.
    await expect(page.getByText(/updated \d+ issues/)).toHaveCount(0, { timeout: 10_000 });
    await shotElement(page.getByRole('region', { name: 'Roadmap', exact: true }), 'insights-workspace-phone-roadmap');
    await shotElement(page.getByRole('region', { name: 'Activity', exact: true }), 'insights-workspace-phone-heatmap');
    await page.setViewportSize({ width: 375, height: 2300 });
    await shot(page, 'insights-workspace-phone-full');
    await page.setViewportSize({ width: 375, height: 812 });

    // Touch has no hover: a tap reads the day out, and it stays after the finger lifts, until another tap.
    const readout = heat.getByTestId('heatmap-readout');
    await heat.locator(`[data-date="${dayKey(2)}"]`).tap();
    await expect(readout).toHaveText(`${await longLabel(page, 2)}: 5 changes, 4 by agents and GitHub`);
    await expect(heat.locator('.popover')).toHaveText(`${await longLabel(page, 2)}: 5 changes, 4 by agents and GitHub`);
    await heat.locator(`[data-date="${dayKey(10)}"]`).tap();
    await expect(readout).toHaveText(`${await longLabel(page, 10)}: 1 change, 1 by agents and GitHub`);

    // The burndown the same: a tap at its first day (Beta, 40 days ago, 30 of 30 open) reads it out and keeps it.
    await page.goto(`/w/${slug}/p/ORBIT/m/${f.beta}`);
    const burndown = page.getByRole('figure', { name: /Burndown/ });
    const line = (await burndown.locator('[data-series="remaining"]').boundingBox())!;
    await page.touchscreen.tap(line.x + 1, line.y + line.height / 2);
    await expect(burndown.getByTestId('burndown-readout')).toHaveText(`${await dayLabel(page, 40)} · 30 issues of 30 issues`);
  });
});

test('workspace Insights live: an agent completes a Bug and the health board and throughput follow; the heatmap waits for the page to open again', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  await seedOrbit(page, slug);
  const token = await createTokenInUi(page, 'E2E agent');
  await page.goto(`/w/${slug}/insights`);
  const orbit = page.getByRole('article', { name: 'Orbit', exact: true });
  const throughput = page.getByRole('figure', { name: /Weekly throughput — Workspace/ });
  const heat = page.getByRole('figure', { name: /^Activity/ });
  const today = heat.locator(`[data-date="${dayKey(0)}"]`);
  await expect(orbit.getByText('24 open', { exact: true })).toBeVisible();
  await expect(heat.locator('[data-date]')).toHaveCount(252);
  // Nothing happened today in the fixture.
  await expect(today).toHaveAttribute('data-level', '0');
  const before = (await heat.getAttribute('aria-label'))!;

  // The agent completes Gamma task 5, an open Bug and Orbit's one blocked issue.
  const client = await mcpClient(token);
  const bug = (await tool(client, 'search_issues', { project: 'ORBIT', type: 'Bug', text: 'Gamma task 5' })).issues[0].id;
  await tool(client, 'update_issue', { issue: bug, status: 'Done' });
  const thisWeek = await completedThisWeek(page, slug, null);
  await expect(throughput).toHaveAttribute('aria-label', `Weekly throughput — Workspace. 27 issues done in 12 weeks, ${thisWeek} this week.`);
  await expect(orbit.getByText('23 open', { exact: true })).toBeVisible();
  await expect(orbit.getByText('0 blocked', { exact: true })).toBeVisible();
  await expect(orbit.getByText(/^2 \/ 16 done/)).toBeVisible();
  // No live fold (spec §5.1): the counts are the server's answer from when the page opened, so the heatmap is as it was.
  await expect(heat).toHaveAttribute('aria-label', before);
  await expect(today).toHaveAttribute('data-level', '0');

  // Opening the page again refetches. (Window focus does the same once the answer is 30 s old; there is no test hook
  // into the store, and the test doesn't wait 30 s, so this goes through the page-open path.)
  // (The Inbox link's name carries its unread count, so it is matched by its start.)
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: /^Inbox/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(today).toHaveAttribute('data-majority', 'automation');
  await expect(today).toHaveAttribute('data-level', /^[1-4]$/);
  const counts = (await (await page.request.get(`/api/w/${slug}/activity-counts?since=0`)).json()) as { hours: { kind: string; count: number }[] };
  const total = counts.hours.reduce((n, h) => n + h.count, 0);
  const automation = counts.hours.filter((h) => h.kind === 'automation').reduce((n, h) => n + h.count, 0);
  // The fixture's 21 agent changes, plus the completion.
  expect(automation).toBe(22);
  await expect(heat).toHaveAttribute('aria-label', `Activity. ${total} changes in 36 weeks, ${total - automation} by people, ${automation} by agents and GitHub.`);
  expect(await heat.getAttribute('aria-label')).not.toBe(before);
});

test('FM-93: offline, workspace Insights shows the cached activity; with no cache it says so and the other charts still render', async ({ page, context }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  await page.goto(`/w/${slug}/insights`);
  // Load once with the service worker in control, so the shell and the chart chunk are cached for the offline reload.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await controlled(page);
  const heat = page.getByRole('figure', { name: /^Activity/ });
  const roadmap = page.getByRole('figure', { name: /^Roadmap/ });
  const orbit = page.getByRole('article', { name: 'Orbit', exact: true });
  await expect(heat.locator('[data-date]')).toHaveCount(252);
  const label = (await heat.getAttribute('aria-label'))!;
  expect(label).toMatch(/^Activity\. \d+ changes in 36 weeks, \d+ by people, 21 by agents and GitHub\.$/);
  await expect.poll(() => savedActivityHours(page), { timeout: 10_000 }).toBeGreaterThan(0);
  const fetchedAt = (await savedActivityFetchedAt(page))!;
  // A comment after the cache was saved: the server counts it, the cache (and so the offline page) does not.
  await mutateAt(page, slug, [{ at: Date.now(), mutation: { name: 'comment.create', args: { id: newId(), issueId: f.blocked, body: 'After the cache.' } } }]);
  const counts = (await (await page.request.get(`/api/w/${slug}/activity-counts?since=0`)).json()) as { hours: { kind: string; count: number }[] };
  const total = counts.hours.reduce((n, h) => n + h.count, 0);
  const fresh = `Activity. ${total} changes in 36 weeks, ${total - 21} by people, 21 by agents and GitHub.`;
  expect(fresh).not.toBe(label);

  // Offline with the cache: the last answer, with the same summary and when it was fetched; the replica's charts
  // render as ever.
  await context.setOffline(true);
  await page.reload();
  await expect(connection(page)).toHaveText(/Offline/);
  await expect(heat).toHaveAttribute('aria-label', label);
  const asOf = page.getByTestId('activity-as-of');
  // "As of 3:42 PM", as the page formats the cache's fetch time (asOfTime).
  const asOfText = await page.evaluate((ms) => {
    const at = new Date(ms);
    const now = new Date();
    const today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
    return at.toLocaleString(undefined, today ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }, fetchedAt);
  await expect(asOf).toHaveText(`As of ${asOfText}`);
  await expect(heat.locator(`[data-date="${dayKey(2)}"]`)).toHaveAttribute('data-majority', 'automation');
  await expect(orbit.getByText('24 open', { exact: true })).toBeVisible();
  await expect(orbit.locator('[data-sparkline]')).toHaveAttribute('data-total', '37');
  await expect(roadmap.locator(`[data-milestone="${f.gamma}"]`)).toHaveCount(1);
  await expect(page.getByText('Activity needs a connection.')).toHaveCount(0);
  // Tall, so the whole page is in the shot (it scrolls inside its own container).
  await page.setViewportSize({ width: 1280, height: 1500 });
  await shot(page, 'insights-workspace-offline-cached');

  // Back online: the last fetch failed, so the reconnect refetches. The comment is counted and the note goes.
  await context.setOffline(false);
  await expect(heat).toHaveAttribute('aria-label', fresh, { timeout: 15_000 });
  await expect(asOf).toHaveCount(0);
  await expect.poll(() => savedActivityFetchedAt(page), { timeout: 10_000 }).toBeGreaterThan(fetchedAt);
  await context.setOffline(true);

  // Offline with no cache: the heatmap says it needs a connection; the health board and roadmap still render.
  await forgetActivity(page);
  expect(await savedActivityHours(page)).toBeNull();
  await page.reload();
  await expect(connection(page)).toHaveText(/Offline/);
  await expect(page.getByRole('status').filter({ hasText: 'Activity needs a connection.' })).toBeVisible();
  await expect(heat).toHaveCount(0);
  await expect(orbit.getByText('24 open', { exact: true })).toBeVisible();
  await expect(orbit.getByText('1 blocked', { exact: true })).toBeVisible();
  await expect(roadmap.locator(`[data-milestone="${f.gamma}"]`)).toHaveCount(1);
  await expect(page.getByRole('figure', { name: /Weekly throughput — Workspace/ })).toHaveAttribute('aria-label', /^Weekly throughput — Workspace\. 26 issues done in 12 weeks/);
  await shot(page, 'insights-workspace-offline-no-cache');
});

test('FM-94: a history or activity fetch that fails online is retried with backoff, so the charts appear without a reload', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  const region = (name: string) => page.getByRole('region', { name, exact: true });
  // A deploy transient: the first two requests to each endpoint answer 500, the rest go through.
  const calls = { history: 0, activity: 0 };
  const failTwice = (key: keyof typeof calls) => async (route: import('@playwright/test').Route) => {
    calls[key] += 1;
    if (calls[key] <= 2) await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal', message: 'Internal error.' }) });
    else await route.continue();
  };
  await page.route(`**/api/w/${slug}/history?**`, failTwice('history'));
  await page.route(`**/api/w/${slug}/activity-counts?**`, failTwice('activity'));

  // The project's Insights tab starts the history store. Online, a failed fetch says it is retrying, not that it needs a connection.
  await page.goto(`/w/${slug}/p/ORBIT/insights`);
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));
  await expect(region('Cumulative flow').getByText("Couldn't load history — retrying…")).toBeVisible();
  await expect(page.getByText(/needs a connection/)).toHaveCount(0);
  await shotElement(region('Cumulative flow'), 'fm94-1-history-retrying');
  // The retries (2 s, then 5 s) reach the server and the chart draws.
  const flow = page.getByRole('figure', { name: /Cumulative flow/ });
  await expect(flow).toHaveAttribute('aria-label', /Today: 25 completed, 0 started, 24 unstarted, 0 backlog/, { timeout: 20_000 });
  await expect(region('Cumulative flow').getByText(/retrying/)).toHaveCount(0);
  expect(calls.history).toBeGreaterThanOrEqual(3);
  await shotElement(region('Cumulative flow'), 'fm94-2-history-recovered');

  // Workspace Insights starts the activity store: the same for the heatmap.
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(region('Activity').getByText("Couldn't load activity — retrying…")).toBeVisible();
  await expect(page.getByText('Activity needs a connection.')).toHaveCount(0);
  await shotElement(region('Activity'), 'fm94-3-activity-retrying');
  const heat = page.getByRole('figure', { name: /^Activity/ });
  await expect(heat.locator('[data-date]')).toHaveCount(252, { timeout: 20_000 });
  await expect(heat).toHaveAttribute('aria-label', /^Activity\. \d+ changes in 36 weeks, \d+ by people, 21 by agents and GitHub\.$/);
  await expect(page.getByRole('article', { name: 'Orbit', exact: true }).locator('[data-sparkline]')).toHaveAttribute('data-total', '37');
  await expect(page.getByTestId('activity-as-of')).toHaveCount(0);
  await expect(page.getByRole('figure', { name: /^Roadmap/ }).locator(`[data-milestone="${f.gamma}"]`)).toHaveCount(1);
  expect(calls.activity).toBeGreaterThanOrEqual(3);
  // The same page all along: nothing reloaded it.
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  await shotElement(region('Activity'), 'fm94-4-activity-recovered');
});

test('flow 9: every Insights chart from one seeded workspace, in its final state', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  const region = (name: string) => page.getByRole('region', { name, exact: true });

  // The milestone page: Beta's burndown. Seeding's "updated 13 issues" toast (6 s) goes first: the shots are of charts.
  await page.goto(`/w/${slug}/p/ORBIT/m/${f.beta}`);
  await expect(page.getByText(/updated \d+ issues/)).toHaveCount(0, { timeout: 10_000 });
  const burndown = page.getByRole('figure', { name: /Burndown/ });
  await expect(burndown.locator('[data-series="cone"]')).toHaveCount(1);
  await expect(burndown).toHaveAttribute('data-motion', 'reduced');
  await shotElement(region('Burndown'), 'flow9-1-burndown');

  // The project's Insights tab.
  await page.goto(`/w/${slug}/p/ORBIT/insights`);
  await expect(page.getByRole('figure', { name: /Cumulative flow/ }).locator('[data-series="completed"]')).toHaveCount(1);
  await shotElement(region('Cumulative flow'), 'flow9-2-cumulative-flow');
  await expect(page.getByRole('figure', { name: /Weekly throughput/ }).locator('[data-week]')).toHaveCount(12);
  await shotElement(region('Weekly throughput'), 'flow9-3-throughput-project');
  await expect(page.getByRole('figure', { name: /Cycle time/ }).locator('[data-series="point"]')).toHaveCount(22);
  await shotElement(region('Cycle time'), 'flow9-4-cycle-time');
  await expect(page.getByRole('figure', { name: /Open work by type/ })).toBeVisible();
  await expect(page.getByRole('figure', { name: /Open work by priority/ })).toBeVisible();
  await shotElement(region('Open work'), 'flow9-5-open-work');

  // Workspace Insights.
  await page.goto(`/w/${slug}/insights`);
  await expect(page.getByRole('article', { name: 'Orbit', exact: true }).locator('[data-sparkline]')).toHaveAttribute('data-total', '37');
  await expect(page.getByRole('article', { name: 'Quiet', exact: true }).locator('[data-sparkline]')).toHaveAttribute('data-total', '1');
  await shotElement(region('Project health'), 'flow9-6-health', { pad: 16 });
  await expect(page.getByRole('figure', { name: /^Roadmap/ }).locator('[data-milestone]')).toHaveCount(2);
  await shotElement(region('Roadmap'), 'flow9-7-roadmap');
  const heat = page.getByRole('figure', { name: /^Activity/ });
  await expect(heat.locator('[data-date]')).toHaveCount(252);
  await expect(heat.locator('[data-majority="people"]').first()).toBeAttached();
  await expect(heat.locator('[data-majority="automation"]').first()).toBeAttached();
  await shotElement(region('Activity'), 'flow9-8-heatmap');
  await expect(page.getByRole('figure', { name: /Weekly throughput — Workspace/ }).locator('[data-week]')).toHaveCount(12);
  await shotElement(region('Throughput across projects'), 'flow9-9-throughput-workspace');
});
