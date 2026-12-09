/** The workspace slug last opened on this device, so the bare address lands there. No storage: nothing is remembered. */
const KEY = 'slate:last-workspace';

export function rememberWorkspace(slug: string): void {
  try {
    localStorage.setItem(KEY, slug);
  } catch {
    // No storage: the first workspace opens next time.
  }
}

export function lastWorkspace(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
