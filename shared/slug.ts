/** A URL slug from a name: lowercase ASCII letters and digits joined by dashes, at most 32 characters, `workspace` when nothing is left. */
export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'workspace';
}
