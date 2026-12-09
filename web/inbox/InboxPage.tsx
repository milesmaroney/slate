import { Link, useNavigate } from '@tanstack/react-router';
import { memo, useEffect, useMemo, useReducer, useRef, useState, type MouseEvent } from 'react';
import { formatIssueId } from '../../shared/ids';
import type { InboxItem } from '../../shared/inbox';
import { issueRef } from '../../shared/queries';
import { InboxIcon } from '../app/icons';
import { Logo } from '../brand/Logo';
import { IssuePeek, PEEK_MEDIA, canPeek, refocusRow } from '../issues/IssuePeek';
import { useCollection } from '../issues/collection/useCollection';
import { useShortcut } from '../shortcuts/useShortcut';
import { useSync, useView } from '../sync/react';
import { Kbd } from '../ui/primitives';
import { PageHeader } from '../ui/screens';
import { isUnread, markAllRead, markRead, markUnread } from './unread';
import { useInbox, useInboxStore } from './useInbox';

const EMPTY_LEAD = "You're all caught up.";
const EMPTY_REST = 'Changes by agents and GitHub show up here.';

/** The time, re-read every minute so relative times and the day groups turn over while the page stays open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const startOfDay = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

/** Today, Yesterday or Earlier, by calendar day in the viewer's time zone. */
function dayGroup(at: number, now: number): 'Today' | 'Yesterday' | 'Earlier' {
  const today = startOfDay(now);
  if (at >= today) return 'Today';
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  return at >= yesterday.getTime() ? 'Yesterday' : 'Earlier';
}

/** "now", "5m", "3h", "2d", then the date. */
function relativeTime(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** What a row shows of its issue: the live row from the replica where there is one, else what the server sent. */
interface Shown {
  item: InboxItem;
  id: string;
  title: string;
  /** The issue page's ref, for links; null when the replica doesn't have the issue (yet). */
  ref: string | null;
  inTrash: boolean;
  unread: boolean;
}

const sameShown = (a: Shown, b: Shown) =>
  a.item === b.item && a.id === b.id && a.title === b.title && a.ref === b.ref && a.inTrash === b.inTrash && a.unread === b.unread;

/**
 * The Inbox at `/w/$slug/inbox`: one row per issue that agents, GitHub or other people changed lately, newest change
 * first, grouped Today / Yesterday / Earlier. Rows update live; unread ones are bold with a violet dot. Opening a row
 * (click, Enter) peeks it on desktop or opens its page on a phone, and reads it.
 */
export function InboxPage() {
  const store = useInboxStore();
  const { items, loaded, error } = useInbox();
  const { me, client, replica } = useSync();
  // Coming to the Inbox shows what is there now, not what the last fetch saw.
  useEffect(() => void store.refresh({ ifOlderThan: 5_000 }), [store]);
  // Rows are memoised: a replica change that leaves a row's fields alone keeps its object (and the list its array).
  const previous = useRef<Shown[]>([]);
  const shown = useView(
    (s) => {
      const before = new Map(previous.current.map((r) => [r.item.issueId, r]));
      const next = items.map((item): Shown => {
        const issue = s.get('issues', item.issueId);
        const project = issue && s.get('projects', issue.projectId);
        const r: Shown = {
          item,
          id: issue && project ? formatIssueId(project.key, issue.number) : item.issueRef,
          title: issue?.title ?? item.title,
          ref: issue && project ? issueRef(project, issue) : null,
          inTrash: issue ? issue.deletedAt !== null : item.inTrash,
          unread: isUnread(s, me.user.id, item),
        };
        const old = before.get(item.issueId);
        return old && sameShown(old, r) ? old : r;
      });
      const same = next.length === previous.current.length && next.every((r, i) => r === previous.current[i]);
      if (!same) previous.current = next;
      return previous.current;
    },
    [items, me.user.id],
  );
  const unread = shown.filter((r) => r.unread).length;
  const readAll = () => markAllRead(client, replica.view, me.user.id, items);
  useShortcut({ scope: 'collection', group: 'Inbox', keys: 'Shift+E', label: 'Mark all read', when: () => unread > 0, run: readAll }, []);

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        title="Inbox"
        lead={<InboxIcon className="size-5 text-violet" />}
        actions={
          unread > 0 && (
            <div className="ml-auto flex items-center gap-3">
              <span className="text-xs text-faint tabular max-sm:hidden">{unread} unread</span>
              <button
                type="button"
                onClick={readAll}
                className="flex min-h-11 items-center gap-2 rounded-lg border border-line px-2.5 text-xs text-muted outline-none transition-colors hover:border-wash/15 hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 md:min-h-8"
              >
                Mark all read
                <span aria-hidden="true" className="flex max-md:hidden">
                  <Kbd keys="Shift+E" />
                </span>
              </button>
            </div>
          )
        }
      />
      {!loaded ? (
        error && (
          <p role="alert" className="px-6 pt-16 text-center text-sm text-rose">
            {error}
          </p>
        )
      ) : shown.length === 0 ? (
        <div className="grid flex-1 place-items-center px-6 pt-16 pb-24">
          <p className="max-w-xs text-center text-sm leading-relaxed text-muted text-balance">
            <span className="font-medium text-fg">{EMPTY_LEAD}</span> {EMPTY_REST}
          </p>
        </div>
      ) : (
        <InboxList shown={shown} />
      )}
    </div>
  );
}

function InboxList({ shown }: { shown: Shown[] }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const now = useNow();
  const orderedIds = useMemo(() => shown.map((r) => r.item.issueId), [shown]);
  const c = useCollection(orderedIds);
  const { focusedId } = c;
  const gridRef = useRef<HTMLDivElement>(null);
  const [focusRequest, requestFocus] = useReducer((n: number) => n + 1, 0);
  const [peekId, setPeekId] = useState<string | null>(null);
  const byId = useMemo(() => new Map(shown.map((r) => [r.item.issueId, r])), [shown]);
  const latest = useRef(byId);
  latest.current = byId;

  useEffect(() => {
    if (focusRequest > 0) gridRef.current?.querySelector<HTMLElement>('[role="row"][data-focused="true"]')?.focus();
  }, [focusRequest, focusedId]);

  const read = (r: Shown) => {
    if (r.unread) markRead(client, r.item);
  };
  /** Opens the issue: the peek on desktop, its page on a phone. Either way it is read. */
  const open = (issueId: string) => {
    const r = latest.current.get(issueId);
    if (!r) return;
    read(r);
    if (canPeek()) setPeekId(issueId);
    else if (r.ref) void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: r.ref } });
  };
  const closePeek = () => {
    setPeekId(null);
    refocusRow();
  };
  // The open peek follows list focus (J/K, E), reading each issue it shows.
  useEffect(() => {
    if (peekId === null || focusedId === null || focusedId === peekId) return;
    const r = latest.current.get(focusedId);
    if (r) read(r);
    setPeekId(focusedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peekId, focusedId]);
  // An item that leaves the inbox (purged) takes its peek with it; below md the peek is hidden, so close it.
  useEffect(() => {
    if (peekId !== null && !byId.has(peekId)) setPeekId(null);
  }, [peekId, byId]);
  useEffect(() => {
    if (peekId === null) return;
    const mq = window.matchMedia(PEEK_MEDIA);
    const onChange = () => {
      if (!mq.matches) setPeekId(null);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [peekId]);

  const step = (delta: 1 | -1) => {
    c.move(delta);
    requestFocus();
  };
  const focused = () => (focusedId !== null ? latest.current.get(focusedId) : undefined);
  // One stable click handler for every (memoised) row; it reads the latest render through refs.
  const latestCollection = useRef(c);
  latestCollection.current = c;
  const openRef = useRef(open);
  openRef.current = open;
  const click = useMemo(
    () => (issueId: string) => {
      latestCollection.current.setFocused(issueId);
      requestFocus(); // the row, not the title link inside it, so the keys act on it
      openRef.current(issueId);
    },
    [],
  );

  const nav = { scope: 'collection', group: 'Inbox' } as const;
  useShortcut({ ...nav, keys: 'j', label: 'Next item', run: () => step(1) }, []);
  useShortcut({ ...nav, keys: 'ArrowDown', label: 'Next item', run: () => step(1) }, []);
  useShortcut({ ...nav, keys: 'k', label: 'Previous item', run: () => step(-1) }, []);
  useShortcut({ ...nav, keys: 'ArrowUp', label: 'Previous item', run: () => step(-1) }, []);
  useShortcut({ ...nav, keys: 'Enter', label: 'Open', when: () => focusedId !== null && !controlFocused(), run: () => focusedId && open(focusedId) }, []);
  useShortcut(
    {
      ...nav,
      keys: 'e',
      label: 'Mark read and next',
      when: () => focusedId !== null,
      run: () => {
        const r = focused();
        if (r) read(r);
        step(1);
      },
    },
    [],
  );
  useShortcut(
    {
      ...nav,
      keys: 'u',
      label: 'Toggle unread',
      when: () => focusedId !== null,
      run: () => {
        const r = focused();
        if (r) (r.unread ? markRead : markUnread)(client, r.item);
      },
    },
    [],
  );
  useShortcut(
    {
      ...nav,
      keys: 'Escape',
      label: 'Close peek, clear focus',
      when: () => peekId !== null || focusedId !== null,
      run: () => (peekId !== null ? closePeek() : c.setFocused(null)),
    },
    [],
  );

  const groups = useMemo(() => {
    const out: { label: string; rows: Shown[] }[] = [];
    for (const r of shown) {
      const label = dayGroup(r.item.latestAt, now);
      const last = out.at(-1);
      if (last?.label === label) last.rows.push(r);
      else out.push({ label, rows: [r] });
    }
    return out;
  }, [shown, now]);

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-5 md:px-6 md:py-8">
      <div ref={gridRef} role="grid" aria-label="Inbox" aria-rowcount={shown.length} className="flex flex-col gap-5">
        {groups.map((g, i) => (
          <div key={`${g.label}:${i}`} role="rowgroup" aria-label={g.label} className="flex flex-col">
            <div role="rowheader" className="mb-2 px-1 text-[11px] font-semibold tracking-[0.08em] text-faint uppercase">
              {g.label}
            </div>
            <div className="glass overflow-hidden">
              {g.rows.map((r) => (
                <InboxRow key={r.item.issueId} r={r} slug={workspace.slug} now={now} focused={r.item.issueId === focusedId} onClick={click} />
              ))}
            </div>
          </div>
        ))}
      </div>
      {peekId && <IssuePeek issueId={peekId} onClose={closePeek} />}
    </div>
  );
}

/** A row's own link has focus: Enter belongs to it. */
const controlFocused = () => {
  const a = document.activeElement;
  return a instanceof HTMLElement && a.matches('button, a[href]');
};

const modified = (e: MouseEvent) => e.shiftKey || e.metaKey || e.ctrlKey || e.button === 1;

const InboxRow = memo(function InboxRow({ r, slug, now, focused, onClick }: { r: Shown; slug: string; now: number; focused: boolean; onClick(issueId: string): void }) {
  const { item, unread } = r;
  const newest = item.entries[0];
  const more = item.count - 1;
  return (
    <div
      role="row"
      aria-label={`${r.id} ${r.title}${unread ? ', unread' : ''}`}
      data-unread={unread ? 'true' : 'false'}
      data-focus-key={item.issueId}
      data-focused={focused ? 'true' : undefined}
      tabIndex={-1}
      onClick={(e) => {
        if (!modified(e)) onClick(item.issueId);
      }}
      className={`group relative flex cursor-default items-start gap-3 border-b border-wash/[0.04] px-3 py-2.5 text-sm outline-none transition-colors last:border-b-0 md:px-4 ${
        focused ? 'bg-wash/[0.05] ring-1 ring-violet/40 ring-inset' : 'hover:bg-wash/[0.025]'
      }`}
    >
      <span role="gridcell" className="flex h-5 w-2 shrink-0 items-center justify-center" aria-hidden="true">
        {unread && <span className="size-1.5 rounded-full bg-violet shadow-[0_0_8px_var(--color-violet)]" />}
      </span>
      <span role="gridcell" className="mt-px shrink-0">
        <Avatars actors={item.actors} />
      </span>
      <span role="gridcell" className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs text-faint">{r.id}</span>
          {r.ref ? (
            <Link
              to="/w/$slug/i/$ref"
              params={{ slug, ref: r.ref }}
              tabIndex={-1}
              // A plain click opens the peek (the row handles it); with a modifier the browser opens a tab as usual.
              onClick={(e) => {
                if (!modified(e)) e.preventDefault();
              }}
              className={`min-w-0 truncate rounded-sm outline-none ${unread ? 'font-semibold text-fg' : 'text-muted'}`}
            >
              {r.title}
            </Link>
          ) : (
            <span className={`min-w-0 truncate ${unread ? 'font-semibold text-fg' : 'text-muted'}`}>{r.title}</span>
          )}
          {r.inTrash && <span className="shrink-0 rounded-full border border-line px-1.5 text-[10px] text-faint">In trash</span>}
        </span>
        {newest && (
          <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-faint">
            <span className="min-w-0 truncate">
              <span className={unread ? 'text-muted' : undefined}>{newest.actorName}</span> {newest.summary}
            </span>
            {more > 0 && <span className="shrink-0 tabular">+{more} more</span>}
          </span>
        )}
      </span>
      <span role="gridcell" className="shrink-0 pt-0.5 text-xs text-faint tabular">
        <time dateTime={new Date(item.latestAt).toISOString()} title={new Date(item.latestAt).toLocaleString()}>
          {relativeTime(item.latestAt, now)}
        </time>
      </span>
    </div>
  );
});

/** Up to three actors, newest first, overlapping. */
function Avatars({ actors }: { actors: InboxItem['actors'] }) {
  return (
    <span className="flex -space-x-1.5">
      {actors.map((a) => (
        <Avatar key={`${a.kind}:${a.name}`} actor={a} />
      ))}
    </span>
  );
}

function Avatar({ actor }: { actor: InboxItem['actors'][number] }) {
  const ring = 'grid size-5 shrink-0 place-items-center overflow-hidden rounded-full ring-2 ring-ink';
  const label = actor.kind === 'agent' ? `${actor.name} (agent)` : actor.kind === 'github' ? `${actor.name} (GitHub)` : actor.name;
  return (
    <span title={label} className="relative">
      <span className="sr-only">{label}</span>
      {actor.kind === 'agent' ? (
        <span aria-hidden="true" className={`${ring} bg-violet/20 text-violet`}>
          <SparkleIcon />
        </span>
      ) : actor.kind === 'github' ? (
        <span aria-hidden="true" className={`${ring} bg-wash text-ink`}>
          <GitHubMark />
        </span>
      ) : actor.kind === 'system' ? (
        <span aria-hidden="true" className={ring}>
          <Logo size={20} />
        </span>
      ) : (
        <span aria-hidden="true" className={`${ring} bg-cyan/20 text-[10px] font-semibold text-cyan`}>
          {initial(actor.name)}
        </span>
      )}
    </span>
  );
}

const initial = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';

function SparkleIcon() {
  return (
    <svg viewBox="0 0 20 20" className="size-3" fill="currentColor" aria-hidden="true">
      <path d="M9 2.5c.45 3.7 1.8 5.05 5.5 5.5-3.7.45-5.05 1.8-5.5 5.5-.45-3.7-1.8-5.05-5.5-5.5 3.7-.45 5.05-1.8 5.5-5.5Z" />
      <path d="M15 11.5c.22 1.8.9 2.48 2.7 2.7-1.8.22-2.48.9-2.7 2.7-.22-1.8-.9-2.48-2.7-2.7 1.8-.22 2.48-.9 2.7-2.7Z" />
    </svg>
  );
}

/** The GitHub mark (Octicons, MIT). */
function GitHubMark() {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}
