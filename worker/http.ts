import * as v from 'valibot';
import type { Env } from './env';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What a workspace's Durable Object throws (and refuses with) once it is being deleted, or gone (FM-121). */
export const WORKSPACE_DELETED = 'This workspace was deleted.';

export function errorJson(err: unknown): Response {
  if (err instanceof HttpError) return Response.json({ error: err.code, message: err.message }, { status: err.status });
  // From the Durable Object (RPC keeps the message): the client takes the lost-access path (FM-116), not an error page.
  if (err instanceof Error && err.message === WORKSPACE_DELETED) return Response.json({ error: 'not_found', message: WORKSPACE_DELETED }, { status: 404 });
  console.error('unhandled error', err instanceof Error ? err.stack : String(err));
  return Response.json({ error: 'internal', message: 'Something went wrong. Try again.' }, { status: 500 });
}

export function allowedOrigins(env: Env): string[] {
  return env.APP_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
}

/** FM-28: state-changing requests and socket upgrades must come from our own pages. */
export function assertSameOrigin(req: Request, env: Env): string {
  const origin = req.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) {
    throw new HttpError(403, 'forbidden_origin', 'This request came from an unexpected origin.');
  }
  return origin;
}

const INVALID_BODY = "That request wasn't valid.";

export async function readBody<S extends v.GenericSchema>(req: Request, schema: S): Promise<v.InferOutput<S>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new HttpError(400, 'invalid', 'Send a JSON body.');
  }
  // FM-107: a schema's or action's own message wins; Valibot's defaults (which "Invalid type: Expected ..." come from) become ours.
  const result = v.safeParse(schema, raw, { message: INVALID_BODY });
  if (!result.success) throw new HttpError(400, 'invalid', [...new Set(result.issues.map((i) => i.message))].join('; '));
  return result.output;
}

export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get('Cookie') ?? '').split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

export function cookie(name: string, value: string, opts: { maxAge: number; path?: string; sameSite?: 'Lax' | 'Strict' }): string {
  return `${name}=${value}; Path=${opts.path ?? '/'}; HttpOnly; Secure; SameSite=${opts.sameSite ?? 'Lax'}; Max-Age=${opts.maxAge}`;
}
