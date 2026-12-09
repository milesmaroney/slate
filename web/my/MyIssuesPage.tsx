import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { DEFAULT_VIEW, type ViewFilters, type ViewQuery } from '../../shared/view-query';
import { normalizeFilters } from '../../shared/view-schema';
import { UserIcon } from '../app/icons';
import { DisplayMenu } from '../issues/collection/DisplayMenu';
import { IssuesPane } from '../issues/collection/IssuesPane';
import { filtersKey, storedDisplay, type Display, type DisplayPatch } from '../issues/collection/useViewQuery';
import { usePublishPaletteContext } from '../palette/context';
import type { MySearch } from '../router';
import { useSync } from '../sync/react';
import { PageHeader } from '../ui/screens';
import { FilterBar } from '../views/FilterBar';

export type MyTab = 'assigned' | 'created';

/**
 * Each tab is a workspace-wide view of one fixed filter: Assigned is `assignee: me`, Created is `creator: me`. The
 * filter bar narrows within it and doesn't offer the tab's own field (Assignee on Assigned, Creator on Created). Archived projects are left
 * out, as in every workspace-wide view.
 */
const TABS = [
  { id: 'assigned', label: 'Assigned', base: { assignee: 'me' }, hidden: ['assignee'], empty: 'Nothing assigned to you.', hint: 'Issues assigned to you in any project show up here.' },
  { id: 'created', label: 'Created', base: { creator: 'me' }, hidden: ['creator'], empty: "You haven't created any issues.", hint: 'Issues you create, in any project, show up here.' },
] as const satisfies readonly { id: MyTab; label: string; base: ViewFilters; hidden: readonly ('assignee' | 'creator')[]; empty: string; hint: string }[];

const PANEL_ID = 'my-issues-panel';
const tabId = (id: MyTab) => `my-issues-tab-${id}`;
/** Display options are remembered per tab. */
const storageKey = (tab: MyTab) => `slate:view:my:${tab}`;

function readDisplay(tab: MyTab): Display {
  const s = storedDisplay(storageKey(tab));
  return { groupBy: s.groupBy ?? DEFAULT_VIEW.groupBy, orderBy: s.orderBy ?? DEFAULT_VIEW.orderBy, layout: s.layout ?? DEFAULT_VIEW.layout, showSubIssues: s.showSubIssues ?? true };
}

/** My Issues at `/w/$slug/my`: Assigned (default) and Created (`?tab=created`), across every project. */
export function MyIssuesPage() {
  const search = useSearch({ from: '/w/$slug/my' });
  const tab = TABS.find((t) => t.id === (search.tab ?? 'assigned'))!;
  const [actions, setActions] = useState<HTMLElement | null>(null);
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="My Issues" lead={<UserIcon className="size-5 text-violet" />}>
        <div className="flex flex-wrap items-stretch justify-between gap-x-3 px-4 md:px-6">
          <MyTabs selected={tab.id} />
          <div ref={setActions} className="flex items-center gap-2 py-2 empty:hidden" />
        </div>
      </PageHeader>
      {/* Keyed by tab: focus, selection and display belong to one tab. */}
      <TabBody key={tab.id} tab={tab} filtersFromUrl={search.f} actions={actions} />
    </div>
  );
}

type Tab = (typeof TABS)[number];

/** One tab's collection. `actions` is the header slot Display renders into. */
function TabBody({ tab, filtersFromUrl, actions }: { tab: Tab; filtersFromUrl: ViewFilters | undefined; actions: HTMLElement | null }) {
  const navigate = useNavigate();
  const [display, setDisplayState] = useState<Display>(() => readDisplay(tab.id));
  // The bar's filters, from the URL (Back restores them). The tab's own filter is not among them.
  const fKey = filtersKey(withoutBase(filtersFromUrl ?? {}, tab));
  const filters = useMemo<ViewFilters>(() => JSON.parse(fKey) as ViewFilters, [fKey]);
  const query = useMemo<ViewQuery>(() => ({ projectId: null, filters: { ...filters, ...tab.base }, ...display }), [filters, tab.base, display]);

  const setDisplay = useCallback(
    (patch: DisplayPatch) => {
      setDisplayState((prev) => {
        const next = { ...prev, ...patch };
        try {
          localStorage.setItem(storageKey(tab.id), JSON.stringify(next));
        } catch {
          // Storage full or blocked: the choice lasts until the page is left.
        }
        return next;
      });
    },
    [tab.id],
  );
  const setFilters = useCallback(
    (next: ViewFilters, change: { replace?: boolean } = {}) => {
      const f = normalizeFilters(withoutBase(next, tab));
      void navigate({ to: '.', search: (prev: MySearch): MySearch => ({ ...prev, f: Object.keys(f).length > 0 ? f : undefined }), replace: change.replace });
    },
    [navigate, tab],
  );
  usePublishPaletteContext({ view: { query, set: setDisplay } }, [query, setDisplay]);
  const scope = useMemo(() => ({ projectId: null }), []);
  const filtered = Object.keys(filters).length > 0;

  return (
    <div id={PANEL_ID} role="tabpanel" aria-labelledby={tabId(tab.id)} className="flex min-h-0 flex-1 flex-col">
      {actions && createPortal(<DisplayMenu query={query} onChange={setDisplay} />, actions)}
      <FilterBar filters={filters} onChange={setFilters} scope={scope} hidden={tab.hidden} />
      <div className="min-h-0 flex-1">
        <IssuesPane
          query={query}
          project={null}
          emptyTitle={filtered ? 'No matching issues' : tab.empty}
          emptyText={filtered ? 'Change the filters, or clear them with Shift+F.' : tab.hint}
        />
      </div>
    </div>
  );
}

/** The tab's own filter (assignee on Assigned, creator on Created) is never the bar's, even from a hand-made URL. */
function withoutBase(f: ViewFilters, tab: Tab): ViewFilters {
  const { [tab.id === 'assigned' ? 'assignee' : 'creator']: _own, ...rest } = f;
  return rest;
}

const tabClass = [
  'relative flex items-center rounded-t-md px-2 py-2.5 text-[13px] font-medium text-muted outline-none transition-colors hover:text-fg',
  'focus-visible:ring-2 focus-visible:ring-violet/60 aria-selected:text-fg',
  'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-linear-to-r after:from-violet after:to-cyan',
  'after:opacity-0 after:shadow-[0_0_10px_rgb(139_123_255/0.7)] after:transition-opacity aria-selected:after:opacity-100',
].join(' ');

/** Assigned and Created as links (each tab has its URL); roving focus with the arrow keys, Home and End. */
function MyTabs({ selected }: { selected: MyTab }) {
  const { workspace } = useSync();
  const refs = useRef(new Map<MyTab, HTMLAnchorElement>());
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
    <div role="tablist" aria-label="My Issues" className="-ml-2 flex items-stretch gap-1" onKeyDown={onKeyDown}>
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
            to="/w/$slug/my"
            params={{ slug: workspace.slug }}
            search={t.id === 'assigned' ? {} : { tab: t.id }}
            className={tabClass}
          >
            {t.label}
          </Link>
        );
      })}
    </div>
  );
}
