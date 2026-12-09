import { SCHEMA_VERSION } from '../../shared/schema-version';

/** What a tab does when the server's schema is newer than the one its bundle was built for. */
export type StaleBundleAction = 'none' | 'reload' | 'prompt';

/**
 * - The server's schema is not newer: nothing to do.
 * - Unsent edits are pending: never reload under them; ask ("Slate was updated — reload to finish.").
 * - This tab already reloaded once for this version and still runs an old bundle (a cached asset): ask, don't loop.
 * - Otherwise reload now to pick up the new bundle.
 */
export function staleBundleAction(o: { serverVersion: number; bundleVersion?: number; hasPending: boolean; reloadedFor: number | null }): StaleBundleAction {
  const bundleVersion = o.bundleVersion ?? SCHEMA_VERSION;
  if (o.serverVersion <= bundleVersion) return 'none';
  if (o.hasPending) return 'prompt';
  if (o.reloadedFor === o.serverVersion) return 'prompt';
  return 'reload';
}

const RELOADED_KEY = 'slate:reloaded-for-schema';

/** The schema version this tab last reloaded for (session-scoped), or null. */
export function reloadedFor(): number | null {
  try {
    const v = sessionStorage.getItem(RELOADED_KEY);
    return v === null ? null : Number(v);
  } catch {
    return null;
  }
}

export function reloadForSchema(version: number): void {
  try {
    sessionStorage.setItem(RELOADED_KEY, String(version));
  } catch {
    // Without sessionStorage a stale cached bundle could loop; the reload still happens once per page load at most.
  }
  location.reload();
}
