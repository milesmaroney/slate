import { useSyncExternalStore, type ReactNode } from 'react';
import { MutationError } from '../../shared/errors';

export interface ToastOptions {
  /** A button in the toast; clicking it runs `run` and dismisses the toast. */
  action?: { label: string; run(): void };
  /** A toast with the same key replaces the previous one instead of stacking. */
  key?: string;
  /**
   * Announce politely (role="status") instead of interrupting (role="alert"). For ambient news such as another
   * actor's edits; errors and undo offers stay alerts.
   */
  polite?: boolean;
  /** Stays until its action is used; never times out or makes room for newer toasts. */
  persistent?: boolean;
}

interface Toast {
  id: number;
  message: ReactNode;
  action?: ToastOptions['action'];
  key?: string;
  polite?: boolean;
  persistent?: boolean;
}

const MAX_VISIBLE = 3;
let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

const dismiss = (id: number) => {
  if (!toasts.some((t) => t.id === id)) return;
  toasts = toasts.filter((t) => t.id !== id);
  emit();
};

export function toast(message: ReactNode, opts: ToastOptions = {}): void {
  const item: Toast = { id: nextId++, message, action: opts.action, key: opts.key, polite: opts.polite, persistent: opts.persistent };
  const rest = opts.key === undefined ? toasts : toasts.filter((t) => t.key !== opts.key);
  const next = [...rest, item];
  // The oldest make room, except persistent ones.
  for (let i = 0; next.length > MAX_VISIBLE && i < next.length; ) {
    if (next[i].persistent) i++;
    else next.splice(i, 1);
  }
  toasts = next;
  emit();
  if (!item.persistent) setTimeout(() => dismiss(item.id), 6000);
}

/** Removes the toast shown with `key`, if it is still up. */
export function dismissToast(key: string): void {
  if (!toasts.some((t) => t.key === key)) return;
  toasts = toasts.filter((t) => t.key !== key);
  emit();
}

/** What to show a person for an error. A MutationError gives its `display` text (no field paths). */
export function messageOf(e: unknown): string {
  if (e instanceof MutationError) return e.display;
  if (e instanceof Error) return e.name === 'NotAllowedError' ? 'The passkey request was canceled. Try again, or email yourself a sign-in link.' : e.message;
  return String(e);
}

export function Toaster() {
  const items = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => toasts,
  );
  return (
    <div className="pointer-events-none fixed right-4 bottom-[calc(1rem+var(--bottom-bar,0px))] z-[60] flex flex-col gap-2">
      {items.map((t) => (
        <div key={t.id} role={t.polite ? 'status' : 'alert'} className="glass pointer-events-auto flex max-w-sm items-center gap-3 px-4 py-3 text-sm">
          <span className="min-w-0 flex-1">{t.message}</span>
          {t.action && (
            <button
              type="button"
              className="shrink-0 rounded-md px-2 py-1 text-sm font-semibold text-violet transition hover:bg-wash/5 hover:text-fg"
              onClick={() => {
                t.action!.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
