import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { newId } from '../../shared/ids';
import type { MilestoneRow } from '../../shared/schema';
import { useSync, useView } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';

/** New milestone in `projectId`, or Edit when `milestoneId` names one. */
export interface MilestoneDialogRequest { projectId: string; milestoneId?: string }

/** One milestone dialog for the workspace: the Milestones tab, a card's menu and the palette open it through here. */
let current: (MilestoneDialogRequest & { seq: number }) | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openMilestoneDialog(req: MilestoneDialogRequest): void {
  current = { ...req, seq: ++seq };
  emit();
}

function closeMilestoneDialog(): void {
  current = null;
  emit();
}

export function MilestoneDialogHost() {
  const req = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => current,
  );
  const milestone = useView((s) => (req?.milestoneId ? s.get('milestones', req.milestoneId) : undefined), [req?.milestoneId]);
  if (!req) return null;
  // A milestone deleted while its Edit dialog was open: nothing left to edit.
  if (req.milestoneId && (!milestone || milestone.deletedAt !== null)) return null;
  return <MilestoneDialog key={req.seq} projectId={req.projectId} milestone={milestone} onClose={closeMilestoneDialog} />;
}

const dateInputClass = `${inputClass} tabular`;

/** Name, start and target dates, and a description. Dates are optional; the start must not be after the target. */
function MilestoneDialog({ projectId, milestone, onClose }: { projectId: string; milestone?: MilestoneRow; onClose(): void }) {
  const { client } = useSync();
  const [name, setName] = useState(milestone?.name ?? '');
  const [startDate, setStartDate] = useState(milestone?.startDate ?? '');
  const [targetDate, setTargetDate] = useState(milestone?.targetDate ?? '');
  const [description, setDescription] = useState(milestone?.description ?? '');
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    const fields = { name: name.trim(), startDate: startDate || null, targetDate: targetDate || null, description };
    try {
      if (milestone) {
        // Only what changed, so an edit never writes back a value someone else has since changed.
        const changed = Object.fromEntries(Object.entries(fields).filter(([k, v]) => milestone[k as keyof typeof fields] !== v));
        if (Object.keys(changed).length > 0) client.mutate('milestone.update', { id: milestone.id, ...changed });
      } else {
        client.mutate('milestone.create', { id: newId(), projectId, ...fields });
      }
      onClose();
    } catch (err) {
      setError(messageOf(err));
    }
  }

  return (
    <Dialog title={milestone ? 'Edit milestone' : 'New milestone'} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Name">
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Beta" autoFocus />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Start date">
            <input type="date" className={dateInputClass} value={startDate} max={targetDate || undefined} onChange={(e) => setStartDate(e.target.value)} />
          </Field>
          <Field label="Target date">
            <input type="date" className={dateInputClass} value={targetDate} min={startDate || undefined} onChange={(e) => setTargetDate(e.target.value)} />
          </Field>
        </div>
        <Field label="Description">
          <textarea className={`${inputClass} min-h-20 resize-y`} rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this milestone delivers" />
        </Field>
        {error && (
          <p role="alert" className="mb-3 text-sm text-rose">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={buttonClass}>
            {milestone ? 'Save' : 'Create milestone'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const issuesWord = (n: number) => (n === 1 ? '1 issue' : `${n} issues`);

/**
 * Confirms deleting a milestone. Its issues (trashed ones too) stay in the project, without a milestone. `onDeleted`
 * runs instead of the delete itself when given (the milestone page leaves first, then deletes).
 */
export function DeleteMilestoneDialog({ milestone, onClose, onDeleted }: { milestone: MilestoneRow; onClose(): void; onDeleted?(): void }) {
  const { client } = useSync();
  const count = useView((s) => s.find('issues', { milestoneId: milestone.id }).filter((i) => i.deletedAt === null).length, [milestone.id]);
  const remove = () => {
    if (onDeleted) {
      onClose();
      onDeleted();
      return;
    }
    try {
      client.mutate('milestone.delete', { id: milestone.id });
      onClose();
    } catch (e) {
      toast(messageOf(e));
    }
  };
  return (
    <Dialog title="Delete milestone" onClose={onClose}>
      <p className="text-sm leading-relaxed text-muted">
        <span className="font-medium text-fg">{milestone.name}</span> will be deleted.{' '}
        {count > 0 ? `Its ${issuesWord(count)} stay in the project, without a milestone.` : 'No issues are in it.'}
      </p>
      <div className="mt-6 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="rounded-lg bg-rose/90 px-3.5 py-2 text-sm font-semibold text-ink transition hover:bg-rose" onClick={remove}>
          Delete milestone
        </button>
      </div>
    </Dialog>
  );
}
