import { OAuthProvider, type OAuthResourceContext } from '@cloudflare/workers-oauth-provider';
import { resolveApiToken } from '../auth/api-tokens';
import type { Env } from '../env';

export const OAUTH_SCOPE = 'slate';
/** `McpProps.clientId` for requests authenticated with a personal API token rather than an OAuth grant. */
export const API_TOKEN_CLIENT_PREFIX = 'token:';

/** Stored (encrypted) on each grant, or derived from an API token; arrives as ctx.props on /mcp. */
export interface McpProps {
  userId: string;
  workspaceId: string;
  clientId: string;
  clientName: string;
  /** Set on every grant made since levels existed: with no `grantAccess` row such a grant is Edit, an older one Manage (FM-124). */
  accessTracked?: true;
  /** The grant's id, set per request by `refuseRevokedGrants` from the token's middle part; never stored. */
  grantId?: string;
}

/** The provider requires its API handler to have a `fetch` (a bare `ExportedHandler` makes it optional). */
export type FetchHandler = ExportedHandler<Env> & Required<Pick<ExportedHandler<Env>, 'fetch'>>;

const providers = new Map<string, OAuthProvider<Env>>();

export function providerFor(env: Env, handlers: { api: FetchHandler; app: ExportedHandler<Env> }): OAuthProvider<Env> {
  const cached = providers.get(env.PUBLIC_ORIGIN);
  if (cached) return cached;
  const resource = `${env.PUBLIC_ORIGIN}/mcp`;
  const provider = new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: handlers.api,
    defaultHandler: handlers.app,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [OAUTH_SCOPE],
    // 1.2.3 deprecates resourceMetadata.scopes_supported in favour of requiredScopes (same wire field; setting both throws).
    resourceMetadata: { resource, authorization_servers: [env.PUBLIC_ORIGIN], resource_name: 'Slate' },
    requiredScopes: [OAUTH_SCOPE],
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86_400,
    // Without this the 30 days run from sign-in, and every connection drops a month after it was made however
    // busy it is. With it each refresh starts the 30 days again: only a connection left unused that long ends (SLATE-98).
    refreshTokenIdleTTL: 30 * 86_400,
    // Personal API tokens (slate_…) for headless clients. Runs only when the provider's own token lookup fails.
    resolveExternalToken: async ({ token, env: e }) => {
      const resolved = await resolveApiToken(e, token);
      if (!resolved) return null;
      const props: McpProps = { userId: resolved.userId, workspaceId: resolved.workspaceId, clientId: `${API_TOKEN_CLIENT_PREFIX}${resolved.tokenId}`, clientName: resolved.name };
      return { audience: resource, props };
    },
  });
  providers.set(env.PUBLIC_ORIGIN, provider);
  return provider;
}

/** The grant, if it is one of this user's, walking every page of the provider's listing. */
export async function findUserGrant(env: Env, userId: string, grantId: string) {
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(userId, { cursor });
    const grant = page.items.find((g) => g.id === grantId);
    if (grant) return grant;
    cursor = page.cursor;
  } while (cursor);
  return null;
}

/** Whether the grant is one of this user's. */
export async function userOwnsGrant(env: Env, userId: string, grantId: string): Promise<boolean> {
  return (await findUserGrant(env, userId, grantId)) !== null;
}

/** Records a disconnect in D1 so /mcp refuses the grant at once, even where KV still serves its cached token. */
export async function recordRevokedGrant(env: Env, grantId: string, userId: string): Promise<void> {
  await env.DB.prepare('INSERT OR IGNORE INTO revokedGrants (grantId, userId, revokedAt) VALUES (?, ?, ?)').bind(grantId, userId, Date.now()).run();
}

/** Same challenge shape as the provider's own 401s, so a client can rediscover the authorization server and reconnect. */
const invalidToken = (env: Env) =>
  Response.json(
    { error: 'invalid_token' },
    { status: 401, headers: { 'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${env.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"` } },
  );

/**
 * Wraps the /mcp handler. revokeGrant deletes the grant's tokens from KV, but other colos can serve a cached copy for
 * about a minute, so OAuth-issued tokens are also checked against the D1 record of revoked grants. Provider tokens
 * are `userId:grantId:secret`; the row must match both, so revoking an id you don't own affects nobody. API tokens
 * are already checked in D1 by resolveApiToken.
 */
export function refuseRevokedGrants(inner: FetchHandler): FetchHandler {
  return {
    async fetch(request, env, ctx) {
      const { props, auth } = ctx as OAuthResourceContext<McpProps>;
      // The provider sets auth.clientId only for its own tokens, so a grant can't pass as an API token.
      const apiToken = props.clientId.startsWith(API_TOKEN_CLIENT_PREFIX) && auth?.clientId === undefined;
      if (!apiToken) {
        const token = auth?.token ?? /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
        const [userId, grantId] = token.split(':');
        if (!userId || !grantId) return invalidToken(env);
        const revoked = await env.DB.prepare('SELECT 1 FROM revokedGrants WHERE grantId = ? AND userId = ?').bind(grantId, userId).first();
        if (revoked) return invalidToken(env);
        // ExecutionContext's methods live on its prototype, so they are bound here rather than lost by the spread.
        return inner.fetch(request, env, { ...ctx, waitUntil: ctx.waitUntil.bind(ctx), passThroughOnException: ctx.passThroughOnException.bind(ctx), props: { ...props, grantId } } as typeof ctx);
      }
      return inner.fetch(request, env, ctx);
    },
  };
}
