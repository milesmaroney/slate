import type { ReactNode } from 'react';
import { Logo } from '../brand/Logo';

export { Logo } from '../brand/Logo';

export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid min-h-full place-items-center p-6">
      <div className="glass w-full max-w-sm p-8">
        <div className="mb-6 flex items-center gap-2.5">
          <Logo />
          <span className="text-sm font-semibold tracking-tight text-muted">Slate</span>
        </div>
        <h1 className="mb-6 text-2xl font-semibold tracking-tight">{title}</h1>
        {children}
      </div>
    </div>
  );
}

export function FullScreen({ children }: { children: ReactNode }) {
  return <div className="grid min-h-full place-items-center p-6 text-sm text-muted">{children}</div>;
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="grid min-h-[60vh] place-items-center p-8 text-center">
      <div>
        <h2 className="mb-3 text-xl font-semibold tracking-tight">{title}</h2>
        <div className="text-sm text-muted">{children}</div>
      </div>
    </div>
  );
}

/**
 * The glass bar at the top of a workspace page. It sticks to the top of `<main>`'s scroll area, so long pages scroll
 * under it. `actions` follow the title; `children` is an optional second row (the project's tabs and view controls).
 */
export function PageHeader({ title, lead, actions, children }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="sticky top-0 z-20 shrink-0 border-b border-line bg-ink/50 backdrop-blur-xl">
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 px-4 md:px-6 ${children ? 'pt-4 pb-1 md:pt-5' : 'min-h-14 py-3 md:min-h-16'}`}>
        {lead}
        <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words md:text-[22px]">{title}</h1>
        {actions}
      </div>
      {children}
    </header>
  );
}
