import type { LabelRow } from '../../../shared/schema';

/** Up to `max` label chips, then "+n". Ids whose label is gone (deleted elsewhere) are skipped. */
export function LabelChips({ ids, labels, max = 3 }: { ids: string[]; labels: ReadonlyMap<string, LabelRow>; max?: number }) {
  const rows = ids.map((id) => labels.get(id)).filter((l): l is LabelRow => !!l);
  if (rows.length === 0) return null;
  const shown = rows.slice(0, max);
  const more = rows.length - shown.length;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {shown.map((l) => (
        <span key={l.id} className="inline-flex max-w-28 items-center gap-1 rounded-full border border-line px-1.5 py-px text-[11px] text-muted">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: l.color }} aria-hidden="true" />
          <span className="truncate">{l.name}</span>
        </span>
      ))}
      {more > 0 && (
        <span className="text-[11px] text-faint tabular" title={rows.slice(max).map((l) => l.name).join(', ')}>
          +{more}
        </span>
      )}
    </span>
  );
}
