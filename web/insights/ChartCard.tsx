import { useId, type ReactNode } from 'react';

/**
 * The glass panel every Insights chart sits in: a title, an optional headline number under it, the card's own
 * controls on the right, the chart, and an optional caption. Main bundle: charts come in through `web/charts`.
 */
export function ChartCard({ title, headline, caption, actions, children }: { title: string; headline?: ReactNode; caption?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="glass flex min-w-0 flex-col p-4">
      <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <h2 id={titleId} className="text-[13px] font-medium text-muted">
            {title}
          </h2>
          {headline !== undefined && <div className="mt-1 text-2xl leading-tight font-semibold tracking-tight text-fg tabular">{headline}</div>}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </header>
      <div className="mt-3 min-w-0 flex-1">{children}</div>
      {caption && <p className="mt-2 text-xs leading-relaxed text-faint">{caption}</p>}
    </section>
  );
}

/** A headline: the number large, its unit small beside it ("24 open"). */
export function Headline({ value, unit }: { value: ReactNode; unit: ReactNode }) {
  return (
    <>
      {value}
      <span className="ml-1.5 text-[13px] font-normal tracking-normal text-faint">{unit}</span>
    </>
  );
}
