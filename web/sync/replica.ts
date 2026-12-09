import { describeChange } from '../../shared/activity';
import { newId } from '../../shared/ids';
import { MemoryStore, applyChange } from '../../shared/memory-store';
import { runMutation } from '../../shared/mutators';
import { TABLE_NAMES, type SnapshotRows, type WorkspaceInfo } from '../../shared/schema';
import type { Actor, Change } from '../../shared/tx';

export interface PendingMutation {
  mid: string;
  name: string;
  args: unknown;
  createdAt: number;
  /**
   * True once the mutation may have reached the server (transmitted, or restored from storage / another tab).
   * A sent mutation that no longer applies locally is held, not dropped: the server may already have applied it.
   */
  sent?: boolean;
}

export interface ReplicaState {
  seq: number;
  schemaVersion: number;
  workspace: WorkspaceInfo;
  rows: SnapshotRows;
}

/**
 * True when a cached replica carries every table this bundle knows. A tab still running an older bundle can persist a
 * replica (stamped with the current schemaVersion after a reset) that lacks tables it never knew about, e.g. comments;
 * trusting it would hide those rows forever, so such a replica is discarded and the snapshot refetched.
 */
export function isCompleteReplica(rows: Partial<SnapshotRows> | null | undefined): boolean {
  return !!rows && TABLE_NAMES.every((t) => Array.isArray(rows[t]));
}

/** One issue another actor (an agent, or the same user elsewhere as a different actor) changed. */
export interface RemoteEdit {
  issueId: string;
  actor: Actor;
  summary: string;
}

/** Server changes as applied, and the confirmed store after them (read-only for listeners). */
export interface ConfirmedChanges {
  changes: Change[];
  store: MemoryStore;
}

/** How long a remote edit stays in `remoteEdits`: longer than the 1.2 s glow, short enough to keep the map small. */
export const REMOTE_EDIT_TTL = 2000;

const PURGED_MESSAGE = 'That issue was permanently deleted.';

export interface Dropped {
  mid: string;
  message: string;
}

/**
 * Confirmed server state plus pending local mutations. The visible view is always
 * confirmed state with every pending mutation re-run on top, in order.
 */
export class Replica {
  seq = 0;
  schemaVersion = 0;
  workspace: WorkspaceInfo | null = null;
  pending: PendingMutation[] = [];
  version = 0;
  onDropped: (dropped: Dropped[]) => void = () => {};
  /**
   * The latest edit by someone else on each issue, newest wins. Drives the row glow (FM-34). Entries older than
   * REMOTE_EDIT_TTL are pruned whenever changes arrive (spec §3.7), so the map stays small.
   */
  readonly remoteEdits = new Map<string, { actor: Actor; at: number; summary: string }>();
  /** Wording only (a missing parent reads "a deleted issue" for someone who sees every project). Set from the role. */
  seesAll = false;
  onRemote: (edits: RemoteEdit[]) => void = () => {};
  /** Bumped by every local mutation (add). The list uses it to tell my own edits from remote ones. */
  localEdits = 0;

  /** Rows (issues, their comments, ...) the server permanently deleted since load: a pending edit that names one is reported as such (FM-53). */
  private readonly purged = new Set<string>();
  private confirmed = new MemoryStore();
  private current = this.confirmed;
  private readonly listeners = new Set<() => void>();
  private readonly changeListeners = new Set<(e: ConfirmedChanges | null) => void>();

  constructor(private actor: Actor) {}

  /** The user renamed themselves: local edits from now on carry the new name (as the server's will after a reconnect). */
  renameActor(name: string): void {
    this.actor = { ...this.actor, name };
  }

  /** The signed-in user's id. */
  get userId(): string {
    return this.actor.id;
  }

  get view(): MemoryStore {
    return this.current;
  }

  /** Server state without pending local edits. Read-only for callers. */
  get confirmedStore(): MemoryStore {
    return this.confirmed;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /**
   * Every batch of server changes once applied (`skip` placeholders included; a listener ignores what it doesn't want),
   * with the confirmed store after them. `null` means a snapshot replaced the state: there are no changes to replay, so
   * anything derived from changes has to be fetched again.
   */
  onChanges = (fn: (e: ConfirmedChanges | null) => void): (() => void) => {
    this.changeListeners.add(fn);
    return () => {
      this.changeListeners.delete(fn);
    };
  };

  load(state: ReplicaState): void {
    this.confirmed = MemoryStore.fromRows(state.rows);
    this.purged.clear();
    this.seq = state.seq;
    this.schemaVersion = state.schemaVersion;
    this.workspace = state.workspace;
    this.rebuild();
    for (const fn of this.changeListeners) fn(null);
  }

  confirmedState(): ReplicaState {
    return { seq: this.seq, schemaVersion: this.schemaVersion, workspace: this.workspace!, rows: this.confirmed.toRows() };
  }

  /** Set by the last applyChanges that returned 'diverged': the first change that named a missing row. */
  divergence: { entityType: string; seq: number } | null = null;

  /**
   * FM-21: returns 'gap' (and applies nothing) unless the new changes start right after `seq`.
   * FM-106: returns 'diverged' when an update named a row this replica doesn't have. The whole batch is still applied
   * and `seq` advanced; the caller then reloads the snapshot.
   */
  applyChanges(changes: Change[]): 'ok' | 'gap' | 'diverged' {
    const fresh = changes.filter((c) => c.seq > this.seq);
    if (fresh.length === 0) return 'ok';
    for (let i = 0; i < fresh.length; i++) {
      if (fresh[i].seq !== this.seq + 1 + i) return 'gap';
    }
    this.divergence = null;
    for (const change of fresh) {
      if (applyChange(this.confirmed, change) === 'missing' && !this.divergence) {
        this.divergence = { entityType: change.entityType, seq: change.seq };
      }
      if (change.op === 'delete') this.purged.add(change.entityId); // FM-53
    }
    const now = Date.now();
    for (const [issueId, edit] of this.remoteEdits) if (now - edit.at > REMOTE_EDIT_TTL) this.remoteEdits.delete(issueId);
    this.seq = fresh[fresh.length - 1].seq;
    const confirmedMids = new Set(fresh.map((c) => c.mid));
    this.pending = this.pending.filter((p) => !confirmedMids.has(p.mid));
    // FM-34: my own changes echo back from the server; only another actor's mark an issue as remotely edited.
    const edits: RemoteEdit[] = [];
    for (const c of fresh) {
      if (c.actor.kind === this.actor.kind && c.actor.id === this.actor.id) continue;
      if (c.op === 'delete' || c.op === 'skip') continue; // nothing left to glow or describe
      if (c.actor.kind === 'system') continue; // housekeeping (a purge clearing a parent) is not someone's edit
      const [issueId, otherEnd] = this.issuesOf(c);
      if (!issueId) continue;
      const summary = describeChange(this.confirmed, c, undefined, this.seesAll);
      this.remoteEdits.set(issueId, { actor: c.actor, at: now, summary });
      // FM-44: a relation glows its far end too (summarised from that side), but toasts once, from the issue it was made on.
      if (otherEnd) this.remoteEdits.set(otherEnd, { actor: c.actor, at: now, summary: describeChange(this.confirmed, c, otherEnd, this.seesAll) });
      edits.push({ issueId, actor: c.actor, summary });
    }
    this.rebuild();
    if (edits.length) this.onRemote(edits);
    for (const fn of this.changeListeners) fn({ changes: fresh, store: this.confirmed });
    return this.divergence ? 'diverged' : 'ok';
  }

  /** The issue a change belongs to, and for a relation the issue at its other end. Read after the change applied. */
  private issuesOf(c: Change): [string | undefined, string | undefined] {
    switch (c.entityType) {
      case 'issues':
        return [c.entityId, undefined];
      case 'comments':
        return [this.confirmed.get('comments', c.entityId)?.issueId, undefined];
      case 'attachments':
        return [this.confirmed.get('attachments', c.entityId)?.issueId, undefined];
      case 'relations': {
        const r = this.confirmed.get('relations', c.entityId);
        return [r?.issueId, r?.relatedIssueId];
      }
      default:
        return [undefined, undefined];
    }
  }

  add(m: { name: string; args: unknown }, mid = newId()): PendingMutation {
    const pending: PendingMutation = { mid, name: m.name, args: m.args, createdAt: Date.now() };
    if (this.current === this.confirmed) this.current = this.confirmed.clone();
    try {
      runMutation(this.current, pending, this.actor, pending.createdAt);
    } catch (e) {
      this.rebuild();
      throw e;
    }
    this.pending.push(pending);
    this.localEdits++;
    this.bump();
    return pending;
  }

  /** Adds persisted mutations (after a reload, or adopted from a closed tab). */
  restore(mutations: PendingMutation[]): void {
    const known = new Set(this.pending.map((p) => p.mid));
    for (const m of mutations) {
      if (known.has(m.mid)) continue;
      known.add(m.mid);
      this.pending.push({ ...m, sent: true }); // conservative: the server may already have applied it
    }
    this.pending.sort((a, b) => a.createdAt - b.createdAt || (a.mid < b.mid ? -1 : 1));
    this.rebuild();
  }

  /** Records that a mutation has been transmitted. Does not change the view. */
  markSent(mid: string): void {
    const p = this.pending.find((x) => x.mid === mid);
    if (p) p.sent = true;
  }

  ack(mid: string): boolean {
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => p.mid !== mid);
    if (this.pending.length === before) return false;
    this.rebuild();
    return true;
  }

  reject(mid: string, message: string): void {
    const args = this.pending.find((p) => p.mid === mid)?.args;
    if (this.ack(mid)) this.onDropped([{ mid, message: this.mentionsPurged(args) ? PURGED_MESSAGE : message }]);
  }

  /** True when any string in a mutation's arguments is the id of a row the server permanently deleted. */
  private mentionsPurged(args: unknown): boolean {
    if (this.purged.size === 0) return false;
    if (typeof args === 'string') return this.purged.has(args);
    if (Array.isArray(args)) return args.some((a) => this.mentionsPurged(a));
    if (args && typeof args === 'object') return Object.values(args).some((a) => this.mentionsPurged(a));
    return false;
  }

  /**
   * FM-16: unsent pending mutations that no longer apply are dropped and reported.
   * FM-14: sent ones that no longer apply are held (kept in `pending`, left out of the view, not reported):
   * the server may already have applied them, so its ack drops them silently and its reject reports them.
   */
  private rebuild(): void {
    const dropped: Dropped[] = [];
    const held = new Set<string>();
    for (;;) {
      const live = this.pending.filter((p) => !held.has(p.mid));
      if (live.length === 0) {
        this.current = this.confirmed;
        break;
      }
      const view = this.confirmed.clone(); // runMutation isn't atomic, so every attempt starts clean
      let failed: PendingMutation | undefined;
      let failure = '';
      for (const p of live) {
        try {
          runMutation(view, p, this.actor, p.createdAt);
        } catch (e) {
          failed = p;
          failure = e instanceof Error ? e.message : String(e);
          if (this.mentionsPurged(p.args)) failure = PURGED_MESSAGE;
          break;
        }
      }
      if (!failed) {
        this.current = view;
        break;
      }
      if (failed.sent) {
        held.add(failed.mid);
      } else {
        dropped.push({ mid: failed.mid, message: failure });
        this.pending = this.pending.filter((p) => p !== failed);
      }
    }
    if (dropped.length > 0) this.onDropped(dropped);
    this.bump();
  }

  private bump(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }
}
