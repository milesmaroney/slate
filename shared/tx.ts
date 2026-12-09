import { MutationError } from './errors';
import type { TableName, Tables } from './schema';

export interface Actor {
  kind: 'user' | 'agent' | 'github' | 'system';
  id: string;
  name: string;
  client?: string;
  /** The person an agent acts for (agents only). */
  userId?: string;
}

/**
 * 'delete' is a hard delete, written only by the Durable Object's purge alarm (never by a mutator).
 * 'skip' exists only on the wire: a change the viewer may not see (another person's inbox marker) is sent as an empty
 * placeholder with the same seq, so the client's sequence stays contiguous (FM-21) without learning anything.
 */
export type ChangeOp = 'insert' | 'update' | 'delete' | 'skip';

export interface EntityChange {
  entityType: TableName;
  entityId: string;
  op: ChangeOp;
  /** field → [before, after]; inserts carry every field with before = null. */
  diff: Record<string, [unknown, unknown]>;
}

export interface Change extends EntityChange {
  seq: number;
  ts: number;
  mid: string | null;
  actor: Actor;
  mutation: string;
}

export interface Tx {
  /** True only inside the Durable Object, whose results are authoritative (issue numbers). */
  readonly authoritative: boolean;
  get<T extends TableName>(table: T, id: string): Tables[T] | undefined;
  find<T extends TableName>(table: T, where?: Partial<Tables[T]>): Tables[T][];
  insert<T extends TableName>(table: T, row: Tables[T]): void;
  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): void;
  /** Hard delete; a missing row is a no-op. Only the purge path uses it, so a Tx may leave it out. */
  remove?<T extends TableName>(table: T, id: string): void;
}

/** Structural for arrays/objects (JSON columns), identity otherwise. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

/** Wraps a Tx, records field-level diffs, and stamps updatedAt only when something really changed. */
export class RecordingTx implements Tx {
  readonly changes: EntityChange[] = [];

  constructor(
    private readonly inner: Tx,
    private readonly now: number,
  ) {}

  get authoritative(): boolean {
    return this.inner.authoritative;
  }

  get<T extends TableName>(table: T, id: string): Tables[T] | undefined {
    return this.inner.get(table, id);
  }

  find<T extends TableName>(table: T, where?: Partial<Tables[T]>): Tables[T][] {
    return this.inner.find(table, where);
  }

  insert<T extends TableName>(table: T, row: Tables[T]): void {
    this.inner.insert(table, row);
    const diff: Record<string, [unknown, unknown]> = {};
    for (const [k, v] of Object.entries(row)) diff[k] = [null, v];
    this.changes.push({ entityType: table, entityId: row.id, op: 'insert', diff });
  }

  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): void {
    const before = this.inner.get(table, id) as Record<string, unknown> | undefined;
    if (!before) throw new MutationError('not_found', `No ${table} row ${id}.`);
    const diff: Record<string, [unknown, unknown]> = {};
    const applied: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || k === 'id' || k === 'updatedAt') continue;
      if (sameValue(before[k], v)) continue;
      diff[k] = [before[k], v];
      applied[k] = v;
    }
    if (Object.keys(diff).length === 0) return;
    diff.updatedAt = [before.updatedAt, this.now];
    applied.updatedAt = this.now;
    this.inner.update(table, id, applied as Partial<Tables[T]>);
    this.changes.push({ entityType: table, entityId: id, op: 'update', diff });
  }

  remove<T extends TableName>(table: T, id: string): void {
    if (!this.inner.remove) throw new Error('This store cannot hard-delete.');
    if (!this.inner.get(table, id)) return; // already gone (a retried purge): nothing to record
    this.inner.remove(table, id);
    this.changes.push({ entityType: table, entityId: id, op: 'delete', diff: {} });
  }
}
