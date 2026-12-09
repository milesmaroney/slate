import { Extension, type Editor, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { exitSuggestion, Suggestion } from '@tiptap/suggestion';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePopupGuard } from '../shortcuts/useShortcut';
import { commandRowClass } from '../ui/primitives/CommandMenu';

export interface SlashItem {
  id: string;
  label: string;
  glyph: string;
  keywords: string[];
  run(editor: Editor, range: Range): void;
}

/** The open menu: what follows the `/`, where it is on screen, and how to run an item there. */
export interface SlashState {
  editor: Editor;
  query: string;
  rect: DOMRect | null;
  command(item: SlashItem): void;
}

export interface SlashHandlers {
  onChange(state: SlashState | null): void;
  onKeyDown(event: KeyboardEvent): boolean;
}

export const slashPluginKey = new PluginKey('slash');

const block = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);

/** `pickImage(editor, at)` opens a file picker and inserts the chosen images at `at`. */
export function slashItems(pickImage: (editor: Editor, at: number) => void): SlashItem[] {
  return [
    ...([1, 2, 3] as const).map((level) => ({
      id: `h${level}`,
      label: `Heading ${level}`,
      glyph: `H${level}`,
      keywords: [`h${level}`, 'title'],
      run: (e: Editor, r: Range) => block(e, r).setNode('heading', { level }).run(),
    })),
    { id: 'bullet', label: 'Bulleted list', glyph: '•', keywords: ['ul', 'unordered', 'bullet'], run: (e, r) => block(e, r).toggleBulletList().run() },
    { id: 'ordered', label: 'Numbered list', glyph: '1.', keywords: ['ol', 'ordered'], run: (e, r) => block(e, r).toggleOrderedList().run() },
    { id: 'task', label: 'Task list', glyph: '☐', keywords: ['todo', 'checkbox', 'check'], run: (e, r) => block(e, r).toggleTaskList().run() },
    { id: 'code', label: 'Code block', glyph: '{}', keywords: ['pre', 'snippet'], run: (e, r) => block(e, r).setCodeBlock().run() },
    { id: 'quote', label: 'Quote', glyph: '❝', keywords: ['blockquote', 'citation'], run: (e, r) => block(e, r).setBlockquote().run() },
    { id: 'divider', label: 'Divider', glyph: '—', keywords: ['hr', 'rule', 'separator', 'line'], run: (e, r) => block(e, r).setHorizontalRule().run() },
    {
      id: 'image',
      label: 'Image',
      glyph: '▣',
      keywords: ['picture', 'photo', 'upload', 'screenshot'],
      run: (e, r) => {
        block(e, r).run();
        pickImage(e, r.from);
      },
    },
  ];
}

export function filterSlash(items: SlashItem[], query: string): SlashItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  return items.filter((i) => i.label.toLowerCase().includes(needle) || i.keywords.some((k) => k.includes(needle)));
}

/**
 * `/` at the start of a line or after a space opens the menu. Spaces are allowed so "/heading 1" works; a query that
 * starts with a space or matches nothing closes it (the user is writing a fraction or a path, not a command).
 */
export function slashExtension(handlers: SlashHandlers) {
  return Extension.create({
    name: 'slashCommands',
    addProseMirrorPlugins() {
      return [
        Suggestion<SlashItem, SlashItem>({
          editor: this.editor,
          pluginKey: slashPluginKey,
          char: '/',
          allowSpaces: true,
          command: ({ editor, range, props }) => props.run(editor, range),
          render: () => {
            const report = (p: { editor: Editor; query: string; clientRect?: (() => DOMRect | null) | null; command(item: SlashItem): void }) =>
              handlers.onChange({ editor: p.editor, query: p.query, rect: p.clientRect?.() ?? null, command: p.command });
            return { onStart: report, onUpdate: report, onExit: () => handlers.onChange(null), onKeyDown: ({ event }) => handlers.onKeyDown(event) };
          },
        }),
      ];
    },
  });
}

const MENU_ROW = 32;
const MENU_MAX = 352;

/**
 * The menu's state for one editor: pass `handlers` to `slashExtension`, render `menu`. While the menu shows, the 2a
 * popup guard is held, so Escape, Enter and the arrows stay with it instead of reaching list or issue shortcuts.
 * `images` false (an editor with nowhere to upload to) leaves out the Image block.
 */
export function useSlashMenu(pickImage: (editor: Editor, at: number) => void, images = true): { handlers: SlashHandlers; menu: React.ReactNode } {
  const [state, setState] = useState<SlashState | null>(null);
  const [index, setIndex] = useState(0);
  const pickRef = useRef(pickImage);
  pickRef.current = pickImage;
  const all = useMemo(() => slashItems((e, at) => pickRef.current(e, at)).filter((i) => images || i.id !== 'image'), [images]);
  const items = state ? filterSlash(all, state.query) : [];
  const active = Math.min(index, Math.max(0, items.length - 1));
  const live = useRef({ state, items, active });
  live.current = { state, items, active };
  const open = state !== null && items.length > 0;
  usePopupGuard(open);

  const handlers = useMemo<SlashHandlers>(
    () => ({
      onChange(next) {
        const prev = live.current.state;
        if (next && (/^\s/.test(next.query) || filterSlash(all, next.query).length === 0)) {
          // Leave the plugin's update cycle before dispatching the exit.
          queueMicrotask(() => {
            if (!next.editor.isDestroyed) exitSuggestion(next.editor.view, slashPluginKey);
          });
        }
        if (!next || !prev || prev.query !== next.query) setIndex(0);
        setState(next);
      },
      onKeyDown(event) {
        const { state: s, items: list, active: i } = live.current;
        if (!s || list.length === 0) return false;
        if (event.key === 'ArrowDown') setIndex((i + 1) % list.length);
        else if (event.key === 'ArrowUp') setIndex((i - 1 + list.length) % list.length);
        else if (event.key === 'Enter' || event.key === 'Tab') s.command(list[i]);
        else return false;
        return true;
      },
    }),
    [all],
  );

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  let menu: React.ReactNode = null;
  if (open && state.rect) {
    const height = Math.min(items.length * MENU_ROW + 8, MENU_MAX);
    const below = state.rect.bottom + 6 + height <= window.innerHeight;
    const top = below ? state.rect.bottom + 6 : Math.max(8, state.rect.top - 6 - height);
    const left = Math.min(state.rect.left, window.innerWidth - 248);
    menu = createPortal(
      <div
        ref={listRef}
        role="listbox"
        aria-label="Insert block"
        className="popover animate-pop-in fixed z-50 max-h-[22rem] w-60 overflow-y-auto p-1"
        style={{ top, left: Math.max(8, left) }}
        // Keep focus (and the selection) in the editor while clicking.
        onMouseDown={(e) => e.preventDefault()}
      >
        {items.map((item, i) => (
          <div
            key={item.id}
            role="option"
            aria-selected={i === active}
            data-selected={i === active}
            className={commandRowClass}
            onMouseMove={() => i !== active && setIndex(i)}
            onClick={() => state.command(item)}
          >
            <span aria-hidden="true" className="grid h-5 w-6 shrink-0 place-items-center rounded border border-line font-mono text-[10px] text-faint">
              {item.glyph}
            </span>
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </div>
        ))}
      </div>,
      document.body,
    );
  }
  return { handlers, menu };
}
