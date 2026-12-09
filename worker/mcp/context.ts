import { z } from 'zod';
import { MutationError, type MutationErrorCode } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { MemoryStore } from '../../shared/memory-store';
import type { MutationArgs, MutationName } from '../../shared/mutators';
import { ResolveError } from '../../shared/resolve';
import type { Snapshot } from '../../shared/schema';
import type { Actor } from '../../shared/tx';
import type { Viewer } from '../../shared/access';
import type { Access, CallerRole, Role } from '../../shared/roles';
import { memberList, workspaceStub, type Membership } from '../directory';
import { movedTo } from '../moves';
import type { Env } from '../env';
import { WORKSPACE_DELETED } from '../http';
import { API_TOKEN_CLIENT_PREFIX, type McpProps } from '../oauth/provider';
import type { MutateResult } from '../workspace/do';
import { accessRefusal, effectiveRole, grantLevel } from './access';

export interface ToolContext {
  env: Env;
  props: McpProps;
  actor: Actor;
  workspace: Membership;
  /** What the connection may do (its token's or grant's level). */
  access: Access;
  /** The person's role in the workspace. */
  role: Role;
  /** The role the Durable Object enforces for this call: the lower of the connection's level and the person's role (FM-111). */
  callerRole: CallerRole;
  /** The person behind the call, for what they can see (their D1 role, never the connection's level). */
  viewer: Viewer;
  stub: ReturnType<typeof workspaceStub>;
}

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** A replayed idempotency_key whose original change was something else (another tool, other arguments). */
export const IDEM_REUSED = 'That idempotency_key was already used for a different change. Use a new key.';

/** Bad arguments that the schema can't express (e.g. a status without a project to look it up in). */
export class ToolInputError extends Error {}

/**
 * The caller's workspace, role and connection level in one D1 query, read on every call so a level or role change
 * applies to the next one (FM-110). Throws a ToolInputError when the connection may not call a tool needing `need`.
 */
export async function toolContext(env: Env, props: McpProps, need: Access): Promise<ToolContext> {
  const viaToken = props.clientId.startsWith(API_TOKEN_CLIENT_PREFIX);
  const row = await env.DB.prepare(
    `SELECT w.id, w.name, w.slug, w.kind, m.role,
            CASE WHEN ?3 THEN (SELECT access FROM apiTokens WHERE id = ?4 AND revokedAt IS NULL)
                 ELSE (SELECT access FROM grantAccess WHERE grantId = ?5) END AS level
       FROM workspaces w JOIN memberships m ON m.workspaceId = w.id WHERE w.id = ?1 AND m.userId = ?2`,
  )
    .bind(props.workspaceId, props.userId, viaToken ? 1 : 0, viaToken ? props.clientId.slice(API_TOKEN_CLIENT_PREFIX.length) : '', props.grantId ?? '')
    .first<Membership & { level: Access | null }>();
  if (!row) throw new ResolveError('This connection no longer has access to its Slate workspace. Reconnect the app.');
  const { level: stored, ...workspace } = row;
  // A token with no row to read (it was just deleted) fails closed; a grant with none follows FM-124. A grant whose
  // id didn't reach the props can't be looked up at all, so it fails closed too.
  const access = viaToken ? (stored ?? 'read') : props.grantId ? grantLevel(stored, props) : 'read';
  const refusal = accessRefusal(need, access, workspace.role, viaToken ? 'token' : 'grant');
  if (refusal) throw new ToolInputError(refusal);
  const stub = workspaceStub(env, workspace.id);
  await stub.init({ id: workspace.id, name: workspace.name, slug: workspace.slug }, await memberList(env, workspace.id));
  return {
    env,
    props,
    actor: { kind: 'agent', id: props.clientId, name: props.clientName, userId: props.userId },
    workspace,
    access,
    role: workspace.role,
    callerRole: effectiveRole(access, workspace.role),
    viewer: { userId: props.userId, role: workspace.role },
    stub,
  };
}

export async function loadStore(ctx: ToolContext): Promise<MemoryStore> {
  return (await loadSnapshotStore(ctx)).store;
}

/** The workspace store and the change seq it was read at (insights read history up to that seq). */
export async function loadSnapshotStore(ctx: ToolContext): Promise<{ store: MemoryStore; seq: number }> {
  // DO RPC collapses the snapshot's type once it is large enough, so it is cast.
  const snapshot = (await ctx.stub.snapshot(ctx.viewer)) as unknown as Snapshot;
  return { store: MemoryStore.fromRows(snapshot.rows), seq: snapshot.seq };
}

/**
 * A tool's answer: the summary and the data as JSON in the text, the data again as structuredContent. `textData`
 * replaces the data in the text only, for a tool whose structured answer is too long to repeat (get_milestone's
 * daily series).
 */
export function ok(summary: string, data: Record<string, unknown>, textData: Record<string, unknown> = data): ToolResult {
  return { content: [{ type: 'text', text: `${summary}\n\n\`\`\`json\n${JSON.stringify(textData, null, 2)}\n\`\`\`` }], structuredContent: data };
}

export function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

export async function handle(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ResolveError || e instanceof MutationError || e instanceof ToolInputError) return fail(e.message);
    // The workspace is being deleted (its Durable Object refuses): say so, not "something went wrong".
    if (e instanceof Error && e.message === WORKSPACE_DELETED) return fail(e.message);
    console.error('Slate MCP tool failed', e instanceof Error ? e.stack : String(e));
    return fail('Something went wrong in Slate. Try again.');
  }
}

export const IdemKey = z.string().min(1).max(200).optional().describe('Retry-safe key: repeating a call with the same key within 24 hours returns the original result; reusing a key with different arguments is refused.');

/** JSON with object keys sorted at every level and undefined members dropped, so equal requests hash equally. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x ?? null)).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** The tool call that asked for a write. `issueId` is set per issue by bulk_update_issues. */
export interface ToolCall {
  tool: string;
  input: { idempotency_key?: string };
  issueId?: string;
}

/** SHA-256 hex of the call's canonical JSON (tool + every input except idempotency_key). */
async function fingerprint({ tool, input, issueId }: ToolCall): Promise<string> {
  const { idempotency_key: _key, ...args } = input as Record<string, unknown>;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson({ tool, args, issueId })));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Keys are scoped to the client and the resolved target ('-' for tools that create), so one key reused on a
 * different issue, comment, or project is a separate operation. The DO also stores the mutation name and the call's
 * fingerprint, and refuses a key reused for a different change (another tool, or the same tool with other arguments).
 */
export async function mutate<N extends MutationName>(ctx: ToolContext, name: N, args: MutationArgs<N>, call: ToolCall, target = '-') {
  const key = call.input.idempotency_key;
  const opts = key ? { idempotencyKey: `${ctx.props.clientId}:${target}:${key}`, fingerprint: await fingerprint(call) } : {};
  // The DO's RPC typing collapses the ok:true branch (its Change[] fails the Serializable check); the value is a plain MutateResult.
  const r = (await ctx.stub.mutate({ mid: newId(), name, args }, ctx.actor, ctx.callerRole, ctx.viewer, opts)) as unknown as MutateResult;
  if (!r.ok) throw new MutationError(r.code as MutationErrorCode, r.message);
  return r;
}

/**
 * The mutation the DO recorded for this exact call (same target, key and arguments), or null. One DO read.
 * Lets a tool tell a true retry (of a delete, or of an edit that renamed what the call names) from a fresh call.
 */
export async function appliedMutation(ctx: ToolContext, call: ToolCall, target: string): Promise<string | null> {
  const key = call.input.idempotency_key;
  if (!key) return null;
  const hit = (await ctx.stub.idempotencyHit(`${ctx.props.clientId}:${target}:${key}`)) as { mutation: string; fingerprint: string } | null;
  return hit && hit.fingerprint === (await fingerprint(call)) ? hit.mutation : null;
}

/** Whether this exact call (same mutation, target, key and arguments) already landed, per the DO's idempotency record. */
export async function alreadyApplied<N extends MutationName>(ctx: ToolContext, name: N, call: ToolCall, target: string): Promise<boolean> {
  return (await appliedMutation(ctx, call, target)) === name;
}

/**
 * The row an edit tool already changed under this call's idempotency_key, among `rows`. For a retry of an edit that
 * renamed what the call names: the name no longer resolves, but the DO remembers the call against the row's id.
 */
export async function replayedRow<T extends { id: string }>(ctx: ToolContext, name: MutationName, call: ToolCall, rows: T[], targetOf: (row: T) => string = (r) => r.id): Promise<T | undefined> {
  if (!call.input.idempotency_key) return undefined;
  for (const row of rows) if (await alreadyApplied(ctx, name, call, targetOf(row))) return row;
  return undefined;
}

/** `resolve()`, or, when the name no longer resolves, the row this same call already edited (see replayedRow). */
export async function resolveOrReplayed<T extends { id: string }>(ctx: ToolContext, name: MutationName, call: ToolCall, rows: T[], resolve: () => T): Promise<T> {
  try {
    return resolve();
  } catch (e) {
    if (!(e instanceof ResolveError)) throw e;
    const row = await replayedRow(ctx, name, call, rows);
    if (row) return row;
    throw e;
  }
}

/**
 * Binds a tool body to the caller's context: checks the connection's level for the tool (from `guardTools`, which
 * puts it in `extra.slateAccess`), resolves the workspace, then turns known errors into tool errors. A callback that
 * arrives without a level fails closed.
 */
export const ctxRunner =
  (env: Env, props: McpProps) =>
  <A>(fn: (ctx: ToolContext, args: A) => Promise<ToolResult>) =>
  (args: A, extra?: unknown) =>
    handle(async () => {
      const need = (extra as { slateAccess?: Access } | undefined)?.slateAccess;
      if (!need) throw new Error('MCP tool called without an access level');
      const ctx = await toolContext(env, props, need);
      try {
        return await fn(ctx, args);
      } catch (e) {
        // FM-119, FM-139: a key that moved out of this workspace says where it went, naming the target only to people who
        // can see the project there, and nothing at all (the original error) to people who couldn't see it here.
        if (e instanceof ResolveError && e.key && e.ref) {
          const to = await movedTo(env, ctx.workspace.id, e.key, props.userId);
          if (to) return fail('slug' in to ? `${e.ref} moved to the ${to.name} workspace. Connect Slate to that workspace to work on it.` : `${e.ref} moved to another workspace.`);
        }
        throw e;
      }
    });
