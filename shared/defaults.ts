import { generateNKeysBetween } from 'fractional-indexing';
import type { IssueTypeIcon, IssueTypeRow, StatusCategory } from './schema';

export const DEFAULT_STATUSES: readonly { name: string; color: string; category: StatusCategory }[] = [
  { name: 'Backlog', color: '#a3a8bd', category: 'backlog' },
  { name: 'Todo', color: '#47d7ff', category: 'unstarted' },
  { name: 'In Progress', color: '#ffd166', category: 'started' },
  { name: 'In Review', color: '#b3a8ff', category: 'started' },
  { name: 'Done', color: '#5ef0b0', category: 'completed' },
  { name: 'Canceled', color: '#6b7088', category: 'canceled' },
];

export const DEFAULT_ISSUE_TYPES: readonly { name: string; icon: IssueTypeIcon; color: string }[] = [
  { name: 'Feature', icon: 'sparkles', color: '#b3a8ff' },
  { name: 'Bug', icon: 'bug', color: '#ff8fa3' },
  { name: 'Task', icon: 'check', color: '#a3a8bd' },
  { name: 'Chore', icon: 'wrench', color: '#47d7ff' },
  { name: 'Improvement', icon: 'arrow-up', color: '#5ef0b0' },
];

export const PROJECT_COLORS = ['#8b7bff', '#5ef0b0', '#ffd166', '#ff5f8f', '#47d7ff', '#ff7ac6', '#ff9a6b'] as const;

/** A stable palette color for a label that was created without one. */
export function labelColorFor(name: string): string {
  let h = 0;
  for (const ch of name.trim().toLowerCase()) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return PROJECT_COLORS[h % PROJECT_COLORS.length];
}

export function seedIssueTypeRows(ids: string[], now: number): IssueTypeRow[] {
  const orders = generateNKeysBetween(null, null, DEFAULT_ISSUE_TYPES.length);
  return DEFAULT_ISSUE_TYPES.map((t, i) => ({
    id: ids[i], ...t, sortOrder: orders[i], createdAt: now, updatedAt: now, deletedAt: null,
  }));
}
