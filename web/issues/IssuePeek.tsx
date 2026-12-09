import { useEffect } from 'react';
import { IssueView } from './IssueView';

export const PEEK_MEDIA = '(min-width: 768px)';

/** Peeks are a desktop affordance: below `md` there is no room beside the list, so Space does nothing there. */
export const canPeek = () => window.matchMedia(PEEK_MEDIA).matches;

/**
 * After the peek closes or swaps issues, focus that was inside it (now unmounted) goes back to the list's focused row,
 * so the keyboard keeps working where the user left off. Focus the user put somewhere else stays there.
 */
export function refocusRow(): void {
  requestAnimationFrame(() => {
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected || !!active.closest('[aria-label="Issue peek"]');
    if (lost) document.querySelector<HTMLElement>('[data-focus-key][data-focused="true"]')?.focus();
  });
}

/**
 * The focused issue beside the list, opened with Space. It follows list focus (J/K) while open. The list owns the keys
 * (Escape closes, property keys act on the selection or the focused issue); the peek adds $mod+Enter for the full page.
 * List focus stays on the row, so J/K keep moving through the list.
 */
export function IssuePeek({ issueId, onClose }: { issueId: string; onClose(): void }) {
  // A Delete from the peek's menu swaps it to the neighbour; the menu's trigger went with the old issue.
  useEffect(() => refocusRow(), [issueId]);
  return (
    <aside
      role="complementary"
      aria-label="Issue peek"
      className="popover animate-peek-in fixed top-0 right-0 z-40 hidden h-full w-[520px] max-w-full overflow-y-auto rounded-none border-y-0 border-r-0 md:block"
    >
      <IssueView key={issueId} issueId={issueId} mode="peek" onClose={onClose} />
    </aside>
  );
}
