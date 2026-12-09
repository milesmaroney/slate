import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { resolveApiToken } from '../worker/auth/api-tokens';
import { ORIGIN, createToken, del, post, signIn } from './helpers';

const list = async (cookie: string) =>
  ((await (await SELF.fetch(`${ORIGIN}/api/tokens`, { headers: { Cookie: cookie } })).json()) as { tokens: Array<Record<string, unknown>> }).tokens;

describe('API tokens', () => {
  it('creates a token shown once, lists it by prefix, and stores only its hash', async () => {
    const { cookie, workspaces } = await signIn();
    const created = await post('/api/tokens', { name: 'CI agent', workspaceSlug: workspaces[0].slug }, { Cookie: cookie });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const token = ((await created.json()) as { token: string }).token;
    expect(token).toMatch(/^slate_[A-Za-z0-9_-]{43}$/);
    const tokens = await list(cookie);
    expect(tokens).toEqual([{ id: expect.any(String), name: 'CI agent', prefix: token.slice(0, 12), workspaceSlug: workspaces[0].slug, createdAt: expect.any(Number), lastUsedAt: null, access: 'edit', workspaceRole: 'owner' }]);
    const row = await env.DB.prepare('SELECT * FROM apiTokens WHERE name = ?').bind('CI agent').first<Record<string, unknown>>();
    expect(Object.values(row!)).not.toContain(token);
  });

  it('resolves a live token to its owner, and stops resolving unknown or revoked ones', async () => {
    const { cookie, workspaces, user } = await signIn();
    const token = await createToken(cookie, workspaces[0].slug);
    const resolved = await resolveApiToken(env, token);
    expect(resolved).toMatchObject({ userId: user.id, workspaceId: workspaces[0].id, user: { id: user.id } });
    expect(await resolveApiToken(env, 'slate_' + 'x'.repeat(43))).toBeNull();
    const [{ id }] = await list(cookie);
    expect((await del(`/api/tokens/${id}`, { Cookie: cookie })).status).toBe(200);
    expect(await list(cookie)).toEqual([]);
    expect(await resolveApiToken(env, token)).toBeNull();
  });

  it('no longer offers a token-to-session exchange', async () => {
    const { cookie, workspaces } = await signIn();
    const token = await createToken(cookie, workspaces[0].slug);
    expect((await post('/api/auth/token-session', { token })).status).toBe(404);
  });

  it('only creates tokens for your own workspaces and needs a name', async () => {
    const { cookie } = await signIn();
    const other = await signIn();
    const res = await post('/api/tokens', { name: 'x', workspaceSlug: other.workspaces[0].slug }, { Cookie: cookie });
    expect(res.status).toBe(404);
    const unnamed = await post('/api/tokens', { name: '  ', workspaceSlug: other.workspaces[0].slug }, { Cookie: other.cookie });
    expect(await unnamed.json()).toEqual({ error: 'invalid', message: 'Name the token.' });
  });

  it('refuses token changes without our Origin, and revoking someone else’s token is a 404', async () => {
    const a = await signIn();
    const b = await signIn();
    await createToken(a.cookie, a.workspaces[0].slug);
    const [{ id }] = await list(a.cookie);
    const foreign = await SELF.fetch(`${ORIGIN}/api/tokens`, { method: 'POST', headers: { Cookie: a.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x', workspaceSlug: a.workspaces[0].slug }) });
    expect(foreign.status).toBe(403);
    expect((await del(`/api/tokens/${id}`, { Cookie: b.cookie })).status).toBe(404);
    expect(await list(a.cookie)).toHaveLength(1);
  });

  const patch = (cookie: string, id: string, body: unknown, headers: Record<string, string> = { Origin: ORIGIN }) =>
    SELF.fetch(`${ORIGIN}/api/tokens/${id}`, { method: 'PATCH', headers: { Cookie: cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('new tokens default to Edit and list their access', async () => {
    const { cookie, workspaces } = await signIn();
    await createToken(cookie, workspaces[0].slug, 'Default');
    await createToken(cookie, workspaces[0].slug, 'Reader', 'read');
    await createToken(cookie, workspaces[0].slug, 'Manager', 'manage');
    const byName = Object.fromEntries((await list(cookie)).map((t) => [t.name, t.access]));
    expect(byName).toEqual({ Default: 'edit', Reader: 'read', Manager: 'manage' });
    const [{ id }] = await list(cookie);
    expect((await patch(cookie, id as string, { access: 'read' })).status).toBe(200);
    expect(await list(cookie)).toContainEqual(expect.objectContaining({ id, access: 'read' }));
  });

  it('refuses Manage for a member', async () => {
    const { cookie, workspaces, user } = await signIn();
    await createToken(cookie, workspaces[0].slug, 'Mine');
    const [{ id }] = await list(cookie);
    await env.DB.prepare('UPDATE memberships SET role = ? WHERE workspaceId = ? AND userId = ?').bind('member', workspaces[0].id, user.id).run();
    const created = await post('/api/tokens', { name: 'Too much', workspaceSlug: workspaces[0].slug, access: 'manage' }, { Cookie: cookie });
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: 'access_too_high', message: 'Manage is only for workspace admins and the owner.' });
    const changed = await patch(cookie, id as string, { access: 'manage' });
    expect(changed.status).toBe(400);
    expect(await changed.json()).toMatchObject({ error: 'access_too_high' });
    expect((await patch(cookie, id as string, { access: 'read' })).status).toBe(200);
    expect(await list(cookie)).toEqual([expect.objectContaining({ access: 'read', workspaceRole: 'member' })]);
  });

  it('PATCH /api/tokens/:id needs the same origin and your own token', async () => {
    const a = await signIn();
    const b = await signIn();
    await createToken(a.cookie, a.workspaces[0].slug, 'A token');
    const [{ id }] = await list(a.cookie);
    expect((await patch(a.cookie, id as string, { access: 'read' }, {})).status).toBe(403);
    expect((await patch(b.cookie, id as string, { access: 'read' })).status).toBe(404);
    expect((await patch(a.cookie, id as string, { access: 'nonsense' })).status).toBe(400);
    expect(await list(a.cookie)).toEqual([expect.objectContaining({ access: 'edit' })]);
  });

  it('an insert without access is Edit (FM-124)', async () => {
    const { user, workspaces } = await signIn();
    await env.DB.prepare('INSERT INTO apiTokens (id, userId, workspaceId, name, tokenHash, prefix, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind('raw-1', user.id, workspaces[0].id, 'Raw', 'hash-raw-1', 'slate_raw', Date.now())
      .run();
    expect(await env.DB.prepare('SELECT access FROM apiTokens WHERE id = ?').bind('raw-1').first()).toEqual({ access: 'edit' });
  });
});
