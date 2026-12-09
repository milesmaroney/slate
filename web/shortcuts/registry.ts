import { tinykeys } from 'tinykeys';

export type Scope = 'global' | 'collection' | 'issue';
export interface Binding {
  id: string;
  /** tinykeys syntax: "$mod+KeyK", "?", "g p" (sequence), "j", "ArrowDown", "Space". */
  keys: string;
  scope: Scope;
  label: string;
  group: string;
  run(e: KeyboardEvent): void;
  allowInInputs?: boolean;
  when?(): boolean;
}

const bindings = new Map<string, { b: Binding; stamp: number }>();
let stamp = 0;
let popupOpen = 0;
/** `popupOpen > 0` as of the capture phase of the keydown being handled; see startShortcuts. */
let popupAtKeydown = false;
let rebind: (() => void) | null = null;
let nextId = 0;

/** Keys that act again while held down (auto-repeat): moving the focus through a list. Everything else fires once. */
const REPEATABLE = new Set(['j', 'k', 'ArrowUp', 'ArrowDown']);

/** Latest registration wins per key within a scope; issue beats collection beats global. */
const RANK: Record<Scope, number> = { issue: 3, collection: 2, global: 1 };

/** Inputs that do not take typed text; letter shortcuts stay live while one of these has focus. */
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image']);

const typing = (e: KeyboardEvent) => {
  const t = e.target;
  if (!(t instanceof Element)) return false;
  if (t instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(t.type) || t.closest('[cmdk-root]') !== null;
  return (t instanceof HTMLElement && t.isContentEditable) || ['TEXTAREA', 'SELECT'].includes(t.tagName) || t.closest('[cmdk-root]') !== null;
};

/**
 * tinykeys refuses a press when Shift is down and the binding did not mention it, but "?" (and "!", "+"...) can only be
 * typed with Shift on most layouts. Treat Shift as optional for any press that is a single punctuation character.
 */
function normalize(keys: string): string {
  return keys
    .trim()
    .split(/\s+/)
    .map((press) => (/^[^\w\s]$/.test(press) ? `[Shift]+${press}` : press))
    .join(' ');
}

export function registerBinding(b: Binding): () => void {
  bindings.set(b.id, { b, stamp: ++stamp });
  rebind?.();
  return () => {
    bindings.delete(b.id);
    rebind?.();
  };
}

export const listBindings = (): Binding[] => [...bindings.values()].map((e) => e.b);

/** Reference-counted: nested popups (a menu inside a dialog) each count once. */
export const setPopupOpen = (open: boolean): void => {
  popupOpen = Math.max(0, popupOpen + (open ? 1 : -1));
};

export const shortcutFor = (label: string): string | undefined => listBindings().find((b) => b.label === label)?.keys;

export const newBindingId = (): string => String(++nextId);

export function startShortcuts(target: Window): () => void {
  let unsubscribe = () => {};
  let keySet = '';
  // Radix closes a popup on the same Enter/Space/Escape keydown that a binding would also match, and React flushes
  // that close (popupOpen back to 0) before our bubble-phase listener runs. A capture listener on the window runs
  // before any of it, so it sees whether a popup was open when the key went down.
  const snapshot = () => {
    popupAtKeydown = popupOpen > 0;
  };
  target.addEventListener('keydown', snapshot, true);

  const resolve = (nk: string) => (e: KeyboardEvent) => {
    const candidates = [...bindings.values()].filter((x) => normalize(x.b.keys) === nk && (x.b.when?.() ?? true));
    if (candidates.length === 0) return;
    const best = candidates.sort((a, b) => RANK[b.b.scope] - RANK[a.b.scope] || b.stamp - a.stamp)[0].b;
    if (popupAtKeydown) return;
    if (typing(e) && !best.allowInInputs) return;
    e.preventDefault();
    best.run(e);
  };

  // One long-lived tinykeys listener, so a pending `g` survives bindings (un)registering. Handlers resolve against the
  // live registry; the listener is rebuilt only when the SET of keys changes.
  rebind = () => {
    // tinykeys fires the first matching entry in map order, and a single key would swallow the second press of a
    // sequence that ends in the same key ("s" vs "g s"). Longest sequences go first.
    const normalized = [...new Set(listBindings().map((b) => normalize(b.keys)))].sort((a, b) => b.split(' ').length - a.split(' ').length || a.localeCompare(b));
    const next = normalized.join('\n');
    if (next === keySet) return;
    keySet = next;
    unsubscribe();
    // We do our own focus-target check (it needs per-binding allowInInputs), so only skip IME composition and key
    // repeat: a held ⌘⌫ must trash one issue, not one per repeat. Moving through the list is the exception.
    unsubscribe = tinykeys(target, Object.fromEntries(normalized.map((nk) => [nk, resolve(nk)])), {
      ignore: (e) => e.isComposing || (e.repeat && !REPEATABLE.has(e.key)),
    });
  };
  rebind();
  return () => {
    unsubscribe();
    target.removeEventListener('keydown', snapshot, true);
    rebind = null;
  };
}
