import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from '../../../shared/defaults';
import { MutationError } from '../../../shared/errors';
import { newId } from '../../../shared/ids';
import { MemoryStore } from '../../../shared/memory-store';
import { runMutation } from '../../../shared/mutators';
import type { SyncClient } from '../../sync/client';
import { applyPatch } from './target';

const actor = { kind: 'user', id: 'me', name: 'Miles' } as const;

function setup() {
  const s = new MemoryStore();
  for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  // Applies like SyncClient.mutate: optimistic run against the store, throwing MutationError when refused.
  const client = {
    mutate(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      runMutation(s, { name, args }, actor, 1000);
    },
  } as unknown as SyncClient;
  const run = (name: string, args: unknown) => runMutation(s, { name, args }, actor, 1000);
  const project = (key: string) => {
    const id = newId();
    run('project.create', { id, name: key, key, statusIds: DEFAULT_STATUSES.map(() => newId()) });
    return id;
  };
  const issue = (projectId: string) => {
    const id = newId();
    run('issue.create', { id, projectId, title: 't' });
    return id;
  };
  return { s, client, calls, project, issue };
}

describe('applyPatch routing', () => {
  it('one issue goes through issue.update', () => {
    const { s, client, calls, project, issue } = setup();
    const a = issue(project('AAA'));
    applyPatch(client, s, [a], { priority: 2, estimate: 5 });
    expect(calls).toEqual([{ name: 'issue.update', args: { id: a, priority: 2, estimate: 5 } }]);
    expect(s.get('issues', a)).toMatchObject({ priority: 2, estimate: 5 });
  });

  it('several issues go through one issue.bulkUpdate', () => {
    const { s, client, calls, project, issue } = setup();
    const p = project('AAA');
    const [a, b] = [issue(p), issue(p)];
    applyPatch(client, s, [a, b], { dueDate: '2026-12-31' });
    expect(calls).toEqual([{ name: 'issue.bulkUpdate', args: { ids: [a, b], patch: { dueDate: '2026-12-31' } } }]);
    expect(s.get('issues', b)?.dueDate).toBe('2026-12-31');
  });

  it('a status category across projects becomes one issue.update per issue, each in its own project', () => {
    const { s, client, calls, project, issue } = setup();
    const [pa, pb] = [project('AAA'), project('BBB')];
    const [a, b] = [issue(pa), issue(pb)];
    applyPatch(client, s, [a, b], { category: 'completed' });
    expect(calls.map((c) => c.name)).toEqual(['issue.update', 'issue.update']);
    const statusOf = (id: string) => s.get('statuses', s.get('issues', id)!.statusId)!;
    expect(statusOf(a)).toMatchObject({ projectId: pa, category: 'completed' });
    expect(statusOf(b)).toMatchObject({ projectId: pb, category: 'completed' });
  });

  it('skips trashed issues and does nothing when none are left', () => {
    const { s, client, calls, project, issue } = setup();
    const a = issue(project('AAA'));
    runMutation(s, { name: 'issue.delete', args: { id: a } }, actor, 2000);
    applyPatch(client, s, [a, newId()], { priority: 3 });
    expect(calls).toEqual([]);
  });

  it('a refused optimistic run surfaces as MutationError for the caller to toast', () => {
    const { s, client, project, issue } = setup();
    const [a, b] = [issue(project('AAA')), issue(project('BBB'))];
    const other = s.find('statuses').find((st) => st.projectId === s.get('issues', b)!.projectId)!;
    expect(() => applyPatch(client, s, [a, b], { statusId: other.id })).toThrow(MutationError);
  });
});
