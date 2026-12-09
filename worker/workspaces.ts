import * as v from 'valibot';
import { newId } from '../shared/ids';
import { WorkspaceName } from '../shared/names';
import { ADMIN_ONLY, OWNER_ONLY, atLeast, type Role } from '../shared/roles';
import { slugify } from '../shared/slug';
import { requireSession, type SessionUser } from './auth/session';
import { allow } from './auth/rate-limit';
import { memberList, requireMembership, syncMirror, workspaceStub, type Membership } from './directory';
import type { Env } from './env';
import { recordRevokedGrant } from './oauth/provider';
import { HttpError, assertSameOrigin, readBody } from './http';

/** The address the person previewed isn't available any more; `slug` is the one to show instead. */
export class SlugTaken extends HttpError {
  constructor(readonly slug: string) {
    super(409, 'slug_taken', 'That address is taken. Check the new one below and create again.');
  }
}

const HOUR = 60 * 60_000;

/** `slugify(name)`, then `-xxxx` (the tail of a fresh id) while another workspace has it. */
export async function availableSlug(env: Env, name: string): Promise<string> {
  const base = slugify(name);
  let slug = base;
  while (await env.DB.prepare('SELECT 1 FROM workspaces WHERE slug = ?').bind(slug).first()) slug = `${base}-${newId().slice(-4)}`;
  return slug;
}

/** A team workspace owned by `user`: the D1 rows in one batch, then the Durable Object seeded with its default statuses and types. */
export async function createWorkspace(env: Env, user: SessionUser, name: string, previewed?: string): Promise<Membership> {
  const now = Date.now();
  let slug: string;
  if (previewed === undefined) slug = await availableSlug(env, name);
  else {
    // The address the person saw is used only if it is a derivation of this name and still free; otherwise they see the new one first.
    const base = slugify(name);
    const derived = previewed === base || new RegExp(`^${base}-[0-9a-f]{4}$`).test(previewed);
    if (!derived || (await env.DB.prepare('SELECT 1 FROM workspaces WHERE slug = ?').bind(previewed).first())) throw new SlugTaken(await availableSlug(env, name));
    slug = previewed;
  }
  const workspace: Membership = { id: newId(), name, slug, kind: 'team', role: 'owner' };
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO workspaces (id, name, slug, kind, createdAt) VALUES (?, ?, ?, ?, ?)').bind(workspace.id, workspace.name, workspace.slug, 'team', now),
      env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(workspace.id, user.id, 'owner', now),
    ]);
  } catch (e) {
    // Another request took the slug between the check and the insert: the person can simply try again.
    if (/UNIQUE/i.test(String(e))) throw new SlugTaken(await availableSlug(env, name));
    throw e;
  }
  await workspaceStub(env, workspace.id).init({ id: workspace.id, name: workspace.name, slug: workspace.slug }, await memberList(env, workspace.id));
  return workspace;
}

export async function suggestSlug(req: Request, env: Env): Promise<Response> {
  const session = await requireSession(req, env);
  if (!(await allow(env.DB, `slug-check:${session.userId}`, 60, HOUR))) throw new HttpError(429, 'rate_limited', 'Too many checks. Try again later.');
  const name = (new URL(req.url).searchParams.get('name') ?? '').slice(0, 200);
  return Response.json({ slug: await availableSlug(env, name) });
}

export async function postWorkspace(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  if (!(await allow(env.DB, `workspace-create:${session.userId}`, 10, HOUR))) throw new HttpError(429, 'rate_limited', 'Too many workspaces created. Try again later.');
  const body = await readBody(req, v.object({ name: WorkspaceName, slug: v.optional(v.string()) }));
  try {
    return Response.json({ workspace: await createWorkspace(env, session.user, body.name, body.slug) }, { status: 201 });
  } catch (e) {
    if (e instanceof SlugTaken) return Response.json({ error: e.code, message: e.message, slug: e.slug }, { status: 409 });
    throw e;
  }
}

const ok = () => Response.json({ ok: true });

/** The caller's session and membership, for a team workspace: a personal one has no other members to manage (FM-120). */
async function teamMember(req: Request, env: Env, slug: string) {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  if (workspace.kind !== 'team') throw new HttpError(400, 'personal_workspace', "Personal workspaces can't have other members.");
  return { session, workspace };
}

/** Everything that follows a membership change once D1 has committed: the person's open sockets, then the mirror (FM-109, FM-115). */
async function afterMembershipChange(env: Env, workspaceId: string, userId: string, role: Role | null): Promise<void> {
  try {
    await workspaceStub(env, workspaceId).refreshMember(userId, role);
  } catch (e) {
    // The once-a-minute recheck reads D1 and closes or corrects the socket (FM-109).
    console.warn('Slate: could not refresh a member’s sockets', e);
  }
  await syncMirror(env, workspaceId);
}

/** `PATCH /api/w/:slug { name }`: admin or owner. D1 first, then the Durable Object tells open tabs. */
export async function renameWorkspace(req: Request, env: Env, slug: string): Promise<Response> {
  const { workspace } = await teamMember(req, env, slug);
  if (!atLeast(workspace.role, 'admin')) throw new HttpError(403, 'forbidden', ADMIN_ONLY);
  const { name } = await readBody(req, v.object({ name: WorkspaceName }));
  await env.DB.prepare('UPDATE workspaces SET name = ? WHERE id = ?').bind(name, workspace.id).run();
  try {
    await workspaceStub(env, workspace.id).rename(name);
  } catch (e) {
    console.warn('Slate: could not tell the workspace about its new name', e);
  }
  return ok();
}

/** `PATCH /api/w/:slug/members/:userId { role }`: owner only; the owner's own row and anyone who is owner never change (FM-114). */
export async function setRole(req: Request, env: Env, slug: string, userId: string): Promise<Response> {
  const { session, workspace } = await teamMember(req, env, slug);
  if (workspace.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
  const { role } = await readBody(req, v.object({ role: v.picklist(['admin', 'member']) }));
  // The caller must still be the owner in this very statement (a concurrent change of the owner can't slip past the check above).
  const res = await env.DB.prepare(
    "UPDATE memberships SET role = ? WHERE workspaceId = ? AND userId = ? AND userId <> ? AND role <> 'owner' AND EXISTS (SELECT 1 FROM memberships WHERE workspaceId = ? AND userId = ? AND role = 'owner')",
  )
    .bind(role, workspace.id, userId, session.userId, workspace.id, session.userId)
    .run();
  if (!res.meta.changes) {
    const exists = await env.DB.prepare('SELECT 1 FROM memberships WHERE workspaceId = ? AND userId = ?').bind(workspace.id, userId).first();
    throw exists ? new HttpError(403, 'forbidden', OWNER_ONLY) : new HttpError(404, 'not_found', 'No such member.');
  }
  await afterMembershipChange(env, workspace.id, userId, role);
  return ok();
}

/** `DELETE /api/w/:slug/members/:userId`: admin or owner; an admin removes members only, and nobody removes the owner (FM-114). */
export async function removeMember(req: Request, env: Env, slug: string, userId: string): Promise<Response> {
  const { session, workspace } = await teamMember(req, env, slug);
  if (!atLeast(workspace.role, 'admin')) throw new HttpError(403, 'forbidden', ADMIN_ONLY);
  const only = workspace.role === 'admin' ? " AND role = 'member'" : '';
  // The caller must still be an admin or the owner in this very statement (a concurrent demotion of the caller can't slip past the check above).
  const res = await env.DB.prepare(
    `DELETE FROM memberships WHERE workspaceId = ? AND userId = ? AND role <> 'owner'${only} AND EXISTS (SELECT 1 FROM memberships WHERE workspaceId = ? AND userId = ? AND role IN ('owner','admin'))`,
  )
    .bind(workspace.id, userId, workspace.id, session.userId)
    .run();
  if (!res.meta.changes) {
    const exists = await env.DB.prepare('SELECT 1 FROM memberships WHERE workspaceId = ? AND userId = ?').bind(workspace.id, userId).first();
    throw exists ? new HttpError(403, 'forbidden', ADMIN_ONLY) : new HttpError(404, 'not_found', 'No such member.');
  }
  await afterMembershipChange(env, workspace.id, userId, null);
  return ok();
}

/** `POST /api/w/:slug/leave`: anyone but the owner. */
export async function leaveWorkspace(req: Request, env: Env, slug: string): Promise<Response> {
  const { session, workspace } = await teamMember(req, env, slug);
  const res = await env.DB.prepare("DELETE FROM memberships WHERE workspaceId = ? AND userId = ? AND role <> 'owner'").bind(workspace.id, session.userId).run();
  if (!res.meta.changes) throw new HttpError(403, 'forbidden', "The owner can't leave the workspace.");
  await afterMembershipChange(env, workspace.id, session.userId, null);
  return ok();
}

const OPEN_MOVE = "SELECT 1 FROM projectMoves WHERE (fromWorkspaceId = ? OR toWorkspaceId = ?) AND step NOT IN ('done', 'failed') LIMIT 1";

/** Deletes every R2 object under the workspace's prefix. */
async function sweepFiles(env: Env, workspaceId: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: `ws/${workspaceId}/`, cursor, limit: 1000 });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/**
 * `DELETE /api/w/:slug { confirm }`: owner only, team workspaces only, empty only (FM-121). The Durable Object has the last word on
 * "empty": `beginDelete` counts project rows and marks the workspace deleting in one transaction, so a project created while the
 * confirm dialog was open fails the delete, and nothing can be written after the mark. A move opened between the check below and
 * the mark makes the delete give up (`cancelDelete`). Then, in this order: connected apps are revoked, the Durable Object is wiped
 * (leaving a tombstone, so nothing seeds it again), R2 is swept, and D1 goes last, so a request that stopped half way still finds
 * the workspace and the owner's membership, and repeating it finishes the job. R2 is swept once more at the end, for an upload
 * that was already past its check when the mark landed.
 */
export async function deleteWorkspace(req: Request, env: Env, slug: string): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  if (workspace.kind !== 'team') throw new HttpError(400, 'personal_workspace', "Your personal workspace can't be deleted.");
  if (workspace.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
  const { confirm } = await readBody(req, v.object({ confirm: v.string() }));
  if (confirm.trim() !== workspace.name) throw new HttpError(400, 'confirm_mismatch', 'Type the workspace name to confirm.');
  const movingError = () => new HttpError(409, 'move_in_progress', 'A project is moving in or out. Try again when it finishes.');
  const openMove = () => env.DB.prepare(OPEN_MOVE).bind(workspace.id, workspace.id).first();

  const stub = workspaceStub(env, workspace.id);
  // A delete that already got past the mark finishes whatever moves say: their imports here are refused from the mark on.
  const resuming = await stub.isDeleting();
  if (!resuming && (await openMove())) throw movingError();
  const began = await stub.beginDelete();
  if (!began.ok) throw new HttpError(409, 'workspace_not_empty', 'Move out every project first, archived ones included.');
  // A move opened since the check above: give up and lift the mark, unless the storage is already wiped.
  if (!resuming && (await openMove()) && (await stub.cancelDelete())) throw movingError();

  // Connected apps first, so none of them outlives the workspace. Best effort: /mcp also refuses them once the rows below are gone.
  const { results: grants } = await env.DB.prepare('SELECT grantId, userId FROM grantAccess WHERE workspaceId = ?').bind(workspace.id).all<{ grantId: string; userId: string }>();
  for (const g of grants) {
    try {
      await recordRevokedGrant(env, g.grantId, g.userId);
      await env.OAUTH_PROVIDER.revokeGrant(g.grantId, g.userId);
    } catch (e) {
      console.warn('Slate: could not revoke a connected app of a deleted workspace', e);
    }
  }
  await stub.wipe();
  await sweepFiles(env, workspace.id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM grantAccess WHERE workspaceId = ?').bind(workspace.id),
    env.DB.prepare('DELETE FROM apiTokens WHERE workspaceId = ?').bind(workspace.id),
    env.DB.prepare('DELETE FROM invites WHERE workspaceId = ?').bind(workspace.id),
    // Only finished moves: an open one (begun before the mark, refused since) is still running, and rolls back on its own.
    env.DB.prepare("DELETE FROM projectMoves WHERE (fromWorkspaceId = ? OR toWorkspaceId = ?) AND step IN ('done', 'failed')").bind(workspace.id, workspace.id),
    env.DB.prepare('DELETE FROM memberships WHERE workspaceId = ?').bind(workspace.id),
    env.DB.prepare('DELETE FROM workspaces WHERE id = ?').bind(workspace.id),
  ]);
  await sweepFiles(env, workspace.id);
  return ok();
}
