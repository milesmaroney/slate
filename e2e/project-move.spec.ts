import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { daysAgo, mutateAt } from './fixtures/history';
import { createIssue, createProject, editorsReady, expect, shot, signUp, test } from './helpers';

const PIXEL = path.join('e2e', 'fixtures', 'pixel.png');
const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });

/** JSON from Slate's API, fetched in the page (its session cookie, its origin). */
async function apiJson<T>(page: Page, url: string, init?: { method: string; body: unknown }): Promise<T> {
  return page.evaluate(
    async ({ url, init }) => {
      const res = await fetch(url, init ? { method: init.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : {});
      if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
      return res.json();
    },
    { url, init },
  ) as Promise<T>;
}

test('moves a project with history and an attachment to a team workspace', async ({ page, context }) => {
  const { slug: personal } = await signUp(page);
  const key = `ANY${newId().slice(-4).replace(/[^a-z]/gi, 'Q').toUpperCase()}`;
  await createProject(page, 'Anytime app', key);
  await createIssue(page, 'First issue');
  await createIssue(page, 'Second issue');

  // The snapshot gives the ids: the project, its statuses and the first issue.
  const snap = await apiJson<{ rows: { projects: { id: string; key: string }[]; statuses: { id: string; projectId: string; name: string }[]; issues: { id: string; projectId: string; number: number; title: string }[] } }>(page, `/api/w/${personal}/snapshot`);
  const project = snap.rows.projects.find((p) => p.key === key)!;
  const issues = snap.rows.issues.filter((i) => i.projectId === project.id).sort((a, b) => a.number - b.number);
  const first = issues[0];
  const status = (name: string) => snap.rows.statuses.find((s) => s.projectId === project.id && s.name === name)!.id;

  // An image uploaded through the files route, attached to the first issue and shown in its description.
  const file = newId();
  const uploaded = await page.evaluate(
    async ({ slug, file, b64 }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const res = await fetch(`/api/w/${slug}/files/${file}`, { method: 'PUT', headers: { 'content-type': 'image/png', 'x-file-name': 'pixel.png' }, body: bytes });
      return (await res.json()) as { url: string; r2Key: string; size: number; mime: string };
    },
    { slug: personal, file, b64: readFileSync(PIXEL).toString('base64') },
  );
  await mutateAt(page, personal, [
    { at: daysAgo(3), mutation: { name: 'attachment.create', args: { id: file, issueId: first.id, kind: 'file', title: 'pixel.png', url: uploaded.url, r2Key: uploaded.r2Key, size: uploaded.size, mime: uploaded.mime } } },
    { at: daysAgo(3), mutation: { name: 'issue.update', args: { id: first.id, description: `The screen:\n\n![pixel.png](${uploaded.url})` } } },
    { at: daysAgo(2), mutation: { name: 'issue.update', args: { id: first.id, statusId: status('In Progress') } } },
    { at: daysAgo(1), mutation: { name: 'issue.update', args: { id: first.id, statusId: status('In Review') } } },
  ]);
  // Something that reaches outside the project, so the dialog has a cut to show: a relation to another project's issue.
  const other = { project: newId(), issue: newId() };
  await mutateAt(page, personal, [
    { at: daysAgo(1), mutation: { name: 'project.create', args: { id: other.project, name: 'Elsewhere', key: `EL${key.slice(3)}`, statusIds: DEFAULT_STATUSES.map(() => newId()) } } },
    { at: daysAgo(1), mutation: { name: 'issue.create', args: { id: other.issue, projectId: other.project, title: 'Outside issue' } } },
    { at: daysAgo(1), mutation: { name: 'relation.create', args: { id: newId(), issueId: first.id, relatedIssueId: other.issue, kind: 'blocks' } } },
  ]);
  const { workspace: anytime } = await apiJson<{ workspace: { slug: string } }>(page, '/api/workspaces', { method: 'POST', body: { name: 'Anytime' } });

  // A second tab of Personal stays on the project, and a third on Personal's inbox (its sidebar lists the project).
  const second = await context.newPage();
  await second.goto(`/w/${personal}/p/${key}`);
  await expect(sidebar(second).getByRole('link', { name: 'Anytime app' })).toBeVisible();
  const inbox = await context.newPage();
  await inbox.goto(`/w/${personal}/inbox`);
  await expect(sidebar(inbox).getByRole('link', { name: 'Anytime app' })).toBeVisible();

  // Settings → Danger zone → Move.
  await page.goto(`/w/${personal}/p/${key}/settings`);
  await page.getByRole('button', { name: 'Move to another workspace…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Move Anytime app to another workspace' });
  await expect(dialog.getByLabel('Workspace')).toHaveValue(anytime.slug);
  await expect(dialog).toContainText('Moves 2 issues and 1 attachment, with their history. Issue ids stay the same.');
  await expect(dialog).toContainText('Cut: 1 relation to issues outside Anytime app.');
  await expect(dialog).toContainText('Open tabs in Personal lose the project; it appears in Anytime.');
  await shot(page, 'move-confirm', { settle: true });
  await dialog.getByRole('button', { name: 'Move project' }).click();

  // It lands in Anytime with the same ids, the image and the history.
  await expect(page).toHaveURL(new RegExp(`/w/${anytime.slug}/p/${key}`), { timeout: 15_000 });
  await page.goto(`/w/${anytime.slug}/p/${key}`);
  for (const issue of issues) await expect(page.getByRole('row', { name: new RegExp(`^${key}-${issue.number} ${issue.title}`) })).toBeVisible();
  await page.goto(`/w/${anytime.slug}/i/${key}-1`);
  await editorsReady(page);
  // The description's image, its link rewritten to Anytime, loads from Anytime's copy of the file.
  const img = page.getByRole('textbox', { name: 'Description' }).locator(`img[src="/api/w/${anytime.slug}/files/${file}"]`);
  await expect(img).toHaveCount(1);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
  const activity = page.getByRole('region', { name: 'Activity' });
  await expect(activity).toContainText('In Progress → In Review');
  await shot(page, 'moved-project');

  // The other tabs: the project left Personal's sidebar, and its page forwarded to Anytime, where it is.
  await expect(sidebar(inbox).getByRole('link', { name: 'Anytime app' })).toHaveCount(0);
  await expect(sidebar(inbox).getByRole('link', { name: 'Elsewhere' })).toBeVisible();
  await expect(inbox).toHaveURL(new RegExp(`/w/${personal}/inbox$`));
  await shot(inbox, 'moved-sidebar');
  await expect(second).toHaveURL(new RegExp(`/w/${anytime.slug}/p/${key}$`));
  await expect(second.getByRole('heading', { level: 1, name: 'Anytime app' })).toBeVisible();
  await expect(sidebar(second).getByRole('button', { name: 'Anytime' })).toBeVisible();
  await shot(second, 'moved-second-tab');

  // An old issue URL redirects.
  await page.goto(`/w/${personal}/i/${key}-1`);
  await expect(page).toHaveURL(new RegExp(`/w/${anytime.slug}/i/${key}-1$`));
});
