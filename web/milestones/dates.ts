const parse = (date: string) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/** "Oct 20", with the year when it isn't this year ("Jan 5, 2027"). */
export function shortDate(date: string, now = new Date()): string {
  const d = parse(date);
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "Oct 20, 2026": accessible names, where the year is never implied. */
export function longDate(date: string): string {
  return parse(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "Oct 20 → Nov 3"; one end alone keeps its arrow ("Oct 20 →", "→ Nov 3"); neither is "No dates". */
export function dateRange(start: string | null, target: string | null, now = new Date()): string {
  if (start && target) return `${shortDate(start, now)} → ${shortDate(target, now)}`;
  if (start) return `${shortDate(start, now)} →`;
  if (target) return `→ ${shortDate(target, now)}`;
  return 'No dates';
}

/** Whole days from `today` to `date` (both YYYY-MM-DD, local): negative when `date` is past. */
export function daysUntil(date: string, today: string): number {
  return Math.round((parse(date).getTime() - parse(today).getTime()) / 86_400_000);
}

/** "Due in 12 days", "Due today", "Overdue by 1 day"; null without a target date. */
export function dueText(target: string | null, today: string): string | null {
  if (!target) return null;
  const n = daysUntil(target, today);
  const days = (k: number) => (k === 1 ? '1 day' : `${k} days`);
  if (n === 0) return 'Due today';
  if (n === 1) return 'Due tomorrow';
  return n > 0 ? `Due in ${days(n)}` : `Overdue by ${days(-n)}`;
}
