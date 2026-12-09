import { Link, useNavigate } from '@tanstack/react-router';
import { memo, useEffect, useMemo, useReducer, useRef, useState, type MouseEvent } from 'react';
import { formatIssueId } from '../../shared/ids';
import { issueRef } from '../../shared/queries';
import type { IssueRow, ProjectRow } from '../../shared/schema';
import { TRASH_RETENTION_DAYS, trashAge } from '../../shared/trash';
import { TrashIcon } from '../app/icons';
import { ProjectChip } from '../issues/collection/IssueRowView';
import { useCollection } from '../issues/collection/useCollection';
import { useShortcut } from '../shortcuts/useShortcut';
import { useSync, useView } from '../sync/react';
import { Kbd } from '../ui/primitives';
import { PageHeader } from '../ui/screens';
import { messageOf, toast } from '../ui/toast';

interface Trashed {
  issue: IssueRow;
  project: ProjectRow;
  id: string;
  ref: string;
}

/** The time, re-read every minute so "days left" turns over while the page stays open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const issuesWord = (n: number) => (n === 1 ? '1 issue' : `${n} issues`);

/**
 * Trashed issues at `/w/$slug/trash`, newest deleted first, each with its project, when it was deleted, the days left
 * before the purge takes it, and Restore. Rows select like the issue list (X, ⌘-click, Shift-click) to restore several
 * at once; opening one shows its read-only issue page. A purge (or a restore elsewhere) drops rows live.
 */
export function TrashPage() {
  const trashed = useView((s) => {
    const out: Trashed[] = [];
    for (const issue of s.find('issues')) {
      if (issue.deletedAt === null) continue;
      const project = s.get('projects', issue.projectId);
      if (!project || project.deletedAt !== null) continue;
      out.push({ issue, project, id: formatIssueId(project.key, issue.number), ref: issueRef(project, issue) });
    }
    return out.sort((a, b) => b.issue.deletedAt! - a.issue.deletedAt! || (a.issue.id < b.issue.id ? 1 : -1));
  }, []);
  // Restoring the last row from the list hands focus to the empty state, not to the page.
  const emptyRef = useRef<HTMLParagraphElement>(null);
  const focusEmpty = useRef(false);
  const empty = trashed.length === 0;
  useEffect(() => {
    if (!empty || !focusEmpty.current) return;
    focusEmpty.current = false;
    emptyRef.current?.focus();
  }, [empty]);
  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        title="Trash"
        lead={<TrashIcon className="size-5 text-violet" />}
        actions={trashed.length > 0 && <span className="text-xs text-faint tabular">{issuesWord(trashed.length)}</span>}
      />
      {trashed.length === 0 ? (
        <div className="grid flex-1 place-items-center px-6 pt-16 pb-24">
          <p ref={emptyRef} tabIndex={-1} className="max-w-xs text-center text-sm leading-relaxed text-muted text-balance outline-none">
            <span className="font-medium text-fg">Trash is empty.</span> Deleted issues stay here for {TRASH_RETENTION_DAYS} days.
          </p>
        </div>
      ) : (
        <TrashList trashed={trashed} onEmptied={() => (focusEmpty.current = true)} />
      )}
    </div>
  );
}

function TrashList({ trashed, onEmptied }: { trashed: Trashed[]; onEmptied(): void }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const now = useNow();
  const orderedIds = useMemo(() => trashed.map((t) => t.issue.id), [trashed]);
  const c = useCollection(orderedIds);
  const { focusedId, selected } = c;
  const gridRef = useRef<HTMLDivElement>(null);
  const [focusRequest, requestFocus] = useReducer((n: number) => n + 1, 0);

  // A keyboard move also moves DOM focus to the row, so Enter acts on it.
  useEffect(() => {
    if (focusRequest > 0) gridRef.current?.querySelector<HTMLElement>('[role="row"][data-focused="true"]')?.focus({ preventScroll: false });
  }, [focusRequest, focusedId]);

  const open = (issueId: string) => {
    const t = trashed.find((x) => x.issue.id === issueId);
    if (t) void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: t.ref } });
  };

  /**
   * Restores the issues; one says which and offers the way to it, several are counted. Focus then goes where
   * `useCollection` hands it: the focused row if it stays, else the row that took the first restored one's place (the
   * one above at the end), else the empty state.
   */
  const restore = (ids: string[]) => {
    const done: Trashed[] = [];
    for (const id of ids) {
      try {
        client.mutate('issue.restore', { id });
        const t = trashed.find((x) => x.issue.id === id);
        if (t) done.push(t);
      } catch (e) {
        toast(messageOf(e));
      }
    }
    if (done.length === 1) {
      const [t] = done;
      toast(`Restored ${t.id}`, { action: { label: 'Open', run: () => void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: t.ref } }) } });
    } else if (done.length > 1) toast(`Restored ${issuesWord(done.length)}`);
    if (done.length === 0) return;
    const gone = new Set(done.map((t) => t.issue.id));
    const remaining = orderedIds.filter((id) => !gone.has(id));
    if (remaining.length === 0) return onEmptied();
    const first = focusedId !== null && gone.has(focusedId) ? orderedIds.indexOf(focusedId) : orderedIds.findIndex((id) => gone.has(id));
    c.setFocused(focusedId !== null && !gone.has(focusedId) ? focusedId : remaining[Math.min(first, remaining.length - 1)]);
    requestFocus();
  };

  const latest = useRef(c);
  latest.current = c;
  const click = useMemo(
    () => (id: string, e: MouseEvent) => {
      const col = latest.current;
      if (e.shiftKey) col.selectRange(id);
      else if (e.metaKey || e.ctrlKey) {
        col.toggle(id);
        col.setFocused(id);
      } else col.setFocused(id);
    },
    [],
  );
  const step = (delta: 1 | -1) => {
    c.move(delta);
    requestFocus();
  };
  const targets = () => (selected.size > 0 ? orderedIds.filter((id) => selected.has(id)) : []);

  const nav = { scope: 'collection', group: 'Trash' } as const;
  useShortcut({ ...nav, keys: 'j', label: 'Next issue', run: () => step(1) }, []);
  useShortcut({ ...nav, keys: 'ArrowDown', label: 'Next issue', run: () => step(1) }, []);
  useShortcut({ ...nav, keys: 'k', label: 'Previous issue', run: () => step(-1) }, []);
  useShortcut({ ...nav, keys: 'ArrowUp', label: 'Previous issue', run: () => step(-1) }, []);
  useShortcut({ ...nav, keys: 'x', label: 'Select', when: () => focusedId !== null, run: () => focusedId && c.toggle(focusedId) }, []);
  useShortcut(
    { ...nav, keys: 'Enter', label: 'Open issue', when: () => focusedId !== null && !controlFocused(), run: () => focusedId && open(focusedId) },
    [],
  );
  useShortcut(
    {
      ...nav,
      keys: 'Escape',
      label: 'Clear selection',
      when: () => selected.size > 0 || focusedId !== null,
      run: () => (selected.size > 0 ? c.clear() : c.setFocused(null)),
    },
    [],
  );

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-5 md:px-6 md:py-8">
      <div ref={gridRef} role="grid" aria-label="Trashed issues" aria-multiselectable="true" aria-rowcount={trashed.length} className="glass overflow-hidden">
        {trashed.map((t) => (
          <TrashRow
            key={t.issue.id}
            t={t}
            slug={workspace.slug}
            now={now}
            focused={t.issue.id === focusedId}
            selected={selected.has(t.issue.id)}
            onClick={click}
            onRestore={restore}
          />
        ))}
      </div>
      {selected.size > 0 && <RestoreBar count={selected.size} onRestore={() => restore(targets())} onClear={c.clear} />}
    </div>
  );
}

/** A row's own button or link has focus: Enter belongs to it, not to the list. */
const controlFocused = () => {
  const a = document.activeElement;
  return a instanceof HTMLElement && a.matches('button, a[href]');
};

const modified = (e: MouseEvent) => e.shiftKey || e.metaKey || e.ctrlKey;

/** Amber with a week or less left, rose on the last day. */
const TONE = { normal: 'text-muted', amber: 'text-amber', rose: 'text-rose' } as const;
const toneOf = (daysLeft: number): keyof typeof TONE => (daysLeft <= 1 ? 'rose' : daysLeft <= 7 ? 'amber' : 'normal');

const deletedText = (daysAgo: number) => (daysAgo === 0 ? 'Deleted today' : daysAgo === 1 ? 'Deleted yesterday' : `Deleted ${daysAgo} days ago`);
const leftText = (daysLeft: number) => (daysLeft === 0 ? 'Goes at the next purge' : daysLeft === 1 ? '1 day left' : `${daysLeft} days left`);

const TrashRow = memo(function TrashRow({ t, slug, now, focused, selected, onClick, onRestore }: {
  t: Trashed; slug: string; now: number; focused: boolean; selected: boolean; onClick(id: string, e: MouseEvent): void; onRestore(ids: string[]): void;
}) {
  const { issue, project } = t;
  const { daysAgo, daysLeft } = trashAge(issue.deletedAt!, now);
  const tone = toneOf(daysLeft);
  return (
    <div
      role="row"
      aria-label={`${t.id} ${issue.title}`}
      aria-selected={selected}
      data-focused={focused ? 'true' : undefined}
      tabIndex={-1}
      // Shift-click would otherwise select page text between the anchor and this row.
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => onClick(issue.id, e)}
      className={`flex cursor-default flex-wrap items-center gap-x-3 gap-y-1 border-b border-wash/[0.04] px-3 py-2 text-sm outline-none last:border-b-0 md:flex-nowrap md:px-4 ${
        selected ? (focused ? 'bg-violet/[0.16]' : 'bg-violet/[0.1]') : focused ? 'bg-wash/[0.05]' : 'hover:bg-wash/[0.025]'
      } ${focused ? 'ring-1 ring-violet/40 ring-inset' : ''}`}
    >
      <span role="gridcell" className="flex min-w-0 flex-1 items-center gap-2.5 max-md:basis-full">
        <span className="w-24 shrink-0 truncate font-mono text-xs text-faint max-sm:hidden">{t.id}</span>
        <ProjectChip project={project} />
        <Link
          to="/w/$slug/i/$ref"
          params={{ slug, ref: t.ref }}
          // With a modifier the click selects (handled by the row); it must not navigate or open a new tab.
          onClick={(e) => {
            if (modified(e)) e.preventDefault();
          }}
          className="min-w-0 truncate rounded-sm text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
        >
          <span className="font-mono text-xs text-faint sm:hidden">{t.id} </span>
          {issue.title}
        </Link>
      </span>
      <span role="gridcell" className="flex shrink-0 items-center gap-3 text-xs tabular max-md:flex-1">
        <time dateTime={new Date(issue.deletedAt!).toISOString()} title={new Date(issue.deletedAt!).toLocaleString()} className="whitespace-nowrap text-faint">
          {deletedText(daysAgo)}
        </time>
        <span data-tone={tone} className={`w-24 whitespace-nowrap md:text-right ${TONE[tone]}`}>
          {leftText(daysLeft)}
        </span>
      </span>
      <span role="gridcell" className="shrink-0">
        <button
          type="button"
          onClick={(e) => {
            // Restore is its own action: it leaves the selection and focus alone.
            e.stopPropagation();
            onRestore([issue.id]);
          }}
          className="min-h-11 rounded-md border border-line px-2.5 text-xs text-muted outline-none transition-colors hover:border-wash/15 hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 md:min-h-7"
        >
          Restore
        </button>
      </span>
    </div>
  );
});

const barButton = 'shrink-0 rounded-lg px-2.5 py-1.5 text-sm text-muted outline-none transition hover:bg-wash/[0.07] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60';

/** The floating bar while trashed issues are selected: restore them all, or clear the selection. */
function RestoreBar({ count, onRestore, onClear }: { count: number; onRestore(): void; onClear(): void }) {
  return (
    <div
      role="toolbar"
      aria-label="Selection"
      className="glass fixed bottom-4 left-1/2 z-40 flex max-w-[calc(100vw-1rem)] -translate-x-1/2 items-center gap-0.5 rounded-full! bg-raised! px-2 py-1.5 shadow-pop animate-pop-in"
    >
      <span className="shrink-0 px-2.5 text-sm font-semibold text-fg tabular">{count} selected</span>
      <span className="mx-1 h-5 w-px shrink-0 bg-line" aria-hidden="true" />
      <button type="button" aria-label={`Restore ${issuesWord(count)}`} className={`${barButton} text-violet hover:text-violet`} onClick={onRestore}>
        Restore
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
