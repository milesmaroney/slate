import { forecastReason, type Forecast } from '../../shared/insights/forecast';
import { historyHorizon, mergeEvents, type HistoryEvent, type HistoryPage } from '../../shared/insights/history';
import { buildTimelines, type IssueTimeline } from '../../shared/insights/timeline';
import type { MemoryStore } from '../../shared/memory-store';
import type { ToolContext } from './context';

/**
 * Every issue's timeline for an MCP insight, from history since `since` (clamped to HISTORY_DAYS). The store was read
 * first, at `storeSeq`; history that lands after it is ignored (FM-71).
 */
export async function loadTimelines(ctx: ToolContext, store: MemoryStore, storeSeq: number, since: number): Promise<Map<string, IssueTimeline>> {
  let events: HistoryEvent[] = [];
  let after = 0;
  for (;;) {
    const page = (await ctx.stub.issueHistory({ since: Math.max(since, historyHorizon(Date.now())), after, limit: 5000 }, ctx.viewer)) as unknown as HistoryPage;
    events = mergeEvents(events, page.events);
    if (page.next === null) break;
    after = page.next;
  }
  return buildTimelines(store.find('issues'), events, storeSeq);
}

const STATUS_TEXT: Record<Forecast['status'], string> = {
  on_track: 'on track',
  at_risk: 'at risk',
  off_track: 'off track',
  no_target: 'no target date',
  not_enough_history: 'not enough history',
  complete: 'complete',
};

/**
 * "Forecast: on track, likely 2026-11-03 (70% between 2026-10-29 and 2026-11-12)." Without dates, the reason, in the
 * milestone page's words (`forecastReason`): "Forecast: not enough history. Nothing in scope yet."
 */
export function forecastLine(f: Forecast): string {
  if (!f.likely) {
    const reason = forecastReason(f);
    return `Forecast: ${STATUS_TEXT[f.status]}.${reason ? ` ${reason}` : ''}`;
  }
  const high = f.beyond ? 'more than ten years out' : f.high;
  return `Forecast: ${STATUS_TEXT[f.status]}, likely ${f.likely} (70% between ${f.low} and ${high}).`;
}
