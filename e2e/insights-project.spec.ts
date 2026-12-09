import type { Page } from '@playwright/test';
import { connection, createTokenInUi, expect, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';
import { completedThisWeek, controlled, dayLabel, mutateAt, savedChangeTo, seedOrbit } from './fixtures/history';

const CARDS = ['Cumulative flow', 'Weekly throughput', 'Cycle time', 'Open work'];

const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Project views' }).getByRole('tab', { name, exact: true });

test('project Insights: cumulative flow (30 and 90 days) and weekly throughput from seeded history', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  await page.goto(`/w/${slug}/p/ORBIT`);
  await tab(page, 'Insights').click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/ORBIT/insights$`));
  await expect(tab(page, 'Insights')).toHaveAttribute('aria-selected', 'true');
  const flow = page.getByRole('figure', { name: /Cumulative flow/ });
  await expect(flow).toHaveAttribute('aria-label', /Today: 25 completed, 0 started, 24 unstarted, 0 backlog/);
  await expect(flow).toHaveAttribute('data-days', '30');
  for (const s of ['completed', 'started', 'unstarted', 'backlog']) await expect(flow.locator(`[data-series="${s}"]`)).toHaveCount(1);
  await page.getByRole('radio', { name: '90 days' }).click();
  await expect(page).toHaveURL(/range=90/);
  await expect(flow).toHaveAttribute('data-days', '90');
  const throughput = page.getByRole('figure', { name: /Weekly throughput/ });
  await expect(throughput).toHaveAttribute('aria-label', /25 issues done in 12 weeks/);
  await expect(throughput.locator('[data-week]')).toHaveCount(12);
  await shot(page, 'insights-project-flow-throughput');

  // Points: both numbers in points (this week's from the rows: it depends on the weekday).
  const points = await completedThisWeek(page, slug, f.orbit.id, 'points');
  await page.getByRole('radio', { name: 'Points' }).click();
  await expect(throughput).toHaveAttribute('aria-label', new RegExp(`36 points done in 12 weeks, ${points} points? this week\\.`));
});

test('project Insights: cycle time and open-work donuts; a slice and a dot open what they show', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  await seedOrbit(page, slug);
  await page.goto(`/w/${slug}/p/ORBIT/insights`);
  const cycle = page.getByRole('figure', { name: /Cycle time/ });
  // 25 completed in the window: 22 started (drawn), 3 went straight to Done (counted in the caption).
  await expect(cycle.locator('[data-series="point"]')).toHaveCount(22);
  await expect(cycle.locator('[data-series="p50"]')).toHaveCount(1);
  await expect(cycle.locator('[data-series="p85"]')).toHaveCount(1);
  await expect(page.getByText('3 never started, not shown')).toBeVisible();
  // Ties break by name (ids are random): Bug before Feature at 7 each.
  const byType = page.getByRole('figure', { name: /Open work by type/ });
  await expect(byType).toHaveAttribute('aria-label', /24 open: Task 10, Bug 7, Feature 7\./);
  const legend = byType.getByRole('link');
  await expect(legend).toHaveCount(3);
  for (const [i, name] of ['Task: 10', 'Bug: 7', 'Feature: 7'].entries()) await expect(legend.nth(i)).toHaveAccessibleName(name);
  // Priorities keep the pickers' order.
  const byPriority = page.getByRole('figure', { name: /Open work by priority/ });
  await expect(byPriority).toHaveAttribute('aria-label', /24 open: Urgent 4, High 4, Medium 4, Low 5, No priority 7\./);
  await cycle.scrollIntoViewIfNeeded();
  await shot(page, 'insights-project-cycle-open-work');

  // FM-88: the Bug slice lists exactly the 7 open bugs, even with "Show sub-issues" off for the project: one of them
  // (Gamma task 2) is a sub-issue, which open work counts.
  await tab(page, 'Issues').click();
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Show sub-issues' }).click();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/[?&]sub=hide/);
  await expect(issueRow(page, 'Gamma task 2')).toHaveCount(0);
  await tab(page, 'Insights').click();
  await byType.getByRole('link', { name: /^Bug: 7/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/ORBIT\\?`));
  await expect(page).toHaveURL(/[?&]sub=show/);
  await expect(page.getByRole('row')).toHaveCount(7);
  await expect(issueRow(page, 'Gamma task 2')).toHaveCount(1);

  // Priority 0 (No priority) is a falsy filter value: its slice still lists exactly its 7 issues.
  await tab(page, 'Insights').click();
  await byPriority.getByRole('link', { name: /^No priority: 7/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/p/ORBIT\\?`));
  await expect(page.getByRole('row')).toHaveCount(7);

  // A cycle-time dot opens its issue.
  await page.goto(`/w/${slug}/p/ORBIT/insights`);
  await cycle.locator('[data-series="point"]').first().focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/ORBIT-\\d+`));

  // Quiet's only completion never started: nothing to draw, and the chart says why rather than "none completed".
  await page.goto(`/w/${slug}/p/QUIET/insights`);
  await expect(cycle).toHaveAttribute('aria-label', 'Cycle time — Quiet. No started issues completed in the last 90 days.');
  await expect(cycle.getByText('No started issues completed in the last 90 days.')).toBeVisible();
  await expect(page.getByText('1 never started, not shown')).toBeVisible();
});

test('project Insights on a phone: four cards in one column, no sideways scroll, every chart in its final state under reduced motion', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  await seedOrbit(page, slug);
  // A long title on the oldest completion (the leftmost dot, mid-chart at this width) makes its tooltip full width.
  const snap = (await (await page.request.get(`/api/w/${slug}/snapshot`)).json()) as { rows: { issues: { id: string; title: string }[] } };
  const oldest = snap.rows.issues.find((i) => i.title === 'Beta task 1')!.id;
  await mutateAt(page, slug, [{ at: Date.now(), mutation: { name: 'issue.update', args: { id: oldest, title: 'Beta task 1: reconcile the importer’s timestamps with the change log before cutover' } } }]);
  await page.goto(`/w/${slug}/p/ORBIT/insights`);
  // Flow, throughput, cycle time and the two donuts.
  const figures = page.getByRole('figure');
  await expect(figures).toHaveCount(5);
  for (const figure of await figures.all()) await expect(figure).toHaveAttribute('data-motion', 'reduced');
  await expect(page.getByRole('figure', { name: /Cumulative flow/ })).toHaveAttribute('aria-label', /Today: 25 completed, 0 started, 24 unstarted, 0 backlog/);

  const boxes = [];
  for (const name of CARDS) boxes.push((await page.getByRole('region', { name, exact: true }).boundingBox())!);
  for (const [i, box] of boxes.entries()) {
    expect(box.x).toBe(boxes[0].x);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    if (i > 0) expect(box.y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].height);
  }
  const main = page.locator('main');
  expect(await main.evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  // A dot's tooltip stays on screen: the oldest dot sits mid-chart, where the tooltip fits on neither side and is clamped.
  const cycle = page.getByRole('figure', { name: /Cycle time/ });
  await cycle.scrollIntoViewIfNeeded();
  await cycle.locator('[data-series="point"]').first().focus();
  const tip = cycle.locator('.popover');
  await expect(tip).toBeVisible();
  // Inside the chart itself, not just the screen: a tooltip past the card's edge would widen the tab's scroller.
  const tipBox = (await tip.boundingBox())!;
  const chartBox = (await cycle.boundingBox())!;
  expect(tipBox.x).toBeGreaterThanOrEqual(chartBox.x);
  expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(chartBox.x + chartBox.width);
  expect(await main.evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0);
  await shot(page, 'insights-project-phone-cycle-tooltip');
  await page.keyboard.press('Escape');

  // The tab scrolls inside the page, so a full-page shot shows one screen: one shot per card.
  for (const [i, name] of CARDS.entries()) {
    await page.getByRole('region', { name, exact: true }).scrollIntoViewIfNeeded();
    await shot(page, `insights-project-phone-${i + 1}`);
  }
});

test('project Insights: an MCP edit updates every chart live, and the tab works offline from the history cache', async ({ page, context }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  const token = await createTokenInUi(page, 'E2E agent');
  await page.goto(`/w/${slug}/p/ORBIT/insights`);
  // Load once with the service worker in control, so the shell and the lazy chart chunk are cached for the offline reload.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await controlled(page);
  const flow = page.getByRole('figure', { name: /Cumulative flow/ });
  const throughput = page.getByRole('figure', { name: /Weekly throughput/ });
  const cycle = page.getByRole('figure', { name: /Cycle time/ });
  const byType = page.getByRole('figure', { name: /Open work by type/ });
  await expect(flow).toHaveAttribute('aria-label', /Today: 25 completed, 0 started, 24 unstarted, 0 backlog/);

  // An agent completes an open Bug (straight from Todo, so it joins cycle time's never-started count).
  const client = await mcpClient(token);
  const bug = (await tool(client, 'search_issues', { project: 'ORBIT', type: 'Bug', text: 'Gamma task 5' })).issues[0].id;
  await tool(client, 'update_issue', { issue: bug, status: 'Done' });
  // "This week" starts Monday: the agent's completion plus whichever fixture completions (1, 3, 3, 4, 6 days ago) are
  // since Monday, so 1 on a Monday up to 6 on a Sunday. Counted from the server's rows, not hard-coded.
  const thisWeek = await completedThisWeek(page, slug, f.orbit.id);
  expect(thisWeek).toBeGreaterThanOrEqual(1);
  const throughputLabel = new RegExp(`26 issues done in 12 weeks, ${thisWeek} this week\\.`);
  await expect(throughput).toHaveAttribute('aria-label', throughputLabel);
  await expect(byType).toHaveAttribute('aria-label', /23 open: Task 10, Feature 7, Bug 6\./);
  await expect(flow).toHaveAttribute('aria-label', /Today: 26 completed, 0 started, 23 unstarted, 0 backlog/);
  await expect(page.getByText('4 never started, not shown')).toBeVisible();
  await expect(cycle).toHaveAttribute('aria-label', /22 issues in 90 days/);

  // Then moves an open Task out to Quiet. Only history keeps it in Orbit's past days (FM-86): today it is gone.
  const moved = f.betaOpen[5]; // the first late addition
  const task = (await tool(client, 'search_issues', { project: 'ORBIT', text: 'Late addition 1' })).issues[0].id;
  await tool(client, 'move_issue', { issue: task, project: 'QUIET' });
  await expect(flow).toHaveAttribute('aria-label', /Today: 26 completed, 0 started, 22 unstarted, 0 backlog/);
  await expect(byType).toHaveAttribute('aria-label', /22 open: Task 9, Feature 7, Bug 6\./);

  // Offline, from the saved cache: wait until it holds the move (the last change) rather than sleeping.
  await expect.poll(() => savedChangeTo(page, moved, 'projectId'), { timeout: 10_000 }).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(connection(page)).toHaveText(/Offline/);
  await expect(flow).toHaveAttribute('data-days', '30');
  await expect(flow).toHaveAttribute('aria-label', /Today: 26 completed, 0 started, 22 unstarted, 0 backlog/);
  await expect(throughput).toHaveAttribute('aria-label', throughputLabel);
  await expect(cycle).toHaveAttribute('aria-label', /22 issues in 90 days/);
  await expect(byType).toHaveAttribute('aria-label', /22 open: Task 9, Feature 7, Bug 6\./);
  await expect(page.getByRole('figure', { name: /Open work by priority/ })).toHaveAttribute('aria-label', /22 open: /);
  await expect(page.getByText(/History (is out of date|needs a connection)/)).toHaveCount(0);
  // Past days come only from the cached history. 29 days ago: tasks 1-6 done, 3 in progress, the other 21 Beta tasks
  // waiting. 10 days ago: 18 done, 2 in progress, and 29 waiting, among them the Task moved out today (the current
  // rows alone would say 28).
  const readout = flow.getByTestId('flow-readout');
  await flow.focus();
  await page.keyboard.press('Home');
  await expect(readout).toHaveText(`${await dayLabel(page, 29)} · 6 completed, 3 started, 21 unstarted, 0 backlog`);
  for (let i = 0; i < 19; i++) await page.keyboard.press('ArrowRight');
  await expect(readout).toHaveText(`${await dayLabel(page, 10)} · 18 completed, 2 started, 29 unstarted, 0 backlog`);
  await page.keyboard.press('End');
  await expect(readout).toHaveText(`${await dayLabel(page, 0)} · 26 completed, 0 started, 22 unstarted, 0 backlog`);
  await shot(page, 'insights-project-offline');
});
