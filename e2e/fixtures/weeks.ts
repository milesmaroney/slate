/** Local midnight on the Monday of `now`'s week: throughput weeks start Monday (spec §2.4). No imports, so it can be checked on its own. */
export function mondayOf(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}
