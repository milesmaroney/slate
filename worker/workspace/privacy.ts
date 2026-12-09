import { PROJECT_SCOPED, seesEverything } from '../../shared/access';
import type { Role } from '../../shared/roles';
import type { Actor, Change } from '../../shared/tx';

/**
 * A change row as the Durable Object keeps it: the wire `Change` plus the project(s) its entity belonged to before and
 * after (SLATE-93; `[]` for workspace-wide rows, null when unstamped). Stamps never leave the DO: `strip` (and
 * `forViewer`, which uses it) removes them before anything is sent.
 */
export type StampedChange = Change & { scopeBefore: string[] | null; scopeAfter: string[] | null };

const NONE: ReadonlySet<string> = new Set();

/**
 * Inbox read markers belong to one person (id = `${userId}:${issueId}`, which holds for inserts, updates and deletes
 * alike). Everyone else's markers are replaced by an empty `skip` placeholder carrying only the seq, so the viewer's
 * sequence stays contiguous (FM-21) and nothing about who read what leaves the Durable Object.
 */
export function visibleTo(actor: Actor, change: Change): boolean {
  return change.entityType !== 'inboxReads' || (actor.kind === 'user' && change.entityId.startsWith(`${actor.id}:`));
}

/**
 * How a change looks to a viewer who can't see `hidden` (FM-131..133). A side is visible when none of its projects is
 * hidden; workspace-wide changes (`[]`) always are. An unstamped change of a project-scoped table is hidden from anyone
 * who can't see every project (fail closed). Both sides visible: `visible`; both hidden: `hidden` (sent as a
 * placeholder); otherwise a `transition` (an issue moved across the viewer's boundary), which the viewer can only
 * follow by resetting. A redacted (`skip`) row carries nothing, so it is never a transition: hidden if either side is.
 */
export function changeView(c: StampedChange, hidden: ReadonlySet<string>): 'visible' | 'hidden' | 'transition' {
  if (hidden.size === 0) return 'visible';
  const side = (scope: string[] | null): boolean => (scope === null ? !PROJECT_SCOPED.has(c.entityType) : scope.every((p) => !hidden.has(p)));
  const before = side(c.scopeBefore);
  const after = side(c.scopeAfter);
  if (before && after) return 'visible';
  if (!before && !after) return 'hidden';
  return c.op === 'skip' ? 'hidden' : 'transition';
}

export const hasTransition = (changes: StampedChange[], hidden: ReadonlySet<string>): boolean =>
  hidden.size > 0 && changes.some((c) => changeView(c, hidden) === 'transition');

/** The wire change: the stamps dropped. */
export function strip(c: StampedChange | Change): Change {
  return { seq: c.seq, ts: c.ts, mid: c.mid, actor: c.actor, mutation: c.mutation, entityType: c.entityType, entityId: c.entityId, op: c.op, diff: c.diff };
}

export function placeholder(change: Change): Change {
  return {
    seq: change.seq,
    ts: 0,
    mid: null,
    actor: { kind: 'system', id: 'system', name: 'Slate' },
    mutation: '',
    entityType: 'inboxReads',
    entityId: '',
    op: 'skip',
    diff: {},
  };
}

/**
 * The changes as `actor` (a person who can't see `hidden`) may receive them: another person's inbox marker, and a
 * change of a hidden project, become the empty placeholder with the same seq; the rest go as they are, stamps
 * stripped. Callers reset a viewer whose batch holds a transition instead of sending it (a transition here, which
 * shouldn't reach this point, is a placeholder too).
 */
export function forViewer(actor: Actor, changes: StampedChange[], hidden: ReadonlySet<string> = NONE): Change[] {
  return changes.map((c) => (visibleTo(actor, c) && changeView(c, hidden) === 'visible' ? strip(c) : placeholder(c)));
}

export const hasPrivate = (changes: Change[]): boolean => changes.some((c) => c.entityType === 'inboxReads');

/** `projectMembers` ids are `${projectId}:${userId}`; project ids never hold ':'. */
const memberOf = (id: string): string | null => {
  const at = id.indexOf(':');
  return at > 0 ? id.slice(at + 1) : null;
};

/**
 * Who a committed batch changes the view of (FM-134). `everyMember`: a project's visibility changed, which affects every
 * current member who isn't admin or owner. `users`: people added to or removed from a project. Both reset those
 * people's live sockets (unless the socket's role sees every project) and replicas older than the batch. `roleChanges`:
 * people whose members-mirror row crossed the admin line, or left or rejoined; only their older replicas reset (their
 * sockets are reset by `refreshMember` and the session recheck, or closed).
 */
export function accessAffected(changes: Change[]): { everyMember: boolean; users: Set<string>; roleChanges: Set<string> } {
  let everyMember = false;
  const users = new Set<string>();
  const roleChanges = new Set<string>();
  for (const c of changes) {
    if (c.op === 'skip') continue;
    if (c.entityType === 'projects' && c.op === 'update' && 'visibility' in c.diff) everyMember = true;
    else if (c.entityType === 'projectMembers') {
      const user = memberOf(c.entityId);
      if (user !== null) users.add(user);
    } else if (c.entityType === 'members' && c.op === 'update') {
      const role = c.diff.role as [Role, Role] | undefined;
      if ('removedAt' in c.diff || (role !== undefined && seesEverything(role[0]) !== seesEverything(role[1]))) roleChanges.add(c.entityId);
    }
  }
  return { everyMember, users, roleChanges };
}
