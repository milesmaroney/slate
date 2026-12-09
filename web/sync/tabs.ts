const TAB_KEY = 'slate-tab-id';

export interface TabIdentity {
  tabId: string;
  release(): void;
}

/** Holds the Web Lock `slate-tab:<id>` until released; resolves null if another tab already holds it. */
function hold(tabId: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    void navigator.locks.request(`slate-tab:${tabId}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return undefined;
      }
      return new Promise<void>((done) => resolve(done));
    });
  });
}

/**
 * FM-19: each tab keeps a stable id (sessionStorage survives reloads) and holds a lock named after it
 * for its whole life. A duplicated tab copies sessionStorage, finds the lock taken, and picks a new id.
 */
export async function claimTab(): Promise<TabIdentity> {
  let tabId = sessionStorage.getItem(TAB_KEY) ?? crypto.randomUUID();
  let release = await hold(tabId);
  if (!release) {
    tabId = crypto.randomUUID();
    release = (await hold(tabId))!;
  }
  sessionStorage.setItem(TAB_KEY, tabId);
  return { tabId, release };
}

/** True if this document still holds the lock for `tabId`. */
export async function holdsTab(tabId: string): Promise<boolean> {
  const { held } = await navigator.locks.query();
  return (held ?? []).some((l) => l.name === `slate-tab:${tabId}`);
}

/** Runs `fn` while holding a gone tab's lock. Returns false (without running) if that tab is alive. */
export function whenTabGone(tabId: string, fn: () => Promise<void>): Promise<boolean> {
  return navigator.locks.request(`slate-tab:${tabId}`, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await fn();
    return true;
  });
}
