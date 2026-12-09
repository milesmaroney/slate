import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { memo, type KeyboardEventHandler, type MouseEvent, type ReactNode } from 'react';
import { useRemoteEdit } from '../../sync/react';
import type { IssueRow, LabelRow, ProjectRow } from '../../../shared/schema';
import { PriorityIcon } from '../pickers/icons';
import type { DragData } from './dnd';
import { LabelChips } from './LabelChips';
import { BlockedChip, GripIcon, ProjectChip, SubIssuesChip } from './IssueRowView';

/** A short inline note on why a drop did nothing ("Switch to manual order to reorder."). */
export function DropHintView({ text }: { text: string }) {
  return (
    <p role="status" className="popover pointer-events-none mx-auto w-max max-w-full animate-pop-in px-3 py-1.5 text-xs text-fg">
      {text}
    </p>
  );
}

/** Facts a card shows: its live parent's ID, "done/total" when it has sub-issues, its open blockers when blocked. */
export interface CardSubIssues {
  parentText?: string; subIssues?: string; blocked?: string;
  /** A workspace-wide view's cards name their project with a chip. */
  project?: ProjectRow;
}

/** The card's face: (parent ›) ID, title (two lines at most), then priority, labels, sub-issues and estimate. */
function CardFace({ issue, idText, labels, extra, parentText, subIssues, blocked, project }: { issue: IssueRow; idText: string; labels: ReadonlyMap<string, LabelRow>; extra?: ReactNode } & CardSubIssues) {
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        {project && <ProjectChip project={project} />}
        <span className="truncate font-mono text-xs text-faint">
          {parentText && (
            <span title={`Sub-issue of ${parentText}`}>
              {parentText} <span aria-hidden="true">›</span>{' '}
            </span>
          )}
          {idText}
        </span>
        {extra}
      </div>
      <p className="mt-1 line-clamp-2 text-sm break-words text-fg">{issue.title}</p>
      <div className="mt-2 flex min-w-0 items-center gap-2 text-xs text-muted">
        <PriorityIcon priority={issue.priority} />
        {blocked && <BlockedChip by={blocked} />}
        <LabelChips ids={issue.labelIds} labels={labels} max={2} />
        {subIssues && <SubIssuesChip progress={subIssues} className="ml-auto" />}
        {issue.estimate !== null && (
          <span className={`${subIssues ? '' : 'ml-auto'} tabular rounded-md border border-line px-1.5 py-px`} title="Estimate">
            {issue.estimate}
          </span>
        )}
      </div>
    </>
  );
}

const cardClass = 'rounded-[10px] border border-line bg-ink-2 px-3 py-2.5';

/**
 * The card lifted under the pointer while it is dragged. The tilt is on an inner element: dnd-kit measures the
 * overlay, and a rotated box is wider than the card, which made the card below count as "to the right" for arrow keys.
 */
export function IssueCardOverlay({ issue, idText, labels, count, ...sub }: { issue: IssueRow; idText: string; labels: ReadonlyMap<string, LabelRow>; count: number } & CardSubIssues) {
  return (
    <div aria-hidden="true" data-drag-overlay className="cursor-grabbing">
      <div className={`${cardClass} rotate-1 shadow-pop`}>
        <CardFace
          issue={issue}
          idText={idText}
          labels={labels}
          {...sub}
          extra={count > 1 && <span className="ml-auto rounded-full bg-violet px-1.5 text-xs font-semibold text-ink tabular">{count}</span>}
        />
      </div>
    </div>
  );
}

/**
 * A board card. Pointer drag works anywhere on the card (6 px, or a 200 ms press on touch); the keyboard drags from the
 * grip button, so Space and Enter on the focused card stay Peek and Open. Click opens; Shift/Cmd-click select.
 */
export const IssueCard = memo(function IssueCard({ issue, idText, groupKey, focused, selected, labels, onClick, parentText, subIssues, blocked, project }: {
  issue: IssueRow; idText: string; groupKey: string; focused: boolean; selected: boolean; labels: ReadonlyMap<string, LabelRow>;
  onClick(id: string, e: MouseEvent): void;
} & CardSubIssues) {
  const data: DragData = { kind: 'card', groupKey };
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: issue.id, data });
  const glow = useRemoteEdit(issue.id);
  const { onKeyDown, ...pointer } = listeners ?? {};
  return (
    <div
      ref={setNodeRef}
      role="listitem"
      aria-label={`${idText} ${issue.title}`}
      aria-selected={selected}
      data-focus-key={issue.id}
      data-focused={focused ? 'true' : undefined}
      tabIndex={-1}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...pointer}
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => onClick(issue.id, e)}
      className={`group/card relative cursor-pointer touch-manipulation select-none outline-none [-webkit-touch-callout:none] ${cardClass} ${
        isDragging ? 'opacity-40' : ''
      } ${glow ? 'animate-glow' : ''} ${selected ? 'border-violet/50 bg-violet/[0.12]' : 'hover:border-wash/15'} ${focused ? 'ring-1 ring-violet/50' : ''}`}
    >
      <CardFace
        issue={issue}
        idText={idText}
        labels={labels}
        parentText={parentText}
        subIssues={subIssues}
        blocked={blocked}
        project={project}
        extra={
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            onKeyDown={onKeyDown as KeyboardEventHandler | undefined}
            // The card itself handles pointer drags and clicks.
            onClick={(e) => e.stopPropagation()}
            aria-label="Drag to move"
            className="ml-auto grid h-5 w-4 place-items-center rounded text-faint opacity-0 outline-none group-hover/card:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-violet/60"
          >
            <GripIcon />
          </button>
        }
      />
    </div>
  );
});
