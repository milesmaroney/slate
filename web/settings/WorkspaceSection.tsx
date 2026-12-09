import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Role } from '../../shared/roles';
import { currentMembers, type InviteInfo, type InviteRole } from '../../shared/members';
import { AdminOnly } from '../app/AdminOnly';
import { canAdmin, useRole } from '../app/useRole';
import { ApiError, api } from '../api';
import { markDeleting, unmarkDeleting } from '../sync/deleting';
import { rememberWorkspace } from '../sync/last-workspace';
import { openPersist } from '../sync/persist';
import { useSync, useView } from '../sync/react';
import { SettingsSection, dangerButtonClass } from '../ui/SettingsRows';
import { buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog, Menu } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';
import { shortDate } from './when';

const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };

/** What a member row's Remove or the Leave button is asking to confirm. */
type Confirm = { kind: 'remove'; id: string; name: string } | { kind: 'leave' };

/** Team workspaces: the name, who is in it (owner: roles; admins: remove; anyone but the owner: leave) and, for admins and the owner, who is invited. */
export function WorkspaceSection({ id }: { id: string }) {
  const { workspace, me } = useSync();
  const role = useRole();
  const members = useView(currentMembers, []);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const now = Date.now();
  const base = `/api/w/${encodeURIComponent(workspace.slug)}`;
  const canRemove = (m: { id: string; role: Role }) => m.id !== me.user.id && m.role !== 'owner' && (role === 'owner' || (role === 'admin' && m.role === 'member'));

  return (
    <SettingsSection id={id} title="Workspace" description="Admins and the owner see every project. Members see open projects and the restricted ones they're added to.">
      <NameForm base={base} name={workspace.name} />
      <h3 className="mb-1 text-xs font-medium text-muted">Members</h3>
      <ul aria-label="Members" className="divide-y divide-wash/[0.06]">
        {members.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
            <span className="font-medium">{m.name}</span>
            <span className="text-xs text-faint">{m.email}</span>
            {role === 'owner' && m.role !== 'owner' && m.id !== me.user.id ? (
              <RoleMenu base={base} member={m} />
            ) : (
              <span className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-muted">{ROLE_LABEL[m.role]}</span>
            )}
            <span className="ml-auto flex items-center gap-3">
              <span className="text-xs text-faint">Joined {shortDate(m.createdAt, now)}</span>
              {canRemove(m) && (
                <button type="button" aria-label={`Remove ${m.name}`} className={ghostButtonClass} onClick={() => setConfirm({ kind: 'remove', id: m.id, name: m.name })}>
                  Remove
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
      {role !== 'owner' && (
        <div className="mt-4">
          <button type="button" className={ghostButtonClass} onClick={() => setConfirm({ kind: 'leave' })}>
            Leave workspace
          </button>
        </div>
      )}
      {role === 'owner' && <DeleteWorkspace />}
      {canAdmin(role) && <Invites slug={workspace.slug} memberKey={members.map((m) => m.id).join(',')} isOwner={role === 'owner'} />}
      {confirm?.kind === 'remove' && (
        <ConfirmDialog
          title={`Remove ${confirm.name} from ${workspace.name}?`}
          body="They lose access at once, on every device. Their issues stay assigned to them."
          confirmLabel="Remove"
          onConfirm={() => api(`${base}/members/${encodeURIComponent(confirm.id)}`, { method: 'DELETE' })}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm?.kind === 'leave' && (
        <ConfirmDialog
          title={`Leave ${workspace.name}?`}
          body="You lose access at once. Ask an admin to invite you back."
          confirmLabel="Leave"
          onConfirm={() => api(`${base}/leave`, { json: {} })}
          onClose={() => setConfirm(null)}
        />
      )}
    </SettingsSection>
  );
}

/** The name: editable by admins and the owner, read-only for a member (with the reason). The server checks again. */
function NameForm({ base, name }: { base: string; name: string }) {
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(name), [name]); // renamed elsewhere, or saved here

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft.trim() || draft.trim() === name) return;
    setSaving(true);
    setError(null);
    try {
      await api(base, { method: 'PATCH', json: { name: draft.trim() } });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} className="mb-5">
      <AdminOnly>
        <label className="mb-1.5 block text-xs font-medium text-muted" htmlFor="workspace-name">
          Name
        </label>
        <div className="flex items-start gap-2">
          <input id="workspace-name" className={inputClass} maxLength={60} autoComplete="off" aria-invalid={!!error} value={draft} onChange={(e) => (setDraft(e.target.value), setError(null))} />
          <button type="submit" className={buttonClass} disabled={saving || !draft.trim() || draft.trim() === name}>
            Save
          </button>
        </div>
      </AdminOnly>
      {error && (
        <p role="alert" className="mt-1.5 text-xs text-rose">
          {error}
        </p>
      )}
    </form>
  );
}

/** The owner's role choice for one member. A failure (a stale page) says why; the list is live, so it corrects itself. */
function RoleMenu({ base, member }: { base: string; member: { id: string; name: string; role: Role } }) {
  async function choose(next: string) {
    if (next === member.role) return;
    try {
      await api(`${base}/members/${encodeURIComponent(member.id)}`, { method: 'PATCH', json: { role: next } });
    } catch (e) {
      toast(messageOf(e));
    }
  }
  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <button type="button" aria-label={`Role for ${member.name}`} className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60">
          {ROLE_LABEL[member.role]} <span aria-hidden="true">⌄</span>
        </button>
      </Menu.Trigger>
      <Menu.Content align="start">
        <Menu.RadioGroup value={member.role} onValueChange={(v) => void choose(v)}>
          <Menu.RadioItem value="admin">Admin</Menu.RadioItem>
          <Menu.RadioItem value="member">Member</Menu.RadioItem>
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Root>
  );
}

/** A confirmation whose request can fail: the reason stays in the dialog, the button works again. */
function ConfirmDialog({ title, body, confirmLabel, onConfirm, onClose }: { title: string; body: string; confirmLabel: string; onConfirm(): Promise<unknown>; onClose(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }
  return (
    <Dialog title={title} onClose={onClose}>
      <p className="mb-2 text-sm leading-relaxed text-muted">{body}</p>
      {error && (
        <p role="alert" className="mt-3 text-sm text-rose">
          {error}
        </p>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          {error ? 'Close' : 'Cancel'}
        </button>
        <button type="button" className={dangerButtonClass} disabled={busy} onClick={() => void run()}>
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

/**
 * The invite form and the pending list. `memberKey` changes when someone joins, so an accepted invite leaves the list.
 * Only the owner chooses the role (only the owner makes admins); everyone else invites members. The server checks again.
 */
function Invites({ slug, memberKey, isOwner }: { slug: string; memberKey: string; isOwner: boolean }) {
  const [invites, setInvites] = useState<InviteInfo[] | null>(null);
  const [email, setEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<InviteRole>('member');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState<InviteInfo | null>(null);
  const base = `/api/w/${encodeURIComponent(slug)}/invites`;

  const load = useCallback(
    () =>
      api<{ invites: InviteInfo[] }>(base).then(
        (r) => setInvites(r.invites),
        (e) => toast(messageOf(e)),
      ),
    [base],
  );
  useEffect(() => {
    void load();
  }, [load, memberKey]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setSending(true);
    setError(null);
    try {
      await api(base, { json: isOwner ? { email, role: inviteRole } : { email } });
      setEmail('');
      setInviteRole('member');
      toast(`Invite sent to ${email.trim().toLowerCase()}.`);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      await load(); // a row whose email failed to send is still pending
      setSending(false);
    }
  }

  async function resend(invite: InviteInfo) {
    try {
      await api(`${base}/${encodeURIComponent(invite.id)}/resend`, { json: {} });
      toast(`Invite sent again to ${invite.email}.`);
    } catch (err) {
      toast(messageOf(err));
    }
    await load();
  }

  /** An invite already gone (accepted, or cancelled elsewhere) counts as cancelled. The list reloads before the dialog closes. */
  async function cancel(invite: InviteInfo) {
    try {
      await api(`${base}/${encodeURIComponent(invite.id)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) toast(messageOf(err));
    }
    await load();
    setCancelling((c) => (c === invite ? null : c));
  }

  const now = Date.now();
  return (
    <div className="mt-6">
      <h3 className="mb-2 text-xs font-medium text-muted">Invite by email</h3>
      <form onSubmit={send} className="flex flex-wrap items-start gap-2">
        <div className="min-w-56 flex-1">
          <input
            type="email"
            aria-label="Email to invite"
            aria-invalid={!!error}
            className={inputClass}
            placeholder="name@example.com"
            autoComplete="off"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError(null);
            }}
          />
          {error && (
            <p role="alert" className="mt-1.5 text-xs text-rose">
              {error}
            </p>
          )}
        </div>
        {isOwner && (
          <select aria-label="Role for the invite" className={`${inputClass} w-auto`} value={inviteRole} onChange={(e) => setInviteRole(e.target.value as InviteRole)}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        )}
        <button type="submit" className={buttonClass} disabled={sending || !email.trim()}>
          Send invite
        </button>
      </form>
      <p className="mt-2 text-xs text-faint">
        They join as {isOwner && inviteRole === 'admin' ? 'an admin' : 'a member'}. The link works once and expires in 7 days.
      </p>
      <h3 className="mt-5 mb-1 text-xs font-medium text-muted">Pending invites</h3>
      <ul aria-label="Pending invites" className="divide-y divide-wash/[0.06]">
        {(invites ?? []).map((i) => (
          <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
            <span className="font-medium">{i.email}</span>
            <span className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-muted">{ROLE_LABEL[i.role]}</span>
            <span className="text-xs text-faint">
              Sent {shortDate(i.createdAt, now)} · {i.expired ? 'Expired' : 'Expires'} {shortDate(i.expiresAt, now)}
            </span>
            <span className="ml-auto flex gap-2">
              {(isOwner || i.role !== 'admin') && (
                <button type="button" aria-label={`Resend invite to ${i.email}`} className={ghostButtonClass} onClick={() => void resend(i)}>
                  Resend
                </button>
              )}
              <button type="button" aria-label={`Cancel invite to ${i.email}`} className={ghostButtonClass} onClick={() => setCancelling(i)}>
                Cancel
              </button>
            </span>
          </li>
        ))}
        {invites?.length === 0 && <li className="py-2.5 text-sm text-faint">No pending invites.</li>}
      </ul>
      {cancelling && <CancelDialog invite={cancelling} onConfirm={() => cancel(cancelling)} onClose={() => setCancelling(null)} />}
    </div>
  );
}

function CancelDialog({ invite, onConfirm, onClose }: { invite: InviteInfo; onConfirm(): Promise<void>; onClose(): void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Cancel the invite to ${invite.email}?`} onClose={onClose}>
      <p className="mb-2 text-sm leading-relaxed text-muted">Their link stops working at once. You can invite them again later.</p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Keep invite
        </button>
        <button
          type="button"
          className={dangerButtonClass}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onConfirm();
          }}
        >
          Cancel invite
        </button>
      </div>
    </Dialog>
  );
}

const NOT_EMPTY = 'Move out every project first, archived ones included.';

/** Owner only. Disabled while the workspace has any project, archived ones included; the server checks again at delete time (FM-121). */
function DeleteWorkspace() {
  const { workspace, me } = useSync();
  const navigate = useNavigate();
  const projects = useView((s) => s.find('projects').length, []);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notEmpty = projects > 0;
  // The 4403 that the mark sends usually unmounts this page before the request answers, so a failure is a toast then.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function close() {
    setOpen(false);
    setTyped('');
    setError(null);
  }

  async function run() {
    setBusy(true);
    setError(null);
    markDeleting(workspace.id); // the 4403 that follows is expected
    try {
      await api(`/api/w/${encodeURIComponent(workspace.slug)}`, { method: 'DELETE', json: { confirm: typed } });
    } catch (e) {
      unmarkDeleting(workspace.id);
      if (!mounted.current) {
        toast(`Couldn't delete ${workspace.name}: ${messageOf(e)}`);
        return;
      }
      setError(messageOf(e));
      setBusy(false);
      return;
    }
    try {
      await (await openPersist(me.user.id))?.forgetWorkspace(workspace.id);
    } catch (e) {
      console.warn('Slate: could not delete the stored workspace data.', e);
    }
    const personal = me.workspaces.find((w) => w.kind === 'personal');
    if (personal) rememberWorkspace(personal.slug);
    toast(`Deleted ${workspace.name}.`);
    void navigate({ to: '/' });
  }

  return (
    <div className="mt-8 border-t border-wash/[0.06] pt-5">
      <h3 className="mb-1 text-xs font-medium text-muted">Delete workspace</h3>
      <p id="delete-workspace-reason" className="mb-3 text-xs text-faint">
        {notEmpty ? NOT_EMPTY : 'This permanently deletes the workspace for everyone in it.'}
      </p>
      <button type="button" className={dangerButtonClass} disabled={notEmpty} aria-describedby="delete-workspace-reason" onClick={() => setOpen(true)}>
        Delete workspace
      </button>
      {open && (
        <Dialog title={`Delete ${workspace.name}?`} onClose={close}>
          <p className="mb-3 text-sm leading-relaxed text-muted">
            Members lose access at once, and their connected apps and API tokens for this workspace stop working. This can't be undone.
          </p>
          <label className="mb-1.5 block text-xs font-medium text-muted" htmlFor="delete-workspace-confirm">
            Type {workspace.name} to confirm
          </label>
          <input id="delete-workspace-confirm" className={inputClass} autoComplete="off" value={typed} onChange={(e) => (setTyped(e.target.value), setError(null))} />
          {error && (
            <p role="alert" className="mt-3 text-sm text-rose">
              {error}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" className={ghostButtonClass} onClick={close}>
              Cancel
            </button>
            <button type="button" className={dangerButtonClass} disabled={busy || typed.trim() !== workspace.name} onClick={() => void run()}>
              Delete workspace
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
