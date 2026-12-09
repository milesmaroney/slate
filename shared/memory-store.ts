import { MutationError } from './errors';
import { TABLE_NAMES, type SnapshotRows, type TableName, type Tables } from './schema';
import type { EntityChange, Tx } from './tx';

type AnyRow = Tables[TableName];

const KNOWN_TABLES = new Set<string>(TABLE_NAMES);

/**
 * FM-36: a tab running an older bundle can receive changes (or be asked about rows) for a table it does not know,
 * because the server added one after the bundle loaded. Unknown tables read as empty and ignore writes.
 */
const known = (table: string): boolean => KNOWN_TABLES.has(table);

/** In-memory Tx used by the browser replica and by unit tests. Rows are immutable; updates replace them. */
export class MemoryStore implements Tx {
  readonly authoritative: boolean;
  private tables: Record<TableName, Map<string, AnyRow>>;

  constructor(opts: { authoritative?: boolean } = {}) {
    this.authoritative = opts.authoritative ?? false;
    this.tables = Object.fromEntries(TABLE_NAMES.map((t) => [t, new Map()])) as Record<TableName, Map<string, AnyRow>>;
  }

  static fromRows(rows: SnapshotRows, opts: { authoritative?: boolean } = {}): MemoryStore {
    const store = new MemoryStore(opts);
    for (const table of TABLE_NAMES) for (const row of rows[table] ?? []) store.put(table, row);
    return store;
  }

  clone(): MemoryStore {
    const copy = new MemoryStore({ authoritative: this.authoritative });
    for (const table of TABLE_NAMES) copy.tables[table] = new Map(this.tables[table]);
    return copy;
  }

  toRows(): SnapshotRows {
    const out = {} as Record<TableName, AnyRow[]>;
    for (const table of TABLE_NAMES) out[table] = [...this.tables[table].values()];
    return out as SnapshotRows;
  }

  get<T extends TableName>(table: T, id: string): Tables[T] | undefined {
    if (!known(table)) return undefined;
    return this.tables[table].get(id) as Tables[T] | undefined;
  }

  find<T extends TableName>(table: T, where: Partial<Tables[T]> = {}): Tables[T][] {
    if (!known(table)) return [];
    const conditions = Object.entries(where).filter(([, v]) => v !== undefined);
    const out: Tables[T][] = [];
    for (const row of this.tables[table].values()) {
      const r = row as unknown as Record<string, unknown>;
      if (conditions.every(([k, v]) => r[k] === v)) out.push(row as Tables[T]);
    }
    return out;
  }

  insert<T extends TableName>(table: T, row: Tables[T]): void {
    if (!known(table)) return;
    if (this.tables[table].has(row.id)) throw new MutationError('conflict', `${table} ${row.id} already exists.`);
    this.put(table, row);
  }

  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): void {
    if (!known(table)) return;
    const current = this.tables[table].get(id);
    if (!current) throw new MutationError('not_found', `No ${table} row ${id}.`);
    this.put(table, { ...current, ...patch, id } as Tables[T]);
  }

  /** Hard delete; a missing row (or unknown table) is a no-op. */
  remove<T extends TableName>(table: T, id: string): void {
    if (!known(table)) return;
    this.tables[table].delete(id);
  }

  /** Upsert without checks; used when applying confirmed server changes. */
  put<T extends TableName>(table: T, row: Tables[T]): void {
    if (!known(table)) return;
    this.tables[table].set(row.id, row);
  }
}

/**
 * Applies one confirmed change. Returns 'missing' only for an update of a known table whose row isn't in the store
 * (the store has drifted from the server, FM-106); skips and unknown tables (FM-36) are 'applied', nothing is wrong.
 */
export function applyChange(store: MemoryStore, change: EntityChange): 'applied' | 'missing' {
  if (!known(change.entityType)) return 'applied'; // FM-36
  if (change.op === 'skip') return 'applied';
  if (change.op === 'delete') {
    store.remove(change.entityType, change.entityId);
    return 'applied';
  }
  const after: Record<string, unknown> = {};
  for (const [k, [, v]] of Object.entries(change.diff)) after[k] = v;
  if (change.op === 'insert') {
    store.put(change.entityType, after as unknown as Tables[TableName]);
    return 'applied';
  }
  const current = store.get(change.entityType, change.entityId);
  if (!current) return 'missing';
  store.put(change.entityType, { ...current, ...after } as unknown as Tables[TableName]);
  return 'applied';
}
