import { useState } from 'react';
import { Popover } from '../../ui/primitives';
import { PICKER_LABELS } from './options';
import { PropertyPicker } from './PropertyPicker';
import { closePicker, usePickerRequest } from './target';

/**
 * The one mounted picker. Opened by `openPicker(...)` from rows, the selection bar, shortcuts, the issue page and the
 * palette. When the opener has no usable anchor (a shortcut with nothing focused, or a row that has since unmounted)
 * the popover hangs from a point near the top centre of the window instead.
 */
export function PickerHost() {
  const req = usePickerRequest();
  const [fallback, setFallback] = useState<HTMLElement | null>(null);
  if (!req) return null;
  const anchor = req.anchor?.isConnected ? req.anchor : fallback;
  return (
    <>
      <div ref={setFallback} aria-hidden="true" className="pointer-events-none fixed top-28 left-1/2 size-0" />
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) closePicker();
        }}
        anchor={anchor}
        label={PICKER_LABELS[req.kind].title}
        align={req.anchor?.isConnected ? 'start' : 'center'}
        // On a phone, status and priority are short lists: show them, without the keyboard covering half.
        sheetFocus={req.kind === 'status' || req.kind === 'priority' ? 'list' : 'first'}
      >
        <PropertyPicker key={`${req.kind}:${req.issueIds.join(',')}`} request={req} />
      </Popover>
    </>
  );
}
