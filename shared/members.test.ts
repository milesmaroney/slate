import { describe, expect, it } from 'vitest';
import { assigneeLabel, assigneeOut, currentMembers, diffMembers, formerMembers, type MemberInfo } from './members';
import { MemoryStore } from './memory-store';
import type { MemberRow } from './schema';

const row = (o: Partial<MemberRow> & { id: string }): MemberRow => ({
  name: 'Ann', email: 'ann@x.test', role: 'member', removedAt: null, createdAt: 10, updatedAt: 10, deletedAt: null, ...o,
});
const info = (o: Partial<MemberInfo> & { id: string }): MemberInfo => ({ name: 'Ann', email: 'ann@x.test', role: 'member', joinedAt: 10, ...o });

describe('diffMembers (FM-115)', () => {
  it('inserts a new id with removedAt null and createdAt = joinedAt', () => {
    const d = diffMembers([], [info({ id: 'a', joinedAt: 5 })], 99);
    expect(d.updates).toEqual([]);
    expect(d.inserts).toEqual([{ id: 'a', name: 'Ann', email: 'ann@x.test', role: 'member', removedAt: null, createdAt: 5, updatedAt: 99, deletedAt: null }]);
  });

  it('a changed name, email or role is one update with only those fields', () => {
    const d = diffMembers([row({ id: 'a' })], [info({ id: 'a', name: 'Anne', role: 'admin' })], 99);
    expect(d.inserts).toEqual([]);
    expect(d.updates).toEqual([{ id: 'a', patch: { name: 'Anne', role: 'admin' } }]);
    expect(diffMembers([row({ id: 'a' })], [info({ id: 'a', email: 'new@x.test' })], 99).updates).toEqual([{ id: 'a', patch: { email: 'new@x.test' } }]);
  });

  it('an id missing from the list gets removedAt = now and keeps its name', () => {
    const d = diffMembers([row({ id: 'a' })], [], 99);
    expect(d.updates).toEqual([{ id: 'a', patch: { removedAt: 99 } }]);
  });

  it('an already removed id missing from the list is left alone', () => {
    expect(diffMembers([row({ id: 'a', removedAt: 50 })], [], 99).updates).toEqual([]);
  });

  it('a listed id with removedAt set is restored, with any changes', () => {
    const d = diffMembers([row({ id: 'a', removedAt: 50 })], [info({ id: 'a', role: 'admin' })], 99);
    expect(d.updates).toEqual([{ id: 'a', patch: { removedAt: null, role: 'admin' } }]);
  });

  it('an identical list gives nothing', () => {
    expect(diffMembers([row({ id: 'a' }), row({ id: 'b', name: 'Bo' })], [info({ id: 'a' }), info({ id: 'b', name: 'Bo' })], 99)).toEqual({ inserts: [], updates: [] });
  });
});

describe('currentMembers and formerMembers', () => {
  it('split by removedAt and sort by name', () => {
    const store = MemoryStore.fromRows({
      members: [row({ id: 'z', name: 'Zed' }), row({ id: 'a', name: 'Amy' }), row({ id: 'g', name: 'Gone', removedAt: 5 }), row({ id: 'b', name: 'Abe', removedAt: 6 })],
    } as never);
    expect(currentMembers(store).map((m) => m.name)).toEqual(['Amy', 'Zed']);
    expect(formerMembers(store).map((m) => m.name)).toEqual(['Abe', 'Gone']);
  });
});

describe('assigneeLabel and assigneeOut with a project (SLATE-93)', () => {
  const store = (visibility: 'open' | 'restricted', listed: boolean) => {
    const s = new MemoryStore();
    s.insert('members', row({ id: 'a', name: 'Ann' }));
    s.insert('members', row({ id: 'z', name: 'Zed', email: 'z@x.test', role: 'admin' }));
    s.insert('projects', { id: 'p', visibility } as never);
    if (listed) s.insert('projectMembers', { id: 'p:a', projectId: 'p', userId: 'a', createdAt: 1, updatedAt: 1, deletedAt: null });
    return s;
  };
  it('names a current member without access on a restricted project', () => {
    expect(assigneeLabel(store('restricted', false), 'a', 'me', 'p')).toBe('Ann (no access)');
    expect(assigneeOut(store('restricted', false), 'a', 'me', 'p')).toBe('Ann (no access)');
  });
  it('reads as before when the member is listed, the project is open, an admin, or no project is given', () => {
    expect(assigneeLabel(store('restricted', true), 'a', 'me', 'p')).toBe('Ann');
    expect(assigneeOut(store('restricted', true), 'a', 'me', 'p')).toBe('ann@x.test');
    expect(assigneeLabel(store('open', false), 'a', 'me', 'p')).toBe('Ann');
    expect(assigneeOut(store('restricted', false), 'z', 'me', 'p')).toBe('z@x.test');
    expect(assigneeOut(store('restricted', false), 'a', 'me')).toBe('ann@x.test');
  });
});
