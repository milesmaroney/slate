import type { Measure } from '../../shared/insights/burndown';
import { shortDate } from '../milestones/dates';

/**
 * Chart labels. No d3 or Motion here, so pages outside the chart chunk (the forecast badge, the scope log) can use it
 * without pulling the chunk into the entry.
 */

/** "Oct 3", with the year when it isn't this year ("Jan 4, 2027"). */
export const shortDay = (day: string): string => shortDate(day);

/** "Tue, Oct 3", with the year when it isn't this year. */
export function longDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const sameYear = y === new Date().getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

/** "1 issue", "12 issues", "1 point", "8 points". Fractions never occur (estimates are integers); rounding keeps CountUp's frames whole. */
export function formatValue(n: number, measure: Measure): string {
  const v = Math.round(n);
  const unit = measure === 'count' ? 'issue' : 'point';
  return `${v} ${unit}${v === 1 ? '' : 's'}`;
}

/** "3:42 PM" today, "Oct 14, 3:42 PM" on an earlier day: when a cached answer was fetched. */
export function asOfTime(ms: number): string {
  const at = new Date(ms);
  const now = new Date();
  const today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  return at.toLocaleString(undefined, today ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
