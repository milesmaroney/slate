import { Marked } from 'marked';
import { markdownManager, parseAsEditor } from './schema';

/**
 * The lossless guard (FM-45): markdown the editor's schema can't hold (raw HTML, reference-link labels, anything a
 * future agent writes that Tiptap drops) must never be silently rewritten by the first edit. Before the rich editor
 * takes a value, the value goes through the editor's own parse and serialize; if anything would be lost, the
 * description is shown read-only and edited as plain text instead.
 */

/** A plain GFM renderer: the reference for what a piece of markdown means. */
const reference = new Marked({ gfm: true, async: false });

/** Trailing whitespace and runs of blank lines never change what markdown means. */
const trimText = (md: string) => md.replace(/[ \t]+$/, '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');

/**
 * Rendered HTML with the differences that don't change meaning removed: empty list items (the editor drops them),
 * a list written loose (`<li><p>`) or tight, and whitespace between and inside tags. Escaping differences (`\_` vs
 * `_`, `\<` vs `<` where both are text, `*` vs `-` bullets, `_x_` vs `*x*`, `1)` vs `1.`) already render identically.
 */
export function normalizedHtml(md: string): string {
  return (reference.parse(md) as string)
    .replace(/<li>\s*(?:<input[^>]*>)?\s*<\/li>/g, '')
    .replace(/<(ul|ol)[^>]*>\s*<\/\1>/g, '')
    .replace(/<\/?p>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*(<[^>]+>)\s*/g, '$1')
    .trim();
}

/** Letter-and-digit runs of the source, with entity references (`&amp;`) and list markers (`2.`) dropped first, counted. */
function words(md: string): Map<string, number> {
  const counts = new Map<string, number>();
  const text = md.replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi, ' ').replace(/^[ \t>]*\d{1,9}[.)](?=[ \t]|$)/gm, ' ');
  for (const w of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return counts;
}

/**
 * Whether `roundTripped` (the editor's serialization of `original`) keeps everything `original` says: the same text,
 * or the same rendered HTML (normalized) with every word of the source still present. The word check catches what
 * the renderer hides, such as a reference definition whose label would vanish.
 */
export function keepsEverything(original: string, roundTripped: string): boolean {
  const a = trimText(original);
  const b = trimText(roundTripped);
  if (a === b) return true;
  if (normalizedHtml(a) !== normalizedHtml(b)) return false;
  const after = words(b);
  for (const [w, n] of words(a)) if ((after.get(w) ?? 0) < n) return false;
  return true;
}

const verdicts = new Map<string, boolean>();

/**
 * Whether the rich editor can take `md` without losing anything (memoized; descriptions are re-checked often). It
 * serializes the same schema-normalized document the live editor would hold (`parseAsEditor`), so the verdict and the
 * editor's own `getMarkdown` agree. Anything that throws on the way (content the schema rejects, a serializer bug) is
 * "can't hold": the description is shown read-only, with plain-text editing.
 */
export function editorCanHold(md: string): boolean {
  if (!md.trim()) return true;
  let ok = verdicts.get(md);
  if (ok === undefined) {
    try {
      ok = keepsEverything(md, markdownManager().serialize(parseAsEditor(md)));
    } catch {
      ok = false;
    }
    if (verdicts.size > 200) verdicts.clear();
    verdicts.set(md, ok);
  }
  return ok;
}
