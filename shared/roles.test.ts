import { describe, expect, it } from 'vitest';
import { mutators } from './mutators';
import { ADMIN_ONLY, MUTATION_ROLES, READ_ONLY, atLeast, mutationRefusal, workspaceScope } from './roles';

describe('roles (FM-108)', () => {
  it('every mutator has a minimum role (FM-108)', () => {
    expect(Object.keys(MUTATION_ROLES).sort()).toEqual(Object.keys(mutators).sort());
  });

  it('follows the spec table: project edits, statuses and issue types are admin; the rest is member', () => {
    const admin = new Set(['project.create', 'project.update', 'project.archive', 'project.setVisibility', 'project.addMember', 'project.removeMember']);
    for (const [name, role] of Object.entries(MUTATION_ROLES)) {
      const expected = admin.has(name) || name.startsWith('status.') || name.startsWith('issueType.') ? 'admin' : 'member';
      expect([name, role]).toEqual([name, expected]);
    }
    expect(MUTATION_ROLES['project.reorder']).toBe('member');
  });

  it('orders owner above admin above member', () => {
    expect(atLeast('owner', 'admin')).toBe(true);
    expect(atLeast('admin', 'admin')).toBe(true);
    expect(atLeast('member', 'admin')).toBe(false);
    expect(atLeast('admin', 'owner')).toBe(false);
    expect(atLeast('member', 'member')).toBe(true);
  });

  it('refuses by role, and by read-only connection', () => {
    expect(mutationRefusal('project.create', 'member')).toMatchObject({ code: 'forbidden', message: ADMIN_ONLY });
    expect(mutationRefusal('issue.create', 'read')).toMatchObject({ code: 'forbidden', message: READ_ONLY });
    expect(mutationRefusal('project.create', 'admin')).toBeNull();
    expect(mutationRefusal('status.create', 'owner')).toBeNull();
    expect(mutationRefusal('issue.create', 'member')).toBeNull();
    expect(mutationRefusal('nope', 'member')).toBeNull();
    expect(mutationRefusal('toString', 'member')).toBeNull();
  });

  it('FM-127: workspace-wide labels and views need admin; project ones and view.reorder stay member', () => {
    for (const name of ['label.create', 'label.update', 'label.delete', 'view.create', 'view.update', 'view.delete']) {
      expect(mutationRefusal(name, 'member', { workspaceWide: true })).toMatchObject({ code: 'forbidden', message: ADMIN_ONLY });
      expect(mutationRefusal(name, 'member', { workspaceWide: false })).toBeNull();
      expect(mutationRefusal(name, 'member')).toBeNull();
      expect(mutationRefusal(name, 'admin', { workspaceWide: true })).toBeNull();
      expect(mutationRefusal(name, 'read', { workspaceWide: true })).toMatchObject({ message: READ_ONLY });
    }
    expect(mutationRefusal('view.reorder', 'member', { workspaceWide: true })).toBeNull();
    expect(mutationRefusal('issue.create', 'member', { workspaceWide: true })).toBeNull();
  });

  it('FM-127: workspaceScope reads args for creates and the stored row for updates and deletes', () => {
    const rows = { l1: { projectId: null }, l2: { projectId: 'p' } };
    const get = (table: 'labels' | 'views', id: string) => (table === 'labels' ? (rows as Record<string, { projectId: string | null }>)[id] : undefined);
    expect(workspaceScope('label.create', { projectId: null }, get)).toEqual({ workspaceWide: true });
    expect(workspaceScope('label.create', {}, get)).toEqual({ workspaceWide: true });
    expect(workspaceScope('label.create', { projectId: 'p' }, get)).toEqual({ workspaceWide: false });
    expect(workspaceScope('view.create', { projectId: null }, get)).toEqual({ workspaceWide: true });
    expect(workspaceScope('label.update', { id: 'l1' }, get)).toEqual({ workspaceWide: true });
    expect(workspaceScope('label.delete', { id: 'l2' }, get)).toEqual({ workspaceWide: false });
    expect(workspaceScope('label.update', { id: 'missing' }, get)).toEqual({ workspaceWide: false });
    expect(workspaceScope('view.update', { id: 'v1' }, get)).toEqual({ workspaceWide: false });
    expect(workspaceScope('label.update', 'junk', get)).toEqual({ workspaceWide: false });
    expect(workspaceScope('issue.update', { id: 'l1' }, get)).toEqual({ workspaceWide: false });
  });
});
