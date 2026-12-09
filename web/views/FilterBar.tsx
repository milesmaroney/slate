import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { ViewFilters } from '../../shared/view-query';
import { usePublishPaletteContext } from '../palette/context';
import { useShortcut } from '../shortcuts/useShortcut';
import { useSync, useView } from '../sync/react';
import { CommandMenu, Kbd, Popover, type CommandItem } from '../ui/primitives';
import { useIsDesktop } from '../ui/useMedia';
import { FILTER_FIELDS, activeFields, chipParts, fieldById, toggleOption, type FieldId, type FilterField, type FilterScope } from './filterFields';

export interface FilterChange {
  /** Typing in the text filter replaces the history entry instead of adding one per keystroke. */
  replace?: boolean;
}

const actionBase = 'flex min-h-9 items-center rounded-lg border px-2.5 text-[13px] font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-violet/60 md:min-h-7';
/** The quiet violet button at the filter bar's right end (Save view, Update view). */
export const saveButtonClass = `${actionBase} border-violet/30 text-violet hover:bg-violet/10`;
/** Its neutral neighbour (Save as new). */
export const secondaryActionClass = `${actionBase} border-line text-muted hover:bg-wash/[0.05] hover:text-fg`;

const barButton =
  'flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-[13px] outline-none transition focus-visible:ring-2 focus-visible:ring-violet/60 md:min-h-7';
const chipClass = 'flex min-h-9 items-stretch overflow-hidden rounded-lg border border-violet/25 bg-violet/[0.08] text-[13px] md:min-h-7';
const chipPart = 'flex items-center outline-none transition hover:bg-wash/[0.06] focus-visible:bg-wash/[0.08] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet/60';

/**
 * The filter bar under a collection's header. "Filter" (F) opens a menu of fields, then the chosen field's values
 * (multi-select with checks). Each active filter is a chip that reopens its values, with × to remove it; the text
 * filter is a search field. "Clear" (Shift+F) removes them all. `actions` sit at the right end (Save view, or Update
 * view and Save as new). Every change goes through `onChange` already normalised, so an emptied field is gone (FM-50).
 */
export function FilterBar({ filters, onChange, scope: pageScope, hidden = [], actions, onSave }: {
  filters: ViewFilters;
  onChange(next: ViewFilters, change?: FilterChange): void;
  scope: Omit<FilterScope, 'meId'>;
  /** Fields that are not offered: a milestone page's milestone is fixed. */
  hidden?: readonly FieldId[];
  actions?: ReactNode;
  /** The palette's Save view…, when there is something to save. */
  onSave?(): void;
}) {
  const { me } = useSync();
  // The fields also need who "me" is (a creator saved by id reads as Me).
  const scope = useMemo<FilterScope>(() => ({ projectId: pageScope.projectId, meId: me.user.id }), [pageScope.projectId, me.user.id]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuField, setMenuField] = useState<FieldId | null>(null);
  // The text chip shows while it has text, and from picking "Text" until it is left empty.
  const [textOpen, setTextOpen] = useState(false);
  const textRef = useRef<HTMLInputElement>(null);
  const focusText = useRef(false);
  const active = activeFields(filters, hidden);
  const chips = active.filter((f) => f.kind !== 'text');
  const showText = textOpen || !!filters.text;
  const any = active.length > 0 || showText;

  // Back (or Forward) to filters without text hides the text chip it left empty, unless someone is typing in it.
  const hadText = useRef(!!filters.text);
  useEffect(() => {
    if (hadText.current && !filters.text && document.activeElement !== textRef.current) setTextOpen(false);
    hadText.current = !!filters.text;
  }, [filters.text]);

  const latest = useRef({ filters, onChange, onSave });
  latest.current = { filters, onChange, onSave };

  const openMenu = () => {
    setMenuField(null);
    setMenuOpen(true);
  };
  const clear = () => {
    setTextOpen(false);
    // Hidden fields (a milestone page's milestone) are not the bar's to clear.
    const kept = Object.fromEntries(Object.entries(latest.current.filters).filter(([k]) => hidden.some((id) => fieldKey(id) === k)));
    latest.current.onChange(kept);
  };

  useShortcut({ keys: 'f', scope: 'collection', group: 'Filters', label: 'Filter', run: openMenu }, []);
  useShortcut({ keys: 'Shift+F', scope: 'collection', group: 'Filters', label: 'Clear filters', when: () => activeFields(latest.current.filters, hidden).length > 0 || textOpen, run: clear }, [textOpen]);
  const palette = useMemo(
    () => ({ open: openMenu, clear: any ? clear : undefined, save: onSave ? () => latest.current.onSave?.() : undefined }),
    [any, !!onSave], // eslint-disable-line react-hooks/exhaustive-deps
  );
  usePublishPaletteContext({ filterBar: palette }, [palette]);


  const pickField = (field: FilterField) => {
    if (field.kind === 'text') {
      focusText.current = true;
      setTextOpen(true);
      setMenuOpen(false);
      return;
    }
    setMenuField(field.id);
  };

  return (
    <div role="group" aria-label="Filters" className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-1.5 md:px-6">
      <Popover
        open={menuOpen}
        onOpenChange={(o) => {
          // The menu always opens on the field list.
          if (o) setMenuField(null);
          setMenuOpen(o);
        }}
        label="Filter"
        // Picking "Text" closes the menu: the text field takes focus instead of the Filter button.
        onCloseAutoFocus={(e) => {
          if (!focusText.current) return;
          focusText.current = false;
          e.preventDefault();
          textRef.current?.focus();
        }}
        trigger={
          <button type="button" aria-label="Filter" className={`${barButton} text-muted hover:bg-wash/[0.05] hover:text-fg`}>
            <FunnelIcon />
            <span aria-hidden="true">Filter</span>
            <span aria-hidden="true" className="hidden opacity-70 md:flex">
              <Kbd keys="f" />
            </span>
          </button>
        }
      >
        {menuField === null ? (
          <FieldMenu hidden={hidden} filters={filters} onPick={pickField} />
        ) : (
          <ValueMenu
            field={fieldById(menuField)}
            filters={filters}
            scope={scope}
            onChange={onChange}
            onBack={() => setMenuField(null)}
            onDone={() => setMenuOpen(false)}
          />
        )}
      </Popover>
      {chips.map((field) => (
        <Chip key={field.id} field={field} filters={filters} scope={scope} onChange={onChange} />
      ))}
      {showText && (
        <TextChip
          inputRef={textRef}
          value={filters.text ?? ''}
          // The first change after the field takes focus is a history entry (Back undoes the search); the rest replace it.
          onChange={(text, first) => onChange({ ...filters, text }, { replace: !first })}
          onLeave={(text) => {
            if (!text.trim()) setTextOpen(false);
          }}
          onRemove={() => {
            setTextOpen(false);
            onChange(fieldById('text').remove(filters));
          }}
        />
      )}
      {any && (
        <button type="button" onClick={clear} className={`${barButton} text-faint hover:text-fg`}>
          Clear
        </button>
      )}
      {actions && <div className="ml-auto flex items-center gap-1.5">{actions}</div>}
    </div>
  );
}

/**
 * A field whose values fit on a phone sheet at once (Creator, Priority, Status, or 8 options or fewer): its sheet
 * focuses the list, not the search field, so the on-screen keyboard stays down and every value is in view.
 */
const SHORT_FIELDS: ReadonlySet<FieldId> = new Set<FieldId>(['creator', 'priority', 'status']);
const isShortList = (field: FilterField, options: number) => SHORT_FIELDS.has(field.id) || options <= 8;

/** Focuses a CommandMenu's list (its cmdk root takes arrow keys and Enter) instead of its search field. */
function focusList(box: HTMLElement | null) {
  const list = box?.querySelector<HTMLElement>('[cmdk-root]');
  if (!list) return;
  if (!list.hasAttribute('tabindex')) list.tabIndex = -1;
  list.focus({ preventScroll: true });
}

/** The `ViewFilters` key a field writes, for keeping hidden fields through Clear. */
const fieldKey = (id: FieldId): string =>
  ({ status: 'statusIds', category: 'categories', type: 'typeIds', priority: 'priorities', labels: 'labelIds', assignee: 'assignee', creator: 'creator', milestone: 'milestoneIds', text: 'text', completed: 'includeCompleted' })[id];

function FieldMenu({ hidden, filters, onPick }: { hidden: readonly FieldId[]; filters: ViewFilters; onPick(field: FilterField): void }) {
  const items: CommandItem<FilterField>[] = FILTER_FIELDS.filter((f) => !hidden.includes(f.id)).map((f) => ({
    id: f.id,
    label: f.label,
    value: f,
    icon: f.icon ?? <FieldGlyph id={f.id} />,
  }));
  return <CommandMenu label="Filter fields" placeholder="Filter by…" items={items} selected={(item) => item.value.active(filters)} onSelect={(item) => onPick(item.value)} />;
}

/** A field's values: toggles for multi fields (the menu stays open), one pick for single fields. Backspace in an empty search goes back. */
function ValueMenu({ field, filters, scope, onChange, onBack, onDone }: {
  field: FilterField; filters: ViewFilters; scope: FilterScope; onChange(next: ViewFilters): void; onBack?(): void; onDone(): void;
}) {
  const { replica } = useSync();
  const box = useRef<HTMLDivElement>(null);
  const desktop = useIsDesktop();
  const { items, selected } = useView(
    (s) => ({
      items: field.options(s, scope).map((o) => ({ ...o, value: o.id })) as CommandItem<string>[],
      selected: new Set(field.selected(s, filters, scope)),
    }),
    [field, filters, scope.projectId, scope.meId],
  );
  // Coming from the field list, the search field takes focus, or on a phone, for a short list, the list does (opened
  // from a chip, the popover or sheet places focus).
  useEffect(() => {
    if (!onBack) return;
    if (!desktop && isShortList(field, items.length)) focusList(box.current);
    else box.current?.querySelector('input')?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!onBack || e.key !== 'Backspace') return;
    if (e.target instanceof HTMLInputElement && e.target.value === '') {
      e.preventDefault();
      onBack();
    }
  };
  return (
    <div ref={box} onKeyDown={onKeyDown}>
      {onBack && (
        <div className="flex items-center gap-1 px-1 pt-1 text-xs text-faint">
          <button
            type="button"
            aria-label="Back to fields"
            onClick={onBack}
            className="grid size-6 place-items-center rounded-md outline-none transition hover:bg-wash/[0.07] hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M7.5 2.75 4.25 6 7.5 9.25" />
            </svg>
          </button>
          <span className="font-medium text-muted">{field.label}</span>
        </div>
      )}
      <CommandMenu
        label={field.label}
        placeholder={`${field.label}…`}
        items={items}
        selected={(item) => selected.has(item.id)}
        keepOpen={field.kind === 'multi'}
        onSelect={(item) => {
          onChange(toggleOption(replica.view, filters, field, item.id, scope));
          if (field.kind === 'single') onDone();
        }}
        emptyText={field.id === 'milestone' && items.length <= 1 ? 'No milestones yet.' : undefined}
      />
    </div>
  );
}

/** "Status is In Progress, Todo": click to change the values, × to remove the filter. */
function Chip({ field, filters, scope, onChange }: { field: FilterField; filters: ViewFilters; scope: FilterScope; onChange(next: ViewFilters): void }) {
  const [open, setOpen] = useState(false);
  const [lead, rest] = useView((s) => chipParts(s, filters, field, scope), [field, filters, scope.projectId, scope.meId]);
  const options = useView((s) => field.options(s, scope).length, [field, scope.projectId, scope.meId]);
  const text = `${lead} ${rest}`;
  return (
    <div className={chipClass}>
      <Popover
        open={open}
        onOpenChange={setOpen}
        label={`Filter: ${field.label}`}
        sheetFocus={isShortList(field, options) ? 'list' : 'first'}
        trigger={
          <button type="button" aria-label={text} className={`${chipPart} max-w-[min(28rem,70vw)] gap-1 pr-1.5 pl-2.5`}>
            <span className="shrink-0 text-muted">{lead}</span>
            <span className="truncate text-fg">{rest}</span>
          </button>
        }
      >
        <ValueMenu field={field} filters={filters} scope={scope} onChange={onChange} onDone={() => setOpen(false)} />
      </Popover>
      <RemoveButton label={`Remove ${field.label} filter`} onClick={() => onChange(field.remove(filters))} />
    </div>
  );
}

/** The text filter: a search field chip. Enter or Escape leaves it; × removes it. */
function TextChip({ inputRef, value, onChange, onLeave, onRemove }: {
  inputRef: RefObject<HTMLInputElement | null>; value: string; onChange(text: string, first: boolean): void; onLeave(text: string): void; onRemove(): void;
}) {
  const first = useRef(true);
  // A local draft: the URL keeps the trimmed text, the field keeps what was typed (a trailing space, say).
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);
  return (
    <div className={chipClass}>
      <label className="flex items-center gap-1.5 pl-2.5 text-muted">
        <SearchGlyph />
        <input
          ref={inputRef}
          type="search"
          aria-label="Text filter"
          placeholder="Title or description…"
          value={draft}
          onFocus={() => {
            focused.current = true;
            first.current = true;
          }}
          onBlur={() => {
            focused.current = false;
            onLeave(draft);
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            onChange(e.target.value, first.current);
            first.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' || e.key === 'Enter') {
              // Escape in a search field would also clear it; here it only leaves the field.
              e.preventDefault();
              e.currentTarget.blur();
            }
          }}
          className="w-40 bg-transparent py-1 text-base text-fg outline-none placeholder:text-faint md:w-48 md:text-[13px] [&::-webkit-search-cancel-button]:hidden"
        />
      </label>
      <RemoveButton label="Remove Text filter" onClick={onRemove} />
    </div>
  );
}

function RemoveButton({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className={`${chipPart} border-l border-violet/20 px-2 text-faint hover:text-fg`}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
        <path d="M2 2l6 6M8 2 2 8" />
      </svg>
    </button>
  );
}

function FunnelIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="text-faint" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M2 3h10L8.25 7.5V11L5.75 12V7.5z" />
    </svg>
  );
}

function SearchGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="shrink-0 text-faint" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <circle cx="5.25" cy="5.25" r="3.5" />
      <path d="m8 8 2.5 2.5" />
    </svg>
  );
}

/** Fields without an icon of their own (assignee, creator, text, show completed). */
function FieldGlyph({ id }: { id: FieldId }) {
  if (id === 'text') return <SearchGlyph />;
  if (id === 'assignee' || id === 'creator') {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="text-faint" fill="none" stroke="currentColor" strokeWidth="1.3">
        <circle cx="6" cy="4.25" r="2.25" />
        <path d="M1.75 10.75c.6-2 2.2-3 4.25-3s3.65 1 4.25 3" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="text-faint" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="6" r="4.5" />
      <path d="m4 6.1 1.4 1.4L8.1 4.7" />
    </svg>
  );
}
