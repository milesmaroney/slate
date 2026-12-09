import * as RT from '@radix-ui/react-tooltip';
import type { ReactNode } from 'react';
import { shortcutFor } from '../../shortcuts/registry';
import { Kbd } from './Kbd';
import { useIsDesktop } from '../useMedia';

export function TooltipProvider({ children }: { children: ReactNode }) {
  return <RT.Provider delayDuration={400} skipDelayDuration={200}>{children}</RT.Provider>;
}

/**
 * `shortcut` is tinykeys syntax shown as keys. `binding` names a registered shortcut instead; its keys are looked up
 * when the tooltip opens, because bindings register in effects that run after the trigger first renders.
 */
export function Tooltip({ label, shortcut, binding, side = 'bottom', children }: {
  label: string;
  shortcut?: string;
  binding?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  children: ReactNode;
}) {
  // Below md there is no hover and no shortcut keys to show: no tooltip, so a focused control in a phone sheet or the
  // drawer doesn't grow one (it would also take the first Escape meant for the drawer).
  const desktop = useIsDesktop();
  if (!desktop) return children;
  return (
    <RT.Root delayDuration={400}>
      <RT.Trigger asChild>{children}</RT.Trigger>
      <RT.Portal>
        <RT.Content side={side} sideOffset={6} collisionPadding={8} className="popover z-50 flex items-center gap-2 px-2 py-1 text-xs text-muted animate-pop-in">
          {label}
          <TooltipKeys shortcut={shortcut} binding={binding} />
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  );
}

/** Rendered only while the tooltip is open, so the registry lookup sees every mounted binding. */
function TooltipKeys({ shortcut, binding }: { shortcut?: string; binding?: string }) {
  const keys = shortcut ?? (binding ? shortcutFor(binding) : undefined);
  return keys ? <Kbd keys={keys} /> : null;
}
