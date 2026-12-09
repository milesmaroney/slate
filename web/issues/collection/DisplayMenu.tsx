import type { GroupBy, Layout, OrderBy, ViewQuery } from '../../../shared/view-query';
import { ghostButtonClass } from '../../ui/classes';
import { Menu } from '../../ui/primitives';
import type { DisplayPatch } from './useViewQuery';

export const GROUPS: { value: GroupBy; label: string }[] = [
  { value: 'status', label: 'Status' },
  { value: 'priority', label: 'Priority' },
  { value: 'type', label: 'Type' },
  { value: 'label', label: 'Label' },
  { value: 'milestone', label: 'Milestone' },
  { value: 'none', label: 'No grouping' },
];
export const ORDERS: { value: OrderBy; label: string }[] = [
  { value: 'manual', label: 'Manual' },
  { value: 'priority', label: 'Priority' },
  { value: 'updated', label: 'Recently updated' },
  { value: 'created', label: 'Recently created' },
];
export const LAYOUTS: { value: Layout; label: string }[] = [
  { value: 'list', label: 'List' },
  { value: 'board', label: 'Board' },
];

const segment =
  'flex-1 justify-center rounded-md px-2 py-1 text-sm text-muted outline-none data-[highlighted]:bg-wash/[0.07] data-[highlighted]:text-fg data-[state=checked]:bg-wash/10 data-[state=checked]:text-fg';

/** Group by first, then Order by, so "Priority" under Group by is the first menuitemradio of that name. */
export function DisplayMenu({ query, onChange }: { query: ViewQuery; onChange(patch: DisplayPatch): void }) {
  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <button type="button" className={`${ghostButtonClass} flex items-center gap-1.5 py-1.5`}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="text-faint">
            <path d="M2 4h10M4 7h6M6 10h2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          Display
        </button>
      </Menu.Trigger>
      <Menu.Content align="end" className="w-56">
        <Menu.Label>Group by</Menu.Label>
        <Menu.RadioGroup value={query.groupBy} onValueChange={(v) => onChange({ groupBy: v as GroupBy })}>
          {GROUPS.map((g) => (
            <Menu.RadioItem key={g.value} value={g.value}>
              {g.label}
            </Menu.RadioItem>
          ))}
        </Menu.RadioGroup>
        <Menu.Separator />
        <Menu.Label>Order by</Menu.Label>
        <Menu.RadioGroup value={query.orderBy} onValueChange={(v) => onChange({ orderBy: v as OrderBy })}>
          {ORDERS.map((o) => (
            <Menu.RadioItem key={o.value} value={o.value}>
              {o.label}
            </Menu.RadioItem>
          ))}
        </Menu.RadioGroup>
        <Menu.Separator />
        <Menu.CheckboxItem
          checked={query.showSubIssues !== false}
          onCheckedChange={(on) => onChange({ showSubIssues: on === true })}
          // The menu stays open, so the effect on the list is visible behind it.
          onSelect={(e) => e.preventDefault()}
        >
          Show sub-issues
        </Menu.CheckboxItem>
        <Menu.Separator />
        <Menu.Label>Layout</Menu.Label>
        <Menu.RadioGroup value={query.layout} onValueChange={(v) => onChange({ layout: v as Layout })} className="flex gap-1 p-1">
          {LAYOUTS.map((l) => (
            <Menu.SegmentItem key={l.value} value={l.value} className={segment}>
              {l.label}
            </Menu.SegmentItem>
          ))}
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Root>
  );
}
