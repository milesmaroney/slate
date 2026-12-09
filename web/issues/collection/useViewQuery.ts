import { useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import type { ProjectSearch } from '../../router';
import { DEFAULT_VIEW, type GroupBy, type Layout, type OrderBy, type ViewFilters, type ViewQuery } from '../../../shared/view-query';
import { normalizeFilters } from '../../../shared/view-schema';

export type Display = Pick<ViewQuery, 'groupBy' | 'orderBy' | 'layout'> & { showSubIssues: boolean };
export type DisplayPatch = Partial<Display>;

/** The display options as URL search params. */
export const displaySearch = (d: Display): Pick<ProjectSearch, 'group' | 'order' | 'layout' | 'sub'> => ({
  group: d.groupBy,
  order: d.orderBy,
  layout: d.layout,
  sub: d.showSubIssues ? 'show' : 'hide',
});

/** Whether display options are the defaults (sub-issues shown). */
export const isDefaultDisplay = (d: Display): boolean =>
  d.groupBy === DEFAULT_VIEW.groupBy && d.orderBy === DEFAULT_VIEW.orderBy && d.layout === DEFAULT_VIEW.layout && d.showSubIssues;

/** A stable key for a filter set, so a query keeps its identity while the URL's filters are unchanged. */
export const filtersKey = (f: ViewFilters | undefined): string => JSON.stringify(f ?? {});

export interface ProjectView {
  query: ViewQuery;
  display: Display;
  setDisplay(patch: DisplayPatch): void;
  /** The filter bar's filters, from the URL (a milestone page's own milestone is not among them). */
  filters: ViewFilters;
  /** Pushes a history entry (Back restores the previous filters) unless `replace`. An empty set leaves no `f` param. */
  setFilters(next: ViewFilters, change?: { replace?: boolean }): void;
}

/** A project's issues and its milestone pages remember their display options separately. */
const storageKey = (projectId: string, milestone: boolean) => `slate:view:${projectId}${milestone ? ':milestone' : ''}`;

const GROUPS: readonly GroupBy[] = ['status', 'priority', 'type', 'label', 'milestone', 'none'];
const ORDERS: readonly OrderBy[] = ['manual', 'priority', 'updated', 'created'];
const LAYOUTS: readonly Layout[] = ['list', 'board'];
const pick = <T>(allowed: readonly T[], v: unknown): T | undefined => allowed.find((a) => a === v);

/** The last display options stored under `key`; anything unreadable or stale is ignored. */
export function storedDisplay(key: string): DisplayPatch {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return {};
    const showSubIssues = typeof raw.showSubIssues === 'boolean' ? raw.showSubIssues : undefined;
    return { groupBy: pick(GROUPS, raw.groupBy), orderBy: pick(ORDERS, raw.orderBy), layout: pick(LAYOUTS, raw.layout), showSubIssues };
  } catch {
    return {};
  }
}

/**
 * The project's view: display options from the URL first (`sub=hide` hides sub-issues), then the last ones used for
 * this project (localStorage), then DEFAULT_VIEW (sub-issues shown); filters from the URL's `f`. The display setter
 * writes both. The returned query keeps its identity while its fields are unchanged, so `useView(..., [query])` only
 * re-evaluates when something real changed. With `milestoneId` (a milestone page) the issues are that milestone's.
 */
export function useViewQuery(projectId: string, milestoneId?: string): ProjectView {
  const search = useSearch({ from: '/w/$slug/p/$key' });
  // No `from`: the search changes on the route in view (the Issues tab or a milestone page), not on the project route.
  const navigate = useNavigate();
  const key = storageKey(projectId, milestoneId !== undefined);
  const saved = useMemo(() => storedDisplay(key), [key, search.group, search.order, search.layout, search.sub]); // eslint-disable-line react-hooks/exhaustive-deps
  const groupBy = search.group ?? saved.groupBy ?? DEFAULT_VIEW.groupBy;
  const orderBy = search.order ?? saved.orderBy ?? DEFAULT_VIEW.orderBy;
  const layout = search.layout ?? saved.layout ?? DEFAULT_VIEW.layout;
  const showSubIssues = search.sub !== undefined ? search.sub === 'show' : (saved.showSubIssues ?? true);
  const fKey = filtersKey(search.f);
  const filters = useMemo<ViewFilters>(() => JSON.parse(fKey) as ViewFilters, [fKey]);
  const query = useMemo<ViewQuery>(
    () => ({ projectId, filters: milestoneId ? { ...filters, milestoneIds: [milestoneId] } : filters, groupBy, orderBy, layout, showSubIssues }),
    [projectId, milestoneId, filters, groupBy, orderBy, layout, showSubIssues],
  );
  const display = useMemo<Display>(() => ({ groupBy, orderBy, layout, showSubIssues }), [groupBy, orderBy, layout, showSubIssues]);

  const setDisplay = useCallback(
    (patch: DisplayPatch) => {
      const next: Display = { groupBy, orderBy, layout, showSubIssues, ...patch };
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Storage full or blocked: the URL still carries the choice.
      }
      void navigate({ to: '.', search: (prev: ProjectSearch): ProjectSearch => ({ ...prev, ...displaySearch(next) }), replace: true });
    },
    [navigate, key, groupBy, orderBy, layout, showSubIssues],
  );
  const setFilters = useCallback(
    (next: ViewFilters, change: { replace?: boolean } = {}) => {
      const f = normalizeFilters(next);
      void navigate({ to: '.', search: (prev: ProjectSearch): ProjectSearch => ({ ...prev, f: Object.keys(f).length > 0 ? f : undefined }), replace: change.replace });
    },
    [navigate],
  );
  return { query, display, setDisplay, filters, setFilters };
}
