import { useRef, type PointerEvent as ReactPointerEvent } from 'react';

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Movement before a gesture picks a direction; below it a touch is still a tap. */
const SLOP = 8;

/**
 * Swipe to dismiss: drag `ref`'s element along `axis` towards `sign` (-1 left/up, 1 right/down) and it follows the
 * finger. Let go past `distance` px, or with a flick, and `onDismiss` runs (the element stays where the finger left it,
 * so a closing animation carries on from there); otherwise it springs back. A gesture that starts along the other axis,
 * or the wrong way, is left alone (it scrolls), and a drag never ends in a click on whatever it started on.
 */
export function useSwipeDismiss<T extends HTMLElement>({ axis, sign, distance = 80, onDismiss }: {
  axis: 'x' | 'y'; sign: 1 | -1; distance?: number; onDismiss(): void;
}) {
  const ref = useRef<T>(null);
  const g = useRef<{ id: number; x: number; y: number; t: number; state: 'pending' | 'drag' | 'off'; last: number; lastT: number } | null>(null);

  const offset = (e: ReactPointerEvent) => {
    const s = g.current!;
    return axis === 'x' ? e.clientX - s.x : e.clientY - s.y;
  };
  const place = (d: number) => {
    const el = ref.current;
    if (!el) return;
    el.style.transition = 'none';
    el.style.transform = d === 0 ? '' : axis === 'x' ? `translateX(${d}px)` : `translateY(${d}px)`;
  };
  const springBack = () => {
    const el = ref.current;
    if (!el) return;
    el.style.transition = reducedMotion() ? 'none' : 'transform 220ms var(--ease-out-quint)';
    el.style.transform = '';
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    g.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, state: 'pending', last: 0, lastT: e.timeStamp };
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const s = g.current;
    if (!s || s.id !== e.pointerId || s.state === 'off') return;
    const along = offset(e);
    if (s.state === 'pending') {
      const across = axis === 'x' ? e.clientY - s.y : e.clientX - s.x;
      if (Math.abs(along) < SLOP && Math.abs(across) < SLOP) return;
      if (Math.abs(along) <= Math.abs(across) || Math.sign(along) !== sign) {
        s.state = 'off';
        return;
      }
      s.state = 'drag';
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    }
    // Only towards dismissal; the other way it stays put.
    const d = sign * Math.max(0, sign * along);
    s.lastT = e.timeStamp;
    s.last = d;
    place(d);
  };
  const end = (e: ReactPointerEvent, cancelled: boolean) => {
    const s = g.current;
    if (!s || s.id !== e.pointerId) return;
    g.current = null;
    if (s.state !== 'drag') return;
    // The drag isn't a tap: swallow the click it would otherwise end in.
    const swallow = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
    const travelled = sign * s.last;
    const velocity = travelled / Math.max(1, e.timeStamp - s.t);
    if (!cancelled && (travelled > distance || (travelled > 24 && velocity > 0.6))) onDismiss();
    else springBack();
  };

  return {
    ref,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (e: ReactPointerEvent) => end(e, false),
      onPointerCancel: (e: ReactPointerEvent) => end(e, true),
    },
  };
}
