import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { limitChallenges, passkeyLimitPerIp } from '../worker/auth/passkeys';
import { sha256Hex } from '../worker/http';
import { post, signIn } from './helpers';
import { virtualAuthenticator } from './virtual-authenticator';

function challengeCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  expect(header).toMatch(/^slate_chal=/);
  return header.split(';')[0];
}

describe('passkeys', () => {
  it('registration options require a session', async () => {
    const res = await post('/api/auth/passkey/register/options', {});
    expect(res.status).toBe(401);
  });

  it('registration options name the RP and the user and require user verification', async () => {
    const { cookie, email } = await signIn();
    const res = await post('/api/auth/passkey/register/options', {}, { Cookie: cookie });
    expect(res.status).toBe(200);
    challengeCookie(res);
    const options = (await res.json()) as { rp: { id: string; name: string }; user: { name: string }; challenge: string; authenticatorSelection: { userVerification: string; residentKey: string } };
    expect(options.rp).toEqual({ id: 'slate.test', name: 'Slate' });
    expect(options.user.name).toBe(email);
    expect(options.authenticatorSelection).toMatchObject({ userVerification: 'required', residentKey: 'required' });
    expect(options.challenge.length).toBeGreaterThan(20);
  });

  it('login options work without a session and set a challenge cookie', async () => {
    const res = await post('/api/auth/passkey/login/options', {});
    expect(res.status).toBe(200);
    challengeCookie(res);
    expect(await res.json()).toMatchObject({ rpId: 'slate.test', userVerification: 'required' });
  });

  it('login verify without a challenge cookie asks to start again', async () => {
    const res = await post('/api/auth/passkey/login/verify', { response: { id: 'x', rawId: 'x', type: 'public-key', response: {} } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'challenge_missing', message: 'Start the passkey step again.' });
  });

  it('FM-24: a credential Slate does not know is refused with a way forward', async () => {
    const options = await post('/api/auth/passkey/login/options', {});
    const res = await post(
      '/api/auth/passkey/login/verify',
      { response: { id: 'unknown-credential', rawId: 'unknown-credential', type: 'public-key', response: {} } },
      { Cookie: challengeCookie(options) },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'passkey_unknown', message: "This passkey isn't registered with Slate. Sign in with an email link instead." });
  });

  // Counter-regression rejection itself is enforced inside @simplewebauthn/server; the success path is covered by the E2E virtual-authenticator suite.
  it('FM-25: any library verification failure maps to passkey_invalid, and the challenge is single-use', async () => {
    const { user } = await signIn();
    await env.DB.prepare('INSERT INTO passkeys (id, userId, publicKey, counter, transports, name, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind('known-credential', user.id, 'AAAA', 5, '[]', 'Test', Date.now())
      .run();
    const options = await post('/api/auth/passkey/login/options', {});
    const chal = challengeCookie(options);
    const body = { response: { id: 'known-credential', rawId: 'known-credential', type: 'public-key', response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' } } };
    const res = await post('/api/auth/passkey/login/verify', body, { Cookie: chal });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'passkey_invalid', message: "That passkey couldn't be verified. Try again." });
    const replay = await post('/api/auth/passkey/login/verify', body, { Cookie: chal });
    expect(await replay.json()).toMatchObject({ error: 'challenge_expired' });
  });

  const randomIp = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

  it('login options are rate-limited per IP: a spent bucket gets 429 with a way forward', async () => {
    const ip = randomIp();
    // Spend the configured limit directly rather than with a thousand requests.
    await env.DB.prepare('INSERT INTO rateLimits (bucket, count, expiresAt) VALUES (?, ?, ?)')
      .bind(`passkey-ip:${ip}`, passkeyLimitPerIp(env), Date.now() + 60_000)
      .run();
    const limited = await post('/api/auth/passkey/login/options', {}, { 'CF-Connecting-IP': ip });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited', message: 'Too many passkey attempts. Try again in a few minutes.' });
    const other = await post('/api/auth/passkey/login/options', {}, { 'CF-Connecting-IP': randomIp() });
    expect(other.status).toBe(200);
  });

  it('the per-IP limit honours PASSKEY_LIMIT_PER_IP', async () => {
    const req = new Request('https://slate.test/', { headers: { 'CF-Connecting-IP': randomIp() } });
    const three = { ...env, PASSKEY_LIMIT_PER_IP: '3' };
    for (let i = 0; i < 3; i++) await limitChallenges(req, three);
    await expect(limitChallenges(req, three)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    expect(passkeyLimitPerIp(env)).toBe(1000); // the test bindings set it high, like local dev and E2E
  });

  it('the per-IP limit defaults to 30 when PASSKEY_LIMIT_PER_IP is unset or not a positive integer', async () => {
    for (const value of [undefined, '', 'abc', '0', '-5', '2.5']) expect(passkeyLimitPerIp({ PASSKEY_LIMIT_PER_IP: value })).toBe(30);
    const req = new Request('https://slate.test/', { headers: { 'CF-Connecting-IP': randomIp() } });
    const unset = { ...env, PASSKEY_LIMIT_PER_IP: undefined };
    for (let i = 0; i < 30; i++) await limitChallenges(req, unset);
    await expect(limitChallenges(req, unset)).rejects.toMatchObject({ status: 429 });
  });

  it('expired challenge rows are purged when a new challenge is saved', async () => {
    await env.DB.prepare('INSERT INTO authChallenges (id, challenge, purpose, userId, expiresAt) VALUES (?, ?, ?, ?, ?)')
      .bind('stale-challenge', 'c', 'login', null, 0)
      .run();
    const res = await post('/api/auth/passkey/login/options', {}, { 'CF-Connecting-IP': '10.9.9.9' });
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('SELECT id FROM authChallenges WHERE id = ?').bind('stale-challenge').first();
    expect(row).toBeNull();
  });

  it('a duplicate registered between check and insert is passkey_exists, not a 500 (FM-100)', async () => {
    const me = await signIn();
    const ip = { 'CF-Connecting-IP': '10.9.9.10' };
    const key = await virtualAuthenticator();
    const options = await post('/api/auth/passkey/register/options', {}, { Cookie: me.cookie, ...ip });
    const challenge = ((await options.json()) as { challenge: string }).challenge;
    // The same credential lands from another request after options, before this verify's insert.
    await env.DB.prepare('INSERT INTO passkeys (id, userId, publicKey, counter, transports, name, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(key.credentialId, me.user.id, 'AAAA', 0, '[]', 'Raced', Date.now())
      .run();
    const res = await post(
      '/api/auth/passkey/register/verify',
      { response: await key.register(challenge), name: 'Second' },
      { Cookie: `${me.cookie}; ${options.headers.get('set-cookie')!.split(';')[0]}`, ...ip },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'passkey_exists', message: 'This passkey is already registered. Sign in with it instead.' });
    const row = await env.DB.prepare('SELECT name FROM passkeys WHERE id = ?').bind(key.credentialId).first<{ name: string }>();
    expect(row!.name).toBe('Raced');
    const sid = await sha256Hex(me.cookie.split('=')[1]);
    const session = await env.DB.prepare('SELECT passkeyId FROM sessions WHERE id = ?').bind(sid).first<{ passkeyId: string | null }>();
    expect(session!.passkeyId).toBeNull();
  });
});
