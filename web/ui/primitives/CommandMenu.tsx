import { Command } from 'cmdk';
import { useState, type ReactNode } from 'react';

/**
 * `content` replaces the plain label on screen (styled parts); it must read as the same text, since `label` is what
 * matching uses. A `disabled` item explains why there is nothing to pick; it can't be selected.
 */
export interface CommandItem<T> { id: string; label: string; value: T; group?: string; icon?: ReactNode; hint?: ReactNode; keywords?: string[]; content?: ReactNode; disabled?: boolean }

export const commandRowClass =
  'flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted data-[selected=true]:bg-wash/[0.07] data-[selected=true]:text-fg data-[disabled=true]:text-faint';

/**
 * Filterable list. It never closes anything itself: the host popover or dialog does that in `onSelect`.
 * Unless `keepOpen` (multi-select pickers), the query resets after a selection so a reopened picker starts fresh.
 * With `onQueryChange` the caller searches: `items` are already the matches for the query and are shown as given.
 */
export function CommandMenu<T>({ label, placeholder, items, selected, onSelect, onCreate, createLabel, keepOpen, onQueryChange, emptyText = 'No matches.' }: {
  label: string; placeholder: string; items: CommandItem<T>[]; selected?: (item: CommandItem<T>) => boolean;
  onSelect(item: CommandItem<T>): void; onCreate?(query: string): void; createLabel?(query: string): string; keepOpen?: boolean;
  onQueryChange?(query: string): void; emptyText?: string;
}) {
  const [query, setQueryState] = useState('');
  const setQuery = (q: string) => {
    setQueryState(q);
    onQueryChange?.(q);
  };
  // cmdk's own filtering is off: its sort() moves ungrouped rows (Create) above groups and makes them the default
  // selection. Matching is a case-insensitive substring on label and keywords; order is the order given.
  const needle = query.trim().toLowerCase();
  const visible = needle && !onQueryChange ? items.filter((i) => i.label.toLowerCase().includes(needle) || i.keywords?.some((k) => k.toLowerCase().includes(needle))) : items;
  const groups = [...new Set(visible.map((i) => i.group ?? ''))];
  const exact = items.some((i) => i.label.toLowerCase() === needle);
  const after = () => { if (!keepOpen) setQuery(''); };
  return (
    <Command label={label} shouldFilter={false} loop className="flex max-h-80 flex-col">
      <Command.Input value={query} onValueChange={setQuery} placeholder={placeholder} className="w-full border-b border-line bg-transparent px-3 py-2.5 text-base text-fg outline-none placeholder:text-faint md:text-sm" />
      <Command.List className="overflow-y-auto p-1">
        <Command.Empty className="px-3 py-2 text-sm text-faint">{emptyText}</Command.Empty>
        {groups.map((g) => (
          <Command.Group key={g} heading={g || undefined} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-faint [&_[cmdk-group-heading]]:uppercase">
            {visible.filter((i) => (i.group ?? '') === g).map((item) => (
              <Command.Item key={item.id} value={item.id} disabled={item.disabled} onSelect={() => { onSelect(item); after(); }} className={commandRowClass}>
                <span className="grid size-4 shrink-0 place-items-center">{item.icon}</span>
                <span className="min-w-0 flex-1 truncate">{item.content ?? item.label}</span>
                {selected?.(item) && <span role="img" aria-label="selected" className="text-violet">✓</span>}
                {item.hint}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
        {onCreate && needle && !exact && (
          <Command.Item value="__create" onSelect={() => { onCreate(query.trim()); after(); }} className={commandRowClass}>
            <span className="grid size-4 place-items-center text-violet">+</span>
            {createLabel ? createLabel(query.trim()) : `Create "${query.trim()}"`}
          </Command.Item>
        )}
      </Command.List>
    </Command>
  );
}
