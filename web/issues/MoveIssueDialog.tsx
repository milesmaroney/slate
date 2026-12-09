import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { formatIssueId, newId } from '../../shared/ids';
import { matchingStatus } from '../../shared/mutators/issue';
import { findIssue, projectChoiceLabel, projectsArchivedLast, statusesFor } from '../../shared/queries';
import type { IssueRow, ProjectRow, StatusRow } from '../../shared/schema';
import { useSync, useView } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';

/** One Move dialog for the workspace: Issue actions and the palette open it through `openMoveIssue`. */
let target: { issueId: string; seq: number } | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openMoveIssue(issueId: string): void {
  target = { issueId, seq: ++seq };
  emit();
}

function closeMoveIssue(): void {
  target = null;
  emit();
}

function useMoveRequest() {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => target,
  );
}

export function MoveIssueHost() {
  const req = useMoveRequest();
  const found = useView(
    (s) => {
      const issue = req ? s.get('issues', req.issueId) : undefined;
      const project = issue && s.get('projects', issue.projectId);
      return issue && project && issue.deletedAt === null ? { issue, project } : null;
    },
    [req],
  );
  // The issue went away (trashed here or by someone else): the request ends, so a restore doesn't reopen the dialog.
  const gone = req !== null && !found;
  useEffect(() => {
    if (gone) closeMoveIssue();
  }, [gone]);
  if (!req || !found) return null;
  return <MoveIssueDialog key={req.seq} issue={found.issue} project={found.project} onClose={closeMoveIssue} />;
}

/** The status preselected for a project: the one the move would map to (same name, else same category), else its default. */
function defaultStatus(statuses: readonly StatusRow[], from: StatusRow | undefined): string {
  const mapped = from && matchingStatus(statuses, from);
  return (mapped ?? statuses.find((s) => s.category === 'unstarted') ?? statuses[0])?.id ?? '';
}

/**
 * Move to project: a project (any but the current one) and the status it lands in, preselected to what the move maps to.
 * The issue gets its next number there from the server; meanwhile it is KEY-?, so an open issue page follows it by id
 * (and IssueDetail swaps in the new KEY-n once it arrives). The old ID keeps resolving to it.
 */
function MoveIssueDialog({ issue, project, onClose }: { issue: IssueRow; project: ProjectRow; onClose(): void }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const { ref } = useParams({ strict: false }) as { ref?: string };
  const projects = useView((s) => projectsArchivedLast(s).filter((p) => p.id !== project.id), [project.id]);
  const current = useView((s) => s.get('statuses', issue.statusId), [issue.statusId]);
  const [projectId, setProjectId] = useState(() => projects[0]?.id ?? '');
  const statuses = useView((s) => (projectId ? statusesFor(s, projectId) : []), [projectId]);
  const [statusId, setStatusId] = useState(() => defaultStatus(statuses, current));
  const [error, setError] = useState<string | null>(null);
  const onThisIssuesPage = useView((s) => (ref ? findIssue(s, ref)?.id === issue.id : false), [ref, issue.id]);
  const idText = formatIssueId(project.key, issue.number);

  const pickProject = (id: string) => {
    setProjectId(id);
    setError(null);
    // The status list is the new project's; preselect what the move would map to there.
    setStatusId('');
  };
  const effectiveStatus = statuses.some((s) => s.id === statusId) ? statusId : defaultStatus(statuses, current);

  function submit(e: FormEvent) {
    e.preventDefault();
    const dest = projects.find((p) => p.id === projectId);
    if (!dest) return;
    try {
      client.mutate('issue.move', { id: issue.id, projectId: dest.id, statusId: effectiveStatus || undefined, aliasId: newId() });
    } catch (err) {
      setError(messageOf(err));
      return;
    }
    onClose();
    toast(`Moved ${idText} to ${dest.key}`);
    if (onThisIssuesPage) void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: issue.id } });
  }

  return (
    <Dialog title={`Move ${idText}`} onClose={onClose}>
      <form onSubmit={submit}>
        <p className="mb-4 truncate text-sm text-muted">{issue.title}</p>
        {projects.length === 0 ? (
          <p className="mb-4 text-sm text-faint">There is no other project to move it to.</p>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <Field label="Project">
              <select className={inputClass} value={projectId} onChange={(e) => pickProject(e.target.value)}>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {projectChoiceLabel(p)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Status">
              <select className={inputClass} value={effectiveStatus} onChange={(e) => setStatusId(e.target.value)}>
                {statuses.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        )}
        <p className="mb-4 text-xs text-faint">
          It gets a new ID there; <span className="font-mono">{idText}</span> keeps pointing to it. Labels that belong to {project.name} come off.
        </p>
        {error && (
          <p role="alert" className="mb-3 text-sm text-rose">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={buttonClass} disabled={projects.length === 0}>
            Move
          </button>
        </div>
      </form>
    </Dialog>
  );
}
