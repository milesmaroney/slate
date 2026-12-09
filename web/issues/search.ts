import { formatIssueId } from '../../shared/ids';
import type { MemoryStore } from '../../shared/memory-store';
import { findIssue, searchIssues } from '../../shared/queries';
import type { IssueRow } from '../../shared/schema';

/**
 * Issue search (spec §3.6): the exact ID first, then ID-prefix matches by number ("app-1" finds APP-1 and
 * APP-10..19, "APP" every APP issue), then title matches, then description matches. Trashed issues only
 * appear as an exact ID match (the Issue page offers Restore). `include` drops issues before the `limit` is taken, so a
 * picker that excludes some issues still gets a full page of results.
 */
export function searchIssueRefs(s: MemoryStore, query: string, opts: { include?(issue: IssueRow): boolean; limit?: number } = {}): IssueRow[] {
  const text = query.trim();
  if (!text) return [];
  const include = opts.include ?? (() => true);
  const needle = text.toLowerCase();
  const projects = new Map(s.find('projects').map((p) => [p.id, p]));
  const found = findIssue(s, text);
  const exact = found && projects.has(found.projectId) && include(found) ? found : undefined;
  const idOf = (i: IssueRow) => formatIssueId(projects.get(i.projectId)?.key ?? '', i.number).toLowerCase();
  const live = searchIssues(s, {}).filter((i) => i.id !== exact?.id && projects.has(i.projectId) && include(i));
  const byPrefix = live
    .filter((i) => idOf(i).startsWith(needle))
    .sort((a, b) => projects.get(a.projectId)!.key.localeCompare(projects.get(b.projectId)!.key) || (a.number ?? Infinity) - (b.number ?? Infinity));
  const seen = new Set(byPrefix.map((i) => i.id));
  const byTitle = live.filter((i) => !seen.has(i.id) && i.title.toLowerCase().includes(needle));
  byTitle.forEach((i) => seen.add(i.id));
  const byDescription = live.filter((i) => !seen.has(i.id) && i.description.toLowerCase().includes(needle));
  return [...(exact ? [exact] : []), ...byPrefix, ...byTitle, ...byDescription].slice(0, opts.limit ?? 20);
}
