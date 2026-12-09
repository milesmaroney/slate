import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { newId } from '../shared/ids';
import { syncMirror, workspaceStub } from '../worker/directory';
import { ORIGIN, SEES_ALL, actor, seedIssue, seedProject, signIn } from './helpers';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function put(slug: string, id: string, body: BodyInit | null, headers: Record<string, string> = {}) {
  return SELF.fetch(`${ORIGIN}/api/w/${slug}/files/${id}`, { method: 'PUT', headers: { Origin: ORIGIN, ...headers }, body });
}
const get = (slug: string, id: string, headers: Record<string, string> = {}) => SELF.fetch(`${ORIGIN}/api/w/${slug}/files/${id}`, { headers });

describe('file routes (FM-40)', () => {
  it('round-trips the bytes, content type and name, and returns the attachment fields', async () => {
    const { cookie, workspaces } = await signIn();
    const { slug, id: workspaceId } = workspaces[0];
    const id = newId();
    const res = await put(slug, id, PNG, { Cookie: cookie, 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('Screenshot é 1.png') });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      url: `/api/w/${slug}/files/${id}`,
      r2Key: `ws/${workspaceId}/${id}`,
      size: PNG.byteLength,
      mime: 'image/png',
      name: 'Screenshot é 1.png',
    });
    const down = await get(slug, id, { Cookie: cookie });
    expect(down.status).toBe(200);
    expect(new Uint8Array(await down.arrayBuffer())).toEqual(PNG);
    expect(down.headers.get('content-type')).toBe('image/png');
    expect(down.headers.get('content-disposition')).toBe(`inline; filename*=UTF-8''${encodeURIComponent('Screenshot é 1.png')}`);
    expect(down.headers.get('cache-control')).toBe('private, no-cache');
    expect(down.headers.get('etag')).toBeTruthy();
    expect(down.headers.get('x-content-type-options')).toBe('nosniff');
    expect(down.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  });

  it('requires a session, membership and our origin', async () => {
    const { cookie, workspaces } = await signIn();
    const other = await signIn();
    const slug = workspaces[0].slug;
    const id = newId();
    expect((await put(slug, id, PNG, { 'Content-Type': 'image/png' })).status).toBe(401);
    expect((await put(slug, id, PNG, { Cookie: other.cookie, 'Content-Type': 'image/png' })).status).toBe(404);
    expect((await put(slug, id, PNG, { Cookie: cookie, Origin: 'https://evil.test' })).status).toBe(403);
    expect((await put(slug, id, PNG, { Cookie: cookie, Origin: '' })).status).toBe(403);
    expect((await put(slug, id, PNG, { Cookie: cookie, 'Content-Type': 'image/png' })).status).toBe(201);
    expect((await get(slug, id)).status).toBe(401);
    expect((await get(slug, id, { Cookie: other.cookie })).status).toBe(404);
  });

  it('never serves another workspace’s object, even if the id is known', async () => {
    const a = await signIn();
    const b = await signIn();
    const id = newId();
    expect((await put(a.workspaces[0].slug, id, PNG, { Cookie: a.cookie, 'Content-Type': 'image/png' })).status).toBe(201);
    // b is a member of its own workspace: the same id resolves under b's prefix, where nothing exists.
    expect((await get(b.workspaces[0].slug, id, { Cookie: b.cookie })).status).toBe(404);
    // b cannot write into a's workspace.
    expect((await put(a.workspaces[0].slug, newId(), PNG, { Cookie: b.cookie })).status).toBe(404);
  });

  it('rejects ids that are not lowercase UUIDs and files that are missing', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    for (const bad of ['not-a-uuid', '..%2Fx', newId().toUpperCase()]) {
      expect((await put(slug, bad, PNG, { Cookie: cookie })).status).toBe(400);
      expect((await get(slug, bad, { Cookie: cookie })).status).toBe(404);
    }
    expect((await get(slug, newId(), { Cookie: cookie })).status).toBe(404);
  });

  it('needs a Content-Length (411)', async () => {
    const { cookie, workspaces } = await signIn();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(PNG);
        c.close();
      },
    });
    const res = await SELF.fetch(`${ORIGIN}/api/w/${workspaces[0].slug}/files/${newId()}`, {
      method: 'PUT',
      headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'image/png' },
      body: stream,
      // @ts-expect-error workers fetch option for streaming request bodies
      duplex: 'half',
    });
    expect(res.status).toBe(411);
  });

  it('rejects files over 25 MB (413) and accepts exactly 25 MB', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    const id = newId();
    const tooBig = await put(slug, id, new Uint8Array(26 * 1024 * 1024), { Cookie: cookie, 'Content-Type': 'application/octet-stream' });
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ message: 'Files can be up to 25 MB.' });
    expect(await env.FILES.head(`ws/${workspaces[0].id}/${id}`)).toBeNull();
    const exact = await put(slug, newId(), new Uint8Array(26_214_400), { Cookie: cookie, 'Content-Type': 'application/octet-stream' });
    expect(exact.status).toBe(201);
  });

  it('answers 409 to a second PUT and keeps the first bytes', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    const id = newId();
    expect((await put(slug, id, PNG, { Cookie: cookie, 'Content-Type': 'image/png' })).status).toBe(201);
    expect((await put(slug, id, new Uint8Array([9, 9]), { Cookie: cookie, 'Content-Type': 'image/png' })).status).toBe(409);
    const down = await get(slug, id, { Cookie: cookie });
    expect(new Uint8Array(await down.arrayBuffer())).toEqual(PNG);
  });

  it('lets exactly one of two racing uploads to the same id win', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    const id = newId();
    const results = await Promise.all([1, 2, 3, 4].map((n) => put(slug, id, new Uint8Array([n]), { Cookie: cookie })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
  });

  it('serves SVG and HTML as sandboxed downloads, never inline', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    for (const [type, name] of [
      ['image/svg+xml', 'x.svg'],
      ['text/html', 'x.html'],
      ['application/xhtml+xml', 'x.xhtml'],
    ] as const) {
      const id = newId();
      const body = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      expect((await put(slug, id, body, { Cookie: cookie, 'Content-Type': type, 'X-File-Name': name })).status).toBe(201);
      const down = await get(slug, id, { Cookie: cookie });
      expect(down.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
      expect(down.headers.get('x-content-type-options')).toBe('nosniff');
      expect(down.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(down.headers.get('cache-control')).toBe('private, no-cache');
    expect(down.headers.get('etag')).toBeTruthy();
      await down.arrayBuffer();
    }
  });

  it('drops Content-Type parameters, so a file named .html with an image type is still only an image', async () => {
    const { cookie, workspaces } = await signIn();
    const id = newId();
    expect((await put(workspaces[0].slug, id, PNG, { Cookie: cookie, 'Content-Type': 'image/png; charset=evil', 'X-File-Name': 'sneaky.png.html' })).status).toBe(201);
    const down = await get(workspaces[0].slug, id, { Cookie: cookie });
    expect(down.headers.get('content-type')).toBe('image/png');
    expect(down.headers.get('x-content-type-options')).toBe('nosniff');
    await down.arrayBuffer();
  });

  it('serves non-image types as octet-stream so they cannot load as same-origin scripts or styles', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    for (const [type, name] of [
      ['text/javascript', 'x.js'],
      ['text/css', 'x.css'],
      ['application/json', 'x.json'],
      ['image/svg+xml', 'x.svg'],
      ['text/html', 'x.html'],
    ] as const) {
      const id = newId();
      const res = await put(slug, id, 'x', { Cookie: cookie, 'Content-Type': type, 'X-File-Name': name });
      expect(((await res.json()) as { mime: string }).mime).toBe(type); // the attachment row keeps the real type
      const down = await get(slug, id, { Cookie: cookie });
      expect(down.headers.get('content-type')).toBe('application/octet-stream');
      expect(down.headers.get('content-disposition')).toMatch(/^attachment;/);
      await down.arrayBuffer();
    }
  });

  it('stores a 0-byte file as an empty object', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    const id = newId();
    const res = await put(slug, id, new Uint8Array(0), { Cookie: cookie, 'Content-Type': 'text/plain', 'X-File-Name': 'empty.txt' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ size: 0, mime: 'text/plain', name: 'empty.txt' });
    const down = await get(slug, id, { Cookie: cookie });
    expect(down.status).toBe(200);
    expect((await down.arrayBuffer()).byteLength).toBe(0);
    expect((await put(slug, id, new Uint8Array(0), { Cookie: cookie })).status).toBe(409);
  });

  it('serves raster images inline and nothing else', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    for (const [type, disposition] of [
      ['image/png', 'inline'],
      ['image/jpeg', 'inline'],
      ['image/gif', 'inline'],
      ['image/webp', 'inline'],
      ['image/avif', 'inline'],
      ['image/bmp', 'attachment'],
      ['application/pdf', 'attachment'],
    ] as const) {
      const id = newId();
      expect((await put(slug, id, PNG, { Cookie: cookie, 'Content-Type': type, 'X-File-Name': 'f' })).status).toBe(201);
      const down = await get(slug, id, { Cookie: cookie });
      expect(down.headers.get('content-disposition')).toBe(`${disposition}; filename*=UTF-8''f`);
      await down.arrayBuffer();
    }
  });

  it('stores octet-stream for a missing or malformed Content-Type', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    for (const type of [undefined, '', 'nonsense', 'text/ht ml', 'a/b/c']) {
      const id = newId();
      const headers: Record<string, string> = { Cookie: cookie };
      if (type !== undefined) headers['Content-Type'] = type;
      const res = await put(slug, id, PNG, headers);
      expect(res.status).toBe(201);
      expect(((await res.json()) as { mime: string }).mime).toBe('application/octet-stream');
      const down = await get(slug, id, { Cookie: cookie });
      expect(down.headers.get('content-type')).toBe('application/octet-stream');
      expect(down.headers.get('content-disposition')).toMatch(/^attachment;/);
      await down.arrayBuffer();
    }
  });

  it('sanitises the file name: no separators, control characters or header injection, capped at 200', async () => {
    const { cookie, workspaces } = await signIn();
    const slug = workspaces[0].slug;
    const upload = async (rawName: string | undefined) => {
      const id = newId();
      const headers: Record<string, string> = { Cookie: cookie, 'Content-Type': 'application/pdf' };
      if (rawName !== undefined) headers['X-File-Name'] = rawName;
      const res = await put(slug, id, PNG, headers);
      expect(res.status).toBe(201);
      const { name } = (await res.json()) as { name: string };
      const down = await get(slug, id, { Cookie: cookie });
      await down.arrayBuffer();
      return { name, disposition: down.headers.get('content-disposition')! };
    };
    expect((await upload(encodeURIComponent('../../etc/pass\\wd'))).name).toBe('....etcpasswd');
    expect((await upload(encodeURIComponent('a\r\nSet-Cookie: x=1\u0000.txt'))).name).toBe('aSet-Cookie: x=1.txt');
    expect((await upload('%E0%A4%A')).name).toBe('file');
    expect((await upload(undefined)).name).toBe('file');
    expect((await upload(encodeURIComponent('///'))).name).toBe('file');
    expect((await upload(encodeURIComponent('a\u200eb\u202ec\u2066d\u2069e\ufeff\u200bf\u2028g\u2029h.pdf'))).name).toBe('abcdefgh.pdf');
    const long = await upload(encodeURIComponent('x'.repeat(500) + '.png'));
    expect(long.name).toHaveLength(200);
    const quoted = await upload(encodeURIComponent(`it's (a) *file*;"q".pdf`));
    expect(quoted.disposition).toBe("attachment; filename*=UTF-8''it%27s%20%28a%29%20%2Afile%2A%3B%22q%22.pdf");
  });
});


describe('files of hidden projects (SLATE-93, FM-138)', () => {
  async function setup() {
    const owner = await signIn();
    const ws = owner.workspaces[0];
    const open = await seedProject(ws.id, 'Open', 'OPEN');
    const secret = await seedProject(ws.id, 'Secret', 'SECRET');
    const openIssue = await seedIssue(ws.id, open, 'Open work');
    const secretIssue = await seedIssue(ws.id, secret, 'Secret work');
    const member = await signIn();
    await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(ws.id, member.user.id, 'member', Date.now()).run();
    await syncMirror(env, ws.id);
    const stub = workspaceStub(env, ws.id);
    const run = async (name: string, args: unknown) => expect(await stub.mutate({ mid: newId(), name, args }, actor, 'owner', SEES_ALL), name).toMatchObject({ ok: true });
    const upload = async () => {
      const id = newId();
      expect((await put(ws.slug, id, PNG, { Cookie: owner.cookie, 'Content-Type': 'image/png' })).status).toBe(201);
      return id;
    };
    const url = (id: string) => `/api/w/${ws.slug}/files/${id}`;
    const attach = (issueId: string, id: string) =>
      run('attachment.create', { id, issueId, kind: 'file', title: 'shot.png', url: url(id), r2Key: `ws/${ws.id}/${id}`, size: PNG.byteLength, mime: 'image/png' });
    const secretAttached = await upload();
    await attach(secretIssue, secretAttached);
    const secretDescription = await upload();
    await run('issue.update', { id: secretIssue, description: `![x](${url(secretDescription)})` });
    const secretComment = await upload();
    await run('comment.create', { id: newId(), issueId: secretIssue, body: `see ${url(secretComment)}` });
    const secretMilestone = await upload();
    await run('milestone.create', { id: newId(), projectId: secret, name: 'M', description: `![x](${url(secretMilestone)})` });
    const secretProjectText = await upload();
    await run('project.update', { id: secret, description: `![x](${url(secretProjectText)})` });
    const pasted = await upload();
    await run('issue.update', { id: secretIssue, description: `![x](${url(secretDescription)}) ![y](${url(pasted)})` });
    await run('issue.update', { id: openIssue, description: `![y](${url(pasted)})` });
    const openOnly = await upload();
    await attach(openIssue, openOnly);
    const fresh = await upload();
    await run('project.setVisibility', { id: secret, visibility: 'restricted' });
    return { ws, owner, member, hidden: [secretAttached, secretDescription, secretComment, secretMilestone, secretProjectText, pasted], visible: [openOnly, fresh] };
  }

  it('is 404 for a restricted viewer, byte-identical to a missing file, and 200 for the owner and for open files', async () => {
    const t = await setup();
    const missing = await get(t.ws.slug, newId(), { Cookie: t.member.cookie });
    const missingBody = await missing.text();
    expect(missing.status).toBe(404);
    for (const id of t.hidden) {
      const res = await get(t.ws.slug, id, { Cookie: t.member.cookie });
      expect(res.status, id).toBe(404);
      expect(await res.text()).toBe(missingBody);
      expect([...res.headers].sort()).toEqual([...missing.headers].sort());
      expect((await get(t.ws.slug, id, { Cookie: t.owner.cookie })).status).toBe(200);
    }
    for (const id of t.visible) {
      const res = await get(t.ws.slug, id, { Cookie: t.member.cookie });
      expect(res.status, id).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-cache');
      expect(res.headers.get('etag')).toBeTruthy();
    }
  });

  it('revalidates with If-None-Match (304) only after the access check', async () => {
    const t = await setup();
    const first = await get(t.ws.slug, t.visible[0], { Cookie: t.member.cookie });
    const etag = first.headers.get('etag')!;
    const again = await get(t.ws.slug, t.visible[0], { Cookie: t.member.cookie, 'If-None-Match': etag });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect(again.headers.get('cache-control')).toBe('private, no-cache');
    const ownerTag = (await get(t.ws.slug, t.hidden[0], { Cookie: t.owner.cookie })).headers.get('etag')!;
    const hidden = await get(t.ws.slug, t.hidden[0], { Cookie: t.member.cookie, 'If-None-Match': ownerTag });
    expect(hidden.status).toBe(404);
  });
});
