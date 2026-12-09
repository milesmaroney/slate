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
import { arrayMove, rectSortingStrategy, SortableContext, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { useCallback, useState } from 'react';
import { milestoneProgress, milestonesFor } from '../../shared/queries';
import type { MilestoneRow } from '../../shared/schema';
import { useProjectMeasure } from '../insights/measure';
import { ProjectActions, useProject } from '../projects/ProjectIssues';
import { usePopupGuard } from '../shortcuts/useShortcut';
import { useSync, useView } from '../sync/react';
import { buttonClass } from '../ui/classes';
import { messageOf, toast } from '../ui/toast';
import { MilestoneCard } from './MilestoneCard';
import { DeleteMilestoneDialog, openMilestoneDialog } from './MilestoneDialog';

/**
 * The Milestones tab: a card per milestone in the project's order, drag to reorder (by each card's grip, with mouse,
 * touch or keyboard), and New milestone. With none yet, an empty state that explains them.
 */
export function MilestonesTab() {
  const project = useProject();
  // One read for the tab: every card charts in the page's unit, and the memo'd cards don't each scan the issues.
  const { measure } = useProjectMeasure(project.id);
  const { client, workspace } = useSync();
  const cards = useView((s) => milestonesFor(s, project.id).map((m) => ({ milestone: m, progress: milestoneProgress(s, m.id) })), [project.id]);
  const [deleting, setDeleting] = useState<MilestoneRow | null>(null);
  const [dragging, setDragging] = useState(false);
  usePopupGuard(dragging);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const create = () => openMilestoneDialog({ projectId: project.id });
  const onEdit = useCallback((m: MilestoneRow) => openMilestoneDialog({ projectId: m.projectId, milestoneId: m.id }), []);

  const ids = cards.map((c) => c.milestone.id);
  const nameOf = (id: string | number) => cards.find((c) => c.milestone.id === id)?.milestone.name ?? 'milestone';
  const position = (id: string | number | undefined) => `position ${ids.indexOf(String(id)) + 1} of ${ids.length}`;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${nameOf(active.id)}.`,
    onDragOver: ({ active, over }) => (over ? `${nameOf(active.id)} is at ${position(over.id)}.` : `${nameOf(active.id)} is not over a position.`),
    onDragEnd: ({ active, over }) => (over ? `Dropped ${nameOf(active.id)} at ${position(over.id)}.` : `Dropped ${nameOf(active.id)}.`),
    onDragCancel: ({ active }) => `Moving ${nameOf(active.id)} was cancelled.`,
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setDragging(false);
    if (!over || active.id === over.id) return;
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const next = arrayMove(ids, from, to);
    try {
      client.mutate('milestone.reorder', { id: String(active.id), beforeId: next[to - 1] ?? null, afterId: next[to + 1] ?? null });
    } catch (e) {
      toast(messageOf(e));
    }
  };

  return (
    <>
      <ProjectActions>
        <button type="button" className={buttonClass} onClick={create}>
          New milestone
        </button>
      </ProjectActions>
      {cards.length === 0 ? (
        <EmptyMilestones onCreate={create} />
      ) : (
        <div className="h-full overflow-y-auto">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            accessibility={{ announcements }}
            onDragStart={() => setDragging(true)}
            onDragCancel={() => setDragging(false)}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={ids} strategy={rectSortingStrategy}>
              <section aria-label="Milestones" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17.5rem),1fr))] gap-3 p-4 pb-24 md:gap-4 md:p-6">
                {cards.map(({ milestone, progress }) => (
                  <MilestoneCard key={milestone.id} milestone={milestone} progress={progress} slug={workspace.slug} measure={measure} projectKey={project.key} onEdit={onEdit} onDelete={setDeleting} />
                ))}
              </section>
            </SortableContext>
          </DndContext>
        </div>
      )}
      {deleting && <DeleteMilestoneDialog milestone={deleting} onClose={() => setDeleting(null)} />}
    </>
  );
}

/** Three rings at different fills, the Milestones tab's mark. */
function RingsMark() {
  const rings = [
    { r: 34, pct: 0.72, w: 5, o: 1 },
    { r: 24, pct: 0.45, w: 4, o: 0.7 },
    { r: 15, pct: 0.2, w: 3, o: 0.45 },
  ];
  return (
    <span className="relative grid size-24 place-items-center" aria-hidden="true">
      <span className="absolute -inset-8 -z-10 rounded-full bg-mint/15 blur-3xl" />
      <svg width="96" height="96" viewBox="0 0 80 80" className="-rotate-90">
        {rings.map(({ r, pct, w, o }) => {
          const c = 2 * Math.PI * r;
          return (
            <g key={r} opacity={o}>
              <circle cx="40" cy="40" r={r} fill="none" stroke="color-mix(in oklab, var(--color-wash) 8%, transparent)" strokeWidth={w} />
              <circle cx="40" cy="40" r={r} fill="none" stroke="var(--color-mint)" strokeWidth={w} strokeLinecap="round" strokeDasharray={`${c * pct} ${c}`} />
            </g>
          );
        })}
      </svg>
    </span>
  );
}

function EmptyMilestones({ onCreate }: { onCreate(): void }) {
  return (
    <div className="grid h-full place-items-center px-6 pt-12 pb-24">
      <div className="isolate flex max-w-sm flex-col items-center text-center">
        <RingsMark />
        <h2 className="mt-7 text-xl font-semibold tracking-tight">Plan with milestones</h2>
        <p className="mt-2 text-sm leading-relaxed text-balance text-muted">
          Group issues toward a release or a goal, give it dates, and watch its ring fill as issues get done.
        </p>
        <button type="button" className={`${buttonClass} mt-6`} onClick={onCreate}>
          Create a milestone
        </button>
        <p className="mt-3 text-xs text-faint">
          Then press <kbd className="rounded border border-line px-1 font-mono text-[11px] text-muted">M</kbd> on an issue to add it.
        </p>
      </div>
    </div>
  );
}
