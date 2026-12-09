import { toast } from '../ui/toast';

/**
 * The persistent "Update ready — reload" prompt for a waiting service worker. Reload is always the person's choice,
 * never a silent swap: like FM-36's "Slate was updated — reload to finish.", it never reloads under unsent edits on
 * its own (those are in IndexedDB and are sent after the reload, FM-18).
 */
export function showUpdateToast(apply: () => void): void {
  toast('Update ready — reload', { key: 'sw-update', persistent: true, polite: true, action: { label: 'Reload', run: apply } });
}
