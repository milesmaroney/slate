import { Component, lazy, Suspense, useState, type ReactNode } from 'react';
import { buttonClass, ghostButtonClass } from '../ui/classes';
import type { MarkdownEditorProps } from './MarkdownEditor';
import { PlainEditor } from './PlainEditor';

/**
 * Tiptap, ProseMirror and marked are most of the editor's weight, so they load in their own chunk: the list and the
 * shell never wait for them. The chunk is fetched once the browser is idle after startup, so an issue opened later
 * finds it ready; until then the placeholders below show the stored markdown as plain text.
 */
type Chunk = typeof import('./MarkdownEditor');

/** The editor's chunk could not be fetched (offline, or a deploy replaced it), as opposed to a render error in it. */
class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    super('The editor could not load.', { cause });
  }
}

let chunk: Promise<Chunk> | null = null;
/** The chunk, fetched once; a failed fetch is forgotten, so the next mount tries again. */
const load = (): Promise<Chunk> =>
  (chunk ??= import('./MarkdownEditor').catch((e: unknown) => {
    chunk = null;
    throw new ChunkLoadError(e);
  }));

/**
 * `lazy` keeps a rejected load forever, so after a failure later mounts get fresh lazy components. Each mount keeps
 * the pair it started with, so replacing them never remounts an editor that is already up (a comment draft survives).
 */
const makeLazy = () => ({
  Editor: lazy(() => load().then((m) => ({ default: m.MarkdownEditor }))),
  View: lazy(() => load().then((m) => ({ default: m.MarkdownView }))),
});
let current = makeLazy();
const useLazy = () => useState(() => current)[0];

export function preloadEditor(): void {
  load().catch(() => {}); // a mount retries and shows the failure
}

/**
 * Keeps the issue page up when the editor fails: `fallback` gets the error (a `ChunkLoadError` when the chunk didn't
 * load, which also lets the next mount retry; anything else is a render error inside the editor).
 */
class EditorBoundary extends Component<{ fallback(error: unknown): ReactNode; children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error('Unknown editor error') };
  }
  componentDidCatch(error: unknown) {
    console.warn('Slate: the editor failed.', error);
    if (error instanceof ChunkLoadError) current = makeLazy();
  }
  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

if (typeof window !== 'undefined') {
  const idle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 200));
  idle(() => preloadEditor());
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const Lazy = useLazy();
  return (
    <EditorBoundary fallback={(error) => <EditorFailed {...props} loadFailed={error instanceof ChunkLoadError} />}>
      <Suspense fallback={<EditorPlaceholder {...props} />}>
        <Lazy.Editor {...props} />
      </Suspense>
    </EditorBoundary>
  );
}

export function MarkdownView(props: { markdown: string; className?: string }) {
  const Lazy = useLazy();
  const plain = <div className={`slate-prose whitespace-pre-wrap ${props.className ?? ''}`}>{props.markdown}</div>;
  return (
    <EditorBoundary fallback={() => plain}>
      <Suspense fallback={plain}>
        <Lazy.View {...props} />
      </Suspense>
    </EditorBoundary>
  );
}

/**
 * The editor failed: the stored markdown as plain text, read-only. A chunk that didn't load offers a reload; a render
 * error inside the editor offers the plain-text editor (for a description), so the text stays editable.
 */
function EditorFailed(props: MarkdownEditorProps & { loadFailed: boolean }) {
  const { value, label, compact, placeholder, className, onSave, disabled, loadFailed } = props;
  const [plain, setPlain] = useState(false);
  if (plain && onSave) {
    return (
      <div className={className}>
        <PlainEditor value={value} onSave={onSave} label={label} placeholder={placeholder} disabled={disabled} />
      </div>
    );
  }
  return (
    <div className={className}>
      <div role="status" className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2 text-xs text-muted">
        <span>{loadFailed ? 'The editor didn’t load. Reload to edit.' : 'The editor hit a problem with this text.'}</span>
        {loadFailed ? (
          <button type="button" className={`${ghostButtonClass} px-2.5 py-1 text-xs`} onClick={() => window.location.reload()}>
            Reload
          </button>
        ) : (
          onSave &&
          !disabled && (
            <button type="button" className={`${ghostButtonClass} px-2.5 py-1 text-xs`} onClick={() => setPlain(true)}>
              Edit as plain text
            </button>
          )
        )}
      </div>
      <div role="textbox" aria-label={label} aria-multiline="true" aria-readonly="true" className={`slate-prose whitespace-pre-wrap ${compact ? 'min-h-16' : 'min-h-28'}`}>
        {value ? value : <p className="text-faint">{placeholder}</p>}
      </div>
    </div>
  );
}

/**
 * The editor while its chunk loads: the same label, read-only (aria-disabled and aria-busy, so Playwright and assistive
 * tech wait for the real one before typing), showing the stored text or the same placeholder. It reserves the
 * toolbar's row (one line of 28 px buttons, its bottom rule and gap) so nothing below moves when the editor arrives.
 */
function EditorPlaceholder({ value, label, compact, disabled, placeholder, onSubmit, submitLabel, className }: MarkdownEditorProps) {
  return (
    <div className={className}>
      {!compact && !disabled && (
        <div aria-hidden="true" className="mb-2 border-b border-line pb-2 opacity-70">
          <div className="h-7" />
        </div>
      )}
      <div role="textbox" aria-label={label} aria-multiline="true" aria-disabled="true" aria-busy="true" className={`ProseMirror slate-prose whitespace-pre-wrap ${compact ? 'min-h-16' : 'min-h-28'}`}>
        {value ? value : <p className="text-faint">{placeholder}</p>}
      </div>
      {onSubmit && (
        <div className="mt-2 flex justify-end">
          <button type="button" className={buttonClass} disabled>
            {submitLabel ?? 'Comment'}
          </button>
        </div>
      )}
    </div>
  );
}
