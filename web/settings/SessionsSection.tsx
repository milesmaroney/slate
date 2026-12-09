import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../api';
import { SettingsSection, dangerButtonClass } from '../ui/SettingsRows';
import { ghostButtonClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf } from '../ui/toast';
import { relativeAgo, shortDate } from './when';

interface SessionInfo {
  id: string;
  /** "Chrome on Mac", built from the user agent. */
  device: string;
  /** The passkey it signed in with, when known. */
  passkeyName: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  current: boolean;
}

/** What the confirm dialog is about: one session, or every session but this one. */
type Pending =
  | { kind: 'one'; session: SessionInfo; /** Its place among the other sessions' Sign out buttons, for where focus goes next. */ index: number }
  | { kind: 'others'; /** How many it will end, fixed when the dialog opens (the list reloads under it). */ count: number };

/**
 * The browsers and devices signed in to the account. Sign one out, or all but this one, after a confirmation. A
 * session that is already gone (another tab got there first) counts as signed out.
 */
export function SessionsSection({ id }: { id: string }) {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const othersRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(
    () =>
      api<{ sessions: SessionInfo[] }>('/api/me/sessions').then(
        (r) => setSessions(r.sessions),
        (e) => setProblem(messageOf(e)),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (mine: Pending, request: () => Promise<unknown>) => {
    setProblem(null);
    try {
      await request();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) setProblem(messageOf(e));
    }
    // The list first, then close: focus falls back to what is still there.
    await load();
    // Only close our own dialog: the user may have cancelled it and opened another while the request ran.
    setPending((p) => (p === mine ? null : p));
  };

  const signOutOne = (mine: Pending & { kind: 'one' }) => run(mine, () => api(`/api/me/sessions/${encodeURIComponent(mine.session.id)}`, { method: 'DELETE' }));
  const signOutOthers = (mine: Pending) => run(mine, () => api('/api/me/sessions/revoke-others', { method: 'POST', json: {} }));

  const now = Date.now();
  const others = sessions?.filter((s) => !s.current).length ?? 0;
  return (
    <SettingsSection
      id={id}
      title="Sessions"
      description="Browsers and devices signed in to your account. Signing one out ends its access right away; a device that's offline keeps what it already downloaded until it reconnects."
    >
      {sessions === null ? (
        !problem && <p className="py-2.5 text-sm text-faint">Loading sessions…</p>
      ) : (
        <ul ref={listRef} className="flex flex-col gap-px">
          {sessions.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg py-1.5 pr-1 pl-0 transition-colors hover:bg-wash/[0.03] md:flex-nowrap">
              <div className="min-w-0 flex-1 basis-56">
                <p className="px-2 py-1 text-base font-medium text-fg md:text-sm">{s.device}</p>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-xs text-faint tabular">
                  {s.current && <span className="rounded-full bg-mint/15 px-2 py-px text-[11px] font-medium text-mint">This device</span>}
                  <span>
                    {s.passkeyName ? `Passkey · ${s.passkeyName} · ` : ''}Signed in {shortDate(s.createdAt, now)}
                    {s.lastSeenAt !== null ? ` · Active ${relativeAgo(s.lastSeenAt, now)}` : ''}
                  </span>
                </p>
              </div>
              {!s.current && (
                <button
                  type="button"
                  aria-label={`Sign out ${s.device}, signed in ${shortDate(s.createdAt, now)}${s.lastSeenAt !== null ? `, active ${relativeAgo(s.lastSeenAt, now)}` : ''}`}
                  onClick={() => setPending({ kind: 'one', session: s, index: sessions.filter((o) => !o.current).indexOf(s) })}
                  className={`${ghostButtonClass} ml-auto min-h-11 shrink-0 hover:border-rose/40 hover:text-rose! md:min-h-0 md:py-1.5`}
                >
                  Sign out
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {problem && (
        <p role="alert" className="mt-3 px-2 text-sm text-rose">
          {problem}
        </p>
      )}
      {others > 0 && (
        <button ref={othersRef} type="button" className={`${ghostButtonClass} mt-4 min-h-11 md:min-h-0`} onClick={() => setPending({ kind: 'others', count: others })}>
          Sign out all other sessions
        </button>
      )}
      {pending && (
        <SignOutDialog
          pending={pending}
          onConfirm={() => (pending.kind === 'one' ? signOutOne(pending) : signOutOthers(pending))}
          onClose={() => setPending(null)}
          // The next row's button (the one now at the removed row's place), else the previous, else "Sign out all
          // other sessions", else the section.
          fallbackFocus={() => {
            const buttons = listRef.current?.querySelectorAll('button') ?? [];
            const at = pending.kind === 'one' ? pending.index : 0;
            return buttons[at] ?? buttons[at - 1] ?? othersRef.current ?? document.getElementById(id);
          }}
        />
      )}
    </SettingsSection>
  );
}

function SignOutDialog({ pending, onConfirm, onClose, fallbackFocus }: {
  pending: Pending;
  onConfirm(): Promise<void>;
  onClose(): void;
  fallbackFocus(): HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  const one = pending.kind === 'one';
  return (
    <Dialog
      title={one ? `Sign out ${pending.session.device}?` : `Sign out ${pending.count === 1 ? '1 other session' : `${pending.count} other sessions`}?`}
      onClose={onClose}
      fallbackFocus={fallbackFocus}
    >
      <p className="mb-2 text-sm leading-relaxed text-muted">
        {one
          ? "It will need to sign in again. Anything it hasn't synced yet stays on that device."
          : "Every browser and device except this one will need to sign in again. API tokens and connected apps aren't affected; manage them below."}
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={dangerButtonClass}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onConfirm();
          }}
        >
          {one ? 'Sign out' : 'Sign out others'}
        </button>
      </div>
    </Dialog>
  );
}
