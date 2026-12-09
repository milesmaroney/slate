import { createElement, type ReactNode } from 'react';
import type { MemoryStore } from '../../shared/memory-store';
import { live } from '../../shared/mutators/common';
import { currentMembers, formerMembers } from '../../shared/members';
import { issueTypesList, labelsFor, milestonesFor, projectsList, statusesFor } from '../../shared/queries';
import { PRIORITIES, PRIORITY_LABELS, STATUS_CATEGORIES, type LabelRow, type MemberRow, type Priority, type StatusRow } from '../../shared/schema';
import { CATEGORY_COLOR, CATEGORY_LABEL, type ViewFilters } from '../../shared/view-query';
import { normalizeFilters } from '../../shared/view-schema';
import { MilestoneIcon, PriorityIcon, StatusIcon, TypeDot, TypeIcon } from '../issues/pickers/icons';

export type FieldId = 'status' | 'category' | 'type' | 'priority' | 'labels' | 'assignee' | 'creator' | 'milestone' | 'text' | 'completed';

/** What the fields are offered for: one project's issues, or (null) the workspace's. */
export interface FilterScope {
  projectId: string | null;
  /** The signed-in user: a creator filter saved with their id (over MCP, by email) reads as "me". */
  meId?: string;
}

export interface FilterOption {
  id: string;
  label: string;
  icon?: ReactNode;
  hint?: ReactNode;
  keywords?: string[];
  /** A heading the menu shows before the first option of this group (options of one group stay together). */
  group?: string;
}

/**
 * One filter field. `multi` fields toggle values (OR within the field), `single` fields hold one value (picking it
 * again removes the filter), `text` is the search chip. Option ids are strings; each field maps them to and from its
 * `ViewFilters` key. Every result goes through `normalizeFilters`, so an emptied field drops out (FM-50).
 */
export interface FilterField {
  id: FieldId;
  label: string;
  kind: 'multi' | 'single' | 'text';
  /** The field's icon in the Filter menu. */
  icon?: ReactNode;
  active(f: ViewFilters): boolean;
  options(s: MemoryStore, scope: FilterScope): FilterOption[];
  /** The options the filter holds now (ids it names that no option stands for, a deleted status say, are left out). */
  selected(s: MemoryStore, f: ViewFilters, scope: FilterScope): string[];
  /** The filters with this field set to exactly these options (none: the field is removed). */
  write(s: MemoryStore, f: ViewFilters, optionIds: string[], scope: FilterScope): ViewFilters;
  remove(f: ViewFilters): ViewFilters;
}

const hintClass = 'font-mono text-[11px] text-faint';
const keyHint = (key: string) => createElement('span', { 'aria-hidden': true, className: hintClass }, key);

/** Sets one key of the filters (undefined removes it) and normalises. */
function put<K extends keyof ViewFilters>(f: ViewFilters, key: K, value: ViewFilters[K] | undefined): ViewFilters {
  const next: ViewFilters = { ...f };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return normalizeFilters(next);
}

const isActive = (key: keyof ViewFilters) => (f: ViewFilters) => {
  const v = f[key];
  return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== '';
};

/** A field whose option ids are the filter's own ids (types, labels). */
function idField(id: FieldId, label: string, key: 'typeIds' | 'labelIds', options: FilterField['options'], icon?: ReactNode): FilterField {
  return {
    id, label, kind: 'multi', icon, options,
    active: isActive(key),
    selected: (s, f, scope) => {
      const known = new Set(options(s, scope).map((o) => o.id));
      return (f[key] ?? []).filter((x) => known.has(x));
    },
    write: (_s, f, ids) => put(f, key, ids),
    remove: (f) => put(f, key, undefined),
  };
}

/** Live statuses of live projects, each project's in board order, projects in sidebar order. */
const allStatuses = (s: MemoryStore): StatusRow[] => projectsList(s).flatMap((p) => statusesFor(s, p.id));
const nameKey = (name: string) => `name:${name.trim().toLowerCase()}`;

/**
 * Status. In a project: its statuses. Workspace-wide, statuses are per project, so an option is a status name
 * ("In Progress") and stands for every project's status of that name, as MCP `save_view` stores it.
 */
const statusField: FilterField = {
  id: 'status',
  label: 'Status',
  kind: 'multi',
  icon: createElement(StatusIcon, { category: 'started', color: CATEGORY_COLOR.started }),
  active: isActive('statusIds'),
  options(s, scope) {
    if (scope.projectId) {
      return statusesFor(s, scope.projectId).map((st) => ({ id: st.id, label: st.name, icon: createElement(StatusIcon, { category: st.category, color: st.color }) }));
    }
    const byName = new Map<string, StatusRow>();
    const ordered = STATUS_CATEGORIES.flatMap((c) => allStatuses(s).filter((st) => st.category === c));
    for (const st of ordered) if (!byName.has(nameKey(st.name))) byName.set(nameKey(st.name), st);
    return [...byName].map(([id, st]) => ({ id, label: st.name, icon: createElement(StatusIcon, { category: st.category, color: st.color }) }));
  },
  selected(s, f, scope) {
    const ids = new Set(f.statusIds ?? []);
    if (scope.projectId) return statusesFor(s, scope.projectId).filter((st) => ids.has(st.id)).map((st) => st.id);
    return [...new Set(allStatuses(s).filter((st) => ids.has(st.id)).map((st) => nameKey(st.name)))];
  },
  write(s, f, optionIds, scope) {
    if (scope.projectId) return put(f, 'statusIds', optionIds);
    const names = new Set(optionIds);
    return put(f, 'statusIds', allStatuses(s).filter((st) => names.has(nameKey(st.name))).map((st) => st.id));
  },
  remove: (f) => put(f, 'statusIds', undefined),
};

const categoryField: FilterField = {
  id: 'category',
  label: 'Status category',
  kind: 'multi',
  icon: createElement(StatusIcon, { category: 'unstarted', color: CATEGORY_COLOR.unstarted }),
  active: isActive('categories'),
  options: () => STATUS_CATEGORIES.map((c) => ({ id: c, label: CATEGORY_LABEL[c], icon: createElement(StatusIcon, { category: c, color: CATEGORY_COLOR[c] }) })),
  selected: (_s, f) => STATUS_CATEGORIES.filter((c) => f.categories?.includes(c)),
  write: (_s, f, ids) => put(f, 'categories', STATUS_CATEGORIES.filter((c) => ids.includes(c))),
  remove: (f) => put(f, 'categories', undefined),
};

const typeField = idField(
  'type',
  'Type',
  'typeIds',
  (s) => issueTypesList(s).map((t) => ({ id: t.id, label: t.name, icon: createElement(TypeIcon, { icon: t.icon, color: t.color }) })),
  createElement(TypeIcon, { icon: 'check', color: '#a3a8bd' }),
);

const priorityField: FilterField = {
  id: 'priority',
  label: 'Priority',
  kind: 'multi',
  icon: createElement(PriorityIcon, { priority: 2 }),
  active: isActive('priorities'),
  options: () => PRIORITIES.map((p) => ({ id: String(p), label: PRIORITY_LABELS[p], icon: createElement(PriorityIcon, { priority: p }), keywords: [String(p)] })),
  selected: (_s, f) => PRIORITIES.filter((p) => f.priorities?.includes(p)).map(String),
  write: (_s, f, ids) => put(f, 'priorities', PRIORITIES.filter((p) => ids.includes(String(p))) as Priority[]),
  remove: (f) => put(f, 'priorities', undefined),
};

/** Workspace-wide: every live label, a project's marked with its key. */
function labelOptions(s: MemoryStore, scope: FilterScope): FilterOption[] {
  const option = (l: LabelRow, hint?: string) => ({ id: l.id, label: l.name, icon: createElement(TypeDot, { color: l.color }), hint: hint ? keyHint(hint) : undefined });
  if (scope.projectId) return labelsFor(s, scope.projectId).map((l) => option(l));
  const projects = projectsList(s);
  const byName = (a: LabelRow, b: LabelRow) => a.name.localeCompare(b.name);
  return [
    ...labelsFor(s, null).map((l) => option(l)),
    ...projects.flatMap((p) => live(s.find('labels', { projectId: p.id })).sort(byName).map((l) => option(l, p.key))),
  ];
}

const labelsField = idField('labels', 'Labels', 'labelIds', labelOptions, createElement(TypeDot, { color: '#8b7bff' }));

/** Me, Unassigned, the current members, then the former members under their own heading. */
function assigneeOptions(s: MemoryStore, scope: FilterScope): FilterOption[] {
  const person = (m: MemberRow, group?: string): FilterOption => ({ id: m.id, label: m.name, hint: group ? undefined : keyHint(m.email), keywords: [m.email], group });
  return [
    { id: 'me', label: 'Me' },
    { id: 'none', label: 'Unassigned' },
    ...currentMembers(s).filter((m) => m.id !== scope.meId).map((m) => person(m)),
    ...formerMembers(s).filter((m) => m.id !== scope.meId).map((m) => person(m, 'Former members')),
  ];
}

const assigneeField: FilterField = {
  id: 'assignee',
  label: 'Assignee',
  kind: 'single',
  active: (f) => f.assignee !== undefined,
  options: assigneeOptions,
  // The signed-in user's own id (a view saved over MCP by email) reads as Me.
  selected: (_s, f, scope) => (f.assignee === undefined ? [] : [f.assignee === scope.meId ? 'me' : f.assignee]),
  write: (_s, f, ids) => put(f, 'assignee', ids[0]),
  remove: (f) => put(f, 'assignee', undefined),
};

/**
 * Creator: "me", or a member's id (a view saved over MCP by email). The id of whoever is signed in reads as Me. There is
 * no "none": every issue has a creator. Issues an agent created are its client's, never the person's.
 */
const creatorField: FilterField = {
  id: 'creator',
  label: 'Creator',
  kind: 'single',
  active: (f) => f.creator !== undefined,
  options: () => [{ id: 'me', label: 'Me' }],
  selected: (_s, f, scope) => (f.creator === undefined ? [] : [f.creator === scope.meId ? 'me' : f.creator]),
  write: (_s, f, ids) => put(f, 'creator', ids[0]),
  remove: (f) => put(f, 'creator', undefined),
};

const NO_MILESTONE = 'none';

const milestoneField: FilterField = {
  id: 'milestone',
  label: 'Milestone',
  kind: 'multi',
  icon: createElement(MilestoneIcon, {}),
  active: isActive('milestoneIds'),
  options(s, scope) {
    const none = { id: NO_MILESTONE, label: 'No milestone', icon: createElement(MilestoneIcon, { empty: true }) };
    const entries = scope.projectId
      ? milestonesFor(s, scope.projectId).map((m) => ({ m, label: m.name }))
      : // Archived projects' too: a view saved from one still names its milestone.
        projectsList(s).flatMap((p) => milestonesFor(s, p.id).map((m) => ({ m, label: `${p.key} · ${m.name}` })));
    return [none, ...entries.map(({ m, label }) => ({ id: m.id, label, icon: createElement(MilestoneIcon, {}) }))];
  },
  selected(s, f, scope) {
    const known = new Set(milestoneField.options(s, scope).map((o) => o.id));
    return (f.milestoneIds ?? []).map((id) => id ?? NO_MILESTONE).filter((id) => known.has(id));
  },
  write: (_s, f, ids) => put(f, 'milestoneIds', ids.map((id) => (id === NO_MILESTONE ? null : id))),
  remove: (f) => put(f, 'milestoneIds', undefined),
};

const textField: FilterField = {
  id: 'text',
  label: 'Text',
  kind: 'text',
  active: (f) => !!f.text,
  options: () => [],
  selected: (_s, f) => (f.text ? [f.text] : []),
  write: (_s, f, ids) => put(f, 'text', ids[0]),
  remove: (f) => put(f, 'text', undefined),
};

const completedField: FilterField = {
  id: 'completed',
  label: 'Show completed',
  kind: 'single',
  active: (f) => f.includeCompleted !== undefined,
  options: () => [
    { id: 'true', label: 'Yes' },
    { id: 'false', label: 'No' },
  ],
  selected: (_s, f) => (f.includeCompleted === undefined ? [] : [String(f.includeCompleted)]),
  write: (_s, f, ids) => put(f, 'includeCompleted', ids[0] === undefined ? undefined : ids[0] === 'true'),
  remove: (f) => put(f, 'includeCompleted', undefined),
};

/** Every field, in the Filter menu's order. */
export const FILTER_FIELDS: readonly FilterField[] = [statusField, categoryField, typeField, priorityField, labelsField, assigneeField, creatorField, milestoneField, textField, completedField];

export const fieldById = (id: FieldId): FilterField => FILTER_FIELDS.find((f) => f.id === id)!;

/** The active fields, in menu order. */
export const activeFields = (f: ViewFilters, hidden: readonly FieldId[] = []): FilterField[] => FILTER_FIELDS.filter((field) => !hidden.includes(field.id) && field.active(f));

/** One option toggled in a multi field, or set (picked again: removed) in a single field. */
export function toggleOption(s: MemoryStore, f: ViewFilters, field: FilterField, optionId: string, scope: FilterScope): ViewFilters {
  const current = field.selected(s, f, scope);
  if (field.kind === 'single') return current.includes(optionId) ? field.remove(f) : field.write(s, f, [optionId], scope);
  const next = current.includes(optionId) ? current.filter((id) => id !== optionId) : [...current, optionId];
  return next.length === 0 ? field.remove(f) : field.write(s, f, next, scope);
}

const UNKNOWN: Partial<Record<FieldId, string>> = { status: 'a deleted status', type: 'a deleted type', labels: 'a deleted label', milestone: 'a deleted milestone', assignee: 'another member' };

/**
 * The chip's words, as its lead and the rest: "Status" + "is In Progress", "is In Progress, Todo", "is any of A, B, C";
 * a creator reads "Created by" + "me". Values read in the field's option order, each name once. A filter whose every
 * value is gone (a deleted status) says so: it matches nothing (FM-49).
 */
export function chipParts(s: MemoryStore, f: ViewFilters, field: FilterField, scope: FilterScope): [string, string] {
  const selected = new Set(field.selected(s, f, scope));
  // Each name once: a workspace label filter widened by name holds every project's "Bug", one option each.
  const labels = [...new Set(field.options(s, scope).filter((o) => selected.has(o.id)).map((o) => o.label))];
  if (field.id === 'creator') return ['Created by', labels.length ? 'me' : 'another member'];
  if (labels.length === 0) return [field.label, `is ${UNKNOWN[field.id] ?? 'unknown'}`];
  return [field.label, `${labels.length > 2 ? 'is any of' : 'is'} ${labels.join(', ')}`];
}

/** The chip's words in one string: "Status is In Progress", "Created by me". */
export const chipText = (s: MemoryStore, f: ViewFilters, field: FilterField, scope: FilterScope): string => chipParts(s, f, field, scope).join(' ');

/**
 * A project's filters made workspace-wide (a project page's filters saved for the workspace). Statuses and project
 * labels are per project, so each named one stands for every live status (label) of that name across projects; the
 * chip already reads them by name. Ids that name nothing live are kept, so a stale filter still matches nothing
 * (FM-49). Milestones belong to one project and keep their ids (the chip says "KEY · name").
 */
export function widenToWorkspace(s: MemoryStore, f: ViewFilters): ViewFilters {
  let next = f;
  if (f.statusIds?.length) {
    const live_ = new Set(allStatuses(s).map((st) => st.id));
    const names = statusField.selected(s, f, { projectId: null });
    const widened = statusField.write(s, f, names, { projectId: null }).statusIds ?? [];
    next = put(next, 'statusIds', [...widened, ...f.statusIds.filter((id) => !live_.has(id))]);
  }
  if (f.labelIds?.length) {
    const all = live(s.find('labels'));
    const names = new Set(all.filter((l) => f.labelIds!.includes(l.id)).map((l) => l.name.trim().toLowerCase()));
    const widened = all.filter((l) => names.has(l.name.trim().toLowerCase())).map((l) => l.id);
    const known = new Set(all.map((l) => l.id));
    next = put(next, 'labelIds', [...widened, ...f.labelIds.filter((id) => !known.has(id))]);
  }
  return next;
}
