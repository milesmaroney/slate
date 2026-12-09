import { animate, motion, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState, type ReactNode, type SVGProps } from 'react';

/** Motion's ease-out-quint, the same curve as the CSS `--ease-out-quint`. */
const EASE = [0.22, 1, 0.36, 1] as const;

export function useChartMotion(): { reduced: boolean } {
  return { reduced: useReducedMotion() ?? false };
}

/** How a shape follows new data after mount (spec §2.6: updates transition). */
const MORPH = { duration: 0.45, ease: EASE };

/**
 * A line that draws itself in on mount, then morphs to each new `d` (paths with the same number of points interpolate;
 * others switch at once). Drawing works through `stroke-dasharray`, so a dashed line passes `draw={false}` and fades
 * in instead (its dashes would be lost).
 */
export function DrawPath({ d, className, delay = 0, draw = true, ...rest }: { d: string; className?: string; delay?: number; draw?: boolean } & Omit<SVGProps<SVGPathElement>, 'd'>) {
  const { reduced } = useChartMotion();
  const from = draw ? { pathLength: 0, opacity: 0, d } : { opacity: 0, d };
  const to = draw ? { pathLength: 1, opacity: 1, d } : { opacity: 1, d };
  return (
    <motion.path
      className={className}
      initial={reduced ? { d } : from}
      animate={to}
      transition={reduced ? { duration: 0 } : { duration: draw ? 0.9 : 0.5, delay, ease: EASE, d: MORPH }}
      {...(rest as object)}
    />
  );
}

/** A filled shape (an area, the cone) that morphs to each new `d`; its entrance comes from the parent (`Grow`). */
export function MorphPath({ d, ...rest }: { d: string } & Omit<SVGProps<SVGPathElement>, 'd'>) {
  const { reduced } = useChartMotion();
  return <motion.path initial={{ d }} animate={{ d }} transition={reduced ? { duration: 0 } : MORPH} {...(rest as object)} />;
}

/** A marker that glides to its new place when the data changes. */
export function MorphCircle({ cx, cy, ...rest }: { cx: number; cy: number } & Omit<SVGProps<SVGCircleElement>, 'cx' | 'cy'>) {
  const { reduced } = useChartMotion();
  return <motion.circle initial={{ cx, cy }} animate={{ cx, cy }} transition={reduced ? { duration: 0 } : MORPH} {...(rest as object)} />;
}

/**
 * Children grow up from the baseline at `y0` on mount. `y0` is in the SVG's own coordinates (the transform box is the
 * view box), so draw without a translated parent.
 */
export function Grow({ y0, children, delay = 0 }: { y0: number; children: ReactNode; delay?: number }) {
  const { reduced } = useChartMotion();
  return (
    <motion.g
      style={{ originY: `${y0}px`, transformBox: 'view-box' }}
      initial={reduced ? false : { scaleY: 0, opacity: 0 }}
      animate={{ scaleY: 1, opacity: 1 }}
      transition={reduced ? { duration: 0 } : { duration: 0.7, delay, ease: EASE }}
    >
      {children}
    </motion.g>
  );
}

/**
 * Children grow rightwards from `x0` on mount (a roadmap bar from its start). `x0` is in the SVG's own coordinates,
 * like `Grow`'s `y0`.
 */
export function GrowX({ x0, children, delay = 0 }: { x0: number; children: ReactNode; delay?: number }) {
  const { reduced } = useChartMotion();
  return (
    <motion.g
      style={{ originX: `${x0}px`, transformBox: 'view-box' }}
      initial={reduced ? false : { scaleX: 0, opacity: 0 }}
      animate={{ scaleX: 1, opacity: 1 }}
      transition={reduced ? { duration: 0 } : { duration: 0.7, delay, ease: EASE }}
    >
      {children}
    </motion.g>
  );
}

/** A number that counts up from 0 on mount and to each new value after (spec §11). */
export function CountUp({ value, format = (n) => String(Math.round(n)) }: { value: number; format?: (n: number) => string }) {
  const { reduced } = useChartMotion();
  const [shown, setShown] = useState(reduced ? value : 0);
  const from = useRef(reduced ? value : 0);
  useEffect(() => {
    if (reduced) {
      setShown(value);
      from.current = value;
      return;
    }
    // `from` follows every frame, so a new value mid-count starts from what is on screen, without a jump.
    const controls = animate(from.current, value, {
      duration: 0.8,
      ease: EASE,
      onUpdate: (v) => {
        from.current = v;
        setShown(v);
      },
    });
    return () => controls.stop();
  }, [value, reduced]);
  return <span className="tabular">{format(shown)}</span>;
}

/** Children fade in on mount (labels that would squash inside a `Grow`). */
export function Fade({ children, delay = 0, duration = 0.4 }: { children: ReactNode; delay?: number; duration?: number }) {
  const { reduced } = useChartMotion();
  return (
    <motion.g initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={reduced ? { duration: 0 } : { duration, delay, ease: EASE }}>
      {children}
    </motion.g>
  );
}

/** A label that glides to its new place when the data changes (a bar's total). */
export function MorphText({ x, y, children, ...rest }: { x: number; y: number; children: ReactNode } & Omit<SVGProps<SVGTextElement>, 'x' | 'y' | 'children'>) {
  const { reduced } = useChartMotion();
  return (
    <motion.text initial={{ x, y }} animate={{ x, y }} transition={reduced ? { duration: 0 } : MORPH} {...(rest as object)}>
      {children}
    </motion.text>
  );
}

/** A scatter dot: fades and scales in on mount after `delay`, then glides to each new place. */
export function Dot({ cx, cy, delay = 0, style, ...rest }: { cx: number; cy: number; delay?: number } & Omit<SVGProps<SVGCircleElement>, 'cx' | 'cy'>) {
  const { reduced } = useChartMotion();
  return (
    <motion.circle
      initial={reduced ? { cx, cy } : { cx, cy, opacity: 0, scale: 0.4 }}
      animate={{ cx, cy, opacity: 1, scale: 1 }}
      // Scale about the dot's own centre; the caller's style (a glow) is merged in, not swapped for this.
      style={{ ...style, transformBox: 'fill-box', originX: 0.5, originY: 0.5 }}
      transition={reduced ? { duration: 0 } : { duration: 0.45, delay, ease: EASE, cx: MORPH, cy: MORPH }}
      {...(rest as object)}
    />
  );
}

/** A donut's entrance: a short turn and scale into place around its centre. */
export function Spin({ children }: { children: ReactNode }) {
  const { reduced } = useChartMotion();
  return (
    <motion.g
      style={{ transformBox: 'fill-box', originX: 0.5, originY: 0.5 }}
      initial={reduced ? false : { opacity: 0, scale: 0.9, rotate: -40 }}
      animate={{ opacity: 1, scale: 1, rotate: 0 }}
      transition={reduced ? { duration: 0 } : { duration: 0.8, ease: EASE }}
    >
      {children}
    </motion.g>
  );
}
