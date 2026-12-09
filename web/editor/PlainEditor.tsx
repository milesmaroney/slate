import { useEffect, useRef, useState } from 'react';
import { DraftSync, SAVE_DELAY } from './draft';

export interface PlainEditorProps {
  value: string;
  onSave(markdown: string): boolean;
  label: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * Raw markdown in a textarea, for a description the rich editor can't hold without losing something (FM-45). Saves
 * exactly what is typed, with the rich editor's draft rules (`DraftSync`).
 */
export function PlainEditor(props: PlainEditorProps) {
  const [text, setText] = useState(props.value);
  const latest = useRef(props);
  latest.current = props;
  const current = useRef(props.value);
  const timer = useRef<number | undefined>(undefined);
  const draft = useRef<DraftSync | null>(null);
  draft.current ??= new DraftSync(
    {
      read: () => current.current,
      write: (v) => {
        current.current = v;
        setText(v);
      },
    },
    () => latest.current,
  );
  const sync = draft.current;

  useEffect(() => sync.valueChanged(), [props.value]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!props.disabled) return;
    window.clearTimeout(timer.current);
    sync.focused = false;
    sync.reflect(true);
  }, [props.disabled]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const flush = () => {
      window.clearTimeout(timer.current);
      sync.save();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <textarea
        aria-label={props.label}
        value={text}
        placeholder={props.placeholder}
        disabled={props.disabled}
        rows={Math.min(30, Math.max(8, text.split('\n').length + 1))}
        spellCheck
        className={`block w-full resize-y rounded-lg border border-line bg-wash/5 px-3 py-2 font-mono text-base text-fg outline-none placeholder:text-faint focus:border-violet/70 focus:ring-2 focus:ring-violet/30 md:text-sm ${props.className ?? ''}`}
        onFocus={() => {
          sync.focused = true;
        }}
        onBlur={() => {
          sync.focused = false;
          window.clearTimeout(timer.current);
          sync.save();
          sync.reflect();
        }}
        onChange={(e) => {
          current.current = e.target.value;
          setText(e.target.value);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => sync.save(), SAVE_DELAY);
        }}
      />
      <p className="mt-1.5 text-xs text-faint">Plain markdown: this has formatting the editor can’t edit safely, so it is saved exactly as written here.</p>
    </>
  );
}
