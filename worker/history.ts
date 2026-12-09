import { requireSession } from './auth/session';
import { requireMembership, workspaceStub } from './directory';
import type { Env } from './env';
import { HttpError } from './http';
import { historyHorizon, type HistoryPage } from '../shared/insights/history';

const wholeNumber = (raw: string | null): number | null => {
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/** GET /api/w/:slug/history?since=&after=&limit=: issue history for charts (spec §2.2). `since` is clamped to 365 days. */
export async function getHistory(request: Request, env: Env, slug: string): Promise<Response> {
  const session = await requireSession(request, env);
  const workspace = await requireMembership(env, session.userId, slug);
  const params = new URL(request.url).searchParams;
  const since = wholeNumber(params.get('since'));
  if (since === null) throw new HttpError(400, 'invalid', 'since is a time in milliseconds.');
  const after = wholeNumber(params.get('after')) ?? 0;
  const limit = wholeNumber(params.get('limit')) ?? undefined;
  const stub = workspaceStub(env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug });
  const page = (await stub.issueHistory({ since: Math.max(since, historyHorizon(Date.now())), after, limit }, { userId: session.userId, role: workspace.role })) as unknown as HistoryPage;
  return Response.json(page, { headers: { 'Cache-Control': 'private, no-store' } });
}
