import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ApiError, api, forgetMe, type Me } from '../api';
import { openPersist } from '../sync/persist';
import { endSessionAndWipe } from '../sync/signout-intent';
import { buttonClass, ghostButtonClass } from '../ui/classes';
import { AuthCard } from '../ui/screens';
import { messageOf } from '../ui/toast';
import { PasskeyOffer } from './PasskeyOffer';

interface Accepted extends Me {
  workspace: { slug: string };
  /** True when the accept signed this browser in (a new session), so a passkey is offered. */
  signedIn: boolean;
}

type Screen =
  | { kind: 'working' }
  | { kind: 'failed'; message: string }
  /** Signed in as another account: the server's sentence names both addresses. */
  | { kind: 'other'; message: string }
  | { kind: 'passkey'; slug: string };

/** `/invite#token=…`: accepts the invite, then lands in the workspace (offering a passkey first when it signed someone in). */
export function InvitePage() {
  const navigate = useNavigate();
  const started = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const [screen, setScreen] = useState<Screen>({ kind: 'working' });
  const [busy, setBusy] = useState(false);

  const enter = (slug: string) => navigate({ to: '/w/$slug', params: { slug } });

  async function accept(token: string) {
    try {
      const done = await api<Accepted>('/api/invites/accept', { json: { token } });
      forgetMe(); // the remembered /api/me names the old set of workspaces, or the old person
      if (done.signedIn) setScreen({ kind: 'passkey', slug: done.workspace.slug });
      else await enter(done.workspace.slug);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'invite_other_account') setScreen({ kind: 'other', message: e.message });
      else setScreen({ kind: 'failed', message: messageOf(e) });
    }
  }

  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; the token works once
    started.current = true;
    const token = new URLSearchParams(location.hash.slice(1)).get('token');
    history.replaceState(null, '', '/invite');
    if (!token) {
      setScreen({ kind: 'failed', message: 'This invite link is incomplete. Ask for a new one.' });
      return;
    }
    tokenRef.current = token;
    void accept(token);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once
  }, []);

  /** Signs the current account out the way Sign out does (its local data goes), then accepts as the invited address. */
  async function signOutAndAccept() {
    const token = tokenRef.current;
    if (!token) return;
    setBusy(true);
    try {
      const { user } = await api<Me>('/api/me');
      const ended = await endSessionAndWipe(user.id, async () => void (await (await openPersist(user.id))?.destroy()));
      if (!ended.ok) throw ended.error;
      forgetMe();
    } catch (e) {
      setScreen({ kind: 'other', message: `Couldn't sign out: ${messageOf(e)}` });
      setBusy(false);
      return;
    }
    setScreen({ kind: 'working' });
    await accept(token);
    setBusy(false);
  }

  if (screen.kind === 'passkey') return <PasskeyOffer onDone={() => enter(screen.slug)} />;
  if (screen.kind === 'working') return <AuthCard title="Joining the workspace…">{null}</AuthCard>;
  if (screen.kind === 'other') {
    return (
      <AuthCard title="This invite is for someone else">
        <p role="alert" className="mb-6 text-sm text-muted">
          {screen.message}
        </p>
        <button type="button" className={buttonClass} onClick={() => void signOutAndAccept()} disabled={busy}>
          Sign out and accept
        </button>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Couldn't use this invite">
      <p role="alert" className="mb-6 text-sm text-rose">
        {screen.message}
      </p>
      <Link to="/" className={ghostButtonClass}>
        Back to Slate
      </Link>
    </AuthCard>
  );
}
