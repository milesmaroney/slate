import type { Role } from '../shared/roles';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Membership {
  id: string;
  name: string;
  slug: string;
  kind: 'personal' | 'team';
  role: Role;
}

export interface Me {
  user: { id: string; email: string; name: string };
  workspaces: Membership[];
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    method: rest.method ?? (json !== undefined ? 'POST' : 'GET'),
    credentials: 'same-origin',
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) throw new ApiError(res.status, body.error ?? 'error', body.message ?? `Request failed (${res.status}).`);
  return body as T;
}

const ME_KEY = 'slate:me';
/** How long a device may open the workspace offline after `/api/me` last answered online (FM-67). */
export const OFFLINE_LAUNCH_MS = 14 * 24 * 3600 * 1000;
const OFFLINE_MESSAGE = "You're offline. Connect to the internet to open Slate.";

/** What `slate:me` holds: the last online `/api/me` answer and when it was given. */
interface RememberedMe {
  me: Me;
  rememberedAt: number;
}

/**
 * `/api/me`, remembered on this device so the workspace can open offline from its cached replica (the installed
 * app's offline launch, FM-64). It is remembered only when the answer has Slate's shape, with the time it was given
 * (`rememberedAt`), refreshed on every online answer. When the server is unreachable (the network failed, or a 200 that
 * isn't Slate, such as a captive portal's page), the remembered answer stands in, untouched, but only for 14 days
 * (FM-67): a lost device kept offline must not open the workspace forever. A copy older than that, or stored without
 * a date, counts as expired. Any HTTP error is thrown, and a 401 forgets it. Sign-in and every sign-out forget it too
 * (forgetMe).
 */
export async function fetchMe(): Promise<Me> {
  return (await fetchMeStatus()).me;
}

/** `fetchMe`, plus whether the server answered just now (`online`) or this is the remembered copy. */
export async function fetchMeStatus(): Promise<{ me: Me; online: boolean }> {
  let body: unknown = null;
  try {
    body = await api<unknown>('/api/me');
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.status === 401) forgetMe();
      throw e;
    }
    // Network failure: unreachable.
  }
  if (isMe(body)) {
    try {
      localStorage.setItem(ME_KEY, JSON.stringify({ me: body, rememberedAt: Date.now() } satisfies RememberedMe));
    } catch {
      // No storage: offline launch just isn't available.
    }
    return { me: body, online: true };
  }
  const remembered = rememberedMe();
  if (remembered) return { me: remembered, online: false };
  throw new Error(OFFLINE_MESSAGE);
}

function isMe(v: unknown): v is Me {
  const me = v as Partial<Me> | null;
  return !!me && typeof me === 'object' && typeof me.user?.id === 'string' && Array.isArray(me.workspaces);
}

/** The remembered answer, if it was confirmed online within OFFLINE_LAUNCH_MS (a future date counts as expired too). */
function rememberedMe(now = Date.now()): Me | null {
  try {
    const raw = localStorage.getItem(ME_KEY);
    const stored = (raw === null ? null : JSON.parse(raw)) as Partial<RememberedMe> | null;
    if (!stored || typeof stored !== 'object' || !isMe(stored.me)) return null;
    const at = stored.rememberedAt;
    if (typeof at !== 'number' || !Number.isFinite(at) || at > now || now - at > OFFLINE_LAUNCH_MS) return null;
    return stored.me;
  } catch {
    return null;
  }
}

export function forgetMe(): void {
  try {
    localStorage.removeItem(ME_KEY);
  } catch {
    // Nothing stored.
  }
}
