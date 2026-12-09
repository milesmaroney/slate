import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Link } from '@tanstack/react-router';
import { memo, useCallback, type MouseEvent } from 'react';
import { useRemoteEdit } from '../../sync/react';
import { PRIORITY_LABELS, type IssueRow, type LabelRow, type ProjectRow, type StatusRow } from '../../../shared/schema';
import { PriorityIcon, StatusIcon } from '../pickers/icons';
import type { PickerKind } from '../pickers/target';
import type { DragData } from './dnd';
import { LabelChips } from './LabelChips';

/** Stable callbacks shared by every row, so a row re-renders only when its own data changes. */
export interface RowActions {
  click(id: string, e: MouseEvent): void;
  picker(kind: PickerKind, id: string, anchor: HTMLElement): void;
}

const modified = (e: MouseEvent) => e.shiftKey || e.metaKey || e.ctrlKey;

function shortDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Six-dot grip shared by the list's handle and the board card's keyboard handle. */
export function GripIcon() {
  return (
    <svg width="8" height="12" viewBox="0 0 8 12" aria-hidden="true">
      {[2, 6, 10].flatMap((y) => [2, 6].map((x) => <circle key={`${x}${y}`} cx={x} cy={y} r="1.1" fill="currentColor" />))}
    </svg>
  );
}

/** Nested squares: an issue with sub-issues. */
export function SubIssuesIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="1" y="1" width="7" height="7" rx="1.5" />
      <rect x="4" y="4" width="7" height="7" rx="1.5" className="fill-ink-2" />
    </svg>
  );
}

/** "1/2" (done/total, from `subIssueProgress`) as a chip; the accessible name spells it out. */
export function SubIssuesChip({ progress, className = '' }: { progress: string; className?: string }) {
  const [done, total] = progress.split('/');
  const label = `Sub-issues: ${done} of ${total} done`;
  return (
    <span role="img" aria-label={label} title={label} className={`tabular flex items-center gap-1 rounded-md border border-line px-1.5 py-px ${className}`}>
      <SubIssuesIcon />
      {progress}
    </span>
  );
}

/** Rose "Blocked": an open issue blocks this one. The accessible name and tooltip list the blockers. */
export function BlockedChip({ by, className = '' }: { by: string; className?: string }) {
  const label = `Blocked by ${by}`;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-rose/35 bg-rose/10 px-1.5 py-px text-xs font-medium text-rose ${className}`}
    >
      <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
        <circle cx="5" cy="5" r="3.75" />
        <path d="M2.4 7.6l5.2-5.2" />
      </svg>
      Blocked
    </span>
  );
}

/**
 * The issue's project, on rows and cards of a workspace-wide view (issues from several projects): its colour and name.
 * The ID beside it already carries the key.
 */
export function ProjectChip({ project, className = '' }: { project: Pick<ProjectRow, 'name' | 'color'>; className?: string }) {
  return (
    <span
      data-project-chip
      title={project.name}
      className={`inline-flex max-w-32 shrink-0 items-center gap-1.5 rounded-md border border-line bg-wash/[0.03] px-1.5 py-px text-xs text-muted ${className}`}
    >
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: project.color, boxShadow: `0 0 6px ${project.color}` }} />
      <span className="truncate">{project.name}</span>
    </span>
  );
}

const iconButton = 'grid size-5 place-items-center rounded-md outline-none transition hover:bg-wash/10 focus-visible:ring-2 focus-visible:ring-violet/60';

export const IssueRowView = memo(function IssueRowView({
  issue, idText, slug, issueRef, status, groupKey, groupLabel, canDrag, focused, selected, labels, today, index, start, measure, actions, parentText, subIssues, blocked, project,
}: {
  issue: IssueRow; idText: string; slug: string; issueRef: string; status: StatusRow | undefined; groupKey: string; groupLabel: string;
  /** A workspace-wide view's rows name their project with a chip. */
  project?: ProjectRow;
  /** The live parent's ID ("SLATE-1"), shown faintly before the title. */
  parentText?: string;
  /** "done/total" when the issue has sub-issues. */
  subIssues?: string;
  /** The open blockers' IDs when the issue is blocked ("SLATE-1, SLATE-3"). */
  blocked?: string;
  /** Shows the drag handle; off where a drop could not mean anything (label grouping, or no grouping out of manual order). */
  canDrag: boolean;
  focused: boolean; selected: boolean; labels: ReadonlyMap<string, LabelRow>; today: string;
  index: number; start: number; measure(el: Element | null): void; actions: RowActions;
}) {
  const done = status?.category === 'completed' || status?.category === 'canceled';
  const overdue = issue.dueDate !== null && issue.dueDate < today && !done;
  const data: DragData = { kind: 'card', groupKey };
  const glow = useRemoteEdit(issue.id);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: issue.id, data, disabled: !canDrag });
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      setNodeRef(el);
      measure(el);
    },
    [setNodeRef, measure],
  );
  return (
    <div
      role="row"
      aria-label={`${idText} ${issue.title}`}
      aria-selected={selected}
      aria-rowindex={index + 1}
      // Lets a popover restore focus to this issue's row after the row remounts (it moved to another group).
      data-focus-key={issue.id}
      data-focused={focused ? 'true' : undefined}
      data-group={groupLabel}
      data-index={index}
      tabIndex={-1}
      ref={ref}
      // Positioned by `top`, not a transform: dnd-kit measures rows without their transform, and the transform is its
      // own (rows making room during a drag).
      style={{ top: start, transform: CSS.Translate.toString(transform), transition }}
      // Shift-click would otherwise select page text between the anchor and this row.
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => actions.click(issue.id, e)}
      className={`group/row absolute left-0 grid w-full ${isDragging ? 'opacity-40' : ''} ${glow ? 'animate-glow' : ''} cursor-default outline-none grid-cols-[1rem_1fr_auto] items-center gap-3 border-b border-wash/[0.04] px-4 py-2 text-sm md:grid-cols-[1rem_5.5rem_1rem_1fr_auto] md:px-6 ${
        selected ? (focused ? 'bg-violet/[0.16]' : 'bg-violet/[0.1]') : focused ? 'bg-wash/[0.05]' : 'hover:bg-wash/[0.025]'
      } ${focused ? 'ring-1 ring-violet/40 ring-inset' : ''}`}
    >
      <span role="gridcell" className="grid place-items-center">
        {canDrag && (
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            aria-label="Drag to reorder"
            // On touch screens the grip stays faint until its row is focused, so it doesn't compete with the row's icons.
            className={`absolute top-1/2 left-0.5 grid h-6 w-3.5 -translate-y-1/2 cursor-grab touch-manipulation place-items-center rounded text-faint opacity-0 outline-none transition-opacity group-hover/row:opacity-100 hover:text-muted focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-violet/60 md:left-1.5 ${focused ? 'pointer-coarse:opacity-70' : 'pointer-coarse:opacity-25'}`}
          >
            <GripIcon />
          </button>
        )}
        <button
          type="button"
          aria-label={`Priority: ${PRIORITY_LABELS[issue.priority]}`}
          className={iconButton}
          onClick={(e) => {
            if (modified(e)) return;
            actions.picker('priority', issue.id, e.currentTarget);
          }}
        >
          <PriorityIcon priority={issue.priority} />
        </button>
      </span>
      <span role="gridcell" className="hidden truncate font-mono text-xs text-faint md:block">
        {idText}
      </span>
      <span role="gridcell" className="hidden place-items-center md:grid">
        {status && (
          <button
            type="button"
            aria-label={`Status: ${status.name}`}
            className={iconButton}
            onClick={(e) => {
              if (modified(e)) return;
              actions.picker('status', issue.id, e.currentTarget);
            }}
          >
            <StatusIcon category={status.category} color={status.color} />
          </button>
        )}
      </span>
      <span role="gridcell" className="flex min-w-0 items-baseline gap-1.5">
        {project && <ProjectChip project={project} className="self-center" />}
        {parentText && (
          <span className="shrink-0 font-mono text-xs text-faint" title={`Sub-issue of ${parentText}`}>
            {parentText} <span aria-hidden="true">›</span>
          </span>
        )}
        <Link
          to="/w/$slug/i/$ref"
          params={{ slug, ref: issueRef }}
          // With a modifier the click selects (handled by the row); it must not navigate or open a new tab.
          onClick={(e) => {
            if (modified(e)) e.preventDefault();
          }}
          className={`block min-w-0 rounded-sm break-words outline-none focus-visible:ring-2 focus-visible:ring-violet/60 md:truncate ${done ? 'text-muted' : 'text-fg'}`}
        >
          {issue.title}
        </Link>
        {blocked && <BlockedChip by={blocked} className="self-center" />}
      </span>
      <span role="gridcell" className="flex items-center justify-end gap-2.5 text-xs text-muted">
        {subIssues && <SubIssuesChip progress={subIssues} />}
        <span className="hidden sm:flex">
          <LabelChips ids={issue.labelIds} labels={labels} />
        </span>
        {issue.estimate !== null && (
          <span className="tabular rounded-md border border-line px-1.5 py-px" title="Estimate">
            {issue.estimate}
          </span>
        )}
        {issue.dueDate !== null && (
          <time dateTime={issue.dueDate} className={`tabular whitespace-nowrap ${overdue ? 'text-rose' : ''}`} title={overdue ? 'Overdue' : 'Due'}>
            {shortDate(issue.dueDate)}
          </time>
        )}
      </span>
    </div>
  );
});
