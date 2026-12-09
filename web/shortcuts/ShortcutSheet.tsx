import { useState } from 'react';
import { Dialog, Kbd } from '../ui/primitives';
import { listBindings } from './registry';
import { useShortcut } from './useShortcut';

export function ShortcutSheet() {
  const [open, setOpen] = useState(false);
  useShortcut({ keys: '?', scope: 'global', label: 'Shortcut sheet', group: 'General', run: () => setOpen(true) }, []);
  return open ? <Sheet onClose={() => setOpen(false)} /> : null;
}

function Sheet({ onClose }: { onClose(): void }) {
  // Only what is registered right now: a project page lists its list shortcuts, the issue page its own.
  const groups = new Map<string, Map<string, string>>();
  for (const b of listBindings()) {
    const rows = groups.get(b.group) ?? new Map<string, string>();
    if (!rows.has(b.label)) rows.set(b.label, b.keys);
    groups.set(b.group, rows);
  }
  return (
    <Dialog title="Keyboard shortcuts" size="lg" onClose={onClose}>
      <div className="grid max-h-[70vh] gap-x-8 gap-y-5 overflow-y-auto sm:grid-cols-2">
        {[...groups].map(([group, rows]) => (
          <section key={group} aria-label={group}>
            <h3 className="mb-1.5 text-[11px] font-semibold tracking-wide text-faint uppercase">{group}</h3>
            <ul className="grid gap-1">
              {[...rows].map(([label, keys]) => (
                <li key={label} className="flex items-center gap-3 text-sm text-muted">
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <Kbd keys={keys} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
