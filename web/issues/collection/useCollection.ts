import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface Collection {
  focusedId: string | null;
  setFocused(id: string | null): void;
  /** Only ids still in the collection; an issue deleted or trashed anywhere drops out on the next render. */
  selected: Set<string>;
  toggle(id: string): void;
  /** Adds the range from the anchor (last toggled, else the focused issue) to `id`, and focuses `id`. */
  selectRange(id: string): void;
  clear(): void;
  move(delta: 1 | -1): void;
}

/**
 * Focus and selection over the visible issues, in display order. Ids that leave `orderedIds` (deleted remotely,
 * trashed, filtered out) are pruned: `selected` never contains them, even in the render before state catches up, so
 * bulk actions built from it never send a vanished id. A focused issue that vanishes hands focus to its neighbour.
 */
export function useCollection(orderedIds: string[]): Collection {
  const [focusedRaw, setFocusedRaw] = useState<string | null>(null);
  const [selectedRaw, setSelectedRaw] = useState<ReadonlySet<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const present = useMemo(() => new Set(orderedIds), [orderedIds]);
  const ids = useRef(orderedIds);
  ids.current = orderedIds;
  /** Where the focused issue last sat, so its neighbour can take focus if it vanishes. */
  const lastIndex = useRef(-1);

  const focusedId = focusedRaw !== null && present.has(focusedRaw) ? focusedRaw : null;
  if (focusedId !== null) lastIndex.current = orderedIds.indexOf(focusedId);

  const selected = useMemo(() => {
    const live = new Set<string>();
    for (const id of selectedRaw) if (present.has(id)) live.add(id);
    return live;
  }, [selectedRaw, present]);

  useEffect(() => {
    if (selected.size !== selectedRaw.size) setSelectedRaw(selected);
    if (anchor.current !== null && !present.has(anchor.current)) anchor.current = null;
    if (focusedRaw !== null && !present.has(focusedRaw)) {
      const i = Math.min(lastIndex.current, orderedIds.length - 1);
      setFocusedRaw(i >= 0 ? orderedIds[i] : null);
    }
  }, [present, orderedIds, selected, selectedRaw.size, focusedRaw]);

  const setFocused = useCallback((id: string | null) => setFocusedRaw(id), []);

  const toggle = useCallback((id: string) => {
    anchor.current = id;
    setSelectedRaw((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectRange = useCallback(
    (id: string) => {
      const list = ids.current;
      const from = anchor.current ?? focusedId;
      const a = from === null ? -1 : list.indexOf(from);
      const b = list.indexOf(id);
      if (b < 0) return;
      setFocusedRaw(id);
      if (a < 0) {
        anchor.current = id;
        setSelectedRaw((prev) => new Set(prev).add(id));
        return;
      }
      const range = list.slice(Math.min(a, b), Math.max(a, b) + 1);
      setSelectedRaw((prev) => new Set([...prev, ...range]));
    },
    [focusedId],
  );

  const clear = useCallback(() => {
    anchor.current = null;
    setSelectedRaw(new Set());
  }, []);

  const move = useCallback(
    (delta: 1 | -1) => {
      const list = ids.current;
      if (list.length === 0) return;
      const i = focusedId === null ? -1 : list.indexOf(focusedId);
      if (i < 0) setFocusedRaw(delta > 0 ? list[0] : list[list.length - 1]);
      else setFocusedRaw(list[Math.max(0, Math.min(list.length - 1, i + delta))]);
    },
    [focusedId],
  );

  return { focusedId, setFocused, selected, toggle, selectRange, clear, move };
}
