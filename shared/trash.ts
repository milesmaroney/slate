export const DAY_MS = 24 * 60 * 60 * 1000;
export const TRASH_RETENTION_DAYS = 30;
/** Trashed issues, and comments, relations and attachments removed from the rest, are hard-deleted after this long. */
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * DAY_MS;

/** Local midnight at the start of `ms`'s day. */
const startOfDay = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

/**
 * How many local calendar days ago an issue was trashed ("Deleted yesterday" the morning after a 23:00 delete), and the
 * whole days it has left before the purge, from elapsed time (rounded up: 3½ days in, 27 left). Zero days left: the
 * next purge takes it.
 */
export function trashAge(deletedAt: number, now: number): { daysAgo: number; daysLeft: number } {
  const age = Math.max(0, now - deletedAt);
  // Rounded: a DST day is 23 or 25 hours between midnights.
  const daysAgo = Math.max(0, Math.round((startOfDay(now) - startOfDay(deletedAt)) / DAY_MS));
  return { daysAgo, daysLeft: Math.max(0, Math.ceil((TRASH_RETENTION_MS - age) / DAY_MS)) };
}
