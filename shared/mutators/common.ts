import * as v from 'valibot';
import { generateKeyBetween } from 'fractional-indexing';
import { KEY_PATTERN } from '../ids';
import { ISSUE_TYPE_ICONS, PRIORITIES, STATUS_CATEGORIES } from '../schema';
import type { Actor, Tx } from '../tx';

/** What a mutator may use: no `remove`. Hard deletes belong to the purge alarm alone. */
export type MutatorTx = Omit<Tx, 'remove'>;

export interface MutationContext {
  tx: MutatorTx;
  actor: Actor;
  now: number;
}

export interface MutatorDef<S extends v.GenericSchema> {
  args: S;
  run(ctx: MutationContext, args: v.InferOutput<S>): void;
}

export function defineMutator<S extends v.GenericSchema>(def: MutatorDef<S>): MutatorDef<S> {
  return def;
}

export const Id = v.pipe(v.string(), v.uuid('Must be a UUID.'));
export const ProjectName = v.pipe(v.string(), v.trim(), v.minLength(1, 'Name is required.'), v.maxLength(80, 'Name must be 80 characters or fewer.'));
export const Key = v.pipe(
  v.string(),
  v.trim(),
  v.toUpperCase(),
  v.regex(KEY_PATTERN, 'Key must be 1–24 letters or digits and start with a letter.'),
);
export const Title = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Title is required.'),
  v.maxLength(500, 'Title must be 500 characters or fewer.'),
);
export const LabelName = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Label name is required.'),
  v.maxLength(40, 'Label name must be 40 characters or fewer.'),
);
export const MilestoneName = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Name is required.'),
  v.maxLength(80, 'Name must be 80 characters or fewer.'),
);
export const StatusName = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Status name is required.'),
  v.maxLength(40, 'Status name must be 40 characters or fewer.'),
);
export const IssueTypeName = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Issue type name is required.'),
  v.maxLength(40, 'Issue type name must be 40 characters or fewer.'),
);
export const StatusCategorySchema = v.picklist(STATUS_CATEGORIES, `Category must be one of: ${STATUS_CATEGORIES.join(', ')}.`);
export const IssueTypeIconSchema = v.picklist(ISSUE_TYPE_ICONS, `Icon must be one of: ${ISSUE_TYPE_ICONS.join(', ')}.`);
export const IdList = v.pipe(v.array(Id), v.maxLength(50, 'At most 50 labels.'));
export const Description = v.pipe(v.string(), v.maxLength(200_000, 'Description must be 200,000 characters or fewer.'));
export const CommentBody = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Comment is empty.'),
  v.maxLength(20_000, 'Comment must be 20,000 characters or fewer.'),
);
export const Color = v.pipe(v.string(), v.regex(/^#[0-9a-f]{6}$/i, 'Color must be a hex color like #8b7bff.'));
export const PrioritySchema = v.picklist(PRIORITIES, 'Priority must be 0 (none) to 4 (low).');
export const Estimate = v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)));
export const DueDate = v.nullable(v.pipe(v.string(), v.isoDate('Due date must be YYYY-MM-DD.')));

export const DateOnly = v.nullable(v.pipe(v.string(), v.isoDate('Date must be YYYY-MM-DD.')));

export function live<T extends { deletedAt: number | null }>(rows: T[]): T[] {
  return rows.filter((r) => r.deletedAt === null);
}

export function bySortOrder<T extends { sortOrder: string }>(a: T, b: T): number {
  return a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : 0;
}

/**
 * The new sort key for a row placed between neighbours `above` and `below` (either may be absent). With neither,
 * the row goes to the top: before `first`, the smallest key among its other siblings. Equal or inverted neighbours
 * (concurrent creates) place it just after `above`. Shared by `issue.reorder` and `milestone.reorder`.
 */
export function reorderKey(above: string | null, below: string | null, first: () => string | null): string {
  const lo = above;
  let hi = below;
  if (lo === null && hi === null) hi = first();
  if (lo !== null && hi !== null && lo >= hi) hi = null;
  return generateKeyBetween(lo, hi);
}
