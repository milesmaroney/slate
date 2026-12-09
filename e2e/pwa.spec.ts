import type { Page } from '@playwright/test';
import { BASE, expect, test, connection, createIssue, createProject, issueLink, issueSaved, shot, signUp } from './helpers';

// The PWA spec needs the service worker; say so even though 'allow' is Playwright's default.
test.use({ serviceWorkers: 'allow' });

/** The page is controlled by an activated service worker. */
async function controlled(page: Page) {
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state ?? null), { timeout: 10_000 }).toBe('activated');
}

test('the manifest is valid and names three PNG icons', async ({ request }) => {
  const res = await request.get('/manifest.webmanifest');
  expect(res.status()).toBe(200);
  const manifest = (await res.json()) as {
    name: string;
    display: string;
    theme_color: string;
    background_color: string;
    start_url: string;
    scope: string;
    icons: { src: string; sizes: string; type: string; purpose?: string }[];
  };
  expect(manifest).toMatchObject({ name: 'Slate', display: 'standalone', theme_color: '#07080d', background_color: '#07080d', start_url: '/', scope: '/' });
  expect(manifest.icons.map((i) => [i.src, i.sizes, i.purpose ?? 'any'])).toEqual([
    ['/icon-192.png', '192x192', 'any'],
    ['/icon-512.png', '512x512', 'any'],
    ['/icon-maskable-512.png', '512x512', 'maskable'],
  ]);
  for (const icon of manifest.icons) {
    const r = await request.get(icon.src);
    expect(r.status(), icon.src).toBe(200);
    // Content type matters: an unknown path falls back to index.html with a 200.
    expect(r.headers()['content-type'], icon.src).toContain('image/png');
  }
  // Browsers must re-check the worker script, never trust a cached copy.
  const sw = await request.get('/sw.js');
  expect(sw.status()).toBe(200);
  expect(sw.headers()['content-type']).toContain('javascript');
  expect(sw.headers()['cache-control']).toContain('no-cache');
  const source = await sw.text();
  expect(source).not.toContain('__PRECACHE__');
  expect(source).toMatch(/slate-shell-/);
  // public/_headers configures the asset server; it is not itself a file anyone can fetch.
  expect((await request.get('/_headers')).headers()['content-type']).toContain('text/html');
});

test('the service worker controls the page; offline, the shell and cached replica load and /api is never served from it', async ({ page, context }) => {
  await signUp(page);
  await createProject(page, 'Fleetdeck', 'FLEETDECK');
  await createIssue(page, 'Tray menu');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await controlled(page);
  await expect(issueLink(page, 'Tray menu')).toBeVisible();
  await expect(connection(page)).toHaveText('Online');
  await issueSaved(page, 'Tray menu');

  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) urls.push(`${name} ${new URL(req.url).pathname}`);
    return urls;
  });
  expect(cached.every((u) => u.startsWith('slate-shell-'))).toBe(true);
  expect(cached.some((u) => u.endsWith(' /'))).toBe(true);
  expect(cached.some((u) => / \/assets\/.+\.js$/.test(u))).toBe(true);
  expect(cached.filter((u) => /\/(api|mcp|oauth|authorize|\.well-known)\b/.test(u))).toEqual([]);

  await context.setOffline(true);
  await page.reload();
  await expect(issueLink(page, 'Tray menu')).toBeVisible({ timeout: 10_000 });
  await expect(connection(page)).toHaveText(/Offline/);
  // The worker leaves /api alone, so offline it fails like any network request.
  const api = await page.evaluate(() => fetch('/api/me').then((r) => `served ${r.status}`, () => 'rejected'));
  expect(api).toBe('rejected');
  await shot(page, '2d-09-pwa-offline');
  // Any SPA route opens from the cached shell offline.
  expect((await page.goto('/login'))?.fromServiceWorker()).toBe(true);
  await expect(page.getByLabel('Email')).toBeVisible();
  // A navigation to a Worker route (an OAuth consent page) is not answered with the cached shell: it fails offline.
  await expect(page.goto('/authorize?client_id=x')).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/);
  await context.setOffline(false);
});

/** Signed up, and a reload later the page is controlled by the service worker. */
async function signedUpUnderWorker(page: Page) {
  const account = await signUp(page);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await controlled(page);
  return account;
}

const marked = (page: Page) => page.evaluate(() => (window as unknown as { marker?: boolean }).marker ?? false);
const mark = (page: Page) => page.evaluate(() => ((window as unknown as { marker: boolean }).marker = true));

test('a waiting worker for another bundle shows "Update ready — reload", and Reload activates it', async ({ page, context }) => {
  await signedUpUnderWorker(page);
  await expect(page.getByText('Update ready — reload')).toHaveCount(0);

  // A second version for another bundle: a new script URL for the same scope (it installs and waits) whose precache
  // no longer holds the entry script this page runs, as after a deploy.
  const entry = await page.evaluate(() => new URL(document.querySelector<HTMLScriptElement>('script[type="module"][src]')!.src).pathname);
  await context.route('**/sw.js?v=2', async (route) => {
    const body = await (await route.fetch()).text();
    const list = JSON.parse(body.match(/const PRECACHE = (\[.*?\]);/)![1]) as string[];
    expect(list).toContain(entry);
    const other = body
      .replace(/const PRECACHE = \[.*?\];/, `const PRECACHE = ${JSON.stringify(list.filter((u) => u !== entry))};`)
      .replace(/slate-shell-\$\{"[0-9a-f]+"\}/, 'slate-shell-${"e2e-other"}');
    await route.fulfill({ body: other, headers: { 'content-type': 'text/javascript' } });
  });
  await page.evaluate(() => navigator.serviceWorker.register('/sw.js?v=2', { updateViaCache: 'none' }));
  const toast = page.getByRole('status').filter({ hasText: 'Update ready — reload' });
  await expect(toast).toBeVisible({ timeout: 10_000 });
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.scriptURL)).toMatch(/sw\.js\?v=2$/);
  // Still the old worker until the person asks.
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/sw\.js$/);

  await mark(page);
  const reloaded = page.waitForEvent('load');
  await toast.getByRole('button', { name: 'Reload' }).click();
  await reloaded;
  expect(await marked(page)).toBe(false);
  await controlled(page);
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/sw\.js\?v=2$/);
  await expect(page.getByText('Update ready — reload')).toHaveCount(0);
});

test('a waiting worker for the bundle this page already runs takes over quietly: no prompt, no reload', async ({ page }) => {
  await signedUpUnderWorker(page);
  await mark(page);
  // The same script under another URL: a new worker whose precache is this page's own bundle (a page loaded fresh
  // from the network after a deploy, while an older tab kept the old worker in charge).
  await page.evaluate(() => navigator.serviceWorker.register('/sw.js?v=2', { updateViaCache: 'none' }));
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? ''), { timeout: 10_000 }).toMatch(/sw\.js\?v=2$/);
  await controlled(page);
  expect(await marked(page)).toBe(true);
  await expect(page.getByText('Update ready — reload')).toHaveCount(0);
});

test('a waiting worker that holds this page’s entry script but not its stylesheet is another bundle: it prompts', async ({ page, context }) => {
  await signedUpUnderWorker(page);
  const stylesheet = await page.evaluate(() => new URL(document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="/assets/"]')!.href).pathname);
  const entry = await page.evaluate(() => new URL(document.querySelector<HTMLScriptElement>('script[type="module"][src]')!.src).pathname);
  await context.route('**/sw.js?v=css', async (route) => {
    const body = await (await route.fetch()).text();
    const list = JSON.parse(body.match(/const PRECACHE = (\[.*?\]);/)![1]) as string[];
    expect(list).toContain(stylesheet);
    const other = body
      .replace(/const PRECACHE = \[.*?\];/, `const PRECACHE = ${JSON.stringify(list.filter((u) => u !== stylesheet))};`)
      .replace(/slate-shell-\$\{"[0-9a-f]+"\}/, 'slate-shell-${"e2e-css"}');
    expect(other).toContain(entry);
    await route.fulfill({ body: other, headers: { 'content-type': 'text/javascript' } });
  });
  await mark(page);
  await page.evaluate(() => navigator.serviceWorker.register('/sw.js?v=css', { updateViaCache: 'none' }));
  await expect(page.getByRole('status').filter({ hasText: 'Update ready — reload' })).toBeVisible({ timeout: 10_000 });
  // Not taken over quietly: the old worker is still in charge and the page never reloaded.
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/sw\.js$/);
  expect(await marked(page)).toBe(true);
});

test('a new worker whose precache gets a bad response fails to install, so the browser tries again later', async ({ page, context }) => {
  await signedUpUnderWorker(page);
  const install = (url: string) =>
    page.evaluate(async (url) => {
      const registration = await navigator.serviceWorker.register(url, { updateViaCache: 'none' });
      const worker = registration.installing ?? registration.waiting;
      if (!worker) return 'none';
      await new Promise<void>((resolve) => {
        const settled = () => (worker.state === 'installed' || worker.state === 'activated' || worker.state === 'redundant') && resolve();
        worker.addEventListener('statechange', settled);
        settled();
      });
      return worker.state;
    }, url);

  // A missing hashed asset answered by the SPA fallback (200, index.html), as when a deploy races the install.
  await context.route('**/assets/MarkdownEditor-*.js', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Slate</title>' }));
  expect(await install('/sw.js?v=html')).toBe('redundant');
  await context.unroute('**/assets/MarkdownEditor-*.js');
  // Not ok.
  await context.route('**/assets/MarkdownEditor-*.js', (route) => route.fulfill({ status: 503, body: 'unavailable' }));
  expect(await install('/sw.js?v=503')).toBe('redundant');
  await context.unroute('**/assets/MarkdownEditor-*.js');
  // The old worker stays in charge, with no prompt.
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/sw\.js$/);
  await expect(page.getByText('Update ready — reload')).toHaveCount(0);
});

test('a 200 from /api/me that is not Slate (a captive portal) is not remembered; the remembered account still opens', async ({ page, context }) => {
  await signedUpUnderWorker(page);
  const remembered = () => page.evaluate(() => JSON.parse(localStorage.getItem('slate:me') ?? 'null') as { me?: { user?: { id?: string } }; rememberedAt?: number } | null);
  const before = await remembered();
  expect(before?.me?.user?.id).toBeTruthy();

  await context.route('**/api/me', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Sign in to the cafe Wi-Fi</body></html>' }));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Create your first project' })).toBeVisible();
  expect(await remembered()).toEqual(before);
  await context.unroute('**/api/me');
});

test('a session the server ended forgets the remembered account: offline, its workspace no longer opens', async ({ page, context }) => {
  await signedUpUnderWorker(page);
  await createProject(page, 'Fleetdeck', 'FLEETDECK');
  await createIssue(page, 'Tray menu');
  await issueSaved(page, 'Tray menu');
  const workspace = page.url();

  // Ended on the server (as sign-out elsewhere or a removed passkey would): the open tab is told and goes to sign-in.
  const res = await page.request.post('/api/auth/signout', { data: {}, headers: { origin: BASE } });
  expect(res.ok()).toBe(true);
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
  expect(await page.evaluate(() => localStorage.getItem('slate:me'))).toBeNull();

  await context.setOffline(true);
  await page.goto(workspace);
  await expect(page.getByRole('alert')).toContainText("You're offline");
  await expect(page.getByText('Tray menu')).toHaveCount(0);
  await context.setOffline(false);
});

test('offline launch is refused once the account was last confirmed online more than 14 days ago, or never dated', async ({ page, context }) => {
  await signedUpUnderWorker(page);
  await createProject(page, 'Fleetdeck', 'FLEETDECK');
  await createIssue(page, 'Tray menu');
  await issueSaved(page, 'Tray menu');
  const workspace = page.url();
  const DAY = 24 * 3600 * 1000;
  type Stored = { me: unknown; rememberedAt: number };
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('slate:me') ?? 'null') as { me: unknown; rememberedAt: number } | null);
  // Confirmed online just now.
  expect(stored?.rememberedAt).toBeGreaterThan(Date.now() - 60_000);
  const rememberAs = (value: unknown) => page.evaluate((v) => localStorage.setItem('slate:me', JSON.stringify(v)), value);
  // Offline first, so no online /api/me can date it afresh before the reload.
  const openOfflineRemembering = async (value: unknown) => {
    await context.setOffline(true);
    await rememberAs(value);
    await page.goto(workspace);
  };

  // 13 days without a check still opens offline.
  await openOfflineRemembering({ ...stored, rememberedAt: Date.now() - 13 * DAY } satisfies Stored);
  await expect(issueLink(page, 'Tray menu')).toBeVisible({ timeout: 10_000 });
  await context.setOffline(false);

  // 15 days: the workspace doesn't open, though the replica is still on the device.
  await openOfflineRemembering({ ...stored, rememberedAt: Date.now() - 15 * DAY } satisfies Stored);
  await expect(page.getByRole('alert')).toContainText("You're offline. Connect to the internet to open Slate.");
  await expect(page.getByText('Tray menu')).toHaveCount(0);
  await shot(page, '2d-09-pwa-offline-expired');
  await context.setOffline(false);

  // An account remembered before the date was stored (the bare /api/me answer) counts as expired.
  await openOfflineRemembering(stored!.me);
  await expect(page.getByRole('alert')).toContainText("You're offline");
  await expect(page.getByText('Tray menu')).toHaveCount(0);
  await context.setOffline(false);

  // Back online, the next /api/me dates it afresh and the workspace opens.
  await page.goto(workspace);
  await expect(issueLink(page, 'Tray menu')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (JSON.parse(localStorage.getItem('slate:me') ?? 'null') as { rememberedAt?: number } | null)?.rememberedAt ?? 0)).toBeGreaterThan(Date.now() - 60_000);
});
