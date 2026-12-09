import { forecastReason, type Forecast } from '../../shared/insights/forecast';
import { shortDay } from '../charts/format';

const STATUS: Record<Forecast['status'], { label: string; tone: string }> = {
  on_track: { label: 'On track', tone: 'text-mint border-mint/30 bg-mint/10' },
  at_risk: { label: 'At risk', tone: 'text-amber border-amber/30 bg-amber/10' },
  off_track: { label: 'Off track', tone: 'text-rose border-rose/30 bg-rose/10' },
  no_target: { label: 'No target date', tone: 'text-faint border-line bg-wash/[0.03]' },
  not_enough_history: { label: 'Not enough history', tone: 'text-faint border-line bg-wash/[0.03]' },
  complete: { label: 'Complete', tone: 'text-mint border-mint/30 bg-mint/10' },
};

/** "Likely Nov 3 · 70% between Oct 29 and Nov 12", or why there is no forecast. */
export function forecastText(f: Forecast): { status: string; tone: string; summary: string } {
  const { label, tone } = STATUS[f.status];
  if (f.status === 'complete') return { status: label, tone, summary: 'Everything in scope is done.' };
  // Why there is no forecast, in the words MCP uses too (an empty milestone, unestimated work, too few completions).
  if (!f.likely) return { status: label, tone, summary: forecastReason(f) ?? '' };
  const high = f.beyond ? 'more than ten years out' : shortDay(f.high!);
  return { status: label, tone, summary: `Likely ${shortDay(f.likely)} · 70% between ${shortDay(f.low!)} and ${high}` };
}

export function ForecastBadge({ forecast, className = '' }: { forecast: Forecast; className?: string }) {
  const { status, tone, summary } = forecastText(forecast);
  return (
    <span title={summary} className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium tabular ${tone} ${className}`}>
      {status}
    </span>
  );
}
