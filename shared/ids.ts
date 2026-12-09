import { v7 } from 'uuid';

export const newId = (): string => v7();

export const KEY_PATTERN = /^[A-Z][A-Z0-9]{0,23}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (s: string): boolean => UUID.test(s);

export function formatIssueId(key: string, number: number | null): string {
  return `${key}-${number ?? '?'}`;
}

/** Accepts "APP-12", "app-12", and branch names like "app-12-fix-sync". */
export function parseIssueRef(input: string): { key: string; number: number } | null {
  const m = /^([A-Za-z][A-Za-z0-9]{0,23})-(\d{1,9})(?:-|$)/.exec(input.trim());
  return m ? { key: m[1].toUpperCase(), number: Number(m[2]) } : null;
}

export function branchName(key: string, number: number, title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug ? `${key.toLowerCase()}-${number}-${slug}` : `${key.toLowerCase()}-${number}`;
}
