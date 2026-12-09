import { projectLookup, projectsOf, type ProjectLookup } from '../../shared/access';
import { MutationError } from '../../shared/errors';
import type { TableName, Tables } from '../../shared/schema';
import type { Tx } from '../../shared/tx';

export const FROZEN_MESSAGE = 'This project is being moved.';

/**
 * FM-118: a Tx for mutations while projects are being moved out. An insert or update whose row belongs to a frozen
 * project, before or after the change, is refused (`conflict`), so nothing is written to a project after its bundle
 * was exported, and nothing is moved into it. A row's projects are `projectsOf` (shared/access.ts): an issue alias
 * belongs to its issue's project and the legacy key's owner, and `projectMembers` rows freeze with their project.
 * Workspace-wide rows (issue types, members, workspace labels and views) are never frozen.
 */
export class FreezeGuardTx implements Tx {
  readonly authoritative: boolean;
  private readonly look: ProjectLookup;

  constructor(
    private readonly inner: Tx,
    private readonly frozen: ReadonlySet<string>,
  ) {
    this.authoritative = inner.authoritative;
    this.look = projectLookup(inner);
  }

  get<T extends TableName>(table: T, id: string): Tables[T] | undefined {
    return this.inner.get(table, id);
  }

  find<T extends TableName>(table: T, where?: Partial<Tables[T]>): Tables[T][] {
    return this.inner.find(table, where);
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

  private check(table: TableName, row: object): void {
    for (const projectId of projectsOf(table, row, this.look)) {
      if (this.frozen.has(projectId)) throw new MutationError('conflict', FROZEN_MESSAGE);
    }
  }
}
