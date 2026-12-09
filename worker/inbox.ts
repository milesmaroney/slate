import { requireSession } from './auth/session';
import { requireMembership, workspaceStub } from './directory';
import type { Env } from './env';
import type { InboxItem } from '../shared/inbox';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

/** `?days=` as a whole number of days, 1 to 365; anything else is the default. */
function windowDays(raw: string | undefined): number {
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_DAYS) : DEFAULT_DAYS;
}

/** GET /api/w/:slug/inbox: what other actors changed on each issue lately, one item per issue, newest first. */
export async function getInbox(request: Request, env: Env, slug: string): Promise<Response> {
  const session = await requireSession(request, env);
  const workspace = await requireMembership(env, session.userId, slug);
  const stub = workspaceStub(env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug });
  const days = windowDays(new URL(request.url).searchParams.get('days') ?? undefined);
  const result = (await stub.inbox({ userId: session.userId, since: Date.now() - days * DAY_MS, viewer: { userId: session.userId, role: workspace.role } })) as unknown as { items: InboxItem[]; latestSeq: number };
  return Response.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
}
