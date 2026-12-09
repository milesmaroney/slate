import { newId } from '../shared/ids';
import { slugify } from '../shared/slug';
import type { MemberInfo } from '../shared/members';
import type { Role } from '../shared/roles';
import type { WorkspaceInfo } from '../shared/schema';
import type { SessionUser } from './auth/session';
import type { Env } from './env';
import { HttpError } from './http';

export interface Membership extends WorkspaceInfo {
  kind: 'personal' | 'team';
  role: Role;
}

export function workspaceStub(env: Env, workspaceId: string) {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
}

export async function workspacesFor(env: Env, userId: string): Promise<Membership[]> {
  const { results } = await env.DB.prepare(
    'SELECT w.id, w.name, w.slug, w.kind, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspaceId WHERE m.userId = ? ORDER BY w.createdAt',
  )
    .bind(userId)
    .all<Membership>();
  return results;
}

export async function requireMembership(env: Env, userId: string, slug: string): Promise<Membership> {
  const row = await env.DB.prepare(
    'SELECT w.id, w.name, w.slug, w.kind, m.role FROM workspaces w JOIN memberships m ON m.workspaceId = w.id WHERE w.slug = ? AND m.userId = ?',
  )
    .bind(slug, userId)
    .first<Membership>();
  if (!row) throw new HttpError(404, 'not_found', 'Workspace not found.');
  return row;
}

/** Everyone who is a member of the workspace in D1, the authority the Durable Object's `members` mirror follows (FM-115). */
export async function memberList(env: Env, workspaceId: string): Promise<MemberInfo[]> {
  const { results } = await env.DB.prepare(
    'SELECT u.id, u.name, u.email, m.role, m.createdAt AS joinedAt FROM memberships m JOIN users u ON u.id = m.userId WHERE m.workspaceId = ? ORDER BY m.createdAt, u.id',
  )
    .bind(workspaceId)
    .all<MemberInfo>();
  return results;
}

/**
 * Pushes D1's member list into the workspace's mirror. Best effort and never throws: D1 has already committed, and the
 * next socket upgrade, snapshot or MCP call passes the list again (FM-115).
 */
export async function syncMirror(env: Env, workspaceId: string): Promise<void> {
  try {
    await workspaceStub(env, workspaceId).syncMembers(await memberList(env, workspaceId));
  } catch (e) {
    console.warn('Slate: could not sync members', e);
  }
}

function displayName(email: string): string {
  const local = email.split('@')[0].replace(/[._+-]+/g, ' ').trim();
  return local ? local.replace(/\b\w/g, (c) => c.toUpperCase()) : email;
}

/** Finds the user, or creates them with a personal workspace (and initializes its Durable Object). */
export async function ensureUser(env: Env, email: string): Promise<SessionUser> {
  const existing = await env.DB.prepare('SELECT id, email, name FROM users WHERE email = ?').bind(email).first<SessionUser>();
  if (existing) return existing;
  const now = Date.now();
  const user: SessionUser = { id: newId(), email, name: displayName(email) };
  const base = slugify(email.split('@')[0]);
  const taken = await env.DB.prepare('SELECT 1 FROM workspaces WHERE slug = ?').bind(base).first();
  const workspace: WorkspaceInfo = { id: newId(), name: 'Personal', slug: taken ? `${base}-${newId().slice(-4)}` : base };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, email, name, createdAt) VALUES (?, ?, ?, ?)').bind(user.id, email, user.name, now),
    env.DB.prepare('INSERT INTO workspaces (id, name, slug, kind, createdAt) VALUES (?, ?, ?, ?, ?)').bind(workspace.id, workspace.name, workspace.slug, 'personal', now),
    env.DB.prepare('INSERT INTO memberships (workspaceId, userId, role, createdAt) VALUES (?, ?, ?, ?)').bind(workspace.id, user.id, 'owner', now),
  ]);
  await workspaceStub(env, workspace.id).init(workspace, [{ id: user.id, name: user.name, email, role: 'owner', joinedAt: now }]);
  return user;
}
