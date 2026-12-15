import { Hono } from 'hono';
import * as v from 'valibot';
import { createApiToken, listApiTokens, revokeApiToken, roleIn, setTokenAccess, tokenWorkspaceId } from './auth/api-tokens';
import { deletePasskey, listPasskeys, renamePasskey, renameProfile } from './auth/passkey-admin';
import { listSessions, revokeOtherSessions, revokeSession } from './auth/sessions-admin';
import { authenticationOptions, authenticationVerify, registrationOptions, registrationVerify } from './auth/passkeys';
import { requestEmailLink, verifyEmailLink } from './auth/email-link';
import { latestOutbox } from './auth/email';
import { clearSessionCookie, deleteSession, getSession, requireSession } from './auth/session';
import { describeChange } from '../shared/activity';
import { seesEverything } from '../shared/access';
import { ACCESS_LEVELS, atLeast, type Access } from '../shared/roles';
import { actorLabel } from '../shared/members';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import type { SocketAttachment } from '../shared/protocol';
import type { Snapshot } from '../shared/schema';
import type { Change } from '../shared/tx';
import { memberList, requireMembership, workspaceStub, workspacesFor } from './directory';
import type { Env } from './env';
import { getFile, putFile } from './files';
import { getActivityCounts } from './activity';
import { getHistory } from './history';
import { getInbox } from './inbox';
import { HttpError, assertSameOrigin, errorJson, readBody } from './http';
import { mcpApiHandler } from './mcp/handler';
import { limitClientRegistration, refundClientRegistration } from './auth/rate-limit';
import { sweepAuthRows, sweepOrphanClients } from './sweep';
import { deleteWorkspace, leaveWorkspace, postWorkspace, removeMember, renameWorkspace, setRole, suggestSlug } from './workspaces';
import { getMove, getMovePreview, getMoved, postMove, resumeMoves } from './moves';
import { acceptInvite, cancelInvite, listInvites, postInvite, resendInvite } from './invites';
import { showConsent, submitConsent } from './oauth/consent';
import { grantLevel } from './mcp/access';
import { findUserGrant, providerFor, recordRevokedGrant, refuseRevokedGrants, userOwnsGrant } from './oauth/provider';

export { WorkspaceDO } from './workspace/do';

const app = new Hono<{ Bindings: Env }>();

app.onError((err) => errorJson(err));
app.notFound(() => Response.json({ error: 'not_found', message: 'No such endpoint.' }, { status: 404 }));

app.get('/api/health', (c) => c.json({ ok: true }));

app.post('/api/auth/email-link', (c) => requestEmailLink(c.req.raw, c.env));
app.post('/api/auth/email-link/verify', (c) => verifyEmailLink(c.req.raw, c.env));

app.post('/api/auth/passkey/register/options', (c) => registrationOptions(c.req.raw, c.env));
app.post('/api/auth/passkey/register/verify', (c) => registrationVerify(c.req.raw, c.env));
app.post('/api/auth/passkey/login/options', (c) => authenticationOptions(c.req.raw, c.env));
app.post('/api/auth/passkey/login/verify', (c) => authenticationVerify(c.req.raw, c.env));

app.get('/api/me', async (c) => {
  const session = await requireSession(c.req.raw, c.env);
  return Response.json({ user: session.user, workspaces: await workspacesFor(c.env, session.userId) });
});

app.get('/api/workspaces/slug', (c) => suggestSlug(c.req.raw, c.env));
app.post('/api/workspaces', (c) => postWorkspace(c.req.raw, c.env));
app.delete('/api/w/:slug', (c) => deleteWorkspace(c.req.raw, c.env, c.req.param('slug')));
app.patch('/api/w/:slug', (c) => renameWorkspace(c.req.raw, c.env, c.req.param('slug')));
app.patch('/api/w/:slug/members/:userId', (c) => setRole(c.req.raw, c.env, c.req.param('slug'), c.req.param('userId')));
app.delete('/api/w/:slug/members/:userId', (c) => removeMember(c.req.raw, c.env, c.req.param('slug'), c.req.param('userId')));
app.post('/api/w/:slug/leave', (c) => leaveWorkspace(c.req.raw, c.env, c.req.param('slug')));
app.get('/api/w/:slug/invites', (c) => listInvites(c.req.raw, c.env, c.req.param('slug')));
app.post('/api/w/:slug/invites', (c) => postInvite(c.req.raw, c.env, c.req.param('slug')));
app.post('/api/w/:slug/invites/:id/resend', (c) => resendInvite(c.req.raw, c.env, c.req.param('slug'), c.req.param('id')));
app.delete('/api/w/:slug/invites/:id', (c) => cancelInvite(c.req.raw, c.env, c.req.param('slug'), c.req.param('id')));
app.post('/api/invites/accept', (c) => acceptInvite(c.req.raw, c.env));
app.get('/api/w/:slug/projects/:projectId/move-preview', (c) => getMovePreview(c.req.raw, c.env, c.req.param('slug'), c.req.param('projectId')));
app.post('/api/w/:slug/projects/:projectId/move', (c) => postMove(c.req.raw, c.env, c.req.param('slug'), c.req.param('projectId')));
app.get('/api/w/:slug/moved', (c) => getMoved(c.req.raw, c.env, c.req.param('slug')));
app.get('/api/moves/:id', (c) => getMove(c.req.raw, c.env, c.req.param('id')));
app.patch('/api/me', (c) => renameProfile(c.req.raw, c.env));
app.get('/api/me/passkeys', (c) => listPasskeys(c.req.raw, c.env));
app.patch('/api/me/passkeys/:id', (c) => renamePasskey(c.req.raw, c.env, c.req.param('id')));
app.delete('/api/me/passkeys/:id', (c) => deletePasskey(c.req.raw, c.env, c.req.param('id')));
app.get('/api/me/sessions', (c) => listSessions(c.req.raw, c.env));
app.post('/api/me/sessions/revoke-others', (c) => revokeOtherSessions(c.req.raw, c.env));
app.delete('/api/me/sessions/:id', (c) => revokeSession(c.req.raw, c.env, c.req.param('id')));

const TokenCreateBody = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1, 'Name the token.'), v.maxLength(60, 'Token names are 60 characters or fewer.')),
  workspaceSlug: v.string(),
  access: v.optional(v.picklist(ACCESS_LEVELS, 'Choose Read, Edit or Manage.'), 'edit'),
});
const AccessBody = v.object({ access: v.picklist(ACCESS_LEVELS, 'Choose Read, Edit or Manage.') });

const TOO_HIGH = 'Manage is only for workspace admins and the owner.';
/** Manage is for admins and owners; a member (or someone no longer in the workspace) can only pick Read or Edit. */
async function assertAccessAllowed(env: Env, userId: string, workspaceId: string | null, access: Access) {
  if (access !== 'manage') return;
  const role = workspaceId ? await roleIn(env, userId, workspaceId) : null;
  if (!role || !atLeast(role, 'admin')) throw new HttpError(400, 'access_too_high', TOO_HIGH);
}

app.get('/api/tokens', async (c) => {
  const session = await requireSession(c.req.raw, c.env);
  return Response.json({ tokens: await listApiTokens(c.env, session.userId) });
});

app.post('/api/tokens', async (c) => {
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  const body = await readBody(c.req.raw, TokenCreateBody);
  const workspace = await requireMembership(c.env, session.userId, body.workspaceSlug);
  await assertAccessAllowed(c.env, session.userId, workspace.id, body.access);
  const { token, info } = await createApiToken(c.env, session.userId, workspace, body.name, body.access);
  return Response.json({ token, ...info }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
});

app.patch('/api/tokens/:id', async (c) => {
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  const { access } = await readBody(c.req.raw, AccessBody);
  const workspaceId = await tokenWorkspaceId(c.env, session.userId, c.req.param('id'));
  if (!workspaceId) throw new HttpError(404, 'not_found', 'No such token.');
  await assertAccessAllowed(c.env, session.userId, workspaceId, access);
  if (!(await setTokenAccess(c.env, session.userId, c.req.param('id'), access))) throw new HttpError(404, 'not_found', 'No such token.');
  return Response.json({ ok: true });
});

app.delete('/api/tokens/:id', async (c) => {
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  if (!(await revokeApiToken(c.env, session.userId, c.req.param('id')))) throw new HttpError(404, 'not_found', 'No such token.');
  return Response.json({ ok: true });
});

// OAuth consent for MCP clients. The provider serves /oauth/*, /.well-known/* and /mcp itself.
app.get('/authorize', (c) => showConsent(c.req.raw, c.env));
app.post('/authorize', (c) => submitConsent(c.req.raw, c.env));

app.get('/api/oauth/grants', async (c) => {
  const session = await requireSession(c.req.raw, c.env);
  const { items } = await c.env.OAUTH_PROVIDER.listUserGrants(session.userId);
  // KV is eventually consistent: a grant disconnected moments ago can still be listed. D1 knows it is gone.
  const { results: revoked } = await c.env.DB.prepare('SELECT grantId FROM revokedGrants WHERE userId = ?').bind(session.userId).all<{ grantId: string }>();
  const gone = new Set(revoked.map((r) => r.grantId));
  const { results: rows } = await c.env.DB.prepare('SELECT grantId, workspaceId, access FROM grantAccess WHERE userId = ?').bind(session.userId).all<{ grantId: string; workspaceId: string; access: Access }>();
  const rowOf = new Map(rows.map((r) => [r.grantId, r]));
  const workspaces = await workspacesFor(c.env, session.userId);
  const grants = items.filter((g) => !gone.has(g.id)).map((g) => {
    const meta = (g.metadata ?? {}) as Record<string, unknown>;
    const slug = (meta.workspaceSlug as string | undefined) ?? null;
    const row = rowOf.get(g.id);
    const workspace = workspaces.find((w) => (row ? w.id === row.workspaceId : w.slug === slug));
    return {
      id: g.id,
      clientName: String(meta.clientName ?? g.clientId),
      workspaceSlug: slug,
      createdAt: g.createdAt,
      access: grantLevel(row?.access ?? null, meta.accessTracked === true ? { accessTracked: true } : {}),
      workspaceRole: workspace?.role ?? null,
    };
  });
  return Response.json({ grants });
});

app.patch('/api/oauth/grants/:id', async (c) => {
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  const { access } = await readBody(c.req.raw, AccessBody);
  const grant = await findUserGrant(c.env, session.userId, c.req.param('id'));
  if (!grant) throw new HttpError(404, 'not_found', 'No such connected app.');
  const row = await c.env.DB.prepare('SELECT workspaceId FROM grantAccess WHERE grantId = ?').bind(grant.id).first<{ workspaceId: string }>();
  const slug = ((grant.metadata ?? {}) as Record<string, unknown>).workspaceSlug;
  const workspaceId = row?.workspaceId ?? (await workspacesFor(c.env, session.userId)).find((w) => w.slug === slug)?.id;
  if (!workspaceId) throw new HttpError(404, 'not_found', 'No such connected app.');
  await assertAccessAllowed(c.env, session.userId, workspaceId, access);
  await c.env.DB.prepare('INSERT INTO grantAccess (grantId, userId, workspaceId, access) VALUES (?, ?, ?, ?) ON CONFLICT(grantId) DO UPDATE SET access = excluded.access')
    .bind(grant.id, session.userId, workspaceId, access)
    .run();
  return Response.json({ ok: true });
});

app.delete('/api/oauth/grants/:id', async (c) => {
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  const grantId = c.req.param('id');
  if (!(await userOwnsGrant(c.env, session.userId, grantId))) throw new HttpError(404, 'not_found', 'No such connected app.');
  // D1 first: if KV revocation then fails, /mcp already refuses the grant.
  await recordRevokedGrant(c.env, grantId, session.userId);
  await c.env.DB.prepare('DELETE FROM grantAccess WHERE grantId = ? AND userId = ?').bind(grantId, session.userId).run();
  await c.env.OAUTH_PROVIDER.revokeGrant(grantId, session.userId);
  return Response.json({ ok: true });
});

app.post('/api/auth/signout', async (c) => {
  assertSameOrigin(c.req.raw, c.env);
  const session = await getSession(c.req.raw, c.env);
  if (session) {
    await deleteSession(c.env, session.id);
    // The session is gone; closing its live sockets right away is best effort. A failing workspace must not keep the
    // response (and its cookie-clearing header) from reaching the browser. A socket that stays open is checked
    // against its session row at most once a minute, and only when it next sends a message or is sent a broadcast
    // (FM-59, FM-60); it closes with 4401 when the row is gone. An idle one stays open but can neither see nor do
    // anything.
    try {
      const workspaces = await workspacesFor(c.env, session.userId);
      const results = await Promise.allSettled(workspaces.map((w) => workspaceStub(c.env, w.id).closeSession(session.id)));
      for (const r of results) if (r.status === 'rejected') console.warn('Slate: could not close a signed-out session’s sockets.', r.reason);
    } catch (e) {
      console.warn('Slate: could not list workspaces to close a signed-out session’s sockets.', e);
    }
  }
  return Response.json({ ok: true }, { headers: { 'Set-Cookie': clearSessionCookie } });
});

app.get('/api/w/:slug/snapshot', async (c) => {
  const session = await requireSession(c.req.raw, c.env);
  const workspace = await requireMembership(c.env, session.userId, c.req.param('slug'));
  const stub = workspaceStub(c.env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug }, await memberList(c.env, workspace.id));
  // Workspace data for one signed-in user: never store it in a shared or browser cache.
  return Response.json(await stub.snapshot({ userId: session.userId, role: workspace.role }), { headers: { 'Cache-Control': 'private, no-store' } });
});

app.get('/api/w/:slug/issues/:issueId/activity', async (c) => {
  const session = await requireSession(c.req.raw, c.env);
  const workspace = await requireMembership(c.env, session.userId, c.req.param('slug'));
  const stub = workspaceStub(c.env, workspace.id);
  const viewer = { userId: session.userId, role: workspace.role };
  const issueId = c.req.param('issueId');
  const [rawChanges, rawSnapshot] = await Promise.all([stub.activity({ issueId, limit: 100 }, viewer), stub.snapshot(viewer)]);
  const snapshot = rawSnapshot as unknown as Snapshot;
  const changes = rawChanges as unknown as Change[];
  const store = MemoryStore.fromRows(snapshot.rows);
  // An issue the viewer can't see answers like one that doesn't exist (SLATE-93, FM-136).
  if (!snapshot.rows.issues.some((i) => i.id === issueId)) throw new HttpError(404, 'not_found', "That issue doesn't exist.");
  // Relations read from this issue's side (FM-44): on the blocked issue, "marked as blocked by …".
  const activity = [...changes]
    .reverse()
    .map((ch) => ({ seq: ch.seq, at: ch.ts, actorName: actorLabel(store, ch.actor, session.userId), actorKind: ch.actor.kind, mutation: ch.mutation, summary: describeChange(store, ch, issueId, seesEverything(viewer.role)) }));
  return Response.json({ activity }, { headers: { 'Cache-Control': 'private, no-store' } });
});

app.get('/api/w/:slug/inbox', (c) => getInbox(c.req.raw, c.env, c.req.param('slug')));
app.get('/api/w/:slug/history', (c) => getHistory(c.req.raw, c.env, c.req.param('slug')));
app.get('/api/w/:slug/activity-counts', (c) => getActivityCounts(c.req.raw, c.env, c.req.param('slug')));

app.put('/api/w/:slug/files/:attachmentId', (c) => putFile(c.req.raw, c.env, c.req.param('slug'), c.req.param('attachmentId')));
app.get('/api/w/:slug/files/:attachmentId', (c) => getFile(c.req.raw, c.env, c.req.param('slug'), c.req.param('attachmentId')));

app.get('/api/w/:slug/sync', async (c) => {
  const req = c.req.raw;
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    throw new HttpError(426, 'upgrade_required', 'Expected a WebSocket upgrade.');
  }
  assertSameOrigin(req, c.env);
  const session = await requireSession(req, c.env);
  const workspace = await requireMembership(c.env, session.userId, c.req.param('slug'));
  const stub = workspaceStub(c.env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug }, await memberList(c.env, workspace.id));
  const attachment: SocketAttachment = {
    actor: { kind: 'user', id: session.userId, name: session.user.name },
    sessionId: session.id,
    sessionExpiresAt: session.expiresAt,
    ready: false,
    role: workspace.role,
  };
  return stub.fetch('https://do/connect', {
    headers: { Upgrade: 'websocket', 'x-slate-attachment': JSON.stringify(attachment) },
  });
});

app.get('/api/dev/outbox', async (c) => {
  if (c.env.EMAIL_MODE !== 'outbox') return Response.json({ error: 'not_found', message: 'No such endpoint.' }, { status: 404 });
  return Response.json(await latestOutbox(c.env, c.req.query('to') ?? ''));
});

const DevPurgeBody = v.object({
  slug: v.string(),
  now: v.optional(v.pipe(v.number('now is a time in milliseconds.'), v.integer('now is a time in milliseconds.'), v.minValue(0, 'now is a time in milliseconds.'))),
});

/** Test-only: runs the trash purge now, as if the time were `now` (E2E passes a month ahead). A member's own workspace only. */
app.post('/api/dev/purge', async (c) => {
  if (c.env.EMAIL_MODE !== 'outbox') return Response.json({ error: 'not_found', message: 'No such endpoint.' }, { status: 404 });
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  const body = await readBody(c.req.raw, DevPurgeBody);
  const workspace = await requireMembership(c.env, session.userId, body.slug);
  const stub = workspaceStub(c.env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug }, await memberList(c.env, workspace.id));
  return Response.json(await stub.purge(body.now ?? Date.now()));
});

const DevStep = v.object({
  at: v.pipe(v.number('at is a time in milliseconds.'), v.integer('at is a time in milliseconds.'), v.minValue(0, 'at is a time in milliseconds.')),
  actor: v.optional(v.picklist(['user', 'agent', 'github']), 'user'),
  mutation: v.object({ name: v.string(), args: v.unknown(), mid: v.optional(v.string()) }),
});
const DevMutateAtBody = v.object({ slug: v.string(), steps: v.pipe(v.array(DevStep), v.maxLength(500, 'At most 500 steps.')) });
const DEV_ACTORS = { agent: { kind: 'agent', id: 'e2e-agent', name: 'Claude Code (e2e)' }, github: { kind: 'github', id: 'e2e-github', name: 'GitHub' } } as const;

/** Test-only (FM-81): runs mutations back-dated, in order, stopping at the first that fails. Seeds history for E2E. */
app.post('/api/dev/mutate-at', async (c) => {
  if (c.env.EMAIL_MODE !== 'outbox') return Response.json({ error: 'not_found', message: 'No such endpoint.' }, { status: 404 });
  assertSameOrigin(c.req.raw, c.env);
  const session = await requireSession(c.req.raw, c.env);
  const body = await readBody(c.req.raw, DevMutateAtBody);
  const workspace = await requireMembership(c.env, session.userId, body.slug);
  const stub = workspaceStub(c.env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug }, await memberList(c.env, workspace.id));
  const results: unknown[] = [];
  for (const step of body.steps) {
    const who = step.actor === 'user' ? { kind: 'user' as const, id: session.userId, name: session.user.name } : DEV_ACTORS[step.actor];
    const r = (await stub.mutateAt({ mid: step.mutation.mid ?? newId(), name: step.mutation.name, args: step.mutation.args }, who, workspace.role, { userId: session.userId, role: workspace.role }, step.at)) as unknown as { ok: boolean };
    results.push(r);
    if (!r.ok) break;
  }
  return Response.json({ results });
});

/** Bookkeeping must never change what the provider answered, so a failed refund is logged and dropped. */
async function refund(env: Env, reservedUntil: number): Promise<void> {
  try {
    await refundClientRegistration(env, reservedUntil);
  } catch (e) {
    console.error('Slate: could not refund a registration slot', e);
  }
}

const PROTECTED_RESOURCE_ROOT = '/.well-known/oauth-protected-resource';
/** wrangler.jsonc's second cron; the other (`17 4 * * *`) is the daily auth sweep. */
const MOVE_RESUME_CRON = '*/10 * * * *';
const apiHandler = refuseRevokedGrants(mcpApiHandler);
const appHandler: ExportedHandler<Env> = { fetch: (request, env, ctx) => app.fetch(request, env, ctx) };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // The provider serves RFC 9728 metadata only at the path-inserted URL for /mcp. Clients that look at the
    // root (the MCP spec's fallback) get the same document: /mcp is this origin's only protected resource.
    const url = new URL(request.url);
    if (url.pathname === PROTECTED_RESOURCE_ROOT) request = new Request(`${url.origin}${PROTECTED_RESOURCE_ROOT}/mcp${url.search}`, request);
    // Open client registration writes to KV: limit it before the provider sees it (FM-99).
    const gate = await limitClientRegistration(request, env);
    if (gate && 'limited' in gate) return gate.limited;
    if (!gate) return providerFor(env, { api: apiHandler, app: appHandler }).fetch(request, env, ctx);
    // limitClientRegistration reserved a global slot; only a created client keeps it (FM-99).
    let response: Response;
    try {
      response = await providerFor(env, { api: apiHandler, app: appHandler }).fetch(request, env, ctx);
    } catch (e) {
      await refund(env, gate.reservedUntil);
      throw e;
    }
    if (response.status !== 201) await refund(env, gate.reservedUntil);
    return response;
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === MOVE_RESUME_CRON) {
      // FM-117: a move whose request died mid-way is finished (or rolled back) from its recorded step.
      ctx.waitUntil(
        resumeMoves(env, controller.scheduledTime).then(
          (resumed) => resumed > 0 && console.log(JSON.stringify({ event: 'moves_resumed', resumed })),
          (e) => console.error('Slate: resuming project moves failed', e),
        ),
      );
      return;
    }
    ctx.waitUntil(
      Promise.all([
        sweepAuthRows(env, controller.scheduledTime)
          .then((counts) => console.log(JSON.stringify({ event: 'auth_sweep', ...counts })))
          .catch((e) => console.error('Slate: auth sweep failed', e)),
        sweepOrphanClients(env, controller.scheduledTime)
          .then((counts) => console.log(JSON.stringify({ event: 'client_sweep', ...counts })))
          .catch((e) => console.error('Slate: client sweep failed', e)),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
