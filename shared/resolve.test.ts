import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from './defaults';
import { newId } from './ids';
import { MemoryStore } from './memory-store';
import { runMutation } from './mutators';
import { ResolveError, parsePriority, resolveIssue, resolveLabel, resolveLabels, resolveProject, resolveStatus, resolveType } from './resolve';
import { findIssue, projectByKey, searchIssues } from './queries';
import type { Actor } from './tx';

const miles: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };

function workspace() {
  const s = new MemoryStore({ authoritative: true });
  for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
  const add = (name: string, key: string) => {
    const id = newId();
    runMutation(s, { name: 'project.create', args: { id, name, key, statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 1);
    return id;
  };
  const everdrift = add('Everdrift', 'EVERDRIFT');
  add('Rekky', 'REKKY');
  const issue = (title: string, now: number) => {
    const id = newId();
    runMutation(s, { name: 'issue.create', args: { id, projectId: everdrift, title } }, miles, now);
    return id;
  };
  return { s, everdrift, sync: issue('Drift sync reconciles offline edits', 10), photo: issue('Photo mode', 20) };
}
function resolveErr(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ResolveError);
    return (e as Error).message;
  }
  throw new Error('expected ResolveError');
}

describe('resolve (review focus 4)', () => {
  it('finds projects by key or name, case-insensitively, and lists projects when it cannot', () => {
    const { s, everdrift } = workspace();
    expect(resolveProject(s, 'everdrift').id).toBe(everdrift);
    expect(resolveProject(s, 'EverDrift').id).toBe(everdrift);
    expect(resolveErr(() => resolveProject(s, 'Seating'))).toBe('No project "Seating". Projects: Everdrift (EVERDRIFT), Rekky (REKKY).');
  });

  it('matches projects by tier: id, then key, then name; duplicate names are ambiguous', () => {
    const { s, everdrift } = workspace();
    // A project literally named "Rekky" with key R1 must not shadow the project keyed REKKY.
    const rekky = resolveProject(s, 'REKKY');
    const decoyId = newId();
    runMutation(s, { name: 'project.create', args: { id: decoyId, name: 'Rekky', key: 'R1', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 2);
    expect(resolveProject(s, 'rekky').id).toBe(rekky.id);
    expect(resolveProject(s, 'R1').id).toBe(decoyId);
    expect(resolveProject(s, everdrift).id).toBe(everdrift);
    // Two projects sharing a name, no key match: refuse to guess.
    runMutation(s, { name: 'project.create', args: { id: newId(), name: 'Twin', key: 'TWA', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 3);
    runMutation(s, { name: 'project.create', args: { id: newId(), name: 'Twin', key: 'TWB', statusIds: DEFAULT_STATUSES.map(() => newId()) } }, miles, 4);
    expect(resolveErr(() => resolveProject(s, 'twin'))).toBe('"twin" matches several projects: Twin (TWA), Twin (TWB). Use the key.');
    expect(resolveProject(s, 'TWB').key).toBe('TWB');
  });

  it('finds issues by KEY-n, lowercase, branch name, and id; unknown keys list projects', () => {
    const { s, sync } = workspace();
    expect(resolveIssue(s, 'EVERDRIFT-1').id).toBe(sync);
    expect(resolveIssue(s, 'everdrift-1').id).toBe(sync);
    expect(resolveIssue(s, 'everdrift-1-drift-sync-reconciles').id).toBe(sync);
    expect(resolveIssue(s, sync).id).toBe(sync);
    expect(resolveErr(() => resolveIssue(s, 'EVERDRIFT-99'))).toBe('No issue EVERDRIFT-99. Search with search_issues, or use an id like EVERDRIFT-1.');
    expect(resolveErr(() => resolveIssue(s, 'MAR-40'))).toBe('No project with key MAR. Projects: Everdrift (EVERDRIFT), Rekky (REKKY).');
    expect(resolveErr(() => resolveIssue(s, 'drift sync'))).toBe('"drift sync" is not an issue id. Use an id like APP-12, or find it with search_issues.');
  });

  it('hides deleted issues unless asked', () => {
    const { s, sync } = workspace();
    runMutation(s, { name: 'issue.delete', args: { id: sync } }, miles, 30);
    expect(resolveErr(() => resolveIssue(s, 'EVERDRIFT-1'))).toBe('EVERDRIFT-1 is in the trash. Restore it with restore_issue first.');
    expect(resolveIssue(s, 'EVERDRIFT-1', { includeDeleted: true }).id).toBe(sync);
  });

  it('resolves statuses by name or category and types by name, listing valid values otherwise', () => {
    const { s, everdrift } = workspace();
    const project = s.get('projects', everdrift)!;
    expect(resolveStatus(s, project, 'in progress').name).toBe('In Progress');
    expect(resolveStatus(s, project, 'completed').name).toBe('Done');
    expect(resolveErr(() => resolveStatus(s, project, 'Doing'))).toBe('No status "Doing" in Everdrift. Valid: Backlog, Todo, In Progress, In Review, Done, Canceled.');
    expect(resolveType(s, 'bug').name).toBe('Bug');
    expect(resolveErr(() => resolveType(s, 'Epic'))).toBe('No issue type "Epic". Valid: Feature, Bug, Task, Chore, Improvement.');
  });

  it('parses priorities by name or number', () => {
    expect(parsePriority('urgent')).toBe(1);
    expect(parsePriority('None')).toBe(0);
    expect(parsePriority(3)).toBe(3);
    expect(parsePriority('2')).toBe(2);
    expect(resolveErr(() => parsePriority('constructor'))).toBe('No priority "constructor". Valid: none, urgent, high, medium, low (or 0–4).');
    expect(resolveErr(() => parsePriority('critical'))).toBe('No priority "critical". Valid: none, urgent, high, medium, low (or 0–4).');
  });

  it('searchIssues filters by text, category, and recency, newest first', () => {
    const { s, everdrift } = workspace();
    const project = s.get('projects', everdrift)!;
    runMutation(s, { name: 'issue.update', args: { id: resolveIssue(s, 'EVERDRIFT-2').id, statusId: resolveStatus(s, project, 'In Progress').id } }, miles, 40);
    expect(searchIssues(s, { text: 'DRIFT' }).map((i) => i.title)).toEqual(['Drift sync reconciles offline edits']);
    expect(searchIssues(s, { categories: ['started'] }).map((i) => i.title)).toEqual(['Photo mode']);
    expect(searchIssues(s, {}).map((i) => i.number)).toEqual([2, 1]);
    expect(searchIssues(s, { updatedSince: 35 }).map((i) => i.number)).toEqual([2]);
  });
});

describe('resolveLabel', () => {
  function withLabels() {
    const w = workspace();
    const project = w.s.get('projects', w.everdrift)!;
    const label = (name: string, projectId: string | null) => {
      const id = newId();
      runMutation(w.s, { name: 'label.create', args: { id, name, color: '#ff5f8f', projectId } }, miles, 50);
      return id;
    };
    return { ...w, project, bug: label('Bug', null), drift: label('Drift', w.everdrift) };
  }

  it('prefers the project label, falls back to the workspace, ignores case and padding', () => {
    const { s, project, bug, drift } = withLabels();
    expect(resolveLabel(s, ' drift ', project).id).toBe(drift);
    expect(resolveLabel(s, 'drift', project).projectId).toBe(project.id);
    expect(resolveLabel(s, 'bug', project).id).toBe(bug);
    expect(resolveLabel(s, 'BUG', null).id).toBe(bug);
    expect(resolveLabel(s, bug, project).id).toBe(bug);
  });

  it('a project label is not visible without its project, and the error lists valid names', () => {
    const { s, project } = withLabels();
    expect(resolveErr(() => resolveLabel(s, 'drift', null))).toBe('No label "drift". Valid: Bug.');
    expect(resolveErr(() => resolveLabel(s, 'nope', project))).toBe('No label "nope" in Everdrift. Valid: Bug, Drift.');
  });

  it('says how to create one when there are none, and ignores deleted labels', () => {
    const { s, project, bug, drift } = withLabels();
    runMutation(s, { name: 'label.delete', args: { id: drift } }, miles, 60);
    expect(resolveErr(() => resolveLabel(s, 'drift', project))).toBe('No label "drift" in Everdrift. Valid: Bug.');
    runMutation(s, { name: 'label.delete', args: { id: bug } }, miles, 61);
    expect(resolveErr(() => resolveLabel(s, 'bug', null))).toBe('No label "bug". Valid: none yet (create one with create_label).');
  });

  it('resolveLabels maps every ref and fails on the first unknown', () => {
    const { s, project, bug, drift } = withLabels();
    expect(resolveLabels(s, ['drift', 'Bug'], project).map((l) => l.id)).toEqual([drift, bug]);
    expect(resolveErr(() => resolveLabels(s, ['bug', 'zip'], project))).toBe('No label "zip" in Everdrift. Valid: Bug, Drift.');
  });

  it('searchIssues filters by any of the given labels', () => {
    const { s, bug, drift, sync, photo } = withLabels();
    runMutation(s, { name: 'issue.update', args: { id: sync, addLabelIds: [bug] } }, miles, 70);
    runMutation(s, { name: 'issue.update', args: { id: photo, addLabelIds: [drift] } }, miles, 71);
    expect(searchIssues(s, { labelIds: [bug] }).map((i) => i.id)).toEqual([sync]);
    expect(searchIssues(s, { labelIds: [bug, drift] }).map((i) => i.id).sort()).toEqual([sync, photo].sort());
  });
});

describe('moved issues keep their old id (FM-38, review focus 2)', () => {
  function moved() {
    const w = workspace();
    const rekky = w.s.find('projects').find((p) => p.key === 'REKKY')!.id;
    runMutation(w.s, { name: 'issue.move', args: { id: w.sync, projectId: rekky, aliasId: newId() } }, miles, 30);
    return { ...w, rekky };
  }

  it('resolveIssue finds the moved issue by its old id, in any case, and by an old branch name', () => {
    const { s, sync } = moved();
    expect(s.get('issues', sync)!.number).toBe(1);
    for (const ref of ['EVERDRIFT-1', 'everdrift-1', ' Everdrift-1 ', 'everdrift-1-drift-sync-reconciles-offline-edits']) {
      expect(resolveIssue(s, ref).id).toBe(sync);
    }
    expect(resolveIssue(s, 'REKKY-1').id).toBe(sync);
  });

  it('a real issue wins over an alias, and an unknown number still fails with the usual hint', () => {
    const { s, photo, sync } = moved();
    // EVERDRIFT-2 is Photo mode, which did not move.
    expect(resolveIssue(s, 'EVERDRIFT-2').id).toBe(photo);
    expect(resolveErr(() => resolveIssue(s, 'EVERDRIFT-9'))).toMatch(/No issue EVERDRIFT-9/);
    expect(resolveErr(() => resolveIssue(s, 'NOPE-1'))).toMatch(/No project with key NOPE/);
    expect(sync).not.toBe(photo);
  });

  it('an alias works even when its old project is gone, and says so in the trash message with the current id', () => {
    const { s, sync, everdrift } = moved();
    s.update('projects', everdrift, { deletedAt: 40 });
    expect(resolveIssue(s, 'EVERDRIFT-1').id).toBe(sync);
    runMutation(s, { name: 'issue.delete', args: { id: sync } }, miles, 41);
    expect(resolveErr(() => resolveIssue(s, 'EVERDRIFT-1'))).toBe('REKKY-1 is in the trash. Restore it with restore_issue first.');
    expect(resolveIssue(s, 'EVERDRIFT-1', { includeDeleted: true }).id).toBe(sync);
  });

  it('findIssue consults live aliases after a KEY-n miss; a deleted alias is ignored', () => {
    const { s, sync } = moved();
    expect(findIssue(s, 'EVERDRIFT-1')?.id).toBe(sync);
    expect(findIssue(s, 'everdrift-1')?.id).toBe(sync);
    expect(findIssue(s, sync)?.id).toBe(sync);
    const alias = s.find('issueAliases')[0];
    s.update('issueAliases', alias.id, { deletedAt: 50 });
    expect(findIssue(s, 'EVERDRIFT-1')).toBeUndefined();
    expect(findIssue(s, 'EVERDRIFT-77')).toBeUndefined();
  });
});

describe('renamed project keys keep resolving (FM-46, review focus 1)', () => {
  function renamed() {
    const w = workspace();
    runMutation(w.s, { name: 'project.update', args: { id: w.everdrift, key: 'drift', aliasId: newId() } }, miles, 30);
    return w;
  }

  it('resolveIssue finds an issue by the new key, the old key, either case, and an old branch name', () => {
    const { s, sync } = renamed();
    for (const ref of ['DRIFT-1', 'drift-1', 'EVERDRIFT-1', 'everdrift-1', ' Everdrift-1 ', 'everdrift-1-drift-sync-reconciles-offline-edits']) {
      expect(resolveIssue(s, ref).id).toBe(sync);
      expect(findIssue(s, ref)?.id).toBe(sync);
    }
    expect(resolveErr(() => resolveIssue(s, 'EVERDRIFT-9'))).toMatch(/No issue DRIFT-9/);
    expect(resolveErr(() => resolveIssue(s, 'NOPE-1'))).toMatch(/No project with key NOPE/);
  });

  it('resolveProject finds the project by its old key, after id and live keys', () => {
    const { s, everdrift } = renamed();
    expect(resolveProject(s, 'everdrift').id).toBe(everdrift);
    expect(resolveProject(s, 'DRIFT').id).toBe(everdrift);
    expect(projectByKey(s, 'Everdrift')?.id).toBe(everdrift);
  });

  it('an issue moved after a rename resolves by old key, and a moved-issue alias beats a key alias (spec order)', () => {
    const { s, everdrift, sync } = renamed();
    // EVERDRIFT-1 moves to Rekky after the rename (the move alias reads DRIFT-1); the old key still finds it.
    const rekky = s.find('projects').find((p) => p.key === 'REKKY')!.id;
    runMutation(s, { name: 'issue.move', args: { id: sync, projectId: rekky, aliasId: newId() } }, miles, 31);
    for (const ref of ['EVERDRIFT-1', 'DRIFT-1']) {
      expect(resolveIssue(s, ref).id).toBe(sync);
      expect(findIssue(s, ref)?.id).toBe(sync);
    }
    // EVERDRIFT-2 never moved: it falls through to the key alias.
    expect(resolveIssue(s, 'EVERDRIFT-2').number).toBe(2);
    expect(resolveIssue(s, 'EVERDRIFT-2').projectId).toBe(everdrift);
  });

  it('an issue moved out under an intermediate key keeps its original id after rename-back or a second rename (I2)', () => {
    const { s, everdrift, sync } = workspace();
    const rekky = s.find('projects').find((p) => p.key === 'REKKY')!.id;
    const ren = (key: string, now: number) => runMutation(s, { name: 'project.update', args: { id: everdrift, key, aliasId: newId() } }, miles, now);
    const same = (ref: string, id: string) => {
      expect(resolveIssue(s, ref).id).toBe(id);
      expect(findIssue(s, ref)?.id).toBe(id);
    };
    ren('DRIFT', 30);
    runMutation(s, { name: 'issue.move', args: { id: sync, projectId: rekky, aliasId: newId() } }, miles, 31); // alias DRIFT-1
    for (const ref of ['EVERDRIFT-1', 'DRIFT-1']) same(ref, sync);
    ren('EVERDRIFT', 32); // back: EVERDRIFT-1 has no exact alias, only DRIFT-1 does
    for (const ref of ['EVERDRIFT-1', 'DRIFT-1', 'everdrift-1-some-branch']) same(ref, sync);
    ren('FINAL', 33); // a second rename
    for (const ref of ['EVERDRIFT-1', 'DRIFT-1', 'FINAL-1']) same(ref, sync);
    // A number that never existed still fails, under any of the keys.
    expect(findIssue(s, 'DRIFT-9')).toBeUndefined();
    expect(resolveErr(() => resolveIssue(s, 'EVERDRIFT-9'))).toMatch(/No issue FINAL-9/);
  });

  it('a live key wins over an alias, and a deleted alias or deleted project stops resolving', () => {
    const { s, everdrift } = renamed();
    const alias = s.find('keyAliases')[0];
    s.update('keyAliases', alias.id, { deletedAt: 50 });
    expect(findIssue(s, 'EVERDRIFT-1')).toBeUndefined();
    expect(projectByKey(s, 'EVERDRIFT')).toBeUndefined();
    s.update('keyAliases', alias.id, { deletedAt: null });
    s.update('projects', everdrift, { deletedAt: 60 });
    expect(findIssue(s, 'EVERDRIFT-1')).toBeUndefined();
    expect(projectByKey(s, 'EVERDRIFT')).toBeUndefined();
  });
});
