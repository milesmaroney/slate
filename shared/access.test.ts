import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPED, hasProjectAccess, hiddenProjects, projectLookup, projectsOf, rowVisible, type Viewer } from './access';
import { issueRow, projectRow, relationRow, storeOf } from './insights/testing';
import type { KeyAliasRow, MemberRow, ProjectMemberRow, TableName } from './schema';
import { TABLE_NAMES } from './schema';

const base = { createdAt: 1, updatedAt: 1, deletedAt: null };
const keyAlias = (alias: string, projectId: string, deletedAt: number | null = null): KeyAliasRow => ({ ...base, id: `ka-${alias}`, alias, projectId, deletedAt });
const pm = (projectId: string, userId: string, deletedAt: number | null = null): ProjectMemberRow => ({ ...base, id: `${projectId}:${userId}`, projectId, userId, deletedAt });
const member = (id: string, role: MemberRow['role'], removedAt: number | null = null): MemberRow => ({ ...base, id, name: id, email: `${id}@x`, role, removedAt });

/** Two projects: OPEN (p-open, which once was OLD) and SECRET (p-secret, restricted). i1 lives in OPEN, i2 in SECRET. */
const store = storeOf({
  projects: [
    projectRow({ id: 'p-open', key: 'OPEN', visibility: 'open' }),
    projectRow({ id: 'p-secret', key: 'SECRET', visibility: 'restricted' }),
  ],
  issues: [issueRow({ id: 'i1', projectId: 'p-open' }), issueRow({ id: 'i2', projectId: 'p-secret', number: 2 })],
  keyAliases: [keyAlias('OLD', 'p-open', 5), keyAlias('GONE', 'p-moved-away')],
  projectMembers: [pm('p-secret', 'dillon'), pm('p-secret', 'ex', 9)],
  members: [member('miles', 'owner'), member('ada', 'admin'), member('dillon', 'member'), member('ex', 'member')],
});
const look = projectLookup(store);

describe('projectLookup', () => {
  it('resolves issues to their project and keys through projects.key, then any keyAliases row (tombstones too)', () => {
    expect(look.issueProject('i2')).toBe('p-secret');
    expect(look.issueProject('nope')).toBeNull();
    expect(look.keyProject('SECRET')).toBe('p-secret');
    expect(look.keyProject('OLD')).toBe('p-open'); // a soft-deleted alias still names its project (aliases are never freed)
    expect(look.keyProject('GONE')).toBe('p-moved-away'); // a tombstone whose project row is gone
    expect(look.keyProject('NOPE')).toBeNull();
  });
});

describe('projectsOf', () => {
  const cases: [TableName, Record<string, unknown>, string[]][] = [
    ['projects', { id: 'p-secret' }, ['p-secret']],
    ['statuses', { projectId: 'p-secret' }, ['p-secret']],
    ['issues', { projectId: 'p-secret' }, ['p-secret']],
    ['milestones', { projectId: 'p-secret' }, ['p-secret']],
    ['keyAliases', { projectId: 'p-secret' }, ['p-secret']],
    ['projectMembers', { projectId: 'p-secret', userId: 'dillon' }, ['p-secret']],
    ['labels', { projectId: 'p-secret' }, ['p-secret']],
    ['labels', { projectId: null }, []],
    ['views', { projectId: 'p-open' }, ['p-open']],
    ['views', { projectId: null }, []],
    ['comments', { issueId: 'i2' }, ['p-secret']],
    ['attachments', { issueId: 'i1' }, ['p-open']],
    ['inboxReads', { issueId: 'i2', userId: 'dillon' }, ['p-secret']],
    ['comments', { issueId: 'missing' }, []],
    ['relations', { issueId: 'i1', relatedIssueId: 'i2' }, ['p-open', 'p-secret']],
    ['relations', { issueId: 'i1', relatedIssueId: 'missing' }, ['p-open']],
    ['relations', { issueId: 'i1', relatedIssueId: 'i1' }, ['p-open']],
    ['issueTypes', { id: 't1' }, []],
    ['members', { id: 'miles' }, []],
  ];
  it.each(cases)('%s %j → %j', (table, row, expected) => {
    expect(projectsOf(table, row, look)).toEqual(expected);
  });

  it('an issue alias belongs to its issue’s project and to the project owning the legacy key', () => {
    // i1 (now in OPEN) came from SECRET: both projects.
    expect(projectsOf('issueAliases', { legacyId: 'SECRET-3', issueId: 'i1' }, look)).toEqual(['p-open', 'p-secret']);
    // A legacy key that is an old key of OPEN itself: just OPEN (each project once).
    expect(projectsOf('issueAliases', { legacyId: 'OLD-7', issueId: 'i1' }, look)).toEqual(['p-open']);
    // A hyphenated key splits at the last '-'; an unknown key drops out.
    expect(projectsOf('issueAliases', { legacyId: 'NO-SUCH-1', issueId: 'i1' }, look)).toEqual(['p-open']);
  });

  it('every table is classified, and PROJECT_SCOPED is the project-bound ones', () => {
    expect([...PROJECT_SCOPED].sort()).toEqual(
      ['attachments', 'comments', 'inboxReads', 'issueAliases', 'issues', 'keyAliases', 'labels', 'milestones', 'projectMembers', 'projects', 'relations', 'statuses', 'views'].sort(),
    );
    for (const t of TABLE_NAMES) if (!PROJECT_SCOPED.has(t)) expect(projectsOf(t, { id: 'x', projectId: 'p-secret', issueId: 'i2' }, look), t).toEqual([]);
  });
});

describe('hiddenProjects', () => {
  const projects = store.find('projects');
  const memberships = store.find('projectMembers');
  const viewer = (userId: string, role: Viewer['role']): Viewer => ({ userId, role });

  it('owner and admins see every project', () => {
    expect(hiddenProjects(projects, memberships, viewer('miles', 'owner')).size).toBe(0);
    expect(hiddenProjects(projects, memberships, viewer('ada', 'admin')).size).toBe(0);
  });

  it('a member sees open projects and the restricted ones they are in', () => {
    expect([...hiddenProjects(projects, memberships, viewer('dillon', 'member'))]).toEqual([]);
    expect([...hiddenProjects(projects, memberships, viewer('zoe', 'member'))]).toEqual(['p-secret']);
  });

  it('a soft-deleted membership grants nothing', () => {
    expect([...hiddenProjects(projects, memberships, viewer('ex', 'member'))]).toEqual(['p-secret']);
  });

  it('a membership row of an open project grants nothing extra (and hides nothing)', () => {
    const rows = [...memberships, pm('p-open', 'zoe')];
    expect([...hiddenProjects(projects, rows, viewer('zoe', 'member'))]).toEqual(['p-secret']);
  });
});

describe('rowVisible', () => {
  const hidden = new Set(['p-secret']);
  it('hides a row when any of its projects is hidden', () => {
    expect(rowVisible('issues', issueRow({ projectId: 'p-open' }), hidden, look)).toBe(true);
    expect(rowVisible('issues', issueRow({ projectId: 'p-secret' }), hidden, look)).toBe(false);
    expect(rowVisible('relations', relationRow({ issueId: 'i1', relatedIssueId: 'i2' }), hidden, look)).toBe(false);
    expect(rowVisible('issueAliases', { legacyId: 'SECRET-3', issueId: 'i1' }, hidden, look)).toBe(false);
    expect(rowVisible('labels', { projectId: null }, hidden, look)).toBe(true);
    expect(rowVisible('members', member('ex', 'member'), hidden, look)).toBe(true);
  });
});

describe('hasProjectAccess (mirror-based)', () => {
  it('admins and the owner have access to restricted projects', () => {
    expect(hasProjectAccess(store, 'ada', 'p-secret')).toBe(true);
    expect(hasProjectAccess(store, 'miles', 'p-secret')).toBe(true);
  });
  it('anyone has access to an open project; members of a restricted one need a live row', () => {
    expect(hasProjectAccess(store, 'zoe', 'p-open')).toBe(true);
    expect(hasProjectAccess(store, 'dillon', 'p-secret')).toBe(true);
    expect(hasProjectAccess(store, 'ex', 'p-secret')).toBe(false);
    expect(hasProjectAccess(store, 'zoe', 'p-secret')).toBe(false);
  });
  it('a project that does not exist grants nothing to a member', () => {
    expect(hasProjectAccess(store, 'dillon', 'p-none')).toBe(false);
  });
});
