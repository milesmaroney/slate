import * as v from 'valibot';
import { newId } from '../shared/ids';
import type { InviteInfo, InviteRole } from '../shared/members';
import { ADMIN_ONLY, OWNER_ONLY, atLeast } from '../shared/roles';
import { EmailAddress, TokenBody } from './auth/email-link';
import { sendEmail } from './auth/email';
import { allow } from './auth/rate-limit';
import { createSession, getSession, requireSession } from './auth/session';
import { ensureUser, requireMembership, syncMirror, workspacesFor, type Membership } from './directory';
import type { Env } from './env';
import { HttpError, assertSameOrigin, randomToken, readBody, sha256Hex } from './http';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Invites last 7 days (the email says so). */
const INVITE_TTL = 7 * DAY;

export type { InviteInfo };

type InviteRow = Omit<InviteInfo, 'expired'>;

const info = (row: InviteRow, now: number): InviteInfo => ({ ...row, expired: row.expiresAt <= now });

/** The caller is an admin or the owner of a team workspace (FM-120: never a personal one). */
async function requireInviter(req: Request, env: Env, slug: string) {
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  if (!atLeast(workspace.role, 'admin')) throw new HttpError(403, 'forbidden', ADMIN_ONLY);
  if (workspace.kind !== 'team') throw new HttpError(400, 'personal_workspace', "Personal workspaces can't have other members.");
  return { session, workspace };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** 20 invites a workspace an hour, and 3 an address every 15 minutes (a re-invite or resend counts). */
async function assertInviteRate(env: Env, workspaceId: string, email: string): Promise<void> {
  const ok = (await allow(env.DB, `invite-email:${email}`, 3, 15 * MINUTE)) && (await allow(env.DB, `invite-ws:${workspaceId}`, 20, HOUR));
  if (!ok) throw new HttpError(429, 'rate_limited', 'Too many invites. Try again later.');
}

/** Gives the row a fresh token and expiry (the old link dies with the old hash) and emails the new link. */
async function issueAndSend(
  env: Env,
  origin: string,
  workspace: Membership,
  inviter: { id: string; name: string },
  email: string,
  id: string,
  now: number,
  role: InviteRole | null = null, // null keeps the invite's role (a resend)
): Promise<void> {
  const token = randomToken();
  const link = `${origin}/invite#token=${token}`;
  // An admin invite, before or after this write, is the owner's alone to send, resend or change (SLATE-90): checked
  // in the same statement as the write, against the caller's role at that moment, like setRole and removeMember.
  const row = await env.DB.prepare(
    `UPDATE invites SET tokenHash = ?, expiresAt = ?, createdAt = ?, invitedBy = ?, role = COALESCE(?, role)
     WHERE id = ? AND workspaceId = ? AND acceptedAt IS NULL AND revokedAt IS NULL
       AND ((role <> 'admin' AND COALESCE(?, role) <> 'admin')
         OR EXISTS (SELECT 1 FROM memberships m WHERE m.workspaceId = invites.workspaceId AND m.userId = ? AND m.role = 'owner'))
     RETURNING role`,
  )
    .bind(await sha256Hex(token), now + INVITE_TTL, now, inviter.id, role, id, workspace.id, role, inviter.id)
    .first<{ role: InviteRole }>();
  if (!row) {
    const still = await env.DB.prepare('SELECT 1 FROM invites WHERE id = ? AND workspaceId = ? AND acceptedAt IS NULL AND revokedAt IS NULL').bind(id, workspace.id).first();
    if (still) throw new HttpError(403, 'forbidden', OWNER_ONLY);
    throw new HttpError(404, 'not_found', 'No such invite.');
  }
  await mail(env, email, inviter.name, workspace.name, link, row.role);
}

async function mail(env: Env, to: string, inviter: string, workspace: string, link: string, role: InviteRole): Promise<void> {
  const as = role === 'admin' ? ' as an admin' : '';
  await sendEmail(env, {
    to,
    subject: `${inviter} invited you to ${workspace} on Slate`,
    text: `${inviter} invited you to ${workspace} on Slate${as}: ${link}\n\nThe invite works once and expires in 7 days.`,
    html: `<p>${escapeHtml(inviter)} invited you to ${escapeHtml(workspace)} on Slate${as}: <a href="${link}">Accept the invite</a></p><p>The invite works once and expires in 7 days.</p>`,
  });
}

const pendingSql = `SELECT i.id, i.email, i.role, i.createdAt, i.expiresAt, COALESCE(u.name, '') AS invitedByName
  FROM invites i LEFT JOIN users u ON u.id = i.invitedBy
  WHERE i.workspaceId = ? AND i.acceptedAt IS NULL AND i.revokedAt IS NULL`;

async function pendingInvite(env: Env, workspaceId: string, id: string, now: number): Promise<InviteInfo> {
  const row = await env.DB.prepare(`${pendingSql} AND i.id = ?`).bind(workspaceId, id).first<InviteRow>();
  if (!row) throw new HttpError(404, 'not_found', 'No such invite.');
  return info(row, now);
}

export async function listInvites(req: Request, env: Env, slug: string): Promise<Response> {
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  if (!atLeast(workspace.role, 'admin')) throw new HttpError(403, 'forbidden', ADMIN_ONLY);
  const { results } = await env.DB.prepare(`${pendingSql} ORDER BY i.createdAt DESC, i.id`).bind(workspace.id).all<InviteRow>();
  const now = Date.now();
  return Response.json({ invites: results.map((r) => info(r, now)) }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function postInvite(req: Request, env: Env, slug: string): Promise<Response> {
  const origin = assertSameOrigin(req, env);
  const { session, workspace } = await requireInviter(req, env, slug);
  const { email, role = 'member' } = await readBody(
    req,
    v.object({ email: EmailAddress, role: v.optional(v.picklist(['member', 'admin'] as const, 'Choose Member or Admin.')) }),
  );
  // Only the owner makes admins (the roles rule), so only the owner sends admin invites.
  if (role === 'admin' && workspace.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
  const member = await env.DB.prepare('SELECT 1 FROM memberships m JOIN users u ON u.id = m.userId WHERE m.workspaceId = ? AND u.email = ?').bind(workspace.id, email).first();
  if (member) throw new HttpError(409, 'already_member', 'Already a member');
  await assertInviteRate(env, workspace.id, email);

  const now = Date.now();
  // An address with a pending invite is re-invited by replacing that invite's token (a resend), so there is one live
  // link. The unique index `invites_pending` makes a concurrent insert fail: that one becomes a resend too.
  let id: string | undefined;
  for (let attempt = 0; attempt < 3 && !id; attempt++) {
    const pending = await env.DB.prepare('SELECT id, role FROM invites WHERE workspaceId = ? AND email = ? AND acceptedAt IS NULL AND revokedAt IS NULL')
      .bind(workspace.id, email)
      .first<{ id: string; role: InviteRole }>();
    if (pending) {
      // Re-inviting sets the role, so changing the owner's admin invite is the owner's call too.
      if (pending.role === 'admin' && workspace.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
      try {
        await issueAndSend(env, origin, workspace, session.user, email, pending.id, now, role);
        id = pending.id;
      } catch (e) {
        // Accepted or cancelled between the lookup and the update: look again.
        if (!(e instanceof HttpError && e.status === 404)) throw e;
      }
      continue;
    }
    const fresh = newId();
    const token = randomToken();
    try {
      await env.DB.prepare('INSERT INTO invites (id, workspaceId, email, tokenHash, invitedBy, createdAt, expiresAt, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(fresh, workspace.id, email, await sha256Hex(token), session.userId, now, now + INVITE_TTL, role)
        .run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e))) continue; // another request just invited this address
      throw e;
    }
    id = fresh;
    await mail(env, email, session.user.name, workspace.name, `${origin}/invite#token=${token}`, role);
  }
  if (!id) throw new HttpError(409, 'conflict', 'That invite changed while you were sending it. Try again.');
  return Response.json({ invite: await pendingInvite(env, workspace.id, id, now) }, { status: 201 });
}

export async function resendInvite(req: Request, env: Env, slug: string, id: string): Promise<Response> {
  const origin = assertSameOrigin(req, env);
  const { session, workspace } = await requireInviter(req, env, slug);
  const row = await env.DB.prepare('SELECT email, role FROM invites WHERE id = ? AND workspaceId = ? AND acceptedAt IS NULL AND revokedAt IS NULL')
    .bind(id, workspace.id)
    .first<{ email: string; role: InviteRole }>();
  if (!row) throw new HttpError(404, 'not_found', 'No such invite.');
  // Resending restarts an admin invite's 7 days (or revives an expired one), so it is the owner's call (SLATE-90).
  if (row.role === 'admin' && workspace.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
  await assertInviteRate(env, workspace.id, row.email);
  const now = Date.now();
  await issueAndSend(env, origin, workspace, session.user, row.email, id, now);
  return Response.json({ invite: await pendingInvite(env, workspace.id, id, now) });
}

export async function cancelInvite(req: Request, env: Env, slug: string, id: string): Promise<Response> {
  assertSameOrigin(req, env);
  const { workspace } = await requireInviter(req, env, slug);
  const res = await env.DB.prepare('UPDATE invites SET revokedAt = ? WHERE id = ? AND workspaceId = ? AND acceptedAt IS NULL AND revokedAt IS NULL').bind(Date.now(), id, workspace.id).run();
  if (!res.meta.changes) throw new HttpError(404, 'not_found', 'No such invite.');
  return Response.json({ ok: true });
}

interface AcceptRow {
  email: string;
  expiresAt: number;
  acceptedAt: number | null;
  revokedAt: number | null;
  kind: 'personal' | 'team';
  inviterName: string | null;
}

function invalid(inviter: string | null): HttpError {
  return new HttpError(400, 'invite_invalid', `This invite has expired or was cancelled. Ask ${inviter || 'the person who invited you'} for a new one.`);
}

/**
 * Opening an invite link. The link proves control of the invite's address, as an email sign-in link does, so it is
 * the one way to sign up off the allowlist, and only as that address (FM-112): the account is `ensureUser(invite.email)`
 * and nothing in the request chooses another. One UPDATE claims the token (FM-112, FM-113); everything after it is
 * keyed by the claimed row.
 */
export async function acceptInvite(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const { token } = await readBody(req, TokenBody);
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT i.email, i.expiresAt, i.acceptedAt, i.revokedAt, w.kind, u.name AS inviterName
     FROM invites i JOIN workspaces w ON w.id = i.workspaceId LEFT JOIN users u ON u.id = i.invitedBy WHERE i.tokenHash = ?`,
  )
    .bind(hash)
    .first<AcceptRow>();
  const now = Date.now();
  if (!row || row.kind !== 'team' || row.acceptedAt !== null || row.revokedAt !== null || row.expiresAt <= now) throw invalid(row?.inviterName ?? null);

  // Signed in as someone else: change nothing, and leave the token valid for the right person.
  const session = await getSession(req, env);
  if (session && session.user.email.toLowerCase() !== row.email) {
    return Response.json(
      {
        error: 'invite_other_account',
        message: `This invite is for ${row.email}. You're signed in as ${session.user.email}.`,
        inviteEmail: row.email,
        signedInEmail: session.user.email,
      },
      { status: 409 },
    );
  }

  const claimed = await env.DB.prepare(
    `UPDATE invites SET acceptedAt = ?
     WHERE tokenHash = ? AND acceptedAt IS NULL AND revokedAt IS NULL AND expiresAt > ?
       AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = invites.workspaceId AND w.kind = 'team')
     RETURNING id, email, workspaceId, role, (SELECT slug FROM workspaces w WHERE w.id = invites.workspaceId) AS slug`,
  )
    .bind(now, hash, now)
    .first<{ id: string; email: string; workspaceId: string; role: InviteRole; slug: string }>();
  if (!claimed) throw invalid(row.inviterName);

  let user;
  try {
    user = await ensureUser(env, claimed.email);
    // The invite's role (SLATE-90). OR IGNORE: someone who is already a member (or the owner) keeps their role.
    await env.DB.prepare('INSERT OR IGNORE INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(claimed.workspaceId, user.id, claimed.role, now).run();
  } catch (e) {
    // Nothing was granted: give the link back so the person can try again.
    await env.DB.prepare('UPDATE invites SET acceptedAt = NULL WHERE id = ?').bind(claimed.id).run().catch(() => {});
    throw e;
  }
  await syncMirror(env, claimed.workspaceId);

  const headers = new Headers();
  if (!session) headers.set('Set-Cookie', await createSession(env, user.id, req.headers.get('User-Agent')));
  return Response.json({ user, workspaces: await workspacesFor(env, user.id), workspace: { slug: claimed.slug }, signedIn: !session }, { headers });
}
