import { SELF, env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as v from 'valibot';
import { sendEmail } from '../worker/auth/email';
import { HttpError, readBody } from '../worker/http';
import { ORIGIN, latestToken, post, signIn, uniqueEmail } from './helpers';

const me = (cookie?: string) => SELF.fetch(`${ORIGIN}/api/me`, { headers: cookie ? { Cookie: cookie } : {} });

describe('email-link sign-in', () => {
  it('signs up a new user with a personal workspace and a working session', async () => {
    const { cookie, user, workspaces, email } = await signIn();
    expect(user.email).toBe(email);
    expect(workspaces).toMatchObject([{ name: 'Personal', role: 'owner' }]);
    const res = await me(cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user, workspaces });
  });

  it('FM-23: a second link for the same email signs into the same account (another device)', async () => {
    const first = await signIn();
    const second = await signIn(first.email);
    expect(second.user.id).toBe(first.user.id);
    expect(second.workspaces).toEqual(first.workspaces);
  });

  it('FM-23: a link works once', async () => {
    const email = uniqueEmail('once');
    await post('/api/auth/email-link', { email });
    const token = await latestToken(email);
    expect((await post('/api/auth/email-link/verify', { token })).status).toBe(200);
    const again = await post('/api/auth/email-link/verify', { token });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: 'link_used', message: 'This sign-in link was already used. Request a new one.' });
  });

  it('FM-23: an expired link is refused', async () => {
    const email = uniqueEmail('expired');
    await post('/api/auth/email-link', { email });
    const token = await latestToken(email);
    await env.DB.prepare('UPDATE emailLinks SET expiresAt = 0 WHERE email = ?').bind(email).run();
    const res = await post('/api/auth/email-link/verify', { token });
    expect(await res.json()).toEqual({ error: 'link_expired', message: 'This sign-in link expired. Request a new one.' });
  });

  it('refuses an unknown token', async () => {
    const res = await post('/api/auth/email-link/verify', { token: 'x'.repeat(43) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'link_invalid' });
  });

  it('FM-26: the fourth link for one email within 15 minutes is rate limited', async () => {
    const email = uniqueEmail('limit');
    for (let i = 0; i < 3; i++) expect((await post('/api/auth/email-link', { email })).status).toBe(200);
    const res = await post('/api/auth/email-link', { email });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'rate_limited', message: 'Too many sign-in links requested. Try again in 15 minutes.' });
  });

  it('FM-27: an email outside the allowlist gets a generic ok and no email', async () => {
    const res = await post('/api/auth/email-link', { email: 'stranger@example.com' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const row = await env.DB.prepare('SELECT 1 FROM emailOutbox WHERE toAddress = ?').bind('stranger@example.com').first();
    expect(row).toBeNull();
  });

  it('FM-28: requests without our Origin are refused', async () => {
    const email = uniqueEmail('origin');
    const missing = await SELF.fetch(`${ORIGIN}/api/auth/email-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    expect(missing.status).toBe(403);
    const foreign = await post('/api/auth/email-link', { email }, { Origin: 'https://evil.test' });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ error: 'forbidden_origin' });
  });

  it('rejects malformed email addresses with a clear message', async () => {
    const res = await post('/api/auth/email-link', { email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid', message: 'Enter a valid email address.' });
  });

  it('GET /api/me without a session is 401; sign-out ends the session', async () => {
    expect((await me()).status).toBe(401);
    const { cookie } = await signIn();
    const out = await post('/api/auth/signout', {}, { Cookie: cookie });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await me(cookie)).status).toBe(401);
  });

  it('sign-out still ends the session and clears the cookie when closing a workspace’s sockets fails', async () => {
    const { cookie } = await signIn();
    const get = vi.spyOn(env.WORKSPACE, 'get').mockImplementation(
      () => ({ closeSession: () => Promise.reject(new Error('Durable Object unavailable')) }) as never,
    );
    try {
      const out = await post('/api/auth/signout', {}, { Cookie: cookie });
      expect(get).toHaveBeenCalled();
      expect(out.status).toBe(200);
      expect(await out.json()).toEqual({ ok: true });
      expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    } finally {
      get.mockRestore();
    }
    expect((await me(cookie)).status).toBe(401);
  });

  it('exposes the latest outbox email in outbox mode', async () => {
    const email = uniqueEmail('outbox');
    await post('/api/auth/email-link', { email });
    const res = await SELF.fetch(`${ORIGIN}/api/dev/outbox?to=${encodeURIComponent(email)}`);
    const mail = (await res.json()) as { to: string; subject: string; text: string };
    expect(mail).toMatchObject({ to: email, subject: 'Your Slate sign-in link' });
    expect(mail.text).toMatch(/^Sign in to Slate: https:\/\/slate\.test\/verify#token=[\w-]+/);
  });
});

describe('FM-107: error text a person can use', () => {
  const resendEnv = { ...env, EMAIL_MODE: 'resend' as const, RESEND_API_KEY: 'x' };
  const mail = { to: 'a@slate.test', subject: 's', text: 't', html: '<p>t</p>' };
  const failed = { status: 503, code: 'email_failed', message: "We couldn't send the email. Try again in a minute." };
  afterEach(() => {
    vi.restoreAllMocks(); // the email tests' fetch and console spies, even when an assertion fails
  });

  it('an unreachable email provider is a 503 email_failed', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('network'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendEmail(resendEnv, mail)).rejects.toMatchObject(failed);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('an email provider that times out is a 503 email_failed', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(timeout);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await sendEmail(resendEnv, mail).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject(failed);
  });

  it('a malformed body gets Slate\'s text, never a Valibot default', async () => {
    for (const body of [{}, { token: 5 }]) {
      const res = await post('/api/auth/email-link/verify', body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid', message: "That request wasn't valid." });
    }
  });

  it('a schema\'s own message still wins', async () => {
    const res = await post('/api/auth/email-link', { email: 'nope' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid', message: 'Enter a valid email address.' });
  });

  it('mixes custom and fallback messages without duplicates', async () => {
    const req = (body: unknown) => new Request('https://slate.test/x', { method: 'POST', body: JSON.stringify(body) });
    const two = v.object({ a: v.pipe(v.string(), v.minLength(3, 'Too short.')), b: v.pipe(v.string(), v.minLength(3, 'Too short.')) });
    await expect(readBody(req({ a: 'x', b: 'y' }), two)).rejects.toMatchObject({ message: 'Too short.' });
    await expect(readBody(req({ a: 'x', b: 5 }), two)).rejects.toMatchObject({ message: "Too short.; That request wasn't valid." });
    await expect(readBody(req({ a: 1, b: 2 }), two)).rejects.toMatchObject({ message: "That request wasn't valid." });
  });
});
