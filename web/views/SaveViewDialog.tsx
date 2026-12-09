import { useNavigate } from '@tanstack/react-router';
import { useId, useState, type FormEvent } from 'react';
import { newId } from '../../shared/ids';
import type { StoredViewQuery } from '../../shared/schema';
import type { ViewQuery } from '../../shared/view-query';
import { normalizeFilters } from '../../shared/view-schema';
import { useSync, useView } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf } from '../ui/toast';
import { revealViews } from '../app/SidebarViews';
import { canAdmin, useRole } from '../app/useRole';
import { widenToWorkspace } from './filterFields';

type Scope = 'project' | 'workspace';

/** What a view stores of a query: its project lives on the view row; sub-issues shown is the default, left out. */
export const storedQuery = (q: ViewQuery): StoredViewQuery => ({
  filters: normalizeFilters(q.filters),
  groupBy: q.groupBy,
  orderBy: q.orderBy,
  layout: q.layout,
  ...(q.showSubIssues === false ? { showSubIssues: false } : {}),
});

const radioClass =
  'flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-line px-3 text-sm text-muted transition has-checked:border-violet/50 has-checked:bg-violet/[0.08] has-checked:text-fg has-focus-visible:ring-2 has-focus-visible:ring-violet/50 md:min-h-9';

/**
 * Saves `query` as a new view: a name, and a scope of This project (when there is one) or the whole workspace. Opens
 * the new view on save. Save view on a project page, and Save as new on a view page, both open it.
 */
export function SaveViewDialog({ query, projectId, onClose }: {
  query: StoredViewQuery;
  /** The project in view; null on a workspace view, which can only be saved for the workspace. */
  projectId: string | null;
  onClose(): void;
}) {
  const { client, replica, workspace } = useSync();
  const navigate = useNavigate();
  const project = useView((s) => (projectId ? s.get('projects', projectId) : undefined), [projectId]);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<Scope>(projectId ? 'project' : 'workspace');
  const [error, setError] = useState<string | null>(null);
  const radioName = useId();
  // Workspace views are admin-only (SLATE-93): a member saves for this project only.
  const admin = canAdmin(useRole());

  function submit(e: FormEvent) {
    e.preventDefault();
    const id = newId();
    try {
      // Saved for the workspace from a project: its statuses and labels stand for every project's of the same name.
      const filters = scope === 'workspace' && projectId ? widenToWorkspace(replica.view, query.filters) : query.filters;
      client.mutate('view.create', { id, name, projectId: scope === 'project' ? projectId : null, query: { ...query, filters } });
    } catch (err) {
      setError(messageOf(err));
      return;
    }
    onClose();
    revealViews();
    void navigate({ to: '/w/$slug/v/$viewId', params: { slug: workspace.slug, viewId: id } });
  }

  return (
    <Dialog title="Save view" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Name">
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="In flight" autoFocus />
        </Field>
        {projectId && admin ? (
          <fieldset className="mb-3">
            <legend className="mb-1.5 text-xs font-medium text-muted">Show issues from</legend>
            <div className="grid gap-1.5">
              <label className={radioClass}>
                <input type="radio" name={radioName} checked={scope === 'project'} onChange={() => setScope('project')} className="accent-violet" />
                This project
                {project && <span className="ml-auto truncate text-xs text-faint">{project.name}</span>}
              </label>
              <label className={radioClass}>
                <input type="radio" name={radioName} checked={scope === 'workspace'} onChange={() => setScope('workspace')} className="accent-violet" />
                Workspace (all projects)
              </label>
            </div>
          </fieldset>
        ) : projectId ? (
          <p className="mb-3 text-xs text-faint">Shows issues from {project?.name ?? 'this project'}.</p>
        ) : (
          <p className="mb-3 text-xs text-faint">Shows issues from every project in the workspace.</p>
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
            Save view
          </button>
        </div>
      </form>
    </Dialog>
  );
}
