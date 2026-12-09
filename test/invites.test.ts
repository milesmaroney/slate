import { SELF, env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { newId } from '../shared/ids';
import type { MemberRow, Snapshot } from '../shared/schema';
import { sha256Hex } from '../worker/http';
import { createWorkspace } from '../worker/workspaces';
import { ORIGIN, del, latestToken, post, signIn, uniqueEmail } from './helpers';

const MINUTE = 60_000;
const exampleEmail = (tag = 'dillon') => `${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`;

/** Miles (named, as the invite email uses his name) owns a team workspace "Anytime". */
async function setup() {
  const miles = await signIn(uniqueEmail('miles'));
  await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind('Miles', miles.user.id).run();
  const workspace = await createWorkspace(env, { ...miles.user, name: 'Miles' }, 'Anytime');
  return { miles, workspace, headers: { Cookie: miles.cookie } };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const invite = (s: Setup, email: string) => post(`/api/w/${s.workspace.slug}/invites`, { email }, s.headers);
const accept = (token: string, cookie?: string) => post('/api/invites/accept', { token }, cookie ? { Cookie: cookie } : {});
const list = (s: Setup, cookie = s.miles.cookie) => SELF.fetch(`${ORIGIN}/api/w/${s.workspace.slug}/invites`, { headers: { Cookie: cookie } });

async function invited(s: Setup, email: string) {
  const res = await invite(s, email);
  expect(res.status).toBe(201);
  const { invite: info } = (await res.json()) as { invite: { id: string } };
  return { id: info.id, token: await latestToken(email.trim().toLowerCase()) };
}

async function membershipOf(workspaceId: string, email: string): Promise<{ role: string }[]> {
  const { results } = await env.DB.prepare('SELECT m.role FROM memberships m JOIN users u ON u.id = m.userId WHERE m.workspaceId = ? AND u.email = ?')
    .bind(workspaceId, email.trim().toLowerCase())
    .all<{ role: string }>();
  return results;
}

async function addMember(workspaceId: string, role: 'member' | 'admin' = 'member') {
  const person = await signIn(uniqueEmail('member'));
  await env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(workspaceId, person.user.id, role, Date.now()).run();
  return person;
}

const outboxCount = async (to: string) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM emailOutbox WHERE toAddress = ?').bind(to).first<{ n: number }>())!.n;

describe('invites', () => {
  it('FM-120: personal workspaces refuse invites', async () => {
    const miles = await signIn(uniqueEmail('miles'));
    const personal = miles.workspaces[0];
    const res = await post(`/api/w/${personal.slug}/invites`, { email: exampleEmail() }, { Cookie: miles.cookie });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'personal_workspace' });

    const token = 'personal-token-' + crypto.randomUUID();
    const email = exampleEmail();
    await env.DB.prepare('INSERT INTO invites (id, workspaceId, email, tokenHash, invitedBy, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), personal.id, email, await sha256Hex(token), miles.user.id, Date.now(), Date.now() + 60 * MINUTE)
      .run();
    const accepted = await accept(token);
    expect(accepted.status).toBe(400);
    expect(await accepted.json()).toMatchObject({ error: 'invite_invalid' });
    expect(await membershipOf(personal.id, email)).toEqual([]);

    // Resend refuses too, even for a hand-made row.
    const row = await env.DB.prepare('SELECT id FROM invites WHERE email = ?').bind(email).first<{ id: string }>();
    const resent = await post(`/api/w/${personal.slug}/invites/${row!.id}/resend`, {}, { Cookie: miles.cookie });
    expect(resent.status).toBe(400);
    expect(await resent.json()).toMatchObject({ error: 'personal_workspace' });
  });

  it("only admins and the owner invite, and members don't see invites", async () => {
    const s = await setup();
    const member = await addMember(s.workspace.id);
    const email = exampleEmail();
    const made = await post(`/api/w/${s.workspace.slug}/invites`, { email }, { Cookie: member.cookie });
    expect(made.status).toBe(403);
    expect(await made.json()).toMatchObject({ error: 'forbidden', message: 'Only workspace admins can do that.' });
    expect((await list(s, member.cookie)).status).toBe(403);
    expect(await outboxCount(email)).toBe(0);

    const { id } = await invited(s, email);
    expect((await post(`/api/w/${s.workspace.slug}/invites/${id}/resend`, {}, { Cookie: member.cookie })).status).toBe(403);
    expect((await del(`/api/w/${s.workspace.slug}/invites/${id}`, { Cookie: member.cookie })).status).toBe(403);

    const admin = await addMember(s.workspace.id, 'admin');
    expect((await list(s, admin.cookie)).status).toBe(200);
    expect((await post(`/api/w/${s.workspace.slug}/invites`, { email: exampleEmail() }, { Cookie: admin.cookie })).status).toBe(201);
    // A stranger is not in the workspace at all.
    const stranger = await signIn(uniqueEmail('stranger'));
    expect((await list(s, stranger.cookie)).status).toBe(404);
  });

  it('sends the invite email', async () => {
    const s = await setup();
    const email = exampleEmail();
    await invited(s, email);
    const mail = await env.DB.prepare('SELECT subject, text, html FROM emailOutbox WHERE toAddress = ?').bind(email).first<{ subject: string; text: string; html: string }>();
    expect(mail!.subject).toBe('Miles invited you to Anytime on Slate');
    expect(mail!.text).toContain('/invite#token=');
    expect(mail!.text).toContain('The invite works once and expires in 7 days.');
    expect(mail!.html).toContain('/invite#token=');
  });

  it('escapes names in the html of the invite email', async () => {
    const miles = await signIn(uniqueEmail('miles'));
    await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind('Miles', miles.user.id).run();
    const ws = await createWorkspace(env, { ...miles.user, name: 'Miles' }, '<b>Any</b> & time');
    const email = exampleEmail();
    expect((await post(`/api/w/${ws.slug}/invites`, { email }, { Cookie: miles.cookie })).status).toBe(201);
    const mail = await env.DB.prepare('SELECT html FROM emailOutbox WHERE toAddress = ?').bind(email).first<{ html: string }>();
    expect(mail!.html).not.toContain('<b>');
    expect(mail!.html).toContain('&lt;b&gt;Any&lt;/b&gt; &amp; time');
  });

  it('matches invite emails case-insensitively (FM-112)', async () => {
    const s = await setup();
    const email = exampleEmail();
    const { id, token } = await invited(s, `  ${email.replace(/^d/, 'D').replace('example', 'Example')} `);
    const stored = await env.DB.prepare('SELECT email FROM invites WHERE id = ?').bind(id).first<{ email: string }>();
    expect(stored!.email).toBe(email);
    const res = await accept(token);
    expect(res.status).toBe(200);
    expect(await membershipOf(s.workspace.id, email)).toEqual([{ role: 'member' }]);
  });

  it('inviting a current member says Already a member', async () => {
    const s = await setup();
    const member = await addMember(s.workspace.id);
    for (const email of [member.email, member.email.toUpperCase(), s.miles.email]) {
      const res = await invite(s, email);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'already_member', message: 'Already a member' });
    }
  });

  it('lists pending invites, expired ones flagged, and not accepted or cancelled ones', async () => {
    const s = await setup();
    const a = await invited(s, exampleEmail('a'));
    const b = await invited(s, exampleEmail('b'));
    const c = await invited(s, exampleEmail('c'));
    const d = await invited(s, exampleEmail('d'));
    expect((await accept(a.token)).status).toBe(200);
    expect((await del(`/api/w/${s.workspace.slug}/invites/${b.id}`, s.headers)).status).toBe(200);
    await env.DB.prepare('UPDATE invites SET expiresAt = ? WHERE id = ?').bind(Date.now() - 1000, c.id).run();
    const res = await list(s);
    expect(res.status).toBe(200);
    const { invites } = (await res.json()) as { invites: { id: string; invitedByName: string; expired: boolean; email: string }[] };
    expect(invites.map((i) => [i.id, i.expired]).sort()).toEqual([[c.id, true], [d.id, false]].sort());
    expect(invites[0].invitedByName).toBe('Miles');
  });

  it('FM-112: a token works once; resend and cancel kill old links; expiry is refused', async () => {
    const s = await setup();
    const refused = async (token: string) => {
      const res = await accept(token);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe('invite_invalid');
      return body;
    };

    const once = exampleEmail('once');
    const first = await invited(s, once);
    expect((await accept(first.token)).status).toBe(200);
    expect((await refused(first.token)).message).toBe('This invite has expired or was cancelled. Ask Miles for a new one.');

    const resend = exampleEmail('resend');
    const old = await invited(s, resend);
    const res = await post(`/api/w/${s.workspace.slug}/invites/${old.id}/resend`, {}, s.headers);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { invite: { id: string } }).invite.id).toBe(old.id);
    const fresh = await latestToken(resend);
    expect(fresh).not.toBe(old.token);
    await refused(old.token);
    expect((await accept(fresh)).status).toBe(200);

    const cancel = exampleEmail('cancel');
    const cancelled = await invited(s, cancel);
    expect((await del(`/api/w/${s.workspace.slug}/invites/${cancelled.id}`, s.headers)).status).toBe(200);
    await refused(cancelled.token);
    expect((await del(`/api/w/${s.workspace.slug}/invites/${cancelled.id}`, s.headers)).status).toBe(404);
    expect(await membershipOf(s.workspace.id, cancel)).toEqual([]);

    const expiring = exampleEmail('expired');
    const expired = await invited(s, expiring);
    await env.DB.prepare('UPDATE invites SET expiresAt = ? WHERE id = ?').bind(Date.now() - 1000, expired.id).run();
    await refused(expired.token);
    expect(await membershipOf(s.workspace.id, expiring)).toEqual([]);

    const unknown = await refused('never-issued-' + crypto.randomUUID());
    expect(unknown.message).toBe('This invite has expired or was cancelled. Ask the person who invited you for a new one.');
    // Resending a used invite is not found.
    expect((await post(`/api/w/${s.workspace.slug}/invites/${first.id}/resend`, {}, s.headers)).status).toBe(404);
    // Another workspace's admin can't touch this invite by id.
    const other = await signIn(uniqueEmail('other'));
    const theirs = await createWorkspace(env, other.user, 'Elsewhere');
    expect((await del(`/api/w/${theirs.slug}/invites/${old.id}`, { Cookie: other.cookie })).status).toBe(404);
  });

  it('FM-112: a new account through an invite bypasses the allowlist for that email only', async () => {
    const s = await setup();
    const email = exampleEmail();
    const { token } = await invited(s, email);
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()).toBeNull();

    const res = await accept(token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { email: string }; workspaces: { slug: string; kind: string }[]; workspace: { slug: string }; signedIn: boolean };
    expect(body.signedIn).toBe(true);
    expect(body.workspace.slug).toBe(s.workspace.slug);
    expect(res.headers.get('set-cookie')).toMatch(/^slate_session=/);
    expect(body.user.email).toBe(email);
    expect(body.workspaces.map((w) => w.kind).sort()).toEqual(['personal', 'team']);
    expect(await membershipOf(s.workspace.id, email)).toEqual([{ role: 'member' }]);
    const personal = await env.DB.prepare("SELECT w.id FROM workspaces w JOIN memberships m ON m.workspaceId = w.id JOIN users u ON u.id = m.userId WHERE u.email = ? AND w.kind = 'personal'").bind(email).first();
    expect(personal).not.toBeNull();
    // The new session works.
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    const me = await SELF.fetch(`${ORIGIN}/api/me`, { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);

    // The bypass is only for that address.
    const other = exampleEmail('other');
    expect((await post('/api/auth/email-link', { email: other })).status).toBe(200);
    expect(await outboxCount(other)).toBe(0);
    expect((await post('/api/auth/email-link', { email })).status).toBe(200);
  });

  it('FM-112: signed in as someone else changes nothing', async () => {
    const s = await setup();
    const email = exampleEmail();
    const { token } = await invited(s, email);
    const res = await accept(token, s.miles.cookie);
    expect(res.status).toBe(409);
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = (await res.json()) as Record<string, string>;
    expect(body).toMatchObject({ error: 'invite_other_account', inviteEmail: email, signedInEmail: s.miles.email });
    expect(body.message).toBe(`This invite is for ${email}. You're signed in as ${s.miles.email}.`);
    expect(await membershipOf(s.workspace.id, email)).toEqual([]);
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()).toBeNull();
    // Still valid afterwards.
    expect((await accept(token)).status).toBe(200);
    // An unknown token doesn't reveal anything to a signed-in person.
    const unknown = await accept('nothing-here-' + crypto.randomUUID(), s.miles.cookie);
    expect(unknown.status).toBe(400);
  });

  it('existing account, nobody signed in: adds the membership and signs in', async () => {
    const s = await setup();
    const dillon = await signIn(uniqueEmail('dillon'));
    const { token } = await invited(s, dillon.email);
    const res = await accept(token);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toMatch(/^slate_session=/);
    const body = (await res.json()) as { user: { id: string }; signedIn: boolean };
    expect(body.signedIn).toBe(true);
    expect(body.user.id).toBe(dillon.user.id);
    expect(await membershipOf(s.workspace.id, dillon.email)).toEqual([{ role: 'member' }]);
  });

  it('signed in as the invitee: adds the membership without a new session', async () => {
    const s = await setup();
    const dillon = await signIn(uniqueEmail('dillon'));
    const { token } = await invited(s, dillon.email);
    const res = await accept(token, dillon.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = (await res.json()) as { signedIn: boolean; workspaces: { slug: string }[]; workspace: { slug: string } };
    expect(body.signedIn).toBe(false);
    expect(body.workspaces.map((w) => w.slug)).toContain(s.workspace.slug);
    expect(await membershipOf(s.workspace.id, dillon.email)).toEqual([{ role: 'member' }]);
  });

  it('an existing member or the owner accepting keeps their role', async () => {
    const s = await setup();
    const admin = await addMember(s.workspace.id, 'admin');
    // An invite made before they joined by another route.
    await env.DB.prepare('INSERT INTO invites (id, workspaceId, email, tokenHash, invitedBy, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), s.workspace.id, admin.email, await sha256Hex('t-admin-token-xxxxxxxxxxxxxxxxxxxx'), s.miles.user.id, Date.now(), Date.now() + 60 * MINUTE)
      .run();
    expect((await accept('t-admin-token-xxxxxxxxxxxxxxxxxxxx', admin.cookie)).status).toBe(200);
    expect(await membershipOf(s.workspace.id, admin.email)).toEqual([{ role: 'admin' }]);
  });

  it('FM-113: two accepts racing make one membership', async () => {
    const s = await setup();
    const email = exampleEmail();
    const { token } = await invited(s, email);
    const [a, b] = await Promise.all([accept(token), accept(token)]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const refusal = a.status === 400 ? a : b;
    expect(await refusal.json()).toMatchObject({ error: 'invite_invalid' });
    expect(await membershipOf(s.workspace.id, email)).toEqual([{ role: 'member' }]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').bind(email).first<{ n: number }>())!.n).toBe(1);
  });

  it('FM-113: a cancel racing an accept applies exactly one', async () => {
    for (let i = 0; i < 4; i++) {
      const s = await setup();
      const email = exampleEmail();
      const { id, token } = await invited(s, email);
      const [accepted, cancelled] = await Promise.all([accept(token), del(`/api/w/${s.workspace.slug}/invites/${id}`, s.headers)]);
      const members = await membershipOf(s.workspace.id, email);
      if (members.length === 1) {
        expect(accepted.status).toBe(200);
        expect(cancelled.status).toBe(404);
      } else {
        expect(members).toEqual([]);
        expect(accepted.status).toBe(400);
        expect(await accepted.json()).toMatchObject({ error: 'invite_invalid' });
        expect(cancelled.status).toBe(200);
      }
    }
  });

  it('FM-113: two invites to one address racing leave one pending row', async () => {
    const s = await setup();
    const email = exampleEmail();
    const [a, b] = await Promise.all([invite(s, email), invite(s, email)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM invites WHERE workspaceId = ? AND email = ? AND acceptedAt IS NULL AND revokedAt IS NULL').bind(s.workspace.id, email).first<{ n: number }>())!.n).toBe(1);
  });

  it('accept syncs the mirror', async () => {
    const s = await setup();
    const email = exampleEmail();
    const { token } = await invited(s, email);
    const res = await accept(token);
    const { user } = (await res.json()) as { user: { id: string } };
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(s.workspace.id));
    const members = ((await stub.snapshot()) as unknown as Snapshot).rows.members as MemberRow[];
    expect(members.find((m) => m.id === user.id)).toMatchObject({ email, role: 'member', removedAt: null });
  });

  it('rate limits invites per email and per workspace', async () => {
    const s = await setup();
    const email = exampleEmail();
    for (let i = 0; i < 3; i++) expect((await invite(s, email)).status).toBe(201);
    const limited = await invite(s, email);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited', message: 'Too many invites. Try again later.' });
    // A re-invite is a resend: one pending row, and only the last link works.
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM invites WHERE workspaceId = ? AND email = ?').bind(s.workspace.id, email).first<{ n: number }>())!.n).toBe(1);

    const w = await setup();
    // 1 already counted for none; 20 distinct addresses fit, the 21st does not.
    for (let i = 0; i < 20; i++) expect((await invite(w, exampleEmail('n'))).status).toBe(201);
    expect((await invite(w, exampleEmail('n'))).status).toBe(429);
  });
});

describe('invites with a role (SLATE-90)', () => {
  const inviteAs = (s: Setup, email: string, role?: string, cookie = s.miles.cookie) =>
    post(`/api/w/${s.workspace.slug}/invites`, role === undefined ? { email } : { email, role }, { Cookie: cookie });

  it('the owner invites as admin: the invite lists its role and accepting makes an admin', async () => {
    const s = await setup();
    const email = exampleEmail();
    const res = await inviteAs(s, email, 'admin');
    expect(res.status).toBe(201);
    expect(((await res.json()) as { invite: { role: string } }).invite.role).toBe('admin');
    const listed = (await (await list(s)).json()) as { invites: { email: string; role: string }[] };
    expect(listed.invites.find((i) => i.email === email)?.role).toBe('admin');
    const mail = await env.DB.prepare('SELECT text, html FROM emailOutbox WHERE toAddress = ? ORDER BY createdAt DESC LIMIT 1').bind(email).first<{ text: string; html: string }>();
    expect(mail!.text).toContain('invited you to Anytime on Slate as an admin:');
    expect((await accept(await latestToken(email))).status).toBe(200);
    expect(await membershipOf(s.workspace.id, email)).toEqual([{ role: 'admin' }]);
    const snap = (await (await SELF.fetch(`${ORIGIN}/api/w/${s.workspace.slug}/snapshot`, { headers: s.headers })).json()) as Snapshot;
    expect((snap.rows.members as MemberRow[]).find((m) => m.email === email)?.role).toBe('admin');
  });

  it('an invite without a role, or role member, makes a member', async () => {
    const s = await setup();
    const a = exampleEmail('a');
    const b = exampleEmail('b');
    expect(((await (await inviteAs(s, a)).json()) as { invite: { role: string } }).invite.role).toBe('member');
    expect((await inviteAs(s, b, 'member')).status).toBe(201);
    await accept(await latestToken(a));
    await accept(await latestToken(b));
    expect(await membershipOf(s.workspace.id, a)).toEqual([{ role: 'member' }]);
    expect(await membershipOf(s.workspace.id, b)).toEqual([{ role: 'member' }]);
    const mail = await env.DB.prepare('SELECT text FROM emailOutbox WHERE toAddress = ? LIMIT 1').bind(a).first<{ text: string }>();
    expect(mail!.text).not.toContain('as an admin');
  });

  it('only the owner invites as admin; an admin may still invite members', async () => {
    const s = await setup();
    const admin = await addMember(s.workspace.id, 'admin');
    const email = exampleEmail();
    const refused = await inviteAs(s, email, 'admin', admin.cookie);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'forbidden', message: 'Only the workspace owner can do that.' });
    expect(await outboxCount(email)).toBe(0);
    expect((await inviteAs(s, email, 'member', admin.cookie)).status).toBe(201);
  });

  it('refuses any other role', async () => {
    const s = await setup();
    for (const role of ['owner', 'superuser', '']) expect((await inviteAs(s, exampleEmail(), role)).status).toBe(400);
  });

  it('resend keeps the role; re-inviting a pending address sets it', async () => {
    const s = await setup();
    const email = exampleEmail();
    const first = (await (await inviteAs(s, email, 'admin')).json()) as { invite: { id: string } };
    const resent = await post(`/api/w/${s.workspace.slug}/invites/${first.invite.id}/resend`, {}, s.headers);
    expect(((await resent.json()) as { invite: { role: string } }).invite.role).toBe('admin');
    const again = (await (await inviteAs(s, email, 'member')).json()) as { invite: { id: string; role: string } };
    expect(again.invite).toMatchObject({ id: first.invite.id, role: 'member' });
    await accept(await latestToken(email));
    expect(await membershipOf(s.workspace.id, email)).toEqual([{ role: 'member' }]);
  });

  it("an admin can't change, resend or revive an owner's admin invite", async () => {
    const s = await setup();
    const admin = await addMember(s.workspace.id, 'admin');
    const email = exampleEmail();
    await inviteAs(s, email, 'admin');
    const before = await env.DB.prepare('SELECT tokenHash, expiresAt, role FROM invites WHERE email = ?').bind(email).first();
    // Re-inviting the address as a member would change what the owner chose.
    expect((await inviteAs(s, email, 'member', admin.cookie)).status).toBe(403);
    // Resending would restart its 7 days (or revive an expired one): owner only, too.
    const row = ((await (await list(s)).json()) as { invites: { id: string; email: string }[] }).invites.find((i) => i.email === email)!;
    const resent = await post(`/api/w/${s.workspace.slug}/invites/${row.id}/resend`, {}, { Cookie: admin.cookie });
    expect(resent.status).toBe(403);
    expect(await resent.json()).toMatchObject({ message: 'Only the workspace owner can do that.' });
    await env.DB.prepare('UPDATE invites SET expiresAt = ? WHERE email = ?').bind(Date.now() - 1000, email).run();
    expect((await post(`/api/w/${s.workspace.slug}/invites/${row.id}/resend`, {}, { Cookie: admin.cookie })).status).toBe(403);
    const after = await env.DB.prepare('SELECT tokenHash, role FROM invites WHERE email = ?').bind(email).first();
    expect(after).toEqual({ tokenHash: before!.tokenHash, role: 'admin' });
    // The owner can.
    expect((await post(`/api/w/${s.workspace.slug}/invites/${row.id}/resend`, {}, s.headers)).status).toBe(200);
    // Admins still resend member invites.
    const other = exampleEmail('m');
    const m = (await (await inviteAs(s, other, 'member', admin.cookie)).json()) as { invite: { id: string } };
    expect((await post(`/api/w/${s.workspace.slug}/invites/${m.invite.id}/resend`, {}, { Cookie: admin.cookie })).status).toBe(200);
  });

  it('the owner-only check holds inside the update: an invite turned admin after an admin read it is not changed', async () => {
    const s = await setup();
    const admin = await addMember(s.workspace.id, 'admin');
    const email = exampleEmail();
    await inviteAs(s, email, 'member');
    // The owner makes it an admin invite right after the admin's request read the pending row (as a racing request would).
    const prepare = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      const stmt = prepare(sql);
      if (!/^SELECT id, role FROM invites/.test(sql)) return stmt;
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = bind(...args);
        const first = bound.first.bind(bound);
        bound.first = (async () => {
          const r = await first();
          await prepare("UPDATE invites SET role = 'admin' WHERE email = ?").bind(email).run();
          return r;
        }) as typeof bound.first;
        return bound;
      };
      return stmt;
    });
    try {
      const res = await inviteAs(s, email, 'member', admin.cookie);
      expect(res.status).toBe(403);
    } finally {
      spy.mockRestore();
    }
    expect(await env.DB.prepare('SELECT role FROM invites WHERE email = ?').bind(email).first()).toEqual({ role: 'admin' });
  });
});
