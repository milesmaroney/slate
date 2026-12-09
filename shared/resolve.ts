import { KEY_PATTERN, formatIssueId, isUuid, parseIssueRef } from './ids';
import type { MemoryStore } from './memory-store';
import { bySortOrder, live } from './mutators/common';
import { findIssue, labelsFor, projectByKey, projectByKeyAlias, projectsList } from './queries';
import { PRIORITY_LABELS, STATUS_CATEGORIES, type IssueRow, type LabelRow, type IssueTypeRow, type MilestoneRow, type Priority, type ProjectRow, type StatusCategory, type StatusRow, type ViewRow } from './schema';

/**
 * A human identifier that doesn't match anything. The message always says what would work. `key` is set when the
 * missing thing is a project key (and `ref` to the reference as written for it, e.g. "ANY-1"), so the MCP layer can say
 * where a project that moved to another workspace went (FM-119).
 */
export class ResolveError extends Error {
  readonly key?: string;
  readonly ref?: string;

  constructor(message: string, missing?: { key: string; ref: string }) {
    super(message);
    this.name = 'ResolveError';
    this.key = missing?.key;
    this.ref = missing?.ref;
  }
}

function projectsHint(s: MemoryStore): string {
  const projects = live(s.find('projects')).sort(bySortOrder);
  return projects.length ? `Projects: ${projects.map((p) => `${p.name} (${p.key})`).join(', ')}.` : 'No projects yet. Create one with create_project.';
}

export function resolveProject(s: MemoryStore, ref: string): ProjectRow {
  const needle = ref.trim().toLowerCase();
  const projects = live(s.find('projects')).sort(bySortOrder);
  // Tiers, strongest first: exact id, then key, then an old key (after a rename), then name. A weaker tier never overrides a stronger one.
  const byId = projects.find((p) => p.id === ref.trim());
  if (byId) return byId;
  const byKey = projects.find((p) => p.key.toLowerCase() === needle);
  if (byKey) return byKey;
  const byOldKey = projectByKeyAlias(s, needle);
  if (byOldKey) return byOldKey;
  const byName = projects.filter((p) => p.name.trim().toLowerCase() === needle);
  if (byName.length > 1) {
    throw new ResolveError(`"${ref}" matches several projects: ${byName.map((p) => `${p.name} (${p.key})`).join(', ')}. Use the key.`);
  }
  if (byName.length === 1) return byName[0];
  const key = ref.trim().toUpperCase();
  throw new ResolveError(`No project "${ref}". ${projectsHint(s)}`, KEY_PATTERN.test(key) ? { key, ref: key } : undefined);
}

export function resolveIssue(s: MemoryStore, ref: string, opts: { includeDeleted?: boolean } = {}): IssueRow {
  const trimmed = ref.trim();
  let issue: IssueRow | undefined;
  let label = trimmed;
  if (isUuid(trimmed)) {
    issue = s.get('issues', trimmed);
  } else {
    const parsed = parseIssueRef(trimmed);
    if (!parsed) throw new ResolveError(`"${ref}" is not an issue id. Use an id like APP-12, or find it with search_issues.`);
    // The same resolution as everywhere else: current key, moved-issue alias, then old keys of the renamed project.
    issue = findIssue(s, trimmed);
    const project = projectByKey(s, parsed.key);
    if (issue) {
      const home = s.get('projects', issue.projectId);
      label = home ? formatIssueId(home.key, issue.number) : trimmed;
    } else if (!project) {
      throw new ResolveError(`No project with key ${parsed.key}. ${projectsHint(s)}`, { key: parsed.key, ref: `${parsed.key}-${parsed.number}` });
    } else {
      label = `${project.key}-${parsed.number}`;
      throw new ResolveError(`No issue ${label}. Search with search_issues, or use an id like ${project.key}-1.`);
    }
  }
  if (!issue) throw new ResolveError(`No issue with id ${trimmed}.`);
  if (issue.deletedAt !== null && !opts.includeDeleted) throw new ResolveError(`${label} is in the trash. Restore it with restore_issue first.`);
  return issue;
}

export function resolveStatus(s: MemoryStore, project: ProjectRow, ref: string): StatusRow {
  const needle = ref.trim().toLowerCase();
  const statuses = live(s.find('statuses', { projectId: project.id })).sort(bySortOrder);
  const byName = statuses.find((x) => x.id === ref || x.name.toLowerCase() === needle);
  if (byName) return byName;
  if ((STATUS_CATEGORIES as readonly string[]).includes(needle)) {
    const byCategory = statuses.find((x) => x.category === (needle as StatusCategory));
    if (byCategory) return byCategory;
  }
  throw new ResolveError(`No status "${ref}" in ${project.name}. Valid: ${statuses.map((x) => x.name).join(', ')}.`);
}

export function resolveType(s: MemoryStore, ref: string): IssueTypeRow {
  const needle = ref.trim().toLowerCase();
  const types = live(s.find('issueTypes')).sort(bySortOrder);
  const type = types.find((t) => t.id === ref || t.name.toLowerCase() === needle);
  if (!type) throw new ResolveError(`No issue type "${ref}". Valid: ${types.map((t) => t.name).join(', ')}.`);
  return type;
}

export function resolveLabel(s: MemoryStore, ref: string, project: ProjectRow | null): LabelRow {
  const needle = ref.trim().toLowerCase();
  const candidates = labelsFor(s, project?.id ?? null);
  // A project label wins over a workspace label of the same name inside that project (the mutators forbid clashes, so this is a tie-break only).
  const match =
    candidates.find((l) => l.id === ref.trim()) ??
    candidates.find((l) => l.projectId !== null && l.name.trim().toLowerCase() === needle) ??
    candidates.find((l) => l.name.trim().toLowerCase() === needle);
  if (match) return match;
  const valid = candidates.map((l) => l.name).sort((a, b) => a.localeCompare(b)).join(', ') || 'none yet (create one with create_label)';
  throw new ResolveError(`No label "${ref}"${project ? ` in ${project.name}` : ''}. Valid: ${valid}.`);
}

/**
 * A live milestone by id or by name (case-insensitive). With a project, only that project's; without one, every live
 * project's, and a name used in several projects is refused with the choices listed.
 */
export function resolveMilestone(s: MemoryStore, ref: string, project: ProjectRow | null): MilestoneRow {
  const needle = ref.trim().toLowerCase();
  const projects = new Map(projectsList(s).map((p) => [p.id, p]));
  const projectRank = [...projects.keys()];
  const pool = live(s.find('milestones'))
    .filter((m) => projects.has(m.projectId) && (!project || m.projectId === project.id))
    .sort((a, b) => projectRank.indexOf(a.projectId) - projectRank.indexOf(b.projectId) || bySortOrder(a, b));
  const byId = pool.find((m) => m.id === ref.trim());
  if (byId) return byId;
  const byName = pool.filter((m) => m.name.trim().toLowerCase() === needle);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new ResolveError(`"${ref}" is a milestone in several projects: ${byName.map((m) => `${m.name} (${projects.get(m.projectId)!.key})`).join(', ')}. Pass project.`);
  }
  const valid = pool.map((m) => (project ? m.name : `${m.name} (${projects.get(m.projectId)!.key})`)).join(', ') || 'none yet (create one with create_milestone)';
  throw new ResolveError(`No milestone "${ref}"${project ? ` in ${project.name}` : ''}. Valid: ${valid}.`);
}

/**
 * A live view by id or name. With a project, that project's views win over a workspace view of the same name; without
 * one, a name used by several views is refused with the choices listed.
 */
export function resolveView(s: MemoryStore, ref: string, project: ProjectRow | null): ViewRow {
  const needle = ref.trim().toLowerCase();
  const projects = new Map(projectsList(s).map((p) => [p.id, p]));
  const scopeOf = (v: ViewRow) => (v.projectId === null ? 'workspace' : projects.get(v.projectId)!.key);
  const rank = (v: ViewRow) => (v.projectId === null ? -1 : [...projects.keys()].indexOf(v.projectId));
  const pool = live(s.find('views'))
    .filter((v) => v.projectId === null || projects.has(v.projectId))
    .filter((v) => !project || v.projectId === null || v.projectId === project.id)
    .sort((a, b) => rank(a) - rank(b) || bySortOrder(a, b));
  const byId = pool.find((v) => v.id === ref.trim());
  if (byId) return byId;
  const byName = pool.filter((v) => v.name.trim().toLowerCase() === needle);
  const own = project ? byName.filter((v) => v.projectId === project.id) : [];
  const winners = own.length ? own : byName;
  if (winners.length === 1) return winners[0];
  if (winners.length > 1) {
    throw new ResolveError(`"${ref}" is the name of several views: ${winners.map((v) => `${v.name} (${scopeOf(v)})`).join(', ')}. Pass project, or use the view's id.`);
  }
  const valid = pool.map((v) => `${v.name} (${scopeOf(v)})`).join(', ') || 'none yet (create one with save_view)';
  throw new ResolveError(`No view "${ref}"${project ? ` in ${project.name}` : ''}. Valid: ${valid}.`);
}

export const resolveLabels = (s: MemoryStore, refs: string[], project: ProjectRow | null): LabelRow[] => refs.map((r) => resolveLabel(s, r, project));

const PRIORITY_NAMES = new Map<string, Priority>([
  ['none', 0],
  ['no priority', 0],
  ['urgent', 1],
  ['high', 2],
  ['medium', 3],
  ['low', 4],
]);

export function parsePriority(ref: string | number): Priority {
  if (typeof ref === 'number' && Number.isInteger(ref) && ref >= 0 && ref <= 4) return ref as Priority;
  const text = String(ref).trim().toLowerCase();
  if (/^[0-4]$/.test(text)) return Number(text) as Priority;
  const p = PRIORITY_NAMES.get(text);
  if (p === undefined) throw new ResolveError(`No priority "${ref}". Valid: none, urgent, high, medium, low (or 0–4).`);
  return p;
}

export const priorityName = (p: Priority): string => PRIORITY_LABELS[p];
