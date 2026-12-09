import { useSyncExternalStore } from 'react';

/**
 * Light or dark (SLATE-94). The choice is per device, in `slate:theme`, shared by every tab; "system" follows the
 * OS. index.html applies it before first paint with the same rules (keep the two in step); this module keeps it
 * applied when the choice or the OS setting changes. It survives Sign out: it belongs to the device, not the account.
 */
export type ThemeChoice = 'system' | 'light' | 'dark';
export const THEME_KEY = 'slate:theme';
/** <meta name="theme-color">: the page's ink, so the browser and PWA chrome match it. */
const CHROME = { dark: '#07080d', light: '#f4f5f9' } as const;

const listeners = new Set<() => void>();
const systemLight = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches;

export function readTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'system' ? v : 'dark';
  } catch {
    return 'dark';
  }
}

export const resolveTheme = (choice: ThemeChoice): 'light' | 'dark' => (choice === 'system' ? (systemLight() ? 'light' : 'dark') : choice);

export function applyTheme(choice: ThemeChoice = readTheme()) {
  const mode = resolveTheme(choice);
  document.documentElement.dataset.theme = mode;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', CHROME[mode]);
}

export function setTheme(choice: ThemeChoice) {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // private mode: the choice lasts for this page only
  }
  current = choice;
  applyTheme(choice);
  for (const fn of listeners) fn();
}

// Without storage the choice lives here for the page's lifetime.
let current = readTheme();
const snapshot = () => current;

/** Starts following other tabs and the OS. Called once from main.tsx. */
export function watchTheme() {
  applyTheme(current);
  addEventListener('storage', (e) => {
    if (e.key !== THEME_KEY && e.key !== null) return;
    current = readTheme();
    applyTheme(current);
    for (const fn of listeners) fn();
  });
  if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => current === 'system' && applyTheme(current));
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export function useTheme(): [ThemeChoice, (t: ThemeChoice) => void] {
  return [useSyncExternalStore(subscribe, snapshot), setTheme];
}
