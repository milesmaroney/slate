import { useId, useState } from 'react';
import { newId } from '../../shared/ids';
import { lastRequiredReason } from '../../shared/mutators/status';
import { statusesFor } from '../../shared/queries';
import { STATUS_CATEGORIES, type ProjectRow, type StatusCategory, type StatusRow } from '../../shared/schema';
import { CATEGORY_COLOR, CATEGORY_LABEL } from '../../shared/view-query';
import { AdminOnly } from '../app/AdminOnly';
import { StatusIcon } from '../issues/pickers/icons';
import { useSync, useView } from '../sync/react';
import { ColorButton } from '../ui/ColorPicker';
import { AddRow, NO_USAGE, attempt, usageBy, type Usage, attemptOrToast, DeleteButton, MoveIssuesDialog, NameField, SortableRow, SortableRows, RowEnd, UsageCount, moveNeighbours } from '../ui/SettingsRows';

/**
 * The project's statuses by category (Backlog, Todo, In Progress, Done, Canceled). Within a category rows reorder by
 * drag; each row renames inline, recolours from its dot, changes category, and deletes into a target status. The last
 * Todo-type and Done-type status can't be deleted or moved out of its category.
 */
export function StatusEditor({ project }: { project: ProjectRow }) {
  const { client } = useSync();
  const statuses = useView((s) => statusesFor(s, project.id), [project.id]);
  // Trashed issues move on delete too; the row counts live ones.
  const usage = useView((s) => usageBy(s.find('issues', { projectId: project.id }), (i) => i.statusId), [project.id]);
  const idPrefix = useId();
  const [deleting, setDeleting] = useState<StatusRow | null>(null);

  /** Why this status can't leave its category (deleted or moved): the mutator's own rule, shown up front. */
  const lastReason = (st: StatusRow) => lastRequiredReason(project.name, statuses, st);
  const allIds = statuses.map((s) => s.id);

  return (
    <AdminOnly>
      <div className="flex flex-col gap-5">
        {STATUS_CATEGORIES.map((category) => {
          const rows = statuses.filter((s) => s.category === category);
          const ids = rows.map((s) => s.id);
          const headingId = `${idPrefix}-${category}`;
          return (
            <div key={category} role="group" aria-labelledby={headingId}>
              <h3 id={headingId} className="mb-1 flex items-center gap-2 px-1 text-[11px] font-semibold tracking-[0.08em] text-faint uppercase">
                <StatusIcon category={category} color={CATEGORY_COLOR[category]} className="size-3" />
                {CATEGORY_LABEL[category]}
              </h3>
              <SortableRows
                label={`${CATEGORY_LABEL[category]} statuses`}
                ids={ids}
                nameOf={(id) => rows.find((r) => r.id === id)?.name ?? 'status'}
                onMove={(from, to) =>
                  attemptOrToast(() => client.mutate('status.reorder', { id: ids[from], ...moveNeighbours(allIds, allIds.indexOf(ids[from]), allIds.indexOf(ids[to])) }))
                }
              >
                {rows.map((st) => (
                  <SortableRow key={st.id} id={st.id} name={st.name}>
                    <ColorButton color={st.color} label={`Colour of ${st.name}`} onPick={(color) => attemptOrToast(() => client.mutate('status.update', { id: st.id, color }))}>
                      <StatusIcon category={st.category} color={st.color} />
                    </ColorButton>
                    <NameField name={st.name} label={`Name of ${st.name}`} onCommit={(name) => attemptOrToast(() => client.mutate('status.update', { id: st.id, name }))} />
                    <RowEnd>
                      <UsageCount count={usage.get(st.id)?.live ?? 0} />
                      <CategorySelect status={st} lockedReason={lastReason(st)} onChange={(c) => attemptOrToast(() => client.mutate('status.update', { id: st.id, category: c }))} />
                      <DeleteButton name={st.name} reason={lastReason(st)} onClick={() => setDeleting(st)} />
                    </RowEnd>
                  </SortableRow>
                ))}
              </SortableRows>
              <AddRow
                label="Add status"
                inset
                inputLabel="New status name"
                placeholder={`New ${CATEGORY_LABEL[category]} status`}
                onCreate={(name) => attempt(() => client.mutate('status.create', { id: newId(), projectId: project.id, name, color: CATEGORY_COLOR[category], category }))}
              />
            </div>
          );
        })}
        {deleting && (
          <DeleteStatusDialog
            status={deleting}
            statuses={statuses}
            usage={usage.get(deleting.id) ?? NO_USAGE}
            onConfirm={(targetStatusId) => attempt(() => client.mutate('status.delete', { id: deleting.id, targetStatusId }))}
            onClose={() => setDeleting(null)}
          />
        )}
      </div>
    </AdminOnly>
  );
}

/** The category select. The last Todo-type or Done-type status keeps its category, and says why. */
function CategorySelect({ status, lockedReason, onChange }: { status: StatusRow; lockedReason: string | null; onChange(c: StatusCategory): void }) {
  return (
    <select
      aria-label={`Category of ${status.name}`}
      title={lockedReason ?? undefined}
      value={status.category}
      onChange={(e) => onChange(e.target.value as StatusCategory)}
      className="h-9 w-32 shrink-0 md:h-7 md:w-[6.5rem] cursor-pointer rounded-md border border-transparent bg-transparent px-1.5 text-base text-muted outline-none md:text-xs transition-colors hover:border-line hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
    >
      {STATUS_CATEGORIES.map((c) => (
        <option key={c} value={c} disabled={!!lockedReason && c !== status.category}>
          {CATEGORY_LABEL[c]}
        </option>
      ))}
    </select>
  );
}

/** "Move N issues to…": the other statuses, grouped by category, defaulting to the first in the same category. */
function DeleteStatusDialog({ status, statuses, usage, onConfirm, onClose }: {
  status: StatusRow; statuses: StatusRow[]; usage: Usage; onConfirm(targetId: string): string | null; onClose(): void;
}) {
  const others = statuses.filter((s) => s.id !== status.id);
  const byCategory = STATUS_CATEGORIES.flatMap((c) => others.filter((s) => s.category === c));
  const fallback = others.find((s) => s.category === status.category) ?? others.find((s) => s.category === 'unstarted') ?? others[0];
  return (
    <MoveIssuesDialog
      title="Delete status"
      name={status.name}
      usage={usage}
      options={byCategory.map((s) => ({ id: s.id, label: s.name, group: CATEGORY_LABEL[s.category] }))}
      defaultId={fallback?.id ?? ''}
      confirmLabel="Delete status"
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}
