import * as v from 'valibot';
import { seesEverything } from '../shared/access';
import { newId } from '../shared/ids';
import { ADMIN_ONLY, OWNER_ONLY, atLeast, type Role } from '../shared/roles';
import { requireSession } from './auth/session';
import { requireMembership, workspaceStub, workspacesFor } from './directory';
import type { Env } from './env';
import { HttpError, WORKSPACE_DELETED, assertSameOrigin, readBody } from './http';
import type { ExportResult, ImportResult, MovePreview } from './workspace/do';
import { bundleKey, type ProjectBundle } from './workspace/move';
import { fileKey } from './workspace/purge';

/**
 * A project move's recorded progress (D1 `projectMoves`, FM-117). Each step is idempotent and recorded before the next
 * begins: `started` → `exported` (frozen, bundle staged) → `copied` (R2 objects under the target's prefix) →
 * `imported` (the target committed) → `cleaned` (the source hard-deleted it) → `done` (source objects and the bundle
 * deleted). A failure before `imported` rolls back to `failed`; from `imported` on, the move only goes forward.
 */
export type MoveStep = 'started' | 'exported' | 'copied' | 'imported' | 'cleaned' | 'done' | 'failed';

export interface MoveRow {
  id: string;
  fromWorkspaceId: string;
  toWorkspaceId: string;
  projectId: string;
  /** The project's key when the move began. */
  key: string;
  /** JSON array: the key, then its old keys (the export's list from `exported` on). Forwarding matches any of them. */
  keys: string;
  movedBy: string;
  /**
   * SLATE-93 (FM-139): null when the project was open in the source; otherwise a JSON array of the user ids added to
   * it. Recorded when the move opens and again from the frozen export. Admins and the owner of the source could always
   * see it (their role is read from `memberships` at lookup time).
   */
  sourceAccess: string | null;
  step: MoveStep;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** An open move untouched for this long is resumed by the cron. */
export const MOVE_STALE_MS = 10 * 60_000;
const R2_DELETE_BATCH = 1000;
const BEFORE_IMPORT: readonly MoveStep[] = ['started', 'exported', 'copied'];
const NEXT: Partial<Record<MoveStep, MoveStep>> = { started: 'exported', exported: 'copied', copied: 'imported', imported: 'cleaned', cleaned: 'done' };
const FAILED_AT: Partial<Record<MoveStep, string>> = {
  started: 'Exporting the project failed. Nothing was moved; try again.',
  exported: 'Copying its files failed. Nothing was moved; try again.',
  copied: 'The import failed. Nothing was moved; try again.',
};

/** The custom metadata key a copied object carries: the id of the move that wrote it. */
const MOVE_MARK = 'slateMove';
/** Whether `object` was written by move `moveId`; a missing object counts as `missing`. */
const copiedBy = (object: R2Object | null, moveId: string, missing: boolean) => (object ? object.customMetadata?.[MOVE_MARK] === moveId : missing);

const loadMove = (env: Env, id: string) => env.DB.prepare('SELECT * FROM projectMoves WHERE id = ?').bind(id).first<MoveRow>();
const openMoveOf = (env: Env, projectId: string) =>
  env.DB.prepare("SELECT * FROM projectMoves WHERE projectId = ? AND step NOT IN ('done', 'failed')").bind(projectId).first<MoveRow>();
const workspaceRow = (env: Env, id: string) => env.DB.prepare('SELECT id, name, slug FROM workspaces WHERE id = ?').bind(id).first<{ id: string; name: string; slug: string }>();

/** Records a new move at `started`, or returns the project's open one: a project has at most one (the unique open index). */
export async function openMove(
  env: Env,
  m: Pick<MoveRow, 'fromWorkspaceId' | 'toWorkspaceId' | 'projectId' | 'key' | 'movedBy'> & { sourceAccess?: string[] | null },
): Promise<MoveRow> {
  const existing = await openMoveOf(env, m.projectId);
  if (existing) return existing;
  const id = newId();
  const now = Date.now();
  try {
    await env.DB.prepare(
      "INSERT INTO projectMoves (id, fromWorkspaceId, toWorkspaceId, projectId, key, keys, movedBy, sourceAccess, step, error, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'started', NULL, ?, ?)",
    )
      .bind(id, m.fromWorkspaceId, m.toWorkspaceId, m.projectId, m.key, JSON.stringify([m.key]), m.movedBy, m.sourceAccess ? JSON.stringify(m.sourceAccess) : null, now, now)
      .run();
  } catch (e) {
    // Another request opened one first.
    const raced = /UNIQUE/i.test(String(e)) ? await openMoveOf(env, m.projectId) : null;
    if (raced) return raced;
    throw e;
  }
  return (await loadMove(env, id))!;
}

/**
 * The step only advances from where this run found it; if another run got there first, its row is what comes back.
 * Null when the row is gone (a workspace delete removes finished moves): there is nothing left to run.
 */
async function advance(env: Env, move: MoveRow, next: MoveStep, exported?: { keys: string[]; access: string[] | null }): Promise<MoveRow | null> {
  await env.DB.prepare(
    'UPDATE projectMoves SET step = ?, updatedAt = ?, keys = COALESCE(?, keys), sourceAccess = CASE WHEN ? THEN ? ELSE sourceAccess END WHERE id = ? AND step = ?',
  )
    .bind(next, Date.now(), exported ? JSON.stringify(exported.keys) : null, exported ? 1 : 0, exported?.access ? JSON.stringify(exported.access) : null, move.id, move.step)
    .run();
  return loadMove(env, move.id);
}

async function readBundle(env: Env, moveId: string): Promise<Pick<ProjectBundle, 'fileIds'> | null> {
  const object = await env.FILES.get(bundleKey(moveId));
  return object ? ((await object.json()) as ProjectBundle) : null;
}

async function deleteKeys(env: Env, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) await env.FILES.delete(keys.slice(i, i + R2_DELETE_BATCH));
}

/**
 * FM-117: undoes a move that hasn't been imported. The target DO decides first, in one transaction: if the import
 * already committed there, the move goes forward instead (it is set to `imported`); otherwise that move's import is
 * refused from now on. Then the source is unfrozen, the target's copies and the bundle are deleted, and the move is
 * `failed` with `message`. A rollback that itself fails leaves the step as it was, for the next run to finish. Null
 * when the row is gone by the time it is read back.
 */
async function rollback(env: Env, move: MoveRow, message: string): Promise<MoveRow | null> {
  try {
    const verdict = await workspaceStub(env, move.toWorkspaceId).abandonImport(move.id);
    if (verdict === 'imported') {
      await env.DB.prepare("UPDATE projectMoves SET step = 'imported', updatedAt = ? WHERE id = ? AND step IN ('started', 'exported', 'copied')").bind(Date.now(), move.id).run();
      return loadMove(env, move.id);
    }
    await workspaceStub(env, move.fromWorkspaceId).unfreeze(move.projectId, move.id);
    const bundle = await readBundle(env, move.id);
    const written: string[] = [];
    for (const id of bundle?.fileIds ?? []) {
      const key = fileKey(move.toWorkspaceId, id);
      if (copiedBy(await env.FILES.head(key), move.id, false)) written.push(key);
    }
    await deleteKeys(env, [...written, bundleKey(move.id)]);
    await env.DB.prepare("UPDATE projectMoves SET step = 'failed', error = ?, updatedAt = ? WHERE id = ? AND step IN ('started', 'exported', 'copied')")
      .bind(message, Date.now(), move.id)
      .run();
  } catch (e) {
    console.error('Slate: rolling back a project move failed; the next run retries', move.id, e instanceof Error ? e.stack : String(e));
  }
  return loadMove(env, move.id);
}

/** Runs one step and returns the move after it (null when its row is gone). Throws on an unexpected error; a refusal rolls back. */
async function step(env: Env, move: MoveRow): Promise<MoveRow | null> {
  const [from, to] = await Promise.all([workspaceRow(env, move.fromWorkspaceId), workspaceRow(env, move.toWorkspaceId)]);
  if (!from || !to) throw new Error('A workspace in this move no longer exists.');
  const src = workspaceStub(env, from.id);
  const dst = workspaceStub(env, to.id);
  switch (move.step) {
    case 'started': {
      const r = (await src.exportProject(move.projectId, move.id, from.slug)) as ExportResult;
      if (!r.ok) return rollback(env, move, r.message);
      // The frozen project's access list replaces the one read when the move opened (FM-139).
      return advance(env, move, 'exported', { keys: r.keys, access: r.access });
    }
    case 'exported': {
      const bundle = await readBundle(env, move.id);
      if (!bundle) throw new Error('The move bundle is missing.');
      // An id the target already uses (an attachment row, or an object this move didn't write) is never overwritten.
      const taken = (await dst.attachmentIdsTaken(bundle.fileIds)) as string[];
      for (const id of bundle.fileIds) {
        if (taken.length > 0) break;
        if (!copiedBy(await env.FILES.head(fileKey(to.id, id)), move.id, true)) taken.push(id);
      }
      if (taken.length > 0) return rollback(env, move, `${to.name} already has a file with the same id as one of this project's. Nothing was moved.`);
      for (const id of bundle.fileIds) {
        const object = await env.FILES.get(fileKey(from.id, id));
        if (!object) continue;
        // Streamed, and marked as this move's, so a rollback deletes only what this move wrote.
        await env.FILES.put(fileKey(to.id, id), object.body, { httpMetadata: object.httpMetadata, customMetadata: { ...object.customMetadata, [MOVE_MARK]: move.id } });
      }
      return advance(env, move, 'copied');
    }
    case 'copied': {
      // FM-139: only people who are members of the target (role member; admins see everything) keep their access rows.
      const { results } = await env.DB.prepare("SELECT userId FROM memberships WHERE workspaceId = ? AND role = 'member'").bind(to.id).all<{ userId: string }>();
      const r = (await dst.importProject(move.id, to.slug, results.map((m) => m.userId))) as ImportResult;
      if (!r.ok) return rollback(env, move, r.message);
      return advance(env, move, 'imported');
    }
    case 'imported':
      await src.finishMoveOut(move.projectId, move.id);
      return advance(env, move, 'cleaned');
    case 'cleaned': {
      // The source objects go only now, after the import (FM-117). A missing bundle means a run already got this far.
      const bundle = await readBundle(env, move.id);
      if (bundle) await deleteKeys(env, [...bundle.fileIds.map((id) => fileKey(from.id, id)), bundleKey(move.id)]);
      return advance(env, move, 'done');
    }
    default:
      return move;
  }
}

/**
 * Takes the move from its recorded step to `done` (or `failed`). Safe to run twice at once: every step is idempotent
 * and only advances from the step it found. `stopAfter` (tests) returns once that step is reached, as a crash would.
 * Returns null, and stops, when the move's row is gone (never there, or removed by a workspace delete meanwhile).
 */
export async function runMove(env: Env, moveId: string, opts: { stopAfter?: MoveStep } = {}): Promise<MoveRow | null> {
  let move = await loadMove(env, moveId);
  while (move && NEXT[move.step] && move.step !== opts.stopAfter) {
    const at = move.step;
    const before: MoveRow = move;
    let after: MoveRow | null;
    try {
      after = await step(env, before);
    } catch (e) {
      console.error(`Slate: project move ${moveId} failed at ${at}`, e instanceof Error ? e.stack : String(e));
      // From the import on, the move only goes forward: leave it for the next request or the cron.
      if (!BEFORE_IMPORT.includes(at)) return loadMove(env, moveId);
      after = await rollback(env, before, FAILED_AT[at] ?? 'The move failed. Nothing was moved; try again.');
    }
    move = after;
    // No progress (a rollback that couldn't finish): the next request or the cron tries again.
    if (move?.step === at) return move;
  }
  return move;
}

/** The cron (every 10 minutes): resumes open moves nobody has advanced for MOVE_STALE_MS. Returns how many it ran. */
export async function resumeMoves(env: Env, now: number): Promise<number> {
  const { results } = await env.DB.prepare("SELECT id FROM projectMoves WHERE step NOT IN ('done', 'failed') AND updatedAt < ?").bind(now - MOVE_STALE_MS).all<{ id: string }>();
  for (const { id } of results) {
    try {
      await runMove(env, id);
    } catch (e) {
      console.error('Slate: could not resume a project move', id, e instanceof Error ? e.stack : String(e));
    }
  }
  return results.length;
}

const publicMove = (m: MoveRow) => ({ id: m.id, step: m.step, error: m.error });

/**
 * `GET /api/w/:slug/projects/:projectId/move-preview?target=`: what would move, and where it can go. Only the owner
 * moves a project out (FM-122), so only the owner sees it; the targets are the workspaces they administer (FM-119).
 * `accessLost` (FM-139) is counted against `target` when it is one of them, else the first target; `target` in the
 * answer says which (null with no targets).
 */
export async function getMovePreview(req: Request, env: Env, slug: string, projectId: string): Promise<Response> {
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  if (workspace.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
  const admin = (await workspacesFor(env, session.userId)).filter((w) => w.id !== workspace.id && atLeast(w.role, 'admin'));
  const asked = new URL(req.url).searchParams.get('target');
  const chosen = admin.find((w) => w.slug === asked) ?? admin[0];
  const memberIds = chosen ? (await env.DB.prepare('SELECT userId FROM memberships WHERE workspaceId = ?').bind(chosen.id).all<{ userId: string }>()).results.map((m) => m.userId) : null;
  const preview = (await workspaceStub(env, workspace.id).movePreview(projectId, memberIds)) as MovePreview | null;
  if (!preview) throw new HttpError(404, 'not_found', 'No such project.');
  const targets = admin.map((w) => ({ slug: w.slug, name: w.name }));
  return Response.json({ preview, targets, target: chosen?.slug ?? null }, { headers: { 'Cache-Control': 'private, no-store' } });
}

const MoveBody = v.object({ targetSlug: v.string('Pick a workspace to move it to.') });

/**
 * `POST /api/w/:slug/projects/:projectId/move`. FM-122: moving out needs the source's owner, moving in admin or owner
 * of the target. Resumes the project's open move rather than starting a second, then runs it in this request; if the
 * request dies, a repeat or the cron resumes it from the recorded step.
 */
export async function postMove(req: Request, env: Env, slug: string, projectId: string): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const source = await requireMembership(env, session.userId, slug);
  if (source.role !== 'owner') throw new HttpError(403, 'forbidden', OWNER_ONLY);
  const { targetSlug } = await readBody(req, MoveBody);
  const target = await requireMembership(env, session.userId, targetSlug);
  if (target.id === source.id) throw new HttpError(400, 'invalid', 'Pick another workspace to move it to.');
  if (!atLeast(target.role, 'admin')) throw new HttpError(403, 'forbidden', ADMIN_ONLY);
  // FM-121: nothing moves out of or into a workspace that is being deleted (the delete re-checks for a move opened meanwhile).
  const [srcDeleting, dstDeleting] = await Promise.all([workspaceStub(env, source.id).isDeleting(), workspaceStub(env, target.id).isDeleting()]);
  if (srcDeleting || dstDeleting) throw new HttpError(404, 'not_found', WORKSPACE_DELETED);
  let move = await openMoveOf(env, projectId);
  if (!move) {
    const src = workspaceStub(env, source.id);
    const preview = (await src.movePreview(projectId)) as MovePreview | null;
    if (!preview) throw new HttpError(404, 'not_found', 'No such project.');
    // FM-139: who could see it, recorded with the move row before the freeze (the export records it again, frozen).
    const sourceAccess = (await src.accessOf(projectId)) as string[] | null;
    move = await openMove(env, { fromWorkspaceId: source.id, toWorkspaceId: target.id, projectId, key: preview.key, movedBy: session.userId, sourceAccess });
  }
  // FM-119, FM-122: only this workspace's own open move is resumed, and only toward the workspace it is going to.
  if (move.fromWorkspaceId !== source.id) throw new HttpError(404, 'not_found', 'No such project.');
  if (move.toWorkspaceId !== target.id) throw new HttpError(409, 'conflict', 'This project is already being moved to another workspace.');
  const after = await runMove(env, move.id);
  if (!after) throw new HttpError(404, 'not_found', 'No such move.');
  return Response.json({ move: publicMove(after) });
}

/** `GET /api/moves/:id`: the mover's view of one move. */
export async function getMove(req: Request, env: Env, id: string): Promise<Response> {
  const session = await requireSession(req, env);
  const move = await loadMove(env, id);
  if (!move || move.movedBy !== session.userId) throw new HttpError(404, 'not_found', 'No such move.');
  return Response.json({ move: publicMove(move) });
}

const roleIn = async (env: Env, workspaceId: string, userId: string) =>
  (await env.DB.prepare('SELECT role FROM memberships WHERE workspaceId = ? AND userId = ?').bind(workspaceId, userId).first<{ role: Role }>())?.role ?? null;

/**
 * Where a project that had `key` in this workspace went, for `userId` (the arbiter for the web's forward and MCP alike).
 * FM-139: null, the same as when nothing with that key moved out, for someone who couldn't see it here when it left
 * (it was restricted, they weren't in `sourceAccess`, and they aren't an admin or the owner here now); `moved` for
 * someone who could but can't see it in the target (not a member there, or the target DO's `canSee` says no); the
 * target otherwise (FM-119). Only moves past the import count. Null too when the key belongs to a live project in the
 * source now (moved out and back, then restricted: forwarding would hint at a project the person can't see).
 */
export async function movedTo(env: Env, fromWorkspaceId: string, key: string, userId: string): Promise<{ slug: string; name: string } | { moved: true } | null> {
  // The key may be live in the source again (moved out and back): then nothing moved, and the caller's own lookup decides.
  if (await workspaceStub(env, fromWorkspaceId).keyIsLive(key)) return null;
  const row = await env.DB.prepare(
    `SELECT w.id, w.slug, w.name, m.projectId, m.sourceAccess FROM projectMoves m JOIN workspaces w ON w.id = m.toWorkspaceId
      WHERE m.fromWorkspaceId = ? AND m.step IN ('imported', 'cleaned', 'done') AND EXISTS (SELECT 1 FROM json_each(m.keys) WHERE value = ?)
      ORDER BY m.updatedAt DESC LIMIT 1`,
  )
    .bind(fromWorkspaceId, key.trim().toUpperCase())
    .first<{ id: string; slug: string; name: string; projectId: string; sourceAccess: string | null }>();
  if (!row) return null;
  if (row.sourceAccess !== null && !(JSON.parse(row.sourceAccess) as string[]).includes(userId)) {
    const sourceRole = await roleIn(env, fromWorkspaceId, userId);
    if (sourceRole === null || !seesEverything(sourceRole)) return null;
  }
  const targetRole = await roleIn(env, row.id, userId);
  if (targetRole === null) return { moved: true };
  const sees = await workspaceStub(env, row.id).canSee(row.projectId, { userId, role: targetRole });
  return sees ? { slug: row.slug, name: row.name } : { moved: true };
}

/**
 * `GET /api/w/:slug/moved?key=`: `{ slug }` for someone who can see the project in the target, `{ moved: true }` for
 * someone who could see it here but not there, 404 when nothing moved or they never could see it (FM-139).
 */
export async function getMoved(req: Request, env: Env, slug: string): Promise<Response> {
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  const key = new URL(req.url).searchParams.get('key') ?? '';
  const to = key ? await movedTo(env, workspace.id, key, session.userId) : null;
  if (!to) throw new HttpError(404, 'not_found', 'Nothing moved from here with that key.');
  return Response.json('slug' in to ? { slug: to.slug } : to, { headers: { 'Cache-Control': 'private, no-store' } });
}
