import {
  closestCenter,
  closestCorners,
  DndContext,
  DragOverlay,
  pointerWithin,
  useDroppable,
  type CollisionDetection,
  type DroppableContainer,
} from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { formatIssueId } from '../../../shared/ids';
import type { IssueRow, LabelRow, Priority, ProjectRow } from '../../../shared/schema';
import type { OrderBy, ViewGroup } from '../../../shared/view-query';
import { useIsDesktop } from '../../ui/useMedia';
import { columnId, noSorting, type DragData } from './dnd';
import { DropHintView, IssueCard, IssueCardOverlay } from './IssueCard';
import type { RowChips } from './subIssueChips';
import { useIssueDrag, type DropHint } from './useIssueDrag';

/** What the column's `+` preselects in New issue. */
export interface NewIssueDefaults {
  statusId?: string;
  priority?: Priority;
  typeId?: string;
  /** null: the "No milestone" column. */
  milestoneId?: string | null;
}

function defaultsFor(g: ViewGroup): NewIssueDefaults | null {
  const { field, id } = g.value;
  if (field === 'statusId' && typeof id === 'string') return { statusId: id };
  if (field === 'priority' && typeof id === 'number') return { priority: id as Priority };
  if (field === 'typeId' && typeof id === 'string') return { typeId: id };
  if (field === 'milestoneId' && (typeof id === 'string' || id === null)) return { milestoneId: id };
  return null;
}

const kindOf = (d: DroppableContainer) => (d.data.current as DragData | undefined)?.kind;

/**
 * The column under the pointer decides the group; within it the nearest card decides the slot, and an empty column
 * is its own target. Without a pointer (keyboard drags) the nearest corners win.
 */
const collision: CollisionDetection = (args) => {
  const column = pointerWithin(args).find((c) => String(c.id).startsWith('column:'));
  if (column) {
    const key = (args.droppableContainers.find((d) => d.id === column.id)?.data.current as DragData | undefined)?.groupKey;
    const cards = args.droppableContainers.filter((d) => kindOf(d) === 'card' && (d.data.current as DragData).groupKey === key);
    return cards.length > 0 ? closestCenter({ ...args, droppableContainers: cards }) : [column];
  }
  return closestCorners(args);
};

/**
 * Below md: one dot per column, the one in view lit. Each is a 44 px button that scrolls its column into view.
 */
function ColumnDots({ board, groups }: { board: RefObject<HTMLDivElement | null>; groups: ViewGroup[] }) {
  const [current, setCurrent] = useState(0);
  useEffect(() => {
    const el = board.current;
    if (!el) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // The column whose left edge is nearest the board's snap line.
        const left = el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).scrollPaddingLeft || '0');
        let best = 0;
        let bestDistance = Infinity;
        [...el.children].forEach((c, i) => {
          const d = Math.abs(c.getBoundingClientRect().left - left);
          if (d < bestDistance) [best, bestDistance] = [i, d];
        });
        setCurrent(best);
      });
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    // A resize or rotation re-snaps the board without necessarily firing scroll.
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, [board, groups.length]);
  const go = (i: number) => {
    const column = board.current?.children[i] as HTMLElement | undefined;
    column?.scrollIntoView({ inline: 'start', block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  return (
    <div role="group" aria-label="Board columns" className="flex shrink-0 justify-center pb-[env(safe-area-inset-bottom)]">
      {groups.map((g, i) => (
        <button
          key={g.key}
          type="button"
          aria-label={g.label}
          aria-current={i === current ? 'true' : undefined}
          onClick={() => go(i)}
          className="group grid h-11 w-7 place-items-center outline-none focus-visible:[&>span]:ring-2 focus-visible:[&>span]:ring-violet/60"
        >
          <span className={`size-1.5 rounded-full transition-[background-color,transform] ${i === current ? 'scale-125 bg-fg' : 'bg-wash/25'}`} />
        </button>
      ))}
    </div>
  );
}

function Column({ group, ids, manual, over, hint, onCreate, children }: {
  group: ViewGroup; ids: string[]; manual: boolean; over: boolean; hint: DropHint | null; onCreate?(defaults: NewIssueDefaults): void; children: ReactNode;
}) {
  const data: DragData = { kind: 'column', groupKey: group.key };
  const { setNodeRef } = useDroppable({ id: columnId(group.key), data });
  const defaults = defaultsFor(group);
  return (
    <div
      ref={setNodeRef}
      className={`flex w-full shrink-0 snap-start snap-always flex-col md:w-72 md:snap-normal rounded-panel border transition-colors ${over ? 'border-violet/40 bg-violet/[0.05]' : 'border-transparent bg-wash/[0.02]'}`}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 px-3 text-sm font-semibold">
        <span className="size-2.5 shrink-0 rounded-full" style={{ background: group.color ?? 'var(--color-faint)' }} aria-hidden="true" />
        <span className="truncate">
          {group.label}
        </span>
        <span className="font-normal text-faint tabular">{group.issues.length}</span>
        {defaults && onCreate && (
          <button
            type="button"
            aria-label={`New issue in ${group.label}`}
            onClick={() => onCreate(defaults)}
            className="ml-auto grid size-6 place-items-center rounded-md text-faint outline-none transition hover:bg-wash/10 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 1.5v9M1.5 6h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {hint && (
          <div className="sticky top-0 z-10 pb-2">
            <DropHintView text={hint.text} />
          </div>
        )}
        <SortableContext id={group.key} items={ids} strategy={manual ? verticalListSortingStrategy : noSorting}>
          <div role="list" aria-label={group.label} className="flex min-h-24 flex-col gap-2">
            {children}
          </div>
        </SortableContext>
      </div>
    </div>
  );
}

/**
 * The board layout: one column per group (empty ones too, as drop targets), cards in display order. Drag a card to
 * another column to set its status, priority, type or milestone (with a selection, the whole selection); drag within a column to
 * reorder in manual order. Keyboard focus moves card to card in the flat order, column by column.
 */
export function IssueBoard({ groups, project, projects, labels, chips, focusedId, focusRequest, selected, orderBy, onCardClick, onCreate }: {
  /** The project in view; null for a workspace-wide view, whose cards then carry their project's chip. */
  groups: ViewGroup[]; project: ProjectRow | null; projects: ReadonlyMap<string, ProjectRow>; labels: ReadonlyMap<string, LabelRow>; chips: RowChips;
  focusedId: string | null; focusRequest: number; selected: Set<string>; orderBy: OrderBy;
  onCardClick(id: string, e: MouseEvent): void;
  onCreate?(defaults: NewIssueDefaults): void;
}) {
  const boardRef = useRef<HTMLDivElement>(null);
  const groupIds = useMemo(() => new Map(groups.map((g) => [g.key, g.issues.map((i) => i.id)])), [groups]);
  const issueById = useMemo(() => new Map(groups.flatMap((g) => g.issues.map((i) => [i.id, i] as const))), [groups]);
  const projectOf = (i: IssueRow) => project ?? projects.get(i.projectId);
  const idText = (i: IssueRow) => formatIssueId(projectOf(i)?.key ?? '?', i.number);
  const chipFor = (i: IssueRow) => (project ? undefined : projectOf(i));
  const nameOf = (id: string) => {
    const i = issueById.get(id);
    return i ? `${idText(i)} ${i.title}` : 'issue';
  };
  // Below md the board snaps column by column, and drag is off: an auto-scrolling drag fights the snap, and on a phone
  // status changes go through the issue page's action bar instead.
  const desktop = useIsDesktop();
  const drag = useIssueDrag({ groups, orderBy, selected, nameOf, enabled: desktop });

  const focusedCard = () => boardRef.current?.querySelector<HTMLElement>('[role="listitem"][data-focused="true"]') ?? null;
  const focusedGroup = groups.find((g) => g.issues.some((i) => i.id === focusedId))?.key;

  // Whether the focused card holds DOM focus. Popups opened from it (pickers, menus) don't count as leaving.
  const cardOwnsFocus = useRef(false);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.matches('[role="listitem"][data-focused="true"]')) cardOwnsFocus.current = true;
      else if (!t.closest('[data-radix-popper-content-wrapper], [role="dialog"], [role="menu"]')) cardOwnsFocus.current = false;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  // Keep the focused card in view as focus moves, or as the card moves to another column. A card that changes column
  // remounts and drops DOM focus to <body>; give it back, but only if the card had it (never steal from an input).
  useEffect(() => {
    const card = focusedCard();
    if (!card) return;
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const a = document.activeElement;
    if (cardOwnsFocus.current && (!a || a === document.body)) card.focus({ preventScroll: true });
  }, [focusedId, focusedGroup]); // eslint-disable-line react-hooks/exhaustive-deps
  // A keyboard move (j/k) also moves DOM focus, so Enter and Space act on the card.
  useEffect(() => {
    if (focusRequest > 0) focusedCard()?.focus({ preventScroll: true });
  }, [focusRequest]);

  const active = drag.activeId ? issueById.get(drag.activeId) : undefined;
  const carrying = active && selected.has(active.id) && selected.size > 1 ? selected.size : 1;

  return (
    <DndContext {...drag.context} collisionDetection={collision}>
      <div className="flex h-full flex-col">
        {/* On a phone each column is a screen wide, and the board scrolls sideways, snapping column by column. */}
        <div
          ref={boardRef}
          role="region"
          aria-label="Board"
          className="flex min-h-0 flex-1 snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto p-4 pb-6 md:snap-proximity md:scroll-px-6 md:px-6 md:pb-24"
        >
          {groups.map((g) => (
            <Column
              key={g.key}
              group={g}
              ids={groupIds.get(g.key) ?? []}
              manual={orderBy === 'manual'}
              over={drag.activeId !== null && drag.overGroupKey === g.key}
              hint={drag.hint?.groupKey === g.key ? drag.hint : null}
              onCreate={onCreate}
            >
              {g.issues.map((issue) => (
                <IssueCard
                  key={issue.id}
                  issue={issue}
                  idText={idText(issue)}
                  project={chipFor(issue)}
                  groupKey={g.key}
                  focused={issue.id === focusedId}
                  selected={selected.has(issue.id)}
                  labels={labels}
                  parentText={chips.parents.get(issue.id)}
                  subIssues={chips.progress.get(issue.id)}
                  blocked={chips.blocked.get(issue.id)}
                  onClick={onCardClick}
                />
              ))}
            </Column>
          ))}
        </div>
        {!desktop && groups.length > 1 && <ColumnDots board={boardRef} groups={groups} />}
      </div>
      {createPortal(
        <DragOverlay dropAnimation={drag.dropAnimation}>
          {active && (
            <IssueCardOverlay
              issue={active}
              idText={idText(active)}
              project={chipFor(active)}
              labels={labels}
              count={carrying}
              parentText={chips.parents.get(active.id)}
              subIssues={chips.progress.get(active.id)}
              blocked={chips.blocked.get(active.id)}
            />
          )}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}
