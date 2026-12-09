import { closestCenter, DndContext, DragOverlay } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { defaultRangeExtractor, useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import { useCallback, useEffect, useMemo, useRef, type HTMLAttributes, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { formatIssueId } from '../../../shared/ids';
import { issueRef } from '../../../shared/queries';
import type { IssueRow, LabelRow, ProjectRow, StatusRow } from '../../../shared/schema';
import type { OrderBy, ViewGroup } from '../../../shared/view-query';
import { useSync } from '../../sync/react';
import { PriorityIcon } from '../pickers/icons';
import { localDate } from '../pickers/options';
import { DropHintView } from './IssueCard';
import { IssueRowView, type RowActions } from './IssueRowView';
import type { RowChips } from './subIssueChips';
import { noSorting } from './dnd';
import { useIssueDrag } from './useIssueDrag';

type Item = { kind: 'header'; group: ViewGroup } | { kind: 'row'; issue: IssueRow; group: ViewGroup };

const ROW = 40;
/** The floating selection bar's height plus its gap from the bottom edge, with room to spare. */
const SELECTION_BAR = 72;

function GroupHeaderView({ group, ref, ...rest }: { group: ViewGroup; ref?: Ref<HTMLDivElement> } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div ref={ref} {...rest}>
      <span className="size-2.5 shrink-0 rounded-full" style={{ background: group.color ?? 'var(--color-faint)' }} aria-hidden="true" />
      <span className="truncate">{group.label}</span>
      <span className="font-normal text-faint tabular">{group.issues.length}</span>
    </div>
  );
}

const headerClass = 'flex h-10 items-center gap-2 border-b border-line bg-ink-2/95 px-4 text-sm font-semibold backdrop-blur md:px-6';

/**
 * The list layout: group headers and rows in one virtualized column. Only rows near the viewport are mounted. The
 * header of the group at the top of the viewport is repeated in a sticky overlay (hidden from assistive tech; the
 * real header is in the grid) and is pushed up by the next group's header.
 */
export function IssueList({ groups, project, projects, slug, statuses, labels, chips, focusedId, focusRequest, selected, actions, orderBy, canDrag }: {
  /** The project in view; null for a workspace-wide view, whose rows then carry their project's chip. */
  groups: ViewGroup[]; project: ProjectRow | null; projects: ReadonlyMap<string, ProjectRow>; slug: string; statuses: ReadonlyMap<string, StatusRow>; labels: ReadonlyMap<string, LabelRow>;
  chips: RowChips;
  focusedId: string | null; selected: Set<string>; actions: RowActions; orderBy: OrderBy;
  /** Rows can be dragged: to another group (sets its status, priority or type) and, in manual order, within one. */
  canDrag: boolean;
  /** Bumped by keyboard moves (j/k): the focused row then also takes DOM focus, so Enter and Space act on it. */
  focusRequest: number;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { replica } = useSync();
  const items = useMemo(() => {
    const out: Item[] = [];
    for (const group of groups) {
      // The list hides empty groups; the board keeps empty status columns as drop targets.
      if (group.issues.length === 0) continue;
      out.push({ kind: 'header', group });
      for (const issue of group.issues) out.push({ kind: 'row', issue, group });
    }
    return out;
  }, [groups]);
  const focusedIndex = useMemo(() => items.findIndex((it) => it.kind === 'row' && it.issue.id === focusedId), [items, focusedId]);
  // Each group's full id list, mounted or not, so sortable indexes are positions in the group.
  const groupIds = useMemo(() => new Map(groups.map((g) => [g.key, g.issues.map((i) => i.id)])), [groups]);
  const issueById = useMemo(() => new Map(groups.flatMap((g) => g.issues.map((i) => [i.id, i] as const))), [groups]);
  const projectOf = (i: IssueRow) => project ?? projects.get(i.projectId);
  const idText = (i: IssueRow) => formatIssueId(projectOf(i)?.key ?? '?', i.number);
  const nameOf = (id: string) => {
    const i = issueById.get(id);
    return i ? `${idText(i)} ${i.title}` : 'issue';
  };
  const drag = useIssueDrag({ groups, orderBy, selected, nameOf });
  const activeIndex = useMemo(() => (drag.activeId ? items.findIndex((it) => it.kind === 'row' && it.issue.id === drag.activeId) : -1), [items, drag.activeId]);
  // The dragged row stays mounted when auto-scroll carries it out of the window, so dnd-kit keeps its node.
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const out = defaultRangeExtractor(range);
      if (activeIndex >= 0 && !out.includes(activeIndex)) return [...out, activeIndex].sort((a, b) => a - b);
      return out;
    },
    [activeIndex],
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    estimateSize: () => ROW,
    overscan: 12,
    // Scrolling a row into view must not park it under the sticky group header, or under the selection bar.
    scrollPaddingStart: ROW,
    scrollPaddingEnd: selected.size > 0 ? SELECTION_BAR : 0,
    getScrollElement: () => scrollRef.current,
    rangeExtractor,
    // Grouped by label an issue can sit in several groups, so row keys include the group.
    getItemKey: (i) => { const it = items[i]; return it.kind === 'header' ? `h:${it.group.key}` : `${it.group.key}:${it.issue.id}`; },
  });

  /** Focuses the focused row; if it isn't mounted yet, retries once after a frame unless focus has moved on. */
  const takeFocus = () => {
    const focusRow = () => {
      const row = scrollRef.current?.querySelector<HTMLElement>('[role="row"][data-focused="true"]');
      row?.focus({ preventScroll: true });
      return !!row;
    };
    if (focusRow()) return;
    const before = document.activeElement;
    const raf = requestAnimationFrame(() => {
      if (document.activeElement === before) focusRow();
    });
    return () => cancelAnimationFrame(raf);
  };

  // Whether the focused row holds DOM focus. Popups opened from it (pickers, menus) don't count as leaving.
  const rowOwnsFocus = useRef(false);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.matches('[role="row"][data-focused="true"]')) rowOwnsFocus.current = true;
      else if (!t.closest('[data-radix-popper-content-wrapper], [role="dialog"], [role="menu"]')) rowOwnsFocus.current = false;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  // Keep the focused row in view when focus moves to another row, when the row moves to another group, or when my own
  // edit moved it (a reorder, a priority change under priority order). Not on a pure index shift from someone else's
  // insert or edit above it: that would yank a list the person has scrolled away from back to the focused row.
  const focusedGroup = focusedIndex >= 0 ? items[focusedIndex].group.key : null;
  const localEdits = replica.localEdits;
  const lastScroll = useRef<{ id: string | null; group: string | null; index: number; localEdits: number } | null>(null);
  useEffect(() => {
    if (focusedIndex < 0) return;
    const prev = lastScroll.current;
    lastScroll.current = { id: focusedId, group: focusedGroup, index: focusedIndex, localEdits };
    const moved = !prev || prev.id !== focusedId || prev.group !== focusedGroup;
    const movedByMe = !!prev && prev.localEdits !== localEdits && prev.index !== focusedIndex;
    if (moved || movedByMe) virtualizer.scrollToIndex(focusedIndex, { align: 'auto' });
  }, [focusedId, focusedIndex, focusedGroup, localEdits]); // eslint-disable-line react-hooks/exhaustive-deps

  // A row that moves to another group remounts under a new key and drops DOM focus to <body>; give it back. Only when
  // the row owned focus, so a remote change never pulls focus out of an input.
  useEffect(() => {
    if (!rowOwnsFocus.current || focusedIndex < 0) return;
    const a = document.activeElement;
    if (a && a !== document.body) return;
    return takeFocus();
  }, [focusedId, focusedIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // A keyboard move also moves DOM focus, away from whatever had it (often the New issue button a dialog returned
  // focus to). Only on keyboard moves: a remote change that hands focus to a neighbour must not steal it from an input.
  useEffect(() => {
    if (focusRequest === 0) return;
    return takeFocus();
  }, [focusRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  const today = localDate(new Date());
  const virtualItems = virtualizer.getVirtualItems();
  const offset = virtualizer.scrollOffset ?? 0;

  // Sticky header: the nearest header at or above the first visible item, once it has scrolled past the top.
  let sticky: { group: ViewGroup; y: number } | null = null;
  const first = virtualItems.find((v) => v.end > offset);
  if (first) {
    let h = first.index;
    while (h >= 0 && items[h].kind !== 'header') h--;
    const headerStart = h >= 0 ? virtualizer.measurementsCache[h]?.start : undefined;
    if (h >= 0 && headerStart !== undefined && headerStart < offset) {
      let next = h + 1;
      while (next < items.length && items[next].kind !== 'header') next++;
      const nextStart = next < items.length ? virtualizer.measurementsCache[next]?.start : undefined;
      const y = nextStart === undefined ? 0 : Math.min(0, nextStart - offset - ROW);
      sticky = { group: items[h].group, y };
    }
  }

  const renderItem = (v: VirtualItem): ReactNode => {
    const item = items[v.index];
    if (item.kind === 'header') {
      return (
        <GroupHeaderView
          key={v.key}
          role="rowheader"
          aria-rowindex={v.index + 1}
          group={item.group}
          data-index={v.index}
          ref={virtualizer.measureElement}
          className={`absolute top-0 left-0 w-full ${headerClass}`}
          style={{ transform: `translateY(${v.start}px)` }}
        />
      );
    }
    const { issue } = item;
    const home = projectOf(issue);
    return (
      <IssueRowView
        key={v.key}
        issue={issue}
        idText={idText(issue)}
        slug={slug}
        issueRef={home ? issueRef(home, issue) : issue.id}
        project={project ? undefined : home}
        status={statuses.get(issue.statusId)}
        groupKey={item.group.key}
        groupLabel={item.group.label}
        canDrag={canDrag}
        focused={issue.id === focusedId}
        selected={selected.has(issue.id)}
        labels={labels}
        parentText={chips.parents.get(issue.id)}
        subIssues={chips.progress.get(issue.id)}
        blocked={chips.blocked.get(issue.id)}
        today={today}
        index={v.index}
        start={v.start}
        measure={virtualizer.measureElement}
        actions={actions}
      />
    );
  };

  // Mounted rows, bucketed by group: each group's rows sit in that group's SortableContext.
  const byGroup = new Map<string, VirtualItem[]>();
  for (const v of virtualItems) {
    const key = items[v.index].group.key;
    const list = byGroup.get(key);
    if (list) list.push(v);
    else byGroup.set(key, [v]);
  }
  const active = drag.activeId ? issueById.get(drag.activeId) : undefined;
  const carrying = active && selected.has(active.id) && selected.size > 1 ? selected.size : 1;

  return (
    <div ref={scrollRef} className="relative h-full overflow-auto pb-24">
      {drag.hint && (
        // Floats in the group-header band at the top of the list, over the sticky header.
        <div className="pointer-events-none sticky top-1.5 z-20 flex h-0 items-start justify-center px-4">
          <DropHintView text={drag.hint.text} />
        </div>
      )}
      {/* dnd-kit's default droppable measuring (WhileDragging) re-measures whenever the set of mounted rows changes
          during a drag, which covers auto-scroll mounting rows under the pointer. Measuring "Always" would also
          re-measure on every virtualized scroll step with no drag, re-rendering every memoised row. */}
      <DndContext {...drag.context} collisionDetection={closestCenter}>
        <div role="grid" aria-label="Issues" aria-multiselectable="true" aria-rowcount={items.length}>
          {sticky && (
            <div aria-hidden="true" className="pointer-events-none sticky top-0 z-10 h-0">
              <GroupHeaderView group={sticky.group} className={headerClass} style={{ transform: `translateY(${sticky.y}px)` }} />
            </div>
          )}
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {[...byGroup].map(([key, vs]) => (
              <SortableContext key={key} id={key} items={groupIds.get(key) ?? []} strategy={orderBy === 'manual' ? verticalListSortingStrategy : noSorting}>
                {vs.map(renderItem)}
              </SortableContext>
            ))}
          </div>
        </div>
        {createPortal(
          <DragOverlay dropAnimation={drag.dropAnimation}>
            {active && (
              <div aria-hidden="true" data-drag-overlay className="popover flex h-full cursor-grabbing items-center gap-3 px-4 text-sm shadow-pop md:px-6">
                <PriorityIcon priority={active.priority} />
                <span className="font-mono text-xs text-faint">{idText(active)}</span>
                <span className="min-w-0 flex-1 truncate">{active.title}</span>
                {carrying > 1 && <span className="rounded-full bg-violet px-1.5 text-xs font-semibold text-ink tabular">{carrying}</span>}
              </div>
            )}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
    </div>
  );
}
