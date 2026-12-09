import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { RUN_DIR, editorsReady, expect, shot, signUp, test } from './helpers';
import { seedOrbit } from './fixtures/history';

/** SLATE-94: Settings → Appearance (System / Light / Dark), per device, applied before first paint. */

const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
const chrome = (page: Page) => page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute('content'));
const radio = (page: Page, name: string) => page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name, exact: true });

/** WCAG contrast of the page's text tokens against its background, read from the live computed styles. */
function contrasts(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('span');
    document.body.append(probe);
    const rgb = (token: string) => {
      probe.style.color = `var(--color-${token})`;
      return getComputedStyle(probe).color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    };
    const lum = ([r, g, b]: number[]) => {
      const c = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
    };
    const bg = lum(rgb('ink'));
    const ratio = (t: string) => {
      const l = lum(rgb(t));
      return Math.round(((Math.max(l, bg) + 0.05) / (Math.min(l, bg) + 0.05)) * 100) / 100;
    };
    const out = Object.fromEntries(['fg', 'muted', 'faint', 'violet', 'cyan', 'mint', 'amber', 'rose', 'pink'].map((t) => [t, ratio(t)]));
    probe.remove();
    return out;
  });
}

const report: Record<string, unknown> = {};
test.afterEach(async ({}, info) => {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(path.join(RUN_DIR, 'theme-report.json'), JSON.stringify({ test: info.title, status: info.status, ...report }, null, 2));
});

test('Appearance: Light, Dark and System, remembered on the device, in every tab, before first paint', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  const { slug } = await signUp(page);
  const f = await seedOrbit(page, slug);

  // Dark is the default, as before light mode existed.
  await page.goto(`/w/${slug}/settings`);
  const appearance = page.getByRole('region', { name: 'Appearance' });
  await expect(appearance).toBeVisible();
  await expect(radio(page, 'Dark')).toHaveAttribute('aria-checked', 'true');
  expect(await theme(page)).toBe('dark');
  expect(await chrome(page)).toBe('#07080d');
  // The settings nav lists the section.
  await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Appearance' })).toBeVisible();
  report.dark = await contrasts(page);

  // Light applies at once, and the browser chrome follows.
  await radio(page, 'Light').click();
  await expect(radio(page, 'Light')).toHaveAttribute('aria-checked', 'true');
  expect(await theme(page)).toBe('light');
  expect(await chrome(page)).toBe('#f4f5f9');
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(244, 245, 249)');
  const light = await contrasts(page);
  report.light = light;
  // Body text AAA, secondary text AA, the faintest metadata no worse than dark mode's.
  expect(light.fg).toBeGreaterThanOrEqual(7);
  expect(light.muted).toBeGreaterThanOrEqual(4.5);
  expect(light.faint).toBeGreaterThanOrEqual((report.dark as Record<string, number>).faint);
  for (const accent of ['violet', 'cyan', 'pink', 'mint', 'amber', 'rose']) expect(light[accent], accent).toBeGreaterThanOrEqual(4.5);
  await shot(page, 'light-settings', { settle: true });

  // Another tab follows the choice.
  const other = await context.newPage();
  await other.goto(`/w/${slug}/inbox`);
  expect(await theme(other)).toBe('light');
  await radio(page, 'Dark').click();
  await expect.poll(() => theme(other)).toBe('dark');
  await radio(page, 'Light').click();
  await expect.poll(() => theme(other)).toBe('light');
  await other.close();

  // A reload is light from its first paint: the inline script set it before the app's bundle ran.
  await page.reload({ waitUntil: 'commit' });
  await page.waitForEvent('domcontentloaded');
  expect(await page.evaluate(() => [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor])).toEqual(['light', 'rgb(244, 245, 249)']);
  await expect(radio(page, 'Light')).toHaveAttribute('aria-checked', 'true');

  // The app in light, page by page.
  const pages: [string, string][] = [
    ['issues', `/w/${slug}/p/ORBIT`],
    ['issue', `/w/${slug}/i/ORBIT-1`],
    ['milestone', `/w/${slug}/p/ORBIT/m/${f.beta}`],
    ['milestones', `/w/${slug}/p/ORBIT/milestones`],
    ['project-insights', `/w/${slug}/p/ORBIT/insights`],
    ['workspace-insights', `/w/${slug}/insights`],
    ['my-issues', `/w/${slug}/my`],
  ];
  const visit = async (mode: string) => {
    for (const [name, url] of pages) {
      await page.goto(url);
      if (name === 'issue') await editorsReady(page);
      else await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
      // Charts: the lazy chunk and the history fetch, then the (reduced-motion) draw.
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(name.includes('insights') || name.startsWith('milestone') ? 1500 : 400);
      await shot(page, `${mode}-${name}`, { settle: true });
    }
    await page.goto(`/w/${slug}/p/ORBIT`);
    await page.getByRole('button', { name: 'Display' }).click();
    await page.getByRole('menuitemradio', { name: 'Board', exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: 'Board' })).toBeVisible();
    await shot(page, `${mode}-board`, { settle: true });
    await page.getByRole('button', { name: 'Display' }).click();
    await page.getByRole('menuitemradio', { name: 'List', exact: true }).click();
    await page.keyboard.press('Escape');
    // The palette (a raised popover over the page).
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByRole('dialog').first()).toBeVisible();
    await shot(page, `${mode}-palette`, { settle: true });
    await page.keyboard.press('Escape');
  };
  await visit('light');

  // System follows the OS, live.
  await page.goto(`/w/${slug}/settings`);
  await radio(page, 'System').click();
  await expect(radio(page, 'System')).toHaveAttribute('aria-checked', 'true');
  expect(await theme(page)).toBe('dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => theme(page)).toBe('light');
  await page.reload();
  expect(await theme(page)).toBe('light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => theme(page)).toBe('dark');
  expect(await chrome(page)).toBe('#07080d');

  // Dark, for comparison: unchanged from before light mode.
  await radio(page, 'Dark').click();
  await visit('dark');
});
