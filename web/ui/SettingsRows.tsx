import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { TrashIcon } from '../app/icons';
import { GripIcon } from '../issues/collection/IssueRowView';
import { usePopupGuard } from '../shortcuts/useShortcut';
import { EditableText } from './EditableText';
import { Field, ghostButtonClass, inputClass } from './classes';
import { Dialog, Tooltip } from './primitives';
import { messageOf, toast } from './toast';

export const issuesWord = (n: number) => (n === 1 ? '1 issue' : `${n} issues`);

/** Runs a mutation; returns why it was refused (for an inline error), or null. */
export function attempt(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return messageOf(e);
  }
}

/** Runs a mutation; a refusal becomes a toast and `false` (so an inline field reverts). */
export function attemptOrToast(fn: () => void): boolean {
  const problem = attempt(fn);
  if (problem) toast(problem);
  return !problem;
}

/**
 * A settings card: a heading, an optional line under it, and its body. Named by its heading (a landmark region).
 * With an `id` it is a jump target for a section nav: focusable from script, and clear of a sticky bar above it.
 */
export function SettingsSection({ id, title, description, children, tone }: { id?: string; title: string; description?: ReactNode; children: ReactNode; tone?: 'danger' }) {
  const headingId = useId();
  return (
    <section
      id={id}
      tabIndex={id ? -1 : undefined}
      aria-labelledby={headingId}
      className={`glass scroll-mt-20 p-4 outline-none md:scroll-mt-6 md:p-5 ${tone === 'danger' ? 'border-rose/25!' : ''}`}
    >
      <h2 id={headingId} className={`text-[15px] font-semibold tracking-tight ${tone === 'danger' ? 'text-rose' : ''}`}>
        {title}
      </h2>
      {description && <p className="mt-1 text-sm leading-relaxed text-pretty text-muted">{description}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

// Rows wrap on a phone: the count and the row's buttons drop under the name rather than squeezing it.
export const rowClass = 'group/row flex min-h-11 flex-wrap items-center gap-x-1 rounded-lg pr-1 transition-colors hover:bg-wash/[0.03] md:min-h-9';
export const iconButtonClass =
  'grid size-9 shrink-0 place-items-center rounded-md text-faint outline-none transition hover:bg-wash/[0.07] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 md:size-7';
const nameInputClass =
  'min-w-32 flex-1 rounded-md border border-transparent bg-transparent px-2 py-1 text-base text-fg outline-none transition-colors md:text-sm hover:border-line focus:border-violet/60 focus:bg-wash/5 focus:ring-2 focus:ring-violet/25';

/** An inline name: saves on Enter or blur, Escape reverts. `onCommit` returns false (after toasting why) to revert. */
export function NameField({ name, label, onCommit }: { name: string; label: string; onCommit(next: string): boolean }) {
  return (
    <EditableText
      label={label}
      value={name}
      className={nameInputClass}
      onCommit={(next) => {
        const trimmed = next.trim();
        if (trimmed === '' || trimmed === name) return false;
        return onCommit(trimmed);
      }}
    />
  );
}

/** The end of a row (count, selects, delete): right-aligned, and the part that wraps to its own line on a phone. */
export function RowEnd({ children }: { children: ReactNode }) {
  return <div className="ml-auto flex shrink-0 items-center gap-1">{children}</div>;
}

export function UsageCount({ count }: { count: number }) {
  return <span className={`shrink-0 px-1.5 text-xs tabular ${count ? 'text-muted' : 'text-faint'}`}>{issuesWord(count)}</span>;
}

/**
 * Delete, or, with a `reason`, a delete that can't happen: it stays focusable (`aria-disabled`) so the reason is
 * reachable as its description and tooltip.
 */
export function DeleteButton({ name, reason, onClick }: { name: string; reason?: string | null; onClick(): void }) {
  const reasonId = useId();
  return (
    <>
      <Tooltip label={reason ?? 'Delete'}>
        <button
          type="button"
          aria-label={`Delete ${name}`}
          aria-disabled={reason ? true : undefined}
          aria-describedby={reason ? reasonId : undefined}
          onClick={reason ? undefined : onClick}
          className={`${iconButtonClass} ${reason ? 'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-faint' : 'hover:text-rose'}`}
        >
          <TrashIcon className="size-3.5" />
        </button>
      </Tooltip>
      {reason && (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </>
  );
}

/**
 * "+ Add status": a button that turns into a name field. Enter creates and keeps the field open for the next one;
 * Escape, or leaving it empty, closes it. `onCreate` returns an error to show, or null.
 */
export function AddRow({ label, inputLabel, placeholder, onCreate, inset }: {
  label: string; inputLabel: string; placeholder: string; onCreate(name: string): string | null;
  /** Under a sortable list: line the "+" up with the rows' first control, past the grip column. */
  inset?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const close = () => {
    setOpen(false);
    setName('');
    setError(null);
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!name.trim()) return close();
    const problem = onCreate(name.trim());
    setError(problem);
    if (!problem) setName('');
  };
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`flex min-h-11 w-full items-center gap-2 rounded-lg pr-2.5 ${inset ? 'pl-[34px] md:pl-[30px]' : 'pl-2.5'} text-sm text-faint outline-none transition-colors hover:bg-wash/[0.03] hover:text-muted focus-visible:ring-2 focus-visible:ring-violet/60 md:min-h-8 md:text-[13px]`}
      >
        <span aria-hidden className="grid size-4 place-items-center text-base leading-none">
          +
        </span>
        {label}
      </button>
    );
  }
  return (
    <form onSubmit={submit} className={`py-1 pr-1 ${inset ? 'pl-6' : 'pl-1'}`}>
      <input
        autoFocus
        aria-label={inputLabel}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        placeholder={placeholder}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
        onBlur={() => {
          if (!name.trim()) close();
        }}
        className={`${inputClass} py-1.5`}
      />
      {error && (
        <p id={errorId} role="alert" className="mt-1.5 px-1 text-xs text-rose">
          {error}
        </p>
      )}
    </form>
  );
}

/** A vertical list whose rows reorder by their grips (mouse, touch or keyboard). `onMove` gets the old and new index. */
export function SortableRows({ label, ids, nameOf, onMove, children }: { label: string; ids: string[]; nameOf(id: string): string; onMove(from: number, to: number): void; children: ReactNode }) {
  const [dragging, setDragging] = useState(false);
  usePopupGuard(dragging);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const name = (id: string | number) => nameOf(String(id));
  const position = (id: string | number) => `position ${ids.indexOf(String(id)) + 1} of ${ids.length}`;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${name(active.id)}.`,
    onDragOver: ({ active, over }) => (over ? `${name(active.id)} is at ${position(over.id)}.` : `${name(active.id)} is not over a position.`),
    onDragEnd: ({ active, over }) => (over ? `Dropped ${name(active.id)} at ${position(over.id)}.` : `Dropped ${name(active.id)}.`),
    onDragCancel: ({ active }) => `Moving ${name(active.id)} was cancelled.`,
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setDragging(false);
    if (!over || active.id === over.id) return;
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from >= 0 && to >= 0) onMove(from, to);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{ announcements }}
      onDragStart={() => setDragging(true)}
      onDragCancel={() => setDragging(false)}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul aria-label={label} className="flex flex-col gap-px">
          {children}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

/** One row of a `SortableRows` list: the grip, then the row's controls. Moves only vertically. */
export function SortableRow({ id, name, children }: { id: string; name: string; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: transform ? CSS.Translate.toString({ ...transform, x: 0 }) : undefined, transition }}
      className={`${rowClass} relative ${isDragging ? 'z-10 bg-raised! shadow-pop ring-1 ring-violet/40' : ''}`}
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        aria-label={`Reorder ${name}`}
        {...attributes}
        {...listeners}
        className="grid h-9 w-5 shrink-0 cursor-grab touch-none place-items-center rounded-sm text-faint outline-none transition hover:text-muted focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-violet/60 active:cursor-grabbing md:h-7 md:opacity-0 md:group-hover/row:opacity-100"
      >
        <GripIcon />
      </button>
      {children}
    </li>
  );
}

/** `[a, b, c]` with the item at `from` moved to `to`, and the moved item's new neighbours. */
export function moveNeighbours(ids: string[], from: number, to: number): { beforeId: string | null; afterId: string | null } {
  const next = [...ids];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return { beforeId: next[to - 1] ?? null, afterId: next[to + 1] ?? null };
}

export const dangerButtonClass = 'rounded-lg bg-rose/90 px-3.5 py-2 text-sm font-semibold text-ink transition hover:bg-rose disabled:opacity-50';

/** Issues per status or type: live ones, and trashed ones (which move too, so a restored issue isn't left dangling). */
export interface Usage {
  live: number;
  trashed: number;
}

/** Usage per id from `(issue) => id`. */
export function usageBy<I extends { deletedAt: number | null }>(issues: I[], key: (issue: I) => string): Map<string, Usage> {
  const m = new Map<string, Usage>();
  for (const i of issues) {
    const k = key(i);
    const u = m.get(k) ?? { live: 0, trashed: 0 };
    if (i.deletedAt === null) u.live++;
    else u.trashed++;
    m.set(k, u);
  }
  return m;
}

export const NO_USAGE: Usage = { live: 0, trashed: 0 };

/** "Move 3 issues to…", "Move 3 issues and 1 in Trash to…", "Move 2 issues in Trash to…". */
export function moveLabel({ live, trashed }: Usage): string {
  if (live === 0) return `Move ${issuesWord(trashed)} in Trash to…`;
  return trashed ? `Move ${issuesWord(live)} and ${trashed} in Trash to…` : `Move ${issuesWord(live)} to…`;
}

/**
 * Confirms deleting a status or an issue type whose issues must go somewhere: "Move N issues to…" with a select of the
 * others (trashed issues included). With no issues to move, it only confirms (the target still goes to the mutator, which requires one).
 */
export function MoveIssuesDialog({ title, name, usage, options, defaultId, confirmLabel, onConfirm, onClose }: {
  title: string; name: string; usage: Usage; options: { id: string; label: string; group?: string }[]; defaultId: string;
  confirmLabel: string; onConfirm(targetId: string): string | null; onClose(): void;
}) {
  const [target, setTarget] = useState(defaultId);
  const [error, setError] = useState<string | null>(null);
  const groups = [...new Set(options.map((o) => o.group ?? ''))];
  // Trashed issues move too, so they also need the picker: restoring one must land in a live status or type.
  const inUse = usage.live + usage.trashed > 0;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = onConfirm(target);
    if (problem) setError(problem);
    else onClose();
  };
  const option = (o: { id: string; label: string }) => (
    <option key={o.id} value={o.id}>
      {o.label}
    </option>
  );
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={submit}>
        <p className="mb-4 text-sm leading-relaxed text-muted">
          <span className="font-medium text-fg">{name}</span> will be deleted.{inUse ? '' : ' No issues use it.'}
        </p>
        {inUse && (
          <Field label={moveLabel(usage)}>
            <select className={`${inputClass}`} value={target} onChange={(e) => setTarget(e.target.value)} autoFocus>
              {groups.map((g) =>
                g ? (
                  <optgroup key={g} label={g}>
                    {options.filter((o) => o.group === g).map(option)}
                  </optgroup>
                ) : (
                  options.filter((o) => !o.group).map(option)
                ),
              )}
            </select>
          </Field>
        )}
        {error && (
          <p role="alert" className="mb-3 text-sm text-rose">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={dangerButtonClass}>
            {confirmLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
