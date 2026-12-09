import { describe, expect, it } from 'vitest';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES, seedIssueTypeRows } from '../shared/defaults';
import { newId } from '../shared/ids';
import { MemoryStore } from '../shared/memory-store';
import { runMutation } from '../shared/mutators';
import type { LabelRow } from '../shared/schema';
import type { Actor } from '../shared/tx';
import { bundleKey, planExport, remapWorkspaceLabels, rewriteDeep, rewriteUploads } from '../worker/workspace/move';

const actor: Actor = { kind: 'user', id: 'user-1', name: 'Miles' };
const NOW = 1_760_000_000_000;
const ID = '0192a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';
const OTHER = '0192a3b4-c5d6-7e8f-9a0b-ffffffffffff';

const label = (name: string, deletedAt: number | null = null, projectId: string | null = null): LabelRow => ({
  id: newId(), name, color: '#8b7bff', projectId, createdAt: 0, updatedAt: 0, deletedAt,
});

describe('rewriteUploads (FM-117)', () => {
  const ids = new Set([ID]);
  it('rewrites links to the moved files, whatever their case', () => {
    expect(rewriteUploads(`![a](/api/w/miles/files/${ID})`, 'miles', 'anytime', ids)).toBe(`![a](/api/w/anytime/files/${ID})`);
    expect(rewriteUploads(`see /API/W/miles/files/${ID.toUpperCase()} here`, 'miles', 'anytime', ids)).toBe(`see /api/w/anytime/files/${ID.toUpperCase()} here`);
    expect(rewriteUploads(`https://slate.example.com/api/w/personal/files/${ID}`, 'personal', 'team', ids)).toBe(`https://slate.example.com/api/w/team/files/${ID}`);
  });

  it('leaves other files, other workspaces and external links alone', () => {
    const text = [`/api/w/miles/files/${OTHER}`, `/api/w/milesx/files/${ID}`, `/api/w/xmiles/files/${ID}`, `https://example.com/files/${ID}`].join('\n');
    expect(rewriteUploads(text, 'miles', 'anytime', ids)).toBe(text);
  });
});

describe('rewriteDeep', () => {
  it('rewrites every string and maps label ids inside labelIds arrays', () => {
    const before = `old /api/w/miles/files/${ID}`;
    const after = `new /api/w/miles/files/${ID}`;
    const diff = { description: [before, after], labelIds: [['a'], ['a', 'b']], title: [null, 'a'] };
    const rewrite = (s: string) => rewriteUploads(s, 'miles', 'anytime', new Set([ID]));
    expect(rewriteDeep(diff, rewrite, new Map([['a', 'z']]))).toEqual({
      description: [`old /api/w/anytime/files/${ID}`, `new /api/w/anytime/files/${ID}`],
      labelIds: [['z'], ['z', 'b']],
      // A string that only looks like a label id is not one.
      title: [null, 'a'],
    });
  });

  it('never collapses a typeId [before, after] pair, even when both map to one type', () => {
    const map = new Map([['t1', 'z'], ['t2', 'z']]);
    expect(rewriteDeep({ typeId: ['t1', 't2'] }, (s) => s, new Map(), map)).toEqual({ typeId: ['z', 'z'] });
    // Id lists still keep each id once.
    expect(rewriteDeep({ typeIds: [['t1', 't2'], ['t2']] }, (s) => s, new Map(), map)).toEqual({ typeIds: [['z'], ['z']] });
    expect(rewriteDeep({ filters: { typeIds: ['t1', 't2', 'x'] } }, (s) => s, new Map(), map)).toEqual({ filters: { typeIds: ['z', 'x'] } });
  });

  it('keeps a label once when two map to the same target label', () => {
    const map = new Map([['a', 'z'], ['b', 'z']]);
    expect(rewriteDeep({ labelIds: [['a'], ['a', 'b', 'c']] }, (s) => s, map)).toEqual({ labelIds: [['z'], ['z', 'c']] });
  });
});

describe('remapWorkspaceLabels', () => {
  it('reuses a live target label of the same name and copies the rest', () => {
    const bug = label(' bug');
    const idea = label('Idea');
    const targetBug = label('Bug');
    const map = remapWorkspaceLabels([bug, idea], [targetBug, label('Idea', 5)]);
    expect(map.get(bug.id)).toBe(targetBug.id);
    // The target's "Idea" is deleted, so the incoming one is copied with its own id.
    expect(map.get(idea.id)).toBe(idea.id);
  });
});

describe('bundleKey', () => {
  it('stages bundles under moves/, which no route serves (FM-119)', () => {
    expect(bundleKey(ID)).toBe(`moves/${ID}.json`);
  });
});

describe('planExport', () => {
  function setup() {
    const s = new MemoryStore({ authoritative: true });
    for (const row of seedIssueTypeRows(DEFAULT_ISSUE_TYPES.map(() => newId()), 0)) s.insert('issueTypes', row);
    const run = (name: string, args: unknown) => runMutation(s, { name, args }, actor, NOW);
    const project = (key: string) => {
      const id = newId();
      run('project.create', { id, name: key, key, statusIds: DEFAULT_STATUSES.map(() => newId()) });
      return id;
    };
    const issue = (projectId: string, title: string, extra: Record<string, unknown> = {}) => {
      const id = newId();
      run('issue.create', { id, projectId, title, ...extra });
      return id;
    };
    return { s, run, project, issue };
  }

  it('takes the project with its rows, cuts what reaches outside, and names the workspace labels it uses', () => {
    const { s, run, project, issue } = setup();
    const any = project('ANY');
    const out = project('OUT');
    const outsideParent = issue(out, 'Outside parent');
    const inside = issue(any, 'Inside', { parentId: outsideParent });
    const second = issue(any, 'Second');
    const outsideChild = issue(out, 'Outside child', { parentId: inside });
    const movedIn = issue(out, 'Moved in');
    run('issue.move', { id: movedIn, projectId: any, aliasId: newId() });
    const insideRelation = newId();
    run('relation.create', { id: insideRelation, issueId: inside, relatedIssueId: second, kind: 'blocks' });
    const crossRelation = newId();
    run('relation.create', { id: crossRelation, issueId: second, relatedIssueId: outsideParent, kind: 'related' });
    const comment = newId();
    run('comment.create', { id: comment, issueId: second, body: 'hello' });
    const file = newId();
    run('attachment.create', { id: file, issueId: second, kind: 'file', title: 'a.png', url: `/api/w/miles/files/${file}`, r2Key: `ws/x/${file}`, size: 1, mime: 'image/png' });
    run('attachment.create', { id: newId(), issueId: second, kind: 'link', title: 'Doc', url: 'https://example.com' });
    const bug = newId();
    run('label.create', { id: bug, name: 'Bug', color: '#8b7bff' });
    run('label.create', { id: newId(), name: 'Unused', color: '#8b7bff' });
    run('issue.update', { id: second, addLabelIds: [bug] });
    // A deleted workspace label that an issue still names (as rows from before FM-29 could).
    const gone = label('Gone', 1);
    s.put('labels', gone);
    s.put('issues', { ...s.get('issues', inside)!, labelIds: [gone.id] });
    const trashed = issue(any, 'Trashed');
    run('issue.delete', { id: trashed });
    run('view.create', { id: newId(), name: 'Mine', projectId: any, query: { filters: {}, groupBy: 'status', orderBy: 'manual', layout: 'list' } });
    run('project.update', { id: any, key: 'ANYTIME', aliasId: newId() });
    // Links in its text: a file with no attachment row anywhere (its row was purged) moves; another project's stays.
    const unattached = newId();
    const outsideFile = newId();
    run('attachment.create', { id: outsideFile, issueId: outsideParent, kind: 'file', title: 'b.png', url: `/api/w/miles/files/${outsideFile}`, r2Key: `ws/x/${outsideFile}`, size: 1, mime: 'image/png' });
    run('comment.create', { id: newId(), issueId: second, body: `![a](/api/w/miles/files/${unattached}) ![b](/api/w/miles/files/${outsideFile})` });

    const plan = planExport(s, any);

    expect(plan.projectId).toBe(any);
    expect(plan.keys).toEqual(['ANYTIME', 'ANY']);
    expect(plan.rows.projects.map((p) => p.id)).toEqual([any]);
    expect(plan.rows.statuses).toHaveLength(DEFAULT_STATUSES.length);
    expect(plan.rows.issues.map((i) => i.id).sort()).toEqual([inside, second, movedIn, trashed].sort());
    // The inside issue's parent stays behind, so it arrives without one.
    expect(plan.rows.issues.find((i) => i.id === inside)!.parentId).toBeNull();
    expect(plan.rows.relations.map((r) => r.id)).toEqual([insideRelation]);
    expect(plan.cutRelationIds).toEqual([crossRelation]);
    expect(plan.outsideChildIds).toEqual([outsideChild]);
    expect(plan.rows.comments.map((c) => c.id)).toContain(comment);
    expect(plan.rows.attachments).toHaveLength(2);
    expect(plan.fileIds).toEqual([file, unattached]);
    expect(plan.rows.issueAliases.map((a) => a.legacyId)).toEqual(['OUT-3']);
    expect(plan.rows.keyAliases.map((a) => a.alias)).toEqual(['ANY']);
    expect(plan.rows.views.map((v) => v.name)).toEqual(['Mine']);
    expect(plan.workspaceLabels.map((l) => l.name).sort()).toEqual(['Bug', 'Gone']);
  });

  it("takes the project's access list with it (SLATE-93)", () => {
    const { s, run, project } = setup();
    const any = project('ANY');
    const out = project('OUT');
    const dillon = newId();
    s.insert('members', { id: dillon, name: 'Dillon', email: 'd@x.test', role: 'member', removedAt: null, createdAt: 0, updatedAt: 0, deletedAt: null });
    run('project.setVisibility', { id: any, visibility: 'restricted' });
    run('project.setVisibility', { id: out, visibility: 'restricted' });
    run('project.addMember', { projectId: any, userId: dillon });
    run('project.addMember', { projectId: out, userId: dillon });
    const plan = planExport(s, any);
    expect(plan.rows.projects[0].visibility).toBe('restricted');
    expect(plan.rows.projectMembers.map((m) => m.id)).toEqual([`${any}:${dillon}`]);
  });
});
