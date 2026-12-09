import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useId, useRef, useState, useSyncExternalStore } from 'react';
import { bySortOrder, live } from '../../shared/mutators/common';
import { findIssue, projectByKey } from '../../shared/queries';
import type { ProjectRow, ViewRow } from '../../shared/schema';
import { useSync, useView } from '../sync/react';
import { buttonClass, ghostButtonClass } from '../ui/classes';
import { Dialog, Menu } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';
import { ViewsIcon } from './icons';
import { canAdmin, useRole } from './useRole';

const say = (e: unknown) => toast(messageOf(e));

/** Whether the Views section is open, as last toggled (null: never toggled). Kept across reloads. */
const OPEN_KEY = 'slate:sidebar:views-open';
const openListeners = new Set<() => void>();

function readViewsOpen(): boolean | null {
  try {
    const v = localStorage.getItem(OPEN_KEY);
    return v === null ? null : v === 'true';
  } catch {
    return null;
  }
}

function setViewsOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_KEY, String(open));
  } catch {
    // Storage blocked: the toggle still works until the next read.
  }
  openListeners.forEach((fn) => fn());
}

const useViewsOpen = () =>
  useSyncExternalStore(
    (fn) => {
      openListeners.add(fn);
      return () => {
        openListeners.delete(fn);
      };
    },
    readViewsOpen,
  );

/** Saving a view opens the Views section, so the new view shows where it went. Only a save does. */
export const revealViews = (): void => setViewsOpen(true);

/**
 * The sidebar's Views: the workspace's views, then the views of the project in view (the project page, one of its
 * issues, or one of its views). Collapsed while there are none, until toggled; saving a view opens it. Rows drag to
 * reorder within their list; each has a menu with Rename, Move up, Move down and Delete (a member's menu on a workspace
 * view has only the moves: workspace views are admin-only, SLATE-93).
 */
export function ViewList({ rowClass, onNavigate }: { rowClass: string; onNavigate?(): void }) {
  const { key, ref, viewId } = useParams({ strict: false });
  const projectId = useView(
    (s) => {
      if (key) return projectByKey(s, key)?.id;
      if (ref) return findIssue(s, ref)?.projectId;
      if (viewId) return s.get('views', viewId)?.projectId ?? undefined;
      return undefined;
    },
    [key, ref, viewId],
  );
  const { workspaceViews, projectViews, project } = useView(
    (s) => {
      const p = projectId ? s.get('projects', projectId) : undefined;
      const live_ = p && p.deletedAt === null ? p : undefined;
      return {
        workspaceViews: live(s.find('views', { projectId: null })).sort(bySortOrder),
        projectViews: live_ ? live(s.find('views', { projectId: live_.id })).sort(bySortOrder) : [],
        project: live_,
      };
    },
    [projectId],
  );
  const count = workspaceViews.length + projectViews.length;
  // Open or closed as last left; never toggled: open when there are views.
  const open = useViewsOpen() ?? count > 0;
  const setOpen = (next: (open: boolean) => boolean) => setViewsOpen(next(open));
  const listId = useId();

  return (
    <div className="mt-4 shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className="flex h-11 w-full items-center gap-1.5 rounded-md pl-2 text-[11px] font-semibold tracking-[0.08em] text-faint uppercase outline-none transition-colors hover:text-muted focus-visible:ring-2 focus-visible:ring-violet/60 md:h-7"
      >
        <svg viewBox="0 0 12 12" className={`size-3 transition-transform duration-150 motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4.5 2.75 3.25 3.25L4.5 9.25" />
        </svg>
        Views
        <span className="ml-auto pr-2 font-normal tracking-normal tabular normal-case">{count}</span>
      </button>
      {open && (
        <div id={listId} className="-mx-3 max-h-[32vh] overflow-y-auto px-3 py-0.5">
          {count === 0 && <p className="px-2 py-1.5 text-xs text-faint">Filter a list, then Save view.</p>}
          {workspaceViews.length > 0 && <SortableViews label="Workspace views" views={workspaceViews} rowClass={rowClass} onNavigate={onNavigate} />}
          {project && projectViews.length > 0 && (
            <>
              {workspaceViews.length > 0 && <p aria-hidden="true" className="mt-1.5 truncate px-2 pb-0.5 text-[11px] text-faint">{project.name}</p>}
              <SortableViews label={`${project.name} views`} views={projectViews} project={project} rowClass={rowClass} onNavigate={onNavigate} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** One list of views (one scope), reordered by drag or from each row's menu. */
function SortableViews({ label, views, project, rowClass, onNavigate }: { label: string; views: ViewRow[]; project?: ProjectRow; rowClass: string; onNavigate?(): void }) {
  const { client } = useSync();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const ids = views.map((v) => v.id);
  /** Moves a view to `to` (its index once moved) between its new neighbours. */
  const move = (id: string, to: number) => {
    const from = ids.indexOf(id);
    if (from < 0 || to < 0 || to >= ids.length || to === from) return;
    const order = arrayMove(ids, from, to);
    try {
      client.mutate('view.reorder', { id, beforeId: order[to - 1] ?? null, afterId: order[to + 1] ?? null });
    } catch (e) {
      say(e);
    }
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over) move(String(active.id), ids.indexOf(String(over.id)));
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul aria-label={label} className="flex flex-col gap-px">
          {views.map((v, i) => (
            <ViewItem
              key={v.id}
              view={v}
              project={project}
              rowClass={rowClass}
              onNavigate={onNavigate}
              onMoveUp={i > 0 ? () => move(v.id, i - 1) : undefined}
              onMoveDown={i < views.length - 1 ? () => move(v.id, i + 1) : undefined}
            />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

function ViewItem({ view, project, rowClass, onNavigate, onMoveUp, onMoveDown }: {
  view: ViewRow; project?: ProjectRow; rowClass: string; onNavigate?(): void; onMoveUp?(): void; onMoveDown?(): void;
}) {
  const { client, workspace } = useSync();
  // Workspace views are renamed and deleted by admins only (SLATE-93); reordering stays member-level.
  const role = useRole();
  const editable = view.projectId !== null || canAdmin(role);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const skipRefocus = useRef(false);
  // Pointer drag only: keyboard users reorder from the menu, and the row stays a plain link (no sortable attributes).
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: view.id, disabled: renaming });

  const commitRename = (name: string) => {
    setRenaming(false);
    if (!name.trim() || name.trim() === view.name) return;
    try {
      client.mutate('view.update', { id: view.id, name });
    } catch (e) {
      say(e);
    }
  };

  return (
    <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={`group/view relative ${isDragging ? 'z-10 opacity-60' : ''}`}>
      {renaming ? (
        <RenameField name={view.name} onDone={commitRename} />
      ) : (
        <Link to="/w/$slug/v/$viewId" params={{ slug: workspace.slug, viewId: view.id }} onClick={onNavigate} className={`${rowClass} pr-9`} {...listeners}>
          <ViewsIcon className="size-4 text-faint transition-colors group-hover:text-muted group-data-[status=active]:text-violet" />
          <span className="min-w-0 flex-1 truncate">{view.name}</span>
        </Link>
      )}
      {!renaming && (
        <Menu.Root>
          <Menu.Trigger asChild>
            <button
              type="button"
              aria-label={`View actions: ${view.name}`}
              className="absolute top-1/2 right-1 grid size-9 -translate-y-1/2 place-items-center rounded-md text-faint opacity-60 outline-none transition hover:bg-wash/[0.08] hover:text-fg focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-violet/60 data-[state=open]:opacity-100 md:size-6 md:opacity-0 md:group-hover/view:opacity-100 md:group-focus-within/view:opacity-100"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="currentColor">
                <circle cx="3" cy="7" r="1.2" />
                <circle cx="7" cy="7" r="1.2" />
                <circle cx="11" cy="7" r="1.2" />
              </svg>
            </button>
          </Menu.Trigger>
          <Menu.Content
            align="start"
            side="right"
            onCloseAutoFocus={(e) => {
              // Rename puts a field in the row; the trigger must not take focus back from it.
              if (skipRefocus.current) e.preventDefault();
              skipRefocus.current = false;
            }}
          >
            {editable && (
              <Menu.Item
                onSelect={() => {
                  skipRefocus.current = true;
                  setRenaming(true);
                }}
              >
                Rename
              </Menu.Item>
            )}
            <Menu.Item disabled={!onMoveUp} onSelect={() => onMoveUp?.()}>
              Move up
            </Menu.Item>
            <Menu.Item disabled={!onMoveDown} onSelect={() => onMoveDown?.()}>
              Move down
            </Menu.Item>
            {editable && (
              <>
                <Menu.Separator />
                <Menu.Item onSelect={() => setDeleting(true)} className="text-rose data-[highlighted]:text-rose">
                  Delete
                </Menu.Item>
              </>
            )}
          </Menu.Content>
        </Menu.Root>
      )}
      {deleting && <DeleteViewDialog view={view} project={project} onClose={() => setDeleting(false)} />}
    </li>
  );
}

function RenameField({ name, onDone }: { name: string; onDone(name: string): void }) {
  const [draft, setDraft] = useState(name);
  const done = useRef(false);
  const finish = (value: string) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      aria-label="Rename view"
      autoFocus
      value={draft}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => finish(draft)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(draft);
        if (e.key === 'Escape') {
          e.stopPropagation();
          finish(name);
        }
      }}
      className="h-11 w-full rounded-lg border border-violet/50 bg-wash/5 px-2 text-base text-fg outline-none ring-2 ring-violet/30 md:h-8 md:text-[13px]"
    />
  );
}

/** Deleting a view leaves its issues alone. Deleting the view in view goes to its project (or the workspace). */
function DeleteViewDialog({ view, project, onClose }: { view: ViewRow; project?: ProjectRow; onClose(): void }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const { viewId } = useParams({ strict: false });
  const remove = () => {
    try {
      client.mutate('view.delete', { id: view.id });
    } catch (e) {
      say(e);
      return;
    }
    onClose();
    if (viewId !== view.id) return;
    if (project) void navigate({ to: '/w/$slug/p/$key', params: { slug: workspace.slug, key: project.key } });
    else void navigate({ to: '/w/$slug', params: { slug: workspace.slug } });
  };
  return (
    <Dialog title="Delete view" onClose={onClose}>
      <p className="text-sm text-muted">
        Delete <span className="font-medium text-fg">{view.name}</span>? The issues it shows are not changed.
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={`${buttonClass} from-rose to-rose shadow-none`} onClick={remove}>
          Delete view
        </button>
      </div>
    </Dialog>
  );
}
