import { Extension, type Editor, type EditorOptions } from '@tiptap/core';
import { Placeholder } from '@tiptap/extensions';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { exitSuggestion } from '@tiptap/suggestion';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSync } from '../sync/react';
import { buttonClass, ghostButtonClass } from '../ui/classes';
import { toast } from '../ui/toast';
import { DraftSync, SAVE_DELAY } from './draft';
import { editorCanHold, keepsEverything } from './fidelity';
import { PlainEditor } from './PlainEditor';
import { baseExtensions } from './schema';
import { slashExtension, slashPluginKey, useSlashMenu } from './slash';
import { isInlineImage, uploadFile } from './upload';

/** The document as markdown, without the newlines around it (Tiptap's trailing empty paragraph adds blank lines). */
const toMarkdown = (editor: Editor): string => editor.getMarkdown().replace(/^\n+/, '').replace(/\s+$/, '');

/** Whether the live editor, having loaded `value`, would write it back without loss (a serializer throw is a no). */
function holdsLoaded(editor: Editor, value: string): boolean {
  try {
    return keepsEverything(value, toMarkdown(editor));
  } catch {
    return false;
  }
}

export interface MarkdownEditorProps {
  /** The stored markdown. Shown while the editor is not focused; a focused editor keeps its local draft. */
  value: string;
  /** Saves the draft: 800 ms after the last change, on blur, and on unmount, only when it changed. False reverts. */
  onSave?(markdown: string): boolean;
  /** Compact composers: $mod+Enter or the submit button hands over the markdown; true clears the editor. */
  onSubmit?(markdown: string): boolean;
  submitLabel?: string;
  label: string;
  placeholder?: string;
  /** Read-only (a trashed issue): no edits, no toolbar. */
  disabled?: boolean;
  /** No toolbar; used by the comment composer. */
  compact?: boolean;
  /** Pasted and dropped files are uploaded as attachments of this issue. Without one (a milestone), nothing uploads. */
  issueId?: string;
  autoFocus?: boolean;
  /** Classes for the frame around the toolbar and the text. */
  className?: string;
}

/**
 * The editor for descriptions and comments. A description the rich editor can't hold without losing something
 * (raw HTML, a reference definition: FM-45) is shown read-only, with the choice to edit it as plain text; it is never
 * rewritten by the schema. The check runs on every value the rich editor would load, so an agent's later edit that
 * the editor can't hold switches it to the read-only view too (only while the editor is not focused and holds no
 * draft, the same moment a remote value would show).
 */
export function MarkdownEditor(props: MarkdownEditorProps) {
  const guarded = props.onSave !== undefined;
  const [mode, setMode] = useState<'rich' | 'readOnly' | 'plain'>(() => (guarded && !editorCanHold(props.value) ? 'readOnly' : 'rich'));
  /** Values the live editor refused after loading them: never handed back to it, even if the standalone check passes. */
  const refused = useRef(new Set<string>());

  // The read-only view hands back to the editor once the value is one it can hold.
  useEffect(() => {
    if (mode === 'readOnly' && !refused.current.has(props.value) && editorCanHold(props.value)) setMode('rich');
  }, [mode, props.value]);

  if (mode === 'plain' && props.onSave) {
    const { onSave, value, label, placeholder, disabled } = props;
    return (
      <div className={props.className}>
        <PlainEditor value={value} onSave={onSave} label={label} placeholder={placeholder} disabled={disabled} />
      </div>
    );
  }
  if (mode === 'readOnly') {
    return (
      <div className={props.className}>
        <div role="status" className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2 text-xs text-muted">
          <span>This has formatting the editor can’t edit safely.</span>
          {!props.disabled && (
            <button type="button" className={`${ghostButtonClass} px-2.5 py-1 text-xs`} onClick={() => setMode('plain')}>
              Edit as plain text
            </button>
          )}
        </div>
        <div role="textbox" aria-label={props.label} aria-readonly="true" aria-multiline="true">
          <MarkdownView markdown={props.value} />
        </div>
      </div>
    );
  }
  const onUnsafe = (value: string) => {
    refused.current.add(value);
    setMode('readOnly');
  };
  return <RichEditor {...props} onUnsafe={guarded ? onUnsafe : undefined} />;
}

/**
 * The Tiptap editor. Holds a local draft while focused and reflects `value` when not (`DraftSync`). Pasted or dropped
 * images upload and are inserted as `![name](url)`; other dropped files become attachments only. `/` opens the block
 * menu. `onUnsafe` is called instead of loading a value the editor would change.
 */
function RichEditor(props: MarkdownEditorProps & { onUnsafe?(value: string): void }) {
  const { client, replica, workspace } = useSync();
  const latest = useRef(props);
  latest.current = props;
  const timer = useRef<number | undefined>(undefined);
  /** Where each in-flight image upload will be inserted, mapped through every transaction. */
  const markers = useRef(new Set<{ pos: number }>());
  const fileInput = useRef<HTMLInputElement>(null);
  const pickAt = useRef<number | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const [empty, setEmpty] = useState(!props.value.trim());

  const draftRef = useRef<DraftSync | null>(null);
  draftRef.current ??= new DraftSync(
    {
      read: () => {
        const editor = editorRef.current;
        return editor && !editor.isDestroyed ? toMarkdown(editor) : null;
      },
      write: (value) => {
        const editor = editorRef.current;
        if (!editor || editor.isDestroyed) return;
        const { onUnsafe } = latest.current;
        if (onUnsafe && !editorCanHold(value)) return onUnsafe(value);
        if (toMarkdown(editor) !== value) editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false });
        setEmpty(editor.isEmpty);
        // The browser's parse can differ from the standalone one (HTML goes through the DOM): check what loaded.
        if (onUnsafe && !holdsLoaded(editor, value)) onUnsafe(value);
      },
    },
    () => latest.current,
  );
  const draft = draftRef.current;

  const uploads = props.issueId !== undefined;
  const ctx = () => ({ slug: workspace.slug, issueId: latest.current.issueId!, client, replica });
  /** Files pasted or dropped where there is no issue to attach them to. */
  const refuseFiles = (event: Event) => {
    event.preventDefault();
    toast('Images and files can be added to issues, not here.');
    return true;
  };

  const insertImages = (files: File[], at: number) => {
    for (const file of files) {
      const marker = { pos: at };
      markers.current.add(marker);
      uploadFile(file, ctx())
        .then((row) => {
          const editor = editorRef.current;
          if (!editor || editor.isDestroyed) return;
          editor
            .chain()
            .insertContentAt(Math.min(marker.pos, editor.state.doc.content.size), { type: 'image', attrs: { src: row.url, alt: row.title } })
            .run();
        })
        .catch(() => {}) // uploadFile already showed the error
        .finally(() => markers.current.delete(marker));
    }
  };

  const save = () => {
    window.clearTimeout(timer.current);
    draft.save();
  };

  /** Closes the slash menu (and releases its popup guard). */
  const closeSlash = (editor: Editor) => {
    if (!editor.isDestroyed && slashPluginKey.getState(editor.state)?.active) exitSuggestion(editor.view, slashPluginKey);
  };

  const submit = (editor: Editor) => {
    const { onSubmit, disabled } = latest.current;
    const md = toMarkdown(editor).trim();
    if (!onSubmit || disabled || !md) return;
    if (onSubmit(md)) {
      editor.commands.clearContent(false);
      setEmpty(true);
    }
  };

  const { handlers, menu } = useSlashMenu((_editor, at) => {
    pickAt.current = at;
    fileInput.current?.click();
  }, uploads);

  const options = useMemo<Partial<EditorOptions>>(
    () => ({
      extensions: [
        ...baseExtensions(),
        Placeholder.configure({ placeholder: () => latest.current.placeholder ?? '', showOnlyWhenEditable: false }),
        slashExtension(handlers),
        Extension.create({
          name: 'slateKeys',
          addKeyboardShortcuts() {
            return {
              'Mod-Enter': ({ editor }) => {
                if (!latest.current.onSubmit) return false;
                submit(editor);
                return true;
              },
              Escape: ({ editor }) => {
                if (slashPluginKey.getState(editor.state)?.active) return false; // the menu closes first
                editor.commands.blur();
                return true;
              },
            };
          },
        }),
      ],
      content: props.value,
      contentType: 'markdown',
      editable: !props.disabled,
      autofocus: props.autoFocus ? 'end' : false,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: () => ({
          'aria-label': latest.current.label,
          'aria-multiline': 'true',
          'aria-disabled': latest.current.disabled ? 'true' : 'false',
          class: `slate-prose outline-none ${latest.current.compact ? 'min-h-16' : 'min-h-28'}`,
        }),
        handlePaste: (view, event) => {
          const files = [...(event.clipboardData?.files ?? [])].filter(isInlineImage);
          if (files.length === 0 || latest.current.disabled) return false;
          if (!latest.current.issueId) return refuseFiles(event);
          event.preventDefault();
          insertImages(files, view.state.selection.from);
          return true;
        },
        handleDrop: (view, event, _slice, moved) => {
          const files = [...(event.dataTransfer?.files ?? [])];
          if (moved || files.length === 0 || latest.current.disabled) return false;
          if (!latest.current.issueId) return refuseFiles(event);
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from;
          insertImages(files.filter(isInlineImage), at);
          for (const file of files.filter((f) => !isInlineImage(f))) {
            uploadFile(file, ctx()).then(
              (row) => toast(`Attached ${row.title}`, { polite: true }),
              () => {},
            );
          }
          return true;
        },
      },
      onTransaction: ({ transaction }) => {
        if (!transaction.docChanged) return;
        for (const m of markers.current) m.pos = transaction.mapping.map(m.pos);
      },
      // On mount, not create: Tiptap emits `create` a timeout after the view exists, and typing that lands in between
      // (a fast paste, Playwright's fill) would otherwise become the baseline and never be saved.
      onMount: ({ editor }) => {
        editorRef.current = editor;
        draft.baseline = toMarkdown(editor);
        const { onUnsafe, value } = latest.current;
        if (onUnsafe && !holdsLoaded(editor, value)) onUnsafe(value);
      },
      onFocus: () => {
        draft.focused = true;
      },
      onBlur: ({ editor }) => {
        draft.focused = false;
        closeSlash(editor);
        save();
        draft.reflect();
      },
      onUpdate: ({ editor }) => {
        setEmpty(editor.isEmpty);
        window.clearTimeout(timer.current);
        if (latest.current.onSave) timer.current = window.setTimeout(save, SAVE_DELAY);
      },
    }),
    [], // eslint-disable-line react-hooks/exhaustive-deps -- callbacks read `latest`
  );
  const editor = useEditor(options, []);
  editorRef.current = editor;

  // A remote value shows when the editor is not focused and holds no draft.
  useEffect(() => {
    if (editor) draft.valueChanged();
  }, [editor, props.value]); // eslint-disable-line react-hooks/exhaustive-deps

  // Trashing the issue drops any draft and shows the stored value; restoring makes it editable again.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (props.disabled) {
      window.clearTimeout(timer.current);
      closeSlash(editor);
      draft.focused = false;
      editor.setEditable(false, false);
      draft.reflect(true);
    } else editor.setEditable(true, false);
  }, [editor, props.disabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // No keystroke is lost: save on unmount (navigation, J/K in the peek) and when the page goes away.
  useEffect(() => {
    if (!editor) return;
    const flush = () => save();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [editor]); // eslint-disable-line react-hooks/exhaustive-deps

  const showToolbar = !props.compact && !props.disabled && editor !== null;
  return (
    <div className={props.className}>
      {showToolbar && <Toolbar editor={editor} onImage={uploads ? () => pickImage(editor) : undefined} />}
      <EditorContent editor={editor} />
      {menu}
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
        multiple
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (editor && files.length) insertImages(files, pickAt.current ?? editor.state.selection.from);
          pickAt.current = null;
        }}
      />
      {props.onSubmit && (
        <div className="mt-2 flex justify-end">
          <button type="button" className={buttonClass} disabled={props.disabled || empty} onClick={() => editor && submit(editor)}>
            {props.submitLabel ?? 'Comment'}
          </button>
        </div>
      )}
    </div>
  );

  function pickImage(ed: Editor) {
    pickAt.current = ed.state.selection.from;
    fileInput.current?.click();
  }
}

const toolButtonClass =
  'grid h-7 min-w-7 place-items-center rounded-md px-1.5 text-xs text-muted outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 aria-pressed:bg-violet/15 aria-pressed:text-fg';

function Toolbar({ editor, onImage }: { editor: Editor; onImage?(): void }) {
  const active = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      h2: e.isActive('heading', { level: 2 }),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
    }),
  });
  const chain = () => editor.chain().focus();
  const tools: { label: string; key: keyof typeof active | null; glyph: ReactNode; run(): void; sep?: boolean }[] = [
    { label: 'Bold', key: 'bold', glyph: <b>B</b>, run: () => chain().toggleBold().run() },
    { label: 'Italic', key: 'italic', glyph: <i className="font-serif">I</i>, run: () => chain().toggleItalic().run() },
    { label: 'Strikethrough', key: 'strike', glyph: <s>S</s>, run: () => chain().toggleStrike().run() },
    { label: 'Inline code', key: 'code', glyph: <span className="font-mono">{'<>'}</span>, run: () => chain().toggleCode().run() },
    { label: 'Heading', key: 'h2', glyph: 'H', run: () => chain().toggleHeading({ level: 2 }).run(), sep: true },
    { label: 'Bulleted list', key: 'bullet', glyph: '•', run: () => chain().toggleBulletList().run() },
    { label: 'Numbered list', key: 'ordered', glyph: '1.', run: () => chain().toggleOrderedList().run() },
    { label: 'Task list', key: 'task', glyph: '☐', run: () => chain().toggleTaskList().run() },
    { label: 'Quote', key: 'quote', glyph: '❝', run: () => chain().toggleBlockquote().run() },
    { label: 'Code block', key: 'codeBlock', glyph: <span className="font-mono">{'{}'}</span>, run: () => chain().toggleCodeBlock().run() },
    ...(onImage ? [{ label: 'Image', key: null, glyph: '▣', run: onImage, sep: true }] : []),
  ];
  return (
    <div role="toolbar" aria-label="Formatting" className="mb-2 flex flex-wrap items-center gap-0.5 border-b border-line pb-2 opacity-70 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
      {tools.map((t) => (
        <span key={t.label} className="contents">
          {t.sep && <span aria-hidden="true" className="mx-1 h-4 w-px bg-line" />}
          <button
            type="button"
            aria-label={t.label}
            title={t.label}
            aria-pressed={t.key ? active[t.key] : undefined}
            className={toolButtonClass}
            // Keep the editor's focus and selection.
            onMouseDown={(e) => e.preventDefault()}
            onClick={t.run}
          >
            {t.glyph}
          </button>
        </span>
      ))}
    </div>
  );
}

/** A read-only render of stored markdown (comment bodies), with the editor's schema and link rules. */
export function MarkdownView({ markdown, className }: { markdown: string; className?: string }) {
  const options = useMemo<Partial<EditorOptions>>(
    () => ({
      extensions: baseExtensions(),
      content: markdown,
      contentType: 'markdown',
      editable: false,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      editorProps: { attributes: { role: 'presentation', class: 'slate-prose slate-prose-view outline-none' } },
    }),
    [], // eslint-disable-line react-hooks/exhaustive-deps -- later changes go through setContent
  );
  const editor = useEditor(options, []);
  useEffect(() => {
    if (editor && !editor.isDestroyed && toMarkdown(editor) !== markdown) editor.commands.setContent(markdown, { contentType: 'markdown', emitUpdate: false });
  }, [editor, markdown]);
  return <EditorContent editor={editor} className={className} />;
}
