import type { Access } from '../../shared/roles';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, api } from '../api';
import { useSync } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';
import { LabelEditor } from '../projects/LabelEditor';
import { SettingsSection, dangerButtonClass } from '../ui/SettingsRows';
import { IssueTypesEditor } from './IssueTypesEditor';
import { PasskeysSection } from './PasskeysSection';
import { SessionsSection } from './SessionsSection';
import { WorkspaceSection } from './WorkspaceSection';
import { ProfileSection } from './ProfileSection';
import { AppearanceSection } from './AppearanceSection';

interface TokenInfo {
  id: string;
  name: string;
  prefix: string;
  workspaceSlug: string;
  createdAt: number;
  lastUsedAt: number | null;
  access: Access;
  workspaceRole: string | null;
}

interface GrantInfo {
  id: string;
  clientName: string;
  workspaceSlug: string | null;
  createdAt: number;
  access: Access;
  workspaceRole: string | null;
}

const isAdmin = (role: string | null) => role === 'admin' || role === 'owner';

/** Read, Edit or Manage. Manage is offered to admins and owners, and kept when it is already the value. */
function AccessSelect({ label, value, role, onChange }: { label: string; value: Access; role: string | null; onChange(access: Access): void }) {
  return (
    <select aria-label={label} className={`${inputClass} !w-auto !py-1 text-xs`} value={value} onChange={(e) => onChange(e.target.value as Access)}>
      <option value="read">Read</option>
      <option value="edit">Edit</option>
      {(isAdmin(role) || value === 'manage') && <option value="manage">Manage</option>}
    </select>
  );
}

const ACTS_AS_EDIT = "Acts as Edit while you're a member.";

const day = (ms: number) => new Date(ms < 1e12 ? ms * 1000 : ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

const WORKSPACE_SECTION = { id: 'workspace', title: 'Workspace' } as const;
const COMMON_SECTIONS = [
  { id: 'profile', title: 'Profile' },
  { id: 'appearance', title: 'Appearance' },
  { id: 'passkeys', title: 'Passkeys' },
  { id: 'sessions', title: 'Sessions' },
  { id: 'issue-types', title: 'Issue types' },
  { id: 'workspace-labels', title: 'Workspace labels' },
  { id: 'api-tokens', title: 'API tokens' },
  { id: 'connected-apps', title: 'Connected apps' },
] as const;
type SectionId = typeof WORKSPACE_SECTION['id'] | (typeof COMMON_SECTIONS)[number]['id'];
type Section = { id: SectionId; title: string };

/**
 * The section nearest the top of the page, for the nav to mark as current, and `pick` for a jump. A jump holds the
 * mark until its scroll ends: the sections it scrolls past would claim it otherwise, and the last section, which
 * can't reach the top, would never get it back.
 */
function useCurrentSection(sections: readonly Section[]): [SectionId, (id: SectionId, scroller: Element | null) => void] {
  const [current, setCurrent] = useState<SectionId>(sections[0].id);
  const held = useRef<(() => void) | null>(null);
  useEffect(() => {
    const visible = new Set<string>();
    // A section counts once it reaches the top 40% of the screen.
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visible.add(e.target.id);
          else visible.delete(e.target.id);
        }
        const first = sections.find((s) => visible.has(s.id));
        if (first && !held.current) setCurrent(first.id);
      },
      { rootMargin: '0px 0px -60% 0px' },
    );
    for (const s of sections) {
      const el = document.getElementById(s.id);
      if (el) io.observe(el);
    }
    return () => {
      io.disconnect();
      held.current?.();
    };
  }, [sections]);
  const pick = useCallback((id: SectionId, scroller: Element | null) => {
    held.current?.();
    setCurrent(id);
    // scrollend doesn't bubble, but a capturing listener on window sees it; only the page's scroller ending counts (a
    // list scrolling inside a section must not let go early). The timer covers a jump that doesn't scroll, and
    // browsers without scrollend.
    const onEnd = (e: Event) => {
      if (e.target === scroller) release();
    };
    const release = () => {
      window.clearTimeout(timer);
      removeEventListener('scrollend', onEnd, true);
      if (held.current === release) held.current = null;
    };
    const timer = window.setTimeout(release, 1500);
    addEventListener('scrollend', onEnd, true);
    held.current = release;
  }, []);
  return [current, pick];
}

export function SettingsPage() {
  const { workspace } = useSync();
  // The Workspace section (members and invites) is for team workspaces; a personal workspace has no one else in it.
  const team = workspace.kind === 'team';
  const sections = useMemo<readonly Section[]>(() => (team ? [WORKSPACE_SECTION, ...COMMON_SECTIONS] : COMMON_SECTIONS), [team]);
  const [current, pick] = useCurrentSection(sections);
  const jump = (id: SectionId) => {
    const el = document.getElementById(id);
    if (!el) return;
    // The workspace's <main> is the page's scroller.
    pick(id, el.closest('main'));
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    el.focus({ preventScroll: true });
  };
  return (
    <div className="mx-auto max-w-5xl p-4 md:p-6">
      <h1 className="mb-4 text-2xl font-semibold tracking-tight md:mb-6">Settings</h1>
      {/* Phone: a select stays at the top of the page and jumps to a section. */}
      <div className="sticky top-0 z-10 -mx-4 mb-4 border-b border-line bg-ink/85 px-4 py-2 backdrop-blur-md md:hidden">
        <select
          aria-label="Section"
          className={`${inputClass} min-h-11`}
          value={current}
          onChange={(e) => jump(e.target.value as SectionId)}
        >
          {sections.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
      </div>
      <div className="md:grid md:grid-cols-[10.5rem_minmax(0,1fr)] md:gap-8">
        <nav aria-label="Settings sections" className="hidden self-start md:sticky md:top-6 md:block">
          <ul className="flex flex-col gap-0.5">
            {sections.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  aria-current={current === s.id ? 'true' : undefined}
                  onClick={() => jump(s.id)}
                  className="w-full rounded-md px-2.5 py-1.5 text-left text-[13px] text-muted outline-none transition-colors hover:bg-wash/[0.04] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 aria-[current=true]:bg-wash/[0.06] aria-[current=true]:text-fg"
                >
                  {s.title}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="flex min-w-0 flex-col gap-6">
          {team && <WorkspaceSection id="workspace" />}
          <ProfileSection id="profile" />
          <AppearanceSection id="appearance" />
          <PasskeysSection id="passkeys" />
          <SessionsSection id="sessions" />
          <SettingsSection id="issue-types" title="Issue types" description="Shared by every project. Drag to reorder; deleting a type moves its issues to another.">
            <IssueTypesEditor />
          </SettingsSection>
          <SettingsSection id="workspace-labels" title="Workspace labels" description="Available in every project. A project's own labels live in its settings.">
            <LabelEditor projectId={null} emptyText="No workspace labels yet." />
          </SettingsSection>
          <ApiTokens id="api-tokens" />
          <ConnectedApps id="connected-apps" />
        </div>
      </div>
    </div>
  );
}

function ApiTokens({ id }: { id: string }) {
  const { workspace } = useSync();
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [name, setName] = useState('');
  const [access, setAccess] = useState<Access>('edit');
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<TokenInfo | null>(null);

  const load = useCallback(() => api<{ tokens: TokenInfo[] }>('/api/tokens').then((r) => setTokens(r.tokens), (e) => toast(messageOf(e))), []);
  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ token: string }>('/api/tokens', { json: { name, workspaceSlug: workspace.slug, access } });
      setCreated(r.token);
      setName('');
      await load();
    } catch (err) {
      toast(messageOf(err));
    }
  }

  async function changeAccess(t: TokenInfo, next: Access) {
    try {
      await api(`/api/tokens/${t.id}`, { method: 'PATCH', json: { access: next } });
    } catch (err) {
      toast(messageOf(err));
    }
    await load();
  }

  /** A token that is already gone (another tab revoked it) counts as revoked. The list reloads before the dialog closes. */
  async function revoke(t: TokenInfo) {
    try {
      await api(`/api/tokens/${t.id}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) toast(messageOf(err));
    }
    await load();
    setRevoking((p) => (p === t ? null : p));
  }

  return (
    <SettingsSection
      id={id}
      title="API tokens"
      description={
        <>
          If several CLI or agent sessions share a sign-in, use a personal API token to avoid OAuth refresh conflicts.
          Send it as <code>Authorization: Bearer slate_…</code>. It acts as you in this workspace. Treat it like a password.
        </>
      }
    >
      <form onSubmit={create} className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <Field label="Token name">
            <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. CI agent" />
          </Field>
        </div>
        <div>
          <Field label="Access">
            <select className={`${inputClass}`} value={access} onChange={(e) => setAccess(e.target.value as Access)}>
              <option value="read">Read</option>
              <option value="edit">Edit</option>
              {isAdmin(workspace.role) && <option value="manage">Manage</option>}
            </select>
          </Field>
        </div>
        <button type="submit" className={`${buttonClass} mb-3`}>
          Create token
        </button>
      </form>
      {created && (
        <div role="region" aria-label="New token" className="mb-4 rounded-lg border border-mint/40 bg-mint/10 p-3 text-sm">
          <p className="mb-2 text-muted">Copy it now. You won't see it again.</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs break-all">{created}</code>
            <button type="button" className={ghostButtonClass} onClick={() =>
                void navigator.clipboard.writeText(created).then(
                  () => toast('Token copied.'),
                  () => toast("Couldn't copy. Select the token and copy it yourself."),
                )
              }
            >
              Copy
            </button>
          </div>
        </div>
      )}
      <ul className="divide-y divide-wash/[0.06]">
        {tokens.map((t) => (
          <li key={t.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
            <span className="font-medium">{t.name}</span>
            <code className="font-mono text-xs text-faint">{t.prefix}…</code>
            <span className="text-xs text-faint">{t.workspaceSlug} · created {day(t.createdAt)}{t.lastUsedAt ? ` · last used ${day(t.lastUsedAt)}` : ' · never used'}</span>
            <AccessSelect label={`Access for ${t.name} (${t.prefix}…)`} value={t.access} role={t.workspaceRole} onChange={(a) => void changeAccess(t, a)} />
            {t.access === 'manage' && t.workspaceRole === 'member' && <span className="text-xs text-faint">{ACTS_AS_EDIT}</span>}
            <button type="button" aria-label={`Revoke ${t.name} (${t.prefix}…)`} className={`${ghostButtonClass} ml-auto`} onClick={() => setRevoking(t)}>
              Revoke
            </button>
          </li>
        ))}
        {tokens.length === 0 && <li className="py-2.5 text-sm text-faint">No tokens yet.</li>}
      </ul>
      {revoking && (
        <ConfirmDangerDialog
          title={`Revoke ${revoking.name}?`}
          body="Scripts and agents using it stop working at once. This can't be undone."
          confirmLabel="Revoke token"
          onConfirm={() => revoke(revoking)}
          onClose={() => setRevoking(null)}
          fallbackFocus={() => document.getElementById(id)}
        />
      )}
    </SettingsSection>
  );
}

function ConnectedApps({ id }: { id: string }) {
  const [grants, setGrants] = useState<GrantInfo[]>([]);
  const [disconnecting, setDisconnecting] = useState<GrantInfo | null>(null);
  const load = useCallback(() => api<{ grants: GrantInfo[] }>('/api/oauth/grants').then((r) => setGrants(r.grants), (e) => toast(messageOf(e))), []);
  useEffect(() => {
    void load();
  }, [load]);

  async function changeAccess(g: GrantInfo, next: Access) {
    try {
      await api(`/api/oauth/grants/${encodeURIComponent(g.id)}`, { method: 'PATCH', json: { access: next } });
    } catch (err) {
      toast(messageOf(err));
    }
    await load();
  }

  /** A grant that is already gone counts as disconnected. The list reloads before the dialog closes. */
  async function disconnect(g: GrantInfo) {
    try {
      await api(`/api/oauth/grants/${encodeURIComponent(g.id)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) toast(messageOf(err));
    }
    await load();
    setDisconnecting((p) => (p === g ? null : p));
  }

  return (
    <SettingsSection id={id} title="Connected apps" description="Apps like Claude Code that you approved to use Slate through MCP. Disconnecting one cuts it off immediately.">
      <ul className="divide-y divide-wash/[0.06]">
        {grants.map((g) => (
          <li key={g.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
            <span className="font-medium">{g.clientName}</span>
            <span className="text-xs text-faint">{g.workspaceSlug ? `${g.workspaceSlug} · ` : ''}connected {day(g.createdAt)}</span>
            <AccessSelect label={`Access for ${g.clientName}`} value={g.access} role={g.workspaceRole} onChange={(a) => void changeAccess(g, a)} />
            {g.access === 'manage' && g.workspaceRole === 'member' && <span className="text-xs text-faint">{ACTS_AS_EDIT}</span>}
            <button
              type="button"
              aria-label={`Disconnect ${g.clientName}, connected ${day(g.createdAt)}${g.workspaceSlug ? ` (${g.workspaceSlug})` : ''}`}
              className={`${ghostButtonClass} ml-auto`}
              onClick={() => setDisconnecting(g)}
            >
              Disconnect
            </button>
          </li>
        ))}
        {grants.length === 0 && <li className="py-2.5 text-sm text-faint">No connected apps.</li>}
      </ul>
      {disconnecting && (
        <ConfirmDangerDialog
          title={`Disconnect ${disconnecting.clientName}?`}
          body="It loses access to Slate at once. It can ask to connect again."
          confirmLabel="Disconnect"
          onConfirm={() => disconnect(disconnecting)}
          onClose={() => setDisconnecting(null)}
          fallbackFocus={() => document.getElementById(id)}
        />
      )}
    </SettingsSection>
  );
}

/** Cancel, or a danger button that is disabled while its request runs. `onConfirm` closes the dialog when it is done. */
function ConfirmDangerDialog({ title, body, confirmLabel, onConfirm, onClose, fallbackFocus }: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm(): Promise<void>;
  onClose(): void;
  fallbackFocus(): HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={title} onClose={onClose} fallbackFocus={fallbackFocus}>
      <p className="mb-2 text-sm leading-relaxed text-muted">{body}</p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Cancel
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
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
