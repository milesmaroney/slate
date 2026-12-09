import * as RD from '@radix-ui/react-dialog';
import { Link, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { forgetMe } from '../api';
import { badgeText } from '../inbox/unread';
import { useUnreadCount } from '../inbox/useInbox';
import { openPalette } from '../palette/open';
import { usePopupGuard } from '../shortcuts/useShortcut';
import { NewProjectDialog } from '../projects/NewProjectDialog';
import { ProjectLock, ProjectMark } from '../projects/ProjectMark';
import { findIssue, projectByKey, projectsList } from '../../shared/queries';
import type { MemoryStore } from '../../shared/memory-store';
import type { ProjectRow, StatusCategory } from '../../shared/schema';
import { useConnection, useSync, useView } from '../sync/react';
import { askSession, clearSignOutPending, markSignOutPending, requestSignOut } from '../sync/signout-intent';
import { Kbd, Tooltip } from '../ui/primitives';
import { Logo } from '../ui/screens';
import { toast } from '../ui/toast';
import { useIsDesktop } from '../ui/useMedia';
import { useSwipeDismiss } from '../ui/useSwipe';
import { ADMIN_ONLY_TIP } from './AdminOnly';
import { ViewList } from './SidebarViews';
import { canAdmin, useRole } from './useRole';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { ChartIcon, GearIcon, InboxIcon, MenuIcon, PlusIcon, SearchIcon, TrashIcon, UserIcon } from './icons';

const CONNECTION_LABEL = { online: 'Online', connecting: 'Connecting…', offline: 'Offline', paused: 'Paused', signed_out: 'Signed out' } as const;
const CONNECTION_COLOR = {
  connecting: 'bg-amber shadow-[0_0_8px_var(--color-amber)]',
  offline: 'bg-rose shadow-[0_0_8px_var(--color-rose)]',
  paused: 'bg-faint',
  signed_out: 'bg-faint',
} as const;

/** Statuses in these categories are still to do; a project's count in the sidebar is its live issues in them. */
const OPEN: ReadonlySet<StatusCategory> = new Set(['backlog', 'unstarted', 'started']);

function openCounts(s: MemoryStore): Map<string, number> {
  const counts = new Map<string, number>();
  for (const issue of s.find('issues')) {
    if (issue.deletedAt !== null) continue;
    const category = s.get('statuses', issue.statusId)?.category;
    if (category && OPEN.has(category)) counts.set(issue.projectId, (counts.get(issue.projectId) ?? 0) + 1);
  }
  return counts;
}

/** My Issues' count: open issues assigned to me, outside archived projects (what its Assigned tab lists, open only). */
function myOpenCount(s: MemoryStore, meId: string): number {
  const listed = new Set(projectsList(s).filter((p) => p.state !== 'archived').map((p) => p.id));
  return s.find('issues', { assigneeId: meId }).filter((i) => {
    const category = s.get('statuses', i.statusId)?.category;
    return i.deletedAt === null && listed.has(i.projectId) && !!category && OPEN.has(category);
  }).length;
}

/**
 * One row of the sidebar. TanStack's Link marks the current route with `data-status="active"` (and `aria-current`);
 * the row lights up and a violet bar appears on the sidebar's left edge (`-left-3` reaches past the nav's padding).
 * `data-current` lights a row the router does not consider active: a project while one of its issues is open.
 */
export const rowClass = [
  'group relative flex h-11 items-center gap-2.5 rounded-lg px-2 text-sm text-muted outline-none transition-colors duration-150 md:h-8 md:text-[13px]',
  'hover:bg-wash/[0.04] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60',
  'before:absolute before:inset-y-2 before:-left-3 before:w-0.5 before:rounded-r-full before:bg-violet before:opacity-0 before:shadow-[0_0_10px_var(--color-violet)] before:transition-opacity md:before:inset-y-1.5',
  'data-[status=active]:bg-wash/[0.06] data-[status=active]:text-fg data-[status=active]:before:opacity-100',
  'data-[current=true]:bg-wash/[0.06] data-[current=true]:text-fg data-[current=true]:before:opacity-100',
].join(' ');
const iconClass = 'size-4 text-faint transition-colors group-hover:text-muted group-data-[status=active]:text-violet';

/**
 * The workspace chrome: a sidebar from the `md` breakpoint up, and a compact top bar with a drawer below it.
 * Only one of the two is displayed at a time (the other is `display: none`, so it is also out of the accessibility
 * tree), which keeps "New project", "Sign out", and the Connection status unique for assistive tech and tests.
 */
export function WorkspaceNav() {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <MobileBar onNewProject={() => setCreating(true)} />
      <nav aria-label="Workspace" className="hidden w-60 shrink-0 flex-col border-r border-line bg-shade/25 backdrop-blur-md md:flex">
        <div className="flex min-h-0 flex-1 flex-col p-3">
          <WorkspaceSwitcher />
          <SearchButton />
          <NavList onNewProject={() => setCreating(true)} />
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-2.5 text-xs text-muted">
          <ConnectionStatus />
          <SignOutButton />
        </div>
      </nav>
      {creating && <NewProjectDialog onClose={() => setCreating(false)} />}
    </>
  );
}

function MobileBar({ onNewProject }: { onNewProject(): void }) {
  const [open, setOpen] = useState(false);
  const unread = useUnreadCount();
  // Any navigation closes the drawer: its own links, and anything else that changes the page under it.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => setOpen(false), [pathname]);
  // From md up the drawer is display:none: left open, it would be an invisible modal (no clicks, no shortcuts).
  const desktop = useIsDesktop();
  useEffect(() => {
    if (desktop) setOpen(false);
  }, [desktop]);
  const swipe = useSwipeDismiss<HTMLDivElement>({ axis: 'x', sign: -1, onDismiss: () => setOpen(false) });
  usePopupGuard(open);

  const iconButton =
    'grid size-11 shrink-0 place-items-center rounded-lg text-muted outline-none transition-colors hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60';
  return (
    <div className="md:hidden">
      <RD.Root open={open} onOpenChange={setOpen}>
        <header className="flex items-center gap-1 border-b border-line bg-shade/30 px-1.5 pt-[max(0.25rem,env(safe-area-inset-top))] pb-1 text-xs text-muted backdrop-blur-md">
          <RD.Trigger asChild>
            <button type="button" aria-label={unread > 0 ? `Menu, ${badgeText(unread)} unread` : 'Menu'} className={`${iconButton} text-fg`}>
              <span className="relative">
                <MenuIcon className="size-5" />
                {/* Unread Inbox items: the drawer's Inbox row has the count. */}
                {unread > 0 && <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-violet ring-2 ring-ink" />}
              </span>
            </button>
          </RD.Trigger>
          <WorkspaceName compact />
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <button type="button" aria-label="Search and commands" className={iconButton} onClick={openPalette}>
              <SearchIcon className="size-[18px]" />
            </button>
            <ConnectionStatus compact />
            <SignOutButton touch />
          </div>
        </header>
        {!open && <EdgeSwipe onOpen={() => setOpen(true)} />}
        <RD.Portal>
          <RD.Overlay className="fixed inset-0 z-30 bg-black/55 backdrop-blur-sm animate-fade-in data-[state=closed]:animate-fade-out md:hidden" />
          {/* A modal drawer: focus stays inside, Escape and a tap outside close it, and so does a swipe to the left. */}
          <RD.Content
            ref={swipe.ref}
            id="workspace-drawer"
            aria-describedby={undefined}
            // Focus lands on the drawer itself (named "Menu"), not on its first row: Tab goes to Inbox from there.
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              (e.currentTarget as HTMLElement).focus();
            }}
            {...swipe.handlers}
            className="fixed inset-y-0 left-0 z-30 flex w-72 max-w-[85vw] touch-pan-y flex-col border-r border-line bg-ink/95 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-2xl outline-none animate-drawer-in data-[state=closed]:animate-drawer-out md:hidden"
          >
            <RD.Title className="sr-only">Menu</RD.Title>
            <nav aria-label="Workspace" className="flex min-h-0 flex-1 flex-col">
              <WorkspaceSwitcher onNavigate={() => setOpen(false)} />
              <NavList
                onNavigate={() => setOpen(false)}
                onNewProject={() => {
                  setOpen(false);
                  onNewProject();
                }}
              />
            </nav>
          </RD.Content>
        </RD.Portal>
      </RD.Root>
    </div>
  );
}

/**
 * A strip along the left edge, under the top bar: a finger dragged rightwards from it opens the drawer. It is only
 * 20 px wide, so sideways scrolling that starts anywhere else (the board) is left alone.
 */
function EdgeSwipe({ onOpen }: { onOpen(): void }) {
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  return (
    <div
      aria-hidden="true"
      data-testid="edge-swipe"
      className="fixed bottom-0 left-0 top-[calc(3.5rem+env(safe-area-inset-top))] z-20 w-5 touch-none md:hidden"
      onPointerDown={(e) => {
        if (!e.isPrimary) return;
        start.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onPointerMove={(e) => {
        const s = start.current;
        if (!s || s.id !== e.pointerId) return;
        const dx = e.clientX - s.x;
        const dy = Math.abs(e.clientY - s.y);
        if (dy > 32 && dy > dx) start.current = null;
        else if (dx > 32 && dx > dy) {
          start.current = null;
          onOpen();
        }
      }}
      onPointerUp={() => (start.current = null)}
      onPointerCancel={() => (start.current = null)}
    />
  );
}

function WorkspaceName({ compact }: { compact?: boolean }) {
  const { workspace } = useSync();
  return (
    <div className={compact ? 'flex min-w-0 items-center gap-2 pl-0.5' : 'mb-3 flex h-8 items-center gap-2.5 px-1.5'}>
      <Logo size={compact ? 22 : 24} />
      <span className="truncate text-sm font-semibold tracking-tight text-fg">{workspace.name}</span>
    </div>
  );
}

/** The desktop counterpart of the phone's search icon: a field-shaped button that opens the command palette. */
function SearchButton() {
  return (
    <button
      type="button"
      aria-label="Search and commands"
      onClick={openPalette}
      className="mb-3 flex h-8 w-full items-center gap-2 rounded-lg border border-line bg-wash/[0.03] px-2.5 text-[13px] text-faint outline-none transition-colors duration-150 hover:border-wash/15 hover:bg-wash/[0.05] hover:text-muted focus-visible:ring-2 focus-visible:ring-violet/60"
    >
      <SearchIcon className="size-3.5" />
      <span>Search</span>
      <span aria-hidden="true" className="ml-auto flex">
        <Kbd keys="$mod+KeyK" />
      </span>
    </button>
  );
}

/** Inbox, My Issues, Insights, the views, the projects, Trash, Settings: the same list in the sidebar and the phone drawer. */
function NavList({ onNewProject, onNavigate }: { onNewProject(): void; onNavigate?(): void }) {
  const { workspace, me } = useSync();
  const params = { slug: workspace.slug };
  const mine = useView((s) => myOpenCount(s, me.user.id), [me.user.id]);
  const unread = useUnreadCount();
  return (
    <>
      <div className="flex flex-col gap-px">
        <NavItem to="/w/$slug/inbox" params={params} label="Inbox" unread={unread} icon={<InboxIcon className={iconClass} />} onNavigate={onNavigate} />
        <NavItem to="/w/$slug/my" params={params} label="My Issues" count={mine} icon={<UserIcon className={iconClass} />} onNavigate={onNavigate} />
        <NavItem to="/w/$slug/insights" params={params} label="Insights" icon={<ChartIcon className={iconClass} />} onNavigate={onNavigate} />
      </div>
      <ViewList rowClass={rowClass} onNavigate={onNavigate} />
      <ProjectList onNewProject={onNewProject} onNavigate={onNavigate} />
      <div className="mt-2 flex flex-col gap-px border-t border-line pt-2">
        <NavItem to="/w/$slug/trash" params={params} label="Trash" icon={<TrashIcon className={iconClass} />} onNavigate={onNavigate} />
        <NavItem to="/w/$slug/settings" params={params} label="Settings" icon={<GearIcon className={iconClass} />} onNavigate={onNavigate} />
      </div>
    </>
  );
}

type Place = '/w/$slug/inbox' | '/w/$slug/my' | '/w/$slug/insights' | '/w/$slug/trash' | '/w/$slug/settings';

/**
 * A place in the workspace. `count`, when above zero, sits at the right like a project's open count. `unread` (the
 * Inbox) is a violet badge instead, capped at "99+"; the link reads "Inbox 3 unread".
 */
function NavItem({ to, params, label, count = 0, unread = 0, icon, onNavigate }: {
  to: Place; params: { slug: string }; label: string; count?: number; unread?: number; icon: ReactNode; onNavigate?(): void;
}) {
  // The tooltip shows the `g` shortcut where one is registered under the same label. Tooltips never open on touch.
  return (
    <Tooltip label={label} binding={label} side="right">
      <Link to={to} params={params} onClick={onNavigate} className={rowClass}>
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count > 0 && <span className="text-xs text-faint tabular">{count}</span>}
        {unread > 0 && (
          <span className="min-w-5 rounded-full bg-violet/20 px-1.5 text-center text-[11px] leading-[18px] font-semibold text-violet tabular">
            {badgeText(unread)}
            <span className="sr-only"> unread</span>
          </span>
        )}
      </Link>
    </Tooltip>
  );
}

function ProjectList({ onNewProject, onNavigate }: { onNewProject(): void; onNavigate?(): void }) {
  const admin = canAdmin(useRole());
  const projects = useView(projectsList, []);
  const counts = useView(openCounts, []);
  // On an issue page, the issue's project stays lit so the sidebar still says where you are.
  const { ref, key } = useParams({ strict: false });
  const issueProjectId = useView((s) => (ref ? findIssue(s, ref)?.projectId : undefined), [ref]);
  const currentId = useView((s) => (key ? projectByKey(s, key)?.id : undefined), [key]) ?? issueProjectId;
  const active = projects.filter((p) => p.state !== 'archived');
  const archived = projects.filter((p) => p.state === 'archived');
  // The sidebar and the phone drawer can both be mounted: ids must be unique per copy.
  const headingId = useId();
  return (
    <div className="mt-4 flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 items-center justify-between pl-2 md:h-7 md:pr-0.5">
        <span id={headingId} className="text-[11px] font-semibold tracking-[0.08em] text-faint uppercase">
          Projects
        </span>
        <Tooltip label={admin ? 'New project' : ADMIN_ONLY_TIP} side="right">
          <button
            type="button"
            aria-label="New project"
            aria-disabled={admin ? undefined : true}
            className={`-mr-1.5 grid size-11 place-items-center rounded-md md:mr-0 text-faint outline-none transition-colors focus-visible:ring-2 focus-visible:ring-violet/60 md:size-6 ${admin ? 'hover:bg-wash/[0.06] hover:text-fg' : 'cursor-not-allowed opacity-40'}`}
            onClick={admin ? onNewProject : undefined}
          >
            <PlusIcon className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className="-mx-3 flex min-h-0 flex-col overflow-y-auto px-3 py-0.5">
        <ul aria-labelledby={headingId} className="flex flex-col gap-px">
          {active.map((p) => (
            <li key={p.id}>
              <ProjectLink project={p} count={counts.get(p.id) ?? 0} current={p.id === issueProjectId} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
        {active.length === 0 && <p className="px-2 py-1.5 text-xs text-faint">{archived.length ? 'Every project is archived.' : 'No projects yet.'}</p>}
        {archived.length > 0 && <ArchivedProjects projects={archived} counts={counts} currentId={currentId} issueProjectId={issueProjectId} onNavigate={onNavigate} />}
      </div>
    </div>
  );
}

function ProjectLink({ project, count, current, onNavigate }: { project: ProjectRow; count: number; current: boolean; onNavigate?(): void }) {
  const { workspace } = useSync();
  return (
    <Link to="/w/$slug/p/$key" params={{ slug: workspace.slug, key: project.key }} onClick={onNavigate} data-current={current} className={rowClass}>
      <ProjectMark project={project} />
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <span className="min-w-0 truncate">{project.name}</span>
        <ProjectLock project={project} />
      </span>
      <span className="text-xs text-faint tabular">{count}</span>
    </Link>
  );
}

/**
 * Archived projects, under a collapsed "Archived" toggle. It opens by itself when the project in view is archived
 * (archiving the project you're on moves it here, and the sidebar still shows where you are).
 */
function ArchivedProjects({ projects, counts, currentId, issueProjectId, onNavigate }: {
  projects: ProjectRow[]; counts: Map<string, number>; currentId: string | undefined; issueProjectId: string | undefined; onNavigate?(): void;
}) {
  const inView = !!currentId && projects.some((p) => p.id === currentId);
  const [open, setOpen] = useState(inView);
  const listId = useId();
  useEffect(() => {
    if (inView) setOpen(true);
  }, [inView]);
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className="flex h-11 w-full items-center gap-1.5 rounded-md pl-2 text-[11px] font-semibold tracking-[0.08em] text-faint uppercase outline-none transition-colors hover:text-muted focus-visible:ring-2 focus-visible:ring-violet/60 md:h-7"
      >
        <ChevronIcon className={`size-3 transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
        Archived
        <span className="ml-auto pr-2 font-normal tracking-normal tabular normal-case">{projects.length}</span>
      </button>
      {open && (
        <ul id={listId} aria-label="Archived projects" className="flex flex-col gap-px opacity-80">
          {projects.map((p) => (
            <li key={p.id}>
              <ProjectLink project={p} count={counts.get(p.id) ?? 0} current={p.id === issueProjectId} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ChevronIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 12 12" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4.5 2.75 3.25 3.25L4.5 9.25" />
    </svg>
  );
}

function ConnectionStatus({ compact }: { compact?: boolean }) {
  const connection = useConnection();
  // Online is the normal state, so nothing shows for it (no dot, no word); the word stays for screen readers.
  if (connection === 'online') {
    return (
      <div role="status" aria-label="Connection" className="sr-only">
        {CONNECTION_LABEL.online}
      </div>
    );
  }
  return (
    <div role="status" aria-label="Connection" className={`flex items-center gap-2 whitespace-nowrap ${compact ? 'px-1.5' : ''}`}>
      <span className={`size-1.5 rounded-full ${CONNECTION_COLOR[connection]}`} aria-hidden />
      <span>{CONNECTION_LABEL[connection]}</span>
    </div>
  );
}

const COULD_NOT_SIGN_OUT = "Couldn't sign out. Check your connection and try again.";

/** `touch`: the phone bar's copy, with a 44 px hit area. */
function SignOutButton({ touch }: { touch?: boolean }) {
  const { client, me } = useSync();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  async function signOut() {
    setBusy(true);
    const userId = me.user.id;
    // FM-105: remember the intent first, so a session the server ends later (answer lost, or no answer) still wipes.
    markSignOutPending(userId);
    // Stop first, so the server closing our socket with 4401 can't race the navigation into a "signed out" bounce.
    client.stop();
    try {
      await requestSignOut(); // a 200 that isn't Slate's `{ ok: true }` counts as failed
    } catch (e) {
      console.warn('Slate: sign-out request failed.', e);
      // Did it reach the server? A 401 means it did and only the answer was lost: finish signing out.
      const session = await askSession();
      if (session !== 'ended') {
        // Still signed in ('valid'), or we can't tell ('unknown': keep the mark, so the wipe happens once the server
        // is found to have ended the session). Sync again so nothing typed from here on is lost, and say what to do.
        if (session === 'valid') clearSignOutPending();
        else markSignOutPending(userId); // another tab's ready may have cleared it while we waited
        setBusy(false);
        void client.resume().catch((err) => console.warn('Slate: could not resume syncing.', err));
        toast(COULD_NOT_SIGN_OUT);
        return;
      }
    }
    // Signed out on the server. Deleting local data is best effort and bounded (a frozen sibling tab can block it).
    forgetMe();
    await client.forget();
    clearSignOutPending();
    await navigate({ to: '/login' });
  }

  return (
    <button
      type="button"
      disabled={busy}
      className={`ml-auto rounded-md px-2 whitespace-nowrap outline-none ${touch ? 'min-h-11' : 'py-1'} transition-colors hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 disabled:opacity-60`}
      onClick={() => void signOut()}
    >
      {busy ? 'Signing out…' : 'Sign out'}
    </button>
  );
}
