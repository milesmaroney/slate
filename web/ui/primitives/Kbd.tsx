import { useSyncExternalStore } from 'react';

export const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** True on Apple platforms. The platform never changes at runtime, so the store has nothing to subscribe to. */
export function useIsMac(): boolean {
  return useSyncExternalStore(() => () => {}, isMac, () => false);
}

function glyphs(mac: boolean): Record<string, string> {
  return { $mod: mac ? '⌘' : 'Ctrl', Shift: '⇧', Alt: mac ? '⌥' : 'Alt', Enter: '↵', Escape: 'Esc', Backspace: '⌫', ArrowUp: '↑', ArrowDown: '↓', Space: 'Space' };
}

export function Kbd({ keys }: { keys: string }) {
  const glyph = glyphs(useIsMac());
  const parts = keys.split(/\s+/).flatMap((chord, i) => (i ? ['then', ...chord.split('+')] : chord.split('+')));
  return (
    <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-faint">
      {parts.map((p, i) => (p === 'then' ? <span key={i}>then</span> : <kbd key={i} className="rounded border border-line bg-wash/5 px-1 font-sans">{glyph[p] ?? p.replace(/^Key/, '').toUpperCase()}</kbd>))}
    </span>
  );
}
