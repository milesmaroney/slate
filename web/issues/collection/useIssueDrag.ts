import {
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type DndContextProps,
  type DragEndEvent,
  type Over,
  type PointerSensorOptions,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { OrderBy, ViewGroup } from '../../../shared/view-query';
import { usePopupGuard } from '../../shortcuts/useShortcut';
import { useSync } from '../../sync/react';
import { messageOf, toast } from '../../ui/toast';
import { applyPatch } from '../pickers/target';
import { planDrop, type DragData } from './dnd';

/**
 * Mouse and pen only. Touch goes to the TouchSensor (long press), so a finger can still scroll the list or board:
 * pointerdown fires before touchstart, and a PointerSensor that took touches would starve the TouchSensor.
 */
class MouseOrPenSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: ({ nativeEvent: e }: PointerEvent, { onActivation }: PointerSensorOptions) => {
        if (!e.isPrimary || e.button !== 0 || e.pointerType === 'touch') return false;
        onActivation?.({ event: e });
        return true;
      },
    },
  ];
}

const HINT_MS = 2000;
const NO_SENSORS: NonNullable<DndContextProps['sensors']> = [];
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const dataOf = (x: Active | Over | null) => x?.data.current as (DragData & { sortable?: { index: number } }) | undefined;

export interface DropHint {
  groupKey: string;
  text: string;
}

/**
 * Drag state and handlers shared by the list and the board: sensors, the active issue, the group under the pointer,
 * screen-reader announcements, and the drop itself (planDrop, then the patch and the reorder in one try).
 * Collection shortcuts are suppressed while a drag is live, so arrows and Space belong to the keyboard sensor.
 */
export function useIssueDrag({ groups, orderBy, selected, nameOf, enabled = true }: {
  groups: ViewGroup[]; orderBy: OrderBy; selected: ReadonlySet<string>; nameOf(issueId: string): string;
  /** false: no sensors, so nothing can be picked up. */
  enabled?: boolean;
}) {
  const { client, replica } = useSync();
  const sensors = useSensors(
    useSensor(MouseOrPenSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overGroupKey, setOverGroupKey] = useState<string | null>(null);
  const [hint, setHint] = useState<DropHint | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(hintTimer.current), []);
  usePopupGuard(activeId !== null);

  const latest = useRef({ groups, orderBy, selected, nameOf });
  latest.current = { groups, orderBy, selected, nameOf };

  const labelOf = (key: string | undefined) => latest.current.groups.find((g) => g.key === key)?.label ?? 'this group';
  const name = (a: Active) => latest.current.nameOf(String(a.id));

  const showHint = (h: DropHint) => {
    clearTimeout(hintTimer.current);
    setHint(h);
    hintTimer.current = setTimeout(() => setHint(null), HINT_MS);
  };

  const reset = () => {
    setActiveId(null);
    setOverGroupKey(null);
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    reset();
    const target = dataOf(over);
    const source = dataOf(active);
    if (!over || !target || !source) return;
    const { groups: gs, orderBy: order, selected: sel } = latest.current;
    let overIndex: number;
    if (target.kind === 'column') overIndex = gs.find((g) => g.key === target.groupKey)?.issues.length ?? 0;
    else {
      overIndex = target.sortable?.index ?? 0;
      // Into another group nothing makes room, so the drop goes above or below the card under it by which half it hit.
      const r = active.rect.current.translated;
      if (source.groupKey !== target.groupKey && r && r.top + r.height / 2 > over.rect.top + over.rect.height / 2) overIndex += 1;
    }
    const milestoneProject = (id: string) => replica.view.get('milestones', id)?.projectId;
    const plan = planDrop({ groups: gs, activeId: String(active.id), overGroupKey: target.groupKey, overIndex, orderBy: order, selected: sel, milestoneProject });
    if (plan.blocked) {
      showHint({ groupKey: target.groupKey, text: plan.blocked });
      return;
    }
    try {
      if (plan.patch) applyPatch(client, replica.view, plan.patch.ids, plan.patch.patch);
      if (plan.reorder) client.mutate('issue.reorder', plan.reorder);
    } catch (e) {
      toast(messageOf(e));
    }
  };

  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${name(active)}.`,
    onDragOver: ({ active, over }) => (over ? `${name(active)} is over ${labelOf(dataOf(over)?.groupKey)}.` : `${name(active)} is no longer over a group.`),
    onDragEnd: ({ active, over }) => (over ? `Dropped ${name(active)} in ${labelOf(dataOf(over)?.groupKey)}.` : `Dropped ${name(active)}.`),
    onDragCancel: ({ active }) => `Moving ${name(active)} was cancelled.`,
  };

  const context: Partial<DndContextProps> = {
    sensors: enabled ? sensors : NO_SENSORS,
    accessibility: { announcements },
    onDragStart: ({ active }) => {
      setActiveId(String(active.id));
      setOverGroupKey(dataOf(active)?.groupKey ?? null);
    },
    onDragOver: ({ over }) => setOverGroupKey(dataOf(over)?.groupKey ?? null),
    onDragEnd,
    onDragCancel: reset,
  };

  return { context, activeId, overGroupKey, hint, dropAnimation: reducedMotion() ? null : undefined };
}
