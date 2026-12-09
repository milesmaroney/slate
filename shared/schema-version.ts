/**
 * The workspace schema version this bundle knows: the number of Durable Object migrations it was built with.
 * The DO's own value is `DO_MIGRATIONS.length` (worker/workspace/migrations.ts); a worker test fails CI when the two
 * differ, so a new DO migration must bump this too. A browser that receives a snapshot with a higher version is running
 * a stale bundle and reloads (or asks to, if it has unsent edits): see web/sync/bundle.ts.
 */
export const SCHEMA_VERSION = 8;
