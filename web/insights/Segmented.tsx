import type { KeyboardEvent } from 'react';

/**
 * A segmented radio group (the Count/Points toggle, the flow chart's range): arrow keys move and pick, as radios do,
 * and only the checked option is in the tab order.
 */
export function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  className = '',
}: {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T;
  onChange(v: T): void;
  className?: string;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = options.findIndex((o) => o.id === value);
    const next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: options.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const target = options[(next + options.length) % options.length];
    onChange(target.id);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-option="${String(target.id)}"]`)?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onKeyDown} className={`inline-flex shrink-0 rounded-lg border border-line bg-shade/20 p-0.5 ${className}`}>
      {options.map((o) => {
        const checked = o.id === value;
        return (
          <button
            key={String(o.id)}
            type="button"
            role="radio"
            aria-checked={checked}
            data-option={String(o.id)}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(o.id)}
            className="min-h-8 rounded-md px-3 text-[13px] whitespace-nowrap text-muted outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 aria-checked:bg-thumb aria-checked:text-fg aria-checked:shadow-thumb md:min-h-6 md:px-2.5 md:text-xs"
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
