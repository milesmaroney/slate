import { Link, Outlet, useLocation, useMatches, useNavigate, useParams } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { projectByKey } from '../../shared/queries';
import type { ProjectRow } from '../../shared/schema';
import { useMovedRedirect } from '../app/useMovedRedirect';
import { DisplayMenu } from '../issues/collection/DisplayMenu';
import { IssuesPane } from '../issues/collection/IssuesPane';
import { isDefaultDisplay, useViewQuery } from '../issues/collection/useViewQuery';
import { openNewIssue, type NewIssueRequest } from '../issues/newIssue';
import { usePublishPaletteContext } from '../palette/context';
import { useSync, useView } from '../sync/react';
import { buttonClass } from '../ui/classes';
import { messageOf, toast } from '../ui/toast';
import { EmptyState, PageHeader } from '../ui/screens';
import { FilterBar, saveButtonClass } from '../views/FilterBar';
import { SaveViewDialog, storedQuery } from '../views/SaveViewDialog';
import { ProjectLock, ProjectMark } from './ProjectMark';

/** The project in view, and the header slot its tabs render their controls into. */
const ProjectContext = createContext<{ project: ProjectRow; actions: HTMLElement | null } | null>(null);

export function useProject(): ProjectRow {
  const ctx = useContext(ProjectContext);
  if (!ctx) throw new Error('useProject outside the project layout');
  return ctx.project;
}

/** The tab's own controls (Display, New issue, New milestone), rendered at the right end of the tab row. */
export function ProjectActions({ children }: { children: ReactNode }) {
  const slot = useContext(ProjectContext)?.actions;
  return slot ? createPortal(children, slot) : null;
}

/**
 * The project route: its header (name, key) and tabs over the tab in view. Each tab is a route under this one, so a
 * tab can be linked to and survives reload; the tab's controls portal into the header's row (`ProjectActions`).
 */
export function ProjectLayout() {
  const { key } = useParams({ from: '/w/$slug/p/$key' });
  const resolved = useView((s) => projectByKey(s, key), [key]);
  const project = useFollowedProject(key, resolved);
  useCanonicalKey(key, project?.key);
  if (!project) return <ProjectNotFound urlKey={key} />;
  // Keyed by project: focus, selection and the stored view do not carry over to another project.
  return <ProjectShell key={project.id} project={project} />;
}

/** No project has the URL's key here: it may have moved to another workspace (FM-118), which forwards there. */
function ProjectNotFound({ urlKey }: { urlKey: string }) {
  const moved = useMovedRedirect(urlKey.toUpperCase());
  if (moved === 'checking') return null;
  if (moved === 'moved') return <EmptyState title="This project moved to another workspace." />;
  // Projects live in the sidebar from `md` up, and behind the Menu button below it.
  return (
    <EmptyState title="Project not found">
      Check the link, or pick a project from the <span className="md:hidden">menu</span>
      <span className="hidden md:inline">sidebar</span>.
    </EmptyState>
  );
}

/**
 * The project the URL's key stood for a moment ago, when the key no longer does: a key rename the server refused
 * reverts the project's key (and the key may even be another project's now), but the page stays on the project it was
 * showing and `useCanonicalKey` takes the URL back to its current key. Only the URL's own key, or the key the project
 * was renamed to while the URL stayed put, is followed. Keys are forgotten once the URL moves on, so a refused key that
 * another project owns opens that project, and a link to some other key is still "Project not found".
 */
function useFollowedProject(key: string, resolved: ProjectRow | undefined): ProjectRow | undefined {
  const [last, setLast] = useState<{ id: string; urlKey: string; keys: string[] } | null>(null);
  const upper = key.toUpperCase();
  const followId = last && last.id !== resolved?.id && last.keys.includes(upper) ? last.id : null;
  const followed = useView((s) => (followId ? s.get('projects', followId) : undefined), [followId]);
  const project = followed && followed.deletedAt === null ? followed : resolved;
  const projectKey = project?.key;
  const projectId = project?.id;
  useEffect(() => {
    if (!projectId || !projectKey) return;
    setLast((prev) => {
      const same = prev?.id === projectId && prev.urlKey === upper;
      const keys = [...new Set([...(same ? prev.keys : []), upper, projectKey])];
      return same && keys.length === prev.keys.length ? prev : { id: projectId, urlKey: upper, keys };
    });
  }, [projectId, projectKey, upper]);
  return project;
}

/**
 * An old key (from before a rename) or a lowercase one opens the project, then the URL is swapped (replace) for its
 * current key, keeping the tab, the rest of the path, the search and the hash.
 */
function useCanonicalKey(key: string, current: string | undefined) {
  const navigate = useNavigate();
  const { pathname, searchStr, hash } = useLocation();
  useEffect(() => {
    if (!current || current === key) return;
    const path = pathname.replace(/^(\/w\/[^/]+\/p\/)[^/]+/, `$1${encodeURIComponent(current)}`);
    if (path !== pathname) void navigate({ href: `${path}${searchStr}${hash ? `#${hash}` : ''}`, replace: true });
  }, [current, key, pathname, searchStr, hash, navigate]);
}

type TabId = 'issues' | 'milestones' | 'insights' | 'settings';
const PANEL_ID = 'project-panel';
const tabId = (id: TabId) => `project-tab-${id}`;

/** Each tab, its route, and the routes under which it is the selected one (a milestone page is under Milestones). */
const TABS = [
  { id: 'issues', label: 'Issues', to: '/w/$slug/p/$key', routes: ['/w/$slug/p/$key/'] },
  { id: 'milestones', label: 'Milestones', to: '/w/$slug/p/$key/milestones', routes: ['/w/$slug/p/$key/milestones', '/w/$slug/p/$key/m/$milestoneId'] },
  { id: 'insights', label: 'Insights', to: '/w/$slug/p/$key/insights', routes: ['/w/$slug/p/$key/insights'] },
  { id: 'settings', label: 'Settings', to: '/w/$slug/p/$key/settings', routes: ['/w/$slug/p/$key/settings'] },
] as const satisfies readonly { id: TabId; label: string; to: string; routes: readonly string[] }[];

function ProjectShell({ project }: { project: ProjectRow }) {
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const routeIds = useMatches({ select: (ms) => ms.map((m) => m.routeId as string) });
  const selected = TABS.find((t) => t.routes.some((r) => routeIds.includes(r)))?.id ?? 'issues';
  // Every tab is in this project: New issue (C), New milestone, Go to milestones and Go to Insights in the palette act on it.
  usePublishPaletteContext({ projectId: project.id }, [project.id]);
  return (
    <ProjectContext.Provider value={{ project, actions }}>
      <div className="flex h-full flex-col">
        <PageHeader
          title={project.name}
          lead={<ProjectMark project={project} size="lg" />}
          actions={
            <>
              <ProjectLock project={project} className="size-3.5" />
              <span className="rounded-md border border-line bg-wash/[0.03] px-1.5 py-0.5 font-mono text-[11px] tracking-wide text-muted">{project.key}</span>
              {project.state === 'paused' && <span className="rounded-full border border-amber/30 bg-amber/10 px-2 py-0.5 text-[11px] font-medium text-amber">Paused</span>}
            </>
          }
        >
          {/* On a phone the controls wrap under the tabs rather than widening the page. */}
          <div className="flex flex-wrap items-stretch justify-between gap-x-3 px-4 md:px-6">
            <ProjectTabs project={project} selected={selected} />
            <div ref={setActions} className="flex items-center gap-2 py-2 empty:hidden" />
          </div>
        </PageHeader>
        {project.state === 'archived' && <ArchivedBanner project={project} />}
        <div id={PANEL_ID} role="tabpanel" aria-labelledby={tabId(selected)} className="min-h-0 flex-1">
          <Outlet />
        </div>
      </div>
    </ProjectContext.Provider>
  );
}

/** An archived project stays fully usable; the banner says so and offers Unarchive. */
function ArchivedBanner({ project }: { project: ProjectRow }) {
  const { client } = useSync();
  const unarchive = () => {
    try {
      client.mutate('project.archive', { id: project.id, state: 'active' });
    } catch (e) {
      toast(messageOf(e));
    }
  };
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-amber/15 bg-amber/[0.06] px-4 py-2 text-sm md:px-6">
      <ArchiveIcon />
      <p className="min-w-0 flex-1 text-muted">
        <span className="font-medium text-fg">{project.name} is archived.</span>{' '}
        <span className="hidden sm:inline">It's out of the sidebar's main list and workspace views; you can still edit it.</span>
      </p>
      <button
        type="button"
        onClick={unarchive}
        className="min-h-9 rounded-lg border border-amber/30 px-3 text-[13px] font-medium text-amber outline-none transition hover:bg-amber/10 focus-visible:ring-2 focus-visible:ring-amber/50 md:min-h-7"
      >
        Unarchive
      </button>
    </div>
  );
}

function ArchiveIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" className="shrink-0 text-amber" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.75" y="3.5" width="14.5" height="4" rx="1.25" />
      <path d="M4.25 7.5v7.25A1.75 1.75 0 0 0 6 16.5h8a1.75 1.75 0 0 0 1.75-1.75V7.5M8.25 11h3.5" />
    </svg>
  );
}

const tabClass = [
  'relative flex items-center rounded-t-md px-2 py-2.5 text-[13px] font-medium text-muted outline-none transition-colors hover:text-fg',
  'focus-visible:ring-2 focus-visible:ring-violet/60 aria-selected:text-fg',
  // The selected tab's underline: the Aurora gradient with a soft glow.
  'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-linear-to-r after:from-violet after:to-cyan',
  'after:opacity-0 after:shadow-[0_0_10px_rgb(139_123_255/0.7)] after:transition-opacity aria-selected:after:opacity-100',
].join(' ');

/**
 * The project's views: Issues, Milestones, Insights, Settings. Each tab is a link to its route, so
 * the selected tab is the route in view. Roving focus: only the selected tab is in the tab order; the arrow keys,
 * Home and End move focus between tabs (wrapping), and Enter or Space opens the focused one.
 */
function ProjectTabs({ project, selected }: { project: ProjectRow; selected: TabId }) {
  const { workspace } = useSync();
  const refs = useRef(new Map<TabId, HTMLAnchorElement>());
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const ids = TABS.map((t) => t.id);
    const at = ids.findIndex((id) => refs.current.get(id) === document.activeElement);
    if (at < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const next = { ArrowRight: (at + 1) % ids.length, ArrowLeft: (at - 1 + ids.length) % ids.length, Home: 0, End: ids.length - 1 }[e.key];
    if (e.key === ' ') {
      e.preventDefault();
      refs.current.get(ids[at])?.click();
    } else if (next !== undefined) {
      e.preventDefault();
      refs.current.get(ids[next])?.focus();
    }
  };
  return (
    <div role="tablist" aria-label="Project views" className="-ml-2 flex items-stretch gap-1" onKeyDown={onKeyDown}>
      {TABS.map((t) => {
        const isSelected = t.id === selected;
        return (
          <Link
            key={t.id}
            ref={(el) => {
              if (el) refs.current.set(t.id, el);
              else refs.current.delete(t.id);
            }}
            id={tabId(t.id)}
            role="tab"
            aria-selected={isSelected}
            aria-controls={isSelected ? PANEL_ID : undefined}
            tabIndex={isSelected ? 0 : -1}
            to={t.to}
            params={{ slug: workspace.slug, key: project.key }}
            className={tabClass}
          >
            {t.label}
          </Link>
        );
      })}
    </div>
  );
}

/** The Issues tab: the project's issues as a list or board, with the peek. */
export function ProjectIssues() {
  return <IssuesView project={useProject()} />;
}

/**
 * A project's issues, optionally narrowed to one milestone (the milestone page): the filter bar, the collection, its
 * display options and New issue (preselecting the milestone) in the header row, the peek, and the palette context.
 */
export function IssuesView({ project, milestoneId, emptyText = 'Create one with New issue.' }: { project: ProjectRow; milestoneId?: string; emptyText?: ReactNode }) {
  const { query, display, setDisplay, filters, setFilters } = useViewQuery(project.id, milestoneId);
  const [saving, setSaving] = useState(false);
  usePublishPaletteContext({ projectId: project.id, milestoneId, view: { query, set: setDisplay } }, [project.id, milestoneId, query, setDisplay]);
  const filtered = Object.keys(filters).length > 0;
  // Something to save: filters, or display options that aren't the defaults.
  const canSave = filtered || !isDefaultDisplay(display);
  const scope = useMemo(() => ({ projectId: project.id }), [project.id]);
  /** New issue in this project (and milestone); a board column's `+` adds its own value, "No milestone" included. */
  const create = (defaults: NewIssueRequest = {}) => openNewIssue({ projectId: project.id, milestoneId, ...defaults });

  return (
    <div className="flex h-full flex-col">
      <ProjectActions>
        <DisplayMenu query={query} onChange={setDisplay} />
        <button type="button" className={buttonClass} onClick={() => create()}>
          New issue
        </button>
      </ProjectActions>
      <FilterBar
        filters={filters}
        onChange={setFilters}
        scope={scope}
        hidden={milestoneId ? HIDE_MILESTONE : undefined}
        onSave={canSave ? () => setSaving(true) : undefined}
        actions={
          canSave && (
            <button type="button" onClick={() => setSaving(true)} className={saveButtonClass}>
              Save view
            </button>
          )
        }
      />
      <div className="min-h-0 flex-1">
        <IssuesPane
          query={query}
          project={project}
          onCreate={create}
          emptyTitle={filtered ? 'No matching issues' : 'No issues yet'}
          emptyText={filtered ? 'Change the filters, or clear them with Shift+F.' : emptyText}
        />
      </div>
      {saving && <SaveViewDialog query={storedQuery(query)} projectId={project.id} onClose={() => setSaving(false)} />}
    </div>
  );
}

const HIDE_MILESTONE = ['milestone'] as const;
