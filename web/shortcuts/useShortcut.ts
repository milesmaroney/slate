import { useEffect, useRef } from 'react';
import { newBindingId, registerBinding, setPopupOpen, type Binding } from './registry';

/** Registers while mounted. `run` and `when` always see the latest render's closure; `deps` re-register on change. */
export function useShortcut(b: Omit<Binding, 'id'>, deps: unknown[]): void {
  const ref = useRef(b);
  ref.current = b;
  useEffect(
    () => registerBinding({ ...b, id: newBindingId(), run: (e) => ref.current.run(e), when: () => ref.current.when?.() ?? true }),
    [b.keys, b.scope, b.label, b.group, b.allowInInputs, ...deps], // eslint-disable-line react-hooks/exhaustive-deps
  );
}

/** While `open`, every binding except Escape is suppressed (a popup owns the keyboard). */
export function usePopupGuard(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    setPopupOpen(true);
    return () => setPopupOpen(false);
  }, [open]);
}
