import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { safeNext } from '../../shared/next';
import { api } from '../api';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { AuthCard } from '../ui/screens';
import { messageOf } from '../ui/toast';
import { signInWithPasskey } from './passkey';

export function LoginPage() {
  const navigate = useNavigate();
  // Set when an OAuth consent (or another same-origin page) sent the person here to sign in first.
  const next = safeNext(new URLSearchParams(location.search).get('next'));
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function passkey() {
    setError(null);
    setBusy(true);
    try {
      const me = await signInWithPasskey();
      if (next) {
        location.assign(next);
        return;
      }
      await navigate({ to: '/w/$slug', params: { slug: me.workspaces[0].slug } });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function sendLink(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api('/api/auth/email-link', { json: { email, next: next ?? undefined } });
      setSent(true);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Sign in to Slate">
      <button type="button" className={`${buttonClass} w-full`} onClick={passkey} disabled={busy}>
        Sign in with passkey
      </button>
      <div className="my-5 flex items-center gap-3 text-xs text-faint">
        <span className="h-px flex-1 bg-line" />
        or
        <span className="h-px flex-1 bg-line" />
      </div>
      {sent ? (
        <p role="status" className="text-sm text-muted">
          Check your email for a sign-in link.
        </p>
      ) : (
        <form onSubmit={sendLink}>
          <Field label="Email">
            <input className={inputClass} type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <button type="submit" className={`${ghostButtonClass} w-full`} disabled={busy}>
            Email me a sign-in link
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-4 text-sm text-rose">
          {error}
        </p>
      )}
    </AuthCard>
  );
}
