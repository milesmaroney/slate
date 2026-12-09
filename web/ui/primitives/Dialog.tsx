import * as RD from '@radix-ui/react-dialog';
import { usePopupGuard } from '../../shortcuts/useShortcut';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function Dialog({ title, open = true, onClose, children, size = 'md', fallbackFocus }: {
  title: string;
  open?: boolean;
  onClose(): void;
  children: ReactNode;
  size?: 'md' | 'lg';
  /** Where focus goes on close when the opener is gone (the dialog removed the row its button was on). */
  fallbackFocus?: () => HTMLElement | null;
}) {
  // Radix only restores focus to a Dialog.Trigger. Ours open from anywhere (buttons, shortcuts, menus), so remember
  // whatever had focus when the dialog opened. A layout effect runs before Radix moves focus into the content.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]);
  usePopupGuard(open);
  return (
    <RD.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" />
        <RD.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (opener.current?.isConnected) opener.current.focus();
            else fallbackFocus?.()?.focus();
          }}
          className={`popover fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 p-6 animate-pop-in ${size === 'lg' ? 'max-w-2xl' : 'max-w-md'}`}
        >
          <RD.Title className="mb-4 text-lg font-semibold tracking-tight">{title}</RD.Title>
          {children}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
