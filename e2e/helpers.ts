import { expect, test as base, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

/**
 * `test` with one addition: every context a spec opens with `browser.newContext()` is closed when the test
 * ends, so Playwright finalizes its video, and each page's video is attached to the test for the HTML report.
 */
export const test = base.extend<{ trackedContexts: void }>({
  trackedContexts: [
    async ({ browser }, use, testInfo) => {
      const contexts: BrowserContext[] = [];
      const videos: { name: string; video: NonNullable<ReturnType<Page['video']>> }[] = [];
      const original = browser.newContext.bind(browser);
      browser.newContext = (async (...args: Parameters<typeof original>) => {
        const ctx = await original(...args);
        const label = `browser-${contexts.length + 1}`;
        contexts.push(ctx);
        ctx.on('page', (page) => {
          const video = page.video();
          if (video) videos.push({ name: `${label}-page-${videos.length + 1}`, video });
        });
        return ctx;
      }) as typeof browser.newContext;
      try {
        await use();
      } finally {
        browser.newContext = original;
        await Promise.all(contexts.map((ctx) => ctx.close().catch(() => {})));
        for (const { name, video } of videos) {
          await testInfo.attach(`video-${name}`, { path: await video.path(), contentType: 'video/webm' });
        }
      }
    },
    { auto: true },
  ],
});

export { expect };

export const RUN_DIR = path.join('e2e-artifacts', process.env.SLATE_RUN ?? 'local');

export function uniqueEmail(tag: string): string {
  return `${tag}-${randomUUID().slice(0, 8)}@slate.test`;
}

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `settle` finishes CSS transitions and animations first (a route change's highlight, a drawer sliding in). */
export async function shot(page: Page, name: string, opts: { settle?: boolean } = {}): Promise<void> {
  await page.screenshot({ path: path.join(RUN_DIR, 'screens', `${name}.png`), fullPage: true, animations: opts.settle ? 'disabled' : 'allow' });
}

/**
 * An element's screenshot (a chart's card), under the run's `screens/`. Scrolls it into view first; animations
 * finished. `pad` takes that many pixels of the page around it too (an element with no frame of its own).
 */
export async function shotElement(locator: Locator, name: string, opts: { pad?: number } = {}): Promise<void> {
  const file = path.join(RUN_DIR, 'screens', `${name}.png`);
  await locator.scrollIntoViewIfNeeded();
  if (!opts.pad) {
    await locator.screenshot({ path: file, animations: 'disabled' });
    return;
  }
  const box = (await locator.boundingBox())!;
  const pad = opts.pad;
  await locator.page().screenshot({ path: file, animations: 'disabled', clip: { x: Math.max(box.x - pad, 0), y: Math.max(box.y - pad, 0), width: box.width + 2 * pad, height: box.height + 2 * pad } });
}

/** The lazy editor chunk has replaced every placeholder (they carry aria-busy) on the page, e.g. before a screenshot. */
export async function editorsReady(page: Page): Promise<void> {
  await expect(page.locator('[role="textbox"][aria-busy="true"]')).toHaveCount(0);
}

export async function enableVirtualAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

export async function requestLink(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByText('Check your email for a sign-in link.')).toBeVisible();
}

export async function waitForLink(page: Page, email: string): Promise<string> {
  let link = '';
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/dev/outbox?to=${encodeURIComponent(email)}`);
        const mail = (await res.json()) as { text: string } | null;
        link = mail?.text.match(/https?:\/\/\S+\/verify#token=[\w-]+/)?.[0] ?? '';
        return link;
      },
      { timeout: 5_000 },
    )
    .not.toBe('');
  return link;
}

export function slugFrom(url: string): string {
  return new URL(url).pathname.split('/')[2];
}

/** New account: email link, then a passkey on this page's virtual authenticator. */
export async function signUp(page: Page, email = uniqueEmail('user')) {
  const authenticator = await enableVirtualAuthenticator(page);
  await requestLink(page, email);
  await page.goto(await waitForLink(page, email));
  await page.getByRole('button', { name: 'Add passkey' }).click();
  await expect(page).toHaveURL(/\/w\/[^/]+/);
  return { email, slug: slugFrom(page.url()), authenticator };
}

/** Existing account on another device: email link, no passkey. */
export async function signInWithLink(page: Page, email: string): Promise<void> {
  await requestLink(page, email);
  await page.goto(await waitForLink(page, email));
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(page).toHaveURL(/\/w\/[^/]+/);
}

export async function createProject(page: Page, name: string, key: string): Promise<void> {
  await page.getByRole('button', { name: 'New project' }).click();
  const dialog = page.getByRole('dialog', { name: 'New project' });
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Key').fill(key);
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

export async function createIssue(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'New issue' }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByRole('button', { name: 'Create issue' }).click();
  await expect(issueRow(page, title)).toBeVisible();
  // The dialog hands focus back to its opener a moment after it closes; wait, so the next key goes to the list.
  await expect(page.getByRole('button', { name: 'New issue' })).toBeFocused();
}

/** The issue's row in the list: accessible name "<ID> <title>", `aria-selected`, `data-focused`, `data-group`. */
export function issueRow(page: Page, title: string) {
  return page.getByRole('row', { name: new RegExp(escapeRegex(title)) });
}

/** Kept for older specs: the link inside the issue's row. */
export function issueLink(page: Page, title: string) {
  return issueRow(page, title).getByRole('link');
}

export function groupHeader(page: Page, label: string) {
  return page.getByRole('rowheader', { name: new RegExp(`^${escapeRegex(label)}\\b`) });
}

export async function editTitle(page: Page, title: string): Promise<void> {
  const input = page.getByLabel('Title');
  await input.fill(title);
  await input.press('Enter');
}

/** On an issue page (or peek): opens the property chip whose name starts with `<name>:` and picks `value`. */
export async function setProperty(page: Page, name: string, value: string): Promise<void> {
  await page.getByRole('button', { name: new RegExp(`^${escapeRegex(name)}:`) }).click();
  // The current value's option also carries a "selected" check; "3" must not match "13".
  await page.getByRole('option', { name: new RegExp(`^${escapeRegex(value)}(?: selected)?$`) }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

/** On an issue page: Issue actions → Delete. The page then returns to the project's issues. */
export async function deleteIssue(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Issue actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
}

export function connection(page: Page) {
  return page.getByRole('status', { name: 'Connection' });
}

/** A replica as the tab saved it to IndexedDB. */
export interface SavedReplica {
  seq: number;
  rows: Record<string, any[]>;
}

/**
 * The replica last saved to this user's IndexedDB (written 300 ms after a change), or null before the first save.
 * Poll it instead of sleeping: `await expect.poll(async () => …(await savedReplica(page))…).toBe(…)`.
 * The page must be on a workspace (`/w/<slug>/…`): the replica is read by that workspace's id, which the app's
 * remembered `/api/me` (`slate:me`) maps from the slug. The store also holds other keys (the history cache).
 */
export async function savedReplica(page: Page): Promise<SavedReplica | null> {
  return page.evaluate(async () => {
    const slug = decodeURIComponent(location.pathname.match(/^\/w\/([^/]+)/)?.[1] ?? '');
    const me = JSON.parse(localStorage.getItem('slate:me') ?? 'null') as { me: { workspaces: { id: string; slug: string }[] } } | null;
    const workspaceId = me?.me.workspaces.find((w) => w.slug === slug)?.id;
    if (!workspaceId) throw new Error(`savedReplica: no remembered workspace for "${slug}" (is the page on /w/<slug>?)`);
    const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('slate:'))?.name;
    if (!name) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains('replicas')) return null;
      const saved = await new Promise<unknown>((resolve, reject) => {
        const req = db.transaction('replicas').objectStore('replicas').get(workspaceId);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return (saved ?? null) as { seq: number; rows: Record<string, unknown[]> } | null;
    } finally {
      db.close();
    }
  }) as Promise<SavedReplica | null>;
}

/** Waits until the saved replica holds a live issue with this title. */
export async function issueSaved(page: Page, title: string): Promise<void> {
  await expect
    .poll(async () => ((await savedReplica(page))?.rows.issues ?? []).some((i: { title: string; deletedAt: number | null }) => i.title === title && !i.deletedAt))
    .toBe(true);
}

export const BASE = 'http://localhost:8787';

/** A token with Manage access unless told otherwise, so specs can set projects up over MCP. */
export async function createTokenInUi(page: Page, name: string, access: 'read' | 'edit' | 'manage' = 'manage'): Promise<string> {
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByLabel('Token name').fill(name);
  await page.locator('form').filter({ hasText: 'Token name' }).locator('select').selectOption(access);
  await page.getByRole('button', { name: 'Create token' }).click();
  return (await page.getByRole('region', { name: 'New token' }).locator('code').textContent())!.trim();
}

export async function mcpClient(bearer: string): Promise<Client> {
  const client = new Client({ name: 'slate-e2e', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }));
  return client;
}

export async function tool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: unknown; content: Array<{ text?: string }> };
  if (result.isError) throw new Error(`${name}: ${result.content[0]?.text}`);
  return result.structuredContent;
}

export async function registerClient(name: string, redirectUri: string): Promise<string> {
  const res = await fetch(`${BASE}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: name, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

export function pkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizeUrl(clientId: string, redirectUri: string, challenge: string, state: string) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'slate', resource: `${BASE}/mcp` });
  return `${BASE}/authorize?${q}`;
}

export async function exchangeCode(clientId: string, redirectUri: string, code: string, verifier: string): Promise<string> {
  const res = await fetch(`${BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

/**
 * A real loopback listener standing in for the OAuth app's redirect URI. `page.route` cannot stand in for it: Chromium
 * does not route the redirect hop of the consent form's 302, so the browser would hit a closed port. An ephemeral port
 * keeps parallel workers from colliding.
 */
export async function callbackServer(): Promise<{ redirectUri: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('callback reached'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { redirectUri: `http://127.0.0.1:${port}/callback`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
