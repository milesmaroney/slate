import type { ReactNode } from 'react';
import { labelColorFor } from '../../shared/defaults';
import { formatIssueId, newId } from '../../shared/ids';
import type { MemoryStore } from '../../shared/memory-store';
import { bySortOrder, live } from '../../shared/mutators/common';
import { projectChoiceLabel, projectsArchivedLast } from '../../shared/queries';
import type { IssueRow, ProjectRow } from '../../shared/schema';
import type { NewIssueRequest } from '../issues/newIssue';
import type { SyncClient } from '../sync/client';
import { GROUPS, LAYOUTS, ORDERS } from '../issues/collection/DisplayMenu';
import { copyText, copyValues } from '../issues/copy';
import { searchIssueRefs } from '../issues/search';
import { createPatch, isCurrent, pickerItems, sharedProject } from '../issues/pickers/options';
import { openAttachLink } from '../issues/Attachments';
import { openMoveIssue } from '../issues/MoveIssueDialog';
import { openParentPicker } from '../issues/pickers/IssuePicker';
import { RELATION_CHOICES, openRelationPicker } from '../issues/Relations';
import { applyPatch, type IssuePatch, type PickerKind } from '../issues/pickers/target';
import { messageOf, toast } from '../ui/toast';
import type { PaletteContext } from './context';

export type PageId = PickerKind | 'groupBy' | 'orderBy' | 'link' | 'views' | 'workspaces';

export interface PaletteCommand {
  /** Unique within the page; also cmdk's item value. */
  id: string;
  label: string;
  group?: string;
  keywords?: string[];
  icon?: ReactNode;
  hint?: ReactNode;
  /** Label of the registered binding that does the same thing; the row shows its keys. */
  shortcut?: string;
  selected?: boolean;
  /** Shown whatever the query (issue search results are matched already). */
  unfiltered?: boolean;
  /** Pushes a page instead of running. */
  page?: PageId;
  run?(): void;
  /** Run after the palette has closed and handed focus back (opening another dialog). */
  afterClose?: boolean;
  /** Labels: the palette stays open for another pick. */
  keepOpen?: boolean;
  /** Shown but not selectable: explains why there is nothing to pick. */
  disabled?: boolean;
}

/** What commands need from the app. The palette supplies it. */
export interface PaletteEnv {
  s: MemoryStore;
  ctx: PaletteContext;
  client: SyncClient;
  meId: string;
  slug: string;
  openIssue(project: ProjectRow, issue: IssueRow): void;
  openProject(key: string): void;
  /** The project's Milestones tab. */
  openMilestones(key: string): void;
  openInsights(key: string): void;
  /** A saved view's page. */
  openView(viewId: string): void;
  /** One of the workspace's own pages. */
  go(place: 'inbox' | 'my' | 'insights' | 'trash' | 'settings'): void;
  /** With `parentId`, a sub-issue of it (in the parent's project). */
  newIssue(req: NewIssueRequest): void;
  /** Absent when the person can't create projects (a member): the command is left out. */
  newProject?(): void;
  /** Admins and the owner: they may create workspace labels (a label for issues across projects; SLATE-93). */
  admin: boolean;
  /** Every workspace this person belongs to, the current one first-class, and the way to open one or create another. */
  workspaces: { list: { id: string; name: string; slug: string }[]; open(slug: string): void; create(): void };
  newMilestone(projectId: string): void;
  /** The Inbox: how many items are unread, and Mark all read. */
  inbox: { unread: number; markAllRead(): void };
}

export const PAGE_TITLES: Record<PageId, string> = {
  status: 'Set status',
  priority: 'Set priority',
  type: 'Set type',
  labels: 'Labels',
  estimate: 'Set estimate',
  due: 'Set due date',
  assignee: 'Assign',
  milestone: 'Set milestone',
  groupBy: 'Group by',
  orderBy: 'Order by',
  link: 'Link issue',
  views: 'Go to view',
  workspaces: 'Switch workspace',
};

/** The palette's issue actions; `shortcut` is the label the list and issue page register the same key under. */
const PICKER_COMMANDS: { kind: PickerKind; label: string; shortcut: string }[] = [
  { kind: 'status', label: 'Set status…', shortcut: 'Set status' },
  { kind: 'priority', label: 'Set priority…', shortcut: 'Set priority' },
  { kind: 'type', label: 'Set type…', shortcut: 'Set type' },
  { kind: 'labels', label: 'Labels…', shortcut: 'Add labels' },
  { kind: 'estimate', label: 'Set estimate…', shortcut: 'Set estimate' },
  { kind: 'due', label: 'Set due date…', shortcut: 'Set due date' },
  { kind: 'assignee', label: 'Assign…', shortcut: 'Assign' },
  { kind: 'milestone', label: 'Set milestone…', shortcut: 'Set milestone' },
];

const say = (e: unknown) => toast(messageOf(e));
const issuesWord = (n: number) => (n === 1 ? '1 issue' : `${n} issues`);

/** Runs a mutation; a refusal becomes a toast. */
function attempt(run: () => void): boolean {
  try {
    run();
    return true;
  } catch (e) {
    say(e);
    return false;
  }
}

const targetIssues = (env: PaletteEnv): IssueRow[] =>
  (env.ctx.issueIds ?? []).map((id) => env.s.get('issues', id)).filter((i): i is IssueRow => !!i);

const liveTargets = (env: PaletteEnv): IssueRow[] => targetIssues(env).filter((i) => i.deletedAt === null);

/** Every whitespace-separated word of the query appears in the label or a keyword (case-insensitive). */
export function matches(cmd: PaletteCommand, query: string): boolean {
  if (cmd.unfiltered) return true;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [cmd.label, ...(cmd.keywords ?? [])].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Issue search results as palette rows (`searchIssueRefs`); top 20. */
function issueResults(env: PaletteEnv, query: string): PaletteCommand[] {
  return searchIssueRefs(env.s, query).flatMap((issue) => {
    const project = env.s.get('projects', issue.projectId);
    if (!project) return [];
    return [{
      id: `issue:${issue.id}`,
      label: `${formatIssueId(project.key, issue.number)} ${issue.title}`,
      group: 'Issues',
      unfiltered: true,
      run: () => env.openIssue(project, issue),
    }];
  });
}

/** The heading for the issues in context: "Issue", or "N issues" counting the live ones (all of them when none is live). */
export function issueSubject(env: PaletteEnv): string | null {
  const all = targetIssues(env);
  if (all.length === 0) return null;
  const live = all.filter((i) => i.deletedAt === null).length;
  const n = live > 0 ? live : all.length;
  return n === 1 ? 'Issue' : issuesWord(n);
}

function issueCommands(env: PaletteEnv): PaletteCommand[] {
  const all = targetIssues(env);
  if (all.length === 0) return [];
  const live = all.filter((i) => i.deletedAt === null);
  const trashed = all.filter((i) => i.deletedAt !== null);
  const group = issueSubject(env)!;
  const out: PaletteCommand[] = live.length > 0 ? PICKER_COMMANDS.map((p) => ({ id: `pick:${p.kind}`, label: p.label, group, shortcut: p.shortcut, page: p.kind })) : [];
  if (live.length > 0) {
    out.push({
      id: 'parent', label: 'Set parent…', group, keywords: ['sub-issue', 'parent'], shortcut: 'Set parent', afterClose: true,
      run: () => openParentPicker(env.s, env.client, live.map((i) => i.id), null),
    });
  }
  if (live.length === 1) {
    const parent = live[0];
    out.push({ id: 'sub:add', label: 'Add sub-issue', group, keywords: ['create', 'child', 'new'], afterClose: true, run: () => env.newIssue({ projectId: parent.projectId, parentId: parent.id }) });
    out.push({ id: 'link', label: 'Link issue…', group, keywords: ['relation', 'blocks', 'blocked', 'related', 'duplicate'], page: 'link' });
    out.push({ id: 'attach:link', label: 'Attach link…', group, keywords: ['attachment', 'url', 'pull request', 'commit'], afterClose: true, run: () => openAttachLink(parent.id) });
    out.push({ id: 'move', label: 'Move to project…', group, keywords: ['project', 'transfer'], afterClose: true, run: () => openMoveIssue(parent.id) });
  }

  if (all.length === 1) {
    const issue = all[0];
    const project = env.s.get('projects', issue.projectId);
    if (project) {
      const v = copyValues(project, issue, env.slug);
      if (v.id) out.push({ id: 'copy:id', label: 'Copy ID', group, run: () => void copyText(v.id!) });
      if (v.branch) out.push({ id: 'copy:branch', label: 'Copy branch name', group, run: () => void copyText(v.branch!) });
      out.push({ id: 'copy:link', label: 'Copy link', group, run: () => void copyText(v.link) });
    }
  }

  if (live.length > 0) {
    out.push({
      id: 'trash',
      label: 'Delete',
      group,
      keywords: ['trash', 'remove'],
      shortcut: 'Move to trash',
      run: () => {
        const done = live.filter((i) => attempt(() => env.client.mutate('issue.delete', { id: i.id })));
        if (done.length === 0) return;
        toast(`Moved ${issuesWord(done.length)} to the trash`, {
          key: 'trash',
          action: { label: 'Undo', run: () => done.forEach((i) => attempt(() => env.client.mutate('issue.restore', { id: i.id }))) },
        });
      },
    });
  }
  // A mixed selection gets both: Delete for the live issues, Restore for the trashed ones.
  if (trashed.length > 0) {
    out.push({
      id: 'restore',
      label: live.length > 0 ? `Restore ${trashed.length} trashed` : 'Restore',
      group,
      keywords: ['trash', 'undelete', 'restore'],
      run: () => trashed.forEach((i) => attempt(() => env.client.mutate('issue.restore', { id: i.id }))),
    });
  }
  return out;
}

/** The filter bar in view: Filter by… (opens its menu), Clear filters, Save view…. */
function filterCommands(env: PaletteEnv): PaletteCommand[] {
  const bar = env.ctx.filterBar;
  if (!bar) return [];
  const out: PaletteCommand[] = [{ id: 'filter', label: 'Filter by…', group: 'View', keywords: ['filters', 'narrow', 'search'], shortcut: 'Filter', afterClose: true, run: bar.open }];
  if (bar.clear) out.push({ id: 'filter:clear', label: 'Clear filters', group: 'View', keywords: ['filters', 'reset'], shortcut: 'Clear filters', run: bar.clear });
  if (bar.save) out.push({ id: 'view:save', label: 'Save view…', group: 'View', keywords: ['saved', 'views', 'filters'], afterClose: true, run: bar.save });
  return out;
}

/** Every live view: the workspace's, then each project's (archived projects' too: their views still open). */
function viewList(env: PaletteEnv): PaletteCommand[] {
  const views = live(env.s.find('views'));
  const workspace = views.filter((v) => v.projectId === null).sort(bySortOrder);
  const out: PaletteCommand[] = workspace.map((v) => ({ id: `view:${v.id}`, label: v.name, group: 'Workspace', keywords: ['view'], run: () => env.openView(v.id) }));
  for (const p of projectsArchivedLast(env.s)) {
    for (const v of views.filter((x) => x.projectId === p.id).sort(bySortOrder)) {
      out.push({ id: `view:${v.id}`, label: v.name, group: projectChoiceLabel(p), keywords: ['view', p.key, p.name], hint: p.key, run: () => env.openView(v.id) });
    }
  }
  if (out.length === 0) out.push({ id: 'views:none', label: 'No saved views yet. Filter a list, then Save view.', disabled: true, unfiltered: true });
  return out;
}

function viewCommands(env: PaletteEnv): PaletteCommand[] {
  const view = env.ctx.view;
  if (!view) return [];
  return [
    ...LAYOUTS.map((l) => ({
      id: `layout:${l.value}`, label: `Layout: ${l.label}`, group: 'View', keywords: ['display'], selected: view.query.layout === l.value,
      run: () => view.set({ layout: l.value }),
    })),
    { id: 'groupBy', label: 'Group by…', group: 'View', keywords: ['display', 'grouping'], page: 'groupBy' },
    { id: 'orderBy', label: 'Order by…', group: 'View', keywords: ['display', 'sort', 'ordering'], page: 'orderBy' },
    {
      id: 'subIssues', label: 'Show sub-issues', group: 'View', keywords: ['display', 'hide', 'children'], selected: view.query.showSubIssues !== false,
      run: () => view.set({ showSubIssues: view.query.showSubIssues === false }),
    },
  ];
}

export function rootCommands(env: PaletteEnv, query: string): PaletteCommand[] {
  const here = env.ctx.projectId ? env.s.get('projects', env.ctx.projectId) : undefined;
  const project = here && here.deletedAt === null ? here : undefined;
  const goTo: PaletteCommand[] = [
    ...projectsArchivedLast(env.s).map((p) => ({ id: `project:${p.id}`, label: projectChoiceLabel(p), keywords: [p.key, 'project'], hint: p.key, group: 'Go to', run: () => env.openProject(p.key) })),
    // The project in view's milestones and insights.
    ...(project
      ? [
          { id: 'go:milestones', label: 'Go to milestones', group: 'Go to', keywords: ['milestone', 'plan', project.key], hint: project.key, run: () => env.openMilestones(project.key) },
          { id: 'go:insights', label: 'Go to Insights', group: 'Go to', keywords: ['charts', 'flow', 'throughput', 'cycle', project.key], hint: project.key, run: () => env.openInsights(project.key) },
        ]
      : []),
    { id: 'go:view', label: 'Go to view…', group: 'Go to', keywords: ['views', 'saved', 'filters'], shortcut: 'Go to view', page: 'views' },
    { id: 'go:workspaces', label: 'Switch workspace…', group: 'Go to', keywords: ['workspace', 'team'], page: 'workspaces' },
    { id: 'go:inbox', label: 'Inbox', group: 'Go to', shortcut: 'Inbox', run: () => env.go('inbox') },
    { id: 'go:my', label: 'My Issues', group: 'Go to', shortcut: 'My Issues', run: () => env.go('my') },
    // "Workspace", so inside a project it reads apart from that project's "Go to Insights".
    { id: 'go:insights-workspace', label: 'Insights', group: 'Go to', keywords: ['charts', 'health', 'roadmap', 'activity', 'workspace'], hint: 'Workspace', run: () => env.go('insights') },
    { id: 'go:trash', label: 'Trash', group: 'Go to', keywords: ['deleted', 'restore'], run: () => env.go('trash') },
    { id: 'go:settings', label: 'Settings', group: 'Go to', shortcut: 'Settings', run: () => env.go('settings') },
  ];
  const create: PaletteCommand[] = [
    {
      id: 'new:issue', label: 'New issue', group: 'Create', keywords: ['create'], shortcut: 'New issue', afterClose: true,
      run: () => env.newIssue({ projectId: env.ctx.projectId, milestoneId: env.ctx.milestoneId }),
    },
    ...(project ? [{ id: 'new:milestone', label: 'New milestone', group: 'Create', keywords: ['create', 'plan', project.key], afterClose: true, run: () => env.newMilestone(project.id) }] : []),
    ...(env.newProject ? [{ id: 'new:project', label: 'New project', group: 'Create', keywords: ['create'], afterClose: true, run: env.newProject }] : []),
  ];
  const inbox: PaletteCommand[] =
    env.inbox.unread > 0
      ? [{ id: 'inbox:read-all', label: 'Mark all read', group: 'Inbox', keywords: ['inbox', 'read', 'clear', 'notifications'], shortcut: 'Mark all read', run: env.inbox.markAllRead }]
      : [];
  return [...issueResults(env, query), ...goTo, ...create, ...inbox, ...issueCommands(env), ...filterCommands(env), ...viewCommands(env)];
}

export function pageCommands(env: PaletteEnv, page: PageId, query: string): PaletteCommand[] {
  if (page === 'views') return viewList(env);
  if (page === 'workspaces') {
    return [
      ...env.workspaces.list.map((w) => ({ id: `workspace:${w.id}`, label: w.name, keywords: ['workspace', w.slug], selected: w.slug === env.slug, run: () => env.workspaces.open(w.slug) })),
      { id: 'workspace:new', label: 'New workspace', keywords: ['create', 'team'], afterClose: true, run: env.workspaces.create },
    ];
  }
  if (page === 'groupBy' || page === 'orderBy') {
    const view = env.ctx.view;
    if (!view) return [];
    if (page === 'groupBy') {
      return GROUPS.map((o) => ({ id: `groupBy:${o.value}`, label: o.label, selected: view.query.groupBy === o.value, run: () => view.set({ groupBy: o.value }) }));
    }
    return ORDERS.map((o) => ({ id: `orderBy:${o.value}`, label: o.label, selected: view.query.orderBy === o.value, run: () => view.set({ orderBy: o.value }) }));
  }

  const issues = liveTargets(env);
  if (page === 'link') {
    if (issues.length !== 1) return [];
    const [issue] = issues;
    return RELATION_CHOICES.map((c) => ({
      id: `link:${c.choice}`, label: c.label, keywords: c.keywords, afterClose: true,
      run: () => openRelationPicker(env.s, env.client, issue.id, c.choice, null),
    }));
  }
  const ids = issues.map((i) => i.id);
  const apply = (patch: IssuePatch) => attempt(() => applyPatch(env.client, env.s, ids, patch));
  const items: PaletteCommand[] = pickerItems(page, env.s, issues, env.meId).map((item) => ({
    id: `${page}:${item.id}`,
    label: item.label,
    icon: item.icon,
    hint: item.hint,
    keywords: item.keywords,
    selected: isCurrent(env.s, issues, item.value),
    keepOpen: page === 'labels',
    disabled: item.disabled,
    run: () => void apply(item.value),
  }));

  // Free-typed values, as in the property pickers: a new label, an estimate, a due date.
  const q = query.trim();
  // A selection across projects would create a workspace label, which only admins may (SLATE-93).
  if (q && page === 'labels' && (env.admin || sharedProject(issues) !== null) && !items.some((i) => i.label.toLowerCase() === q.toLowerCase())) {
    items.push({
      id: 'labels:create', label: `Create label "${q}"`, unfiltered: true, keepOpen: true,
      run: () => {
        const id = newId();
        if (attempt(() => env.client.mutate('label.create', { id, name: q, color: labelColorFor(q), projectId: sharedProject(issues) }))) apply({ addLabelIds: [id] });
      },
    });
  }
  if (q && (page === 'estimate' || page === 'due')) {
    const r = createPatch(page, q);
    if ('patch' in r && !items.some((i) => i.label === q)) {
      items.push({ id: `${page}:create`, label: page === 'estimate' ? `Set estimate to ${q}` : `Set due date to ${q}`, unfiltered: true, run: () => void apply(r.patch) });
    }
  }
  return items;
}
