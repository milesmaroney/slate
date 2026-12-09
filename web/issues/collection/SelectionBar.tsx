import type { Ref } from 'react';
import { Kbd } from '../../ui/primitives';
import type { PickerKind } from '../pickers/target';

const PICKERS: { kind: PickerKind; label: string }[] = [
  { kind: 'status', label: 'Status' },
  { kind: 'priority', label: 'Priority' },
  { kind: 'type', label: 'Type' },
  { kind: 'labels', label: 'Labels' },
  { kind: 'estimate', label: 'Estimate' },
  { kind: 'due', label: 'Due' },
  { kind: 'assignee', label: 'Assignee' },
  { kind: 'milestone', label: 'Milestone' },
];

const barButton = 'shrink-0 rounded-lg px-2.5 py-1.5 text-sm text-muted outline-none transition hover:bg-wash/[0.07] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60';

/** Floating bar for bulk edits while issues are selected. Every picker it opens targets the whole selection. */
export function SelectionBar({ count, onPicker, onDelete, onClear, ref }: {
  count: number; onPicker(kind: PickerKind, anchor: HTMLElement): void; onDelete(): void; onClear(): void; ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Selection"
      className="glass fixed bottom-4 left-1/2 z-40 flex max-w-[calc(100vw-1rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-full! bg-raised! px-2 py-1.5 shadow-pop animate-pop-in"
    >
      <span className="shrink-0 px-2.5 text-sm font-semibold text-fg tabular">{count} selected</span>
      <span className="mx-1 h-5 w-px shrink-0 bg-line" aria-hidden="true" />
      {PICKERS.map((p) => (
        <button key={p.kind} type="button" className={barButton} onClick={(e) => onPicker(p.kind, e.currentTarget)}>
          {p.label}
        </button>
      ))}
      <span className="mx-1 h-5 w-px shrink-0 bg-line" aria-hidden="true" />
      <button type="button" className={`${barButton} hover:text-rose`} onClick={onDelete}>
        Delete
      </button>
      <button type="button" className={`${barButton} flex items-center gap-1.5`} onClick={onClear}>
        Clear
        <span aria-hidden="true">
          <Kbd keys="Escape" />
        </span>
      </button>
    </div>
  );
}
