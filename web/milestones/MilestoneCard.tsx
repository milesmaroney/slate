import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Link } from '@tanstack/react-router';
import { memo, useRef } from 'react';
import type { Measure } from '../../shared/insights/burndown';
import type { MilestoneProgress } from '../../shared/queries';
import type { MilestoneRow } from '../../shared/schema';
import { MiniBurndown } from '../charts';
import { ForecastBadge } from '../insights/ForecastBadge';
import { useMilestoneInsights } from '../insights/hooks';
import { GripIcon } from '../issues/collection/IssueRowView';
import { MilestoneIcon } from '../issues/pickers/icons';
import { localDate } from '../issues/pickers/options';
import { Menu } from '../ui/primitives';
import { dateRange, dueText, longDate } from './dates';
import { ProgressRing, isComplete, progressCounts } from './ProgressRing';

export function DotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      {[3, 7, 11].map((x) => (
        <circle key={x} cx={x} cy="7" r="1.2" fill="currentColor" />
      ))}
    </svg>
  );
}

function CalendarIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round">
      <rect x="1.5" y="2.25" width="9" height="8.25" rx="1.75" />
      <path d="M1.5 5h9M4 1v2.25M8 1v2.25" />
    </svg>
  );
}

const iconButton =
  'relative z-10 grid size-7 shrink-0 place-items-center rounded-md text-faint outline-none transition hover:bg-wash/[0.07] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 data-[state=open]:bg-wash/[0.07] data-[state=open]:text-fg';

/** Past its target date with issues still open: the date reads amber. */
export const isOverdue = (m: MilestoneRow, p: MilestoneProgress, today = localDate(new Date())) =>
  m.targetDate !== null && m.targetDate < today && p.open > 0;

/**
 * Where the milestone stands against its target: "Complete", "Due in 12 days", "Overdue by 3 days" (amber: issues
 * still open), or, with nothing open to be late, "Target date passed". Null without a target date.
 */
export function dueLine(m: MilestoneRow, p: MilestoneProgress, today = localDate(new Date())): { text: string; tone: string } | null {
  if (isComplete(p)) return { text: 'Complete', tone: 'text-mint' };
  const due = dueText(m.targetDate, today);
  if (!due) return null;
  if (isOverdue(m, p, today)) return { text: due, tone: 'text-amber' };
  if (m.targetDate! < today) return { text: 'Target date passed', tone: 'text-faint' };
  return { text: due, tone: 'text-muted' };
}

/**
 * One milestone on the Milestones tab: name (the whole card opens the milestone page), dates, the progress ring and
 * counts, and a mini burndown with the forecast badge. The grip reorders (mouse, touch or keyboard); the menu
 * has Edit and Delete.
 */
export const MilestoneCard = memo(function MilestoneCard({ milestone, progress, slug, projectKey, measure, onEdit, onDelete }: {
  milestone: MilestoneRow; progress: MilestoneProgress; slug: string; projectKey: string; measure: Measure; onEdit(m: MilestoneRow): void; onDelete(m: MilestoneRow): void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: milestone.id });
  // A menu item opens its dialog once the menu has handed focus back to the trigger, so the dialog returns focus there.
  const pending = useRef<'edit' | 'delete' | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const nameId = `milestone-${milestone.id}`;
  // The forecast reads today's state and row timestamps, so its badge shows at once; the sparkline rewinds history,
  // so it waits until the history has caught up with the replica (FM-84).
  const insight = useMilestoneInsights(milestone, measure);
  const overdue = isOverdue(milestone, progress);
  const state = dueLine(milestone, progress) ?? { text: 'No target date', tone: 'text-faint' };
  return (
    <article
      ref={setNodeRef}
      aria-labelledby={nameId}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`glass group relative flex flex-col gap-4 p-4 transition-[border-color,background-color,box-shadow] hover:border-wash/15 hover:bg-wash/[0.06] has-[a:focus-visible]:border-violet/50 ${
        isDragging ? 'z-20 border-violet/40! bg-raised! shadow-pop' : ''
      }`}
    >
      <header className="flex items-center gap-1.5">
        <button
          ref={setActivatorNodeRef}
          type="button"
          aria-label={`Reorder ${milestone.name}`}
          {...attributes}
          {...listeners}
          // In the card's left padding, so the flag lines up with the ring below whether or not the grip shows.
          className={`${iconButton} absolute! top-4 left-0 h-7 w-4! cursor-grab touch-none rounded-sm opacity-100 active:cursor-grabbing md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100`}
        >
          <GripIcon />
        </button>
        <MilestoneIcon />
        <h3 id={nameId} className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight">
          {/* The link's ::before covers the card, so a click anywhere opens the milestone; the buttons sit above it. */}
          <Link
            to="/w/$slug/p/$key/m/$milestoneId"
            params={{ slug, key: projectKey, milestoneId: milestone.id }}
            className="outline-none before:absolute before:inset-0 before:rounded-panel"
          >
            {milestone.name}
          </Link>
        </h3>
        <Menu.Root>
          <Menu.Trigger asChild>
            <button ref={trigger} type="button" aria-label="Milestone actions" className={iconButton}>
              <DotsIcon />
            </button>
          </Menu.Trigger>
          <Menu.Content
            align="end"
            onCloseAutoFocus={(e) => {
              const next = pending.current;
              if (!next) return;
              pending.current = null;
              e.preventDefault();
              trigger.current?.focus();
              if (next === 'edit') onEdit(milestone);
              else onDelete(milestone);
            }}
          >
            <Menu.Item onSelect={() => (pending.current = 'edit')}>Edit</Menu.Item>
            <Menu.Separator />
            <Menu.Item onSelect={() => (pending.current = 'delete')} className="data-[highlighted]:text-rose">
              Delete
            </Menu.Item>
          </Menu.Content>
        </Menu.Root>
      </header>

      <div className="flex items-center gap-4">
        <ProgressRing progress={progress} label={`${milestone.name} progress`} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="text-sm text-muted tabular" title={progress.total === 0 ? 'Press M on an issue to add it' : undefined}>
            {progressCounts(progress)}
          </p>
          <p
            className={`flex items-center gap-1.5 text-xs tabular ${overdue ? 'text-amber' : milestone.startDate || milestone.targetDate ? 'text-muted' : 'text-faint'}`}
            title={milestone.targetDate ? `Target ${longDate(milestone.targetDate)}${overdue ? ' (overdue)' : ''}` : undefined}
          >
            <CalendarIcon />
            {dateRange(milestone.startDate, milestone.targetDate)}
          </p>
        </div>
      </div>

      <footer className="flex items-center gap-3 border-t border-line pt-3">
        <p className={`shrink-0 text-xs font-medium tabular ${state.tone}`}>{state.text}</p>
        <div data-slot="burndown" aria-hidden="true" className="h-8 min-w-0 flex-1">
          {insight.complete && <MiniBurndown burndown={insight.burndown} />}
        </div>
        {/* Complete reads in the due line; an empty milestone's counts already say "No issues" (FM-85). */}
        {insight.forecast.status !== 'complete' && insight.forecast.reason !== 'empty' && <ForecastBadge forecast={insight.forecast} />}
      </footer>
    </article>
  );
});
