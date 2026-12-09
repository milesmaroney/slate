import { useEffect, useRef, useState } from 'react';

/** Local draft while focused; reflects remote changes when not focused. `onCommit` returns false to revert. */
export function EditableText(props: {
  label: string;
  value: string;
  onCommit(value: string): boolean;
  multiline?: boolean;
  /** Visible lines of a multiline field (default 10). */
  rows?: number;
  className?: string;
  placeholder?: string;
  /** Read-only (a trashed issue): shows the value, takes no edits. */
  disabled?: boolean;
}) {
  const { label, value, onCommit, multiline, rows = 10, className, placeholder, disabled } = props;
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  const cancel = useRef(false);

  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);

  // Disabling a focused field blurs it without a blur event in some browsers; drop the draft so the remote value shows.
  useEffect(() => {
    if (!disabled) return;
    focused.current = false;
    setDraft(value);
  }, [disabled]); // eslint-disable-line react-hooks/exhaustive-deps

  const commit = () => {
    focused.current = false;
    if (cancel.current) {
      cancel.current = false;
      setDraft(value);
      return;
    }
    if (draft !== value && !onCommit(draft)) setDraft(value);
  };

  const common = {
    'aria-label': label,
    value: draft,
    placeholder,
    className,
    disabled,
    onFocus: () => {
      focused.current = true;
    },
    onBlur: commit,
  };

  return multiline ? (
    <textarea {...common} rows={rows} onChange={(e) => setDraft(e.target.value)} />
  ) : (
    <input
      {...common}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          cancel.current = true;
          e.currentTarget.blur();
        }
      }}
    />
  );
}
