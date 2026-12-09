import { useState } from 'react';
import { buttonClass, ghostButtonClass } from '../ui/classes';
import { AuthCard } from '../ui/screens';
import { messageOf } from '../ui/toast';
import { addPasskey } from './passkey';

/** "You're signed in": offers a passkey for this device, then `onDone` (after adding one, or on "Skip for now"). */
export function PasskeyOffer({ onDone }: { onDone(): void | Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function registerPasskey() {
    setBusy(true);
    setError(null);
    try {
      await addPasskey();
      await onDone();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="You're signed in">
      <p className="mb-6 text-sm text-muted">Add a passkey so this device signs in with Face ID or Touch ID next time.</p>
      <div className="flex gap-2">
        <button type="button" className={buttonClass} onClick={registerPasskey} disabled={busy}>
          Add passkey
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => void onDone()} disabled={busy}>
          Skip for now
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-4 text-sm text-rose">
          {error}
        </p>
      )}
    </AuthCard>
  );
}
