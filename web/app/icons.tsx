import type { ReactNode } from 'react';

/** 16 px line icons for the shell, drawn on a 20-unit grid with a 1.5 stroke so they sit with Inter at 13–14 px. */
function Icon({ children, className = 'size-4' }: { children: ReactNode; className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={`shrink-0 ${className}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const InboxIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <path d="M3 11.5 5 4.8A1.5 1.5 0 0 1 6.4 3.8h7.2A1.5 1.5 0 0 1 15 4.8l2 6.7" />
    <path d="M3 11.5V15a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 17 15v-3.5h-3.6l-1 1.8H7.6l-1-1.8H3Z" />
  </Icon>
);

export const UserIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <circle cx="10" cy="7" r="3.2" />
    <path d="M4 16.5c.8-2.9 3.2-4.5 6-4.5s5.2 1.6 6 4.5" />
  </Icon>
);

/** Bars on a baseline: Insights. */
export const ChartIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <path d="M3.5 16.5h13" />
    <path d="M6 13.5v-3M10 13.5v-8M14 13.5V8" />
  </Icon>
);

export const TrashIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <path d="M3.5 5.5h13M8 5.5V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
    <path d="m5 5.5.8 10a1.5 1.5 0 0 0 1.5 1.4h5.4a1.5 1.5 0 0 0 1.5-1.4l.8-10M8.5 9v4.5M11.5 9v4.5" />
  </Icon>
);

export const GearIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <path d="M15.28 8.13L17.03 8.43L17.03 11.57L15.28 11.87L15.05 12.41L16.08 13.86L13.86 16.08L12.41 15.05L11.87 15.28L11.57 17.03L8.43 17.03L8.13 15.28L7.59 15.05L6.14 16.08L3.92 13.86L4.95 12.41L4.72 11.87L2.97 11.57L2.97 8.43L4.72 8.13L4.95 7.59L3.92 6.14L6.14 3.92L7.59 4.95L8.13 4.72L8.43 2.97L11.57 2.97L11.87 4.72L12.41 4.95L13.86 3.92L16.08 6.14L15.05 7.59Z" />
    <circle cx="10" cy="10" r="2.3" />
  </Icon>
);

export const SearchIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <circle cx="9" cy="9" r="5" />
    <path d="m16.5 16.5-3.9-3.9" />
  </Icon>
);

export const PlusIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <path d="M10 4.5v11M4.5 10h11" />
  </Icon>
);

export const MenuIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <path d="M3.5 6h13M3.5 10h13M3.5 14h13" />
  </Icon>
);

/** Stacked panes: a saved view. */
export function ViewsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className={`shrink-0 ${className ?? ''}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d="M10 2.75 17.25 6.5 10 10.25 2.75 6.5z" />
      <path d="m2.75 10 7.25 3.75L17.25 10M2.75 13.5l7.25 3.75 7.25-3.75" strokeLinecap="round" />
    </svg>
  );
}

/** A padlock: a restricted project (SLATE-93). */
export const LockIcon = ({ className }: { className?: string }) => (
  <Icon className={className}>
    <rect x="4.5" y="8.75" width="11" height="8" rx="1.75" />
    <path d="M7 8.75V6.5a3 3 0 0 1 6 0v2.25" />
  </Icon>
);
