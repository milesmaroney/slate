import { useSyncExternalStore } from 'react';

/** Tailwind's `md` breakpoint: the sidebar, popovers, multi-select and the peek live at or above it. */
export const MD_QUERY = '(min-width: 768px)';

/**
 * One `MediaQueryList` per query, with a `subscribe` and `getSnapshot` that keep their identity, so
 * `useSyncExternalStore` subscribes once per component rather than on every render.
 */
interface Media { subscribe(onChange: () => void): () => void; getSnapshot(): boolean }
const medias = new Map<string, Media>();

function media(query: string): Media {
  let m = medias.get(query);
  if (!m) {
    const list = matchMedia(query);
    m = {
      subscribe(onChange) {
        list.addEventListener('change', onChange);
        return () => list.removeEventListener('change', onChange);
      },
      getSnapshot: () => list.matches,
    };
    medias.set(query, m);
  }
  return m;
}

/** Whether a media query matches, kept current as the window resizes. */
export function useMedia(query: string): boolean {
  const m = media(query);
  return useSyncExternalStore(m.subscribe, m.getSnapshot);
}

/** True from the `md` breakpoint up; false on a phone-width window. */
export const useIsDesktop = () => useMedia(MD_QUERY);

/**
 * How far the on-screen keyboard (or any browser chrome) covers the bottom of the layout viewport, from
 * `visualViewport`. Fixed elements are laid out against the layout viewport, so a sheet lifts itself by this much.
 * Written to `--keyboard-inset` and `--visual-height` on the root element while at least one caller is mounted.
 */
let users = 0;
let stop: (() => void) | null = null;

function track(): () => void {
  const vv = window.visualViewport;
  const root = document.documentElement;
  if (!vv) return () => {};
  const update = () => {
    const inset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
    root.style.setProperty('--keyboard-inset', `${inset}px`);
    root.style.setProperty('--visual-height', `${Math.round(vv.height)}px`);
  };
  update();
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  return () => {
    vv.removeEventListener('resize', update);
    vv.removeEventListener('scroll', update);
    root.style.removeProperty('--keyboard-inset');
    root.style.removeProperty('--visual-height');
  };
}

export function retainKeyboardInset(): () => void {
  if (users++ === 0) stop = track();
  return () => {
    if (--users === 0) {
      stop?.();
      stop = null;
    }
  };
}
