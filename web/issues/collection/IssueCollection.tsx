import { useEffect, useMemo, useReducer, useRef, type MouseEvent } from 'react';
import type { LabelRow, ProjectRow, StatusRow } from '../../../shared/schema';
import type { ViewGroup, ViewQuery } from '../../../shared/view-query';
import { usePublishPaletteContext } from '../../palette/context';
import { useShortcut } from '../../shortcuts/useShortcut';
import { useSync, useView } from '../../sync/react';
import { messageOf, toast } from '../../ui/toast';
import { useIsDesktop } from '../../ui/useMedia';
import { openParentPicker } from '../pickers/IssuePicker';
import { openPicker, type PickerKind } from '../pickers/target';
import { IssueBoard, type NewIssueDefaults } from './IssueBoard';
import { IssueList } from './IssueList';
import type { RowActions } from './IssueRowView';
import { SelectionBar } from './SelectionBar';
import { blockedChips } from './blockedChips';
import { subIssueChips, type RowChips } from './subIssueChips';
import { useCollection } from './useCollection';

const PICKER_KEYS: { keys: string; kind: PickerKind; label: string }[] = [
  { keys: 's', kind: 'status', label: 'Set status' },
  { keys: 'p', kind: 'priority', label: 'Set priority' },
  { keys: 't', kind: 'type', label: 'Set type' },
  { keys: 'l', kind: 'labels', label: 'Add labels' },
  { keys: 'e', kind: 'estimate', label: 'Set estimate' },
  { keys: 'd', kind: 'due', label: 'Set due date' },
  { keys: 'a', kind: 'assignee', label: 'Assign' },
  { keys: 'm', kind: 'milestone', label: 'Set milestone' },
];

/** A row's own button or link has focus: Enter and Space belong to it, not to the list. */
const controlFocused = () => {
  const a = document.activeElement;
  return a instanceof HTMLElement && a.matches('button, a[href], [role="button"], [role="menuitem"], [role="option"]');
};

/** Returns the previous map while the new one has the same keys and identical values (rows are immutable). */
function useStableMap<K, V>(next: Map<K, V>): Map<K, V> {
  const ref = useRef(next);
  const prev = ref.current;
  if (prev !== next && (prev.size !== next.size || [...next].some(([k, v]) => prev.get(k) !== v))) ref.current = next;
  return ref.current;
}

const issuesWord = (n: number) => (n === 1 ? '1 issue' : `${n} issues`);
const say = (e: unknown) => toast(messageOf(e));

/**
 * The issues of a view, with keyboard focus, multi-select, bulk edit, drag and drop, and the collection-scope
 * shortcuts. Renders the list or the board (`query.layout`).
 */
export function IssueCollection({ query, groups, project, onOpen, onPeek, peekId = null, onClosePeek, onCreate }: {
  /** The project in view; null for a workspace-wide view (rows from several projects, each with its project chip). */
  query: ViewQuery; groups: ViewGroup[]; project: ProjectRow | null; onOpen(issueId: string): void;
  /** Space on the focused issue. While a peek is open (`peekId`), it is called again whenever focus moves. */
  onPeek?(issueId: string): void; peekId?: string | null;
  /** Escape with no selection closes an open peek (before it would clear focus). */
  onClosePeek?(): void;
  /** The board column's `+`: New issue with the column's status, priority, type or milestone preselected. */
  onCreate?(defaults: NewIssueDefaults): void;
}) {
  const { client, replica, workspace } = useSync();
  // Display order, each issue once (grouped by label an issue can appear under several labels).
  const orderedIds = useMemo(() => [...new Set(groups.flatMap((g) => g.issues.map((i) => i.id)))], [groups]);
  const c = useCollection(orderedIds);
  const { focusedId, selected } = c;
  // Multi-select is desktop only: below md there is no selection bar and no way to select, and a selection made at a
  // wider width is dropped when the window narrows (it would otherwise steer the property keys out of sight).
  const desktop = useIsDesktop();
  const desktopRef = useRef(desktop);
  desktopRef.current = desktop;
  useEffect(() => {
    if (!desktop) c.clear();
  }, [desktop]); // eslint-disable-line react-hooks/exhaustive-deps
  // Every row receives these maps, so they must keep their identity across replica bumps that leave statuses and
  // labels alone (a comment, an edit to another issue); otherwise every memoised row would re-render.
  const statuses = useStableMap(useView((s) => new Map<string, StatusRow>(s.find('statuses').map((st) => [st.id, st])), []));
  const labels = useStableMap(useView((s) => new Map<string, LabelRow>(s.find('labels').filter((l) => l.deletedAt === null).map((l) => [l.id, l])), []));
  // Rows of a workspace-wide view look up their project (key, chip, link); one project's rows all share `project`.
  const projects = useStableMap(useView((s) => new Map<string, ProjectRow>(s.find('projects').map((p) => [p.id, p])), []));
  const sub = useView((s) => subIssueChips(s, groups.flatMap((g) => g.issues)), [groups]);
  const parents = useStableMap(sub.parents);
  const progress = useStableMap(sub.progress);
  const blocked = useStableMap(useView((s) => blockedChips(s, groups.flatMap((g) => g.issues)), [groups]));
  const chips = useMemo<RowChips>(() => ({ parents, progress, blocked }), [parents, progress, blocked]);
  const barRef = useRef<HTMLDivElement>(null);
  const [focusRequest, requestFocus] = useReducer((n: number) => n + 1, 0);
  const step = (delta: 1 | -1) => {
    c.move(delta);
    requestFocus();
  };

  /** The selection in display order, else the focused issue. Never an id that has left the view. */
  // The open peek follows list focus (J/K, clicks): a focused issue other than the peeked one is peeked instead.
  const peekRef = useRef(onPeek);
  peekRef.current = onPeek;
  useEffect(() => {
    if (peekId !== null && focusedId !== null && focusedId !== peekId) peekRef.current?.(focusedId);
  }, [peekId, focusedId]);

  const targets = (): string[] => (selected.size > 0 ? orderedIds.filter((id) => selected.has(id)) : focusedId ? [focusedId] : []);

  // The palette's issue actions act on the same issues as the property keys.
  const paletteIds = useMemo(() => targets(), [selected, focusedId, orderedIds]); // eslint-disable-line react-hooks/exhaustive-deps
  usePublishPaletteContext({ projectId: project?.id, issueIds: paletteIds }, [project?.id, paletteIds]);

  /** The picker hangs from the given anchor, else the focused row if it is a target, else the selection bar. */
  const anchorFor = (ids: string[], anchor?: HTMLElement | null) => {
    const row = document.querySelector<HTMLElement>('[data-focus-key][data-focused="true"]');
    const fallback = focusedId && ids.includes(focusedId) ? row : null;
    return anchor ?? fallback ?? barRef.current ?? row;
  };
  const pick = (kind: PickerKind, anchor?: HTMLElement | null) => {
    const ids = targets();
    if (ids.length > 0) openPicker({ kind, issueIds: ids, anchor: anchorFor(ids, anchor) });
  };
  const pickParent = () => {
    const ids = targets();
    if (ids.length > 0) openParentPicker(replica.view, client, ids, anchorFor(ids));
  };

  const trash = (ids: string[]) => {
    const done: string[] = [];
    for (const id of ids) {
      try {
        client.mutate('issue.delete', { id });
        done.push(id);
      } catch (e) {
        say(e);
      }
    }
    if (done.length === 0) return;
    toast(`Moved ${issuesWord(done.length)} to the trash`, {
      key: 'trash',
      action: {
        label: 'Undo',
        run: () => {
          for (const id of done) {
            try {
              client.mutate('issue.restore', { id });
            } catch (e) {
              say(e);
            }
          }
        },
      },
    });
  };

  // One stable object for every row; it reads the latest collection through a ref.
  const latest = useRef(c);
  latest.current = c;
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const actions = useMemo<RowActions>(
    () => ({
      click(id: string, e: MouseEvent) {
        const col = latest.current;
        if (!desktopRef.current) col.setFocused(id);
        else if (e.shiftKey) col.selectRange(id);
        else if (e.metaKey || e.ctrlKey) {
          col.toggle(id);
          col.setFocused(id);
        } else col.setFocused(id);
      },
      picker(kind, id, anchor) {
        openPicker({ kind, issueIds: [id], anchor });
      },
    }),
    [],
  );
  /** A board card: a plain click focuses and opens it; Shift and Cmd/Ctrl select as in the list. */
  const cardClick = useMemo(
    () => (id: string, e: MouseEvent) => {
      actions.click(id, e);
      if (!e.shiftKey && !e.metaKey && !e.ctrlKey) openRef.current(id);
    },
    [actions],
  );
  // The list drags wherever a drop means something: into a status, priority, type or milestone group, or (manual
  // order) within one. Grouped by label an issue sits in several groups, and a drop could not say which label to set.
  const canDragList = ['status', 'priority', 'type', 'milestone'].includes(query.groupBy) || (query.groupBy === 'none' && query.orderBy === 'manual');

  const nav = { scope: 'collection', group: 'Issues' } as const;
  useShortcut({ ...nav, keys: 'j', label: 'Next issue', run: () => step(1) }, []);
  useShortcut({ ...nav, keys: 'ArrowDown', label: 'Next issue', run: () => step(1) }, []);
  useShortcut({ ...nav, keys: 'k', label: 'Previous issue', run: () => step(-1) }, []);
  useShortcut({ ...nav, keys: 'ArrowUp', label: 'Previous issue', run: () => step(-1) }, []);
  useShortcut({ ...nav, keys: 'x', label: 'Select', when: () => desktopRef.current && focusedId !== null, run: () => focusedId && c.toggle(focusedId) }, []);
  useShortcut({ ...nav, keys: 'Enter', label: 'Open issue', when: () => focusedId !== null && !controlFocused(), run: () => focusedId && onOpen(focusedId) }, []);
  useShortcut(
    { ...nav, keys: 'Space', label: 'Peek', when: () => focusedId !== null && !!onPeek && !controlFocused(), run: () => focusedId && onPeek?.(focusedId) },
    [],
  );
  useShortcut(
    {
      ...nav,
      keys: 'Escape',
      label: 'Clear selection, close peek',
      when: () => selected.size > 0 || peekId !== null || focusedId !== null,
      // One step per press: the selection, then the peek, then list focus.
      run: () => {
        if (selected.size > 0) c.clear();
        else if (peekId !== null) onClosePeek?.();
        else c.setFocused(null);
      },
    },
    [],
  );
  for (const p of PICKER_KEYS) {
    // PICKER_KEYS is a constant, so the hook order is fixed.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useShortcut({ ...nav, keys: p.keys, label: p.label, when: () => targets().length > 0, run: () => pick(p.kind) }, []);
  }
  useShortcut({ ...nav, keys: 'Shift+P', label: 'Set parent', when: () => targets().length > 0, run: pickParent }, []);
  useShortcut({ ...nav, keys: '$mod+Backspace', label: 'Move to trash', when: () => targets().length > 0, run: () => trash(targets()) }, []);

  return (
    <>
      {query.layout === 'board' ? (
        <IssueBoard
          groups={groups}
          project={project}
          projects={projects}
          labels={labels}
          chips={chips}
          focusedId={focusedId}
          focusRequest={focusRequest}
          selected={selected}
          orderBy={query.orderBy}
          onCardClick={cardClick}
          onCreate={onCreate}
        />
      ) : (
        <IssueList
          groups={groups}
          project={project}
          projects={projects}
          slug={workspace.slug}
          statuses={statuses}
          labels={labels}
          chips={chips}
          focusedId={focusedId}
          focusRequest={focusRequest}
          selected={selected}
          actions={actions}
          orderBy={query.orderBy}
          canDrag={canDragList}
        />
      )}
      {desktop && selected.size > 0 && (
        <SelectionBar
          ref={barRef}
          count={selected.size}
          onPicker={(kind, anchor) => pick(kind, anchor)}
          onDelete={() => trash(targets())}
          onClear={c.clear}
        />
      )}
    </>
  );
}
