import { Link } from '@tanstack/react-router';
import type { MouseEvent, ReactNode } from 'react';
import { formatIssueId } from '../../shared/ids';
import { assigneeLabel } from '../../shared/members';
import { issueRef } from '../../shared/queries';
import { PRIORITY_LABELS, type IssueRow, type LabelRow } from '../../shared/schema';
import { useSync, useView } from '../sync/react';
import { openParentPicker } from './pickers/IssuePicker';
import { MilestoneIcon, PriorityIcon, StatusIcon, TypeIcon } from './pickers/icons';
import { openPicker, type PickerKind } from './pickers/target';
import { messageOf, toast } from '../ui/toast';

function longDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

interface Chip { kind: PickerKind; label: string; value: string; icon?: ReactNode; empty: boolean }

/**
 * The issue's properties as picker chips: a full-width column on the issue page, a wrapping row in the peek and on
 * phones. Each chip's accessible name is "<Label>: <value>". Disabled while the issue is in the trash.
 */
export function PropertiesColumn({ issue, disabled, layout }: { issue: IssueRow; disabled: boolean; layout: 'column' | 'row' }) {
  const { me } = useSync();
  const status = useView((s) => s.get('statuses', issue.statusId), [issue.statusId]);
  const type = useView((s) => s.get('issueTypes', issue.typeId), [issue.typeId]);
  // A deleted milestone has already been cleared from its issues; a stale id (mid-sync) reads as none.
  const milestone = useView((s) => {
    const m = issue.milestoneId ? s.get('milestones', issue.milestoneId) : undefined;
    return m && m.deletedAt === null ? m : undefined;
  }, [issue.milestoneId]);
  const labels = useView(
    (s) => issue.labelIds.map((id) => s.get('labels', id)).filter((l): l is LabelRow => !!l && l.deletedAt === null),
    [issue.labelIds],
  );

  const assignee = useView((s) => assigneeLabel(s, issue.assigneeId, me.user.id, issue.projectId), [issue.assigneeId, issue.projectId, me.user.id]);
  const chips: Chip[] = [
    { kind: 'status', label: 'Status', value: status?.name ?? 'Unknown', empty: false, icon: status && <StatusIcon category={status.category} color={status.color} /> },
    { kind: 'priority', label: 'Priority', value: PRIORITY_LABELS[issue.priority], empty: issue.priority === 0, icon: <PriorityIcon priority={issue.priority} /> },
    { kind: 'type', label: 'Type', value: type?.name ?? 'Unknown', empty: false, icon: type && <TypeIcon icon={type.icon} color={type.color} /> },
    {
      kind: 'labels',
      label: 'Labels',
      value: labels.length ? labels.map((l) => l.name).join(', ') : 'None',
      empty: labels.length === 0,
      icon: labels.length > 0 && (
        <span className="flex -space-x-1" aria-hidden="true">
          {labels.slice(0, 3).map((l) => (
            <span key={l.id} className="size-2 rounded-full ring-1 ring-ink" style={{ background: l.color }} />
          ))}
        </span>
      ),
    },
    { kind: 'milestone', label: 'Milestone', value: milestone?.name ?? 'None', empty: !milestone, icon: <MilestoneIcon empty={!milestone} /> },
    { kind: 'estimate', label: 'Estimate', value: issue.estimate === null ? 'None' : String(issue.estimate), empty: issue.estimate === null },
    { kind: 'due', label: 'Due date', value: issue.dueDate === null ? 'None' : longDate(issue.dueDate), empty: issue.dueDate === null },
    { kind: 'assignee', label: 'Assignee', value: assignee, empty: issue.assigneeId === null },
  ];

  const open = (kind: PickerKind) => (e: MouseEvent<HTMLButtonElement>) => openPicker({ kind, issueIds: [issue.id], anchor: e.currentTarget });
  const parent = <ParentChip issue={issue} disabled={disabled} layout={layout} />;

  if (layout === 'row') {
    return (
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Properties">
        {chips.map((c) => (
          <button
            key={c.kind}
            type="button"
            aria-label={`${c.label}: ${c.value}`}
            title={c.label}
            disabled={disabled}
            onClick={open(c.kind)}
            className="flex max-w-full items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-xs text-muted outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 disabled:pointer-events-none disabled:opacity-50"
          >
            {c.icon}
            <span className={`truncate ${c.empty ? 'text-faint' : 'text-fg'}`}>{c.empty ? `${c.label}: ${c.value}` : c.value}</span>
          </button>
        ))}
        {parent}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-0.5" role="group" aria-label="Properties">
      {chips.map((c) => (
        <button
          key={c.kind}
          type="button"
          aria-label={`${c.label}: ${c.value}`}
          disabled={disabled}
          onClick={open(c.kind)}
          className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm outline-none transition hover:bg-wash/5 focus-visible:ring-2 focus-visible:ring-violet/60 disabled:pointer-events-none disabled:opacity-50"
        >
          <span className="shrink-0 text-xs text-muted">{c.label}</span>
          <span className={`flex min-w-0 items-center gap-1.5 ${c.empty ? 'text-faint' : 'text-fg'}`}>
            {c.icon}
            <span className="truncate">{c.value}</span>
          </span>
        </button>
      ))}
      {parent}
    </div>
  );
}

function ClearIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M2 2l6 6M8 2l-6 6" />
    </svg>
  );
}

/** The parent of a visible sub-issue whose parent the viewer can't see (SLATE-93). */
export const HIDDEN_PARENT = "In a project you don't have access to";

/**
 * "Parent: SLATE-1" links to the parent and has a clear button; "Parent: None" opens the parent picker. A parent in
 * the trash still shows its own ID, struck through. A parent the replica doesn't hold reads as `HIDDEN_PARENT`.
 */
function ParentChip({ issue, disabled, layout }: { issue: IssueRow; disabled: boolean; layout: 'column' | 'row' }) {
  const { client, replica, workspace } = useSync();
  const parent = useView(
    (s) => {
      const row = issue.parentId ? s.get('issues', issue.parentId) : undefined;
      const project = row && s.get('projects', row.projectId);
      return row && project ? { id: formatIssueId(project.key, row.number), ref: issueRef(project, row), title: row.title, trashed: row.deletedAt !== null } : null;
    },
    [issue.parentId],
  );
  const pick = (e: MouseEvent<HTMLButtonElement>) => openParentPicker(replica.view, client, [issue.id], e.currentTarget);
  const clear = () => {
    try {
      client.mutate('issue.update', { id: issue.id, parentId: null });
    } catch (e) {
      toast(messageOf(e));
    }
  };
  const focusRing = 'outline-none focus-visible:ring-2 focus-visible:ring-violet/60';
  const clearButton = (
    <button
      type="button"
      aria-label="Clear parent"
      title="Clear parent"
      disabled={disabled}
      onClick={clear}
      className={`grid size-5 shrink-0 place-items-center rounded-md text-faint transition hover:bg-wash/10 hover:text-fg disabled:pointer-events-none disabled:opacity-40 ${focusRing}`}
    >
      <ClearIcon />
    </button>
  );

  // A parent the replica doesn't hold is in a project the viewer can't see (SLATE-93): no id, no title. Picking a
  // new parent replaces it, as clearing does.
  if (!parent && issue.parentId !== null) {
    const label = `Parent: ${HIDDEN_PARENT}`;
    return layout === 'row' ? (
      <span className="flex max-w-full items-center gap-1 rounded-lg border border-line py-0.5 pr-0.5 pl-2 text-xs text-muted">
        <button type="button" aria-label={label} title={HIDDEN_PARENT} disabled={disabled} onClick={pick} className={`flex min-w-0 items-center gap-1.5 rounded-md transition hover:text-fg disabled:pointer-events-none ${focusRing}`}>
          <span className="shrink-0 text-faint">Parent</span>
          <span className="truncate italic">{HIDDEN_PARENT}</span>
        </button>
        {clearButton}
      </span>
    ) : (
      <div className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-wash/5">
        <span className="shrink-0 text-xs text-muted">Parent</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <button type="button" aria-label={label} title={HIDDEN_PARENT} disabled={disabled} onClick={pick} className={`min-w-0 rounded-md text-right leading-snug text-pretty text-muted italic transition hover:text-fg disabled:pointer-events-none ${focusRing}`}>
            {HIDDEN_PARENT}
          </button>
          {clearButton}
        </span>
      </div>
    );
  }

  if (!parent) {
    return layout === 'row' ? (
      <button
        type="button"
        aria-label="Parent: None"
        title="Parent"
        disabled={disabled}
        onClick={pick}
        className={`flex items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-xs text-faint transition hover:bg-wash/5 hover:text-fg disabled:pointer-events-none disabled:opacity-50 ${focusRing}`}
      >
        Parent: None
      </button>
    ) : (
      <button
        type="button"
        aria-label="Parent: None"
        disabled={disabled}
        onClick={pick}
        className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition hover:bg-wash/5 disabled:pointer-events-none disabled:opacity-50 ${focusRing}`}
      >
        <span className="shrink-0 text-xs text-muted">Parent</span>
        <span className="text-faint">None</span>
      </button>
    );
  }

  const link = (
    <Link
      to="/w/$slug/i/$ref"
      params={{ slug: workspace.slug, ref: parent.ref }}
      aria-label={`Parent: ${parent.id}`}
      title={`${parent.id} ${parent.title}${parent.trashed ? ' (in the trash)' : ''}`}
      className={`flex min-w-0 items-center gap-1.5 rounded-md transition hover:text-fg ${focusRing} ${parent.trashed ? 'text-faint line-through' : 'text-fg'}`}
    >
      <span className="shrink-0 font-mono text-xs">{parent.id}</span>
      <span className={`truncate ${parent.trashed ? '' : 'text-muted'}`}>{parent.title}</span>
    </Link>
  );
  return layout === 'row' ? (
    <span className="flex max-w-full items-center gap-1 rounded-lg border border-line py-0.5 pr-0.5 pl-2 text-xs text-muted">
      <span className="shrink-0 text-faint">Parent</span>
      {link}
      {clearButton}
    </span>
  ) : (
    <div className="group/parent flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-sm transition hover:bg-wash/5">
      <span className="shrink-0 text-xs text-muted">Parent</span>
      <span className="flex min-w-0 items-center gap-1">
        {link}
        {clearButton}
      </span>
    </div>
  );
}
