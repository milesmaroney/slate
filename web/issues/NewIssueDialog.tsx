import { useEffect, useState, type FormEvent } from 'react';
import { formatIssueId, newId } from '../../shared/ids';
import { PRIORITIES, PRIORITY_LABELS, type Priority, type ProjectRow } from '../../shared/schema';
import { firstActiveProject, issueTypesList, milestonesFor, statusesFor } from '../../shared/queries';
import { getPaletteContext } from '../palette/context';
import { useShortcut } from '../shortcuts/useShortcut';
import { useSync, useView } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';
import { closeNewIssue, openNewIssue, useNewIssueRequest } from './newIssue';

/**
 * The workspace's one New issue dialog, opened through `openNewIssue`. It goes to the requested project, else the
 * first project. `C` opens it for the project in view (the palette context's project).
 */
export function NewIssueHost() {
  const req = useNewIssueRequest();
  const project = useView(
    (s) => {
      if (!req) return undefined;
      const parent = req.parentId ? s.get('issues', req.parentId) : undefined;
      const projectId = parent ? parent.projectId : req.projectId;
      const asked = projectId ? s.get('projects', projectId) : undefined;
      return asked && asked.deletedAt === null ? asked : firstActiveProject(s);
    },
    [req],
  );
  useShortcut(
    {
      keys: 'c', scope: 'global', group: 'General', label: 'New issue',
      run: () => {
        const { projectId, milestoneId } = getPaletteContext();
        openNewIssue({ projectId, milestoneId });
      },
    },
    [],
  );
  const missing = req !== null && !project;
  useEffect(() => {
    if (!missing) return;
    toast('Create a project first.');
    closeNewIssue();
  }, [missing]);
  if (!req || !project) return null;
  const { seq, projectId: _, ...preset } = req;
  return <NewIssueDialog key={seq} project={project} {...preset} onClose={closeNewIssue} />;
}

/**
 * `statusId`, `typeId`, `priority` and `milestoneId` preselect those fields (a board column's `+`, a milestone page);
 * unknown ids fall back to the defaults. `parentId` makes it a sub-issue (palette "Add sub-issue"), with the parent's
 * live labels. The Milestone field shows only when the project has milestones.
 */
export function NewIssueDialog({ project, onClose, ...preset }: {
  project: ProjectRow; onClose(): void; statusId?: string; typeId?: string; priority?: Priority; parentId?: string; milestoneId?: string | null;
}) {
  const { client } = useSync();
  const parent = useView(
    (s) => {
      const row = preset.parentId ? s.get('issues', preset.parentId) : undefined;
      const key = row && s.get('projects', row.projectId)?.key;
      if (!row || !key) return null;
      return { id: row.id, label: formatIssueId(key, row.number), title: row.title, labelIds: row.labelIds.filter((id) => s.get('labels', id)?.deletedAt === null) };
    },
    [preset.parentId],
  );
  const statuses = useView((s) => statusesFor(s, project.id), [project.id]);
  const types = useView(issueTypesList, []);
  const milestones = useView((s) => milestonesFor(s, project.id), [project.id]);
  const [title, setTitle] = useState('');
  const [statusId, setStatusId] = useState(
    () => (statuses.find((s) => s.id === preset.statusId) ?? statuses.find((s) => s.category === 'unstarted') ?? statuses[0])?.id ?? '',
  );
  const [typeId, setTypeId] = useState(() => (types.find((t) => t.id === preset.typeId) ?? types.find((t) => t.name === 'Task') ?? types[0])?.id ?? '');
  const [priority, setPriority] = useState<Priority>(preset.priority ?? 0);
  const [milestoneId, setMilestoneId] = useState(() => milestones.find((m) => m.id === preset.milestoneId)?.id ?? '');
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    try {
      client.mutate('issue.create', {
        id: newId(), projectId: project.id, title, statusId, typeId, priority, milestoneId: milestoneId || null,
        ...(parent && { parentId: parent.id, labelIds: parent.labelIds }),
      });
      onClose();
    } catch (err) {
      setError(messageOf(err));
    }
  }

  return (
    <Dialog title="New issue" onClose={onClose}>
      <form onSubmit={submit}>
        {parent && (
          <p className="mb-3 truncate text-xs text-muted">
            Sub-issue of <span className="font-mono text-faint">{parent.label}</span> <span className="text-fg">{parent.title}</span>
          </p>
        )}
        <Field label="Title">
          <input className={inputClass} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Type">
            <select className={inputClass} value={typeId} onChange={(e) => setTypeId(e.target.value)}>
              {types.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Status">
            <select className={inputClass} value={statusId} onChange={(e) => setStatusId(e.target.value)}>
              {statuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Priority">
            <select className={inputClass} value={priority} onChange={(e) => setPriority(Number(e.target.value) as Priority)}>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {milestones.length > 0 && (
          <Field label="Milestone">
            <select className={inputClass} value={milestoneId} onChange={(e) => setMilestoneId(e.target.value)}>
              <option value="">No milestone</option>
              {milestones.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </Field>
        )}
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
            Create issue
          </button>
        </div>
      </form>
    </Dialog>
  );
}
