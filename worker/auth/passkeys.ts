import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers';
import * as v from 'valibot';
import { workspacesFor } from '../directory';
import type { Env } from '../env';
import { HttpError, allowedOrigins, assertSameOrigin, cookie, randomToken, readBody, readCookie } from '../http';
import { noHiddenChars, visibleChar } from '../../shared/names';
import { PASSKEY_NAME_REQUIRED } from './passkey-admin';
import { allow } from './rate-limit';
import { createSession, requireSession, type SessionUser } from './session';

const CHALLENGE_COOKIE = 'slate_chal';
const CHALLENGE_TTL = 5 * 60_000;
const ResponseBody = v.object({
  response: v.looseObject({ id: v.string() }),
  name: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(60), visibleChar(PASSKEY_NAME_REQUIRED), noHiddenChars)),
});
const DEFAULT_PASSKEY_LIMIT_PER_IP = 30;
const PASSKEY_IP_WINDOW = 10 * 60_000;
const invalidPasskey = () => new HttpError(400, 'passkey_invalid', "That passkey couldn't be verified. Try again.");

interface PasskeyRow {
  id: string;
  userId: string;
  publicKey: string;
  counter: number;
  transports: string;
}

function transports(json: string): string[] {
  try {
    return JSON.parse(json) as string[];
  } catch {
    return [];
  }
}

function deviceName(req: Request): string {
  const ua = req.headers.get('User-Agent') ?? '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'Mac';
  return 'Passkey';
}

/**
 * Challenges allowed per IP per window. `PASSKEY_LIMIT_PER_IP` overrides the default of 30, like `LINK_LIMIT_PER_IP`:
 * local dev and E2E set it high because the whole suite signs up from one address. Unset or invalid → the default.
 */
export function passkeyLimitPerIp(env: Pick<Env, 'PASSKEY_LIMIT_PER_IP'>): number {
  const n = Number(env.PASSKEY_LIMIT_PER_IP);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_PASSKEY_LIMIT_PER_IP;
}

/** Per-IP cap on challenge creation; keeps the unauthenticated login/options route from growing authChallenges without bound. */
export async function limitChallenges(req: Request, env: Env): Promise<void> {
  const ip = req.headers.get('CF-Connecting-IP') ?? 'local';
  if (!(await allow(env.DB, `passkey-ip:${ip}`, passkeyLimitPerIp(env), PASSKEY_IP_WINDOW))) {
    throw new HttpError(429, 'rate_limited', 'Too many passkey attempts. Try again in a few minutes.');
  }
}

async function saveChallenge(env: Env, challenge: string, purpose: 'register' | 'login', userId: string | null): Promise<string> {
  const id = randomToken();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM authChallenges WHERE expiresAt <= ?').bind(now),
    env.DB.prepare('INSERT INTO authChallenges (id, challenge, purpose, userId, expiresAt) VALUES (?, ?, ?, ?, ?)').bind(id, challenge, purpose, userId, now + CHALLENGE_TTL),
  ]);
  return cookie(CHALLENGE_COOKIE, id, { maxAge: CHALLENGE_TTL / 1000, path: '/api/auth/passkey', sameSite: 'Strict' });
}

/** Single-use: the row is deleted as it is read. */
async function takeChallenge(req: Request, env: Env, purpose: 'register' | 'login') {
  const id = readCookie(req, CHALLENGE_COOKIE);
  if (!id) throw new HttpError(400, 'challenge_missing', 'Start the passkey step again.');
  const row = await env.DB.prepare('DELETE FROM authChallenges WHERE id = ? AND purpose = ? RETURNING challenge, userId, expiresAt')
    .bind(id, purpose)
    .first<{ challenge: string; userId: string | null; expiresAt: number }>();
  if (!row || row.expiresAt <= Date.now()) throw new HttpError(400, 'challenge_expired', 'That passkey request expired. Try again.');
  return row;
}

export async function registrationOptions(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  await limitChallenges(req, env);
  const { results: existing } = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE userId = ?').bind(session.userId).all<PasskeyRow>();
  const options = await generateRegistrationOptions({
    rpName: 'Slate',
    rpID: env.RP_ID,
    userName: session.user.email,
    userDisplayName: session.user.name,
    userID: isoUint8Array.fromUTF8String(session.userId),
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: transports(p.transports) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const setCookie = await saveChallenge(env, options.challenge, 'register', session.userId);
  return Response.json(options, { headers: { 'Set-Cookie': setCookie } });
}

export async function registrationVerify(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const body = await readBody(req, ResponseBody);
  const challenge = await takeChallenge(req, env, 'register');
  if (challenge.userId !== session.userId) throw new HttpError(400, 'challenge_expired', 'That passkey request expired. Try again.');
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge.challenge,
      expectedOrigin: allowedOrigins(env),
      expectedRPID: env.RP_ID,
      requireUserVerification: true,
    });
  } catch {
    throw invalidPasskey();
  }
  if (!verification.verified || !verification.registrationInfo) throw invalidPasskey();
  const { credential } = verification.registrationInfo;
  // No pre-check: two requests can both pass one. The primary key decides, and losing is the same answer as a sequential duplicate (FM-100).
  const inserted = await env.DB.prepare('INSERT INTO passkeys (id, userId, publicKey, counter, transports, name, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
    .bind(
      credential.id,
      session.userId,
      isoBase64URL.fromBuffer(credential.publicKey),
      credential.counter,
      JSON.stringify(credential.transports ?? []),
      body.name || deviceName(req),
      Date.now(),
    )
    .run();
  if (inserted.meta.changes === 0) throw new HttpError(400, 'passkey_exists', 'This passkey is already registered. Sign in with it instead.');
  // An email-link session that adds a passkey is the device holding it, so the list can say "this device" straight
  // away. A passkey session keeps the credential it signed in with (FM-66): if that one is stolen, a thief who adds a
  // key of their own must still be signed out when the owner removes the stolen one.
  await env.DB.prepare('UPDATE sessions SET passkeyId = ? WHERE id = ? AND passkeyId IS NULL').bind(credential.id, session.id).run();
  return Response.json({ ok: true });
}

export async function authenticationOptions(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  await limitChallenges(req, env);
  const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: 'required' });
  const setCookie = await saveChallenge(env, options.challenge, 'login', null);
  return Response.json(options, { headers: { 'Set-Cookie': setCookie } });
}

export async function authenticationVerify(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const body = await readBody(req, ResponseBody);
  const challenge = await takeChallenge(req, env, 'login');
  const passkey = await env.DB.prepare('SELECT id, userId, publicKey, counter, transports FROM passkeys WHERE id = ?')
    .bind(body.response.id)
    .first<PasskeyRow>();
  if (!passkey) throw new HttpError(400, 'passkey_unknown', "This passkey isn't registered with Slate. Sign in with an email link instead.");
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response as unknown as AuthenticationResponseJSON,
      expectedChallenge: challenge.challenge,
      expectedOrigin: allowedOrigins(env),
      expectedRPID: env.RP_ID,
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: isoBase64URL.toBuffer(passkey.publicKey),
        counter: passkey.counter,
        transports: transports(passkey.transports),
      },
    });
  } catch {
    throw invalidPasskey(); // FM-25: includes counter regressions
  }
  if (!verification.verified) throw invalidPasskey();
  await env.DB.prepare('UPDATE passkeys SET counter = ?, lastUsedAt = ? WHERE id = ?')
    .bind(verification.authenticationInfo.newCounter, Date.now(), passkey.id)
    .run();
  const user = await env.DB.prepare('SELECT id, email, name FROM users WHERE id = ?').bind(passkey.userId).first<SessionUser>();
  if (!user) throw new HttpError(400, 'passkey_unknown', "This passkey isn't registered with Slate. Sign in with an email link instead.");
  const setCookie = await createSession(env, user.id, req.headers.get('User-Agent'), passkey.id);
  return Response.json({ user, workspaces: await workspacesFor(env, user.id) }, { headers: { 'Set-Cookie': setCookie } });
}
