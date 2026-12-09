import { useSyncExternalStore } from 'react';
import type { PageId } from './commands';

/**
 * Whether the command palette is open. $mod+K, the sidebar's search button and the phone top bar's search button all
 * open it through here; the palette closes itself.
 */
let open = false;
const listeners = new Set<() => void>();

export function setPaletteOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  listeners.forEach((fn) => fn());
}

export const openPalette = (): void => setPaletteOpen(true);

/** The page the palette opens on (`G V`: the view list), taken once by the palette as it opens. */
let startPage: PageId | null = null;

export function openPaletteAt(page: PageId): void {
  startPage = page;
  if (open) setPaletteOpen(false);
  setPaletteOpen(true);
}

export function takeStartPage(): PageId | null {
  const page = startPage;
  startPage = null;
  return page;
}

export function usePaletteOpen(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => open,
  );
}
