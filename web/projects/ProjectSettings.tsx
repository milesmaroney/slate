import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import * as v from 'valibot';
import { newId } from '../../shared/ids';
import { Key, live } from '../../shared/mutators/common';
import { keyConflict } from '../../shared/mutators/project';
import type { ProjectRow } from '../../shared/schema';
import { AdminOnly } from '../app/AdminOnly';
import { useRole } from '../app/useRole';
import { useSync, useView } from '../sync/react';
import { HexField, PROJECT_SWATCHES, SwatchGroup } from '../ui/ColorPicker';
import { EditableText } from '../ui/EditableText';
import { SettingsSection, attemptOrToast } from '../ui/SettingsRows';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog, Tooltip } from '../ui/primitives';
import { messageOf } from '../ui/toast';
import { LabelEditor } from './LabelEditor';
import { MoveProjectDialog } from './MoveProjectDialog';
import { ProjectAccessSection } from './ProjectAccessSection';
import { useProject } from './ProjectIssues';
import { StatusEditor } from './StatusEditor';

/** The project's Settings tab: General, Key, Access (team workspaces), Statuses, Labels, and the Danger zone. */
export function ProjectSettings() {
  const project = useProject();
  // Who can see a project matters only where there is someone else to see it (SLATE-93).
  const team = useSync().workspace.kind === 'team';
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4 pb-24 md:gap-5 md:p-6 md:pb-24">
        <AdminOnly>
          <GeneralSection project={project} />
        </AdminOnly>
        <AdminOnly>
          <KeySection project={project} />
        </AdminOnly>
        {team && <ProjectAccessSection project={project} />}
        <SettingsSection title="Statuses" description="Drag to reorder within a category. Deleting a status moves its issues to another.">
          <StatusEditor project={project} />
        </SettingsSection>
        <ProjectLabels project={project} />
        <AdminOnly>
          <DangerZone project={project} />
        </AdminOnly>
      </div>
    </div>
  );
}

const fieldLabelClass = 'mb-1.5 block text-xs font-medium text-muted';

function GeneralSection({ project }: { project: ProjectRow }) {
  const { client } = useSync();
  const update = (patch: { name?: string; description?: string; color?: string; icon?: string | null }) =>
    attemptOrToast(() => client.mutate('project.update', { id: project.id, ...patch }));
  return (
    <SettingsSection title="General">
      <div className="grid gap-4 md:grid-cols-[1fr_auto] md:gap-x-6">
        <div>
          <span className={fieldLabelClass}>Name</span>
          <EditableText
            label="Project name"
            value={project.name}
            className={inputClass}
            onCommit={(name) => (name.trim() ? update({ name: name.trim() }) : false)}
          />
        </div>
        <IconField project={project} onChange={(icon) => update({ icon })} />
        <div className="md:col-span-2">
          <span className={fieldLabelClass}>Description</span>
          <EditableText
            label="Description"
            multiline
            rows={3}
            value={project.description}
            placeholder="What this project is for"
            className={`${inputClass} min-h-20 resize-y leading-relaxed`}
            onCommit={(description) => update({ description })}
          />
        </div>
        <div className="md:col-span-2">
          <span className={fieldLabelClass}>Colour</span>
          <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
            <div className="pt-0.5">
              <SwatchGroup label="Project colour" colors={PROJECT_SWATCHES} value={project.color} onPick={(color) => update({ color })} selectOnArrow />
            </div>
            <HexField value={project.color} onCommit={(color) => update({ color })} />
          </div>
        </div>
        <div className="md:col-span-2">
          <span className={fieldLabelClass}>State</span>
          <StateControl project={project} />
        </div>
      </div>
    </SettingsSection>
  );
}

/** An emoji (or a short symbol) shown before the project's name; empty clears it. */
function IconField({ project, onChange }: { project: ProjectRow; onChange(icon: string | null): boolean }) {
  return (
    <div>
      <span className={fieldLabelClass}>Icon</span>
      <div className="flex items-center gap-1.5">
        <EditableText
          label="Project icon"
          value={project.icon ?? ''}
          placeholder="🙂"
          className={`${inputClass} w-16! text-center text-lg! leading-none md:text-lg!`}
          onCommit={(icon) => onChange(icon.trim() ? icon.trim() : null)}
        />
        <button type="button" className={`${ghostButtonClass} px-2.5 disabled:pointer-events-none disabled:opacity-40`} disabled={!project.icon} onClick={() => onChange(null)} aria-label="Clear icon">
          Clear
        </button>
      </div>
    </div>
  );
}

const STATES = [
  { id: 'active', label: 'Active' },
  { id: 'paused', label: 'Paused' },
  { id: 'archived', label: 'Archived' },
] as const;

/** Active, Paused or Archived, as a segmented radio group (arrow keys move and pick, as radios do). */
function StateControl({ project }: { project: ProjectRow }) {
  const { client } = useSync();
  const set = (state: ProjectRow['state']) => {
    if (state !== project.state) attemptOrToast(() => client.mutate('project.archive', { id: project.id, state }));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = STATES.findIndex((s) => s.id === project.state);
    const next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const target = STATES[(next + STATES.length) % STATES.length];
    set(target.id);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-state-id="${target.id}"]`)?.focus();
  };
  return (
    <div role="radiogroup" aria-label="State" onKeyDown={onKeyDown} className="inline-flex rounded-lg border border-line bg-shade/20 p-0.5">
      {STATES.map((s) => {
        const checked = s.id === project.state;
        return (
          <button
            key={s.id}
            type="button"
            role="radio"
            aria-checked={checked}
            data-state-id={s.id}
            tabIndex={checked ? 0 : -1}
            onClick={() => set(s.id)}
            className="min-h-9 rounded-md px-3.5 text-sm text-muted outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 aria-checked:bg-thumb aria-checked:text-fg aria-checked:shadow-thumb md:min-h-7 md:text-[13px]"
          >
            {s.label}
          </button>
        );
      })}
    </div>
  );
}

function KeySection({ project }: { project: ProjectRow }) {
  const [renaming, setRenaming] = useState(false);
  const aliases = useView((s) => live(s.find('keyAliases', { projectId: project.id })).map((a) => a.alias).sort(), [project.id]);
  return (
    <SettingsSection title="Key" description={<>The prefix of every issue ID and branch name in this project.</>}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="rounded-lg border border-line bg-wash/[0.04] px-2.5 py-1 font-mono text-[15px] font-medium tracking-wide text-fg">{project.key}</span>
        <button type="button" className={ghostButtonClass} onClick={() => setRenaming(true)}>
          Rename key
        </button>
      </div>
      <div className="mt-4 flex flex-wrap items-baseline gap-x-2 gap-y-1.5 text-sm">
        <span className="text-xs font-medium text-muted">Old keys</span>
        {aliases.length === 0 ? (
          <span className="text-faint">No old keys. Renaming keeps the old one working.</span>
        ) : (
          <ul aria-label="Old keys" className="flex flex-wrap gap-1.5">
            {aliases.map((a) => (
              <li key={a} className="rounded-md border border-dashed border-line px-1.5 py-0.5 font-mono text-xs text-muted" title={`${a}-n IDs and branch names still open this project's issues`}>
                {a}
              </li>
            ))}
          </ul>
        )}
      </div>
      {renaming && <RenameKeyDialog project={project} onClose={() => setRenaming(false)} />}
    </SettingsSection>
  );
}

/** The key the input names, or the rule it breaks: the mutator's own schema and conflict messages, checked live. */
function useKeyCheck(project: ProjectRow, input: string): { key: string | null; problem: string | null } {
  const parsed = v.safeParse(Key, input);
  const key = parsed.success ? parsed.output : null;
  const conflict = useView((s) => (key ? keyConflict(s, key, project.id) : null), [key, project.id]);
  if (input.trim() === '') return { key: null, problem: null };
  if (!parsed.success) return { key: null, problem: parsed.issues[0].message };
  if (key === project.key) return { key: null, problem: `${project.name} already uses ${key}.` };
  return { key, problem: conflict };
}

function RenameKeyDialog({ project, onClose }: { project: ProjectRow; onClose(): void }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { key, problem } = useKeyCheck(project, input);
  const hintId = useId();
  // An example ID: the project's latest issue, or its first.
  const example = Math.max(1, project.nextNumber - 1);
  const ok = !!key && !problem;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    try {
      client.mutate('project.update', { id: project.id, key, aliasId: newId() });
    } catch (err) {
      setError(messageOf(err));
      return;
    }
    onClose();
    void navigate({ to: '/w/$slug/p/$key/settings', params: { slug: workspace.slug, key }, replace: true });
  };

  return (
    <Dialog title="Rename key" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="New key">
          <input
            autoFocus
            className={`${inputClass} font-mono uppercase`}
            value={input}
            placeholder={project.key}
            aria-invalid={!!problem}
            aria-describedby={hintId}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setInput(e.target.value);
              setError(null);
            }}
          />
        </Field>
        <p id={hintId} aria-live="polite" className={`min-h-10 text-sm leading-relaxed ${problem ? 'text-rose' : 'text-muted'}`}>
          {problem ??
            (key ? (
              <>
                <span className="font-mono text-fg">
                  {project.key}-{example}
                </span>{' '}
                becomes{' '}
                <span className="font-mono text-fg">
                  {key}-{example}
                </span>
                . Old IDs and branch names keep working.
              </>
            ) : (
              'Letters and digits, starting with a letter.'
            ))}
        </p>
        {error && (
          <p role="alert" className="mt-2 text-sm text-rose">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={buttonClass} disabled={!ok}>
            Rename key
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ProjectLabels({ project }: { project: ProjectRow }) {
  const { workspace } = useSync();
  return (
    <SettingsSection
      title="Labels"
      description={
        <>
          Labels only {project.name} uses. Workspace labels apply to every project; manage them in{' '}
          <Link to="/w/$slug/settings" params={{ slug: workspace.slug }} className="text-fg underline decoration-wash/25 underline-offset-2 hover:decoration-wash/60">
            Settings
          </Link>
          .
        </>
      }
    >
      <LabelEditor projectId={project.id} emptyText={`No labels in ${project.name} yet.`} />
    </SettingsSection>
  );
}

const OWNER_ONLY_TIP = 'Only the workspace owner can move a project out.';

function DangerZone({ project }: { project: ProjectRow }) {
  const { client } = useSync();
  const owner = useRole() === 'owner';
  const [moving, setMoving] = useState(false);
  const archived = project.state === 'archived';
  const set = (state: ProjectRow['state']) => attemptOrToast(() => client.mutate('project.archive', { id: project.id, state }));
  const moveButton = (
    <button type="button" className={`${ghostButtonClass} disabled:opacity-50`} disabled={!owner} onClick={() => setMoving(true)}>
      Move to another workspace…
    </button>
  );
  return (
    <SettingsSection title="Danger zone" tone="danger">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <p className="max-w-md text-sm leading-relaxed text-pretty text-muted">
          Moving takes {project.name} with its issues, history and files to another workspace you administer. Issue ids and branch names stay the same.
        </p>
        {owner ? (
          moveButton
        ) : (
          <>
            <Tooltip label={OWNER_ONLY_TIP}>
              {/* A disabled button gets no pointer events; the span carries the tooltip. */}
              <span className="inline-flex">{moveButton}</span>
            </Tooltip>
            <span className="sr-only">{OWNER_ONLY_TIP}</span>
          </>
        )}
      </div>
      {moving && <MoveProjectDialog project={project} onClose={() => setMoving(false)} />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-md text-sm leading-relaxed text-pretty text-muted">
          {archived
            ? `${project.name} is archived. Unarchive it to bring it back to the sidebar and workspace views.`
            : 'Archiving moves the project under Archived in the sidebar and out of workspace views. Its issues, links and IDs keep working, and you can still edit it.'}
        </p>
        {archived ? (
          <button type="button" className={ghostButtonClass} onClick={() => set('active')}>
            Unarchive project
          </button>
        ) : (
          <button type="button" className="rounded-lg border border-rose/40 px-3 py-2 text-sm font-medium text-rose transition hover:bg-rose/10" onClick={() => set('archived')}>
            Archive project
          </button>
        )}
      </div>
    </SettingsSection>
  );
}
