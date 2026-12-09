import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import { ORIGIN, post, signIn, wrapSocket } from './helpers';
import { SCHEMA_VERSION } from '../worker/workspace/migrations';

const get = (path: string, headers: Record<string, string> = {}) => SELF.fetch(`${ORIGIN}${path}`, { headers });

async function openSync(slug: string, cookie: string, origin = ORIGIN) {
  return SELF.fetch(`${ORIGIN}/api/w/${slug}/sync`, { headers: { Upgrade: 'websocket', Origin: origin, Cookie: cookie } });
}

describe('workspace routes', () => {
  it('snapshot needs a session and membership, and returns the seeded workspace', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    expect((await get(`/api/w/${slug}/snapshot`)).status).toBe(401);
    expect((await get('/api/w/not-mine/snapshot', { Cookie: cookie })).status).toBe(404);
    const res = await get(`/api/w/${slug}/snapshot`, { Cookie: cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const snap = (await res.json()) as { schemaVersion: number; seq: number; workspace: { slug: string }; rows: { issueTypes: unknown[]; members: unknown[] } };
    expect(snap).toMatchObject({ schemaVersion: SCHEMA_VERSION, seq: 6, workspace: { slug } });
    expect(snap.rows.issueTypes).toHaveLength(5);
    // The snapshot route passes D1's member list, so the mirror holds the owner (FM-115).
    expect(snap.rows.members).toHaveLength(1);
  });

  it('the sync route requires an upgrade, our origin, and a session', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    expect((await get(`/api/w/${slug}/sync`, { Cookie: cookie, Origin: ORIGIN })).status).toBe(426);
    expect((await openSync(slug, cookie, 'https://evil.test')).status).toBe(403);
    expect((await openSync(slug, 'slate_session=nope')).status).toBe(401);
  });

  it('opens a socket that speaks the sync protocol as the signed-in user', async () => {
    const { cookie, workspaces, user } = await signIn();
    // Like the real client: load the snapshot, then hello at its seq (seq 0 would replay the seed changes, actor "system").
    const snap = (await (await get(`/api/w/${workspaces[0].slug}/snapshot`, { Cookie: cookie })).json()) as { seq: number };
    const res = await openSync(workspaces[0].slug, cookie);
    expect(res.status).toBe(101);
    const ws = wrapSocket(res.webSocket!);
    ws.send({ t: 'hello', seq: snap.seq, schemaVersion: SCHEMA_VERSION });
    await ws.next('ready');
    ws.send({
      t: 'mutate',
      mid: newId(),
      name: 'project.create',
      args: { id: newId(), name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) },
    });
    const { changes } = await ws.next('changes');
    expect(changes[0].actor).toEqual({ kind: 'user', id: user.id, name: user.name });
  });

  it('FM-13: signing out closes that session’s sockets with 4401', async () => {
    const { cookie, workspaces } = await signIn();
    const ws = wrapSocket((await openSync(workspaces[0].slug, cookie)).webSocket!);
    ws.send({ t: 'hello', seq: 0, schemaVersion: SCHEMA_VERSION });
    await ws.next('ready');
    await post('/api/auth/signout', {}, { Cookie: cookie });
    expect(await ws.closed()).toBe(4401);
  });
});
