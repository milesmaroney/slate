import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo, useState } from 'react';
import type { ViewRow } from '../../shared/schema';
import type { ViewFilters, ViewQuery } from '../../shared/view-query';
import { normalizeFilters, normalizeStoredQuery, sameFilters } from '../../shared/view-schema';
import { DisplayMenu } from '../issues/collection/DisplayMenu';
import { IssuesPane } from '../issues/collection/IssuesPane';
import { filtersKey, type Display, type DisplayPatch } from '../issues/collection/useViewQuery';
import { openNewIssue, type NewIssueRequest } from '../issues/newIssue';
import { usePublishPaletteContext } from '../palette/context';
import { ProjectMark } from '../projects/ProjectMark';
import type { ProjectSearch } from '../router';
import { useSync, useView } from '../sync/react';
import { buttonClass } from '../ui/classes';
import { EditableText } from '../ui/EditableText';
import { EmptyState, PageHeader } from '../ui/screens';
import { messageOf, toast } from '../ui/toast';
import { ViewsIcon } from '../app/icons';
import { ADMIN_ONLY_TIP } from '../app/AdminOnly';
import { canAdmin, useRole } from '../app/useRole';
import { FilterBar, saveButtonClass, secondaryActionClass } from './FilterBar';
import { SaveViewDialog, storedQuery } from './SaveViewDialog';

/** A saved view at `/w/$slug/v/$viewId`. A deleted view, or one whose project was deleted, is not found. */
export function ViewPage() {
  const { viewId } = useParams({ from: '/w/$slug/v/$viewId' });
  const found = useView(
    (s) => {
      const view = s.get('views', viewId);
      if (!view || view.deletedAt !== null) return undefined;
      const project = view.projectId ? s.get('projects', view.projectId) : null;
      return project === undefined || (project && project.deletedAt !== null) ? undefined : view;
    },
    [viewId],
  );
  if (!found) {
    return (
      <EmptyState title="View not found">
        It may have been deleted. Saved views are listed in the <span className="md:hidden">menu</span>
        <span className="hidden md:inline">sidebar</span>.
      </EmptyState>
    );
  }
  // Keyed by view: the URL's overrides, focus and selection belong to one view.
  return <ViewBody key={found.id} view={found} />;
}

const DISPLAY_KEYS = [
  ['groupBy', 'group'],
  ['orderBy', 'order'],
  ['layout', 'layout'],
] as const;

/**
 * The view's name (editable), the filter bar seeded from it, and its issues. Changes to the filters or display live
 * in the URL as overrides of what the view saved (Back undoes them); while there are any, "Update view" stores them
 * and "Save as new" saves a copy. A workspace view lists issues across projects, each row with its project's chip.
 */
function ViewBody({ view }: { view: ViewRow }) {
  const { client } = useSync();
  const navigate = useNavigate();
  const search = useSearch({ from: '/w/$slug/v/$viewId' });
  const project = useView((s) => (view.projectId ? (s.get('projects', view.projectId) ?? null) : null), [view.projectId]);
  const [saving, setSaving] = useState(false);
  // A workspace view is changed (renamed, updated, saved as new) by admins only (SLATE-93: "Workspace-wide labels and
  // views become admin-only"). A member can still filter it; the overrides just stay in the URL.
  const role = useRole();
  const editable = view.projectId !== null || canAdmin(role);

  const saved = useMemo(() => normalizeStoredQuery(view.query), [view.query]);
  const savedDisplay = useMemo<Display>(
    () => ({ groupBy: saved.groupBy, orderBy: saved.orderBy, layout: saved.layout, showSubIssues: saved.showSubIssues ?? true }),
    [saved],
  );
  const groupBy = search.group ?? savedDisplay.groupBy;
  const orderBy = search.order ?? savedDisplay.orderBy;
  const layout = search.layout ?? savedDisplay.layout;
  const showSubIssues = search.sub !== undefined ? search.sub === 'show' : savedDisplay.showSubIssues;
  const fKey = filtersKey(search.f ?? saved.filters);
  const filters = useMemo<ViewFilters>(() => JSON.parse(fKey) as ViewFilters, [fKey]);
  const query = useMemo<ViewQuery>(
    () => ({ projectId: view.projectId, filters, groupBy, orderBy, layout, showSubIssues }),
    [view.projectId, filters, groupBy, orderBy, layout, showSubIssues],
  );
  const display: Display = { groupBy, orderBy, layout, showSubIssues };
  const displayChanged = DISPLAY_KEYS.some(([k]) => display[k] !== savedDisplay[k]) || showSubIssues !== savedDisplay.showSubIssues;
  const dirty = displayChanged || !sameFilters(filters, saved.filters);

  // An override equal to the saved value is dropped, so the URL is the view's own again once they match.
  const setDisplay = useCallback(
    (patch: DisplayPatch) => {
      const next: Display = { groupBy, orderBy, layout, showSubIssues, ...patch };
      void navigate({
        to: '.',
        search: (prev: ProjectSearch): ProjectSearch => ({
          ...prev,
          group: next.groupBy === savedDisplay.groupBy ? undefined : next.groupBy,
          order: next.orderBy === savedDisplay.orderBy ? undefined : next.orderBy,
          layout: next.layout === savedDisplay.layout ? undefined : next.layout,
          sub: next.showSubIssues === savedDisplay.showSubIssues ? undefined : next.showSubIssues ? 'show' : 'hide',
        }),
        replace: true,
      });
    },
    [navigate, groupBy, orderBy, layout, showSubIssues, savedDisplay],
  );
  const setFilters = useCallback(
    (next: ViewFilters, change: { replace?: boolean } = {}) => {
      const f = normalizeFilters(next);
      // On a view page `{}` is meaningful: every saved filter removed.
      void navigate({ to: '.', search: (prev: ProjectSearch): ProjectSearch => ({ ...prev, f: sameFilters(f, saved.filters) ? undefined : f }), replace: change.replace });
    },
    [navigate, saved.filters],
  );
  usePublishPaletteContext({ projectId: view.projectId ?? undefined, view: { query, set: setDisplay } }, [view.projectId, query, setDisplay]);

  const attempt = (run: () => void): boolean => {
    try {
      run();
      return true;
    } catch (e) {
      toast(messageOf(e));
      return false;
    }
  };
  const update = () => {
    if (attempt(() => client.mutate('view.update', { id: view.id, query: storedQuery(query) }))) void navigate({ to: '.', search: {}, replace: true });
  };
  const rename = (name: string) => attempt(() => client.mutate('view.update', { id: view.id, name }));
  const create = (defaults: NewIssueRequest = {}) => openNewIssue({ projectId: view.projectId ?? undefined, ...defaults });
  const scope = useMemo(() => ({ projectId: view.projectId }), [view.projectId]);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        lead={project ? <ProjectMark project={project} size="lg" /> : <ViewsIcon className="size-5 text-violet" />}
        title={
          editable ? (
            <EditableText
              label="View name"
              value={view.name}
              onCommit={rename}
              className="field-sizing-content max-w-full min-w-[6ch] rounded-md bg-transparent px-1.5 py-0.5 text-xl font-semibold tracking-tight text-fg outline-none transition hover:bg-wash/[0.04] focus:bg-wash/[0.06] focus:ring-2 focus:ring-violet/40 md:text-[22px]"
            />
          ) : (
            <span className="px-1.5" title={ADMIN_ONLY_TIP}>
              {view.name}
            </span>
          )
        }
        actions={
          <>
            <span className="rounded-md border border-line bg-wash/[0.03] px-1.5 py-0.5 text-[11px] tracking-wide text-muted">
              {project ? <span className="font-mono">{project.key}</span> : 'Workspace'}
            </span>
            {project?.state === 'archived' && <span className="rounded-full border border-amber/30 bg-amber/10 px-2 py-0.5 text-[11px] font-medium text-amber">Archived</span>}
            <div className="ml-auto flex items-center gap-2">
              <DisplayMenu query={query} onChange={setDisplay} />
              <button type="button" className={buttonClass} onClick={() => create()}>
                New issue
              </button>
            </div>
          </>
        }
      />
      <FilterBar
        filters={filters}
        onChange={setFilters}
        scope={scope}
        onSave={editable ? () => setSaving(true) : undefined}
        actions={
          dirty &&
          editable && (
            <>
              <button type="button" onClick={update} className={saveButtonClass}>
                Update view
              </button>
              <button type="button" onClick={() => setSaving(true)} className={secondaryActionClass}>
                Save as new
              </button>
            </>
          )
        }
      />
      <div className="min-h-0 flex-1">
        <IssuesPane query={query} project={project} onCreate={create} emptyTitle="Nothing in this view" emptyText="No issues match its filters right now." />
      </div>
      {saving && <SaveViewDialog query={storedQuery(query)} projectId={view.projectId} onClose={() => setSaving(false)} />}
    </div>
  );
}
