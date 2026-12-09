import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { PROJECT_COLORS } from '../../shared/defaults';
import { Popover } from './primitives';

/** Names for the swatches, so each one has an accessible name. The first seven are the project colours, in order. */
const NAMES: Record<string, string> = {
  '#8b7bff': 'Violet',
  '#5ef0b0': 'Mint',
  '#ffd166': 'Amber',
  '#ff5f8f': 'Rose',
  '#47d7ff': 'Cyan',
  '#ff7ac6': 'Pink',
  '#ff9a6b': 'Coral',
  '#b3a8ff': 'Lavender',
  '#ff8fa3': 'Blush',
  '#a3a8bd': 'Silver',
  '#6b7088': 'Slate',
};

export const PROJECT_SWATCHES: readonly string[] = PROJECT_COLORS;
/** Project colours plus the softer defaults statuses, types and labels start with. */
export const ALL_SWATCHES: readonly string[] = Object.keys(NAMES);

export const colorName = (hex: string) => NAMES[hex.toLowerCase()] ?? hex;

/** "#AbC" or "8b7bff" → "#aabbcc" / "#8b7bff"; null if it isn't a hex colour. */
export function normalizeHex(input: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim());
  if (!m) return null;
  const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return `#${hex.toLowerCase()}`;
}

const HEX_ERROR = 'Use a hex colour like #8b7bff.';

/**
 * A row of colour swatches as a radio group. No swatch is checked when the value is a custom colour. With
 * `selectOnArrow` (an inline group) the arrow keys move and pick, as radios do. Without it (inside a popover, where a
 * pick closes the popover) they only move focus, and Space, Enter or a click picks.
 */
export function SwatchGroup({ label, colors, value, onPick, size = 'md', selectOnArrow }: {
  label: string; colors: readonly string[]; value: string; onPick(color: string): void; size?: 'md' | 'sm'; selectOnArrow?: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = colors.findIndex((c) => c.toLowerCase() === value.toLowerCase());
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = refs.current.findIndex((el) => el === document.activeElement);
    if (at < 0) return;
    const next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: colors.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const to = (next + colors.length) % colors.length;
    refs.current[to]?.focus();
    if (selectOnArrow) onPick(colors[to]);
  };
  const dot = size === 'md' ? 'size-7' : 'size-6';
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5" onKeyDown={onKeyDown}>
      {colors.map((c, i) => {
        const checked = i === current;
        return (
          <button
            key={c}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={colorName(c)}
            title={colorName(c)}
            tabIndex={checked || (current < 0 && i === 0) ? 0 : -1}
            onClick={() => onPick(c)}
            className={`group/swatch grid ${dot} place-items-center rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-violet/70`}
          >
            <span
              className={`size-full rounded-full transition-transform duration-150 ease-out group-hover/swatch:scale-110 ${checked ? 'scale-[0.62]' : 'scale-[0.78]'}`}
              style={{ background: c, boxShadow: checked ? `0 0 0 3px var(--color-ink), 0 0 0 4.5px ${c}, 0 0 14px ${c}` : `0 0 8px ${c}66` }}
            />
          </button>
        );
      })}
    </div>
  );
}

/**
 * A hex colour field with a live preview dot. It commits on Enter or blur when valid; an invalid value says how to fix
 * it and keeps the draft. It shows the current value whenever it isn't being edited.
 */
export function HexField({ value, onCommit, label = 'Hex colour', autoFocus }: { value: string; onCommit(color: string): void; label?: string; autoFocus?: boolean }) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState(false);
  const focused = useRef(false);
  const errorId = useId();
  useEffect(() => {
    if (!focused.current) {
      setDraft(value);
      setError(false);
    }
  }, [value]);
  const preview = normalizeHex(draft) ?? value;
  const commit = () => {
    const hex = normalizeHex(draft);
    if (!hex) {
      setError(draft.trim() !== '');
      if (draft.trim() === '') setDraft(value);
      return;
    }
    setError(false);
    setDraft(hex);
    if (hex !== value.toLowerCase()) onCommit(hex);
  };
  return (
    <div>
      <div className="relative">
        <span className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 rounded-full ring-1 ring-wash/15" style={{ background: preview }} aria-hidden />
        <input
          aria-label={label}
          aria-invalid={error}
          aria-describedby={error ? errorId : undefined}
          autoFocus={autoFocus}
          spellCheck={false}
          autoComplete="off"
          value={draft}
          maxLength={7}
          onFocus={() => {
            focused.current = true;
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error && normalizeHex(e.target.value)) setError(false);
          }}
          onBlur={() => {
            focused.current = false;
            commit();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
            if (e.key === 'Escape' && draft !== value) {
              // Revert the draft first; a second Escape closes whatever holds the field.
              e.stopPropagation();
              setDraft(value);
              setError(false);
            }
          }}
          className={`w-28 rounded-lg border bg-wash/5 py-1.5 pr-2.5 pl-8 font-mono text-base text-fg outline-none placeholder:text-faint md:text-[13px] ${
            error ? 'border-rose/70 focus:ring-2 focus:ring-rose/30' : 'border-line focus:border-violet/70 focus:ring-2 focus:ring-violet/30'
          }`}
        />
      </div>
      {error && (
        <p id={errorId} className="mt-1.5 text-xs text-rose">
          {HEX_ERROR}
        </p>
      )}
    </div>
  );
}

/** A colour dot that opens a popover of swatches and a hex field. Picking a swatch or entering a hex closes it. */
export function ColorButton({ color, label, onPick, children }: { color: string; label: string; onPick(color: string): void; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pick = (c: string) => {
    setOpen(false);
    if (c.toLowerCase() !== color.toLowerCase()) onPick(c);
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      label="Colour"
      trigger={
        <button
          type="button"
          aria-label={label}
          data-color={color.toLowerCase()}
          className="grid size-9 shrink-0 place-items-center rounded-md md:size-7 outline-none transition hover:bg-wash/[0.07] focus-visible:ring-2 focus-visible:ring-violet/60 data-[state=open]:bg-wash/[0.07]"
        >
          {children ?? <span className="size-3 rounded-full" style={{ background: color, boxShadow: `0 0 8px ${color}88` }} />}
        </button>
      }
    >
      <div className="flex flex-col gap-3 p-2.5">
        <SwatchGroup label="Swatches" colors={ALL_SWATCHES} value={color} onPick={pick} size="sm" />
        <div className="flex items-center justify-between gap-2 border-t border-line pt-2.5">
          <span className="text-xs text-faint">Custom</span>
          <HexField value={color} onCommit={pick} />
        </div>
      </div>
    </Popover>
  );
}
