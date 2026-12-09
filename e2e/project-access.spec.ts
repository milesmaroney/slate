import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Page } from '@playwright/test';
import { newId } from '../shared/ids';
import { mutateAt } from './fixtures/history';
import { inviteAndAccept } from './fixtures/team';
import { changesIn, idbLeaks, isPlaceholder, leaks, rawSync, recordStep, resetSteps, summarizeFrames, writeReport } from './fixtures/access';
import { createProject, createTokenInUi, editorsReady, escapeRegex, expect, issueRow, mcpClient, savedReplica, shot, signUp, test, tool, uniqueEmail } from './helpers';

/*
 * SLATE-93, spec "Testing" steps 1–8: Miles (owner) restricts SECRET in a team workspace; Dillon (member) can't see or
 * reach it by UI, URL, socket, MCP or file link; Carol (member, joined after the restriction) replays the whole log and
 * gets nothing of SECRET. The artifact is `e2e-artifacts/<run>/project-access/report.json` plus the screenshots.
 */

const PIXEL = path.join('e2e', 'fixtures', 'pixel.png');
const OPEN = { name: 'Open work', key: 'OPEN' };
const SECRET = { name: 'Secret plans', key: 'SECRET' };
const WORD = 'Nightjar'; // in every SECRET title, comment and milestone name
const hex8 = () => crypto.randomUUID().slice(0, 8);
const origin = (page: Page) => new URL(page.url()).origin;
const nav = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
const projectLink = (page: Page, name: string) => nav(page).getByRole('link', { name: new RegExp(escapeRegex(name)) });

/** Shoots under `project-access/` and records the step (screenshot path is relative to the run directory). */
async function step(page: Page, n: number, name: string, text: string, extra: { frames?: unknown; mcp?: unknown; http?: unknown; note?: string } = {}): Promise<void> {
  const file = `project-access/${String(n).padStart(2, '0')}-${name}`;
  await shot(page, file);
  recordStep(`${n}. ${text}`, { screenshot: `screens/${file}.png`, ...extra });
}

/** An MCP call that may fail: the error text, or the structured result and text. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: unknown; content: Array<{ text?: string }> };
  return { isError: !!r.isError, text: r.content.map((c) => c.text ?? '').join('\n'), structured: r.structuredContent ?? null };
}

/** `seqs` is exactly from+1 … to, in order: nothing skipped, nothing repeated. */
const contiguous = (seqs: number[], from: number, to: number) => seqs.length === to - from && seqs.every((s, i) => s === from + 1 + i);

test.afterEach(async ({}, testInfo) => {
  await writeReport(testInfo);
});

test('a restricted member cannot see or reach a project by UI, URL, socket, MCP or file link', async ({ page: miles, browser }) => {
  test.setTimeout(300_000);
  resetSteps();

  // 1. Miles makes a team workspace with OPEN and SECRET. SECRET has an issue with a comment, an uploaded file (an
  //    attachment and an image in the description), a milestone, a relation to an OPEN issue, and an OPEN sub-issue
  //    under a SECRET parent. Dillon joins and sees both.
  await signUp(miles, uniqueEmail('miles'));
  const created = await miles.request.post('/api/workspaces', { data: { name: 'Anytime' }, headers: { Origin: origin(miles) } });
  expect(created.status()).toBe(201);
  const ws = ((await created.json()) as { workspace: { id: string; slug: string } }).workspace;
  await miles.goto(`/w/${ws.slug}`);
  await createProject(miles, OPEN.name, OPEN.key);
  await createProject(miles, SECRET.name, SECRET.key);
  const snap = (await miles.evaluate(async (slug) => (await fetch(`/api/w/${slug}/snapshot`)).json(), ws.slug)) as {
    rows: { projects: { id: string; key: string }[]; statuses: { id: string; projectId: string; name: string }[] };
  };
  const sec = snap.rows.projects.find((p) => p.key === SECRET.key)!.id;
  const opn = snap.rows.projects.find((p) => p.key === OPEN.key)!.id;
  const inProgress = snap.rows.statuses.find((s) => s.projectId === sec && s.name === 'In Progress')!.id;
  const ids = { s1: newId(), s2: newId(), o1: newId(), o2: newId(), o3: newId(), milestone: newId(), comment: newId(), relation: newId(), file: newId() };
  const titles = { s1: `${WORD} launch plan`, s2: `${WORD} parent epic`, o1: 'Public roadmap', o2: 'Public child task', o3: 'Public move candidate' };
  const uploaded = await miles.evaluate(
    async ({ slug, file, b64 }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const res = await fetch(`/api/w/${slug}/files/${file}`, { method: 'PUT', headers: { 'content-type': 'image/png', 'x-file-name': 'pixel.png' }, body: bytes });
      return (await res.json()) as { url: string; r2Key: string; size: number; mime: string };
    },
    { slug: ws.slug, file: ids.file, b64: readFileSync(PIXEL).toString('base64') },
  );
  const t0 = Date.now() - 60_000;
  const seed = [
    { name: 'milestone.create', args: { id: ids.milestone, projectId: sec, name: `${WORD} beta` } },
    { name: 'issue.create', args: { id: ids.s1, projectId: sec, title: titles.s1 } },
    { name: 'issue.create', args: { id: ids.s2, projectId: sec, title: titles.s2 } },
    { name: 'issue.create', args: { id: ids.o1, projectId: opn, title: titles.o1 } },
    { name: 'issue.create', args: { id: ids.o2, projectId: opn, title: titles.o2, parentId: ids.s2 } },
    { name: 'issue.create', args: { id: ids.o3, projectId: opn, title: titles.o3 } },
    { name: 'attachment.create', args: { id: ids.file, issueId: ids.s1, kind: 'file', title: 'pixel.png', url: uploaded.url, r2Key: uploaded.r2Key, size: uploaded.size, mime: uploaded.mime } },
    { name: 'issue.update', args: { id: ids.s1, description: `The ${WORD} mock:\n\n![pixel.png](${uploaded.url})`, milestoneId: ids.milestone, statusId: inProgress } },
    { name: 'comment.create', args: { id: ids.comment, issueId: ids.s1, body: `${WORD} budget is 40k.` } },
    { name: 'relation.create', args: { id: ids.relation, issueId: ids.s1, relatedIssueId: ids.o1, kind: 'blocks' } },
  ];
  await mutateAt(miles, ws.slug, seed.map((mutation, i) => ({ at: t0 + i * 1000, mutation })));
  // What SECRET must never leak: its id, key, name, every id and title in it, and the file. S2's id may appear only as
  // OPEN-2's parentId (a visible issue keeps its parentId; the UI shows it as a hidden parent).
  const needles = [sec, SECRET.key, SECRET.name, WORD, ids.s1, ids.s2, ids.milestone, ids.comment, ids.relation, ids.file];
  const allowParent = [ids.s2];

  const tag = hex8();
  const dillonEmail = `dillon-${tag}@example.test`;
  const dillonName = `Dillon ${tag.replace(/\b\w/, (c) => c.toUpperCase())}`;
  const dillon = await (await browser.newContext()).newPage();
  await inviteAndAccept(miles, dillon, ws.slug, dillonEmail);
  await expect(projectLink(dillon, OPEN.name)).toBeVisible();
  await expect(projectLink(dillon, SECRET.name)).toBeVisible();
  // Fill the history cache (the project's Insights) and the activity cache (workspace Insights) while SECRET is open,
  // so the scan after the restriction proves they were dropped, not just never written.
  await dillon.goto(`/w/${ws.slug}/p/${SECRET.key}/insights`);
  await expect(dillon.getByText('Cumulative flow')).toBeVisible();
  await dillon.goto(`/w/${ws.slug}/insights`);
  await expect(dillon.getByRole('heading', { name: 'Activity' })).toBeVisible();
  await expect
    .poll(async () => {
      const found = await idbLeaks(dillon, [sec, ids.s1], allowParent);
      return ['replicas/' + ws.id, `replicas/history:${ws.id}`, `replicas/activity:${ws.id}`].filter((k) => found.some((l) => l.where.startsWith(k + '.') || l.where.startsWith(k + '['))).length;
    }, { timeout: 15_000 })
    .toBe(3);
  await step(dillon, 1, 'both-open', 'Miles made OPEN and SECRET (issue, comment, file attachment and image, milestone, relation to OPEN, OPEN sub-issue under a SECRET parent). Dillon joined and sees both; his replica, history and activity caches hold SECRET data (positive control for the scans below).');

  // 2. With Dillon's tab open, Miles restricts SECRET: Dillon's tab resets, SECRET leaves his sidebar, his IndexedDB
  //    holds nothing of SECRET, and the OPEN sub-issue shows its parent as hidden.
  await miles.goto(`/w/${ws.slug}/p/${SECRET.key}/settings`);
  const access = miles.getByRole('region', { name: 'Access' });
  await access.getByRole('radio', { name: 'Only admins and people you add' }).click();
  const confirm = miles.getByRole('dialog', { name: `Restrict ${SECRET.name}?` });
  await expect(confirm.getByRole('list', { name: 'People who will lose access' })).toContainText(dillonName);
  await confirm.getByRole('button', { name: 'Restrict' }).click();
  await expect(access.getByRole('radio', { name: 'Only admins and people you add' })).toBeChecked();
  await expect(projectLink(miles, SECRET.name).getByRole('img', { name: 'Only people added can see this' })).toBeVisible();
  await expect(projectLink(dillon, SECRET.name)).toHaveCount(0);
  await expect(projectLink(dillon, OPEN.name)).toBeVisible();
  // Wait for the reset to settle in IndexedDB (the replica save is debounced) before reading or reloading.
  await expect.poll(() => idbLeaks(dillon, needles, allowParent), { timeout: 15_000 }).toEqual([]);
  await dillon.goto(`/w/${ws.slug}/i/${OPEN.key}-2`);
  await expect(dillon.getByRole('button', { name: "Parent: In a project you don't have access to" })).toBeVisible();
  await expect(dillon.locator('body')).not.toContainText(WORD);
  await editorsReady(dillon);
  await step(dillon, 2, 'restricted', 'Miles restricted SECRET (confirm named Dillon). Dillon\'s tab reset: SECRET left his sidebar, his IndexedDB (replica, history, activity, pending) holds no SECRET id, key, name, title or file, and OPEN-2 shows "Parent: In a project you don\'t have access to".', {
    note: 'IndexedDB scan: 0 matches for SECRET needles (S2 allowed only as OPEN-2.parentId)',
  });

  // 3. Dillon opens SECRET's project URL and issue URLs directly: the same not-found as keys that never existed.
  await dillon.goto(`/w/${ws.slug}/p/${SECRET.key}`);
  await expect(dillon.getByText('Project not found')).toBeVisible();
  const projectNotFound = await dillon.locator('main').innerText();
  await dillon.goto(`/w/${ws.slug}/p/NOPE`);
  await expect(dillon.getByText('Project not found')).toBeVisible();
  expect((await dillon.locator('main').innerText()).replaceAll('NOPE', SECRET.key)).toBe(projectNotFound);
  for (const ref of [`${SECRET.key}-1`, ids.s1]) {
    await dillon.goto(`/w/${ws.slug}/i/${ref}`);
    await expect(dillon.getByText('Issue not found')).toBeVisible();
    await expect(dillon.locator('body')).not.toContainText(WORD);
  }
  const issueNotFound = await dillon.locator('main').innerText();
  await dillon.goto(`/w/${ws.slug}/i/NOPE-1`);
  await expect(dillon.getByText('Issue not found')).toBeVisible();
  expect(await dillon.locator('main').innerText()).toBe(issueNotFound);
  await dillon.goto(`/w/${ws.slug}/i/${SECRET.key}-1`);
  await expect(dillon.getByText('Issue not found')).toBeVisible();
  await step(dillon, 3, 'url-not-found', 'Dillon opened /p/SECRET, /i/SECRET-1 and /i/<SECRET-1 uuid>: "Project not found" / "Issue not found", the same page as /p/NOPE and /i/NOPE-1.');

  // 4. Raw sockets. Dillon's hello from 0 resets (older than his access change). Miles edits and comments on SECRET-1;
  //    a hello from the seq Dillon's tab reached gets them only as placeholders, contiguous. A hand-made mutate on
  //    SECRET-1 is not_found; a workspace label.create is forbidden. Carol, who joined after the restriction, replays
  //    the whole log from 0: placeholders only for SECRET, contiguous, nothing of SECRET in it.
  const fromZero = await rawSync(dillon, ws.slug, 0);
  expect(fromZero.at(-1)).toEqual({ t: 'reset', reason: 'access' });
  expect(changesIn(fromZero)).toEqual([]);

  await dillon.goto(`/w/${ws.slug}/p/${OPEN.key}`);
  await expect(issueRow(dillon, titles.o1)).toBeVisible();
  const serverSeq = async () => ((await (await miles.request.get(`/api/w/${ws.slug}/snapshot`)).json()) as { seq: number }).seq;
  const before = await serverSeq();
  await expect.poll(async () => (await savedReplica(dillon))?.seq ?? -1).toBe(before);
  const tabSeq = (await savedReplica(dillon))!.seq;
  await mutateAt(miles, ws.slug, [
    { at: Date.now(), mutation: { name: 'issue.update', args: { id: ids.s1, title: `${WORD} launch plan, revised` } } },
    { at: Date.now() + 1, mutation: { name: 'comment.create', args: { id: newId(), issueId: ids.s1, body: `${WORD} ships in March.` } } },
  ]);
  const after = await serverSeq();
  expect(after).toBeGreaterThan(tabSeq);
  const fromTab = await rawSync(dillon, ws.slug, tabSeq, [
    { name: 'issue.update', args: { id: ids.s1, title: 'Dillon was here' } },
    { name: 'label.create', args: { id: newId(), name: 'Sneaky', color: '#8b7bff', projectId: null } },
  ]);
  const caughtUp = changesIn(fromTab);
  expect(fromTab.find((f) => f.t === 'reset')).toBeUndefined();
  expect(contiguous(caughtUp.map((c) => c.seq), tabSeq, after)).toBe(true);
  expect(caughtUp.every(isPlaceholder)).toBe(true);
  expect(fromTab.find((f) => f.t === 'ready')).toEqual({ t: 'ready', seq: after });
  const rejects = fromTab.filter((f) => f.t === 'reject');
  expect(rejects.map((r) => r.code)).toEqual(['not_found', 'forbidden']);
  expect(rejects[1].message).toBe('Only workspace admins can do that.');
  expect(leaks(fromTab, needles.filter((n) => n !== ids.s1))).toEqual([]); // the not_found text names only the id Dillon sent
  await expect.poll(() => idbLeaks(dillon, needles, allowParent)).toEqual([]);

  const carolTag = hex8();
  const carol = await (await browser.newContext()).newPage();
  await inviteAndAccept(miles, carol, ws.slug, `carol-${carolTag}@example.test`);
  await expect(projectLink(carol, OPEN.name)).toBeVisible();
  await expect(projectLink(carol, SECRET.name)).toHaveCount(0);
  const carolSeq = await serverSeq();
  const carolFrames = await rawSync(carol, ws.slug, 0);
  const replay = changesIn(carolFrames);
  expect(carolFrames.find((f) => f.t === 'reset')).toBeUndefined();
  const carolReady = carolFrames.at(-1) as { t: string; seq: number };
  expect(carolReady.t).toBe('ready');
  expect(carolReady.seq).toBeGreaterThanOrEqual(carolSeq);
  expect(contiguous(replay.map((c) => c.seq), 0, carolReady.seq)).toBe(true);
  const placeholders = replay.filter(isPlaceholder).length;
  expect(placeholders).toBeGreaterThanOrEqual(seed.length);
  expect(replay.some((c) => c.entityType === 'issues' && c.entityId === ids.o1)).toBe(true);
  expect(leaks(replay, needles, allowParent)).toEqual([]);
  await shot(miles, 'project-access/04-miles-secret-edits');
  await step(carol, 4, 'raw-sockets', `Dillon's hello from 0: reset (access). From his tab's seq ${tabSeq}: Miles's SECRET edit and comment (seqs ${tabSeq + 1}..${after}) arrive only as placeholders, contiguous; a hand-made issue.update on SECRET-1 is not_found and a workspace label.create is forbidden. Carol (joined after the restriction) replays seqs 1..${carolReady.seq} contiguously, ${placeholders} placeholders, nothing of SECRET.`, {
    frames: {
      dillonFromZero: summarizeFrames(fromZero),
      dillonFromTab: summarizeFrames(fromTab),
      carolFromZero: summarizeFrames(carolFrames),
    },
  });

  // 5. Dillon's MCP token: list_projects, search_issues, get_issue show nothing of SECRET; SECRET-1 resolves as if it
  //    never existed; update_issue SECRET-1 is refused.
  await dillon.goto(`/w/${ws.slug}/settings`);
  const dillonToken = await createTokenInUi(dillon, 'Dillon agent', 'edit');
  const dAgent = await mcpClient(dillonToken);
  const projects = await call(dAgent, 'list_projects');
  const search = await call(dAgent, 'search_issues', {});
  const searchText = await call(dAgent, 'search_issues', { text: WORD });
  const subIssue = await call(dAgent, 'get_issue', { issue: `${OPEN.key}-2` });
  const getSecret = await call(dAgent, 'get_issue', { issue: `${SECRET.key}-1` });
  const getNope = await call(dAgent, 'get_issue', { issue: 'NOPE-1' });
  const getById = await call(dAgent, 'get_issue', { issue: ids.s1 });
  const fakeId = newId();
  const getFakeId = await call(dAgent, 'get_issue', { issue: fakeId });
  const update = await call(dAgent, 'update_issue', { issue: `${SECRET.key}-1`, title: 'Dillon was here' });
  const updateById = await call(dAgent, 'update_issue', { issue: ids.s1, title: 'Dillon was here' });
  expect(projects.isError).toBe(false);
  expect(projects.text).toContain(OPEN.key);
  expect(search.isError).toBe(false);
  expect(search.text).toContain(titles.o1);
  expect(searchText.isError).toBe(false);
  for (const r of [projects, search, searchText, subIssue]) expect(leaks(r, needles, allowParent)).toEqual([]);
  expect(subIssue.text).toContain(titles.o2);
  expect(getSecret.isError).toBe(true);
  expect(getSecret.text).toBe(getNope.text.replaceAll('NOPE', SECRET.key));
  expect(getById.isError).toBe(true);
  expect(getById.text).toBe(getFakeId.text.replaceAll(fakeId, ids.s1));
  expect(update.isError).toBe(true);
  expect(update.text).toBe(getSecret.text);
  expect(updateById.isError).toBe(true);
  expect(updateById.text).toBe(getById.text);
  for (const r of [getSecret, getById, update, updateById]) expect(leaks(r, needles.filter((n) => n !== SECRET.key && n !== ids.s1))).toEqual([]);
  await step(dillon, 5, 'mcp', 'Dillon\'s Edit token: list_projects, search_issues (all and text "Nightjar") and get_issue OPEN-2 hold nothing of SECRET; get_issue / update_issue SECRET-1 and by uuid give exactly the text of a key or id that never existed.', {
    mcp: {
      list_projects: projects.text,
      search_issues: search.text,
      search_text: searchText.text,
      get_issue_open_2: subIssue.structured,
      get_issue_secret_1: getSecret.text,
      get_issue_nope_1: getNope.text,
      get_issue_by_uuid: getById.text,
      get_issue_unknown_uuid: getFakeId.text,
      update_issue_secret_1: update.text,
      update_issue_by_uuid: updateById.text,
    },
  });

  // 6. Files and endpoints: the SECRET file is 404 for Dillon (the same response as a missing file) and 200 for Miles;
  //    history, activity counts, inbox and the issue activity endpoint hold nothing of SECRET for Dillon.
  await mutateAt(miles, ws.slug, [{ at: Date.now(), mutation: { name: 'issue.update', args: { id: ids.o1, title: `${titles.o1}, updated` } } }]);
  const fileUrl = `/api/w/${ws.slug}/files/${ids.file}`;
  const missingUrl = `/api/w/${ws.slug}/files/${newId()}`;
  const dFile = await dillon.request.get(fileUrl);
  const dMissing = await dillon.request.get(missingUrl);
  const mFile = await miles.request.get(fileUrl);
  expect(dFile.status()).toBe(404);
  expect(dMissing.status()).toBe(404);
  const dFileBody = await dFile.text();
  expect(dFileBody).toBe(await dMissing.text());
  expect(mFile.status()).toBe(200);
  expect(mFile.headers()['cache-control']).toBe('private, no-cache');
  expect(mFile.headers()['etag']).toBeTruthy();
  const get = async (page: Page, url: string) => {
    const r = await page.request.get(url);
    return { status: r.status(), body: (await r.json()) as unknown };
  };
  const dHistory = await get(dillon, `/api/w/${ws.slug}/history?since=0`);
  const dCounts = await get(dillon, `/api/w/${ws.slug}/activity-counts?since=0`);
  const dInbox = await get(dillon, `/api/w/${ws.slug}/inbox`);
  const dIssueActivity = await dillon.request.get(`/api/w/${ws.slug}/issues/${ids.s1}/activity`);
  const mHistory = await get(miles, `/api/w/${ws.slug}/history?since=0`);
  const mCounts = await get(miles, `/api/w/${ws.slug}/activity-counts?since=0`);
  const mIssueActivity = await miles.request.get(`/api/w/${ws.slug}/issues/${ids.s1}/activity`);
  for (const r of [dHistory, dCounts, dInbox]) {
    expect(r.status).toBe(200);
    expect(leaks(r.body, needles, allowParent)).toEqual([]);
  }
  expect(dIssueActivity.status()).toBe(404);
  expect(mIssueActivity.status()).toBe(200);
  // Positive controls: Miles's answers do hold SECRET; Dillon's inbox and history hold the OPEN work.
  expect(leaks(mHistory.body, [ids.s1]).length).toBeGreaterThan(0);
  expect(leaks(mCounts.body, [sec]).length).toBeGreaterThan(0);
  expect(leaks(dInbox.body, [ids.o1]).length).toBeGreaterThan(0);
  await dillon.goto(fileUrl);
  await expect(dillon.locator('body')).toContainText('No such file.');
  await step(dillon, 6, 'file-and-endpoints', 'The SECRET file is 404 for Dillon, byte-identical to a missing file\'s 404, and 200 for Miles (Cache-Control private, no-cache, with an ETag). Dillon\'s history, activity counts and inbox hold nothing of SECRET (Miles\'s do); SECRET-1\'s activity endpoint is 404 for Dillon.', {
    http: {
      dillonFile: { status: dFile.status(), body: dFileBody },
      dillonMissingFile: { status: dMissing.status() },
      milesFile: { status: mFile.status(), cacheControl: mFile.headers()['cache-control'], etag: mFile.headers()['etag'] },
      dillonHistory: { status: dHistory.status, events: (dHistory.body as { events: unknown[] }).events.length },
      milesHistory: { status: mHistory.status, events: (mHistory.body as { events: unknown[] }).events.length },
      dillonActivityCounts: { status: dCounts.status, hours: (dCounts.body as { hours: { projectId: string | null }[] }).hours.map((h) => h.projectId) },
      dillonInbox: { status: dInbox.status, items: (dInbox.body as { items: { issueRef: string }[] }).items.map((i) => i.issueRef) },
      dillonIssueActivity: dIssueActivity.status(),
      milesIssueActivity: mIssueActivity.status(),
    },
  });

  // 7. Miles can't assign SECRET-1 to Dillon (not offered in the picker; refused over MCP). Miles adds Dillon: SECRET
  //    appears in his open tab; Miles assigns him and it is in his My Issues. Miles removes him: it vanishes, and Miles
  //    sees "Dillon (no access)".
  await dillon.goto(`/w/${ws.slug}/p/${OPEN.key}`);
  await expect(issueRow(dillon, titles.o1)).toBeVisible();
  await miles.goto(`/w/${ws.slug}/settings`);
  const milesToken = await createTokenInUi(miles, 'Miles agent', 'manage');
  const mAgent = await mcpClient(milesToken);
  await miles.goto(`/w/${ws.slug}/i/${SECRET.key}-1`);
  await expect(miles.getByRole('button', { name: /^Assignee: Unassigned$/ })).toBeVisible();
  await editorsReady(miles);
  await miles.keyboard.press('a');
  const picker = miles.getByRole('listbox');
  await expect(picker.getByRole('option').first()).toBeVisible();
  await expect(picker.getByRole('option').filter({ hasText: dillonName })).toHaveCount(0);
  await miles.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  const refused = await call(mAgent, 'update_issue', { issue: `${SECRET.key}-1`, assignee: dillonEmail });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain('Assign to someone with access to this project.');

  await miles.goto(`/w/${ws.slug}/p/${SECRET.key}/settings`);
  await access.getByRole('button', { name: 'Add people' }).click();
  await miles.getByRole('option', { name: new RegExp(escapeRegex(dillonName)) }).click();
  await miles.keyboard.press('Escape');
  await expect(access.getByRole('list', { name: 'People added' })).toContainText(dillonName);
  await expect(projectLink(dillon, SECRET.name)).toBeVisible();
  await miles.goto(`/w/${ws.slug}/i/${SECRET.key}-1`);
  await expect(miles.getByRole('button', { name: /^Assignee: Unassigned$/ })).toBeVisible();
  await editorsReady(miles);
  await miles.keyboard.press('a');
  await miles.getByRole('listbox').getByRole('option').filter({ hasText: dillonName }).click();
  await expect(miles.getByRole('button', { name: new RegExp(`^Assignee: ${escapeRegex(dillonName)}$`) })).toBeVisible();
  await nav(dillon).getByRole('link', { name: 'My Issues' }).click();
  await expect(issueRow(dillon, `${WORD} launch plan, revised`)).toBeVisible();
  await shot(dillon, 'project-access/07a-dillon-my-issues');

  await miles.goto(`/w/${ws.slug}/p/${SECRET.key}/settings`);
  await access.getByRole('button', { name: `Remove ${dillonName} from ${SECRET.name}` }).click();
  await expect(access).not.toContainText(dillonName);
  await expect(issueRow(dillon, `${WORD} launch plan, revised`)).toHaveCount(0);
  await expect(projectLink(dillon, SECRET.name)).toHaveCount(0);
  await expect.poll(() => idbLeaks(dillon, needles, allowParent), { timeout: 15_000 }).toEqual([]);
  await miles.goto(`/w/${ws.slug}/i/${SECRET.key}-1`);
  await expect(miles.getByRole('button', { name: new RegExp(`^Assignee: ${escapeRegex(dillonName)} \\(no access\\)$`) })).toBeVisible();
  await editorsReady(miles);
  const noAccess = await call(mAgent, 'get_issue', { issue: `${SECRET.key}-1` });
  expect((noAccess.structured as { assignee: string }).assignee).toBe(`${dillonName} (no access)`);
  await step(miles, 7, 'add-assign-remove', 'Dillon was not offered in SECRET-1\'s assignee picker and MCP update_issue was refused ("Assign to someone with access to this project."). Miles added Dillon: SECRET appeared in his open tab; Miles assigned him; it was in his My Issues. Miles removed him: it left his tab and IndexedDB, and Miles sees "Dillon (no access)".', {
    mcp: { assignRefused: refused.text, getIssueAfterRemove: noAccess.structured },
    note: 'Dillon\'s My Issues while added: screens/project-access/07a-dillon-my-issues.png',
  });

  // 8. Miles moves an OPEN issue into SECRET while Dillon's tab is open: it leaves Dillon's replica, and its old id no
  //    longer resolves for him (the alias names SECRET's issue).
  await dillon.goto(`/w/${ws.slug}/p/${OPEN.key}`);
  await expect(issueRow(dillon, titles.o3)).toBeVisible();
  await expect.poll(async () => ((await savedReplica(dillon))?.rows.issues ?? []).some((i: { id: string }) => i.id === ids.o3)).toBe(true);
  const moved = await call(mAgent, 'move_issue', { issue: `${OPEN.key}-3`, project: SECRET.key });
  expect(moved.isError).toBe(false);
  await expect(issueRow(dillon, titles.o3)).toHaveCount(0);
  const movedNeedles = [...needles, ids.o3, titles.o3];
  await expect.poll(() => idbLeaks(dillon, movedNeedles, allowParent), { timeout: 15_000 }).toEqual([]);
  const oldId = await call(dAgent, 'get_issue', { issue: `${OPEN.key}-3` });
  expect(oldId.isError).toBe(true);
  expect(leaks(oldId, movedNeedles)).toEqual([]);
  const milesSees = await call(mAgent, 'get_issue', { issue: `${OPEN.key}-3` });
  expect(milesSees.text).toContain(`${SECRET.key}-3`);
  await step(dillon, 8, 'moved-into-secret', 'Miles moved OPEN-3 into SECRET (now SECRET-3) while Dillon\'s tab was on OPEN: the row left his list and his IndexedDB holds nothing of it; get_issue OPEN-3 over his MCP is not found and never names SECRET.', {
    mcp: { move: moved.text, dillonOldId: oldId.text },
  });

  await dAgent.close().catch(() => {});
  await mAgent.close().catch(() => {});
});

