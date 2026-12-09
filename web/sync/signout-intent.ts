/**
 * FM-105: the sign-out mark. `slate:signout-pending` holds the id of the user who asked to sign out on this device
 * and doesn't yet know whether it worked. It is per device, not per tab. It is cleared when that user's socket is next
 * `ready` (the session is valid, so the sign-out didn't happen), when that user makes an edit (they chose to keep
 * working here, so the edit must not be wiped; `SyncClient.mutate`) and after a wipe. It is acted on when the server is
 * found to have ended that user's session (a 4401 then 401, or a 401 at boot): local data is wiped as an explicit
 * Sign out would. A missing or throwing localStorage makes every helper a no-op.
 */
import { api } from '../api';

const KEY = 'slate:signout-pending';

/** How long a sign-out request may take before we ask the server whether it landed (FM-105). */
const SIGN_OUT_TIMEOUT_MS = 10_000;

/** How long the check after a failed sign-out waits for `/api/me`. */
const SESSION_CHECK_MS = 5_000;

export function markSignOutPending(userId: string): void {
  try {
    localStorage.setItem(KEY, userId);
  } catch {
    // No storage: an unknown outcome just can't be finished later.
  }
}

export function signOutPendingFor(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function clearSignOutPending(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing stored.
  }
}

/**
 * After a sign-out request failed or timed out: did it reach the server? 'ended' (401) means it did and only the
 * answer was lost; 'valid' (Slate's own 200) means we're still signed in; anything else (no answer within 5 s, another
 * status, a 200 that isn't Slate's, such as a captive portal's page) is 'unknown'.
 */
export async function askSession(): Promise<'ended' | 'valid' | 'unknown'> {
  try {
    const res = await fetch('/api/me', { credentials: 'same-origin', signal: AbortSignal.timeout(SESSION_CHECK_MS) });
    if (res.status === 401) return 'ended';
    if (res.status !== 200) return 'unknown';
    const body = (await res.json()) as { user?: { id?: unknown } } | null;
    return typeof body?.user?.id === 'string' ? 'valid' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The sign-out request. It succeeds only on Slate's own answer (`{ ok: true }`): anything else, including a 200 that
 * isn't Slate's (a captive portal's page), throws, so the caller asks whether the session ended (askSession).
 */
export async function requestSignOut(): Promise<void> {
  const body = await api<{ ok?: unknown } | null>('/api/auth/signout', { json: {}, signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS) });
  if (body?.ok !== true) throw new Error("The sign-out answer wasn't Slate's.");
}

export type EndSessionResult = { ok: true } | { ok: false; error: unknown };

/**
 * Signs out for a page that then signs in as someone else (the invite page), with Sign out's recovery (FM-105): the
 * intent is marked first; if the request fails, a 401 means it landed (finish), Slate's own 200 means still signed in
 * (clear the mark), anything else is unknown (keep the mark so the wipe happens once the session is found ended).
 * `wipe` deletes that user's local data when the session has ended.
 */
export async function endSessionAndWipe(userId: string, wipe: () => Promise<void>): Promise<EndSessionResult> {
  markSignOutPending(userId);
  try {
    await requestSignOut();
  } catch (error) {
    const session = await askSession();
    if (session !== 'ended') {
      if (session === 'valid') clearSignOutPending();
      else markSignOutPending(userId);
      return { ok: false, error };
    }
  }
  try {
    await wipe();
  } catch (e) {
    console.warn('Slate: could not delete the stored workspace data.', e);
  }
  clearSignOutPending();
  return { ok: true };
}
