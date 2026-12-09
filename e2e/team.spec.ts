import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { SCHEMA_VERSION } from '../shared/schema-version';
import { inviteAndAccept, recordStep, resetSteps, writeReport } from './fixtures/team';
import { daysAgo, mutateAt } from './fixtures/history';
import { BASE, createIssue, createProject, createTokenInUi, editTitle, editorsReady, escapeRegex, expect, issueRow, mcpClient, shot, signUp, test, tool, uniqueEmail } from './helpers';

const PIXEL = path.join('e2e', 'fixtures', 'pixel.png');
const KEY = 'ANY';
const hex8 = () => crypto.randomUUID().slice(0, 8);
const origin = (page: Page) => new URL(page.url()).origin;
const inboxGrid = (page: Page) => page.getByRole('grid', { name: 'Inbox' });
const membersList = (page: Page) => page.getByRole('region', { name: 'Workspace' }).getByRole('list', { name: 'Members' });

/** Shoots under `team/` and records the step (screenshot path is relative to the run directory). */
async function step(page: Page, n: number, name: string, text: string, extra: { mcp?: unknown; note?: string } = {}): Promise<void> {
  const file = `team/${String(n).padStart(2, '0')}-${name}`;
  await shot(page, file);
  recordStep(`${n}. ${text}`, { screenshot: `screens/${file}.png`, ...extra });
}

/** The workspace ids found in this browser's IndexedDB (replica, history and activity keys; pending edits). */
async function storedWorkspaces(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const found = new Set<string>();
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('slate:')) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const all = <T,>(store: string, kind: 'keys' | 'values') =>
          new Promise<T[]>((resolve, reject) => {
            const req = db.transaction(store).objectStore(store)[kind === 'keys' ? 'getAllKeys' : 'getAll']();
            req.onsuccess = () => resolve(req.result as T[]);
            req.onerror = () => reject(req.error);
          });
        for (const key of await all<string>('replicas', 'keys')) found.add(String(key).replace(/^(history|activity):/, ''));
        for (const row of await all<{ workspaceId: string }>('pending', 'values')) found.add(row.workspaceId);
      } finally {
        db.close();
      }
    }
    return [...found];
  });
}

// After each attempt, so the report carries that attempt's real status (afterEach sees it; afterAll doesn't).
test.afterEach(async ({}, testInfo) => {
  await writeReport(testInfo);
});

test('Miles brings Dillon into Anytime', async ({ page: miles, browser }) => {
  test.setTimeout(240_000);
  resetSteps();

  // 1. Miles creates Anytime and moves a seeded project (history plus an attachment) into it.
  const { slug: personal } = await signUp(miles, uniqueEmail('miles'));
  await createProject(miles, 'Anytime app', KEY);
  await createIssue(miles, 'First issue');
  await createIssue(miles, 'Second issue');
  const snap = await miles.evaluate(async (slug) => (await fetch(`/api/w/${slug}/snapshot`)).json(), personal) as {
    rows: { projects: { id: string; key: string }[]; statuses: { id: string; projectId: string; name: string }[]; issues: { id: string; projectId: string; number: number; title: string }[] };
  };
  const project = snap.rows.projects.find((p) => p.key === KEY)!;
  const issues = snap.rows.issues.filter((i) => i.projectId === project.id).sort((a, b) => a.number - b.number);
  const status = (name: string) => snap.rows.statuses.find((s) => s.projectId === project.id && s.name === name)!.id;
  const file = newId();
  const uploaded = await miles.evaluate(
    async ({ slug, file, b64 }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const res = await fetch(`/api/w/${slug}/files/${file}`, { method: 'PUT', headers: { 'content-type': 'image/png', 'x-file-name': 'pixel.png' }, body: bytes });
      return (await res.json()) as { url: string; r2Key: string; size: number; mime: string };
    },
    { slug: personal, file, b64: readFileSync(PIXEL).toString('base64') },
  );
  await mutateAt(miles, personal, [
    { at: daysAgo(3), mutation: { name: 'attachment.create', args: { id: file, issueId: issues[0].id, kind: 'file', title: 'pixel.png', url: uploaded.url, r2Key: uploaded.r2Key, size: uploaded.size, mime: uploaded.mime } } },
    { at: daysAgo(3), mutation: { name: 'issue.update', args: { id: issues[0].id, description: `The screen:\n\n![pixel.png](${uploaded.url})` } } },
    { at: daysAgo(2), mutation: { name: 'issue.update', args: { id: issues[0].id, statusId: status('In Progress') } } },
    { at: daysAgo(1), mutation: { name: 'issue.update', args: { id: issues[0].id, statusId: status('In Review') } } },
  ]);
  const created = await miles.request.post('/api/workspaces', { data: { name: 'Anytime' }, headers: { Origin: origin(miles) } });
  expect(created.status()).toBe(201);
  const anytime = ((await created.json()) as { workspace: { id: string; slug: string } }).workspace;

  await miles.goto(`/w/${personal}/p/${KEY}/settings`);
  await miles.getByRole('button', { name: 'Move to another workspace…' }).click();
  const moveDialog = miles.getByRole('dialog', { name: 'Move Anytime app to another workspace' });
  await expect(moveDialog.getByLabel('Workspace')).toHaveValue(anytime.slug);
  await moveDialog.getByRole('button', { name: 'Move project' }).click();
  await expect(miles).toHaveURL(new RegExp(`/w/${anytime.slug}/p/${KEY}`), { timeout: 15_000 });
  await miles.goto(`/w/${anytime.slug}/p/${KEY}`);
  for (const issue of issues) await expect(miles.getByRole('row', { name: new RegExp(`^${KEY}-${issue.number} ${issue.title}`) })).toBeVisible();
  await miles.goto(`/w/${anytime.slug}/i/${KEY}-1`);
  await editorsReady(miles);
  const img = miles.getByRole('textbox', { name: 'Description' }).locator(`img[src="/api/w/${anytime.slug}/files/${file}"]`);
  await expect(img).toHaveCount(1);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
  await expect(miles.getByRole('region', { name: 'Activity' })).toContainText('In Progress → In Review');
  await miles.goto(`/w/${personal}/i/${KEY}-1`);
  await expect(miles).toHaveURL(new RegExp(`/w/${anytime.slug}/i/${KEY}-1$`));
  await miles.goto(`/w/${anytime.slug}/i/${KEY}-1`);
  await editorsReady(miles);
  await step(miles, 1, 'moved-project', 'Miles moved Anytime app into Anytime: same ids, history, image; the old issue URL redirects.');

  // 2. Miles invites Dillon, who signs up through the outbox link and lands in Anytime.
  const tag = hex8();
  const dillonEmail = `dillon-${tag}@example.test`;
  const dillonName = `Dillon ${tag.replace(/\b\w/, (c) => c.toUpperCase())}`;
  const dillon = await (await browser.newContext()).newPage();
  await inviteAndAccept(miles, dillon, anytime.slug, dillonEmail);
  await expect(dillon.getByRole('button', { name: 'Anytime' }).first()).toBeVisible();
  await dillon.goto(`/w/${personal}`);
  await expect(dillon.getByText('Workspace not found.')).toBeVisible();
  const foreign = await dillon.request.get(`/api/w/${personal}/snapshot`);
  expect(foreign.status()).toBe(404);
  await step(dillon, 2, 'dillon-no-personal', 'Dillon joined Anytime by invite; Miles\'s personal workspace is "Workspace not found." and its snapshot is 404.', { note: `snapshot status ${foreign.status()}` });
  await dillon.goto(`/w/${anytime.slug}/p/${KEY}`);
  await expect(issueRow(dillon, 'Second issue')).toBeVisible();

  // 3. Miles assigns an issue to Dillon; it is in Dillon's My Issues.
  await miles.goto(`/w/${anytime.slug}/i/${KEY}-2`);
  await expect(miles.getByRole('button', { name: /^Assignee: Unassigned$/ })).toBeVisible();
  await editorsReady(miles);
  await miles.keyboard.press('a');
  await miles.getByRole('listbox').getByRole('option').filter({ hasText: dillonName }).click();
  await expect(miles.getByRole('button', { name: new RegExp(`^Assignee: ${escapeRegex(dillonName)}$`) })).toBeVisible();
  await dillon.goto(`/w/${anytime.slug}/my`);
  await expect(issueRow(dillon, 'Second issue')).toBeVisible();
  await step(dillon, 3, 'my-issues', 'Miles assigned Second issue to Dillon; it is in his My Issues.');

  // 4. Dillon edits that issue's title; Miles's Inbox shows the change by Dillon.
  await dillon.goto(`/w/${anytime.slug}/i/${KEY}-2`);
  await editTitle(dillon, 'Second issue, tightened');
  await miles.goto(`/w/${anytime.slug}/inbox`);
  const inboxRow = inboxGrid(miles).getByRole('row', { name: new RegExp(`^${KEY}-2 `) });
  await expect(inboxRow).toContainText('Second issue, tightened');
  await expect(inboxRow).toContainText(dillonName);
  await step(miles, 4, 'inbox-dillon', 'Dillon retitled Second issue; Miles\'s Inbox shows it by Dillon.');

  // 5. A member sees no admin controls, and a hand-made socket mutation is rejected.
  await dillon.goto(`/w/${anytime.slug}/p/${KEY}/settings`);
  await expect(dillon.getByRole('button', { name: 'New project' })).toBeDisabled();
  await expect(dillon.getByRole('region', { name: 'Statuses' }).getByRole('button', { name: 'Add status' }).first()).toBeDisabled();
  await dillon.goto(`/w/${anytime.slug}/settings`);
  await expect(dillon.getByRole('region', { name: 'Workspace' }).getByRole('heading', { name: 'Invite by email' })).toHaveCount(0);
  await expect(dillon.getByRole('region', { name: 'Workspace' }).getByLabel('Name')).toBeDisabled();
  const frames = await dillon.evaluate(
    ({ slug, schemaVersion, statuses, mid, id }) =>
      new Promise<{ t: string; mid?: string; code?: string; message?: string }[]>((resolve, reject) => {
        const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/w/${slug}/sync`);
        const seen: { t: string; mid?: string; code?: string; message?: string }[] = [];
        let sent = false;
        const timer = setTimeout(() => reject(new Error(`no reject; frames: ${JSON.stringify(seen)}`)), 10_000);
        ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', seq: 0, schemaVersion }));
        ws.onmessage = (e) => {
          const frame = JSON.parse(String(e.data));
          seen.push({ t: frame.t, mid: frame.mid, code: frame.code, message: frame.message });
          if (frame.t === 'reset') {
            // A fresh replica is behind the log: fetch the snapshot's seq and say hello again, as the app does.
            void fetch(`/api/w/${slug}/snapshot`)
              .then((r) => r.json())
              .then((snap: { seq: number }) => ws.send(JSON.stringify({ t: 'hello', seq: snap.seq, schemaVersion })));
          }
          if (frame.t === 'ready' && !sent) {
            sent = true;
            ws.send(JSON.stringify({ t: 'mutate', mid, name: 'project.create', args: { id, name: 'Sneaky', key: 'SNK', statusIds: statuses } }));
          }
          if (frame.t === 'reject' || frame.t === 'ack') {
            clearTimeout(timer);
            ws.close();
            resolve(seen);
          }
        };
        ws.onerror = () => reject(new Error('socket error'));
      }),
    { slug: anytime.slug, schemaVersion: SCHEMA_VERSION, statuses: DEFAULT_STATUSES.map(() => newId()), mid: crypto.randomUUID(), id: newId() },
  );
  const rejected = frames.find((f) => f.t === 'reject')!;
  expect(rejected).toMatchObject({ code: 'forbidden', message: 'Only workspace admins can do that.' });
  await step(dillon, 5, 'member-controls', 'Dillon has no New project, Statuses editor or invite form; a hand-made project.create is rejected.', { mcp: rejected });

  // 6. Miles promotes Dillon; Dillon renames the workspace and Miles sees it; Miles demotes him.
  await miles.goto(`/w/${anytime.slug}/settings`);
  const dillonRow = membersList(miles).getByRole('listitem').filter({ hasText: dillonEmail });
  await dillonRow.getByRole('button', { name: /^Role for / }).click();
  await miles.getByRole('menuitemradio', { name: 'Admin' }).click();
  const dName = dillon.getByRole('region', { name: 'Workspace' }).getByLabel('Name');
  await expect(dName).toBeEnabled();
  await dName.fill('Anytime HQ');
  await dillon.getByRole('region', { name: 'Workspace' }).getByRole('button', { name: 'Save' }).click();
  await expect(miles.getByRole('button', { name: 'Anytime HQ' }).first()).toBeVisible();
  await step(miles, 6, 'renamed', 'Miles promoted Dillon; Dillon renamed the workspace to Anytime HQ; Miles sees it.');
  await dillonRow.getByRole('button', { name: /^Role for / }).click();
  await miles.getByRole('menuitemradio', { name: 'Member' }).click();
  await expect(dName).toBeDisabled();

  // 7. Dillon's Read token cannot write; at Edit it can, and the change is Reader (Dillon) in Miles's Inbox.
  const token = await createTokenInUi(dillon, 'Reader', 'read');
  const agent = await mcpClient(token);
  let readOnlyText = '';
  try {
    await tool(agent, 'create_issue', { project: KEY, title: 'Filed by Reader' });
  } catch (e) {
    readOnlyText = (e as Error).message;
  }
  expect(readOnlyText).toContain('This connection is read-only. Change its access in Slate → Settings → API tokens.');
  const level = dillon.getByLabel(/^Access for Reader \(slate_/);
  await level.selectOption('edit');
  await expect(level).toHaveValue('edit');
  const filed = await tool(agent, 'create_issue', { project: KEY, title: 'Filed by Reader' });
  expect(filed.id).toMatch(new RegExp(`^${KEY}-\\d+$`));
  await miles.goto(`/w/${anytime.slug}/inbox`);
  const readerRow = inboxGrid(miles).getByRole('row', { name: new RegExp(`^${filed.id} `) });
  await expect(readerRow).toContainText(`Reader (${dillonName}`);
  await step(miles, 7, 'reader-token', 'Dillon\'s Read token was refused create_issue; at Edit it filed an issue that Miles\'s Inbox shows by Reader (Dillon).', {
    mcp: { read: readOnlyText, edit: { id: filed.id } },
  });

  // 8. Miles removes Dillon: his tab toasts, moves to Personal and holds no Anytime replica; his token gets 401.
  await dillon.goto(`/w/${anytime.slug}/p/${KEY}`);
  await expect.poll(() => storedWorkspaces(dillon)).toContain(anytime.id);
  await miles.goto(`/w/${anytime.slug}/settings`);
  await dillonRow.getByRole('button', { name: /^Remove / }).click();
  await miles.getByRole('dialog', { name: /^Remove .+ from Anytime HQ\?$/ }).getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(dillon.getByText('You no longer have access to Anytime HQ.')).toBeVisible();
  await expect(dillon).not.toHaveURL(new RegExp(`/w/${anytime.slug}`));
  await expect(dillon.getByRole('button', { name: 'Personal' }).first()).toBeVisible();
  await expect.poll(() => storedWorkspaces(dillon)).not.toContain(anytime.id);
  const removed = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_issues', arguments: { project: KEY } } }),
  });
  expect(removed.status).toBe(401);
  const removedBody = await removed.text();
  expect(removedBody).toContain('invalid_token');
  await step(dillon, 8, 'removed', 'Miles removed Dillon: his tab toasted and moved to Personal with no Anytime replica; his token\'s next call is HTTP 401 invalid_token.', {
    mcp: { status: removed.status, body: removedBody.slice(0, 300) },
  });
  await agent.close().catch(() => {});
  await dillon.context().close();
});
