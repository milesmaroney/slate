import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { enableVirtualAuthenticator, expect, RUN_DIR } from '../helpers';

/** The team run records this many steps when it gets to the end. */
export const TEAM_STEPS = 8;

interface Step {
  step: string;
  screenshot?: string;
  mcp?: unknown;
  note?: string;
}

const steps: Step[] = [];

/** Forgets the steps of an earlier attempt (a retry runs the test again in the same worker). Call at the start of the test. */
export function resetSteps(): void {
  steps.length = 0;
}

/** Appends a step of the team run to the in-memory list that `writeReport` saves. */
export function recordStep(step: string, data: { screenshot?: string; mcp?: unknown; note?: string } = {}): void {
  steps.push({ step, ...data });
}

/**
 * Writes `RUN_DIR/team/report.json`: the test's real status, whether every step was recorded (`complete`), and the
 * numbered steps, each with its screenshot and any MCP or socket response. A step is only recorded once its checks
 * passed, so a failed run lists the steps it got through.
 */
export async function writeReport(info: Pick<TestInfo, 'status' | 'expectedStatus' | 'retry'>): Promise<void> {
  const dir = path.join(RUN_DIR, 'team');
  await mkdir(dir, { recursive: true });
  const report = {
    run: process.env.SLATE_RUN ?? 'local',
    status: info.status ?? 'unknown',
    passed: info.status === info.expectedStatus,
    complete: steps.length === TEAM_STEPS,
    retry: info.retry,
    steps: steps.map((s, i) => ({ n: i + 1, step: s.step, screenshot: s.screenshot ?? null, mcp: s.mcp ?? null, note: s.note ?? null })),
  };
  await writeFile(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
}

/** Miles invites `email` to `slug`; `dillon` (a page on a fresh context) opens the outbox link and adds a passkey. */
export async function inviteAndAccept(miles: Page, dillon: Page, slug: string, email: string): Promise<void> {
  const res = await miles.request.post(`/api/w/${slug}/invites`, { data: { email }, headers: { Origin: new URL(miles.url()).origin } });
  expect(res.status()).toBe(201);
  let link = '';
  await expect
    .poll(
      async () => {
        const mail = (await (await miles.request.get(`/api/dev/outbox?to=${encodeURIComponent(email)}`)).json()) as { text: string } | null;
        link = mail?.text.match(/https?:\/\/\S+\/invite#token=[\w-]+/)?.[0] ?? '';
        return link;
      },
      { timeout: 5_000 },
    )
    .not.toBe('');
  await enableVirtualAuthenticator(dillon);
  await dillon.goto(link);
  await dillon.getByRole('button', { name: 'Add passkey' }).click();
  await expect(dillon).toHaveURL(new RegExp(`/w/${slug}`));
}
