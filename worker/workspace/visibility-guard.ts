import { rowVisible, type ProjectLookup } from '../../shared/access';
import { MutationError } from '../../shared/errors';
import type { TableName, Tables } from '../../shared/schema';
import type { EntityChange, Tx } from '../../shared/tx';

export const NOT_VISIBLE_MESSAGE = "That doesn't exist or isn't in a project you can see.";

/**
 * SLATE-93: the Tx a restricted caller's mutation runs through, so the server applies it to the same view of the
 * workspace their replica holds. Rows of a project in `hidden` don't exist for reads (`get` is undefined, `find`
 * leaves them out), so every mutator's own "not found" handling applies unchanged and a hidden id answers like a
 * missing one. Writes are checked as well (defence in depth): an insert, or an update whose row before or after belongs
 * to a hidden project, is refused `not_found`. `look` must read the full data (the inner Tx), so a row pointing at a
 * hidden issue resolves to its hidden project rather than to nothing. Rows of workspace-wide tables are always
 * visible. Composes with FreezeGuardTx: visibility outside, freeze inside.
 */
export class VisibilityGuardTx implements Tx {
  readonly authoritative: boolean;

  constructor(
    private readonly inner: Tx,
    private readonly hidden: ReadonlySet<string>,
    private readonly look: ProjectLookup,
  ) {
    this.authoritative = inner.authoritative;
  }

  get<T extends TableName>(table: T, id: string): Tables[T] | undefined {
    const row = this.inner.get(table, id);
    return row && this.visible(table, row) ? row : undefined;
  }

  find<T extends TableName>(table: T, where?: Partial<Tables[T]>): Tables[T][] {
    return this.inner.find(table, where).filter((row) => this.visible(table, row));
  }

  insert<T extends TableName>(table: T, row: Tables[T]): void {
    this.check(table, row);
    this.inner.insert(table, row);
  }

  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): void {
    const before = this.inner.get(table, id);
    if (before) {
      this.check(table, before);
      this.check(table, { ...before, ...patch });
    }
    this.inner.update(table, id, patch);
  }

  private visible(table: TableName, row: object): boolean {
    return rowVisible(table, row, this.hidden, this.look);
  }

  private check(table: TableName, row: object): void {
    if (!this.visible(table, row)) throw new MutationError('not_found', NOT_VISIBLE_MESSAGE);
  }
}

export const LOOP_MESSAGE = 'That would make a loop.';

/**
 * FM-130: `checkParent` walks ancestors through the caller's hidden view, so it can miss a loop through an issue they
 * can't see. After a restricted caller's mutation, every `parentId` it set is walked again on the full data (`full`,
 * the unguarded store inside the same transaction), and a loop is refused with text naming no issue.
 */
export function refuseParentLoops(full: Pick<Tx, 'get'>, changes: readonly EntityChange[]): void {
  for (const c of changes) {
    if (c.entityType !== 'issues' || !c.diff.parentId) continue;
    const parentId = c.diff.parentId[1];
    if (typeof parentId !== 'string') continue;
    const seen = new Set<string>();
    for (let up = full.get('issues', parentId); up && !seen.has(up.id); up = up.parentId ? full.get('issues', up.parentId) : undefined) {
      if (up.id === c.entityId) throw new MutationError('invalid', LOOP_MESSAGE);
      seen.add(up.id);
    }
  }
}
