import * as RM from '@radix-ui/react-dropdown-menu';
import { useState, type ComponentPropsWithoutRef } from 'react';
import { usePopupGuard } from '../../shortcuts/useShortcut';

const rowClass = 'flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted outline-none data-[highlighted]:bg-wash/[0.07] data-[highlighted]:text-fg data-[disabled]:opacity-50';

/** Radix Root, plus tracking of its open state so shortcuts stay quiet while a menu owns the keyboard. */
function Root({ open, defaultOpen, onOpenChange, ...props }: ComponentPropsWithoutRef<typeof RM.Root>) {
  const [inner, setInner] = useState(defaultOpen ?? false);
  const value = open ?? inner;
  usePopupGuard(value);
  return <RM.Root open={value} onOpenChange={(o) => { setInner(o); onOpenChange?.(o); }} {...props} />;
}

function Content({ className = '', sideOffset = 6, collisionPadding = 12, ...props }: ComponentPropsWithoutRef<typeof RM.Content>) {
  return (
    <RM.Portal>
      <RM.Content sideOffset={sideOffset} collisionPadding={collisionPadding} className={`popover z-50 min-w-48 p-1 animate-pop-in ${className}`} {...props} />
    </RM.Portal>
  );
}

function Item({ className = '', ...props }: ComponentPropsWithoutRef<typeof RM.Item>) {
  return <RM.Item className={`${rowClass} ${className}`} {...props} />;
}

function Separator({ className = '', ...props }: ComponentPropsWithoutRef<typeof RM.Separator>) {
  return <RM.Separator className={`-mx-1 my-1 h-px bg-line ${className}`} {...props} />;
}

function Label({ className = '', ...props }: ComponentPropsWithoutRef<typeof RM.Label>) {
  return <RM.Label className={`px-2.5 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-faint uppercase ${className}`} {...props} />;
}

/** A choice inside a `RadioGroup`; renders `role="menuitemradio"` with a check on the current value. */
function RadioItem({ className = '', children, ...props }: ComponentPropsWithoutRef<typeof RM.RadioItem>) {
  return (
    <RM.RadioItem className={`${rowClass} data-[state=checked]:text-fg ${className}`} {...props}>
      <span className="min-w-0 flex-1">{children}</span>
      <RM.ItemIndicator className="text-violet" aria-hidden="true">
        ✓
      </RM.ItemIndicator>
    </RM.RadioItem>
  );
}

/** An on/off option; renders `role="menuitemcheckbox"` with a check while on. */
function CheckboxItem({ className = '', children, ...props }: ComponentPropsWithoutRef<typeof RM.CheckboxItem>) {
  return (
    <RM.CheckboxItem className={`${rowClass} data-[state=checked]:text-fg ${className}`} {...props}>
      <span className="min-w-0 flex-1">{children}</span>
      <RM.ItemIndicator className="text-violet" aria-hidden="true">
        ✓
      </RM.ItemIndicator>
    </RM.CheckboxItem>
  );
}

/** `SegmentItem` is the bare Radix radio item, for segmented controls that style themselves. */
export const Menu = { Root, Trigger: RM.Trigger, Content, Item, Separator, Label, Group: RM.Group, RadioGroup: RM.RadioGroup, RadioItem, CheckboxItem, SegmentItem: RM.RadioItem };
