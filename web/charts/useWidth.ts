import { useCallback, useEffect, useRef, useState } from 'react';

/** The element's content width, kept current with a ResizeObserver; 0 until measured. */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    if (!el) return;
    observer.current = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.current.observe(el);
    setWidth(Math.floor(el.getBoundingClientRect().width));
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return [ref, width];
}
