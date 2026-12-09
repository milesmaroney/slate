import { describe, expect, it } from 'vitest';
import type { IssueRow, Priority } from '../../../shared/schema';
import type { ViewGroup } from '../../../shared/view-query';
import { planDrop } from './dnd';

/*
 * Ways the drop logic can go wrong, each pinned by a case below:
 *  1. A downward move within a group lands one slot off (the over index is the final index, as in arrayMove).
 *  2. An upward move within a group lands one slot off.
 *  3. Dropping a card where it already sits sends a needless reorder (or flashes the "manual order" hint).
 *  4. A cross-group drop patches the wrong field, or drops "No priority" because priority 0 is falsy.
 *  5. Dragging a selected issue moves only it; dragging an unselected one moves the whole selection.
 *  6. Under a non-manual order a same-group drop reorders anyway, or a cross-group drop is refused.
 *  7. A group whose value cannot be set by a drop (status category, unknown status, label) accepts it.
 *  8. A drop past the last card (on the column itself) is not placed at the end.
 *  9. An out-of-range over index picks an undefined neighbour instead of clamping.
 * 10. A stale active id or group key (the issue vanished mid-drag) throws instead of doing nothing.
 * 11. A single-neighbour reorder: both neighbours must always be sent (null at an end).
 * 12. A drop on a milestone column is refused, or "No milestone" (id null) is refused instead of clearing the milestone.
 * 13. In a workspace view a group mixes projects: a reorder names a neighbour from another project, which issue.reorder
 *     refuses (after the patch already applied). Neighbours are the nearest cards of the dragged issue's own project.
 * 14. On a workspace board grouped by milestone, a card dropped on another project's milestone column patches an issue
 *     the server then refuses (or a selection half-applies), instead of saying milestones belong to one project.
 */

let n = 0;
const issue = (id: string): IssueRow => ({ id, number: ++n }) as unknown as IssueRow;
const group = (key: string, value: ViewGroup['value'], ids: string[]): ViewGroup => ({ key, label: key, color: null, value, issues: ids.map(issue) });

const statusGroups = () => [
  group('todo', { field: 'statusId', id: 'st-todo' }, ['a', 'b', 'c', 'd']),
  group('doing', { field: 'statusId', id: 'st-doing' }, ['e', 'f']),
  group('empty', { field: 'statusId', id: 'st-empty' }, []),
];
const none = new Set<string>();

describe('planDrop', () => {
  it('moves down within a group to the over index (1, 11)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'a', overGroupKey: 'todo', overIndex: 2, orderBy: 'manual', selected: none })).toEqual({
      reorder: { id: 'a', beforeId: 'c', afterId: 'd' },
    });
  });

  it('moves up within a group, to the top with a null neighbour above (2, 11)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'd', overGroupKey: 'todo', overIndex: 0, orderBy: 'manual', selected: none })).toEqual({
      reorder: { id: 'd', beforeId: null, afterId: 'a' },
    });
  });

  it('does nothing when dropped where it already sits (3)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'b', overGroupKey: 'todo', overIndex: 1, orderBy: 'manual', selected: none })).toEqual({});
    expect(planDrop({ groups: statusGroups(), activeId: 'b', overGroupKey: 'todo', overIndex: 1, orderBy: 'priority', selected: none })).toEqual({});
  });

  it('sets the target status and places the card at the over index (4)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'b', overGroupKey: 'doing', overIndex: 1, orderBy: 'manual', selected: none })).toEqual({
      patch: { ids: ['b'], patch: { statusId: 'st-doing' } },
      reorder: { id: 'b', beforeId: 'e', afterId: 'f' },
    });
  });

  it('sets priority 0 (No priority), and type, from the group value (4)', () => {
    const groups = [group('p1', { field: 'priority', id: 1 }, ['a']), group('p0', { field: 'priority', id: 0 as Priority }, ['b'])];
    expect(planDrop({ groups, activeId: 'a', overGroupKey: 'p0', overIndex: 0, orderBy: 'manual', selected: none }).patch).toEqual({ ids: ['a'], patch: { priority: 0 } });
    const types = [group('bug', { field: 'typeId', id: 'ty-bug' }, ['a']), group('task', { field: 'typeId', id: 'ty-task' }, [])];
    expect(planDrop({ groups: types, activeId: 'a', overGroupKey: 'task', overIndex: 0, orderBy: 'manual', selected: none }).patch).toEqual({ ids: ['a'], patch: { typeId: 'ty-task' } });
  });

  it('carries the whole selection when the dragged card is selected, only the card when it is not (5)', () => {
    const selected = new Set(['a', 'c']);
    expect(planDrop({ groups: statusGroups(), activeId: 'c', overGroupKey: 'doing', overIndex: 0, orderBy: 'manual', selected }).patch?.ids.sort()).toEqual(['a', 'c']);
    expect(planDrop({ groups: statusGroups(), activeId: 'b', overGroupKey: 'doing', overIndex: 0, orderBy: 'manual', selected }).patch?.ids).toEqual(['b']);
  });

  it('refuses a same-group reorder under a non-manual order, but still moves across groups without reordering (6)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'd', overGroupKey: 'todo', overIndex: 0, orderBy: 'priority', selected: none })).toEqual({
      blocked: 'Switch to manual order to reorder.',
    });
    expect(planDrop({ groups: statusGroups(), activeId: 'd', overGroupKey: 'doing', overIndex: 0, orderBy: 'updated', selected: none })).toEqual({
      patch: { ids: ['d'], patch: { statusId: 'st-doing' } },
    });
  });

  it('sets the target milestone, and clears it on "No milestone" (12)', () => {
    const groups = [group('m1', { field: 'milestoneId', id: 'ms-1' }, ['a']), group('no-milestone', { field: 'milestoneId', id: null }, ['b'])];
    expect(planDrop({ groups, activeId: 'b', overGroupKey: 'm1', overIndex: 1, orderBy: 'manual', selected: none })).toEqual({
      patch: { ids: ['b'], patch: { milestoneId: 'ms-1' } },
      reorder: { id: 'b', beforeId: 'a', afterId: null },
    });
    expect(planDrop({ groups, activeId: 'a', overGroupKey: 'no-milestone', overIndex: 0, orderBy: 'updated', selected: none })).toEqual({
      patch: { ids: ['a'], patch: { milestoneId: null } },
    });
  });

  it('refuses a drop on a group a drop cannot set (7)', () => {
    const groups = [
      group('unstarted', { field: null, id: null }, ['a']),
      group('started', { field: null, id: null }, ['b']),
      group('bug-label', { field: 'labelId', id: 'lb' }, ['c']),
    ];
    expect(planDrop({ groups, activeId: 'a', overGroupKey: 'started', overIndex: 0, orderBy: 'manual', selected: none })).toEqual({ blocked: 'Can’t drop here.' });
    expect(planDrop({ groups, activeId: 'a', overGroupKey: 'bug-label', overIndex: 0, orderBy: 'manual', selected: none })).toEqual({ blocked: 'Can’t drop here.' });
  });

  it('places a drop on the column itself at the end, and into an empty column with no neighbours (8)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'a', overGroupKey: 'doing', overIndex: 2, orderBy: 'manual', selected: none }).reorder).toEqual({
      id: 'a', beforeId: 'f', afterId: null,
    });
    expect(planDrop({ groups: statusGroups(), activeId: 'a', overGroupKey: 'empty', overIndex: 0, orderBy: 'manual', selected: none })).toEqual({
      patch: { ids: ['a'], patch: { statusId: 'st-empty' } },
      reorder: { id: 'a', beforeId: null, afterId: null },
    });
  });

  it('clamps an out-of-range over index (9)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'a', overGroupKey: 'doing', overIndex: 99, orderBy: 'manual', selected: none }).reorder).toEqual({
      id: 'a', beforeId: 'f', afterId: null,
    });
    expect(planDrop({ groups: statusGroups(), activeId: 'a', overGroupKey: 'doing', overIndex: -3, orderBy: 'manual', selected: none }).reorder).toEqual({
      id: 'a', beforeId: null, afterId: 'e',
    });
  });

  it('picks neighbours from the dragged issue\'s own project in a mixed-project group (13)', () => {
    const inProject = (id: string, projectId: string) => ({ ...issue(id), projectId }) as IssueRow;
    const mixed: ViewGroup[] = [
      { key: 'p1', label: 'p1', color: null, value: { field: 'priority', id: 1 }, issues: [inProject('a', 'X'), inProject('b', 'Y'), inProject('c', 'X'), inProject('d', 'Y')] },
      { key: 'p2', label: 'p2', color: null, value: { field: 'priority', id: 2 }, issues: [inProject('e', 'Y')] },
    ];
    // e (project Y) dropped between b and c: its neighbours are b above and d below, skipping c (project X).
    expect(planDrop({ groups: mixed, activeId: 'e', overGroupKey: 'p1', overIndex: 2, orderBy: 'manual', selected: none })).toEqual({
      patch: { ids: ['e'], patch: { priority: 1 } },
      reorder: { id: 'e', beforeId: 'b', afterId: 'd' },
    });
    // a (project X) moved to the end of its group: c is the last X card above, nothing of X below.
    expect(planDrop({ groups: mixed, activeId: 'a', overGroupKey: 'p1', overIndex: 3, orderBy: 'manual', selected: none }).reorder).toEqual({
      id: 'a', beforeId: 'c', afterId: null,
    });
  });

  it('refuses a drop on another project\'s milestone, for the dragged card or any selected card (14)', () => {
    const inProject = (id: string, projectId: string) => ({ ...issue(id), projectId }) as IssueRow;
    const groups: ViewGroup[] = [
      { key: 'ms-x', label: 'X · Beta', color: null, value: { field: 'milestoneId', id: 'ms-x' }, issues: [inProject('a', 'X')] },
      { key: 'ms-y', label: 'Y · Gamma', color: null, value: { field: 'milestoneId', id: 'ms-y' }, issues: [inProject('b', 'Y')] },
      { key: 'no-milestone', label: 'No milestone', color: null, value: { field: 'milestoneId', id: null }, issues: [inProject('c', 'X'), inProject('d', 'Y')] },
    ];
    const milestoneProject = (id: string) => ({ 'ms-x': 'X', 'ms-y': 'Y' })[id];
    const blocked = { blocked: 'Milestones belong to one project.' };
    expect(planDrop({ groups, activeId: 'a', overGroupKey: 'ms-y', overIndex: 0, orderBy: 'manual', selected: none, milestoneProject })).toEqual(blocked);
    expect(planDrop({ groups, activeId: 'd', overGroupKey: 'ms-x', overIndex: 0, orderBy: 'updated', selected: none, milestoneProject })).toEqual(blocked);
    // The dragged card fits, but a selected card from the other project would not.
    expect(planDrop({ groups, activeId: 'c', overGroupKey: 'ms-x', overIndex: 0, orderBy: 'manual', selected: new Set(['c', 'd']), milestoneProject })).toEqual(blocked);
    // Its own project's milestone, and clearing it, still work.
    expect(planDrop({ groups, activeId: 'c', overGroupKey: 'ms-x', overIndex: 1, orderBy: 'manual', selected: none, milestoneProject })).toEqual({
      patch: { ids: ['c'], patch: { milestoneId: 'ms-x' } },
      reorder: { id: 'c', beforeId: 'a', afterId: null },
    });
    expect(planDrop({ groups, activeId: 'b', overGroupKey: 'no-milestone', overIndex: 0, orderBy: 'updated', selected: none, milestoneProject })).toEqual({
      patch: { ids: ['b'], patch: { milestoneId: null } },
    });
  });

  it('does nothing for a vanished issue or group (10)', () => {
    expect(planDrop({ groups: statusGroups(), activeId: 'zz', overGroupKey: 'todo', overIndex: 0, orderBy: 'manual', selected: none })).toEqual({});
    expect(planDrop({ groups: statusGroups(), activeId: 'a', overGroupKey: 'gone', overIndex: 0, orderBy: 'manual', selected: none })).toEqual({});
  });
});
