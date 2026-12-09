import type { Env } from '../env';
import { HttpError } from '../http';

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export async function sendEmail(env: Env, mail: OutgoingEmail): Promise<void> {
  if (env.EMAIL_MODE === 'outbox') {
    await env.DB.prepare('INSERT INTO emailOutbox (id, toAddress, subject, text, html, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), mail.to, mail.subject, mail.text, mail.html, Date.now())
      .run();
    return;
  }
  if (!env.RESEND_API_KEY) throw new HttpError(503, 'email_unavailable', "Email sign-in isn't set up yet. Use your passkey.");
  const failed = new HttpError(503, 'email_failed', "We couldn't send the email. Try again in a minute.");
  let res: Response;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    // FM-107: a network error or the 15 s timeout is the same answer as a non-OK reply, not a 500.
    console.error('resend send failed', err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    throw failed;
  }
  if (!res.ok) {
    console.error('resend send failed', res.status, await res.text().catch(() => ''));
    throw failed;
  }
}

export async function latestOutbox(env: Env, to: string) {
  return env.DB.prepare(
    'SELECT toAddress AS "to", subject, text, createdAt FROM emailOutbox WHERE toAddress = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1',
  )
    .bind(to)
    .first<{ to: string; subject: string; text: string; createdAt: number }>();
}
