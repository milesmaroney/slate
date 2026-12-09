import { newId } from '../../shared/ids';
import type { Access, Role } from '../../shared/roles';
import type { Membership } from '../directory';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../http';
import type { SessionUser } from './session';

export const TOKEN_PREFIX = 'slate_';
const TOKEN_PATTERN = /^slate_[A-Za-z0-9_-]{43}$/;
const LAST_USED_RESOLUTION_MS = 60_000;

export interface ApiTokenInfo {
  id: string;
  name: string;
  prefix: string;
  workspaceSlug: string;
  createdAt: number;
  lastUsedAt: number | null;
  access: Access;
  /** The owner's role in the token's workspace now; null once they have left it. */
  workspaceRole: Role | null;
}

export interface ResolvedToken {
  tokenId: string;
  name: string;
  userId: string;
  workspaceId: string;
  user: SessionUser;
}

export async function createApiToken(env: Env, userId: string, workspace: Membership, name: string, access: Access): Promise<{ token: string; info: ApiTokenInfo }> {
  const token = `${TOKEN_PREFIX}${randomToken(32)}`;
  const info: ApiTokenInfo = { id: newId(), name, prefix: token.slice(0, 12), workspaceSlug: workspace.slug, createdAt: Date.now(), lastUsedAt: null, access, workspaceRole: workspace.role };
  await env.DB.prepare('INSERT INTO apiTokens (id, userId, workspaceId, name, tokenHash, prefix, createdAt, access) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(info.id, userId, workspace.id, name, await sha256Hex(token), info.prefix, info.createdAt, access)
    .run();
  return { token, info };
}

export async function listApiTokens(env: Env, userId: string): Promise<ApiTokenInfo[]> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.name, t.prefix, w.slug AS workspaceSlug, t.createdAt, t.lastUsedAt, t.access, m.role AS workspaceRole
       FROM apiTokens t JOIN workspaces w ON w.id = t.workspaceId
       LEFT JOIN memberships m ON m.workspaceId = t.workspaceId AND m.userId = t.userId
      WHERE t.userId = ? AND t.revokedAt IS NULL ORDER BY t.createdAt DESC`,
  )
    .bind(userId)
    .all<ApiTokenInfo>();
  return results;
}

export async function revokeApiToken(env: Env, userId: string, id: string): Promise<boolean> {
  const res = await env.DB.prepare('UPDATE apiTokens SET revokedAt = ? WHERE id = ? AND userId = ? AND revokedAt IS NULL').bind(Date.now(), id, userId).run();
  return res.meta.changes > 0;
}

/** The person's role in a workspace, or null when they are not a member. */
export async function roleIn(env: Env, userId: string, workspaceId: string): Promise<Role | null> {
  const row = await env.DB.prepare('SELECT role FROM memberships WHERE workspaceId = ? AND userId = ?').bind(workspaceId, userId).first<{ role: Role }>();
  return row?.role ?? null;
}

/** The workspace of one of this user's live tokens, or null. */
export async function tokenWorkspaceId(env: Env, userId: string, id: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT workspaceId FROM apiTokens WHERE id = ? AND userId = ? AND revokedAt IS NULL').bind(id, userId).first<{ workspaceId: string }>();
  return row?.workspaceId ?? null;
}

/** Sets a live token's access level; false when it isn't this user's. The caller has checked the level against their role. */
export async function setTokenAccess(env: Env, userId: string, id: string, access: Access): Promise<boolean> {
  const res = await env.DB.prepare('UPDATE apiTokens SET access = ? WHERE id = ? AND userId = ? AND revokedAt IS NULL').bind(access, id, userId).run();
  return res.meta.changes > 0;
}

/** A live token whose owner is still a member of its workspace; anything else is null. */
export async function resolveApiToken(env: Env, token: string): Promise<ResolvedToken | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const row = await env.DB.prepare(
    `SELECT t.id, t.name, t.userId, t.workspaceId, t.lastUsedAt, u.email, u.name AS userName
       FROM apiTokens t
       JOIN users u ON u.id = t.userId
       JOIN memberships m ON m.userId = t.userId AND m.workspaceId = t.workspaceId
      WHERE t.tokenHash = ? AND t.revokedAt IS NULL`,
  )
    .bind(await sha256Hex(token))
    .first<{ id: string; name: string; userId: string; workspaceId: string; lastUsedAt: number | null; email: string; userName: string }>();
  if (!row) return null;
  const now = Date.now();
  if (row.lastUsedAt === null || now - row.lastUsedAt > LAST_USED_RESOLUTION_MS) {
    await env.DB.prepare('UPDATE apiTokens SET lastUsedAt = ? WHERE id = ?').bind(now, row.id).run();
  }
  return { tokenId: row.id, name: row.name, userId: row.userId, workspaceId: row.workspaceId, user: { id: row.userId, email: row.email, name: row.userName } };
}
