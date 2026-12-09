import { useId } from 'react';
import type { MilestoneProgress } from '../../shared/queries';

const SIZES = {
  sm: { box: 40, stroke: 4, text: 'text-[11px]', empty: 'text-[8px] leading-tight' },
  md: { box: 64, stroke: 5, text: 'text-[15px]', empty: 'text-[10px] leading-tight' },
  lg: { box: 104, stroke: 7, text: 'text-2xl', empty: 'text-xs' },
} as const;

/** Finished: nothing open and at least one issue done. Not `percent === 100`, which 199 of 200 rounds to. */
export const isComplete = (p: MilestoneProgress): boolean => p.open === 0 && p.completed > 0;

/**
 * A milestone's progress: a mint arc for completed ÷ (total − canceled), the percent in the centre. With nothing left
 * to count `percent` is null: an empty track and "No issues" (none at all) or "All canceled", never 0/0 or 100%.
 * Only a complete milestone reads 100% (and turns mint); one still open caps at 99%. A progressbar for assistive tech,
 * named by `label`.
 */
export function ProgressRing({ progress, label, size = 'md' }: { progress: MilestoneProgress; label: string; size?: keyof typeof SIZES }) {
  const { box, stroke, text, empty } = SIZES[size];
  const glow = `ring-glow-${useId().replace(/[^\w-]/g, '')}`;
  const r = (box - stroke) / 2;
  const c = 2 * Math.PI * r;
  const done = isComplete(progress);
  const pct = progress.percent === null ? null : done ? 100 : Math.min(progress.percent, 99);
  const nothing = progress.total === 0 ? 'No issues' : 'All canceled';
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct ?? undefined}
      aria-valuetext={pct === null ? nothing : `${pct}% done`}
      className="relative grid shrink-0 place-items-center"
      style={{ width: box, height: box }}
    >
      <svg width={box} height={box} viewBox={`0 0 ${box} ${box}`} aria-hidden="true" className="absolute inset-0 -rotate-90 overflow-visible">
        <defs>
          <filter id={glow} x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation={stroke * 0.7} result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        {done && <circle cx={box / 2} cy={box / 2} r={r - stroke} fill="rgb(94 240 176 / 0.08)" />}
        <circle cx={box / 2} cy={box / 2} r={r} fill="none" stroke="color-mix(in oklab, var(--color-wash) 7%, transparent)" strokeWidth={stroke} strokeDasharray={pct === null ? '2 4' : undefined} />
        {/* No arc at 0%: a zero-length dash with round caps would still draw a dot. */}
        {pct !== null && pct > 0 && (
          <circle
            cx={box / 2}
            cy={box / 2}
            r={r}
            fill="none"
            stroke="var(--color-mint)"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${(c * pct) / 100} ${c}`}
            filter={`url(#${glow})`}
            className="transition-[stroke-dasharray] duration-700 ease-(--ease-out-quint)"
          />
        )}
      </svg>
      {pct === null ? (
        <span className={`relative max-w-[70%] text-center font-medium text-faint ${empty}`}>{nothing}</span>
      ) : (
        <span className={`relative font-semibold tracking-tight tabular ${text} ${done ? 'text-mint' : 'text-fg'}`}>
          {pct}
          <span className="ml-px text-[0.6em] font-medium text-muted">%</span>
        </span>
      )}
    </div>
  );
}

/** "8 / 12 done · 2 canceled" (total includes canceled); "No issues yet" when it has none. */
export function progressCounts(p: MilestoneProgress): string {
  if (p.total === 0) return 'No issues yet';
  return `${p.completed} / ${p.total} done${p.canceled > 0 ? ` · ${p.canceled} canceled` : ''}`;
}
