import { useEffect, useSyncExternalStore } from 'react';
import type { ViewQuery } from '../../shared/view-query';
import type { DisplayPatch } from '../issues/collection/useViewQuery';

/** What the palette acts on. Pages publish it; the palette reads it when it opens. */
export interface PaletteContext {
  /** New issue goes here; also the project route's project. */
  projectId?: string;
  /** A milestone page's milestone: New issue preselects it. */
  milestoneId?: string;
  /** Issue actions apply to these: the list selection, else the focused issue, else the open issue page's issue. */
  issueIds?: string[];
  /** On a project route: its display options and their setter (View commands). */
  view?: { query: ViewQuery; set(patch: DisplayPatch): void };
  /** The filter bar in view: Filter by…, Clear filters, and (when there is something to save) Save view…. */
  filterBar?: { open(): void; clear?(): void; save?(): void };
}

/**
 * Publishers stack: a project page publishes its project and view, the list inside it its selection or focus, the
 * issue page its issue. The merged context is every live frame in publish order (the order of `setPaletteContext`
 * calls; an update re-publishes, so it moves to the end), and for each key the last frame that defines it wins.
 * Undefined keys never override. Frames that are live together and define the same key must agree on its value
 * (ProjectShell, IssuesView and IssueCollection all publish the same `projectId`): the merge has no notion of which
 * publisher is more specific, so a disagreement would resolve by effect timing, not by intent.
 */
const frames = new Map<number, PaletteContext>();
let merged: PaletteContext = {};
let nextFrame = 0;
const listeners = new Set<() => void>();

function recompute() {
  merged = {};
  for (const f of frames.values()) {
    for (const [k, v] of Object.entries(f)) if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
  }
  listeners.forEach((fn) => fn());
}

/** Publishes `ctx` as a new frame; returns a function that withdraws it. */
export function setPaletteContext(ctx: PaletteContext): () => void {
  const id = ++nextFrame;
  frames.set(id, ctx);
  recompute();
  return () => {
    frames.delete(id);
    recompute();
  };
}

export const getPaletteContext = (): PaletteContext => merged;

export function usePaletteContext(): PaletteContext {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => merged,
  );
}

/** Publishes while mounted and whenever `deps` change. */
export function usePublishPaletteContext(ctx: PaletteContext, deps: unknown[]): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setPaletteContext(ctx), deps);
}
