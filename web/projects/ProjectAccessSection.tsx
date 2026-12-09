import { useId, useState } from 'react';
import type { Visibility } from '../../shared/access';
import type { MemberRow, ProjectRow } from '../../shared/schema';
import { LockIcon } from '../app/icons';
import { canAdmin, useRole } from '../app/useRole';
import { useSync } from '../sync/react';
import { SettingsSection, attemptOrToast, dangerButtonClass } from '../ui/SettingsRows';
import { ghostButtonClass } from '../ui/classes';
import { CommandMenu, Dialog, Popover } from '../ui/primitives';
import { useProjectAccess } from './useProjectAccess';

/** The line under the access list, for admins and members alike. */
export const ADMINS_ALWAYS = 'Admins and the owner can always see this project.';

const visibilityLabel = (v: Visibility, workspaceName: string) => (v === 'open' ? `Everyone in ${workspaceName}` : 'Only admins and people you add');

const radioClass =
  'flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-line px-3 text-sm text-muted transition has-checked:border-violet/50 has-checked:bg-violet/[0.08] has-checked:text-fg has-focus-visible:ring-2 has-focus-visible:ring-violet/50 md:min-h-9';

/**
 * Who can see a project: "Everyone in {workspace}" or "Only admins and people you add", as two radios (arrow keys move
 * and pick, as native radios do). Project settings and the New project dialog both use it (team workspaces only).
 */
export function VisibilityChoice({ value, onChange, legend = 'Who can see it' }: { value: Visibility; onChange(v: Visibility): void; legend?: string }) {
  const { workspace } = useSync();
  const name = useId();
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1.5 text-xs font-medium text-muted">{legend}</legend>
      <div className="grid gap-1.5">
        {(['open', 'restricted'] as const).map((v) => (
          <label key={v} className={radioClass}>
            <input type="radio" name={name} value={v} checked={value === v} onChange={() => onChange(v)} className="accent-violet" />
            <span className="min-w-0 flex-1">{visibilityLabel(v, workspace.name)}</span>
            {v === 'restricted' && <LockIcon className="size-3.5 text-faint" />}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * Project settings → Access (team workspaces only; SLATE-93). Admins and the owner choose who can see the project, and
 * for a restricted one add and remove people; restricting asks first, naming who will lose access. Members see who
 * has access, with no controls. Display only: the server checks every change (`project.setVisibility`, `addMember`,
 * `removeMember` are admin-level).
 */
export function ProjectAccessSection({ project }: { project: ProjectRow }) {
  const { client, workspace } = useSync();
  const admin = canAdmin(useRole());
  const { visibility, members, candidates } = useProjectAccess(project.id);
  const [confirming, setConfirming] = useState(false);
  const restricted = visibility === 'restricted';

  const setVisibility = (next: Visibility) => {
    if (next === visibility) return;
    // Restricting takes the project away from everyone not added; with nobody to lose it, there is nothing to confirm.
    if (next === 'restricted' && candidates.length > 0) setConfirming(true);
    else attemptOrToast(() => client.mutate('project.setVisibility', { id: project.id, visibility: next }));
  };
  const remove = (m: MemberRow) => attemptOrToast(() => client.mutate('project.removeMember', { projectId: project.id, userId: m.id }));

  return (
    <SettingsSection title="Access" description={`Who can see ${project.name} and its issues.`}>
      {admin ? (
        <VisibilityChoice value={visibility} onChange={setVisibility} />
      ) : (
        <p className="flex items-center gap-2 text-sm text-fg">
          {restricted && <LockIcon className="size-3.5 text-faint" />}
          {restricted ? 'Only admins and people added can see this project.' : `Everyone in ${workspace.name} can see this project.`}
        </p>
      )}
      {restricted && (
        <div className="mt-5">
          <div className="mb-1 flex min-h-9 items-center justify-between gap-3">
            <h3 className="text-xs font-medium text-muted">People added</h3>
            {admin && <AddPeople project={project} candidates={candidates} />}
          </div>
          {members.length === 0 ? (
            <p className="py-2 text-sm text-faint">Nobody added yet.</p>
          ) : (
            <ul aria-label="People added" className="divide-y divide-wash/[0.06]">
              {members.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
                  <span className="font-medium">{m.name}</span>
                  <span className="min-w-0 truncate text-xs text-faint">{m.email}</span>
                  {admin && (
                    <button type="button" aria-label={`Remove ${m.name} from ${project.name}`} className={`${ghostButtonClass} ml-auto`} onClick={() => remove(m)}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="mt-4 text-xs text-faint">{ADMINS_ALWAYS}</p>
      {confirming && <RestrictDialog project={project} losing={candidates} onClose={() => setConfirming(false)} />}
    </SettingsSection>
  );
}

/** "Add people": a picker of current members (role member) not yet added. It stays open to add several. */
function AddPeople({ project, candidates }: { project: ProjectRow; candidates: MemberRow[] }) {
  const { client } = useSync();
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      label="Add people"
      align="end"
      trigger={
        <button type="button" className={`${ghostButtonClass} py-1.5`}>
          Add people
        </button>
      }
    >
      <CommandMenu
        label="Add people"
        placeholder="Add people…"
        keepOpen
        emptyText={candidates.length === 0 ? "Everyone who isn't an admin is added." : 'No matches.'}
        items={candidates.map((m) => ({ id: m.id, label: m.name, hint: <span className="truncate text-xs text-faint">{m.email}</span>, keywords: [m.email], value: m.id }))}
        onSelect={(item) => attemptOrToast(() => client.mutate('project.addMember', { projectId: project.id, userId: item.value }))}
      />
    </Popover>
  );
}

/** Confirms restricting, naming the people who will lose access (current members, role member, not added). */
function RestrictDialog({ project, losing, onClose }: { project: ProjectRow; losing: MemberRow[]; onClose(): void }) {
  const { client } = useSync();
  const restrict = () => {
    if (attemptOrToast(() => client.mutate('project.setVisibility', { id: project.id, visibility: 'restricted' }))) onClose();
  };
  return (
    <Dialog title={`Restrict ${project.name}?`} onClose={onClose}>
      <p className="text-sm leading-relaxed text-muted">
        {losing.length === 1 ? '1 person loses access' : `${losing.length} people lose access`} until you add them:
      </p>
      <ul aria-label="People who will lose access" className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-line px-3 py-1">
        {losing.map((m) => (
          <li key={m.id} className="flex flex-wrap items-baseline gap-x-2 py-1.5 text-sm">
            <span className="font-medium text-fg">{m.name}</span>
            <span className="text-xs text-faint">{m.email}</span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-faint">{ADMINS_ALWAYS}</p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className={ghostButtonClass} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={dangerButtonClass} onClick={restrict}>
          Restrict
        </button>
      </div>
    </Dialog>
  );
}
