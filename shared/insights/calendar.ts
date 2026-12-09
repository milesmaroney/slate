/**
 * Days as 'YYYY-MM-DD'. The browser charts local days and MCP UTC days (spec §2.4); only `dayOf`, `startOf` and
 * `endOf` depend on the zone. Day arithmetic works on the date itself, so a 23- or 25-hour DST day is one day (FM-82).
 */
export interface Calendar {
  dayOf(ms: number): string;
  /** The first ms of the day. */
  startOf(day: string): number;
  /** The first ms of the next day: a day's value is the state just before this. */
  endOf(day: string): number;
}

const pad = (n: number) => String(n).padStart(2, '0');
const format = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (day: string): [number, number, number] => {
  const [y, m, d] = day.split('-').map(Number);
  return [y, m, d];
};

/** `day` plus `n` days (n may be negative). */
export function addDays(day: string, n: number): string {
  const [y, m, d] = parts(day);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return format(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  const [y1, m1, d1] = parts(from);
  const [y2, m2, d2] = parts(to);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

/** Every day from `from` to `to`, both included; empty when `to` is before `from`. */
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let i = 0, n = daysBetween(from, to); i <= n; i++) out.push(addDays(from, i));
  return out;
}

/** The Monday of the ISO week holding `day`. */
export function weekOf(day: string): string {
  const [y, m, d] = parts(day);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

export const localCalendar: Calendar = {
  dayOf(ms) {
    const t = new Date(ms);
    return format(t.getFullYear(), t.getMonth() + 1, t.getDate());
  },
  startOf(day) {
    const [y, m, d] = parts(day);
    return new Date(y, m - 1, d).getTime();
  },
  endOf(day) {
    return this.startOf(addDays(day, 1));
  },
};

export const utcCalendar: Calendar = {
  dayOf(ms) {
    const t = new Date(ms);
    return format(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  },
  startOf(day) {
    const [y, m, d] = parts(day);
    return Date.UTC(y, m - 1, d);
  },
  endOf(day) {
    return this.startOf(addDays(day, 1));
  },
};
