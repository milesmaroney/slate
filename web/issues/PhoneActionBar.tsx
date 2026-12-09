import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { PRIORITY_LABELS, type IssueRow, type ProjectRow } from '../../shared/schema';
import { useSync, useView } from '../sync/react';
import { Popover } from '../ui/primitives';
import { copyText, copyValues } from './copy';
import { openMoveIssue } from './MoveIssueDialog';
import { openParentPicker } from './pickers/IssuePicker';
import { PriorityIcon, StatusIcon } from './pickers/icons';
import { openPicker, type PickerKind } from './pickers/target';

const barButton =
  'flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg text-[11px] text-muted outline-none transition active:bg-wash/[0.06] focus-visible:ring-2 focus-visible:ring-violet/60 disabled:opacity-40';
const sheetRow =
  'flex min-h-11 w-full items-center rounded-lg px-3 text-left text-base text-muted outline-none transition active:bg-wash/[0.07] focus-visible:bg-wash/[0.07] focus-visible:text-fg disabled:opacity-40';

function TagIcon({ colors }: { colors: string[] }) {
  if (colors.length > 0) {
    return (
      <span className="flex h-3.5 items-center -space-x-1" aria-hidden="true">
        {colors.slice(0, 3).map((c, i) => (
          <span key={i} className="size-2.5 rounded-full ring-1 ring-ink" style={{ background: c }} />
        ))}
      </span>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
      <path d="M1.5 2.5v4l6 6 5-5-6-6h-4a1 1 0 0 0-1 1Z" />
      <circle cx="4.5" cy="4.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function DotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      {[3, 7, 11].map((x) => (
        <circle key={x} cx={x} cy="7" r="1.3" fill="currentColor" />
      ))}
    </svg>
  );
}

/**
 * The issue page's bar along the bottom of a phone screen (hidden from `md` up): Status, Priority and Labels open
 * their pickers, which are bottom sheets there; More is a sheet with the other properties and the issue actions
 * (the same pickers, Move dialog, copy values and delete flow as the desktop page). Its height is published as
 * `--bottom-bar`, so toasts sit above it; the page leaves room for it at the end.
 */
export function PhoneActionBar({ issue, project, trashed, onDelete, onRestore }: {
  issue: IssueRow; project: ProjectRow; trashed: boolean; onDelete(): void; onRestore(): void;
}) {
  const { client, replica, workspace } = useSync();
  const status = useView((s) => s.get('statuses', issue.statusId), [issue.statusId]);
  const labelColors = useView(
    (s) => issue.labelIds.map((id) => s.get('labels', id)).flatMap((l) => (l && l.deletedAt === null ? [l.color] : [])),
    [issue.labelIds],
  );
  const bar = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // An item that opens something else runs once the More sheet has closed and handed focus back to its button, so
  // the next sheet or dialog returns focus there too.
  const pending = useRef<(() => void) | null>(null);

  useEffect(() => {
    const el = bar.current;
    if (!el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty('--bottom-bar', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--bottom-bar');
    };
  }, []);

  const pick = (kind: PickerKind) => (e: MouseEvent<HTMLButtonElement>) => openPicker({ kind, issueIds: [issue.id], anchor: e.currentTarget });
  const later = (run: () => void) => () => {
    pending.current = run;
    setMoreOpen(false);
  };
  const values = copyValues(project, issue, workspace.slug);
  const copy = (text: string | null) => () => {
    setMoreOpen(false);
    if (text) void copyText(text);
  };
  const morePicker = (kind: PickerKind) => later(() => openPicker({ kind, issueIds: [issue.id], anchor: more.current }));

  const item = (label: string, onClick: () => void, opts: { disabled?: boolean; danger?: boolean } = {}): ReactNode => (
    <button key={label} type="button" disabled={opts.disabled} onClick={onClick} className={`${sheetRow} ${opts.danger ? 'text-rose' : ''}`}>
      {label}
    </button>
  );

  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label="Issue actions"
      className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-ink/90 px-2 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] backdrop-blur-md md:hidden"
    >
      <div className="grid grid-cols-4 gap-1">
        <button type="button" aria-label="Status" disabled={trashed} className={barButton} onClick={pick('status')}>
          {status ? <StatusIcon category={status.category} color={status.color} /> : <span className="size-3.5" />}
          <span aria-hidden="true" className="max-w-full truncate px-1">{status?.name ?? 'Status'}</span>
        </button>
        <button type="button" aria-label="Priority" disabled={trashed} className={barButton} onClick={pick('priority')}>
          <PriorityIcon priority={issue.priority} />
          <span aria-hidden="true">{issue.priority === 0 ? 'Priority' : PRIORITY_LABELS[issue.priority]}</span>
        </button>
        <button type="button" aria-label="Labels" disabled={trashed} className={barButton} onClick={pick('labels')}>
          <TagIcon colors={labelColors} />
          <span aria-hidden="true">Labels</span>
        </button>
        <Popover
          open={moreOpen}
          onOpenChange={setMoreOpen}
          label="More actions"
          onCloseAutoFocus={(e) => {
            const run = pending.current;
            if (!run) return;
            pending.current = null;
            e.preventDefault();
            more.current?.focus();
            run();
          }}
          trigger={
            <button ref={more} type="button" aria-label="More actions" className={barButton}>
              <DotsIcon />
              <span aria-hidden="true">More</span>
            </button>
          }
        >
          <div className="flex flex-col py-1">
            {item('Type', morePicker('type'), { disabled: trashed })}
            {item('Estimate', morePicker('estimate'), { disabled: trashed })}
            {item('Due date', morePicker('due'), { disabled: trashed })}
            {item('Assignee', morePicker('assignee'), { disabled: trashed })}
            {item('Milestone', morePicker('milestone'), { disabled: trashed })}
            {item('Parent', later(() => openParentPicker(replica.view, client, [issue.id], more.current)), { disabled: trashed })}
            <div className="mx-2 my-1 h-px bg-line" />
            {item('Move to project…', later(() => openMoveIssue(issue.id)), { disabled: trashed })}
            {item('Copy ID', copy(values.id), { disabled: values.id === null })}
            {item('Copy branch name', copy(values.branch), { disabled: values.branch === null })}
            {item('Copy link', copy(values.link))}
            <div className="mx-2 my-1 h-px bg-line" />
            {trashed ? item('Restore', later(onRestore)) : item('Delete', later(onDelete), { danger: true })}
          </div>
        </Popover>
      </div>
    </div>
  );
}
