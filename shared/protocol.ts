import * as v from 'valibot';
import type { Role } from './roles';
import type { WorkspaceInfo } from './schema';
import type { Actor, Change } from './tx';

export interface MutationEnvelope {
  mid: string;
  name: string;
  args: unknown;
}

const ClientMessageSchema = v.variant('t', [
  v.object({ t: v.literal('hello'), seq: v.pipe(v.number(), v.integer(), v.minValue(0)), schemaVersion: v.pipe(v.number(), v.integer()) }),
  v.object({ t: v.literal('mutate'), mid: v.pipe(v.string(), v.uuid()), name: v.string(), args: v.unknown() }),
]);

export type ClientMessage = v.InferOutput<typeof ClientMessageSchema>;

export type ServerMessage =
  | { t: 'changes'; changes: Change[]; seq: number }
  | { t: 'ready'; seq: number }
  | { t: 'workspace'; workspace: WorkspaceInfo }
  | { t: 'ack'; mid: string; seq: number }
  | { t: 'reject'; mid: string; code: string; message: string }
  /** `import`: a project moved into the workspace; replicas from before it refetch rather than replay its history (FM-118). */
  | { t: 'reset'; reason: 'schema' | 'ahead' | 'too_far_behind' | 'import' | 'access' }
  | { t: 'error'; message: string };

export interface SocketAttachment {
  actor: Actor;
  sessionId: string;
  sessionExpiresAt: number;
  ready: boolean;
  /** When the Durable Object last confirmed the session row in D1 (ms). Absent on sockets from before it existed: never checked. */
  checkedAt?: number;
  /** Set when the server closed the socket for its session (4401), with checkedAt 0: nothing it sends is applied again (FM-63). */
  closed?: boolean;
  /** The person's role in this workspace, set from D1 at upgrade and kept current by refreshMember and the recheck (FM-109). Absent on sockets from before roles: checked before their next message. */
  role?: Role;
  /**
   * FM-134: the person's role crossed the admin line before this socket said hello, so its replica may have been built
   * for the other side. Its next hello is answered with `reset` (`access`), which clears the flag. Set only by the DO.
   */
  accessReset?: boolean;
}

export function parseClientMessage(raw: string | ArrayBuffer): ClientMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const result = v.safeParse(ClientMessageSchema, JSON.parse(raw));
    return result.success ? result.output : null;
  } catch {
    return null;
  }
}

/**
 * FM-102: the `mid` of a message that failed validation but is JSON for an object with `t: 'mutate'` and a string `mid`,
 * capped at 200 characters; otherwise null. The string is only echoed back as a reject's `mid`, never interpreted.
 */
export function malformedMutateMid(raw: string | ArrayBuffer): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const { t, mid } = value as { t?: unknown; mid?: unknown };
    return t === 'mutate' && typeof mid === 'string' ? mid.slice(0, 200) : null;
  } catch {
    return null;
  }
}

const SocketAttachmentSchema = v.object({
  actor: v.object({
    kind: v.picklist(['user', 'agent', 'github', 'system']),
    id: v.string(),
    name: v.string(),
    client: v.optional(v.string()),
  }),
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  sessionExpiresAt: v.pipe(v.number(), v.finite()),
  checkedAt: v.optional(v.pipe(v.number(), v.finite())),
  closed: v.optional(v.boolean()),
  role: v.optional(v.picklist(['owner', 'admin', 'member'])),
});

/** Validates the untrusted `x-slate-attachment` header. `ready` is always false on a new connection. */
export function parseSocketAttachment(raw: string | null): SocketAttachment | null {
  if (raw === null) return null;
  try {
    const result = v.safeParse(SocketAttachmentSchema, JSON.parse(raw));
    return result.success ? { ...result.output, ready: false } : null;
  } catch {
    return null;
  }
}
