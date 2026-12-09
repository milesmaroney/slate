import type { ProjectRow } from '../../shared/schema';
import { LockIcon } from '../app/icons';
import { Tooltip } from '../ui/primitives';

/** The lock's tooltip and accessible name (SLATE-93). */
export const RESTRICTED_TIP = 'Only people added can see this';

/**
 * A small lock beside a restricted project's name (sidebar, phone drawer, project header), shown to everyone who sees
 * the project. Nothing for an open one. The tooltip is desktop only; the name is on the icon for screen readers.
 */
export function ProjectLock({ project, className = 'size-3' }: { project: Pick<ProjectRow, 'visibility'>; className?: string }) {
  if (project.visibility !== 'restricted') return null;
  return (
    <Tooltip label={RESTRICTED_TIP}>
      <span role="img" aria-label={RESTRICTED_TIP} className="inline-grid shrink-0 place-items-center text-faint">
        <LockIcon className={className} />
      </span>
    </Tooltip>
  );
}

/** The project's emoji if it has one, else its colour as a glowing square. */
export function ProjectMark({ project, size = 'sm' }: { project: Pick<ProjectRow, 'icon' | 'color'>; size?: 'sm' | 'lg' }) {
  if (project.icon) {
    return (
      <span className={`grid shrink-0 place-items-center leading-none ${size === 'lg' ? 'size-6 text-xl' : 'size-4 text-[13px]'}`} aria-hidden>
        {project.icon}
      </span>
    );
  }
  return (
    <span className={`grid shrink-0 place-items-center ${size === 'lg' ? 'size-3' : 'size-4'}`} aria-hidden>
      <span className={size === 'lg' ? 'size-3 rounded-[4px]' : 'size-2 rounded-[3px]'} style={{ background: project.color, boxShadow: `0 0 ${size === 'lg' ? 12 : 8}px ${project.color}` }} />
    </span>
  );
}
