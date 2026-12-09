import { authorizationErrorRedirect, type AuthRequest, type ClientInfo } from '@cloudflare/workers-oauth-provider';
import { ACCESS_LEVELS, atLeast, type Access } from '../../shared/roles';
import { getSession } from '../auth/session';
import { workspacesFor } from '../directory';
import type { Env } from '../env';
import { assertSameOrigin, randomToken } from '../http';
import { OAUTH_SCOPE, recordRevokedGrant, type McpProps } from './provider';

const CONSENT_TTL_SECONDS = 600;
const KEY = (id: string) => `slate-consent:${id}`;

interface PendingConsent {
  authRequest: AuthRequest;
  sessionId: string;
  clientName: string;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07080d;color:#f1f2f7;font:15px/1.5 -apple-system,system-ui,sans-serif}
main{width:min(92vw,420px);padding:28px;border:1px solid rgb(255 255 255/.08);border-radius:14px;background:rgb(255 255 255/.045)}
h1{font-size:22px;margin:0 0 12px;letter-spacing:-.01em}p{color:#a3a8bd;margin:0 0 16px}code{color:#f1f2f7}
label{display:block;font-size:12px;color:#a3a8bd;margin:0 0 16px}select{display:block;width:100%;margin-top:6px;padding:9px;border-radius:8px;border:1px solid rgb(255 255 255/.08);background:rgb(255 255 255/.05);color:#f1f2f7;font-size:16px}
.row{display:flex;gap:8px}button{flex:1;padding:10px;border-radius:8px;border:1px solid rgb(255 255 255/.08);font-size:15px;font-weight:600;cursor:pointer;color:#f1f2f7;background:transparent}
button[value=allow]{border:0;background:linear-gradient(135deg,#8b7bff,#47d7ff);color:#fff}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      // No form-action: the approval redirects to the app's own redirect URI, which form-action would block.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

const nameOf = (client: ClientInfo) => client.clientName?.trim() || client.clientId;

export async function showConsent(request: Request, env: Env): Promise<Response> {
  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch {
    // Never redirect from here, even when the library offers a validated redirectTo: open registration accepts any
    // https redirect URI, so a crafted bad request would make /authorize an open redirector (RFC 9700 §4.11.2).
    return page('Invalid connection request', '<p>Start connecting again from your app.</p>', 400);
  }
  const url = new URL(request.url);
  const session = await getSession(request, env);
  if (!session) return Response.redirect(`${url.origin}/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  if (!client) return page('Unknown app', '<p>This app is not registered with Slate. Reconnect it from the app.</p>', 400);
  const clientName = nameOf(client);
  const workspaces = await workspacesFor(env, session.userId);
  const consentId = randomToken();
  const pending: PendingConsent = { authRequest, sessionId: session.id, clientName };
  await env.OAUTH_KV.put(KEY(consentId), JSON.stringify(pending), { expirationTtl: CONSENT_TTL_SECONDS });
  const redirectHost = new URL(authRequest.redirectUri).host;
  const canManage = workspaces.some((w) => atLeast(w.role, 'admin'));
  const options = workspaces.map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${escapeHtml(w.slug)})</option>`).join('');
  return page(
    `Connect ${clientName} to Slate`,
    `<p><strong>${escapeHtml(clientName)}</strong> will be able to read (Read), change issues (Edit) or also manage projects (Manage) in this workspace as you, ${escapeHtml(session.user.email)}.</p>
     <p>After you choose, you'll be sent back to <code>${escapeHtml(redirectHost)}</code>.</p>
     <form method="post" action="/authorize">
       <input type="hidden" name="consentId" value="${escapeHtml(consentId)}">
       <label>Workspace<select name="workspaceId">${options}</select></label>
       <label>Access<select name="access"><option value="read">Read</option><option value="edit" selected>Edit</option>${canManage ? '<option value="manage">Manage (admins and owners)</option>' : ''}</select></label>
       <div class="row"><button type="submit" name="decision" value="deny">Deny</button><button type="submit" name="decision" value="allow">Allow</button></div>
     </form>`,
  );
}

export async function submitConsent(request: Request, env: Env): Promise<Response> {
  assertSameOrigin(request, env);
  const session = await getSession(request, env);
  if (!session) return page('You were signed out', '<p>Sign in to Slate, then start connecting again from your app.</p>', 401);
  const form = await request.formData();
  const consentId = String(form.get('consentId') ?? '');
  const raw = consentId ? await env.OAUTH_KV.get(KEY(consentId)) : null;
  if (!raw) return page('This request expired.', '<p>Start connecting again from your app.</p>', 400);
  // Any submission burns the consent, including one from the wrong sign-in: a leaked id is dead after one try.
  await env.OAUTH_KV.delete(KEY(consentId));
  const pending = JSON.parse(raw) as PendingConsent;
  if (pending.sessionId !== session.id) return page('This approval belongs to a different sign-in.', '<p>Start connecting again from your app.</p>', 400);
  const { authRequest } = pending;
  if (form.get('decision') !== 'allow') return Response.redirect(authorizationErrorRedirect(authRequest, 'access_denied'), 302);
  const workspace = (await workspacesFor(env, session.userId)).find((w) => w.id === String(form.get('workspaceId') ?? ''));
  if (!workspace) return page('Choose a workspace you belong to.', '<p>Start connecting again from your app.</p>', 400);
  const chosen = String(form.get('access') ?? 'edit');
  if (!ACCESS_LEVELS.includes(chosen as Access)) return page('Choose Read, Edit or Manage.', '<p>Start connecting again from your app.</p>', 400);
  const access = chosen as Access;
  if (access === 'manage' && !atLeast(workspace.role, 'admin')) {
    return page('Manage is only for workspace admins and the owner. Choose Read or Edit.', '<p>Start connecting again from your app.</p>', 400);
  }
  const props: McpProps = { userId: session.userId, workspaceId: workspace.id, clientId: authRequest.clientId, clientName: pending.clientName, accessTracked: true };
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: session.userId,
    metadata: { clientName: pending.clientName, workspaceSlug: workspace.slug, accessTracked: true },
    scope: [OAUTH_SCOPE],
    props,
  });
  // The level is written before the app is sent back. If that fails the grant is revoked, so a chosen Read is never
  // silently Edit (FM-124). The code is `userId:grantId:secret`.
  const grantId = new URL(redirectTo).searchParams.get('code')?.split(':')[1];
  try {
    if (!grantId) throw new Error('no grant id in the authorization code');
    await env.DB.prepare('INSERT INTO grantAccess (grantId, userId, workspaceId, access) VALUES (?, ?, ?, ?)').bind(grantId, session.userId, workspace.id, access).run();
  } catch (e) {
    console.error('Slate: could not save a connection’s access level', e);
    if (grantId) {
      // D1 first, as everywhere: /mcp then refuses the grant even where KV still serves it (if D1 is down, this fails too, and KV is the backstop).
      await recordRevokedGrant(env, grantId, session.userId).catch((err: unknown) => console.error('Slate: could not record a revoked grant', err));
      await env.OAUTH_PROVIDER.revokeGrant(grantId, session.userId).catch((err: unknown) => console.error('Slate: could not revoke a grant', err));
    }
    return page("Couldn't save this connection.", '<p>Start connecting again from your app.</p>', 500);
  }
  return Response.redirect(redirectTo, 302);
}
