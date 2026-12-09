import type { InboxItem } from '../../shared/inbox';
import type { MemoryStore } from '../../shared/memory-store';
import type { SyncClient } from '../sync/client';
import { messageOf, toast } from '../ui/toast';

/** How far the person has read an issue's changes: their `inboxReads` marker, 0 without one. */
export const readSeqOf = (s: MemoryStore, meId: string, issueId: string): number => s.get('inboxReads', `${meId}:${issueId}`)?.readSeq ?? 0;

/** Unread: a qualifying change newer than the person's marker. The marker syncs, so this agrees across tabs and devices. */
export const isUnread = (s: MemoryStore, meId: string, item: InboxItem): boolean => item.latestSeq > readSeqOf(s, meId, item.issueId);

export const unreadItems = (s: MemoryStore, meId: string, items: InboxItem[]): InboxItem[] => items.filter((i) => isUnread(s, meId, i));

/** The sidebar badge: the count, "99+" past 99. */
export const badgeText = (n: number): string => (n > 99 ? '99+' : String(n));

function attempt(run: () => void): void {
  try {
    run();
  } catch (e) {
    toast(messageOf(e));
  }
}

/** Reads the issue up to its newest change. A newer change arriving meanwhile stays unread (FM-52). */
export function markRead(client: SyncClient, item: InboxItem): void {
  attempt(() => client.mutate('inbox.markRead', { issueIds: [item.issueId], seqs: [item.latestSeq] }));
}

export function markUnread(client: SyncClient, item: InboxItem): void {
  attempt(() => client.mutate('inbox.markUnread', { issueId: item.issueId }));
}

/**
 * Reads every unread item shown, up to the newest change among them. Items already read are left out (a marker never
 * lowers, so sending them would change nothing). Returns how many it read.
 */
export function markAllRead(client: SyncClient, s: MemoryStore, meId: string, items: InboxItem[]): number {
  const unread = unreadItems(s, meId, items);
  if (unread.length === 0) return 0;
  const upToSeq = Math.max(...unread.map((i) => i.latestSeq));
  attempt(() => client.mutate('inbox.markAllRead', { upToSeq, issueIds: unread.map((i) => i.issueId) }));
  return unread.length;
}
