import * as v from 'valibot';
import { STATUS_CATEGORIES, type StoredViewQuery } from './schema';
import { PrioritySchema } from './mutators/common';
import { DEFAULT_VIEW, type ViewFilters } from './view-query';

const UUID = v.pipe(v.string(), v.uuid('Must be a UUID.'));
const ids = v.pipe(v.array(UUID), v.maxLength(200, 'At most 200 ids.'));

/** One entry of each list filter, for salvaging a damaged stored filter entry by entry. */
const ELEMENTS = {
  statusIds: UUID,
  categories: v.picklist(STATUS_CATEGORIES, `Category must be one of: ${STATUS_CATEGORIES.join(', ')}.`),
  typeIds: UUID,
  priorities: PrioritySchema,
  labelIds: UUID,
  milestoneIds: v.nullable(UUID),
};
const LIST_KEYS = Object.keys(ELEMENTS) as (keyof typeof ELEMENTS)[];

const FILTER_ENTRIES = {
  statusIds: v.optional(ids),
  categories: v.optional(v.array(ELEMENTS.categories)),
  typeIds: v.optional(ids),
  priorities: v.optional(v.array(ELEMENTS.priorities)),
  labelIds: v.optional(ids),
  assignee: v.optional(v.union([v.literal('me'), v.literal('none'), UUID], 'Assignee must be "me", "none" or a user id.')),
  creator: v.optional(v.union([v.literal('me'), UUID], 'Creator must be "me" or a user id.')),
  milestoneIds: v.optional(v.pipe(v.array(ELEMENTS.milestoneIds), v.maxLength(200, 'At most 200 ids.'))),
  text: v.optional(v.pipe(v.string(), v.maxLength(200, 'Search text must be 200 characters or fewer.'))),
  includeCompleted: v.optional(v.boolean('includeCompleted must be true or false.')),
  includeArchived: v.optional(v.boolean('includeArchived must be true or false.')),
};
const FilterKeys = Object.keys(FILTER_ENTRIES) as (keyof typeof FILTER_ENTRIES)[];

/** A view's filters as the URL and a save accept them. */
export const ViewFiltersSchema = v.object(FILTER_ENTRIES);

/**
 * Drops what means "no filter": empty arrays and blank text (the rest is trimmed). Applied at every boundary (a view
 * save, the URL, MCP `run_view`) so a cleared chip shows everything again (FM-50). Returns a new object.
 */
export function normalizeFilters(f: ViewFilters): ViewFilters {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(f)) {
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (key === 'text') {
      const text = String(value).trim();
      if (text) out.text = text;
      continue;
    }
    out[key] = value;
  }
  return out as ViewFilters;
}

const GroupBySchema = v.picklist(['status', 'priority', 'type', 'label', 'milestone', 'none'], 'GroupBy must be one of: status, priority, type, label, milestone, none.');
const OrderBySchema = v.picklist(['manual', 'priority', 'updated', 'created'], 'OrderBy must be one of: manual, priority, updated, created.');
const LayoutSchema = v.picklist(['list', 'board'], 'Layout must be one of: list, board.');

/** What a view stores. Missing fields take the defaults; filters come out normalised. */
export const StoredViewQuerySchema = v.pipe(
  v.object({
    filters: v.optional(v.object(FILTER_ENTRIES), {}),
    groupBy: v.optional(GroupBySchema, DEFAULT_VIEW.groupBy),
    orderBy: v.optional(OrderBySchema, DEFAULT_VIEW.orderBy),
    layout: v.optional(LayoutSchema, DEFAULT_VIEW.layout),
    showSubIssues: v.optional(v.boolean('showSubIssues must be true or false.')),
  }),
  v.transform((q): StoredViewQuery => {
    const { showSubIssues, ...rest } = q;
    return { ...rest, filters: normalizeFilters(q.filters as ViewFilters), ...(showSubIssues === undefined ? {} : { showSubIssues }) };
  }),
);

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const orDefault = <S extends v.GenericSchema>(schema: S, value: unknown, fallback: v.InferOutput<S>): v.InferOutput<S> => {
  const r = v.safeParse(schema, value);
  return r.success ? r.output : fallback;
};

/** An id that no row has: a filter holding only this matches nothing (FM-49). */
const NO_SUCH_ID = '00000000-0000-0000-0000-000000000000';
const MAX_IDS = 200;
const ID_LISTS = new Set<string>(['statusIds', 'typeIds', 'labelIds', 'milestoneIds']);

/**
 * A stored query read back from a row, for readers. The `views.query` column defaults to `{}` and may predate newer
 * fields, so anything missing or damaged takes its default, field by field, and the rest survives. Never throws.
 * A damaged filter never widens: a list keeps its valid entries, and when it had entries but none are valid it is
 * kept as it was (every entry unknown, so it matches nothing); a damaged assignee or creator matches nobody; a damaged
 * includeCompleted is false.
 */
export function normalizeStoredQuery(raw: unknown): StoredViewQuery {
  const r = isRecord(raw) ? raw : {};
  const rawFilters = isRecord(r.filters) ? r.filters : {};
  const filters: Record<string, unknown> = {};
  for (const key of LIST_KEYS) {
    const value = rawFilters[key];
    if (value === undefined || value === null) continue;
    const list = (Array.isArray(value) ? value : [value]).slice(0, MAX_IDS);
    const valid = list.filter((x) => v.safeParse(ELEMENTS[key], x).success);
    // Nothing valid: keep the entries so the filter still matches nothing. An id that isn't a string (a number, an
    // object) is swapped for the nil UUID, so it is an unknown id like any other and never reaches a row lookup.
    const kept = ID_LISTS.has(key) ? list.map((x) => (typeof x === 'string' || (key === 'milestoneIds' && x === null) ? x : NO_SUCH_ID)) : list;
    filters[key] = valid.length > 0 ? valid : kept;
  }
  if (rawFilters.assignee !== undefined && rawFilters.assignee !== null) {
    const assignee = v.safeParse(FILTER_ENTRIES.assignee, rawFilters.assignee);
    filters.assignee = assignee.success ? assignee.output : NO_SUCH_ID;
  }
  if (rawFilters.creator !== undefined && rawFilters.creator !== null) {
    const creator = v.safeParse(FILTER_ENTRIES.creator, rawFilters.creator);
    filters.creator = creator.success ? creator.output : NO_SUCH_ID;
  }
  if (typeof rawFilters.text === 'string') filters.text = rawFilters.text.slice(0, 200);
  // Absent shows completed issues, so a damaged value must not read as absent: it hides them, the narrower reading.
  if (rawFilters.includeCompleted !== undefined) filters.includeCompleted = rawFilters.includeCompleted === true;
  if (typeof rawFilters.includeArchived === 'boolean') filters.includeArchived = rawFilters.includeArchived;
  const showSubIssues = typeof r.showSubIssues === 'boolean' ? { showSubIssues: r.showSubIssues } : {};
  return {
    filters: normalizeFilters(filters as ViewFilters),
    groupBy: orDefault(GroupBySchema, r.groupBy, DEFAULT_VIEW.groupBy),
    orderBy: orDefault(OrderBySchema, r.orderBy, DEFAULT_VIEW.orderBy),
    layout: orDefault(LayoutSchema, r.layout, DEFAULT_VIEW.layout),
    ...showSubIssues,
  };
}

/**
 * The `f` search param (filters as JSON) read back for the router. Not an object: no filters. Valid: normalised (an
 * object, possibly empty). Damaged (a hand-edited URL): salvaged entry by entry like a stored view, so it never widens.
 */
export function filtersFromSearch(raw: unknown): ViewFilters | undefined {
  if (!isRecord(raw)) return undefined;
  const parsed = v.safeParse(ViewFiltersSchema, raw);
  return parsed.success ? normalizeFilters(parsed.output as ViewFilters) : normalizeStoredQuery({ filters: raw }).filters;
}

/** Order-free key of one filter value, so `[a, b]` and `[b, a]` compare equal. */
const canonical = (value: unknown): string => (Array.isArray(value) ? JSON.stringify(value.map((x) => JSON.stringify(x)).sort()) : JSON.stringify(value));

/** Whether two filter sets mean the same thing: both normalised, the values of a list in any order. */
export function sameFilters(a: ViewFilters, b: ViewFilters): boolean {
  const x = normalizeFilters(a) as Record<string, unknown>;
  const y = normalizeFilters(b) as Record<string, unknown>;
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].every((k) => k in x && k in y && canonical(x[k]) === canonical(y[k]));
}
