import { MemoryStore } from '../memory-store';
import type { IssueRow, MilestoneRow, ProjectRow, RelationRow, SnapshotRows, StatusRow } from '../schema';
import type { HistoryEvent } from './history';

/** An issue row for insights tests: created at 100 in status "todo", project p1, everything else empty. */
export const issueRow = (over: Partial<IssueRow> = {}): IssueRow => ({
  id: 'i1', createdAt: 100, updatedAt: 100, deletedAt: null, projectId: 'p1', number: 1, title: 'T', description: '',
  typeId: 't1', statusId: 'todo', priority: 0, estimate: null, assigneeId: null, creatorId: 'u', parentId: null,
  milestoneId: null, labelIds: [], dueDate: null, sortOrder: 'a0', startedAt: null, completedAt: null, canceledAt: null, ...over,
});

/** A history event by Miles. */
export const event = (seq: number, ts: number, diff: HistoryEvent['diff'], issueId = 'i1'): HistoryEvent => ({ seq, ts, issueId, actor: { kind: 'user', name: 'Miles' }, diff });

/** A milestone in project p1, created at 100, with no dates. */
export const milestoneRow = (over: Partial<MilestoneRow> = {}): MilestoneRow => ({
  id: 'm1', createdAt: 100, updatedAt: 100, deletedAt: null, projectId: 'p1', name: 'M', description: '', startDate: null, targetDate: null, sortOrder: 'a0', ...over,
});

/** An active project. */
export const projectRow = (over: Partial<ProjectRow> = {}): ProjectRow => ({
  id: 'p1', createdAt: 100, updatedAt: 100, deletedAt: null, name: 'P', key: 'P', description: '', icon: null, color: '#8b7bff', state: 'active', nextNumber: 1, sortOrder: 'a0', visibility: 'open', ...over,
});

/** A status in project p1 (category unstarted). */
export const statusRow = (over: Partial<StatusRow> = {}): StatusRow => ({
  id: 'todo', createdAt: 100, updatedAt: 100, deletedAt: null, projectId: 'p1', name: 'Todo', color: '#888', category: 'unstarted', sortOrder: 'a0', ...over,
});

/** A `blocks` relation: `issueId` blocks `relatedIssueId`. */
export const relationRow = (over: Partial<RelationRow> = {}): RelationRow => ({
  id: 'r1', createdAt: 100, updatedAt: 100, deletedAt: null, issueId: 'i1', relatedIssueId: 'i2', kind: 'blocks', ...over,
});

/** A store holding just these tables. */
export const storeOf = (rows: Partial<SnapshotRows>): MemoryStore => MemoryStore.fromRows(rows as SnapshotRows);
