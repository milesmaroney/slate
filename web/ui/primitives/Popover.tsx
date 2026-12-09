import * as RD from '@radix-ui/react-dialog';
import * as RP from '@radix-ui/react-popover';
import { usePopupGuard } from '../../shortcuts/useShortcut';
import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { retainKeyboardInset, useIsDesktop } from '../useMedia';
import { useSwipeDismiss } from '../useSwipe';

/**
 * The opener, or, if it has since been replaced (a list row remounts when it moves to another group), the element now
 * carrying the same `data-focus-key`.
 */
function restorable(opener: HTMLElement | null): HTMLElement | null {
  if (!opener || opener.isConnected) return opener;
  const key = opener.getAttribute('data-focus-key');
  return key ? document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
}

/**
 * A popover from `md` up; below it, a bottom sheet (see `Sheet`). Every picker goes through here, so they all switch.
 * `sheetFocus: 'list'` keeps the on-screen keyboard down when the sheet opens: focus goes to the list (a cmdk root takes
 * arrow keys and Enter) instead of the search field, so a short list of choices is in view at once.
 */
export function Popover({ open, onOpenChange, trigger, anchor, label, align = 'start', side = 'bottom', onCloseAutoFocus, sheetFocus = 'first', children }: {
  open: boolean; onOpenChange(open: boolean): void; trigger?: ReactNode; anchor?: HTMLElement | null; label: string;
  align?: 'start' | 'center' | 'end'; side?: 'top' | 'bottom' | 'left' | 'right';
  /** With a trigger: runs as focus is about to return to it; `preventDefault()` sends focus elsewhere instead. */
  onCloseAutoFocus?(e: Event): void;
  sheetFocus?: 'first' | 'list';
  children: ReactNode;
}) {
  // Without a trigger Radix has nothing to hand focus back to. Remember whatever had focus when the popover
  // opened (a layout effect runs before Radix moves focus into the content) and restore it on close.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]);
  const content = useRef<HTMLDivElement | null>(null);
  const desktop = useIsDesktop();
  const mounted = open && (!desktop || !!trigger || !!anchor);
  usePopupGuard(mounted);

  const restoreFocus = (e: Event) => {
    e.preventDefault();
    // Focus only returns to the opener if it was lost with the popover. If the user clicked another
    // focusable element outside, leave it there.
    const active = document.activeElement;
    const lost = !active || active === document.body || !!content.current?.contains(active);
    if (lost) restorable(opener.current)?.focus();
  };

  if (!desktop) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange} trigger={trigger} label={label} focus={sheetFocus} onCloseAutoFocus={trigger ? onCloseAutoFocus : restoreFocus} contentRef={content}>
        {children}
      </Sheet>
    );
  }

  if (open && !trigger && !anchor) return null;
  return (
    <RP.Root open={open} onOpenChange={onOpenChange}>
      {anchor && <RP.Anchor virtualRef={{ current: anchor }} />}
      {trigger && <RP.Trigger asChild>{trigger}</RP.Trigger>}
      <RP.Portal>
        <RP.Content
          ref={content}
          aria-label={label}
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={12}
          onCloseAutoFocus={trigger ? onCloseAutoFocus : restoreFocus}
          className="popover z-50 w-72 p-1 animate-pop-in"
        >
          {children}
        </RP.Content>
      </RP.Portal>
    </RP.Root>
  );
}

/**
 * A modal sheet along the bottom of a phone screen: a drag handle and title, at most 85% of the screen tall, clear
 * of the home indicator, and lifted above the on-screen keyboard (`--keyboard-inset`, from `visualViewport`). Swipe
 * the header down, tap outside or press Escape to close it.
 */
function Sheet({ open, onOpenChange, trigger, label, focus, onCloseAutoFocus, contentRef, children }: {
  open: boolean; onOpenChange(open: boolean): void; trigger?: ReactNode; label: string; focus: 'first' | 'list';
  onCloseAutoFocus?(e: Event): void; contentRef: RefObject<HTMLDivElement | null>; children: ReactNode;
}) {
  useEffect(() => (open ? retainKeyboardInset() : undefined), [open]);
  const swipe = useSwipeDismiss<HTMLDivElement>({ axis: 'y', sign: 1, onDismiss: () => onOpenChange(false) });
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      {trigger && <RD.Trigger asChild>{trigger}</RD.Trigger>}
      <RD.Portal>
        {/* z-50 like a Dialog's content, and later in the DOM: a sheet opened from a dialog dims the dialog too. */}
        <RD.Overlay className="fixed inset-0 z-50 bg-black/50 animate-fade-in data-[state=closed]:animate-fade-out" />
        <RD.Content
          ref={(el) => {
            swipe.ref.current = el;
            contentRef.current = el;
          }}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            if (focus !== 'list') return;
            e.preventDefault();
            const sheet = e.currentTarget as HTMLElement;
            const list = sheet.querySelector<HTMLElement>('[cmdk-root]') ?? sheet;
            if (!list.hasAttribute('tabindex')) list.tabIndex = -1;
            list.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={onCloseAutoFocus}
          className="popover sheet fixed inset-x-0 z-50 flex flex-col rounded-b-none! border-b-0! outline-none animate-sheet-in data-[state=closed]:animate-sheet-out"
        >
          <div {...swipe.handlers} className="shrink-0 touch-none px-4 pt-2 pb-1.5">
            <div aria-hidden="true" className="mx-auto mb-2 h-1 w-9 rounded-full bg-wash/20" />
            <RD.Title className="text-xs font-semibold tracking-wide text-faint uppercase">{label}</RD.Title>
          </div>
          <div className="sheet-body flex min-h-0 flex-1 flex-col overflow-y-auto px-1 pb-1">{children}</div>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
