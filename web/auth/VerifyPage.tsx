import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { safeNext } from '../../shared/next';
import { api, forgetMe, type Me } from '../api';
import { ghostButtonClass } from '../ui/classes';
import { AuthCard } from '../ui/screens';
import { messageOf } from '../ui/toast';
import { PasskeyOffer } from './PasskeyOffer';

export function VerifyPage() {
  const navigate = useNavigate();
  const started = useRef(false);
  const nextRef = useRef<string | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; the token works once
    started.current = true;
    const params = new URLSearchParams(location.hash.slice(1));
    const token = params.get('token');
    nextRef.current = safeNext(params.get('next'));
    history.replaceState(null, '', '/verify');
    if (!token) {
      setError('This sign-in link is incomplete. Request a new one.');
      return;
    }
    api<Me>('/api/auth/email-link/verify', { json: { token } }).then(
      (signedIn) => {
        forgetMe(); // a new sign-in: whoever was remembered before is not who is signed in now
        setMe(signedIn);
      },
      (e) => setError(messageOf(e)),
    );
  }, []);

  const enter = async () => {
    if (nextRef.current) {
      location.assign(nextRef.current);
      return;
    }
    await navigate({ to: '/w/$slug', params: { slug: me!.workspaces[0].slug } });
  };

  if (error && !me) {
    return (
      <AuthCard title="Couldn't sign you in">
        <p role="alert" className="mb-6 text-sm text-rose">
          {error}
        </p>
        <Link to="/login" className={ghostButtonClass}>
          Back to sign in
        </Link>
      </AuthCard>
    );
  }
  if (!me) return <AuthCard title="Signing you in…">{null}</AuthCard>;
  return <PasskeyOffer onDone={enter} />;
}
