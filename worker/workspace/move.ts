import { live } from '../../shared/mutators/common';
import type { IssueTypeRow, LabelRow, Tables } from '../../shared/schema';
import type { Change, Tx } from '../../shared/tx';
import { linkedFileIds } from './purge';

/** The tables whose rows belong to one project and move with it, in insert order (a row's parent before the row). */
export const MOVED_TABLES = ['projects', 'projectMembers', 'statuses', 'labels', 'milestones', 'issues', 'comments', 'relations', 'attachments', 'issueAliases', 'keyAliases', 'views'] as const;
export type MovedTable = (typeof MOVED_TABLES)[number];

/**
 * A frozen project as the source exported it, staged in R2 under `moves/` (FM-119: no route serves that prefix). The
 * workspace-wide rows its issues name travel alongside: workspace labels and issue types, which the target reuses by
 * name or copies.
 */
export interface ProjectBundle {
  moveId: string;
  fromWorkspaceId: string;
  fromSlug: string;
  projectId: string;
  /** The project's key first, then its live old keys. */
  keys: string[];
  rows: { [T in MovedTable]: Tables[T][] };
  workspaceLabels: LabelRow[];
  issueTypes: IssueTypeRow[];
  /** Every change row of the exported entities except redacted ones, in seq order. */
  changes: Change[];
  /**
   * The uploads whose R2 objects move: the project's `file` attachments, plus files its texts link to that have no
   * attachment row anywhere in the source (one kept after its row was purged, FM-56, or whose attachment.create never
   * landed), which would otherwise be swept as orphans. A file whose row belongs to another project stays behind.
   */
  fileIds: string[];
}

export type ExportPlan = Omit<ProjectBundle, 'moveId' | 'fromWorkspaceId' | 'fromSlug' | 'changes'> & {
  /** Relations between one of the project's issues and an issue outside it: cut. */
  cutRelationIds: string[];
  /** Issues outside the project whose parent is inside: detached. */
  outsideChildIds: string[];
};

export const bundleKey = (moveId: string) => `moves/${moveId}.json`;

/**
 * What moves with the project, read from `tx` without writing: the project row (with its visibility), its access list
 * (`projectMembers`, removed rows too; the import keeps only the target's members, SLATE-93), its statuses, labels, milestones,
 * issues (trashed ones too), their comments, attachments and issue aliases, relations with both ends inside, the
 * project's key aliases and views, and the workspace labels and issue types its issues or views name (deleted ones
 * included). An issue whose parent stays behind is exported with `parentId: null`.
 */
export function planExport(tx: Pick<Tx, 'find' | 'get'>, projectId: string): ExportPlan {
  const project = tx.get('projects', projectId);
  if (!project) throw new Error(`No project ${projectId} to export.`);
  const issues = tx.find('issues', { projectId });
  const inside = new Set(issues.map((i) => i.id));
  const ofIssues = <T extends 'comments' | 'attachments' | 'issueAliases'>(table: T) => issues.flatMap((i) => tx.find(table, { issueId: i.id } as Partial<Tables[T]>));

  const relations: Tables['relations'][] = [];
  const cutRelationIds: string[] = [];
  for (const r of tx.find('relations')) {
    const a = inside.has(r.issueId);
    const b = inside.has(r.relatedIssueId);
    if (a && b) relations.push(r);
    else if (a || b) cutRelationIds.push(r.id);
  }
  const views = tx.find('views', { projectId });
  const keyAliases = tx.find('keyAliases', { projectId });
  const attachments = ofIssues('attachments');
  const milestones = tx.find('milestones', { projectId });
  const comments = ofIssues('comments');
  const rowIds = new Set(tx.find('attachments').map((a) => a.id.toLowerCase()));
  const unattached = [...linkedFileIds([project.description, ...issues.map((i) => i.description), ...milestones.map((m) => m.description), ...comments.map((c) => c.body)])].filter((id) => !rowIds.has(id));

  const named = (pick: (filters: Record<string, unknown>) => unknown) =>
    views.flatMap((v) => {
      const ids = pick(v.query.filters as Record<string, unknown>);
      return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
    });
  const labelIds = new Set([...issues.flatMap((i) => i.labelIds), ...named((f) => f.labelIds)]);
  const workspaceLabels = [...labelIds].map((id) => tx.get('labels', id)).filter((l): l is LabelRow => !!l && l.projectId === null);
  const typeIds = new Set([...issues.map((i) => i.typeId), ...named((f) => f.typeIds)]);
  const issueTypes = [...typeIds].map((id) => tx.get('issueTypes', id)).filter((t): t is IssueTypeRow => !!t);

  return {
    projectId,
    keys: [project.key, ...live(keyAliases).map((a) => a.alias).filter((a) => a !== project.key)],
    rows: {
      projects: [project],
      projectMembers: tx.find('projectMembers', { projectId }),
      statuses: tx.find('statuses', { projectId }),
      labels: tx.find('labels', { projectId }),
      milestones,
      issues: issues.map((i) => (i.parentId !== null && !inside.has(i.parentId) ? { ...i, parentId: null } : i)),
      comments,
      relations,
      attachments,
      issueAliases: ofIssues('issueAliases'),
      keyAliases,
      views,
    },
    workspaceLabels,
    issueTypes,
    fileIds: [...attachments.filter((a) => a.kind === 'file').map((a) => a.id), ...unattached],
    cutRelationIds,
    outsideChildIds: tx.find('issues').filter((i) => !inside.has(i.id) && i.parentId !== null && inside.has(i.parentId)).map((i) => i.id),
  };
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Points links to the moved uploads at the target: `/api/w/<fromSlug>/files/<id>` becomes `/api/w/<toSlug>/files/<id>`
 * for ids in `fileIds` (any letter case), wherever it appears (a relative src, or an absolute URL to this origin).
 * Other files, other workspaces' links and anything else are left alone.
 */
export function rewriteUploads(text: string, fromSlug: string, toSlug: string, fileIds: ReadonlySet<string>): string {
  if (fileIds.size === 0 || !text.includes('/')) return text;
  const lower = new Set([...fileIds].map((id) => id.toLowerCase()));
  const pattern = new RegExp(`/api/w/${escapeRegex(fromSlug)}/files/(${UUID})(?![0-9a-z-])`, 'gi');
  return text.replace(pattern, (whole, id: string) => (lower.has(id.toLowerCase()) ? `/api/w/${toSlug}/files/${id}` : whole));
}

/**
 * Maps every string in `value` (a row field, a stored view query, a change row's diff) through `rewrite`, except the
 * ids under a `labelIds` key, which go through `labelMap`, and under `typeId` or `typeIds`, which go through `typeMap`.
 * Ids a map doesn't name stay as they are. An id list (under `labelIds` or `typeIds`) that maps two ids to one keeps it
 * once; a `typeId` diff's `[before, after]` pair is never collapsed, even when both map to the same type.
 */
export function rewriteDeep(value: unknown, rewrite: (s: string) => string, labelMap: ReadonlyMap<string, string>, typeMap: ReadonlyMap<string, string> = new Map()): unknown {
  type Ids = { map: ReadonlyMap<string, string>; list: boolean } | null;
  const idsFor = (k: string): Ids => (k === 'labelIds' ? { map: labelMap, list: true } : k === 'typeIds' ? { map: typeMap, list: true } : k === 'typeId' ? { map: typeMap, list: false } : null);
  const walk = (v: unknown, ids: Ids): unknown => {
    if (typeof v === 'string') return ids ? (ids.map.get(v) ?? v) : rewrite(v);
    if (Array.isArray(v)) {
      const out = v.map((x) => walk(x, ids));
      // Two labels can map to one ("Bug" and " bug"): an id list never holds it twice.
      return ids?.list && out.every((x) => typeof x === 'string') ? [...new Set(out)] : out;
    }
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, ids ?? idsFor(k))]));
    }
    return v;
  };
  return walk(value, null);
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Each incoming id → the id of a live target row of the same name (trimmed, case-insensitive), or itself (copied). */
function remapByName<T extends { id: string; name: string; deletedAt: number | null }>(incoming: T[], target: T[]): Map<string, string> {
  const alive = live(target);
  return new Map(incoming.map((row) => [row.id, alive.find((t) => sameName(t.name, row.name))?.id ?? row.id]));
}

/** Workspace labels the project's issues use → the target's workspace label of the same name, or themselves (copied). */
export function remapWorkspaceLabels(incoming: LabelRow[], target: LabelRow[]): Map<string, string> {
  return remapByName(incoming, target.filter((l) => l.projectId === null));
}

/** Issue types, which are workspace-wide, by the same rule. */
export function remapIssueTypes(incoming: IssueTypeRow[], target: IssueTypeRow[]): Map<string, string> {
  return remapByName(incoming, target);
}
