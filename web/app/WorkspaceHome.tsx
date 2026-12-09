import { Navigate } from '@tanstack/react-router';
import { useState } from 'react';
import { NewProjectDialog } from '../projects/NewProjectDialog';
import { firstActiveProject } from '../../shared/queries';
import { useSync, useView } from '../sync/react';
import { buttonClass } from '../ui/classes';
import { Logo } from '../ui/screens';
import { canAdmin, useRole } from './useRole';

export function WorkspaceHome() {
  const { workspace } = useSync();
  const first = useView(firstActiveProject, []);
  const [creating, setCreating] = useState(false);
  const admin = canAdmin(useRole());
  // Archived projects are a last resort: the home opens the first active (or paused) one.
  if (first) return <Navigate to="/w/$slug/p/$key" params={{ slug: workspace.slug, key: first.key }} replace />;
  return (
    <div className="grid min-h-full place-items-center px-6 py-16">
      <div className="isolate flex max-w-sm flex-col items-center text-center">
        <span className="relative mb-6" aria-hidden>
          <span className="absolute -inset-8 -z-10 rounded-full bg-violet/25 blur-3xl" />
          <Logo size={56} glow />
        </span>
        {admin ? (
          <>
            <h1 className="mb-2 text-xl font-semibold tracking-tight">Create your first project</h1>
            <p className="mb-6 text-sm text-muted text-balance">One project per repo. Each gets its own issue prefix, like APP-12.</p>
            <button type="button" className={buttonClass} onClick={() => setCreating(true)}>
              Create a project
            </button>
          </>
        ) : (
          // A member sees no project: there may be none, or none they have been added to (SLATE-93). Which, they can't
          // be told, and they can't create one either.
          <p className="text-sm text-muted text-balance">You haven&apos;t been added to any projects in {workspace.name} yet. Ask an admin.</p>
        )}
        {creating && <NewProjectDialog onClose={() => setCreating(false)} />}
      </div>
    </div>
  );
}
