import { DurableObject } from 'cloudflare:workers';
import { PROJECT_SCOPED, hiddenProjects, projectLookup, projectsOf, rowVisible, seesEverything, type ProjectLookup, type Viewer } from '../../shared/access';
import { DEFAULT_ISSUE_TYPES, seedIssueTypeRows } from '../../shared/defaults';
import { MutationError } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { diffMembers, type MemberInfo } from '../../shared/members';
import { HOUR_MS, type ActivityHour, type ActivityKind } from '../../shared/insights/activity';
import { TRACKED_FIELDS, toHistoryEvent, type HistoryEvent, type HistoryPage } from '../../shared/insights/history';
import { INBOX_MAX_ISSUES, INBOX_SCAN_LIMIT, buildInbox, inboxStart, isInboxChange, type InboxItem } from '../../shared/inbox';
import { MemoryStore } from '../../shared/memory-store';
import { runMutation } from '../../shared/mutators';
import { live } from '../../shared/mutators/common';
import { keyConflict } from '../../shared/mutators/project';
import { malformedMutateMid, parseClientMessage, parseSocketAttachment, type MutationEnvelope, type ServerMessage, type SocketAttachment } from '../../shared/protocol';
import { mutationRefusal, workspaceScope, type CallerRole, type Role } from '../../shared/roles';
import { TABLE_NAMES, decodeRow, type MemberRow, type Snapshot, type SnapshotRows, type TableName, type WorkspaceInfo } from '../../shared/schema';
import { RecordingTx, type Actor, type Change, type EntityChange } from '../../shared/tx';
import type { Env } from '../env';
import { WORKSPACE_DELETED } from '../http';
import { FROZEN_MESSAGE, FreezeGuardTx } from './freeze';
import { SCHEMA_VERSION, migrate } from './migrations';
import { MOVED_TABLES, bundleKey, planExport, remapIssueTypes, remapWorkspaceLabels, rewriteDeep, rewriteUploads, type MovedTable, type ProjectBundle } from './move';
import { accessAffected, changeView, forViewer, hasPrivate, hasTransition, strip, type StampedChange } from './privacy';
import { ORPHAN_GRACE_MS, PURGE_INTERVAL_MS, fileKey, linkedFileIds, planPurge } from './purge';
import { SqliteTx } from './sqlite-tx';
import { VisibilityGuardTx, refuseParentLoops } from './visibility-guard';

export const CATCHUP_LIMIT = 10_000;
export { SCHEMA_VERSION };
/** A socket's session row is confirmed in D1 at most this often (FM-59): revoking a session must reach sockets whose close failed. */
export const SESSION_RECHECK_MS = 60_000;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface ActivityQuery {
  issueId?: string;
  projectId?: string;
  actorKind?: Actor['kind'];
  since?: number;
  limit?: number;
}

/** The entity a mutation is "about": its first insert (not an alias row), else the issue it changed, else the first change. */
function primaryEntity(changes: Pick<Change, 'op' | 'entityId' | 'entityType'>[]): string | null {
  const created = changes.find((c) => c.op === 'insert' && c.entityType !== 'issueAliases');
  return (created ?? changes.find((c) => c.entityType === 'issues') ?? changes[0])?.entityId ?? null;
}

/** What one purge run did. */
export interface PurgeResult {
  /** Trashed issues hard-deleted. */
  purgedIssues: number;
  /** Rows hard-deleted, those issues and everything that went with them included. */
  removedRows: number;
  /** Change rows appended (the deletes, plus parentId clears). */
  changes: number;
  /** R2 keys of removed uploads sent in delete calls that succeeded. */
  fileKeysDeleted: number;
  /** Removed uploads whose R2 object stays because a description or live comment links to it. */
  filesKept: number;
  /** Unattached files deleted by the sweep (FM-39). */
  orphansDeleted: number;
}

/** R2 deletes take at most 1000 keys per call. */
const R2_DELETE_BATCH = 1000;

/** What the move dialog says will move and what will be cut (spec: "The confirm dialog"). */
export interface MovePreview {
  name: string;
  key: string;
  /** Issues count trashed ones too (they move, and stay restorable); the rest count live rows. */
  counts: { issues: number; comments: number; attachments: number; milestones: number; labels: number; views: number };
  /** Relations to issues outside, parent links across the project's edge, and workspace views naming its statuses, labels or milestones. */
  cut: { relations: number; subIssues: number; workspaceViews: number };
  /** Links to the project's files from text outside it, which stop working once the source objects are deleted. */
  outsideLinks: number;
  /** People added to the restricted project who aren't members of the target: they lose access (SLATE-93). 0 when open. */
  accessLost: number;
}

/** `access`: null when the frozen project is open, else the user ids added to it (`projectMoves.sourceAccess`, FM-139). */
export type ExportResult = { ok: true; fileIds: string[]; keys: string[]; access: string[] | null } | { ok: false; code: 'conflict' | 'not_found'; message: string };
export type ImportResult = { ok: true; seq: number } | { ok: false; code: 'conflict' | 'not_found'; message: string };

/**
 * A moved row as the target stores it: links to the moved uploads point at the target (descriptions, comment bodies,
 * attachment urls), file attachments' r2Key is the target's object key, and workspace label and issue type ids are
 * the target's. Every other column is unchanged.
 */
function relocate(
  table: MovedTable,
  row: Record<string, unknown>,
  ctx: { rewrite: (text: string) => string; labelMap: ReadonlyMap<string, string>; typeMap: ReadonlyMap<string, string>; targetId: string },
): Record<string, unknown> {
  const out = { ...row };
  for (const col of ['description', 'body'] as const) if (typeof out[col] === 'string') out[col] = ctx.rewrite(out[col]);
  if (table === 'attachments') {
    out.url = ctx.rewrite(out.url as string);
    if (out.r2Key !== null) out.r2Key = fileKey(ctx.targetId, out.id as string);
  }
  if (table === 'issues') {
    out.labelIds = [...new Set((out.labelIds as string[]).map((id) => ctx.labelMap.get(id) ?? id))];
    out.typeId = ctx.typeMap.get(out.typeId as string) ?? out.typeId;
  }
  if (table === 'views') out.query = rewriteDeep(out.query, (text) => text, ctx.labelMap, ctx.typeMap);
  // A bundle exported before v8 has no visibility: everything was open then.
  if (table === 'projects' && out.visibility === undefined) out.visibility = 'open';
  return out;
}

/** Hard-delete order for a moved-out project: what points at a row goes before it. */
const REMOVE_ORDER: readonly MovedTable[] = ['relations', 'comments', 'attachments', 'issueAliases', 'views', 'keyAliases', 'issues', 'milestones', 'labels', 'statuses', 'projectMembers', 'projects'];

export type MutateResult =
  | { ok: true; seq: number; changes: Change[]; duplicate: boolean; entityId: string | null }
  | { ok: false; code: string; message: string };

/** A change row's wire fields as SQLite holds them. */
interface ChangeFields {
  seq: number;
  ts: number;
  mid: string | null;
  actor: string;
  mutation: string;
  entityType: string;
  entityId: string;
  op: string;
  diff: string;
}

interface ChangeRecord extends ChangeFields, Record<string, SqlStorageValue> {
  scopeBefore: string | null;
  scopeAfter: string | null;
}

const SYSTEM: Actor = { kind: 'system', id: 'system', name: 'Slate' };
const INTERNAL_MESSAGE = 'Something went wrong applying that change. Try again.';

function toChange(r: ChangeFields): Change {
  return {
    seq: r.seq,
    ts: r.ts,
    mid: r.mid,
    actor: JSON.parse(r.actor) as Actor,
    mutation: r.mutation,
    entityType: r.entityType as Change['entityType'],
    entityId: r.entityId,
    op: r.op as Change['op'],
    diff: JSON.parse(r.diff) as Change['diff'],
  };
}

/** A change row with its project stamps (SLATE-93), for use inside the DO only. */
function toStamped(r: ChangeRecord): StampedChange {
  const scope = (v: string | null): string[] | null => (v === null ? null : (JSON.parse(v) as string[]));
  return { ...toChange(r), scopeBefore: scope(r.scopeBefore), scopeAfter: scope(r.scopeAfter) };
}

const NO_PROJECTS: ReadonlySet<string> = new Set();
/** Rows `activity` scans for a viewer who can't see every project before it returns what it found. */
const ACTIVITY_SCAN_LIMIT = 5000;
/** Key of a removed row's precomputed scope (see `scopesBeforeRemoval`). */
const scopeKey = (table: string, id: string) => `${table}:${id}`;
/** The person behind a socket. Without a role (never after the session recheck) they see as a member would. */
const viewerOf = (attachment: SocketAttachment): Viewer => ({ userId: attachment.actor.id, role: attachment.role ?? 'member' });
const ACCESS_RESET: ServerMessage = { t: 'reset', reason: 'access' };

/** Restricted projects: live ones, and moved-out ones that were restricted when they left, with who could see them. */
interface Restrictions {
  live: string[];
  gone: { id: string; members: string[] }[];
}

/** An idempotency key always travels with the fingerprint of the request it was first used for. */
export type IdempotencyOpts = { idempotencyKey?: undefined; fingerprint?: undefined } | { idempotencyKey: string; fingerprint: string };

/**
 * FM-59: a socket's session is due a check in D1 when its last check is SESSION_RECHECK_MS old or was never made. A
 * checkedAt from the future (it can only come from outside) counts as never checked, not as fresh forever.
 */
function sessionCheckDue(attachment: SocketAttachment, now: number): boolean {
  // FM-109: a socket from before roles existed has none; it is checked (and given one) before its next message is applied.
  if (attachment.role === undefined) return true;
  const last = attachment.checkedAt !== undefined && attachment.checkedAt <= now ? attachment.checkedAt : 0;
  return now - last >= SESSION_RECHECK_MS;
}

const DELETED_MESSAGE = WORKSPACE_DELETED;
/**
 * FM-121: the key-value tombstone `wipe()` leaves behind. `deleteAll()` erases every table, the `deleting` meta row
 * included, so this is written after it and read before any SQL: a deleted workspace never migrates or seeds again.
 */
const TOMBSTONE = 'deleted';

/**
 * Closes a socket whose session is over with 4401 (4403 when the person lost the workspace, FM-109). FM-63: the attachment is marked first (`closed`, `checkedAt: 0`), so
 * a message the runtime still delivers, or one queued behind a lookup that read the row before it went, applies nothing.
 */
function endSocket(ws: WebSocket, reason: string, code = 4401): void {
  try {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (attachment) ws.serializeAttachment({ ...attachment, checkedAt: 0, closed: true } satisfies SocketAttachment);
  } catch {
    // The socket is gone; there is nothing left to mark.
  }
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}

/**
 * One instance per workspace. FM-10: all state lives in SQLite or in WebSocket attachments; the instance fields are
 * `sql`, `chains` and `held`, and those two only order work that is in flight (an evicted instance has none), so
 * hibernation and eviction lose nothing.
 */
export class WorkspaceDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /** FM-63: per socket, the tail of the work queued for it. Messages and session lookups run one after another. */
  private readonly chains = new WeakMap<WebSocket, Promise<unknown>>();
  /** FM-60: per socket, how many sends wait on its chain. While any do, every later send to it queues behind them. */
  private readonly held = new WeakMap<WebSocket, number>();
  /**
   * FM-134: per socket, how many `reset` (`access`) frames it has been sent. A send held on its chain from before one
   * (built for the role or access it had then) is dropped rather than sent after the reset.
   */
  private readonly accessEpoch = new WeakMap<WebSocket, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      // FM-121: a deleted workspace holds only its tombstone; it never gets its tables back.
      if (this.isWiped()) return;
      ctx.storage.transactionSync(() => migrate(this.sql));
    });
  }

  /**
   * Seeds a new workspace. With `members` (D1's current list, FM-115) it also brings the mirror in line, whether or not
   * this call seeded: the early return below covers the seed only.
   */
  async init(info: WorkspaceInfo, members?: MemberInfo[]): Promise<void> {
    if (this.isDeleting()) throw new Error(DELETED_MESSAGE);
    this.ctx.storage.transactionSync(() => {
      if (this.getMeta('workspaceId')) return;
      this.setMeta('workspaceId', info.id);
      this.setMeta('name', info.name);
      this.setMeta('slug', info.slug);
      const now = Date.now();
      const tx = new RecordingTx(new SqliteTx(this.sql), now);
      for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), now)) tx.insert('issueTypes', row);
      this.appendChanges(tx.changes, null, SYSTEM, 'workspace.init', now);
    });
    // D1 is the authority on the name too: a rename whose RPC failed after D1 committed heals here.
    if (this.getMeta('name') !== info.name) this.rename(info.name);
    if (members) this.applyMembers(members);
    await this.ensureAlarm();
  }

  /** Brings the `members` mirror in line with D1's list (FM-115). Called by the Worker after every membership change. Returns the change rows written. */
  async syncMembers(list: MemberInfo[]): Promise<number> {
    if (this.isDeleting()) throw new Error(DELETED_MESSAGE);
    return this.applyMembers(list).length;
  }

  /**
   * FM-109: a person's role changed (`role`) or they lost the workspace (`null`): their open sockets take the new role
   * at once, or close with 4403. FM-134: when the old role (a socket's, or the members mirror's, which the Worker syncs
   * after this call) and the new one differ in seeing every project, replicas of theirs up to now reset on hello, and
   * each ready socket whose role crossed that line is sent `reset` (`access`).
   */
  refreshMember(userId: string, role: Role | null): void {
    let crossed = false;
    if (role !== null) {
      const mirror = this.sql.exec<{ role: Role }>('SELECT role FROM members WHERE id = ? AND removedAt IS NULL', userId).toArray()[0];
      crossed = mirror !== undefined && seesEverything(mirror.role) !== seesEverything(role);
    }
    const reset: WebSocket[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (!attachment || attachment.actor.kind !== 'user' || attachment.actor.id !== userId) continue;
      if (role === null) {
        endSocket(ws, 'removed', 4403);
        continue;
      }
      const crosses = seesEverything(viewerOf(attachment).role) !== seesEverything(role);
      // A socket that hasn't said hello yet may hold a replica at the current seq, which accessResets can't catch: its
      // hello is told to reset instead.
      ws.serializeAttachment({ ...attachment, role, ...(crosses && !attachment.ready ? { accessReset: true } : {}) } satisfies SocketAttachment);
      if (crosses) {
        crossed = true;
        if (attachment.ready && !attachment.closed) reset.push(ws);
      }
    }
    if (crossed) this.noteAccessReset(userId, this.currentSeq());
    for (const ws of reset) this.resetForAccess(ws);
  }

  /** The workspace was renamed in D1: remember the name for snapshots and tell every ready socket. */
  rename(name: string): void {
    this.setMeta('name', name);
    const frame = JSON.stringify({ t: 'workspace', workspace: { id: this.getMeta('workspaceId')!, name, slug: this.getMeta('slug')! } } satisfies ServerMessage);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (ws.readyState === WebSocket.OPEN && attachment?.ready && !attachment.closed) ws.send(frame);
      } catch (e) {
        console.warn('Slate: could not send the new workspace name to a socket', e);
      }
    }
  }

  /** The one writer of `members`: diffs against the mirror in one transaction as the system actor, then broadcasts. */
  private applyMembers(list: MemberInfo[]): Change[] {
    const now = Date.now();
    const changes = this.ctx.storage.transactionSync(() => {
      const rows = this.sql.exec('SELECT * FROM members').toArray() as unknown as MemberRow[];
      const { inserts, updates } = diffMembers(rows, list, now);
      const tx = new RecordingTx(new SqliteTx(this.sql), now);
      for (const row of inserts) tx.insert('members', row);
      for (const u of updates) tx.update('members', u.id, u.patch);
      // SLATE-93: leaving, or becoming admin or owner, drops the person's project access rows, so a re-invite or a later
      // demotion never silently restores restricted access.
      for (const u of updates) {
        const leaves = u.patch.removedAt !== undefined && u.patch.removedAt !== null;
        const promoted = u.patch.role === 'admin' || u.patch.role === 'owner';
        if (!leaves && !promoted) continue;
        for (const pm of tx.find('projectMembers', { userId: u.id })) if (pm.deletedAt === null) tx.update('projectMembers', pm.id, { deletedAt: now });
      }
      return this.appendChanges(tx.changes, null, SYSTEM, 'members.sync', now);
    });
    if (changes.length > 0) this.broadcastChanges(changes, this.currentSeq());
    return changes.map(strip);
  }

  /** What the DO recorded for a (scoped) idempotency key within the TTL, or null. Read-only; lets a tool tell a retry from a fresh call. */
  idempotencyHit(key: string): { mutation: string; fingerprint: string; entityId: string | null } | null {
    const row = this.sql
      .exec<{ mutation: string; fingerprint: string; entityId: string | null }>(
        'SELECT mutation, fingerprint, entityId FROM idempotency WHERE key = ? AND createdAt > ?',
        key,
        Date.now() - IDEMPOTENCY_TTL_MS,
      )
      .toArray()[0];
    return row ? { mutation: row.mutation, fingerprint: row.fingerprint, entityId: row.entityId } : null;
  }

  /**
   * With an idempotency key, a repeat within the TTL returns the original result without applying anything. The key
   * is refused (conflict) when the repeat is a different change: another mutation, or a different fingerprint (the
   * caller's hash of the request that produced it), so a reused key can never silently swallow a new write.
   */
  async mutate(m: MutationEnvelope, actor: Actor, role: CallerRole, viewer: Viewer, opts: IdempotencyOpts = {}): Promise<MutateResult> {
    const result = this.apply(m, actor, role, viewer, opts);
    if (result.ok && !result.duplicate) await this.ensureAlarm();
    return result;
  }

  /**
   * Test-only (FM-81): applies a mutation as if the time were `at`, so its rows and its change row are stamped `at`.
   * E2E seeds back-dated history with it (spec §2.7). Refused unless the Worker runs in outbox mode (local and e2e).
   */
  async mutateAt(m: MutationEnvelope, actor: Actor, role: CallerRole, viewer: Viewer, at: number): Promise<MutateResult> {
    if (this.env.EMAIL_MODE !== 'outbox') return { ok: false, code: 'not_found', message: 'No such endpoint.' };
    const result = this.apply(m, actor, role, viewer, {}, at);
    if (result.ok && !result.duplicate) await this.ensureAlarm();
    return result;
  }

  /**
   * `role` is what the caller may do (the connection's level capped by the person's role, FM-111); `viewer` is the
   * person, whose D1 role and project access decide what they can see. A viewer who can't see every project runs the
   * mutation through VisibilityGuardTx (FM-129), and a parent they set is checked for loops on full data (FM-130).
   */
  private apply(m: MutationEnvelope, actor: Actor, role: CallerRole, viewer: Viewer, opts: IdempotencyOpts, now = Date.now()): MutateResult {
    // FM-121: once the workspace is marked deleting, nothing is written to it.
    if (this.isDeleting()) return { ok: false, code: 'not_found', message: DELETED_MESSAGE };
    // FM-108: above the caller's role (or a read-only connection), nothing runs.
    // SLATE-93: workspace-wide labels and views need admin, judged from the args (creates) or the stored row.
    const scopeTx = new SqliteTx(this.sql);
    const refusal = mutationRefusal(m.name, role, workspaceScope(m.name, m.args, (table, id) => scopeTx.get(table, id)));
    if (refusal) return { ok: false, code: refusal.code, message: refusal.message };
    if (opts.idempotencyKey) {
      const hit = this.sql
        .exec<{ mid: string; mutation: string; fingerprint: string; entityId: string | null }>(
          'SELECT mid, mutation, fingerprint, entityId FROM idempotency WHERE key = ? AND createdAt > ?',
          opts.idempotencyKey,
          now - IDEMPOTENCY_TTL_MS,
        )
        .toArray()[0];
      if (hit && (hit.mutation !== m.name || hit.fingerprint !== opts.fingerprint)) {
        return { ok: false, code: 'conflict', message: 'That idempotency_key was already used for a different change. Use a new key.' };
      }
      if (hit) return this.duplicateOf(hit.mid, hit.entityId);
    }
    const prior = this.sql.exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM changes WHERE mid = ?', m.mid).one().seq;
    if (prior !== null) return this.duplicateOf(m.mid, null);
    let changes: StampedChange[];
    try {
      changes = this.ctx.storage.transactionSync(() => {
        // FM-118: while a project is being moved out, nothing may touch its rows.
        const frozen = this.frozenProjects();
        const base = new SqliteTx(this.sql);
        const inner = frozen.size > 0 ? new FreezeGuardTx(base, frozen) : base;
        // SLATE-93: a caller who can't see every project runs against their own view; everyone else exactly as before.
        const hidden = this.hiddenFor(viewer);
        const entityChanges = runMutation(hidden.size > 0 ? new VisibilityGuardTx(inner, hidden, projectLookup(base)) : inner, m, actor, now);
        if (hidden.size > 0) refuseParentLoops(base, entityChanges);
        const appended = this.appendChanges(entityChanges, m.mid, actor, m.name, now);
        if (opts.idempotencyKey) {
          this.sql.exec('DELETE FROM idempotency WHERE createdAt <= ?', now - IDEMPOTENCY_TTL_MS);
          this.sql.exec(
            'INSERT INTO idempotency (key, mid, mutation, fingerprint, entityId, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
            opts.idempotencyKey,
            m.mid,
            m.name,
            opts.fingerprint,
            primaryEntity(appended),
            now,
          );
        }
        return appended;
      });
    } catch (e) {
      if (e instanceof MutationError) return { ok: false, code: e.code, message: e.message };
      if (e instanceof Error && /UNIQUE constraint failed/.test(e.message)) {
        return { ok: false, code: 'conflict', message: 'That conflicts with an existing record. Refresh and try again.' };
      }
      console.error('mutation failed', m.name, e instanceof Error ? e.stack : String(e));
      return { ok: false, code: 'internal', message: INTERNAL_MESSAGE };
    }
    // FM-101: after the commit and outside the try above, so nothing the broadcast does can turn a saved change into `internal`.
    this.broadcastChanges(changes, this.currentSeq());
    // Stamps never leave the Durable Object.
    return { ok: true, seq: this.currentSeq(), changes: changes.map(strip), duplicate: false, entityId: primaryEntity(changes) };
  }

  activity(q: ActivityQuery, viewer: Viewer | null = null): Change[] {
    // An alias row is bookkeeping for a move or key rename, which the issue's or project's own change already describes.
    // Inbox read markers are per-person bookkeeping, not activity. Neither is the members mirror (FM-115).
    // Redacted history of purged rows (op 'skip') is not activity either.
    // A purge's delete rows are housekeeping, except the purged issue's own, which stays as the record that it is gone.
    // A move out's are too, except the project's own: the record that it left.
    const where: string[] = [
      "entityType NOT IN ('issueAliases', 'keyAliases', 'inboxReads', 'members')",
      "op <> 'skip'",
      "NOT (mutation = 'trash.purge' AND op = 'delete' AND entityType <> 'issues')",
      "NOT (mutation = 'project.moveOut' AND op = 'delete' AND entityType <> 'projects')",
    ];
    const params: SqlStorageValue[] = [];
    if (q.issueId) {
      where.push(`((entityType = 'issues' AND entityId = ?)
        OR (entityType = 'comments' AND entityId IN (SELECT id FROM comments WHERE issueId = ?))
        OR (entityType = 'relations' AND entityId IN (SELECT id FROM relations WHERE issueId = ? OR relatedIssueId = ?))
        OR (entityType = 'attachments' AND entityId IN (SELECT id FROM attachments WHERE issueId = ?)))`);
      // Changes to the issue's milestone are the milestone's (project activity); the issue shows its own milestoneId.
      params.push(q.issueId, q.issueId, q.issueId, q.issueId, q.issueId);
    }
    if (q.projectId) {
      where.push(`((entityType = 'issues' AND entityId IN (SELECT id FROM issues WHERE projectId = ?))
        OR (entityType = 'comments' AND entityId IN (SELECT c.id FROM comments c JOIN issues i ON i.id = c.issueId WHERE i.projectId = ?))
        OR (entityType = 'relations' AND entityId IN (SELECT r.id FROM relations r JOIN issues i ON i.id = r.issueId OR i.id = r.relatedIssueId WHERE i.projectId = ?))
        OR (entityType = 'attachments' AND entityId IN (SELECT a.id FROM attachments a JOIN issues i ON i.id = a.issueId WHERE i.projectId = ?))
        OR (entityType = 'projects' AND entityId = ?)
        OR (entityType = 'statuses' AND entityId IN (SELECT id FROM statuses WHERE projectId = ?))
        OR (entityType = 'milestones' AND entityId IN (SELECT id FROM milestones WHERE projectId = ?)))`);
      params.push(q.projectId, q.projectId, q.projectId, q.projectId, q.projectId, q.projectId, q.projectId);
    }
    if (q.actorKind) {
      where.push(`json_extract(actor, '$.kind') = ?`);
      params.push(q.actorKind);
    }
    if (q.since !== undefined) {
      where.push('ts >= ?');
      params.push(q.since);
    }
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const hidden = viewer === null ? NO_PROJECTS : this.hiddenFor(viewer);
    if (hidden.size === 0) {
      const sql = `SELECT * FROM changes WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`;
      return this.sql.exec<ChangeRecord>(sql, ...params, limit).toArray().map(toChange);
    }
    // SLATE-93 (FM-136): changes of projects the viewer can't see are dropped, not shown as placeholders. Scan in pages
    // so hidden rows don't eat the limit.
    const sql = `SELECT * FROM changes WHERE ${where.join(' AND ')} AND seq < ? ORDER BY seq DESC LIMIT ?`;
    const out: Change[] = [];
    let before = Number.MAX_SAFE_INTEGER;
    let scanned = 0;
    for (;;) {
      const page = this.sql.exec<ChangeRecord>(sql, ...params, before, 200).toArray();
      for (const r of page) {
        const c = toStamped(r);
        if (changeView(c, hidden) === 'visible') out.push(strip(c));
        if (out.length >= limit) return out;
      }
      scanned += page.length;
      // Scan budget: a restricted viewer can't make the Durable Object walk the whole table.
      if (page.length < 200 || scanned >= ACTIVITY_SCAN_LIMIT) return out;
      before = page[page.length - 1].seq;
    }
  }

  /**
   * What other actors did to issues since `since` (ms): issue, comment, relation and attachment changes made by an
   * agent, GitHub, or a person other than `userId` (never the system's housekeeping), grouped per issue. Read-only.
   * The scan starts at the first change in the window (found through the ts index) and walks seq downwards from the
   * newest, so it never reads history older than the window; it stops after `scanLimit` qualifying changes, so older
   * ones in the window are not shown and counts understate. Purged issues and rows no longer exist in the store, so
   * they drop out.
   */
  inbox(q: { userId: string; since: number; limitIssues?: number; scanLimit?: number; viewer?: Viewer }): { items: InboxItem[]; latestSeq: number } {
    const viewer = q.viewer ?? null;
    const hidden = viewer === null ? NO_PROJECTS : this.hiddenFor(viewer);
    const store = MemoryStore.fromRows(this.snapshot(viewer).rows);
    // Nothing from before the viewer joined (buildInbox applies the same rule); starting the scan there keeps the cap for what counts.
    const since = Math.max(q.since, inboxStart(store, q.userId));
    // Plan pinned in test/inbox.test.ts. INDEXED BY: left alone, SQLite finds MIN(seq) by walking rowids from the
    // oldest change. The unary `+` keeps it from picking changes_entity or changes_ts for the outer walk (which then
    // sorts every match) over the rowid range.
    const rows = this.sql
      .exec<Pick<ChangeRecord, 'seq' | 'ts' | 'actor' | 'entityType' | 'entityId' | 'op' | 'diff' | 'scopeBefore' | 'scopeAfter'>>(
        `SELECT seq, ts, actor, entityType, entityId, op, diff, scopeBefore, scopeAfter FROM changes
         WHERE seq >= (SELECT MIN(seq) FROM changes INDEXED BY changes_ts WHERE ts >= ?) AND +ts >= ?
           AND +entityType IN ('issues', 'comments', 'relations', 'attachments') AND op <> 'skip'
           AND (json_extract(actor, '$.kind') IN ('agent', 'github')
             OR (json_extract(actor, '$.kind') = 'user' AND json_extract(actor, '$.id') <> ?))
         ORDER BY seq DESC LIMIT ?`,
        since,
        since,
        q.userId,
        q.scanLimit ?? INBOX_SCAN_LIMIT,
      )
      .toArray()
      .reverse();
    // The snapshot above, the scan and this seq are read synchronously, so nothing can land between them.
    const latestSeq = this.currentSeq();
    // The SQL above is a pre-filter; isInboxChange is the rule (the client's live merge applies it too).
    // Changes of projects the viewer can't see never reach the inbox (SLATE-93, FM-136).
    const changes = rows
      .map((r) => toStamped({ ...r, mid: null, mutation: '' }))
      .filter((c) => changeView(c, hidden) === 'visible')
      .map(strip)
      .filter((c) => isInboxChange(c, q.userId));
    return { items: buildInbox(store, changes, q.userId, q.limitIssues ?? INBOX_MAX_ISSUES, viewer === null || seesEverything(viewer.role)), latestSeq };
  }

  /**
   * Issue updates touching the tracked fields (spec §2.2), oldest first, for charts to rewind: `ts ≥ since`,
   * `seq > after`, at most `limit` (default 2,000, at most 5,000). Never inserts, deletes, redacted `skip` rows or
   * other tables (FM-80). The scan starts at the window's first seq (via the ts index), like the inbox's.
   */
  issueHistory(q: { since: number; after?: number; limit?: number }, viewer: Viewer | null = null): HistoryPage {
    const hidden = viewer === null ? NO_PROJECTS : this.hiddenFor(viewer);
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 2000), 1), 5000);
    const tracked = TRACKED_FIELDS.map((f) => `json_type(diff, '$.${f}') IS NOT NULL`).join(' OR ');
    const rows = this.sql
      .exec<Pick<ChangeRecord, 'seq' | 'ts' | 'actor' | 'entityType' | 'entityId' | 'op' | 'diff' | 'scopeBefore' | 'scopeAfter'>>(
        `SELECT seq, ts, actor, entityType, entityId, op, diff, scopeBefore, scopeAfter FROM changes
         WHERE seq > ? AND seq >= (SELECT MIN(seq) FROM changes INDEXED BY changes_ts WHERE ts >= ?) AND +ts >= ?
           AND +entityType = 'issues' AND op = 'update' AND (${tracked})
         ORDER BY seq LIMIT ?`,
        q.after ?? 0,
        q.since,
        q.since,
        limit + 1,
      )
      .toArray();
    const latestSeq = this.currentSeq();
    const more = rows.length > limit;
    const events = rows
      .slice(0, limit)
      // The cursor above is by scanned row, so dropping a hidden project's events never stalls a page (SLATE-93, FM-136).
      // Nothing hidden (an owner or admin, or nothing restricted): skip stamping, which parses two JSON scopes per row.
      .filter((r) => hidden.size === 0 || changeView(toStamped({ ...r, mid: null, mutation: '' }), hidden) === 'visible')
      .map((r) => toHistoryEvent(toChange({ ...r, mid: null, mutation: '' })))
      .filter((e): e is HistoryEvent => e !== null);
    return { events, next: more ? rows[limit - 1].seq : null, latestSeq };
  }

  /**
   * Changes per UTC hour for the workspace heatmap and the health sparklines (spec §5.2), by who made them (`people`
   * for users, `automation` for agents and GitHub) and the project of the changed entity (comments, relations and
   * attachments through their issue; labels and views by their own projectId; null when the entity has none). FM-90: only real work counts. Inbox markers,
   * alias rows, redacted `skip` rows, everything the system did (the init seed, the purge's deletes) and a project's
   * number counter (a `projects` update touching only `nextNumber` and `updatedAt`, written when an issue is created or
   * moved in) are left out, so what a person only read, or what housekeeping did, never shows as activity. An issue that moved counts in its
   * current project. Scans from the window's first seq (via the ts index), like `issueHistory`.
   */
  activityCounts(q: { since: number }, viewer: Viewer | null = null): { hours: ActivityHour[]; latestSeq: number } {
    const hidden = viewer === null ? NO_PROJECTS : this.hiddenFor(viewer);
    // Grouped also by the change's entity type and project stamps, so a viewer's hidden changes can be dropped per group.
    const rows = this.sql
      .exec<{ hour: number; kind: ActivityKind; projectId: string | null; entityType: string; scopeBefore: string | null; scopeAfter: string | null; count: number }>(
        `SELECT CAST(c.ts / ${HOUR_MS} AS INTEGER) AS hour,
                CASE WHEN json_extract(c.actor, '$.kind') = 'user' THEN 'people' ELSE 'automation' END AS kind,
                COALESCE(i.projectId, ci.projectId, ri.projectId, ai.projectId, m.projectId, st.projectId, lb.projectId, v.projectId,
                         CASE WHEN c.entityType = 'projects' THEN c.entityId END) AS projectId,
                c.entityType AS entityType, c.scopeBefore AS scopeBefore, c.scopeAfter AS scopeAfter,
                COUNT(*) AS count
         FROM changes c
         LEFT JOIN issues i ON c.entityType = 'issues' AND i.id = c.entityId
         LEFT JOIN comments cm ON c.entityType = 'comments' AND cm.id = c.entityId
         LEFT JOIN issues ci ON ci.id = cm.issueId
         LEFT JOIN relations r ON c.entityType = 'relations' AND r.id = c.entityId
         LEFT JOIN issues ri ON ri.id = r.issueId
         LEFT JOIN attachments a ON c.entityType = 'attachments' AND a.id = c.entityId
         LEFT JOIN issues ai ON ai.id = a.issueId
         LEFT JOIN milestones m ON c.entityType = 'milestones' AND m.id = c.entityId
         LEFT JOIN statuses st ON c.entityType = 'statuses' AND st.id = c.entityId
         LEFT JOIN labels lb ON c.entityType = 'labels' AND lb.id = c.entityId
         LEFT JOIN views v ON c.entityType = 'views' AND v.id = c.entityId
         WHERE c.seq >= (SELECT MIN(seq) FROM changes INDEXED BY changes_ts WHERE ts >= ?) AND +c.ts >= ?
           AND c.entityType NOT IN ('issueAliases', 'keyAliases', 'inboxReads') AND c.op <> 'skip'
           AND json_extract(c.actor, '$.kind') IN ('user', 'agent', 'github')
           AND NOT (c.entityType = 'projects' AND c.op = 'update'
                    AND NOT EXISTS (SELECT 1 FROM json_each(c.diff) WHERE key NOT IN ('nextNumber', 'updatedAt')))
         GROUP BY 1, 2, 3, 4, 5, 6`,
        q.since,
        q.since,
      )
      .toArray();
    const merged = new Map<string, ActivityHour>();
    for (const r of rows) {
      // A change stamped visible on an issue that has since moved into a hidden project must not name that project.
      if (r.projectId !== null && hidden.has(r.projectId)) continue;
      if (hidden.size > 0 && changeView({ entityType: r.entityType, op: 'update', scopeBefore: r.scopeBefore === null ? null : (JSON.parse(r.scopeBefore) as string[]), scopeAfter: r.scopeAfter === null ? null : (JSON.parse(r.scopeAfter) as string[]) } as StampedChange, hidden) !== 'visible') continue;
      const key = `${r.hour}|${r.kind}|${r.projectId ?? ''}|${r.projectId === null ? 0 : 1}`;
      const prev = merged.get(key);
      if (prev) prev.count += Number(r.count);
      else merged.set(key, { hour: Number(r.hour), kind: r.kind, projectId: r.projectId, count: Number(r.count) });
    }
    const cmp = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1);
    const hours = [...merged.values()].sort((a, b) => a.hour - b.hour || cmp(a.kind, b.kind) || cmp(a.projectId, b.projectId));
    return { hours, latestSeq: this.currentSeq() };
  }

  private duplicateOf(mid: string, entityId: string | null): MutateResult {
    const seq = this.sql.exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM changes WHERE mid = ?', mid).one().seq ?? this.currentSeq();
    const firstInsert = this.sql.exec<{ entityId: string }>("SELECT entityId FROM changes WHERE mid = ? AND op = 'insert' ORDER BY seq LIMIT 1", mid).toArray()[0];
    return { ok: true, seq, changes: [], duplicate: true, entityId: entityId ?? firstInsert?.entityId ?? null };
  }

  /**
   * The workspace as `viewer` sees it (FM-131): every row of a project they can't see is left out, as is every relation
   * with a hidden end, issue alias whose old key is a hidden project's, and inbox marker of a hidden issue. Rows of
   * visible issues keep their `parentId` even when the parent is hidden. Inbox markers are the viewer's own; other
   * people's are never returned. `null` (system work, tests) is everything, with no markers.
   */
  snapshot(viewer: Viewer | null = null): Snapshot {
    if (this.isDeleting()) throw new Error(DELETED_MESSAGE);
    const id = this.getMeta('workspaceId');
    if (!id) throw new Error('Workspace not initialized');
    const rows = {} as Record<string, unknown[]>;
    for (const table of TABLE_NAMES) {
      const cursor = table === 'inboxReads' ? this.sql.exec('SELECT * FROM inboxReads WHERE userId = ?', viewer?.userId ?? '') : this.sql.exec(`SELECT * FROM ${table}`);
      rows[table] = cursor.toArray().map((r) => decodeRow(table, r as Record<string, unknown>));
    }
    const hidden = viewer === null ? NO_PROJECTS : this.hiddenFor(viewer);
    if (hidden.size > 0) {
      // Resolved over every row, so a comment finds its hidden issue's project before anything is left out.
      const look = projectLookup(MemoryStore.fromRows(rows as unknown as SnapshotRows));
      for (const table of TABLE_NAMES) {
        if (PROJECT_SCOPED.has(table)) rows[table] = rows[table].filter((r) => rowVisible(table, r as object, hidden, look));
      }
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      seq: this.currentSeq(),
      workspace: { id, name: this.getMeta('name')!, slug: this.getMeta('slug')! },
      rows: rows as unknown as SnapshotRows,
    };
  }

  /** Change rows after `seq`, with their stamps (callers inside the DO filter and strip them; tests read them). */
  changesSince(seq: number, limit = CATCHUP_LIMIT): StampedChange[] | null {
    const rows = this.sql.exec<ChangeRecord>('SELECT * FROM changes WHERE seq > ? ORDER BY seq LIMIT ?', seq, limit + 1).toArray();
    if (rows.length > limit) return null;
    return rows.map(toStamped);
  }

  currentSeq(): number {
    return this.sql.exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM changes').one().seq ?? 0;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (this.isDeleting()) return new Response(DELETED_MESSAGE, { status: 404 });
    if (url.pathname !== '/connect' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Not found', { status: 404 });
    }
    const attachment = parseSocketAttachment(request.headers.get('x-slate-attachment'));
    if (!attachment) return new Response('Invalid attachment', { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [`session:${attachment.sessionId}`]);
    // The Worker has just validated the session, so the socket starts checked unless the caller says otherwise
    // (and never "checked" in the future, which would skip rechecks).
    const now = Date.now();
    server.serializeAttachment({ ...attachment, checkedAt: Math.min(attachment.checkedAt ?? now, now) } satisfies SocketAttachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * FM-63: runs `task` after everything queued before it for this socket. A D1 call does not hold the input gate, so
   * without this a second message could be delivered, and applied, while the first still waits for its session lookup.
   * A task that throws rejects its own promise but not the chain: later work still runs. (Message tasks catch their
   * own errors, see messageFailed; a broadcast's lookup handles its own D1 errors.)
   */
  private enqueue<T>(ws: WebSocket, task: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(ws) ?? Promise.resolve()).then(task);
    this.chains.set(ws, run.catch(() => undefined));
    return run;
  }

  /**
   * FM-60: sends to one socket, now, unless earlier sends to it are held on its chain (hold), in which case this one
   * queues behind them. So a socket's frames keep seq order, and an ack never overtakes its own changes. Throws, like
   * `ws.send`, only when sending now to a socket that is closing.
   */
  private reply(ws: WebSocket, message: ServerMessage | string): void {
    const data = typeof message === 'string' ? message : JSON.stringify(message);
    if ((this.held.get(ws) ?? 0) > 0) this.hold(ws, data, false);
    else ws.send(data);
  }

  /**
   * FM-60: queues a send on the socket's chain, after its session recheck when `recheck` is set. It is dropped if the
   * socket is closed by then (a revoked session's socket is never sent a broadcast before the recheck that ends it).
   * Not awaited by the caller; `waitUntil` keeps the work alive.
   */
  private hold(ws: WebSocket, data: string, recheck: boolean): void {
    this.held.set(ws, (this.held.get(ws) ?? 0) + 1);
    const epoch = this.accessEpoch.get(ws) ?? 0;
    const task = async () => {
      try {
        if (recheck && !(await this.recheckSession(ws))) return;
        // FM-134: an access reset went out after this was built; the client refetches instead.
        if ((this.accessEpoch.get(ws) ?? 0) !== epoch) return;
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (ws.readyState !== WebSocket.OPEN || !attachment || attachment.closed) return;
        ws.send(data);
      } catch {
        // The socket is closing; it will catch up on its next hello.
      } finally {
        const left = (this.held.get(ws) ?? 1) - 1;
        if (left > 0) this.held.set(ws, left);
        else this.held.delete(ws);
      }
    };
    this.ctx.waitUntil(this.enqueue(ws, task));
  }

  /**
   * FM-59: confirms the socket's session row still exists and has not expired, at most once per SESSION_RECHECK_MS
   * (the attachment, which survives hibernation, remembers when). Fails closed: a missing or expired row, or a D1
   * error, closes the socket with 4401. Only called from the socket's chain, and it re-reads the attachment after
   * the lookup, so it never writes back a copy that something else has since changed. An attachment marked `closed` is
   * never trusted, and a socket closed while the lookup was out (its row may have been read before the delete) is not
   * revived (FM-63). Returns the attachment to carry on with (expiry slid, checkedAt advanced), or null when the socket
   * is closed. FM-134: a role read across the admin line resets the socket (and the person's older replicas) for access.
   */
  private async recheckSession(ws: WebSocket): Promise<SocketAttachment | null> {
    const before = ws.deserializeAttachment() as SocketAttachment | null;
    if (!before) {
      ws.close(1011, 'missing_attachment');
      return null;
    }
    if (before.closed) {
      endSocket(ws, 'session_ended');
      return null;
    }
    if (!sessionCheckDue(before, Date.now())) return before;
    try {
      // One read for both: the session row and the person's current membership here (FM-109).
      const row = await this.env.DB.prepare(
        'SELECT s.expiresAt, m.role FROM sessions s LEFT JOIN memberships m ON m.userId = s.userId AND m.workspaceId = ? WHERE s.id = ?',
      )
        .bind(this.getMeta('workspaceId') ?? '', before.sessionId)
        .first<{ expiresAt: number; role: Role | null }>();
      const now = Date.now();
      if (!row || row.expiresAt <= now) {
        endSocket(ws, 'session_ended');
        return null;
      }
      if (row.role === null) {
        endSocket(ws, 'removed', 4403);
        return null;
      }
      const current = (ws.deserializeAttachment() as SocketAttachment | null) ?? before;
      // A role refreshMember set while the lookup was out is newer than the one read: keep it (FM-109).
      // Closed meanwhile (closeSession): the row may have been read before it was deleted.
      if (current.closed || ws.readyState !== WebSocket.OPEN) return null;
      // Sessions slide in D1 while the expiry on the socket was fixed at connect.
      const refreshed = current.role !== before.role;
      // refreshMember already handled a role it set; otherwise the role read may cross the line.
      const crosses = !refreshed && seesEverything(viewerOf(before).role) !== seesEverything(row.role);
      const next: SocketAttachment = {
        ...current,
        checkedAt: now,
        role: refreshed ? current.role : row.role,
        sessionExpiresAt: Math.max(current.sessionExpiresAt, row.expiresAt),
        // Not ready yet: its hello is told to reset (FM-134), as refreshMember does.
        ...(crosses && !current.ready ? { accessReset: true } : {}),
      };
      ws.serializeAttachment(next);
      if (crosses) {
        this.noteAccessReset(next.actor.id, this.currentSeq());
        if (next.ready) this.resetForAccess(ws);
      }
      return next;
    } catch (e) {
      console.warn('Slate: could not confirm a socket’s session; closing it.', e);
      endSocket(ws, 'session_unverified');
      return null;
    }
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    return this.enqueue(ws, () => this.handleMessage(ws, raw).catch((e) => this.messageFailed(ws, raw, e)));
  }

  /**
   * FM-63: a message whose handling threw is logged, and the client is answered so it isn't left waiting: a mutation
   * gets the same `internal` reject `apply` gives (the client drops it and says so), anything else an error frame.
   * Nothing is sent to a socket that is no longer open.
   */
  private messageFailed(ws: WebSocket, raw: string | ArrayBuffer, e: unknown): void {
    console.error('Slate: socket message failed', e instanceof Error ? e.stack : String(e));
    if (ws.readyState !== WebSocket.OPEN) return;
    const message = parseClientMessage(raw);
    try {
      this.reply(
        ws,
        message?.t === 'mutate'
          ? { t: 'reject', mid: message.mid, code: 'internal', message: INTERNAL_MESSAGE }
          : { t: 'error', message: 'Something went wrong handling that message. Try again.' },
      );
    } catch {
      // The socket is closing.
    }
  }

  private async handleMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    // FM-63: a socket the server has closed (closeSession, a failed check) applies nothing, whatever is still delivered.
    if (ws.readyState !== WebSocket.OPEN) return;
    let attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment) {
      ws.close(1011, 'missing_attachment');
      return;
    }
    if (attachment.sessionExpiresAt <= Date.now()) {
      endSocket(ws, 'session_expired');
      return;
    }
    // Before anything is applied: a revoked session's socket must not mutate (nor, below, receive) anything.
    const epoch = this.accessEpoch.get(ws) ?? 0;
    attachment = await this.recheckSession(ws);
    // Checked again: the socket may have been closed while the lookup was out.
    if (!attachment || ws.readyState !== WebSocket.OPEN) return;
    const message = parseClientMessage(raw);
    // FM-134: the recheck reset the socket for access; the client says hello again after refetching.
    if (message?.t === 'hello' && (this.accessEpoch.get(ws) ?? 0) !== epoch) return;
    if (!message) {
      // FM-102: a mutate that fails validation but names its mid is rejected for that mid, so the client doesn't wait on it forever.
      const mid = malformedMutateMid(raw);
      this.reply(
        ws,
        mid === null
          ? { t: 'error', message: 'Malformed message.' }
          : { t: 'reject', mid, code: 'invalid', message: "That change was malformed and wasn't applied." },
      );
      return;
    }
    if (message.t === 'hello') {
      this.hello(ws, attachment, message.seq, message.schemaVersion);
      return;
    }
    if (!attachment.ready) {
      this.reply(ws, { t: 'reject', mid: message.mid, code: 'invalid', message: 'Send hello before mutations.' });
      return;
    }
    // Fail closed: the recheck above always sets a role, so a missing one can only mean something is wrong.
    const result = this.apply({ mid: message.mid, name: message.name, args: message.args }, attachment.actor, attachment.role ?? 'read', viewerOf(attachment), {});
    this.reply(
      ws,
      result.ok
        ? { t: 'ack', mid: message.mid, seq: result.seq }
        : { t: 'reject', mid: message.mid, code: result.code, message: result.message },
    );
    if (result.ok && !result.duplicate) await this.ensureAlarm();
  }

  /**
   * Hard-deletes what planPurge finds (issues trashed more than 30 days before `now` with everything that belongs to
   * them, and comments, relations and attachments removed more than 30 days ago from the other issues), and clears
   * parentId on surviving children of purged issues, in one transaction. Each removal is an `op: 'delete'` change by
   * the system (`trash.purge`), broadcast so open replicas drop the rows, and the removed rows' earlier history is
   * redacted (redactHistory). Then, outside the transaction, deletes the removed uploads' R2 objects (except files a
   * description or live comment still links to) and sweeps orphaned files (FM-39). R2 failures are logged and never undo
   * the database purge; the sweep deletes such a file on a later run, since its row is gone (FM-56). `now` is the
   * reference time only; change rows carry the real time. The only hard delete in Slate. Idempotent.
   */
  async purge(now: number = Date.now()): Promise<PurgeResult> {
    const workspaceId = this.isDeleting() ? null : this.getMeta('workspaceId');
    if (!workspaceId) return { purgedIssues: 0, removedRows: 0, changes: 0, fileKeysDeleted: 0, filesKept: 0, orphansDeleted: 0 };
    const at = Date.now();
    const { plan, changes } = this.ctx.storage.transactionSync(() => {
      const plan = planPurge(new SqliteTx(this.sql), now, this.frozenProjects());
      const tx = new RecordingTx(new SqliteTx(this.sql), at);
      for (const id of plan.orphanedChildIds) tx.update('issues', id, { parentId: null });
      const scopes = this.scopesBeforeRemoval(plan.removals); // FM-132: the deletes are stamped from the rows as they were
      for (const r of plan.removals) tx.remove(r.table, r.id);
      this.redactHistory(plan.removals); // before the purge's own rows are appended
      return { plan, changes: this.appendChanges(tx.changes, null, SYSTEM, 'trash.purge', at, scopes) };
    });
    if (changes.length > 0) this.broadcastChanges(changes, this.currentSeq());
    const fileKeysDeleted = await this.deleteFiles(plan.fileIds.map((id) => fileKey(workspaceId, id)));
    const orphansDeleted = await this.sweepOrphanFiles(workspaceId, now);
    return {
      purgedIssues: plan.issueIds.length,
      removedRows: plan.removals.length,
      changes: changes.length,
      fileKeysDeleted,
      filesKept: plan.keptFileIds.length,
      orphansDeleted,
    };
  }

  /**
   * A hard-deleted row's earlier change rows still hold its content (titles, descriptions, comment bodies) in their
   * diffs. They become `op: 'skip'` with an empty diff, keeping seq (catch-up stays contiguous, FM-21), entityType (so
   * privacy filtering by table still holds) and, except for inbox markers (whose id names a person), entityId. A replica
   * replaying them applies nothing; activity and the inbox leave them out.
   */
  private redactHistory(removals: { table: TableName; id: string }[]): void {
    for (const r of removals) {
      if (r.table === 'inboxReads') {
        this.sql.exec(`UPDATE changes SET op = 'skip', diff = '{}', entityId = '' WHERE entityType = ? AND entityId = ?`, r.table, r.id);
      } else {
        this.sql.exec(`UPDATE changes SET op = 'skip', diff = '{}' WHERE entityType = ? AND entityId = ?`, r.table, r.id);
      }
    }
  }

  /** The daily purge. A failed run is logged and the next one is still scheduled; the purge is idempotent. */
  async alarm(): Promise<void> {
    if (this.isDeleting()) return;
    try {
      await this.purge(Date.now());
    } catch (e) {
      console.error('Slate: trash purge failed', e instanceof Error ? e.stack : String(e));
    }
    await this.ctx.storage.setAlarm(Date.now() + PURGE_INTERVAL_MS);
  }

  /**
   * Schedules the daily purge if no alarm is set (a new workspace, or one created before the purge existed). Never
   * throws (FM-68): it runs after a mutation has committed and been acked or returned, so a storage error here is
   * logged, and the next mutation tries again.
   */
  private async ensureAlarm(): Promise<void> {
    try {
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + PURGE_INTERVAL_MS);
    } catch (e) {
      console.error('Slate: could not schedule the trash purge', e instanceof Error ? e.stack : String(e));
    }
  }

  /**
   * Deletes R2 keys in batches of 1000. Returns how many keys were in calls that succeeded (R2 doesn't say whether a
   * key existed). A failed batch is logged and skipped.
   */
  private async deleteFiles(keys: string[]): Promise<number> {
    let deleted = 0;
    for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
      const batch = keys.slice(i, i + R2_DELETE_BATCH);
      try {
        await this.env.FILES.delete(batch);
        deleted += batch.length;
      } catch (e) {
        console.error(`Slate: could not delete ${batch.length} file(s) from R2`, e instanceof Error ? e.stack : String(e));
      }
    }
    return deleted;
  }

  /**
   * FM-39: deletes files under this workspace's prefix uploaded more than a day before `now` that no attachment row
   * (live or removed, any letter case) names and no description or live comment links to.
   */
  private async sweepOrphanFiles(workspaceId: string, now: number): Promise<number> {
    const prefix = fileKey(workspaceId, '');
    const cutoff = now - ORPHAN_GRACE_MS;
    let swept = 0;
    try {
      let cursor: string | undefined;
      do {
        const page = await this.env.FILES.list({ prefix, cursor });
        // Read after the list returns, so an attachment.create that landed meanwhile keeps its file.
        const known = this.fileIdsInUse();
        const orphans = page.objects
          .filter((o) => o.uploaded.getTime() < cutoff && !known.has(o.key.slice(prefix.length).toLowerCase()))
          .map((o) => o.key);
        swept += await this.deleteFiles(orphans);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    } catch (e) {
      console.error('Slate: orphan file sweep failed', e instanceof Error ? e.stack : String(e));
    }
    return swept;
  }

  /** Lowercase ids of every attachment row, plus every file an issue, project or milestone description or a live comment links to. */
  private fileIdsInUse(): Set<string> {
    const ids = linkedFileIds(
      this.sql
        .exec<{ text: string }>(
          `SELECT description AS text FROM issues WHERE instr(description, '/files/') > 0
           UNION ALL SELECT description FROM projects WHERE instr(description, '/files/') > 0
           UNION ALL SELECT description FROM milestones WHERE instr(description, '/files/') > 0
           UNION ALL SELECT body FROM comments WHERE deletedAt IS NULL AND instr(body, '/files/') > 0`,
        )
        .toArray()
        .map((r) => r.text),
    );
    for (const { id } of this.sql.exec<{ id: string }>('SELECT lower(id) AS id FROM attachments')) ids.add(id);
    return ids;
  }

  /**
   * SLATE-93 (FM-138): whether `viewer` may read upload `fileId`. Hidden wins: false when a hidden project's attachment
   * row names the file (by id or url) or a hidden project's text (issue, milestone or project description, comment body)
   * links to it, even if an open issue links it too. Cost scales with the hidden projects' rows, not the workspace.
   */
  fileVisible(fileId: string, viewer: Viewer): boolean {
    const hidden = [...this.hiddenFor(viewer)];
    if (hidden.length === 0) return true;
    const needle = `/files/${fileId.toLowerCase()}`;
    const marks = hidden.map(() => '?').join(',');
    const hit = (query: string, needles = 1) => this.sql.exec(query, ...hidden, ...Array<string>(needles).fill(needle)).toArray().length > 0;
    return !(
      hit(`SELECT 1 FROM issues WHERE projectId IN (${marks}) AND instr(lower(description), ?) > 0 LIMIT 1`) ||
      hit(`SELECT 1 FROM comments c JOIN issues i ON i.id = c.issueId WHERE i.projectId IN (${marks}) AND instr(lower(c.body), ?) > 0 LIMIT 1`) ||
      hit(`SELECT 1 FROM milestones WHERE projectId IN (${marks}) AND instr(lower(description), ?) > 0 LIMIT 1`) ||
      hit(`SELECT 1 FROM projects WHERE id IN (${marks}) AND instr(lower(description), ?) > 0 LIMIT 1`) ||
      hit(`SELECT 1 FROM attachments a JOIN issues i ON i.id = a.issueId WHERE i.projectId IN (${marks}) AND (instr(lower(a.url), ?) > 0 OR '/files/' || lower(a.id) = ?) LIMIT 1`, 2)
    );
  }

  /** The projects `viewer` can't see, read from SQL (empty for admins and the owner, and while nothing is restricted). */
  private hiddenFor(viewer: Viewer): ReadonlySet<string> {
    return this.hiddenFrom(this.restrictions(), viewer);
  }

  /**
   * Restricted projects: live ones, and ones moved out of the workspace while restricted (meta `gone:<id>`, holding who
   * could see them then), so their deletes, redacted history and key tombstones stay hidden. Null when there are none.
   */
  private restrictions(): Restrictions | null {
    const liveIds = this.sql.exec<{ id: string }>("SELECT id FROM projects WHERE visibility = 'restricted'").toArray().map((r) => r.id);
    const gone = this.sql
      .exec<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key LIKE 'gone:%'")
      .toArray()
      .map((r) => ({ id: r.key.slice('gone:'.length), members: JSON.parse(r.value) as string[] }));
    return liveIds.length === 0 && gone.length === 0 ? null : { live: liveIds, gone };
  }

  private hiddenFrom(restrictions: Restrictions | null, viewer: Viewer): ReadonlySet<string> {
    if (restrictions === null || seesEverything(viewer.role)) return NO_PROJECTS;
    const memberships = this.sql
      .exec<{ projectId: string; userId: string; deletedAt: number | null }>('SELECT projectId, userId, deletedAt FROM projectMembers WHERE userId = ?', viewer.userId)
      .toArray();
    const hidden = new Set(hiddenProjects(restrictions.live.map((id) => ({ id, visibility: 'restricted' as const })), memberships, viewer));
    for (const g of restrictions.gone) if (!g.members.includes(viewer.userId)) hidden.add(g.id);
    return hidden;
  }

  /** Replicas of `userId` older than `seq` refetch rather than catch up (FM-134). Never lowers a recorded seq. */
  private noteAccessReset(userId: string, seq: number): void {
    this.sql.exec('INSERT INTO accessResets (userId, seq) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET seq = MAX(seq, excluded.seq)', userId, seq);
  }

  /** Tells one socket to refetch for access (FM-134); sends already held for it are dropped. Never throws. */
  private resetForAccess(ws: WebSocket): void {
    this.accessEpoch.set(ws, (this.accessEpoch.get(ws) ?? 0) + 1);
    try {
      this.reply(ws, ACCESS_RESET);
    } catch {
      // The socket is closing; its next hello resets (accessResets).
    }
  }

  /**
   * After a committed batch, in its transaction: replicas of everyone whose view it changes (`accessAffected`) reset
   * when they say hello from before it. A visibility change affects every current member of the mirror whose role is
   * member (admins and the owner always see the project).
   */
  private recordAccessResets(changes: StampedChange[]): void {
    if (changes.length === 0) return;
    const seq = changes[changes.length - 1].seq;
    const { everyMember, users, roleChanges } = accessAffected(changes);
    if (everyMember) {
      this.sql.exec(
        `INSERT INTO accessResets (userId, seq) SELECT id, ? FROM members WHERE removedAt IS NULL AND role = 'member'
         ON CONFLICT(userId) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
        seq,
      );
    }
    for (const userId of new Set([...users, ...roleChanges])) this.noteAccessReset(userId, seq);
  }

  /** Each removal's project(s), read before anything is removed, for stamping its delete (FM-132). */
  private scopesBeforeRemoval(removals: { table: TableName; id: string }[]): Map<string, string[]> {
    const store = new SqliteTx(this.sql);
    const look = projectLookup(store);
    const scopes = new Map<string, string[]>();
    for (const r of removals) {
      const row = store.get(r.table, r.id);
      if (row) scopes.set(scopeKey(r.table, r.id), projectsOf(r.table, row, look));
    }
    return scopes;
  }

  /** Projects being moved out of this workspace (meta `freeze:<projectId>`), whose rows no mutation may touch (FM-118). */
  private frozenProjects(): Set<string> {
    return new Set(this.sql.exec<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'freeze:%'").toArray().map((r) => r.key.slice('freeze:'.length)));
  }

  /**
   * SLATE-93 (FM-139): who could see `projectId` here besides admins and the owner: null when it is open (or not here),
   * else the user ids of its live `projectMembers` rows. Recorded as the move's `sourceAccess`.
   */
  accessOf(projectId: string): string[] | null {
    const tx = new SqliteTx(this.sql);
    const project = tx.get('projects', projectId);
    if (!project || project.visibility !== 'restricted') return null;
    return live(tx.find('projectMembers', { projectId })).map((m) => m.userId);
  }

  /**
   * SLATE-93 (FM-139): whether `viewer` (a member here, with their D1 role) may see `projectId` here. A project that isn't
   * here is not hidden (it may have moved on, and that workspace's own forwarding decides); one that moved on while
   * restricted stays hidden from the people who couldn't see it (`gone:<id>`).
   */
  canSee(projectId: string, viewer: Viewer): boolean {
    return !this.hiddenFor(viewer).has(projectId);
  }

  /**
   * True when `key` belongs to a live project here: a project's current key, or a live alias of a project whose row is
   * still here. A tombstone alias left by a project that moved out (its row is gone) does not count (FM-139).
   */
  keyIsLive(key: string): boolean {
    const tx = new SqliteTx(this.sql);
    const k = key.trim().toUpperCase();
    const alive = (id: string) => {
      const p = tx.get('projects', id);
      return !!p && p.deletedAt === null;
    };
    if (tx.find('projects', { key: k }).some((p) => p.deletedAt === null)) return true;
    return tx.find('keyAliases', { alias: k }).some((a) => a.deletedAt === null && alive(a.projectId));
  }

  /**
   * The counts the move dialog shows, or null when the project isn't here. Read-only. `targetMemberIds` (every current
   * member of the chosen target) gives `accessLost`; without it, 0.
   */
  movePreview(projectId: string, targetMemberIds: string[] | null = null): MovePreview | null {
    const tx = new SqliteTx(this.sql);
    const project = tx.get('projects', projectId);
    if (!project || project.deletedAt !== null) return null;
    const plan = planExport(tx, projectId);
    const { rows } = plan;
    const inside = new Set(rows.issues.map((i) => i.id));
    const own = new Set([...rows.statuses, ...rows.labels, ...rows.milestones].map((r) => r.id));
    const namesProject = (filters: object) => Object.values(filters).some((ids) => Array.isArray(ids) && ids.some((id) => typeof id === 'string' && own.has(id)));
    const files = new Set(plan.fileIds.map((id) => id.toLowerCase()));
    const outsideTexts = [
      ...tx.find('issues').filter((i) => !inside.has(i.id)).map((i) => i.description),
      ...live(tx.find('comments')).filter((c) => !inside.has(c.issueId)).map((c) => c.body),
      ...tx.find('projects').filter((p) => p.id !== projectId).map((p) => p.description),
      ...tx.find('milestones').filter((m) => m.projectId !== projectId).map((m) => m.description),
    ];
    const liveIssue = (id: string) => tx.get('issues', id)?.deletedAt === null;
    return {
      name: project.name,
      key: project.key,
      counts: {
        issues: rows.issues.length,
        comments: live(rows.comments).length,
        attachments: live(rows.attachments).length,
        milestones: live(rows.milestones).length,
        labels: live(rows.labels).length + live(plan.workspaceLabels).length,
        views: live(rows.views).length,
      },
      cut: {
        relations: live(plan.cutRelationIds.map((id) => tx.get('relations', id)!)).length,
        subIssues:
          plan.outsideChildIds.filter(liveIssue).length +
          tx.find('issues', { projectId }).filter((i) => i.deletedAt === null && i.parentId !== null && !inside.has(i.parentId)).length,
        workspaceViews: live(tx.find('views', { projectId: null })).filter((v) => namesProject(v.query.filters)).length,
      },
      outsideLinks: outsideTexts.reduce((n, text) => n + [...linkedFileIds([text])].filter((id) => files.has(id)).length, 0),
      accessLost: targetMemberIds === null ? 0 : (this.accessOf(projectId) ?? []).filter((id) => !targetMemberIds.includes(id)).length,
    };
  }

  /**
   * Step 2 of a move (FM-117, FM-118): freezes the project for `moveId` and builds its bundle in one transaction, then
   * stages the bundle in R2. Repeatable for the same move (a resumed move re-exports); a project frozen by another
   * move is a conflict.
   */
  async exportProject(projectId: string, moveId: string, fromSlug: string): Promise<ExportResult> {
    const workspaceId = this.getMeta('workspaceId');
    if (!workspaceId) return { ok: false, code: 'not_found', message: 'That project is not in this workspace.' };
    const out = this.ctx.storage.transactionSync((): { ok: true; bundle: ProjectBundle } | Extract<ExportResult, { ok: false }> => {
      const frozenBy = this.getMeta(`freeze:${projectId}`);
      if (frozenBy !== null && frozenBy !== moveId) return { ok: false, code: 'conflict', message: FROZEN_MESSAGE };
      const tx = new SqliteTx(this.sql);
      const project = tx.get('projects', projectId);
      if (!project || project.deletedAt !== null) return { ok: false, code: 'not_found', message: 'That project is not in this workspace.' };
      this.setMeta(`freeze:${projectId}`, moveId);
      const { cutRelationIds: _cut, outsideChildIds: _children, ...plan } = planExport(tx, projectId);
      return { ok: true, bundle: { ...plan, moveId, fromWorkspaceId: workspaceId, fromSlug, changes: this.changesOf(plan.rows) } };
    });
    if (!out.ok) return out;
    await this.env.FILES.put(bundleKey(moveId), JSON.stringify(out.bundle), { httpMetadata: { contentType: 'application/json' } });
    const project = out.bundle.rows.projects[0];
    const access = project.visibility === 'restricted' ? live(out.bundle.rows.projectMembers).map((m) => m.userId) : null;
    return { ok: true, fileIds: out.bundle.fileIds, keys: out.bundle.keys, access };
  }

  /** Every change row of the exported entities, redacted ones left out, in seq order. */
  private changesOf(rows: ProjectBundle['rows']): Change[] {
    const all: Change[] = [];
    for (const table of MOVED_TABLES) {
      const ids = rows[table].map((r) => r.id);
      if (ids.length === 0) continue;
      const found = this.sql
        .exec<ChangeRecord>("SELECT * FROM changes WHERE op <> 'skip' AND entityType = ? AND entityId IN (SELECT value FROM json_each(?))", table, JSON.stringify(ids))
        .toArray();
      for (const r of found) all.push(toChange(r));
    }
    return all.sort((a, b) => a.seq - b.seq);
  }

  /** Which of `ids` (any letter case) an attachment row here already has: a move in must not take over their files. */
  attachmentIdsTaken(ids: string[]): string[] {
    return this.sql
      .exec<{ id: string }>('SELECT lower(id) AS id FROM attachments WHERE lower(id) IN (SELECT lower(value) FROM json_each(?))', JSON.stringify(ids))
      .toArray()
      .map((r) => r.id);
  }

  /** Lifts the freeze, but only one `moveId` set: a rolled-back move never thaws another move's project. */
  unfreeze(projectId: string, moveId: string): void {
    this.sql.exec('DELETE FROM meta WHERE key = ? AND value = ?', `freeze:${projectId}`, moveId);
  }

  /**
   * Step 4 (FM-117): imports the bundle of `moveId` in one transaction, keyed by the move, so a repeat returns the
   * first result and writes nothing. Ids, numbers and the change log's `ts`, `actor` and `mutation` are kept; upload
   * links are pointed at this workspace (`toSlug`); workspace labels and issue types are reused by name or copied. A
   * key this workspace already uses (as a key, an old key or a tombstone of another project) is a conflict with
   * nothing written. Afterwards every open replica is told to refetch (`reset`, reason `import`), and so is any that
   * says hello from before the import. SLATE-93 (FM-139): the project keeps its visibility (open when the bundle predates
   * it), and only the `projectMembers` rows (and their history) of `targetMemberIds` (the target's current members whose
   * role is member, from D1) are kept, so a moved project is never more open than it was.
   */
  async importProject(moveId: string, toSlug: string, targetMemberIds: string[]): Promise<ImportResult> {
    if (this.isDeleting()) return { ok: false, code: 'not_found', message: DELETED_MESSAGE };
    // A missing list would silently drop every access row (or throw mid-import): refuse it up front.
    if (!Array.isArray(targetMemberIds)) return { ok: false, code: 'not_found', message: 'The target workspace\'s members are missing.' };
    const done = this.storedImport(moveId);
    if (done) return done;
    const targetId = this.getMeta('workspaceId');
    if (!targetId) return { ok: false, code: 'not_found', message: 'The target workspace is not set up.' };
    const object = await this.env.FILES.get(bundleKey(moveId));
    if (!object) return this.storedImport(moveId) ?? { ok: false, code: 'not_found', message: "The move's export is missing." };
    const exported = (await object.json()) as ProjectBundle;
    const keep = new Set(targetMemberIds);
    const members = exported.rows.projectMembers ?? [];
    const dropped = new Set(members.filter((m) => !keep.has(m.userId)).map((m) => m.id));
    const bundle: ProjectBundle = {
      ...exported,
      rows: { ...exported.rows, projectMembers: members.filter((m) => !dropped.has(m.id)) },
      changes: exported.changes.filter((c) => !(c.entityType === 'projectMembers' && dropped.has(c.entityId))),
    };
    let fresh = false;
    let result: ImportResult;
    try {
      result = this.ctx.storage.transactionSync((): ImportResult => {
        // Checked again: another import of this move may have finished while the bundle was read.
        const stored = this.storedImport(moveId);
        if (stored) return stored;
        const base = new SqliteTx(this.sql);
        const name = this.getMeta('name') ?? 'This workspace';
        for (const key of bundle.keys) if (keyConflict(base, key, bundle.projectId)) return { ok: false, code: 'conflict', message: `${name} already uses the key ${key}.` };
        for (const alias of bundle.rows.issueAliases) {
          if (base.find('issueAliases', { legacyId: alias.legacyId }).some((a) => a.id !== alias.id)) return { ok: false, code: 'conflict', message: `${name} already uses the issue id ${alias.legacyId}.` };
        }
        const now = Date.now();
        // Moving back home: the tombstones this project left here when it moved out are retired.
        const tx = new RecordingTx(base, now);
        for (const tombstone of live(base.find('keyAliases', { projectId: bundle.projectId }))) tx.update('keyAliases', tombstone.id, { deletedAt: now });
        const labelMap = remapWorkspaceLabels(bundle.workspaceLabels, base.find('labels', { projectId: null }));
        for (const label of bundle.workspaceLabels) if (labelMap.get(label.id) === label.id && !base.get('labels', label.id)) tx.insert('labels', label);
        const typeMap = remapIssueTypes(bundle.issueTypes, base.find('issueTypes'));
        for (const type of bundle.issueTypes) if (typeMap.get(type.id) === type.id && !base.get('issueTypes', type.id)) tx.insert('issueTypes', type);
        this.appendChanges(tx.changes, null, SYSTEM, 'project.moveIn', now);

        const files = new Set(bundle.fileIds);
        const rewrite = (text: string) => rewriteUploads(text, bundle.fromSlug, toSlug, files);
        for (const table of MOVED_TABLES) {
          for (const row of bundle.rows[table]) base.insert(table, relocate(table, row as unknown as Record<string, unknown>, { rewrite, labelMap, typeMap, targetId }) as never);
        }
        // Back home: the project is a live one again, judged by its own visibility.
        this.sql.exec('DELETE FROM meta WHERE key = ?', `gone:${bundle.projectId}`);
        // FM-132: the imported history is stamped from the imported rows (both sides, as the v8 backfill does).
        const look = projectLookup(base);
        for (const c of bundle.changes) {
          const row = base.get(c.entityType, c.entityId);
          const scope = row ? JSON.stringify(projectsOf(c.entityType, row, look)) : null;
          this.sql.exec(
            'INSERT INTO changes (ts, mid, actor, mutation, entityType, entityId, op, diff, scopeBefore, scopeAfter) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)',
            c.ts, JSON.stringify(c.actor), c.mutation, c.entityType, c.entityId, c.op, JSON.stringify(rewriteDeep(c.diff, rewrite, labelMap, typeMap)), scope, scope,
          );
        }
        const seq = this.currentSeq();
        this.setMeta('resetBelow', String(seq));
        const ok: ImportResult = { ok: true, seq };
        this.setMeta(`import:${moveId}`, JSON.stringify(ok));
        fresh = true;
        return ok;
      });
    } catch (e) {
      if (e instanceof Error && /UNIQUE constraint failed/.test(e.message)) {
        console.error('Slate: a project import conflicted', e.message);
        return { ok: false, code: 'conflict', message: 'Something in that project conflicts with this workspace. Nothing was moved.' };
      }
      throw e;
    }
    if (fresh) this.sendToReady({ t: 'reset', reason: 'import' });
    return result;
  }

  /** The recorded outcome of `moveId`'s import here, if any. */
  private storedImport(moveId: string): ImportResult | null {
    const stored = this.getMeta(`import:${moveId}`);
    return stored ? (JSON.parse(stored) as ImportResult) : null;
  }

  /**
   * FM-117: the arbiter for a rollback. Either the import of `moveId` already committed here (`imported`: the move can
   * only go forward), or it is marked stopped in the same transaction, so a late import of it is refused and the move
   * can be rolled back safely (`stopped`).
   */
  abandonImport(moveId: string): 'imported' | 'stopped' {
    // A wiped workspace imported nothing (it had no project when it was marked) and keeps nothing.
    if (this.isWiped()) return 'stopped';
    return this.ctx.storage.transactionSync(() => {
      const stored = this.storedImport(moveId);
      if (stored) return stored.ok ? 'imported' : 'stopped';
      this.setMeta(`import:${moveId}`, JSON.stringify({ ok: false, code: 'conflict', message: 'This move was stopped.' } satisfies ImportResult));
      return 'stopped';
    });
  }

  /**
   * Step 5 (FM-117): after the target confirmed its import, hard-deletes the moved project here in one transaction:
   * outside sub-issues are detached, every exported row, the cut relations and the issues' inbox markers are removed
   * (`op: 'delete'` by the system, `project.moveOut`), their earlier history is redacted as the purge does, one
   * tombstone key alias per key keeps the old keys reserved, and the freeze is lifted. Then the deletes are broadcast,
   * so open tabs drop the project. The second sanctioned hard delete, DO-level only. Idempotent: with the project
   * already gone, it writes nothing.
   */
  async finishMoveOut(projectId: string, moveId: string): Promise<{ removedRows: number }> {
    const at = Date.now();
    const { changes, removedRows } = this.ctx.storage.transactionSync(() => {
      const base = new SqliteTx(this.sql);
      if (!base.get('projects', projectId)) {
        this.unfreeze(projectId, moveId);
        return { changes: [] as StampedChange[], removedRows: 0 };
      }
      // Only the move that froze the project may delete it; anything else is a bug to look at, not to act on.
      const frozenBy = this.getMeta(`freeze:${projectId}`);
      if (frozenBy !== moveId) throw new Error(`Move ${moveId} can't finish: the project is frozen by ${frozenBy ?? 'nothing'}.`);
      const plan = planExport(base, projectId);
      const tx = new RecordingTx(base, at);
      for (const id of plan.outsideChildIds) tx.update('issues', id, { parentId: null });
      const removals: { table: TableName; id: string }[] = plan.rows.issues.flatMap((i) => base.find('inboxReads', { issueId: i.id }).map((r) => ({ table: 'inboxReads' as const, id: r.id })));
      for (const id of plan.cutRelationIds) removals.push({ table: 'relations', id });
      for (const table of REMOVE_ORDER) for (const row of plan.rows[table]) removals.push({ table, id: row.id });
      // FM-132: the deletes are stamped from the rows as they were. A restricted project stays hidden after it is gone
      // from the people who couldn't see it (its deletes, its earlier history, its key's tombstones): `gone:<id>` keeps
      // who could.
      const scopes = this.scopesBeforeRemoval(removals);
      if (base.get('projects', projectId)!.visibility === 'restricted') {
        const allowed = live(base.find('projectMembers', { projectId })).map((m) => m.userId);
        this.setMeta(`gone:${projectId}`, JSON.stringify(allowed));
      }
      for (const r of removals) tx.remove(r.table, r.id);
      this.redactHistory(removals); // before the move's own rows are appended
      for (const alias of plan.keys) tx.insert('keyAliases', { id: newId(), alias, projectId, createdAt: at, updatedAt: at, deletedAt: null });
      const appended = this.appendChanges(tx.changes, null, SYSTEM, 'project.moveOut', at, scopes);
      this.sql.exec('DELETE FROM meta WHERE key = ?', `freeze:${projectId}`);
      return { changes: appended, removedRows: removals.length };
    });
    if (changes.length > 0) this.broadcastChanges(changes, this.currentSeq());
    return { removedRows };
  }

  /** Sends one frame to every ready, open socket. Never throws; a socket that fails catches up on its next hello. */
  private sendToReady(message: ServerMessage): void {
    const frame = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (ws.readyState === WebSocket.OPEN && attachment?.ready && !attachment.closed) ws.send(frame);
      } catch (e) {
        console.warn('Slate: could not send a frame to a socket', e);
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Reserved close codes (1005/1006) cannot be echoed; the socket is already gone.
    }
  }

  /**
   * FM-121: step 1 of deleting the workspace. In one transaction: counts every project row (archived and deleted ones
   * included) and, if there are none, marks the workspace deleting. From then on every mutation, import and init is
   * refused, so nothing can land between this check and the wipe. Marking twice is fine (a repeated delete finishes the job).
   * Every socket is closed with 4403 `deleted` once marked.
   */
  beginDelete(): { ok: true } | { ok: false; projects: number } {
    const result = this.ctx.storage.transactionSync((): { ok: true } | { ok: false; projects: number } => {
      if (this.isDeleting()) return { ok: true };
      const projects = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM projects').one().n;
      if (projects > 0) return { ok: false, projects };
      this.setMeta('deleting', '1');
      return { ok: true };
    });
    if (result.ok) for (const ws of this.ctx.getWebSockets()) endSocket(ws, 'deleted', 4403);
    return result;
  }

  /**
   * FM-121: a delete that found a move opened between its check and the mark gives up: the mark is lifted and the
   * workspace takes writes again. Returns false, changing nothing, once the storage is wiped (that delete only goes forward).
   */
  cancelDelete(): boolean {
    if (this.isWiped()) return false;
    this.sql.exec("DELETE FROM meta WHERE key = 'deleting'");
    return true;
  }

  /**
   * FM-121: step 3 of deleting the workspace: no alarm, no storage, then the tombstone, so nothing (a snapshot, a
   * socket, a member sync while D1 still lists the workspace) seeds it again. Repeatable.
   */
  async wipe(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.ctx.storage.kv.put(TOMBSTONE, 1);
  }

  /** Marked deleting (`beginDelete`), or already wiped. */
  isDeleting(): boolean {
    return this.isWiped() || this.getMeta('deleting') !== null;
  }

  private isWiped(): boolean {
    return this.ctx.storage.kv.get(TOMBSTONE) !== undefined;
  }

  closeSession(sessionId: string): void {
    for (const ws of this.ctx.getWebSockets(`session:${sessionId}`)) endSocket(ws, 'signed_out');
  }

  private hello(ws: WebSocket, attachment: SocketAttachment, seq: number, schemaVersion: number): void {
    if (schemaVersion !== SCHEMA_VERSION) return this.reply(ws, { t: 'reset', reason: 'schema' });
    const current = this.currentSeq();
    if (seq > current) return this.reply(ws, { t: 'reset', reason: 'ahead' });
    // FM-118: a replica from before a project moved in refetches; replaying the import's history is not a way to build it.
    if (seq < Number(this.getMeta('resetBelow') ?? 0)) return this.reply(ws, { t: 'reset', reason: 'import' });
    // FM-134: the person's role crossed the admin line before this hello; the replica refetches (once: the flag clears).
    if (attachment.accessReset) {
      const { accessReset: _done, ...rest } = attachment;
      ws.serializeAttachment(rest satisfies SocketAttachment);
      return this.reply(ws, ACCESS_RESET);
    }
    // FM-134: a replica from before an access change of this person's refetches; catch-up never replays across one.
    const viewer = viewerOf(attachment);
    const resetAt = this.sql.exec<{ seq: number }>('SELECT seq FROM accessResets WHERE userId = ?', viewer.userId).toArray()[0]?.seq;
    if (resetAt !== undefined && seq < resetAt) return this.reply(ws, ACCESS_RESET);
    const changes = this.changesSince(seq);
    if (changes === null) return this.reply(ws, { t: 'reset', reason: 'too_far_behind' });
    // FM-132, FM-133: hidden projects' changes go as placeholders; an issue that crossed the viewer's boundary resets.
    const hidden = this.hiddenFor(viewer);
    if (hasTransition(changes, hidden)) return this.reply(ws, ACCESS_RESET);
    if (changes.length > 0) this.reply(ws, { t: 'changes', changes: forViewer(attachment.actor, changes, hidden), seq: current });
    ws.serializeAttachment({ ...attachment, ready: true } satisfies SocketAttachment);
    this.reply(ws, { t: 'ready', seq: current });
  }

  /**
   * FM-101: runs after a change has committed, so it never throws and never decides the mutation's result. A socket whose
   * turn fails is logged and closed with 4000 (it reconnects and catches up from its seq, FM-21) while the others still
   * get the frame; a failure building the shared frame closes every ready socket the same way. If `getWebSockets()`
   * itself throws there is nothing to close (accepted: the sockets catch up on their next message or reconnect). A
   * socket that is already closing is skipped: it gets no frame, no log and no second close.
   *
   * SLATE-93: one shared frame goes to every socket whose viewer sees every project (all of them while nothing is
   * restricted), unless the batch holds inbox markers. A restricted viewer gets their own frame with hidden projects'
   * changes as placeholders (FM-132), computed once per person, or `reset` (`access`) instead when the batch holds a
   * transition for them (FM-133) or changes their access (FM-134).
   */
  private broadcastChanges(changes: StampedChange[], seq: number): void {
    let sockets: WebSocket[] = [];
    let shared: string | null;
    let restrictions: Restrictions | null;
    let affected: ReturnType<typeof accessAffected>;
    try {
      sockets = this.ctx.getWebSockets();
      shared = hasPrivate(changes) ? null : JSON.stringify({ t: 'changes', changes: changes.map(strip), seq } satisfies ServerMessage);
      restrictions = this.restrictions();
      affected = accessAffected(changes);
    } catch (e) {
      console.error('Slate: broadcast failed after commit', e instanceof Error ? e.stack : String(e));
      for (const ws of sockets) this.closeAfterBroadcastFailure(ws, true);
      return;
    }
    const views = new Map<string, string>();
    const resetFrame = JSON.stringify(ACCESS_RESET);
    /** The frame for a person who doesn't see every project (`role` member), or null to reset them. */
    const restrictedView = (viewer: Viewer, actor: Actor): string | null => {
      if (affected.everyMember || affected.users.has(viewer.userId)) return null;
      const cached = views.get(viewer.userId);
      if (cached !== undefined) return cached;
      const hidden = this.hiddenFrom(restrictions, viewer);
      const data = hasTransition(changes, hidden)
        ? resetFrame
        : hidden.size === 0 && shared !== null
          ? shared
          : JSON.stringify({ t: 'changes', changes: forViewer(actor, changes, hidden), seq } satisfies ServerMessage);
      views.set(viewer.userId, data);
      return data === resetFrame ? null : data;
    };
    for (const ws of sockets) {
      try {
        if (ws.readyState !== WebSocket.OPEN) continue;
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (!attachment?.ready || attachment.closed) continue;
        if (attachment.sessionExpiresAt <= Date.now()) {
          endSocket(ws, 'session_expired');
          continue;
        }
        const viewer = viewerOf(attachment);
        let data: string;
        if (seesEverything(viewer.role)) data = shared ?? JSON.stringify({ t: 'changes', changes: forViewer(attachment.actor, changes), seq } satisfies ServerMessage);
        else {
          const view = restrictedView(viewer, attachment.actor);
          if (view === null) {
            // Sends already held for this socket were built for its old view: dropped (FM-134). The reset itself goes
            // the way a frame would, after a due session check.
            this.accessEpoch.set(ws, (this.accessEpoch.get(ws) ?? 0) + 1);
            data = resetFrame;
          } else data = view;
        }
        // FM-60: a socket due a check is sent this broadcast only after its lookup, on its chain (not awaited here: the
        // other sockets get it at once). A message arriving meanwhile waits for the result instead of trusting a window
        // nobody has confirmed, and a burst of broadcasts costs one lookup (the rest find it fresh). While such a send is
        // held, later ones to that socket queue behind it, so its frames stay in seq order.
        const due = sessionCheckDue(attachment, Date.now());
        if (due || (this.held.get(ws) ?? 0) > 0) {
          this.hold(ws, data, due);
          continue;
        }
        ws.send(data);
      } catch (e) {
        console.error('Slate: broadcast to a socket failed', e instanceof Error ? e.stack : String(e));
        this.closeAfterBroadcastFailure(ws, false);
      }
    }
  }

  /** Closes a socket that missed a broadcast with 4000, so its client reconnects and catches up. Never throws. */
  private closeAfterBroadcastFailure(ws: WebSocket, onlyIfReady: boolean): void {
    try {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (onlyIfReady) {
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (!attachment?.ready || attachment.closed) return;
      }
      ws.close(4000, 'broadcast_failed');
    } catch {
      // Already closing or gone; nothing more to do.
    }
  }

  /**
   * Appends one committed batch's change rows, each stamped (FM-132) with the project(s) its entity belongs to after the
   * batch (`scopeAfter`) and before this change (`scopeBefore`: the row with the diff's before-values, which differs only
   * when a project id changed). An insert's two sides are equal. A delete's come from `removed` (`scopesBeforeRemoval`,
   * read before the rows went); without one it stays unstamped, which fails closed. Then records the access resets
   * the batch implies (FM-134). Every writer of change rows comes through here, except the import, which stamps its own.
   */
  private appendChanges(
    changes: EntityChange[],
    mid: string | null,
    actor: Actor,
    mutation: string,
    ts: number,
    removed: ReadonlyMap<string, string[]> = new Map(),
  ): StampedChange[] {
    const actorJson = JSON.stringify(actor);
    const store = new SqliteTx(this.sql);
    const look = projectLookup(store);
    const stamped = changes.map((c): StampedChange => {
      const [scopeBefore, scopeAfter] = this.scopeOf(c, store, look, removed);
      const { seq } = this.sql
        .exec<{ seq: number }>(
          'INSERT INTO changes (ts, mid, actor, mutation, entityType, entityId, op, diff, scopeBefore, scopeAfter) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq',
          ts, mid, actorJson, mutation, c.entityType, c.entityId, c.op, JSON.stringify(c.diff),
          scopeBefore === null ? null : JSON.stringify(scopeBefore), scopeAfter === null ? null : JSON.stringify(scopeAfter),
        )
        .one();
      return { ...c, seq, ts, mid, actor, mutation, scopeBefore, scopeAfter };
    });
    this.recordAccessResets(stamped);
    return stamped;
  }

  private scopeOf(c: EntityChange, store: SqliteTx, look: ProjectLookup, removed: ReadonlyMap<string, string[]>): [string[] | null, string[] | null] {
    if (c.op === 'delete' || c.op === 'skip') {
      const scope = removed.get(scopeKey(c.entityType, c.entityId)) ?? null;
      return [scope, scope];
    }
    const row = store.get(c.entityType, c.entityId) as Record<string, unknown> | undefined;
    if (!row) return [null, null];
    const after = projectsOf(c.entityType, row, look);
    if (c.op === 'insert') return [after, after];
    const prior: Record<string, unknown> = { ...row };
    for (const [field, [before]] of Object.entries(c.diff)) prior[field] = before;
    return [projectsOf(c.entityType, prior, look), after];
  }

  private getMeta(key: string): string | null {
    return this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
}
