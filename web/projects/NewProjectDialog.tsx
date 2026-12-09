import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { DEFAULT_STATUSES } from '../../shared/defaults';
import type { Visibility } from '../../shared/access';
import { newId } from '../../shared/ids';
import { useSync } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf } from '../ui/toast';
import { VisibilityChoice } from './ProjectAccessSection';

const suggestKey = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^[0-9]+/, '').slice(0, 24);

export function NewProjectDialog({ onClose }: { onClose(): void }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyEdited, setKeyEdited] = useState(false);
  const [visibility, setVisibility] = useState<Visibility>('open');
  const [error, setError] = useState<string | null>(null);
  // Team workspaces choose who can see it (default Everyone); created restricted, it is never visible even briefly.
  const team = workspace.kind === 'team';

  function submit(e: FormEvent) {
    e.preventDefault();
    try {
      client.mutate('project.create', { id: newId(), name, key, statusIds: DEFAULT_STATUSES.map(() => newId()), ...(team && { visibility }) });
      onClose();
      void navigate({ to: '/w/$slug/p/$key', params: { slug: workspace.slug, key: key.trim().toUpperCase() } });
    } catch (err) {
      setError(messageOf(err));
    }
  }

  return (
    <Dialog title="New project" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Name">
          <input
            className={inputClass}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (!keyEdited) setKey(suggestKey(e.target.value));
            }}
          />
        </Field>
        <Field label="Key">
          <input
            className={`${inputClass} font-mono uppercase`}
            value={key}
            onChange={(e) => {
              setKeyEdited(true);
              setKey(e.target.value);
            }}
          />
        </Field>
        {team && (
          <div className="mb-3">
            <VisibilityChoice value={visibility} onChange={setVisibility} />
          </div>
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
            Create project
          </button>
        </div>
      </form>
    </Dialog>
  );
}
