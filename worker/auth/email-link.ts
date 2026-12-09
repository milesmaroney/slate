import * as v from 'valibot';
import { ensureUser, workspacesFor } from '../directory';
import type { Env } from '../env';
import { HttpError, assertSameOrigin, randomToken, readBody, sha256Hex } from '../http';
import { safeNext } from '../../shared/next';
import { sendEmail } from './email';
import { allow } from './rate-limit';
import { createSession } from './session';

const LINK_TTL = 15 * 60_000;
/** An email address as every sign-in path reads it: trimmed and lowercased (FM-112 compares invites the same way). */
export const EmailAddress = v.pipe(v.string(), v.trim(), v.toLowerCase(), v.maxLength(254, 'Enter a valid email address.'), v.email('Enter a valid email address.'));
const EmailBody = v.object({
  email: EmailAddress,
  /** Where to land after signing in (e.g. an /authorize URL); only same-origin paths survive `safeNext`. */
  next: v.optional(v.pipe(v.string(), v.maxLength(2048, 'That return address is too long.'))),
});
export const TokenBody = v.object({ token: v.pipe(v.string(), v.minLength(20), v.maxLength(100)) });

export function signupAllowed(env: Env, email: string): boolean {
  return env.SIGNUP_ALLOWLIST.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .some((rule) => (rule.startsWith('*@') ? email.endsWith(rule.slice(1)) : rule === email));
}

export async function requestEmailLink(req: Request, env: Env): Promise<Response> {
  const origin = assertSameOrigin(req, env);
  const { email, next: rawNext } = await readBody(req, EmailBody);
  const ip = req.headers.get('CF-Connecting-IP') ?? 'local';
  const limited =
    !(await allow(env.DB, `link-email:${email}`, 3, 15 * 60_000)) ||
    !(await allow(env.DB, `link-ip:${ip}`, Number(env.LINK_LIMIT_PER_IP), 60 * 60_000));
  if (limited) throw new HttpError(429, 'rate_limited', 'Too many sign-in links requested. Try again in 15 minutes.');

  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (!user && !signupAllowed(env, email)) return Response.json({ ok: true }); // FM-27: no account probing

  const token = randomToken();
  const now = Date.now();
  await env.DB.prepare('INSERT INTO emailLinks (tokenHash, email, createdAt, expiresAt, usedAt) VALUES (?, ?, ?, ?, NULL)')
    .bind(await sha256Hex(token), email, now, now + LINK_TTL)
    .run();
  // The token rides in the fragment so it never reaches server logs or link-preview fetchers.
  let link = `${origin}/verify#token=${token}`;
  const next = safeNext(rawNext);
  if (next) link += `&next=${encodeURIComponent(next)}`;
  await sendEmail(env, {
    to: email,
    subject: 'Your Slate sign-in link',
    text: `Sign in to Slate: ${link}\n\nThis link works once and expires in 15 minutes.`,
    html: `<p><a href="${link}">Sign in to Slate</a></p><p>This link works once and expires in 15 minutes.</p>`,
  });
  return Response.json({ ok: true });
}

export async function verifyEmailLink(req: Request, env: Env): Promise<Response> {
  assertSameOrigin(req, env);
  const { token } = await readBody(req, TokenBody);
  const hash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT email, expiresAt, usedAt FROM emailLinks WHERE tokenHash = ?')
    .bind(hash)
    .first<{ email: string; expiresAt: number; usedAt: number | null }>();
  const used = new HttpError(400, 'link_used', 'This sign-in link was already used. Request a new one.');
  if (!row) throw new HttpError(400, 'link_invalid', "This sign-in link isn't valid. Request a new one.");
  if (row.usedAt !== null) throw used;
  if (row.expiresAt <= now) throw new HttpError(400, 'link_expired', 'This sign-in link expired. Request a new one.');
  const claim = await env.DB.prepare('UPDATE emailLinks SET usedAt = ? WHERE tokenHash = ? AND usedAt IS NULL').bind(now, hash).run();
  if (claim.meta.changes === 0) throw used;

  const user = await ensureUser(env, row.email);
  const setCookie = await createSession(env, user.id, req.headers.get('User-Agent'));
  return Response.json({ user, workspaces: await workspacesFor(env, user.id) }, { headers: { 'Set-Cookie': setCookie } });
}
