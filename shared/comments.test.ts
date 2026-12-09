import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from './defaults';
import { MutationError } from './errors';
import { newId } from './ids';
import { MemoryStore } from './memory-store';
import { runMutation } from './mutators';
import type { Actor } from './tx';

const miles: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };
const claude: Actor = { kind: 'agent', id: 'client-1', name: 'Claude Code' };
const NOW = 1_760_000_000_000;

function setup() {
  const s = new MemoryStore({ authoritative: true });
  for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
  const projectId = newId();
  runMutation(s, { name: 'project.create', args: { id: projectId, name: 'Slate', key: 'SLATE', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, NOW);
  const issueId = newId();
  runMutation(s, { name: 'issue.create', args: { id: issueId, projectId, title: 'Ship MCP' } }, miles, NOW);
  return { s, issueId };
}
function expectError(fn: () => unknown, code: string, message: string) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(MutationError);
    expect((e as MutationError).code).toBe(code);
    expect((e as MutationError).message).toContain(message);
    return;
  }
  throw new Error('expected a MutationError');
}

describe('comments', () => {
  it('records the author from the actor and round-trips markdown and emoji', () => {
    const { s, issueId } = setup();
    const id = newId();
    const body = '## Done\n- shipped `slate-1` 🚀\n- naïve café';
    runMutation(s, { name: 'comment.create', args: { id, issueId, body } }, claude, NOW + 1);
    expect(s.get('comments', id)).toMatchObject({ issueId, parentCommentId: null, authorKind: 'agent', authorId: 'client-1', authorName: 'Claude Code', body, editedAt: null, createdAt: NOW + 1, deletedAt: null });
  });

  it('rejects empty and over-long bodies with clear messages (review focus 5)', () => {
    const { s, issueId } = setup();
    expectError(() => runMutation(s, { name: 'comment.create', args: { id: newId(), issueId, body: '   ' } }, miles, NOW), 'invalid', 'Comment is empty.');
    expectError(() => runMutation(s, { name: 'comment.create', args: { id: newId(), issueId, body: 'x'.repeat(20_001) } }, miles, NOW), 'invalid', 'Comment must be 20,000 characters or fewer.');
    runMutation(s, { name: 'comment.create', args: { id: newId(), issueId, body: 'x'.repeat(20_000) } }, miles, NOW);
  });

  it('refuses comments on missing or deleted issues and replies to comments on other issues', () => {
    const { s, issueId } = setup();
    expectError(() => runMutation(s, { name: 'comment.create', args: { id: newId(), issueId: newId(), body: 'hi' } }, miles, NOW), 'not_found', 'No issue with id');
    const other = setup();
    const foreign = newId();
    runMutation(other.s, { name: 'comment.create', args: { id: foreign, issueId: other.issueId, body: 'elsewhere' } }, miles, NOW);
    expectError(() => runMutation(s, { name: 'comment.create', args: { id: newId(), issueId, body: 'reply', parentCommentId: foreign } }, miles, NOW), 'invalid', 'That reply target is not a comment on this issue.');
    runMutation(s, { name: 'issue.delete', args: { id: issueId } }, miles, NOW);
    expectError(() => runMutation(s, { name: 'comment.create', args: { id: newId(), issueId, body: 'late' } }, miles, NOW), 'invalid', 'is in the trash. Restore it first.');
  });

  it('lets only the author edit or delete, stamping editedAt and soft-deleting', () => {
    const { s, issueId } = setup();
    const id = newId();
    runMutation(s, { name: 'comment.create', args: { id, issueId, body: 'first' } }, claude, NOW);
    expectError(() => runMutation(s, { name: 'comment.update', args: { id, body: 'hijack' } }, miles, NOW + 1), 'forbidden', 'You can only edit your own comments.');
    runMutation(s, { name: 'comment.update', args: { id, body: 'second' } }, claude, NOW + 2);
    expect(s.get('comments', id)).toMatchObject({ body: 'second', editedAt: NOW + 2 });
    expectError(() => runMutation(s, { name: 'comment.delete', args: { id } }, miles, NOW + 3), 'forbidden', 'You can only delete your own comments.');
    runMutation(s, { name: 'comment.delete', args: { id } }, claude, NOW + 4);
    expect(s.get('comments', id)!.deletedAt).toBe(NOW + 4);
    expectError(() => runMutation(s, { name: 'comment.update', args: { id, body: 'ghost' } }, claude, NOW + 5), 'not_found', 'No comment with id');
  });

  it('MemoryStore round-trips comments through snapshot rows, including snapshots that predate comments', () => {
    const { s } = setup();
    const rows = s.toRows();
    expect(rows.comments).toEqual([]);
    const { comments: _drop, ...legacy } = rows;
    expect(MemoryStore.fromRows(legacy as typeof rows).find('comments')).toEqual([]);
  });
});
