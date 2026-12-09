import { SELF, env } from 'cloudflare:test';
import { expect } from 'vitest';
import { DEFAULT_STATUSES } from '../shared/defaults';
import { newId } from '../shared/ids';
import type { ServerMessage, SocketAttachment } from '../shared/protocol';
import type { Viewer } from '../shared/access';
import type { Actor } from '../shared/tx';

export const actor: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };
/** The caller role every test mutation passes unless it is testing roles. */
export const OWNER = 'owner' as const;
/** The viewer every test mutation passes unless it is testing project access: the owner, who sees every project. */
export const SEES_ALL: Viewer = { userId: actor.id, role: 'owner' };

export function freshWorkspace() {
  const id = newId();
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(id));
  return { stub, info: { id, name: 'Test', slug: `t-${id.slice(-12)}` } };
}

export async function createProject(stub: ReturnType<typeof freshWorkspace>['stub'], key = 'EVERDRIFT') {
  const id = newId();
  const result = await stub.mutate(
    { mid: newId(), name: 'project.create', args: { id, name: key, key, statusIds: DEFAULT_STATUSES.map(() => newId()) } },
    actor, OWNER, SEES_ALL,
  );
  expect(result.ok).toBe(true);
  return id;
}

export interface TestSocket {
  send(message: unknown): void;
  next<T extends ServerMessage['t']>(t: T, timeoutMs?: number): Promise<Extract<ServerMessage, { t: T }>>;
  count(t: ServerMessage['t']): number;
  closed(timeoutMs?: number): Promise<number>;
  /** Closes from the client's end. */
  close(code?: number): void;
}

export function wrapSocket(ws: WebSocket): TestSocket {
  ws.accept();
  const inbox: ServerMessage[] = [];
  let closeCode: number | null = null;
  ws.addEventListener('message', (e) => {
    inbox.push(JSON.parse(e.data as string) as ServerMessage);
  });
  ws.addEventListener('close', (e) => {
    closeCode = e.code;
  });
  async function until<T>(get: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = get();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; inbox: ${JSON.stringify(inbox)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return {
    send: (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
    next: (t, timeoutMs = 2000) =>
      until(() => {
        const i = inbox.findIndex((m) => m.t === t);
        return i >= 0 ? (inbox.splice(i, 1)[0] as never) : undefined;
      }, t, timeoutMs),
    count: (t) => inbox.filter((m) => m.t === t).length,
    closed: (timeoutMs = 2000) => until(() => closeCode ?? undefined, 'close', timeoutMs),
    close: (code = 1000) => ws.close(code),
  };
}

export async function connectDo(stub: ReturnType<typeof freshWorkspace>['stub'], overrides: Partial<SocketAttachment> = {}) {
  const attachment: SocketAttachment = { actor, sessionId: 'session-1', sessionExpiresAt: Date.now() + 60_000, ready: false, role: 'owner', ...overrides };
  const res = await stub.fetch('https://do/connect', {
    headers: { Upgrade: 'websocket', 'x-slate-attachment': JSON.stringify(attachment) },
  });
  expect(res.status).toBe(101);
  return wrapSocket(res.webSocket!);
}

export const ORIGIN = 'https://slate.test';

export function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}

export function uniqueEmail(tag: string) {
  return `${tag}-${crypto.randomUUID().slice(0, 8)}@slate.test`;
}

export async function latestToken(email: string): Promise<string> {
  const row = await env.DB.prepare('SELECT text FROM emailOutbox WHERE toAddress = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1')
    .bind(email)
    .first<{ text: string }>();
  const match = row?.text.match(/#token=([\w-]+)/);
  if (!match) throw new Error(`no sign-in email for ${email}`);
  return match[1];
}

export async function signIn(email = uniqueEmail('user')) {
  const requested = await post('/api/auth/email-link', { email });
  expect(requested.status).toBe(200);
  const verified = await post('/api/auth/email-link/verify', { token: await latestToken(email) });
  expect(verified.status).toBe(200);
  const cookie = verified.headers.get('set-cookie')!.split(';')[0];
  const body = (await verified.json()) as { user: { id: string; email: string; name: string }; workspaces: { id: string; name: string; slug: string; role: string }[] };
  return { email, cookie, ...body };
}

export function del(path: string, headers: Record<string, string> = {}) {
  return SELF.fetch(`${ORIGIN}${path}`, { method: 'DELETE', headers: { Origin: ORIGIN, ...headers } });
}

export async function createToken(cookie: string, slug: string, name = 'Test token', access?: 'read' | 'edit' | 'manage'): Promise<string> {
  const res = await post('/api/tokens', { name, workspaceSlug: slug, ...(access ? { access } : {}) }, { Cookie: cookie });
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

/** JSON-RPC over the MCP Streamable HTTP endpoint (stateless, JSON responses). */
export async function mcp(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await SELF.fetch(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      // SELF.fetch sends no Host header, which the MCP handler's DNS-rebinding guard rejects; real requests always carry one.
      Host: new URL(ORIGIN).host,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
  });
  expect(res.status).toBe(200);
  // The SDK's stateless 2025-era leg answers over SSE (one `message` event) whatever responseMode says; accept either.
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text;
  return JSON.parse(json) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
}

export async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const body = await mcp(token, 'tools/call', { name, arguments: args });
  if (body.error) throw new Error(`tools/call ${name} failed: ${body.error.message}`);
  return body.result as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ type: string; text: string }> };
}

export async function seedProject(workspaceId: string, name: string, key: string): Promise<string> {
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
  const id = newId();
  const r = await stub.mutate({ mid: newId(), name: 'project.create', args: { id, name, key, statusIds: DEFAULT_STATUSES.map(() => newId()) } }, actor, OWNER, SEES_ALL);
  expect(r.ok).toBe(true);
  return id;
}

export async function seedIssue(workspaceId: string, projectId: string, title: string): Promise<string> {
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
  const id = newId();
  const r = await stub.mutate({ mid: newId(), name: 'issue.create', args: { id, projectId, title } }, actor, OWNER, SEES_ALL);
  expect(r.ok).toBe(true);
  return id;
}
