import { TABLE_COLUMNS, decodeRow, encodeValue, isJsonColumn, type TableName, type Tables } from '../../shared/schema';
import type { Tx } from '../../shared/tx';

function column(table: TableName, name: string): string {
  if (!(TABLE_COLUMNS[table] as readonly string[]).includes(name)) throw new Error(`Unknown column ${table}.${name}`);
  return name;
}

function tableName(table: TableName): TableName {
  if (!(table in TABLE_COLUMNS)) throw new Error(`Unknown table ${table}`);
  return table;
}

/** Tx over Durable Object SQLite. Table and column names are checked against TABLE_COLUMNS. */
export class SqliteTx implements Tx {
  readonly authoritative = true;

  constructor(private readonly sql: SqlStorage) {}

  get<T extends TableName>(table: T, id: string): Tables[T] | undefined {
    const row = this.sql.exec(`SELECT * FROM ${tableName(table)} WHERE id = ?`, id).toArray()[0] as Record<string, unknown> | undefined;
    return row ? decodeRow(table, row) : undefined;
  }

  find<T extends TableName>(table: T, where: Partial<Tables[T]> = {}): Tables[T][] {
    const entries = Object.entries(where).filter(([, v]) => v !== undefined);
    for (const [k] of entries) if (isJsonColumn(table, k)) throw new Error('Cannot filter on JSON column');
    const clause = entries.map(([k, v]) => (v === null ? `${column(table, k)} IS NULL` : `${column(table, k)} = ?`)).join(' AND ');
    const values = entries.filter(([, v]) => v !== null).map(([, v]) => v as SqlStorageValue);
    const query = `SELECT * FROM ${tableName(table)}${clause ? ` WHERE ${clause}` : ''}`;
    return this.sql.exec(query, ...values).toArray().map((r) => decodeRow(table, r as Record<string, unknown>));
  }

  insert<T extends TableName>(table: T, row: Tables[T]): void {
    const cols = TABLE_COLUMNS[table] as readonly string[];
    const values = cols.map((c) => encodeValue(table, c, (row as unknown as Record<string, unknown>)[c] ?? null) as SqlStorageValue);
    this.sql.exec(`INSERT INTO ${tableName(table)} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...values);
  }

  remove<T extends TableName>(table: T, id: string): void {
    this.sql.exec(`DELETE FROM ${tableName(table)} WHERE id = ?`, id);
  }

  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): void {
    const entries = Object.entries(patch).filter(([k, v]) => v !== undefined && k !== 'id');
    if (entries.length === 0) return;
    const sets = entries.map(([k]) => `${column(table, k)} = ?`).join(', ');
    this.sql.exec(`UPDATE ${tableName(table)} SET ${sets} WHERE id = ?`, ...entries.map(([k, v]) => encodeValue(table, k, v) as SqlStorageValue), id);
  }
}
