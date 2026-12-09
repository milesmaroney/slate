import { useState } from 'react';
import { labelColorFor } from '../../shared/defaults';
import { newId } from '../../shared/ids';
import { live } from '../../shared/mutators/common';
import type { LabelRow } from '../../shared/schema';
import { AdminOnly } from '../app/AdminOnly';
import { useSync, useView } from '../sync/react';
import { ColorButton } from '../ui/ColorPicker';
import { AddRow, attempt, attemptOrToast, DeleteButton, NameField, RowEnd, UsageCount, dangerButtonClass, rowClass } from '../ui/SettingsRows';
import { ghostButtonClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';

/**
 * The labels of one scope: a project's own labels (`projectId`), or the workspace-wide ones (null). Each renames
 * inline, recolours from its dot, and deletes after a confirm that says how many issues lose it. "Add label" adds one.
 * Workspace labels are admin-only (SLATE-93, "Workspace-wide labels and views become admin-only"): a member sees them
 * disabled, with the reason. Project labels stay member-level.
 */
export function LabelEditor({ projectId, emptyText }: { projectId: string | null; emptyText: string }) {
  const { client } = useSync();
  const labels = useView((s) => live(s.find('labels', { projectId })).sort((a, b) => a.name.localeCompare(b.name)), [projectId]);
  // Live issues carrying each label (deleting one also strips it from trashed issues; the wording counts live ones).
  const counts = useView((s) => {
    const m = new Map<string, number>();
    for (const i of s.find('issues')) if (i.deletedAt === null) for (const id of i.labelIds) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, []);
  const [deleting, setDeleting] = useState<LabelRow | null>(null);

  const body = (
    <div>
      {labels.length === 0 ? (
        <p className="px-2.5 pb-1 text-sm text-faint">{emptyText}</p>
      ) : (
        <ul aria-label="Labels" className="flex flex-col gap-px">
          {labels.map((l) => (
            <li key={l.id} className={`${rowClass} pl-1`}>
              <ColorButton color={l.color} label={`Colour of ${l.name}`} onPick={(color) => attemptOrToast(() => client.mutate('label.update', { id: l.id, color }))} />
              <NameField name={l.name} label={`Name of ${l.name}`} onCommit={(name) => attemptOrToast(() => client.mutate('label.update', { id: l.id, name }))} />
              <RowEnd>
                <UsageCount count={counts.get(l.id) ?? 0} />
                <DeleteButton name={l.name} onClick={() => setDeleting(l)} />
              </RowEnd>
            </li>
          ))}
        </ul>
      )}
      <AddRow
        label="Add label"
        inputLabel="New label name"
        placeholder="Label name"
        onCreate={(name) => attempt(() => client.mutate('label.create', { id: newId(), name, color: labelColorFor(name), projectId }))}
      />
      {deleting && (
        <DeleteLabelDialog
          label={deleting}
          count={counts.get(deleting.id) ?? 0}
          onConfirm={() => attempt(() => client.mutate('label.delete', { id: deleting.id }))}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  );
  return projectId === null ? <AdminOnly>{body}</AdminOnly> : body;
}

function DeleteLabelDialog({ label, count, onConfirm, onClose }: { label: LabelRow; count: number; onConfirm(): string | null; onClose(): void }) {
  const [error, setError] = useState<string | null>(null);
  const remove = () => {
    const problem = onConfirm();
    if (problem) setError(problem);
    else onClose();
  };
  return (
    <Dialog title="Delete label" onClose={onClose}>
      <p className="text-sm leading-relaxed text-muted">
        {count > 0 ? `Remove "${label.name}" from ${count === 1 ? '1 issue' : `${count} issues`}?` : `Delete "${label.name}"? No issues use it.`}
      </p>
      {error && (
        <p role="alert" className="mt-3 text-sm text-rose">
          {error}
        </p>
      )}
      <div className="mt-6 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={dangerButtonClass} onClick={remove}>
          Delete label
        </button>
      </div>
    </Dialog>
  );
}
