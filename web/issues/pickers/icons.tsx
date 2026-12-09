import type { ReactNode } from 'react';
import type { IssueTypeIcon, Priority, StatusCategory } from '../../../shared/schema';

const SIZE = 14;
const rose = 'var(--color-rose)';

/** Three bars filled by level (Low 1, Medium 2, High 3). Urgent is a rose square with "!"; none is three faint dashes. */
export function PriorityIcon({ priority, className }: { priority: Priority; className?: string }) {
  if (priority === 1) {
    return (
      <svg width={SIZE} height={SIZE} viewBox="0 0 14 14" aria-hidden="true" className={className}>
        <rect x="1" y="1" width="12" height="12" rx="3.5" fill={rose} />
        <rect x="6.25" y="3.5" width="1.5" height="4.5" rx="0.75" fill="var(--color-ink)" />
        <circle cx="7" cy="10.3" r="0.95" fill="var(--color-ink)" />
      </svg>
    );
  }
  if (priority === 0) {
    return (
      <svg width={SIZE} height={SIZE} viewBox="0 0 14 14" aria-hidden="true" className={className}>
        {/* Three dashes in a row ("no priority"), so it can't be mistaken for a menu or a drag handle. */}
        {[1.25, 5.5, 9.75].map((x) => (
          <rect key={x} x={x} y="6.25" width="3" height="1.5" rx="0.75" fill="var(--color-faint)" />
        ))}
      </svg>
    );
  }
  const filled = priority === 2 ? 3 : priority === 3 ? 2 : 1;
  return (
    <svg width={SIZE} height={SIZE} viewBox="0 0 14 14" aria-hidden="true" className={className}>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1.5 + i * 4}
          y={9 - i * 3}
          width="3"
          height={4 + i * 3}
          rx="1"
          fill={i < filled ? 'var(--color-fg)' : 'var(--color-faint)'}
          opacity={i < filled ? 1 : 0.4}
        />
      ))}
    </svg>
  );
}

/** Backlog dashed ring, unstarted empty ring, started half-filled pie, completed check, canceled ×. */
export function StatusIcon({ category, color, className }: { category: StatusCategory; color: string; className?: string }) {
  const common = { width: SIZE, height: SIZE, viewBox: '0 0 14 14', 'aria-hidden': true as const, className };
  switch (category) {
    case 'backlog':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke={color} strokeWidth="1.5" strokeDasharray="2.2 2.2" />
        </svg>
      );
    case 'unstarted':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke={color} strokeWidth="1.5" />
        </svg>
      );
    case 'started':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke={color} strokeWidth="1.5" />
          <path d="M7 3.5 A3.5 3.5 0 0 1 7 10.5 Z" fill={color} />
        </svg>
      );
    case 'completed':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="6.25" fill={color} />
          <path d="M4.3 7.2 6.2 9 9.8 5.2" fill="none" stroke="var(--color-ink)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'canceled':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="6.25" fill={color} />
          <path d="M4.8 4.8 9.2 9.2M9.2 4.8 4.8 9.2" fill="none" stroke="var(--color-ink)" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
  }
}

export function TypeDot({ color, className }: { color: string; className?: string }) {
  return (
    <svg width={SIZE} height={SIZE} viewBox="0 0 14 14" aria-hidden="true" className={className}>
      <circle cx="7" cy="7" r="3.5" fill={color} />
    </svg>
  );
}

/** A milestone: a flag on a pole. Empty (no milestone) is the outline only, faint. */
export function MilestoneIcon({ empty, className }: { empty?: boolean; className?: string }) {
  const color = empty ? 'var(--color-faint)' : 'var(--color-violet)';
  return (
    <svg width={SIZE} height={SIZE} viewBox="0 0 14 14" aria-hidden="true" className={className}>
      <path d="M3.5 12.5V1.75" stroke={color} strokeWidth="1.4" strokeLinecap="round" />
      <path d="M3.5 2.25h7.25l-1.75 2.6 1.75 2.6H3.5" fill={empty ? 'none' : color} fillOpacity={empty ? undefined : 0.85} stroke={color} strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

/** What each issue-type icon is called, for pickers and accessible names. */
export const TYPE_ICON_LABEL: Record<IssueTypeIcon, string> = {
  sparkles: 'Sparkles', bug: 'Bug', check: 'Check', wrench: 'Wrench', 'arrow-up': 'Arrow up', flag: 'Flag',
  bolt: 'Bolt', book: 'Book', beaker: 'Beaker', shield: 'Shield', star: 'Star',
};

/** Line glyphs on the 14-unit grid, stroked in the type's colour; small fills only where a shape needs weight. */
const TYPE_GLYPHS: Record<IssueTypeIcon, (color: string) => ReactNode> = {
  sparkles: (c) => (
    <>
      <path d="M5.75 2.25 6.9 5.35 10 6.5 6.9 7.65 5.75 10.75 4.6 7.65 1.5 6.5 4.6 5.35Z" fill={c} fillOpacity="0.25" />
      <path d="M10.5 9.25l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55Z" fill={c} stroke="none" />
    </>
  ),
  bug: (c) => (
    <>
      <rect x="4.25" y="4.5" width="5.5" height="7.5" rx="2.75" fill={c} fillOpacity="0.25" />
      <path d="M5.25 4.75a1.75 1.75 0 0 1 3.5 0M7 7v4.75M2.25 6.25l2 1M11.75 6.25l-2 1M2 9.5h2.25M12 9.5H9.75M2.75 12.5l1.75-1M11.25 12.5l-1.75-1" />
    </>
  ),
  check: () => (
    <>
      <rect x="1.75" y="1.75" width="10.5" height="10.5" rx="3" />
      <path d="M4.5 7.1 6.25 8.85 9.6 5.25" />
    </>
  ),
  wrench: () => <path d="M8.9 2.1a3 3 0 0 0-3.55 3.95L1.9 9.5a1.2 1.2 0 0 0 0 1.7l.9.9a1.2 1.2 0 0 0 1.7 0l3.45-3.45A3 3 0 0 0 11.9 5.1L10.2 6.8 8.2 6.8 7.2 5.8 7.2 3.8Z" />,
  'arrow-up': () => (
    <>
      <circle cx="7" cy="7" r="5.5" />
      <path d="M7 9.75V4.5M4.75 6.6 7 4.35 9.25 6.6" />
    </>
  ),
  flag: (c) => (
    <>
      <path d="M3 12.5V1.75" />
      <path d="M3 2.25h7.75l-1.9 2.6 1.9 2.6H3" fill={c} fillOpacity="0.25" />
    </>
  ),
  bolt: (c) => <path d="M8 1.25 2.75 8h3.75l-.75 4.75L11.25 6H7.5Z" fill={c} fillOpacity="0.25" />,
  book: () => (
    <>
      <path d="M7 3.5C5.9 2.6 4.3 2.25 1.75 2.25v8.5c2.55 0 4.15.35 5.25 1.25 1.1-.9 2.7-1.25 5.25-1.25v-8.5C9.7 2.25 8.1 2.6 7 3.5Z" />
      <path d="M7 3.5V12" />
    </>
  ),
  beaker: (c) => (
    <>
      <path d="M5.25 1.75v3.8L2.1 11a.85.85 0 0 0 .75 1.25h8.3A.85.85 0 0 0 11.9 11L8.75 5.55v-3.8M4.25 1.75h5.5" />
      <path d="M3.6 9h6.8l.85 1.6a.75.75 0 0 1-.65 1.15H3.4a.75.75 0 0 1-.65-1.15Z" fill={c} fillOpacity="0.35" stroke="none" />
    </>
  ),
  shield: (c) => <path d="M7 1.5 2.5 3.25V6.6c0 2.75 1.9 4.85 4.5 5.9 2.6-1.05 4.5-3.15 4.5-5.9V3.25Z" fill={c} fillOpacity="0.2" />,
  star: (c) => <path d="m7 1.6 1.65 3.4 3.7.5-2.7 2.6.65 3.7L7 10.05 3.7 11.8l.65-3.7-2.7-2.6 3.7-.5Z" fill={c} fillOpacity="0.25" />,
};

/** An issue type's glyph in its colour. */
export function TypeIcon({ icon, color, className }: { icon: IssueTypeIcon; color: string; className?: string }) {
  return (
    <svg width={SIZE} height={SIZE} viewBox="0 0 14 14" aria-hidden="true" className={className} fill="none" stroke={color} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      {(TYPE_GLYPHS[icon] ?? TYPE_GLYPHS.check)(color)}
    </svg>
  );
}
