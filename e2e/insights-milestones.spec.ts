import type { Page } from '@playwright/test';
import { newId } from '../shared/ids';
import { connection, createTokenInUi, expect, mcpClient, shot, signUp, test, tool } from './helpers';
import { controlled, dayLabel, mutateAt, savedAgentEventsAfter, seedOrbit } from './fixtures/history';

const HISTORY = '**/api/w/*/history?*';

// The offline test needs the service worker; say so even though 'allow' is Playwright's default.
test.use({ serviceWorkers: 'allow' });

/**
 * FM-84: makes the saved history cache one change behind the saved replica, as if the tab closed after the replica's
 * save (300 ms) but before the history's (2 s). Run it offline, after a reload, so the tab saves nothing over it.
 */
async function rewindHistoryCache(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const slug = decodeURIComponent(location.pathname.match(/^\/w\/([^/]+)/)![1]);
    const me = JSON.parse(localStorage.getItem('slate:me')!) as { me: { workspaces: { id: string; slug: string }[] } };
    const workspaceId = me.me.workspaces.find((w) => w.slug === slug)!.id;
    const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('slate:'))!.name!;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const request = <T,>(req: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    try {
      const store = db.transaction('replicas', 'readwrite').objectStore('replicas');
      const replica = (await request(store.get(workspaceId))) as { seq: number };
      const history = (await request(store.get(`history:${workspaceId}`))) as { seq: number };
      history.seq = replica.seq - 1;
      await request(store.put(history, `history:${workspaceId}`));
      return history.seq;
    } finally {
      db.close();
    }
  });
}

async function openMilestone(page: Page, slug: string, key: string, milestoneId: string) {
  await page.goto(`/w/${slug}/p/${key}/m/${milestoneId}`);
  await expect(page.getByRole('figure', { name: /Burndown/ })).toBeVisible();
}

test('milestone page: burndown with ideal line, forecast cone, status and scope log from seeded history', async ({ page }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  // Reduced motion: the chart is in its final state on the first frame, so the screenshot below needs no wait.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openMilestone(page, slug, 'ORBIT', f.beta);
  const chart = page.getByRole('figure', { name: /Burndown/ });
  await expect(chart).toHaveAttribute('data-motion', 'reduced');
  await expect(chart).toHaveAttribute('aria-label', /Remaining: 8 issues/);
  await expect(chart.locator('[data-series="remaining"]')).toHaveCount(1);
  await expect(chart.locator('[data-series="ideal"]')).toHaveCount(1);
  await expect(chart.locator('[data-series="cone"]')).toHaveCount(1);
  const summary = page.getByTestId('forecast-summary');
  await expect(summary).toContainText('On track');
  await expect(summary).toContainText(/Likely \w{3} \d{1,2} · 70% between/);
  await page.getByRole('button', { name: /Scope changes/ }).click();
  const log = page.getByRole('list', { name: 'Scope changes' });
  await expect(log.getByRole('listitem').filter({ hasText: 'Removed' }).filter({ hasText: 'Claude Code (e2e)' })).toHaveCount(1);
  await expect(log.getByRole('listitem').filter({ hasText: 'Added' })).toHaveCount(3);
  await shot(page, 'insights-milestone-burndown');

  // Past days, read out from the keyboard (the screen reader's echo of the tooltip). Beta starts 40 days ago with its
  // 30 tasks open; task n + 1 is done round(38 - 1.6n) days ago (n < 24); 3 issues join 15 days ago; the agent
  // removes one 10 days ago. So: 15 days ago 15 done of 33, 10 days ago 18 done of 32, today 24 done of 32.
  const readout = chart.getByTestId('burndown-readout');
  await chart.focus();
  await page.keyboard.press('Home');
  await expect(readout).toHaveText(`${await dayLabel(page, 40)} · 30 issues of 30 issues`);
  await page.keyboard.press('End');
  await expect(readout).toHaveText(`${await dayLabel(page, 0)} · 8 issues of 32 issues`);
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowLeft');
  await expect(readout).toHaveText(`${await dayLabel(page, 10)} · 14 issues of 32 issues`);
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowLeft');
  await expect(readout).toHaveText(`${await dayLabel(page, 15)} · 18 issues of 33 issues`);
  await page.keyboard.press('ArrowLeft');
  await expect(readout).toHaveText(`${await dayLabel(page, 16)} · 15 issues of 30 issues`);
  await page.keyboard.press('Escape');
  await expect(readout).toHaveText('');

  // FM-85: a milestone with nothing in it is not complete.
  const empty = newId();
  await mutateAt(page, slug, [{ at: Date.now(), mutation: { name: 'milestone.create', args: { id: empty, projectId: f.orbit.id, name: 'Empty', startDate: null, targetDate: null } } }]);
  await openMilestone(page, slug, 'ORBIT', empty);
  await expect(page.getByTestId('forecast-summary')).toHaveText('Not enough history · Nothing in scope yet.');
  await expect(page.getByText('No issues in this milestone yet.')).toBeVisible();

  await openMilestone(page, slug, 'ORBIT', f.gamma);
  await expect(page.getByTestId('forecast-summary')).toContainText('Off track');
  await openMilestone(page, slug, 'QUIET', f.someday);
  await expect(page.getByTestId('forecast-summary')).toContainText('Not enough history');
  await expect(page.getByRole('figure', { name: /Burndown/ }).locator('[data-series="cone"]')).toHaveCount(0);
});

test('the Count/Points toggle is remembered and only shown where estimates exist', async ({ page }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  await openMilestone(page, slug, 'ORBIT', f.beta);
  await page.getByRole('radio', { name: 'Points' }).click();
  // Open today: tasks 25-29 (task 30 was removed) and the 3 additions. Tasks 25 and 29 (n = 24, 28) have no estimate:
  // 3 × 2 + 3 × 1 = 9 points, 2 unestimated.
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('aria-label', /Remaining: 9 points/);
  await expect(page.getByText(/2 open issues have no estimate/)).toBeVisible();
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Points' })).toHaveAttribute('aria-checked', 'true');
  await openMilestone(page, slug, 'QUIET', f.someday);
  await expect(page.getByRole('radio', { name: 'Points' })).toHaveCount(0);
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('aria-label', /issues/);
});

test('FM-84: until the history reaches the replica the chart waits (no partial chart), while the forecast shows', async ({ page }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(HISTORY, async (route) => {
    await held;
    await route.continue().catch(() => {}); // already let through at unroute
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/w/${slug}/p/ORBIT/m/${f.beta}`);
  // The forecast reads today's state and row timestamps, not history: it is there at once.
  await expect(page.getByTestId('forecast-summary')).toContainText('On track');
  await expect(page.getByTestId('burndown-waiting')).toBeVisible();
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Scope changes/ })).toHaveCount(0);
  release();
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('aria-label', /Remaining: 8 issues of 32 issues/);
  await expect(page.getByTestId('burndown-waiting')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Scope changes/ })).toHaveText('Scope changes (34)'); // 30 created, 3 added, 1 removed
  await page.unroute(HISTORY);
});

test('history whose first fetch failed is fetched again when a live change leaves a gap', async ({ page }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  // The first fetch and its retries at 2 s and 5 s fail; the next retry is 15 s after the third (FM-94).
  let calls = 0;
  let thirdAt = 0;
  await page.route(HISTORY, async (route) => {
    calls += 1;
    if (calls > 3) return route.continue();
    if (calls === 3) thirdAt = Date.now();
    await route.abort();
  });
  await page.goto(`/w/${slug}/p/ORBIT/m/${f.beta}`);
  // Online, a failed fetch is retried, and the page says so.
  await expect(page.getByText("Couldn't load history — retrying…")).toBeVisible();
  await expect(page.getByText(/needs a connection/)).toHaveCount(0);
  await expect.poll(() => calls, { timeout: 15_000 }).toBe(3);
  // Only the gap can trigger the fetch before the next retry: the agent's change doesn't follow on from the empty history.
  await mutateAt(page, slug, [{ at: Date.now(), actor: 'agent', mutation: { name: 'issue.update', args: { id: f.betaOpen[0], statusId: f.orbit.statusIds[4] } } }]);
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('aria-label', /Remaining: 7 issues of 32 issues/, { timeout: 10_000 });
  expect(Date.now() - thirdAt).toBeLessThan(15_000);
  expect(calls).toBe(4);
  await expect(page.getByText(/retrying|needs a connection/)).toHaveCount(0);
});

test('history whose first fetch failed is fetched again when the connection comes back', async ({ page, context }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  await page.route(HISTORY, (route) => route.abort());
  await page.goto(`/w/${slug}/p/ORBIT/m/${f.beta}`);
  await expect(page.getByText("Couldn't load history — retrying…")).toBeVisible();
  // Offline cancels the retry (FM-94) and the page says it needs a connection.
  await context.setOffline(true);
  await expect(connection(page)).toHaveText(/Offline/);
  await expect(page.getByText('History needs a connection.')).toBeVisible();
  await page.unroute(HISTORY);
  // No changes while offline, so the catch-up brings no gap, and no retry is pending: only the status change can trigger the fetch.
  await context.setOffline(false);
  await expect(connection(page)).toHaveText('Online');
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('aria-label', /Remaining: 8 issues of 32 issues/);
});

test('milestone cards: mini burndown and forecast badge per milestone', async ({ page }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  // Reduced motion: the sparkline is in its final state on the first frame, so the screenshot needs no wait.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/w/${slug}/p/ORBIT/milestones`);
  const beta = page.getByRole('article', { name: 'Beta', exact: true });
  const gamma = page.getByRole('article', { name: 'Gamma', exact: true });
  await expect(beta.locator('[data-slot="burndown"] svg path[data-series="remaining"]')).toHaveCount(1);
  await expect(beta.getByText('On track', { exact: true })).toBeVisible();
  await expect(gamma.getByText('Off track', { exact: true })).toBeVisible();
  // Decorative: the card's text and the badge carry the information.
  await expect(beta.locator('[data-slot="burndown"]')).toHaveAttribute('aria-hidden', 'true');
  await shot(page, 'insights-milestone-cards');
  // FM-85: an empty milestone's card says "No issues" and shows no forecast badge (it is neither complete nor late).
  await mutateAt(page, slug, [{ at: Date.now(), mutation: { name: 'milestone.create', args: { id: newId(), projectId: f.orbit.id, name: 'Empty', startDate: null, targetDate: null } } }]);
  const empty = page.getByRole('article', { name: 'Empty', exact: true });
  await expect(empty.getByText('No issues yet', { exact: true })).toBeVisible();
  await expect(empty.getByText(/Not enough history|Complete|On track|Off track|At risk/)).toHaveCount(0);
  await page.goto(`/w/${slug}/p/QUIET/milestones`);
  await expect(page.getByRole('article', { name: 'Someday', exact: true }).getByText('Not enough history', { exact: true })).toBeVisible();
});

test('milestone cards at 375 px: the badge and sparkline stay inside the card', async ({ page }) => {
  const { slug } = await signUp(page);
  await seedOrbit(page, slug);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/w/${slug}/p/QUIET/milestones`);
  const card = page.getByRole('article', { name: 'Someday', exact: true });
  const badge = card.getByText('Not enough history', { exact: true });
  await expect(badge).toBeVisible();
  await expect(card.locator('[data-slot="burndown"] svg path[data-series="remaining"]')).toHaveCount(1);
  const inside = await card.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll('footer *')].every((c) => {
      const r = c.getBoundingClientRect();
      return r.right <= box.right + 0.5 && r.left >= box.left - 0.5;
    });
  });
  expect(inside).toBe(true);
  await expect(page.locator('main')).toHaveJSProperty('scrollWidth', await page.locator('main').evaluate((m) => m.clientWidth));
  await shot(page, 'insights-milestone-cards-phone');
});

test('an MCP edit completing an issue lowers today’s remaining live, and the burndown survives an offline reload from the history cache', async ({ page, context }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  const token = await createTokenInUi(page, 'E2E agent');
  await openMilestone(page, slug, 'ORBIT', f.beta);
  // Load once with the service worker in control, so the shell and the lazy chart chunk are cached for the offline reload.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await controlled(page);
  const chart = page.getByRole('figure', { name: /Burndown/ });
  await expect(chart).toHaveAttribute('aria-label', /Remaining: 8 issues of 32 issues/);

  const before = Date.now();
  const client = await mcpClient(token);
  const ref = (await tool(client, 'search_issues', { project: 'ORBIT', milestone: 'Beta', status_category: 'unstarted' })).issues[0].id;
  await tool(client, 'update_issue', { issue: ref, status: 'Done' });
  await expect(chart).toHaveAttribute('aria-label', /Remaining: 7 issues of 32 issues/);

  // The page works offline from the saved cache; wait until it holds the agent's event rather than sleeping.
  await expect.poll(() => savedAgentEventsAfter(page, before), { timeout: 10_000 }).toBeGreaterThan(0);
  await context.setOffline(true);
  await page.reload();
  await expect(connection(page)).toHaveText(/Offline/);
  const offline = page.getByRole('figure', { name: /Burndown/ });
  await expect(offline).toHaveAttribute('aria-label', /Remaining: 7 issues of 32 issues/);
  await expect(page.getByTestId('forecast-summary')).toContainText('On track');
  // Only history events produce the scope log's entries (without them the chart still draws from the current store),
  // so this proves the burndown came from the cache while the fetch can't succeed.
  await page.getByRole('button', { name: /Scope changes/ }).click();
  const log = page.getByRole('list', { name: 'Scope changes' });
  await expect(log.getByRole('listitem').filter({ hasText: 'Removed' }).filter({ hasText: 'Claude Code (e2e)' })).toHaveCount(1);
  await expect(log.getByRole('listitem').filter({ hasText: 'Added' })).toHaveCount(3);
  await expect(page.getByText('History needs a connection.')).toHaveCount(0);

  // FM-84: offline with a cache one change behind the replica, the chart says why rather than draw from a gap.
  await page.reload();
  await expect(offline).toHaveAttribute('aria-label', /Remaining: 7 issues of 32 issues/);
  await rewindHistoryCache(page);
  await page.reload();
  await expect(connection(page)).toHaveText(/Offline/);
  await expect(page.getByRole('status').filter({ hasText: 'History is out of date — needs a connection.' })).toBeVisible();
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Scope changes/ })).toHaveCount(0);
  await expect(page.getByTestId('forecast-summary')).toContainText('On track');
  await shot(page, 'insights-milestone-history-out-of-date');
  // Back online, the missing change is fetched and the chart draws.
  await context.setOffline(false);
  await expect(connection(page)).toHaveText('Online');
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('aria-label', /Remaining: 7 issues of 32 issues/);
  await expect(page.getByText('History is out of date — needs a connection.')).toHaveCount(0);
});

test('reduced motion renders charts in their final state, and normal motion does not claim it', async ({ page }) => {
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  await openMilestone(page, slug, 'ORBIT', f.beta);
  await expect(page.getByRole('figure', { name: /Burndown/ })).not.toHaveAttribute('data-motion', 'reduced');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await expect(page.getByRole('figure', { name: /Burndown/ })).toHaveAttribute('data-motion', 'reduced');
});

test('phone: the milestone page fits 375 px without sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);
  await openMilestone(page, slug, 'ORBIT', f.beta);
  await expect(page.getByTestId('forecast-summary')).toContainText('On track');
  await page.getByRole('button', { name: /Scope changes/ }).click();
  await expect(page.getByRole('list', { name: 'Scope changes' })).toBeVisible();
  const main = page.locator('main');
  expect(await main.evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0);
  const chart = page.getByRole('figure', { name: /Burndown/ });
  const box = (await chart.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  await shot(page, 'insights-milestone-phone');
});
