import type { ReactNode } from 'react';
import type { CommandItem } from '../../ui/primitives';
import { hasProjectAccess } from '../../../shared/access';
import { currentMembers } from '../../../shared/members';
import { labelsFor, issueTypesList, milestonesFor, statusesFor } from '../../../shared/queries';
import type { MemoryStore } from '../../../shared/memory-store';
import { PRIORITIES, PRIORITY_LABELS, STATUS_CATEGORIES, type IssueRow } from '../../../shared/schema';
import { CATEGORY_COLOR, CATEGORY_LABEL } from '../../../shared/view-query';
import { MilestoneIcon, PriorityIcon, StatusIcon, TypeDot, TypeIcon } from './icons';
import type { IssuePatch, PickerKind } from './target';

export const PICKER_LABELS: Record<PickerKind, { title: string; placeholder: string }> = {
  status: { title: 'Set status', placeholder: 'Set status…' },
  priority: { title: 'Set priority', placeholder: 'Set priority…' },
  type: { title: 'Set type', placeholder: 'Set type…' },
  labels: { title: 'Add labels', placeholder: 'Add labels…' },
  estimate: { title: 'Set estimate', placeholder: 'Set estimate…' },
  due: { title: 'Set due date', placeholder: 'Set due date…' },
  assignee: { title: 'Assign to', placeholder: 'Assign to…' },
  milestone: { title: 'Set milestone', placeholder: 'Set milestone…' },
};

/** The one option a selection across projects gets: milestones belong to one project. */
export const MILESTONES_ONE_PROJECT = 'Milestones belong to one project';

/** The project all issues belong to, or null when the selection spans projects. */
export function sharedProject(issues: IssueRow[]): string | null {
  const first = issues[0]?.projectId ?? null;
  return first && issues.every((i) => i.projectId === first) ? first : null;
}

/** Local calendar date as YYYY-MM-DD. toISOString would shift it by the UTC offset. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** The quick dates of a date picker (due dates, milestone dates); `Clear` sets none. */
export function dateChoices(now: Date): { label: string; date: string | null }[] {
  const untilMonday = ((1 - now.getDay() + 7) % 7) || 7;
  return [
    { label: 'Today', date: localDate(now) },
    { label: 'Tomorrow', date: localDate(addDays(now, 1)) },
    { label: 'Next week', date: localDate(addDays(now, untilMonday)) },
    { label: 'In 2 weeks', date: localDate(addDays(now, 14)) },
    { label: 'Clear', date: null },
  ];
}

const hintClass = 'text-xs text-faint tabular-nums';
const aria = (text: ReactNode) => <span aria-hidden="true" className={hintClass}>{text}</span>;

export function dateHint(date: string): ReactNode {
  const [y, m, d] = date.split('-').map(Number);
  return aria(new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }));
}

const ESTIMATES = [1, 2, 3, 5, 8, 13, 21];

export function pickerItems(kind: PickerKind, s: MemoryStore, issues: IssueRow[], meId: string, now: Date = new Date()): CommandItem<IssuePatch>[] {
  const projectId = sharedProject(issues);
  switch (kind) {
    case 'status':
      if (projectId) {
        return statusesFor(s, projectId).map((st) => ({
          id: st.id, label: st.name, value: { statusId: st.id }, icon: <StatusIcon category={st.category} color={st.color} />,
        }));
      }
      return STATUS_CATEGORIES.map((c) => ({
        id: c, label: CATEGORY_LABEL[c], value: { category: c }, icon: <StatusIcon category={c} color={CATEGORY_COLOR[c]} />,
      }));
    case 'priority':
      return PRIORITIES.map((p) => ({
        id: String(p), label: PRIORITY_LABELS[p], value: { priority: p }, icon: <PriorityIcon priority={p} />, hint: aria(p), keywords: [String(p)],
      }));
    case 'type':
      return issueTypesList(s).map((t) => ({ id: t.id, label: t.name, value: { typeId: t.id }, icon: <TypeIcon icon={t.icon} color={t.color} /> }));
    case 'labels': {
      return labelsFor(s, projectId).map((l) => {
        const onAll = issues.length > 0 && issues.every((i) => i.labelIds.includes(l.id));
        return {
          id: l.id, label: l.name, icon: <TypeDot color={l.color} />,
          value: onAll ? { removeLabelIds: [l.id] } : { addLabelIds: [l.id] },
        };
      });
    }
    case 'estimate':
      return [{ id: 'none', label: 'No estimate', value: { estimate: null } }, ...ESTIMATES.map((n) => ({ id: String(n), label: String(n), value: { estimate: n } }))];
    case 'due':
      return dateChoices(now).map((o) => ({ id: o.label, label: o.label, value: { dueDate: o.date }, hint: o.date ? dateHint(o.date) : undefined }));
    case 'assignee': {
      // Only people who can see every selected issue's project (SLATE-93); the server refuses anyone else.
      const projects = [...new Set(issues.map((i) => i.projectId))];
      return [
        { id: 'me', label: 'Me', value: { assigneeId: meId } },
        { id: 'unassigned', label: 'Unassigned', value: { assigneeId: null } },
        ...currentMembers(s)
          .filter((m) => m.id !== meId && projects.every((p) => hasProjectAccess(s, m.id, p)))
          .map((m) => ({ id: m.id, label: m.name, hint: m.email, value: { assigneeId: m.id } })),
      ];
    }
    case 'milestone':
      if (!projectId) return [{ id: 'one-project', label: MILESTONES_ONE_PROJECT, value: {}, disabled: true }];
      return [
        { id: 'none', label: 'No milestone', value: { milestoneId: null }, icon: <MilestoneIcon empty /> },
        ...milestonesFor(s, projectId).map((m) => ({
          id: m.id, label: m.name, value: { milestoneId: m.id }, icon: <MilestoneIcon />, hint: m.targetDate ? dateHint(m.targetDate) : undefined,
        })),
      ];
  }
}

/** Whether every issue already has the value this item would set (labels: the item removes, so it is on all issues). */
export function isCurrent(s: MemoryStore, issues: IssueRow[], patch: IssuePatch): boolean {
  if (issues.length === 0) return false;
  if (patch.removeLabelIds) return true;
  if (patch.category) return issues.every((i) => s.get('statuses', i.statusId)?.category === patch.category);
  const keys = ['statusId', 'typeId', 'priority', 'estimate', 'dueDate', 'assigneeId', 'milestoneId'] as const;
  const used = keys.filter((k) => k in patch);
  return used.length > 0 && issues.every((i) => used.every((k) => i[k] === patch[k]));
}

/** Free-typed value for the Create row: an integer estimate 0-100 or a YYYY-MM-DD date. */
export function createPatch(kind: 'estimate' | 'due', query: string): { patch: IssuePatch } | { error: string } {
  const q = query.trim();
  if (kind === 'estimate') {
    if (!/^\d{1,3}$/.test(q) || Number(q) > 100) return { error: 'An estimate is a whole number from 0 to 100.' };
    return { patch: { estimate: Number(q) } };
  }
  const date = parseDate(q);
  return date ? { patch: { dueDate: date } } : { error: 'Enter a due date as YYYY-MM-DD, for example 2026-12-31.' };
}

/** A typed YYYY-MM-DD that is a real calendar date, else null. */
export function parseDate(query: string): string | null {
  const q = query.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(q);
  if (!m) return null;
  return localDate(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) === q ? q : null;
}
