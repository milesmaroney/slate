import { requireSession } from './auth/session';
import { requireMembership, workspaceStub } from './directory';
import type { Env } from './env';
import { HttpError } from './http';
import { ACTIVITY_MAX_DAYS, type ActivityHour } from '../shared/insights/activity';
import { DAY_MS } from '../shared/insights/history';

const wholeNumber = (raw: string | null): number | null => {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
};

/** GET /api/w/:slug/activity-counts?since=: changes per UTC hour by people or automation, per project (spec §5.2, FM-90). `since` is clamped to 260 days. */
export async function getActivityCounts(request: Request, env: Env, slug: string): Promise<Response> {
  const session = await requireSession(request, env);
  const workspace = await requireMembership(env, session.userId, slug);
  const since = wholeNumber(new URL(request.url).searchParams.get('since'));
  if (since === null) throw new HttpError(400, 'invalid', 'since is a time in milliseconds.');
  const stub = workspaceStub(env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug });
  const result = (await stub.activityCounts({ since: Math.max(since, Date.now() - ACTIVITY_MAX_DAYS * DAY_MS) }, { userId: session.userId, role: workspace.role })) as unknown as { hours: ActivityHour[]; latestSeq: number };
  return Response.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
}
