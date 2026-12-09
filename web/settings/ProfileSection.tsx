import { useEffect, useId, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { useSync } from '../sync/react';
import { SettingsSection } from '../ui/SettingsRows';
import { inputClass } from '../ui/classes';
import { messageOf } from '../ui/toast';

/**
 * A name saved to the server inline: Enter or leaving the field saves a changed name, Escape reverts. Only an empty
 * name is caught here (`requiredMessage`); every other rule is the server's, and its message shows under the field.
 * A refused draft stays in the field so it can be fixed.
 */
export function ServerNameField({ label, hideLabel, value, requiredMessage, onSave, className = inputClass, confirmSaved }: {
  label: string;
  hideLabel?: boolean;
  value: string;
  requiredMessage: string;
  onSave(name: string): Promise<void>;
  className?: string;
  /** Says "Saved." under the field after a save (for a field whose save shows nowhere else). */
  confirmSaved?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const focused = useRef(false);
  const cancel = useRef(false);
  const inputId = useId();
  const errorId = useId();

  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);

  const commit = async () => {
    focused.current = false;
    if (saving) return;
    if (cancel.current) {
      cancel.current = false;
      setDraft(value);
      setError(null);
      return;
    }
    const name = draft.trim();
    if (name === value) {
      setDraft(value);
      setError(null);
      return;
    }
    if (!name) {
      setError(requiredMessage);
      return;
    }
    setSaving(true);
    try {
      await onSave(name);
      setDraft(name);
      setError(null);
      setSaved(true);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-w-0 flex-1">
      {!hideLabel && (
        <label htmlFor={inputId} className="mb-1.5 block text-xs font-medium text-muted">
          {label}
        </label>
      )}
      <input
        id={inputId}
        aria-label={hideLabel ? label : undefined}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        className={className}
        value={draft}
        readOnly={saving}
        onFocus={() => {
          focused.current = true;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          setSaved(false);
        }}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            // Escape reverts the field; it doesn't also close or clear whatever is around it.
            e.preventDefault();
            e.stopPropagation();
            cancel.current = true;
            e.currentTarget.blur();
          }
        }}
      />
      {error && (
        <p id={errorId} role="alert" className="mt-1.5 px-1 text-xs text-rose">
          {error}
        </p>
      )}
      {confirmSaved && (
        <p role="status" className="mt-1.5 min-h-4 px-1 text-xs text-muted">
          {saved && !error ? 'Saved.' : ''}
        </p>
      )}
    </div>
  );
}

/** Your name (shown on your comments and activity) and the email you sign in with. */
export function ProfileSection({ id }: { id: string }) {
  const { me, updateUser } = useSync();
  const save = async (name: string) => {
    const r = await api<{ user: Me['user'] }>('/api/me', { method: 'PATCH', json: { name } });
    updateUser(r.user);
  };
  return (
    <SettingsSection id={id} title="Profile" description="Your name is shown on your comments and in activity.">
      <div className="flex flex-col gap-4 md:max-w-md">
        <ServerNameField label="Name" value={me.user.name} requiredMessage="Enter your name." onSave={save} confirmSaved />
        <div>
          <p className="mb-1.5 text-xs font-medium text-muted">Email</p>
          <p className="px-0.5 text-sm text-fg">{me.user.email}</p>
          <p className="mt-1 px-0.5 text-xs text-faint">Sign-in links go here. It can't be changed.</p>
        </div>
      </div>
    </SettingsSection>
  );
}
