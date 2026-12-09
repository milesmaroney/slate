import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, api } from '../api';
import { addPasskey } from '../auth/passkey';
import { SettingsSection, dangerButtonClass } from '../ui/SettingsRows';
import { ghostButtonClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf } from '../ui/toast';
import { ServerNameField } from './ProfileSection';
import { relativeAgo, shortDate } from './when';

interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** The passkey this session signed in with (or registered). */
  current: boolean;
}

const LAST_PASSKEY = 'Add another passkey before removing your last one.';

/** "Last used just now", "Last used 2 hours ago", "Last used Oct 13" (after a month), "Never used". */
function lastUsed(at: number | null, now: number): string {
  return at === null ? 'Never used' : `Last used ${relativeAgo(at, now)}`;
}

/** Registration failures in words for this page (the shared message for a cancel points at sign-in links). */
function addFailure(e: unknown): string {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'NotAllowedError') return 'The passkey request was canceled or timed out.';
  if (name === 'InvalidStateError') return 'This device already has a passkey for Slate.';
  return messageOf(e);
}

const nameClass =
  'w-full min-w-0 rounded-md border border-transparent bg-transparent px-2 py-1 text-base font-medium md:max-w-sm text-fg outline-none transition-colors md:text-sm hover:border-line focus:border-violet/60 focus:bg-wash/5 focus:ring-2 focus:ring-violet/25';

/**
 * The user's passkeys: rename inline, remove after a confirmation, add one from this device. The last passkey can't
 * be removed (the button says why; the server refuses it too, so a stale list gets the same answer).
 */
export function PasskeysSection({ id }: { id: string }) {
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<PasskeyInfo | null>(null);
  const lastId = useId();
  const addRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(
    () =>
      api<{ passkeys: PasskeyInfo[] }>('/api/me/passkeys').then(
        (r) => setPasskeys(r.passkeys),
        (e) => setProblem(messageOf(e)),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const rename = async (p: PasskeyInfo, name: string) => {
    await api(`/api/me/passkeys/${encodeURIComponent(p.id)}`, { method: 'PATCH', json: { name } });
    setPasskeys((list) => list?.map((q) => (q.id === p.id ? { ...q, name } : q)) ?? list);
  };

  const add = async () => {
    setAdding(true);
    setProblem(null);
    try {
      await addPasskey();
    } catch (e) {
      setProblem(addFailure(e));
    } finally {
      setAdding(false);
      await load();
    }
  };

  const remove = async (p: PasskeyInfo) => {
    setProblem(null);
    try {
      await api(`/api/me/passkeys/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
    } catch (e) {
      // 409: it was the last one after all (another tab or device removed the others). 404: already gone.
      if (!(e instanceof ApiError && e.status === 404)) setProblem(messageOf(e));
    }
    // The list first, then close: focus goes back to the Remove button if its row is still there, else to Add.
    await load();
    setRemoving(null);
  };

  const now = Date.now();
  const onlyOne = passkeys?.length === 1;
  return (
    <SettingsSection id={id} title="Passkeys" description="Sign in with Face ID, Touch ID or your device's screen lock instead of an email link.">
      {passkeys === null ? (
        !problem && <p className="py-2.5 text-sm text-faint">Loading passkeys…</p>
      ) : (
        <ul aria-label="Passkeys" className="flex flex-col gap-px">
          {passkeys.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg py-1.5 pr-1 pl-0 transition-colors hover:bg-wash/[0.03] md:flex-nowrap">
              <div className="min-w-0 flex-1 basis-56">
                <ServerNameField label={`Rename ${p.name}`} hideLabel value={p.name} requiredMessage="Name the passkey." className={nameClass} onSave={(name) => rename(p, name)} />
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-xs text-faint tabular">
                  {p.current && <span className="rounded-full bg-mint/15 px-2 py-px text-[11px] font-medium text-mint">This device</span>}
                  <span>
                    Added {shortDate(p.createdAt, now)} · {lastUsed(p.lastUsedAt, now)}
                  </span>
                </p>
              </div>
              <button
                type="button"
                aria-label={`Remove ${p.name}`}
                aria-disabled={onlyOne || undefined}
                aria-describedby={onlyOne ? lastId : undefined}
                onClick={onlyOne ? undefined : () => setRemoving(p)}
                className={`${ghostButtonClass} ml-auto min-h-11 shrink-0 md:min-h-0 md:py-1.5 ${onlyOne ? 'cursor-not-allowed opacity-40 hover:bg-transparent! hover:text-muted!' : 'hover:border-rose/40 hover:text-rose!'}`}
              >
                Remove
              </button>
            </li>
          ))}
          {passkeys.length === 0 && <li className="py-2.5 text-sm text-faint">No passkeys. You sign in with email links.</li>}
        </ul>
      )}
      {onlyOne && (
        <p id={lastId} className="mt-2 px-2 text-xs text-faint">
          {LAST_PASSKEY}
        </p>
      )}
      {problem && (
        <p role="alert" className="mt-3 px-2 text-sm text-rose">
          {problem}
        </p>
      )}
      <button ref={addRef} type="button" className={`${ghostButtonClass} mt-4 min-h-11 md:min-h-0`} onClick={() => void add()} disabled={adding}>
        {adding ? 'Adding…' : 'Add a passkey'}
      </button>
      {removing && <RemovePasskeyDialog passkey={removing} onConfirm={() => remove(removing)} onClose={() => setRemoving(null)} fallbackFocus={() => addRef.current} />}
    </SettingsSection>
  );
}

function RemovePasskeyDialog({ passkey, onConfirm, onClose, fallbackFocus }: {
  passkey: PasskeyInfo;
  onConfirm(): Promise<void>;
  onClose(): void;
  fallbackFocus(): HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Remove passkey?" onClose={onClose} fallbackFocus={fallbackFocus}>
      <p className="mb-2 text-sm leading-relaxed text-muted">
        <span className="font-medium text-fg">{passkey.name}</span> will no longer sign you in. Devices signed in with this passkey will be signed out.
      </p>
      {passkey.current && <p className="mb-2 text-sm leading-relaxed text-muted">This device stays signed in.</p>}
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
          Remove passkey
        </button>
      </div>
    </Dialog>
  );
}
