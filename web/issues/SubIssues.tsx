import { Link } from '@tanstack/react-router';
import { useRef, useState, type KeyboardEvent } from 'react';
import { formatIssueId, newId } from '../../shared/ids';
import { childrenOf, issueRef, subIssueProgress } from '../../shared/queries';
import { PRIORITY_LABELS, type IssueRow, type StatusRow } from '../../shared/schema';
import { useSync, useView } from '../sync/react';
import { messageOf, toast } from '../ui/toast';
import { PriorityIcon, StatusIcon } from './pickers/icons';
import { openPicker } from './pickers/target';

/** Mint fill over a faint track, then "done/total". Canceled and trashed sub-issues are not counted. */
function Progress({ done, total }: { done: number; total: number }) {
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <span className="flex items-center gap-2">
      <span
        role="progressbar"
        aria-label="Sub-issue progress"
        aria-valuemin={0}
        aria-valuenow={done}
        aria-valuemax={total}
        aria-valuetext={`${done} of ${total} done`}
        className="h-1.5 w-20 overflow-hidden rounded-full bg-wash/[0.07]"
      >
        <span
          className="block h-full rounded-full bg-mint shadow-[0_0_8px_rgb(94_240_176/0.6)] transition-[width] duration-500 ease-out-quint"
          style={{ width: `${pct}%` }}
        />
      </span>
      <span className="tabular text-xs text-muted">
        {done}/{total}
      </span>
    </span>
  );
}

function PlusIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M5 1.5v7M1.5 5h7" />
    </svg>
  );
}

interface SubRow { issue: IssueRow; idText: string; ref: string; status: StatusRow | undefined }

/**
 * The issue's sub-issues, under the description: a header with progress, then one row per live sub-issue (status, ID,
 * title link, priority when set) in list order, newest first. Trashed sub-issues are hidden; canceled ones stay, struck through and faint. A
 * sub-issue in another project shows its own project's ID. On the page, "Add sub-issue" opens an inline input above the rows (where the new one appears): Enter
 * creates one in this issue's project with this issue's labels and keeps the input open; Escape closes it. The peek
 * is compact: no adding, but the links and status buttons work. `readOnly` (this issue is in the trash) disables both.
 */
export function SubIssues({ issue, mode, readOnly }: { issue: IssueRow; mode: 'page' | 'peek'; readOnly: boolean }) {
  const { client, replica, workspace } = useSync();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const addButton = useRef<HTMLButtonElement>(null);
  const { rows, progress } = useView(
    (s) => ({
      rows: childrenOf(s, issue.id).flatMap((child): SubRow[] => {
        const project = s.get('projects', child.projectId);
        if (!project) return [];
        return [{ issue: child, idText: formatIssueId(project.key, child.number), ref: issueRef(project, child), status: s.get('statuses', child.statusId) }];
      }),
      progress: subIssueProgress(s, issue.id),
    }),
    [issue.id],
  );
  const compact = mode === 'peek';
  const canAdd = !compact && !readOnly;
  if (rows.length === 0 && !canAdd) return null;
  const open = adding && canAdd;

  /** Escape hands focus back to "Add sub-issue"; a blur (focus went elsewhere) leaves it where it went. */
  const close = (refocus: boolean) => {
    setAdding(false);
    setDraft('');
    if (refocus) requestAnimationFrame(() => addButton.current?.focus());
  };
  const create = () => {
    const title = draft.trim();
    if (!title) return;
    try {
      const labelIds = issue.labelIds.filter((id) => replica.view.get('labels', id)?.deletedAt === null);
      client.mutate('issue.create', { id: newId(), projectId: issue.projectId, title, parentId: issue.id, labelIds });
      setDraft('');
    } catch (e) {
      toast(messageOf(e));
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      create();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };

  return (
    <section aria-label="Sub-issues" className={compact ? 'mt-5' : 'mt-6'}>
      <div className="mb-2 flex min-h-7 items-center gap-3">
        <h2 className="text-sm font-semibold text-muted">Sub-issues</h2>
        {rows.length > 0 && progress.total > 0 && <Progress done={progress.done} total={progress.total} />}
        {canAdd && !open && (
          <button
            ref={addButton}
            type="button"
            onClick={() => setAdding(true)}
            className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
          >
            <PlusIcon />
            Add sub-issue
          </button>
        )}
      </div>
      {(rows.length > 0 || open) && (
        <div className="glass overflow-hidden">
          {open && (
            <div className={`flex items-center gap-2.5 px-3 py-2 ${rows.length > 0 ? 'border-b border-wash/[0.04]' : ''}`}>
              <span className="grid size-5 shrink-0 place-items-center text-faint">
                <PlusIcon />
              </span>
              <input
                autoFocus
                aria-label="New sub-issue title"
                placeholder="Sub-issue title"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onKeyDown}
                onBlur={() => {
                  if (!draft.trim()) close(false);
                }}
                className="min-w-0 flex-1 bg-transparent py-0.5 text-base text-fg outline-none placeholder:text-faint md:text-sm"
              />
              <span className="hidden shrink-0 text-[11px] text-faint sm:inline">Enter to add · Esc to close</span>
            </div>
          )}
          {rows.length > 0 && (
            <ul className="divide-y divide-wash/[0.04]">
              {rows.map((r) => (
                <SubIssueRow key={r.issue.id} row={r} slug={workspace.slug} compact={compact} disabled={readOnly} />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function SubIssueRow({ row, slug, compact, disabled }: { row: SubRow; slug: string; compact: boolean; disabled: boolean }) {
  const { issue, idText, ref, status } = row;
  const canceled = status?.category === 'canceled';
  const done = status?.category === 'completed';
  return (
    <li className={`group/sub flex items-center gap-2.5 px-3 transition-colors hover:bg-wash/[0.03] ${compact ? 'py-1.5' : 'py-2'}`}>
      <button
        type="button"
        aria-label={`${idText} status: ${status?.name ?? 'Unknown'}`}
        title={status?.name}
        disabled={disabled || !status}
        onClick={(e) => openPicker({ kind: 'status', issueIds: [issue.id], anchor: e.currentTarget })}
        className="grid size-5 shrink-0 place-items-center rounded-md outline-none transition hover:bg-wash/10 focus-visible:ring-2 focus-visible:ring-violet/60 disabled:pointer-events-none"
      >
        {status && <StatusIcon category={status.category} color={status.color} />}
      </button>
      <span className={`shrink-0 font-mono text-xs ${canceled ? 'text-faint/70' : 'text-faint'}`}>{idText}</span>
      <Link
        to="/w/$slug/i/$ref"
        params={{ slug, ref }}
        className={`min-w-0 flex-1 truncate rounded-sm text-sm outline-none focus-visible:ring-2 focus-visible:ring-violet/60 ${
          canceled ? 'text-faint line-through decoration-faint/60' : done ? 'text-muted' : 'text-fg hover:text-wash'
        }`}
      >
        {issue.title}
      </Link>
      {/* No priority shows nothing: its "···" icon would read as an overflow menu here. */}
      {issue.priority > 0 && (
        <span role="img" aria-label={`Priority: ${PRIORITY_LABELS[issue.priority]}`} className={`grid size-5 shrink-0 place-items-center ${canceled ? 'opacity-50' : ''}`}>
          <PriorityIcon priority={issue.priority} />
        </span>
      )}
    </li>
  );
}
