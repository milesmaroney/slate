import { SELF, env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { limitClientRegistration, refundClientRegistration, registrationBucketKey } from '../worker/auth/rate-limit';
import { ORIGIN, callTool, createToken, del, seedProject, signIn } from './helpers';

const REDIRECT = 'http://localhost:9999/callback';
const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)).buffer);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

async function register(clientName = 'Test Agent', redirectUris = [REDIRECT]): Promise<string> {
  const res = await SELF.fetch(`${ORIGIN}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: redirectUris, client_name: clientName, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** The 429 `limitClientRegistration` gives, or null when the request may go on (a reserved slot is not released here). */
async function refusal(req: Request, e: typeof env): Promise<Response | null> {
  const gate = await limitClientRegistration(req, e);
  return gate && 'limited' in gate ? gate.limited : null;
}

function authorizeUrl(clientId: string, challenge: string, state = 'xyz') {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'slate', resource: `${ORIGIN}/mcp` });
  return `${ORIGIN}/authorize?${q}`;
}

async function consent(cookie: string, url: string) {
  const res = await SELF.fetch(url, { headers: { Cookie: cookie }, redirect: 'manual' });
  const html = await res.text();
  return { res, html, consentId: html.match(/name="consentId" value="([^"]+)"/)?.[1], workspaceId: html.match(/<option value="([^"]+)"/)?.[1] };
}

async function decide(cookie: string, consentId: string, workspaceId: string, decision: 'allow' | 'deny', access?: string) {
  return SELF.fetch(`${ORIGIN}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookie, Origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ consentId, workspaceId, decision, ...(access ? { access } : {}) }),
  });
}

async function exchange(clientId: string, code: string, verifier: string) {
  const res = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** A cheap authenticated probe of /mcp: 401 means the provider refused the token, 200 means a real MCP answer. */
const mcpGet = (token?: string) =>
  SELF.fetch(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Host: new URL(ORIGIN).host,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });

async function connect(cookie: string, clientName = 'Test Agent', access?: string) {
  const clientId = await register(clientName);
  const { verifier, challenge } = await pkce();
  const page = await consent(cookie, authorizeUrl(clientId, challenge));
  const approved = await decide(cookie, page.consentId!, page.workspaceId!, 'allow', access);
  const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
  return { clientId, page, approved, token: await exchange(clientId, code, verifier) };
}

describe('OAuth for MCP clients', () => {
  it('publishes protected-resource and authorization-server metadata', async () => {
    const pr = (await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource`)).json()) as { resource: string };
    expect(pr.resource).toBe(`${ORIGIN}/mcp`);
    const as = (await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(as.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(as.code_challenge_methods_supported).toContain('S256');
  });

  it('challenges unauthenticated /mcp requests with resource metadata', async () => {
    const res = await mcpGet();
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata');
  });

  it('sends a signed-out person to sign in, coming back to the same authorize URL', async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge);
    const res = await SELF.fetch(url, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const login = new URL(res.headers.get('location')!);
    expect(login.pathname).toBe('/login');
    expect(login.searchParams.get('next')).toBe(new URL(url).pathname + new URL(url).search);
  });

  it('runs the full DCR + PKCE flow and the access token reaches /mcp with the right props', async () => {
    const { cookie, user, workspaces } = await signIn();
    const { page, approved, token, clientId } = await connect(cookie);
    expect(page.res.status).toBe(200);
    expect(page.html).toContain('Connect Test Agent to Slate');
    const location = new URL(approved.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get('state')).toBe('xyz');
    const who = await callTool(token, 'whoami');
    expect(who.structuredContent).toEqual({
      user: { email: user.email, name: user.name },
      workspace: { name: workspaces[0].name, slug: workspaces[0].slug },
      client: { id: clientId, name: 'Test Agent' },
      access: 'edit',
      role: 'owner',
    });
  });

  const grantsOf = async (cookie: string) =>
    ((await (await SELF.fetch(`${ORIGIN}/api/oauth/grants`, { headers: { Cookie: cookie } })).json()) as { grants: Array<{ id: string; access: string; workspaceRole: string | null }> }).grants;

  it('consent stores the chosen level and marks the grant (FM-124)', async () => {
    const { cookie, user, workspaces } = await signIn();
    const { approved, page } = await connect(cookie, 'Reader App', 'read');
    expect(page.html).toContain('name="access"');
    expect(page.html).toMatch(/<option value="edit" selected>Edit<\/option>/);
    const grantId = new URL(approved.headers.get('location')!).searchParams.get('code')!.split(':')[1];
    expect(await env.DB.prepare('SELECT * FROM grantAccess WHERE grantId = ?').bind(grantId).first()).toEqual({ grantId, userId: user.id, workspaceId: workspaces[0].id, access: 'read' });
    const { items } = await env.OAUTH_PROVIDER.listUserGrants(user.id);
    expect(items.find((g) => g.id === grantId)?.metadata).toMatchObject({ accessTracked: true });
    expect(await grantsOf(cookie)).toMatchObject([{ id: grantId, access: 'read', workspaceRole: 'owner' }]);
  });

  it('a grant works at its level, and a PATCH changes it for the next call', async () => {
    const { cookie, workspaces } = await signIn();
    await seedProject(workspaces[0].id, 'Slate', 'SLATE');
    const { token } = await connect(cookie, 'Leveled', 'read');
    const refused = await callTool(token, 'create_issue', { project: 'SLATE', title: 'x' });
    expect(refused.content[0].text).toBe('This connection is read-only. Change its access in Slate → Settings → Connected apps.');
    const [{ id }] = await grantsOf(cookie);
    const patch = (access: string, headers: Record<string, string> = { Origin: ORIGIN }) =>
      SELF.fetch(`${ORIGIN}/api/oauth/grants/${id}`, { method: 'PATCH', headers: { Cookie: cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ access }) });
    expect((await patch('edit')).status).toBe(200);
    expect((await callTool(token, 'create_issue', { project: 'SLATE', title: 'x' })).isError).toBeFalsy();
    expect((await patch('edit', {})).status).toBe(403);
    expect((await patch('bogus')).status).toBe(400);
  });

  it('consent revokes the grant when the level can\'t be saved', async () => {
    const { cookie, user } = await signIn();
    const clientId = await register('Unsaved');
    const { challenge } = await pkce();
    const page = await consent(cookie, authorizeUrl(clientId, challenge));
    const real = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO grantAccess')) throw new Error('D1 is down');
      return real(sql);
    });
    let res: Response;
    try {
      res = await decide(cookie, page.consentId!, page.workspaceId!, 'allow', 'read');
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("Couldn&#39;t save this connection.");
    expect((await env.OAUTH_PROVIDER.listUserGrants(user.id)).items).toEqual([]);
    // Recorded as revoked in D1 too, so /mcp refuses it even where KV still serves a cached copy.
    const revoked = await env.DB.prepare('SELECT grantId FROM revokedGrants WHERE userId = ?').bind(user.id).all<{ grantId: string }>();
    expect(revoked.results).toHaveLength(1);
  });

  it("consent refuses Manage for a member's workspace", async () => {
    const { cookie, user, workspaces } = await signIn();
    await env.DB.prepare('UPDATE memberships SET role = ? WHERE workspaceId = ? AND userId = ?').bind('member', workspaces[0].id, user.id).run();
    const clientId = await register('Greedy');
    const { challenge } = await pkce();
    const page = await consent(cookie, authorizeUrl(clientId, challenge));
    expect(page.html).not.toContain('value="manage"');
    const res = await decide(cookie, page.consentId!, page.workspaceId!, 'allow', 'manage');
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Manage is only for workspace admins and the owner. Choose Read or Edit.');
    expect((await env.OAUTH_PROVIDER.listUserGrants(user.id)).items).toEqual([]);
  });

  it('disconnect deletes the level row', async () => {
    const { cookie } = await signIn();
    await connect(cookie, 'Gone Soon', 'read');
    const [{ id }] = await grantsOf(cookie);
    expect(await env.DB.prepare('SELECT 1 FROM grantAccess WHERE grantId = ?').bind(id).first()).not.toBeNull();
    expect((await del(`/api/oauth/grants/${id}`, { Cookie: cookie })).status).toBe(200);
    expect(await env.DB.prepare('SELECT 1 FROM grantAccess WHERE grantId = ?').bind(id).first()).toBeNull();
  });

  it('deny returns access_denied to the client', async () => {
    const { cookie } = await signIn();
    const clientId = await register();
    const { challenge } = await pkce();
    const page = await consent(cookie, authorizeUrl(clientId, challenge, 'st8'));
    const denied = await decide(cookie, page.consentId!, page.workspaceId!, 'deny');
    const location = new URL(denied.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('st8');
  });

  it('a consent is single-use and bound to the session that saw it', async () => {
    const a = await signIn();
    const b = await signIn();
    const clientId = await register();
    const { challenge } = await pkce();
    const page = await consent(a.cookie, authorizeUrl(clientId, challenge));
    const stolen = await decide(b.cookie, page.consentId!, page.workspaceId!, 'allow');
    expect(stolen.status).toBe(400);
    expect(await stolen.text()).toContain('This approval belongs to a different sign-in.');
    const reused = await decide(a.cookie, page.consentId!, page.workspaceId!, 'allow');
    expect(reused.status).toBe(400);
    expect(await reused.text()).toContain('This request expired.');
  });

  it('escapes client-supplied names on the consent page', async () => {
    const { cookie } = await signIn();
    const clientId = await register('<img src=x onerror=alert(1)>');
    const { challenge } = await pkce();
    const page = await consent(cookie, authorizeUrl(clientId, challenge));
    expect(page.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(page.html).not.toContain('<img src=x');
  });

  it('API tokens work as bearer tokens on /mcp until revoked (review focus 2)', async () => {
    const { cookie, workspaces, user } = await signIn();
    const token = await createToken(cookie, workspaces[0].slug, 'Headless');
    const who = await callTool(token, 'whoami');
    expect(who.structuredContent).toMatchObject({ user: { email: user.email }, workspace: { slug: workspaces[0].slug }, client: { name: 'Headless' } });
    const tokens = ((await (await SELF.fetch(`${ORIGIN}/api/tokens`, { headers: { Cookie: cookie } })).json()) as { tokens: { id: string }[] }).tokens;
    await del(`/api/tokens/${tokens[0].id}`, { Cookie: cookie });
    expect((await mcpGet(token)).status).toBe(401);
  });

  it('lists connected apps and disconnecting one kills its access token (review focus 2)', async () => {
    const { cookie, workspaces } = await signIn();
    const { token } = await connect(cookie, 'Claude Code');
    const grants = ((await (await SELF.fetch(`${ORIGIN}/api/oauth/grants`, { headers: { Cookie: cookie } })).json()) as { grants: Array<{ id: string; clientName: string; workspaceSlug: string }> }).grants;
    expect(grants).toMatchObject([{ clientName: 'Claude Code', workspaceSlug: workspaces[0].slug }]);
    expect((await del(`/api/oauth/grants/${grants[0].id}`, { Cookie: cookie })).status).toBe(200);
    expect(await env.DB.prepare('SELECT grantId FROM revokedGrants WHERE grantId = ?').bind(grants[0].id).first()).toEqual({ grantId: grants[0].id });
    expect((await mcpGet(token)).status).toBe(401);
  });

  it('a revoked grant is refused on /mcp even while KV still holds its token (cross-colo lag, review focus 2)', async () => {
    const { cookie, user } = await signIn();
    const { token } = await connect(cookie);
    expect((await mcpGet(token)).status).toBe(200);
    const grantId = token.split(':')[1];
    // Only the D1 record, no revokeGrant: KV still has the token, as a colo with a stale cache would.
    await env.DB.prepare('INSERT INTO revokedGrants (grantId, userId, revokedAt) VALUES (?, ?, ?)').bind(grantId, user.id, Date.now()).run();
    const res = await mcpGet(token);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(await res.json()).toEqual({ error: 'invalid_token' });
  });

  it('the connected apps list hides a grant D1 has revoked while KV still lists it (final review)', async () => {
    const { cookie, user } = await signIn();
    const { token } = await connect(cookie, 'Lagging App');
    const grantId = token.split(':')[1];
    const list = async () => ((await (await SELF.fetch(`${ORIGIN}/api/oauth/grants`, { headers: { Cookie: cookie } })).json()) as { grants: Array<{ id: string }> }).grants;
    expect((await list()).map((g) => g.id)).toEqual([grantId]);
    // Only the D1 record, no revokeGrant: KV still lists the grant, as a stale colo would right after a disconnect.
    await env.DB.prepare('INSERT INTO revokedGrants (grantId, userId, revokedAt) VALUES (?, ?, ?)').bind(grantId, user.id, Date.now()).run();
    expect(await list()).toEqual([]);
  });

  it("someone else's grant id is not found, writes nothing, and can't block the owner's disconnect (review focus 2)", async () => {
    const owner = await signIn();
    const other = await signIn();
    const { token } = await connect(owner.cookie);
    const grantId = token.split(':')[1];
    const rows = () => env.DB.prepare('SELECT userId FROM revokedGrants WHERE grantId = ?').bind(grantId).all<{ userId: string }>();
    const attempt = await del(`/api/oauth/grants/${grantId}`, { Cookie: other.cookie });
    expect(attempt.status).toBe(404);
    expect(await attempt.json()).toEqual({ error: 'not_found', message: 'No such connected app.' });
    expect((await rows()).results).toEqual([]);
    expect((await mcpGet(token)).status).toBe(200);
    expect((await del(`/api/oauth/grants/${grantId}`, { Cookie: owner.cookie })).status).toBe(200);
    expect((await rows()).results).toEqual([{ userId: owner.user.id }]);
    expect((await mcpGet(token)).status).toBe(401);
  });

  it('never redirects off-site when the authorize request is invalid (no open redirector)', async () => {
    const clientId = await register('Phish', ['https://evil.example/login']);
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://evil.example/login', state: 's', scope: 'slate' });
    const res = await SELF.fetch(`${ORIGIN}/authorize?${q}`, { redirect: 'manual' });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toContain('Invalid connection request');
  });

  it('limits client registration per IP and in total (FM-99)', async () => {
    const limited = { ...env, OAUTH_REGISTER_LIMIT_PER_IP: '2' };
    const ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    const post = (addr: string | null, init: { method?: string; path?: string } = {}) =>
      new Request(`${ORIGIN}${init.path ?? '/oauth/register'}`, { method: init.method ?? 'POST', headers: addr ? { 'CF-Connecting-IP': addr } : {} });
    try {
      expect(await refusal(post(ip), limited)).toBeNull();
      expect(await refusal(post(ip), limited)).toBeNull();
      const third = await refusal(post(ip), limited);
      expect(third?.status).toBe(429);
      expect(third?.headers.get('Retry-After')).toBe('3600');
      expect(third?.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await third?.json()).toEqual({ error: 'rate_limited', error_description: 'Too many client registrations. Try again later.' });
      expect(await refusal(post('198.51.100.7'), limited)).toBeNull();

      // No address at all counts under "local".
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register-ip:local'").run();
      expect(await refusal(post(null), limited)).toBeNull();
      const local = await env.DB.prepare("SELECT count FROM rateLimits WHERE bucket = 'oauth-register-ip:local'").first<{ count: number }>();
      expect(local?.count).toBe(1);

      // Other methods and paths are never counted.
      const before = await env.DB.prepare("SELECT count FROM rateLimits WHERE bucket = ?").bind(`oauth-register-ip:${ip}`).first<{ count: number }>();
      for (let i = 0; i < 5; i++) {
        expect(await refusal(post(ip, { method: 'GET' }), limited)).toBeNull();
        expect(await refusal(post(ip, { path: '/oauth/token' }), limited)).toBeNull();
      }
      const after = await env.DB.prepare("SELECT count FROM rateLimits WHERE bucket = ?").bind(`oauth-register-ip:${ip}`).first<{ count: number }>();
      expect(after?.count).toBe(before?.count);

      // The global cap applies to a fresh IP.
      await env.DB.prepare("INSERT OR REPLACE INTO rateLimits (bucket, count, expiresAt) VALUES ('oauth-register', 100, ?)").bind(Date.now() + 3_600_000).run();
      const global = await refusal(post('192.0.2.99'), limited);
      expect(global?.status).toBe(429);
      expect(global?.headers.get('Retry-After')).toBe('3600');
    } finally {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register' OR bucket LIKE 'oauth-register-ip:%'").run();
    }

    // Through the Worker, a normal registration still passes.
    expect(await register()).toMatch(/.+/);
  });

  it('keeps a connection alive for as long as it is used: each refresh gives it another 30 days (SLATE-98)', async () => {
    const { cookie, user } = await signIn();
    const clientId = await register('Long Runner');
    const { verifier, challenge } = await pkce();
    const page = await consent(cookie, authorizeUrl(clientId, challenge));
    const approved = await decide(cookie, page.consentId!, page.workspaceId!, 'allow');
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const token = (body: Record<string, string>) =>
      SELF.fetch(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, resource: `${ORIGIN}/mcp`, ...body }) });
    const first = (await (await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier })).json()) as { refresh_token: string };

    // Twenty-five days on, the connection has five days left.
    const grantKey = `grant:${user.id}:${code.split(':')[1]}`;
    const now = Math.floor(Date.now() / 1000);
    const grant = (await env.OAUTH_KV.get(grantKey, 'json')) as { expiresAt: number };
    expect(grant.expiresAt).toBeGreaterThan(now + 29 * 86_400);
    await env.OAUTH_KV.put(grantKey, JSON.stringify({ ...grant, expiresAt: now + 5 * 86_400 }));

    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token });
    expect(refreshed.status).toBe(200);
    const after = (await env.OAUTH_KV.get(grantKey, 'json')) as { expiresAt: number };
    expect(after.expiresAt).toBeGreaterThan(now + 29 * 86_400);
    expect((await mcpGet(((await refreshed.json()) as { access_token: string }).access_token)).status).toBe(200);
  });

  it("counts each app on its own, so one that keeps registering can't shut out the others on its network (FM-99)", async () => {
    const limited = { ...env, OAUTH_REGISTER_LIMIT_PER_IP: '2' };
    const ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    const post = (name: unknown, uris: unknown = ['https://noisy.example/callback']) =>
      new Request(`${ORIGIN}/oauth/register`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': ip, 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: uris }),
      });
    try {
      // A noisy app uses up its own two.
      expect(await refusal(post('Noisy'), limited)).toBeNull();
      expect(await refusal(post('Noisy'), limited)).toBeNull();
      expect((await refusal(post('Noisy'), limited))?.status).toBe(429);
      // Another app at the same address still gets in; a new local port each time is the same app.
      expect(await refusal(post('Claude Code', ['http://localhost:51001/callback']), limited)).toBeNull();
      expect(await refusal(post('Claude Code', ['http://127.0.0.1:51002/callback']), limited)).toBeNull();
      expect((await refusal(post('Claude Code', ['http://localhost:51003/callback']), limited))?.status).toBe(429);
      // The gate leaves the body for the provider to read.
      const req = post('Reader');
      expect(await refusal(req, limited)).toBeNull();
      expect(((await req.json()) as { client_name: string }).client_name).toBe('Reader');
      // Inventing app names doesn't earn an endless budget: the address has a ceiling of five apps' worth (10 here; 5 so far).
      for (let i = 0; i < 5; i++) expect(await refusal(post(`Invented ${i}`), limited)).toBeNull();
      expect((await refusal(post('Invented 5'), limited))?.status).toBe(429);
      // A body that isn't a registration, or is huge, is counted as one nameless app and never throws.
      const junk = (body: string) => new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.44' }, body });
      expect(await refusal(junk('not json'), limited)).toBeNull();
      expect(await refusal(junk(JSON.stringify({ client_name: 'x'.repeat(200_000) })), limited)).toBeNull();
      expect((await refusal(junk('[1,2]'), limited))?.status).toBe(429);
    } finally {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register' OR bucket LIKE 'oauth-register-ip:%'").run();
    }
  });

  it('groups IPv6 clients by /64 and leaves IPv4 and local alone (FM-99)', () => {
    const key = registrationBucketKey('2001:db8:1:2::5');
    expect(key).toBe('oauth-register-ip:2001:0db8:0001:0002::/64');
    expect(registrationBucketKey('2001:DB8:1:2:ffff:eeee:dddd:cccc')).toBe(key);
    expect(registrationBucketKey('2001:db8:1:2::')).toBe(key);
    expect(registrationBucketKey('2001:db8:1:3::5')).not.toBe(key);
    expect(registrationBucketKey('::1')).toBe('oauth-register-ip:0000:0000:0000:0000::/64');
    expect(registrationBucketKey('::ffff:192.0.2.1')).toBe('oauth-register-ip:192.0.2.1');
    expect(registrationBucketKey('::ffff:c000:201')).toBe('oauth-register-ip:192.0.2.1');
    expect(registrationBucketKey('203.0.113.9')).toBe('oauth-register-ip:203.0.113.9');
    expect(registrationBucketKey('local')).toBe('oauth-register-ip:local');
    expect(registrationBucketKey('not:an:ip')).toBe('oauth-register-ip:not:an:ip');
  });

  it('shares one registration budget across a whole IPv6 /64 (FM-99)', async () => {
    const limited = { ...env, OAUTH_REGISTER_LIMIT_PER_IP: '2' };
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}`;
    const req = (addr: string) => new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'CF-Connecting-IP': addr } });
    try {
      expect(await refusal(req(`${prefix}::1`), limited)).toBeNull();
      expect(await refusal(req(`${prefix}:a:b:c:d`), limited)).toBeNull();
      expect((await refusal(req(`${prefix}::ffff`), limited))?.status).toBe(429);
      expect(await refusal(req('2001:db8:ffff:ffff::1'), limited)).toBeNull();
    } finally {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket LIKE 'oauth-register-ip:%'").run();
    }
  });

  it('reserves a global slot before the provider and refunds it unless the client is created (FM-99)', async () => {
    const globalCount = async () =>
      (await env.DB.prepare("SELECT count FROM rateLimits WHERE bucket = 'oauth-register' AND expiresAt > ?").bind(Date.now()).first<{ count: number }>())?.count ?? 0;
    const body = JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Racer', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
    const post = (payload: string, headers: Record<string, string> = {}) =>
      SELF.fetch(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload });
    try {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register'").run();
      await env.DB.prepare("INSERT INTO rateLimits (bucket, count, expiresAt) VALUES ('oauth-register', 5, ?)").bind(Date.now() + 3_600_000).run();
      const bad = await post('{}');
      expect(bad.status).not.toBe(201);
      expect(await globalCount()).toBe(5);

      await register('Counted');
      expect(await globalCount()).toBe(6);

      // A mapped IPv4 address shares the IPv4 bucket.
      const limited = { ...env, OAUTH_REGISTER_LIMIT_PER_IP: '1' };
      const req = (addr: string) => new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'CF-Connecting-IP': addr } });
      expect(await refusal(req('198.51.100.77'), limited)).toBeNull();
      expect((await refusal(req('::ffff:198.51.100.77'), limited))?.status).toBe(429);

      // At the cap, the 429 carries CORS and the exact body, and nothing changes.
      await env.DB.prepare("UPDATE rateLimits SET count = 100 WHERE bucket = 'oauth-register'").run();
      const refused = await post('{}', { Origin: 'https://inspector.example' });
      expect(refused.status).toBe(429);
      expect(refused.headers.get('Retry-After')).toBe('3600');
      expect(refused.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await refused.json()).toEqual({ error: 'rate_limited', error_description: 'Too many client registrations. Try again later.' });
      expect(await globalCount()).toBe(100);

      // An expired window no longer blocks.
      await env.DB.prepare("UPDATE rateLimits SET expiresAt = ? WHERE bucket = 'oauth-register'").bind(Date.now() - 1).run();
      await register('After the window');
      expect(await globalCount()).toBe(1);

      // Concurrent valid registrations from different IPs can't overshoot the cap.
      await env.DB.prepare("UPDATE rateLimits SET count = 99, expiresAt = ? WHERE bucket = 'oauth-register'").bind(Date.now() + 3_600_000).run();
      const results = await Promise.all(['192.0.2.11', '192.0.2.12', '192.0.2.13'].map((ip) => post(body, { 'CF-Connecting-IP': ip })));
      expect(results.map((r) => r.status).sort()).toEqual([201, 429, 429]);
      expect(await globalCount()).toBe(100);
    } finally {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register' OR bucket LIKE 'oauth-register-ip:%'").run();
    }
  });

  it('refunds a reserved slot only from the window it was reserved in (FM-99)', async () => {
    const row = () => env.DB.prepare("SELECT count, expiresAt FROM rateLimits WHERE bucket = 'oauth-register'").first<{ count: number; expiresAt: number }>();
    const req = new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.200' } });
    try {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register'").run();
      const gate = await limitClientRegistration(req, env);
      if (!gate || !('reservedUntil' in gate)) throw new Error('expected a reservation');
      expect(gate.reservedUntil).toBeGreaterThan(Date.now());
      expect(await row()).toEqual({ count: 1, expiresAt: gate.reservedUntil });

      // Refunded inside its own window, the slot comes back.
      await refundClientRegistration(env, gate.reservedUntil);
      expect((await row())?.count).toBe(0);

      // The window rolls over while the registration is still running: the old refund must not touch the new one.
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register'").run();
      const next = gate.reservedUntil + 3_600_000;
      await env.DB.prepare("INSERT INTO rateLimits (bucket, count, expiresAt) VALUES ('oauth-register', 5, ?)").bind(next).run();
      await refundClientRegistration(env, gate.reservedUntil);
      expect(await row()).toEqual({ count: 5, expiresAt: next });
    } finally {
      await env.DB.prepare("DELETE FROM rateLimits WHERE bucket = 'oauth-register' OR bucket LIKE 'oauth-register-ip:%'").run();
    }
  });
});
