import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, type Membership } from '../api';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf } from '../ui/toast';

/** Asks for a name, shows the address the server would give it, and creates a team workspace owned by this person. */
export function NewWorkspaceDialog({ onClose }: { onClose(): void }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recheck, setRecheck] = useState(0);
  const [checkFailed, setCheckFailed] = useState(false);

  // The suggestion follows the name after a pause; a late answer for an older name is dropped.
  useEffect(() => {
    let current = true;
    setSlug(null);
    setCheckFailed(false);
    const timer = setTimeout(() => {
      api<{ slug: string }>(`/api/workspaces/slug?name=${encodeURIComponent(name)}`)
        .then((r) => current && setSlug(r.slug))
        .catch(() => current && setCheckFailed(true));
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [name, recheck]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { workspace } = await api<{ workspace: Membership }>('/api/workspaces', { json: { name, ...(slug ? { slug } : {}) } });
      onClose();
      void navigate({ to: '/w/$slug', params: { slug: workspace.slug } });
    } catch (err) {
      setError(messageOf(err));
      if (err instanceof ApiError && err.code === 'slug_taken') setRecheck((n) => n + 1);
      setBusy(false);
    }
  }

  return (
    <Dialog title="New workspace" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Name">
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="off" />
        </Field>
        <p className="mb-3 text-xs text-faint">
          Address:{' '}
          <span data-testid="slug-preview" className="font-mono text-muted">
            {slug ? `${location.host}/w/${slug}` : checkFailed ? 'Couldn’t check the address.' : '…'}
          </span>
        </p>
        {error && (
          <p role="alert" className="mb-3 text-sm text-rose">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={buttonClass} disabled={busy}>
            Create workspace
          </button>
        </div>
      </form>
    </Dialog>
  );
}
