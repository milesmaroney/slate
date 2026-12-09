import { getSchema, mergeAttributes, type AnyExtension, type JSONContent } from '@tiptap/core';
import { CodeBlock } from '@tiptap/extension-code-block';
import { Heading } from '@tiptap/extension-heading';
import { Image } from '@tiptap/extension-image';
import { Link } from '@tiptap/extension-link';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Markdown, MarkdownManager } from '@tiptap/markdown';
import { StarterKit } from '@tiptap/starter-kit';
import type { Schema } from '@tiptap/pm/model';
import { Lexer } from 'marked';
import { safeHref, slateFileSrc } from './urls';

/**
 * The editor's schema and its markdown dialect, without React, so the round-trip corpus test (and the lossless guard)
 * parse and serialize exactly what the editor does.
 */

/** Markdown image syntax that a name with brackets, parentheses or newlines cannot break out of. */
export function imageMarkdown(alt: string, src: string, title?: string | null): string {
  // marked unescapes \[ and \] in alt text but keeps other backslashes, so a backslash next to a bracket cannot
  // round-trip; uploaded names never contain one (the server strips them).
  const a = alt.replace(/\\/g, '').replace(/\s+/g, ' ').replace(/[[\]]/g, '\\$&');
  const u = src.replace(/[()<>\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  return title ? `![${a}](${u} "${title.replace(/["\\]/g, '')}")` : `![${a}](${u})`;
}

/**
 * Images render only from Slate's file URLs. Any other source (an agent's markdown, pasted HTML, a raw <img> in
 * markdown) shows as a link to it, so nothing outside Slate loads. The markdown keeps the image as written.
 */
const SlateImage = Image.extend({
  renderHTML({ node, HTMLAttributes }) {
    const src = slateFileSrc(node.attrs.src as string | null);
    if (src) return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { src })];
    const raw = node.attrs.src as string | null;
    const name = String(node.attrs.alt || node.attrs.title || raw || 'image');
    const href = safeHref(raw);
    const attrs = { class: 'slate-external-image', title: typeof raw === 'string' ? raw : null };
    return href ? ['a', { ...attrs, href, target: '_blank', rel: 'noopener noreferrer nofollow' }, `Image: ${name}`] : ['span', attrs, `Image: ${name}`];
  },
  renderMarkdown: (node) => imageMarkdown(String(node.attrs?.alt ?? ''), String(node.attrs?.src ?? ''), node.attrs?.title as string | null),
});

/**
 * The href of the bare URL (`https://x.dev/a`, `www.x.dev`) whose text is being serialized right now, set by
 * `encodeText` just before the link mark's delimiters are asked for (serialization is synchronous). A link that is
 * its own text goes back out bare, the way it came in, instead of as `[url](url)`.
 */
let bareLinkHref: string | null = null;

/**
 * Links go through `safeHref` everywhere: typed, autolinked, pasted (parseHTML via `isAllowedUri`), and parsed from
 * markdown (an unsafe link keeps its text and loses the link). What renders is the resolved href, never the raw one.
 */
const SlateLink = Link.extend({
  renderHTML({ HTMLAttributes }) {
    return ['a', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { href: safeHref(HTMLAttributes.href as string | null) }), 0];
  },
  parseMarkdown(token, helpers) {
    if (safeHref(token.href) === null) return helpers.parseInline(token.tokens ?? []);
    return this.parent!(token, helpers);
  },
  renderMarkdown(node, helpers, ctx) {
    const href = String(node.attrs?.href ?? '');
    if (!node.attrs?.title && bareLinkHref === href) return helpers.renderChildren(node);
    return this.parent!(node, helpers, ctx);
  },
});

/** Tiptap's table markdown starts and ends with a newline, which would add blank lines around a table on each save. */
const SlateTable = Table.extend({
  renderMarkdown(node, helpers, ctx) {
    return this.parent!(node, helpers, ctx).replace(/^\n+|\n+$/g, '');
  },
});

/**
 * Table cells hold one paragraph: a GFM cell is a single line of inline content, so a list, heading, quote, rule or
 * code block in a cell (or a second paragraph) would be flattened to text on save (FM-45). Hard breaks are fine:
 * they are written as `<br>`, which parses back to a hard break.
 */
const SlateTableCell = TableCell.extend({ content: 'paragraph' });
const SlateTableHeader = TableHeader.extend({ content: 'paragraph' });

/** An empty heading is written as its hashes (Tiptap writes nothing, which would lose it on the next load). */
const SlateHeading = Heading.extend({
  renderMarkdown(node, helpers, ctx) {
    const hasText = (node.content ?? []).length > 0;
    return hasText ? this.parent!(node, helpers, ctx) : '#'.repeat(Number(node.attrs?.level) || 1);
  },
});

/** The fence is longer than any run of backticks in the code, so code containing ``` can't close it early. */
const SlateCodeBlock = CodeBlock.extend({
  renderMarkdown(node, helpers, ctx) {
    const code = (node.content ?? []).map((n) => n.text ?? '').join('');
    const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
    const out = this.parent!(node, helpers, ctx);
    if (longest < 3) return out;
    const fence = '`'.repeat(longest + 1);
    return out.replace(/^```/, fence).replace(/```$/, fence);
  },
});

/**
 * Images are inline (they sit in a sentence: "See ![x](u) here"). Tiptap's paragraph lifts an image-only paragraph
 * out to a top-level block image, which an inline image may not be, so keep that paragraph.
 */
const SlateParagraph = Paragraph.extend({
  parseMarkdown(token, helpers) {
    const tokens = token.tokens ?? [];
    if (tokens.length === 1 && tokens[0].type === 'image') return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
    return this.parent!(token, helpers);
  },
});

const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const SPACE = /\s/;
const WORD = /[\p{L}\p{N}]/u;
const ENTITY = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;
/** Line starts that would turn into a block: heading, quote, list item, thematic break, setext underline. */
const BLOCK_START: RegExp[] = [
  /^ {0,3}(#)#{0,5}(?=[ \t]|$)/,
  /^ {0,3}(>)/,
  /^ {0,3}([-+*])(?=[ \t]|$)/,
  /^ {0,3}\d{1,9}([.)])(?=[ \t]|$)/,
  /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  /^ {0,3}(=)+[ \t]*$/,
];

/**
 * Escapes a text node for markdown: only what would otherwise re-parse as syntax, so typed prose comes back exactly
 * (Tiptap's default turns `x < 5` into `x &lt; 5`, `snake_case` into `snake\_case` and `R&D` into `R&amp;D`).
 * - `\` before ASCII punctuation (or at the end of the node, where a delimiter may follow), and every backtick.
 * - `*`, `_`, `~` unless they cannot delimit: whitespace on both sides, or (for `_`) letters or digits on both sides.
 * - `[` when its `]` is followed by `(`, `[` or `:` (a link, reference or definition), and unpaired brackets.
 * - `<` before a letter, `/`, `!` or `?` (a tag, autolink or comment); `&` only where it spells an entity (`&amp;`).
 * - The first character of a line that would start a block (`# `, `> `, `- `, `1. `, `---`, `===`).
 * `lineStart` is whether the text begins a line (first in its block, or after a hard break); `blockEnd` whether
 * nothing follows it in its block (so a closing `]` cannot be followed by `(`).
 */
export function escapeMarkdownText(text: string, lineStart: boolean, blockEnd = false): string {
  const forced = new Set<number>();
  let offset = 0;
  text.split('\n').forEach((line, n) => {
    if (n > 0 || lineStart) {
      for (const re of BLOCK_START) {
        const m = re.exec(line);
        if (m) forced.add(offset + m[0].indexOf(m[1]));
      }
    }
    offset += line.length + 1;
  });
  const keepBrackets = new Set<number>();
  for (let i = text.indexOf('['); i !== -1; i = text.indexOf('[', i + 1)) {
    const close = text.indexOf(']', i + 1);
    const after = close === -1 ? undefined : text[close + 1];
    const linkable = after === undefined ? !blockEnd : '([:'.includes(after);
    if (close !== -1 && !text.slice(i + 1, close).includes('[') && !linkable) {
      keepBrackets.add(i).add(close);
    }
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const prev = text[i - 1];
    const next = text[i + 1];
    if (forced.has(i)) {
      out += `\\${c}`;
    } else if (c === '\\') {
      out += next === undefined || ASCII_PUNCT.test(next) ? '\\\\' : c;
    } else if (c === '`') {
      out += '\\`';
    } else if (c === '*' || c === '_' || c === '~') {
      const spaced = prev !== undefined && next !== undefined && SPACE.test(prev) && SPACE.test(next);
      const intraword = c === '_' && prev !== undefined && next !== undefined && WORD.test(prev) && WORD.test(next);
      out += spaced || intraword ? c : `\\${c}`;
    } else if (c === '[' || c === ']') {
      out += keepBrackets.has(i) ? c : `\\${c}`;
    } else if (c === '<') {
      out += next !== undefined && /[A-Za-z/!?]/.test(next) ? '\\<' : c;
    } else if (c === '&') {
      out += ENTITY.test(text.slice(i)) ? '&amp;' : c;
    } else {
      out += c;
    }
  }
  return out;
}

const markedOptions = { gfm: true } as const;

/**
 * Whether `text`, written bare between `before` (the character ahead of it, '' at a line start) and `after` (what
 * follows it, as it will be written), re-parses as one GFM autolink to `href` covering exactly `text`. Marked trims
 * trailing punctuation off an autolink (`https://x.dev/a.` links `https://x.dev/a`), so a URL followed by `.`, `,`,
 * `)` or `"` stays bare; a URL followed by more URL characters doesn't.
 */
export function isBareAutolink(text: string, href: string, before = '', after = ''): boolean {
  if (!text) return false;
  const tokens = Lexer.lexInline(before + text + after, markedOptions);
  let offset = 0;
  for (const token of tokens) {
    if (offset === before.length) return token.type === 'link' && token.href === href && token.raw === text;
    offset += token.raw.length;
    if (offset > before.length) return false;
  }
  return false;
}

const markType = (m: string | { type: string }) => (typeof m === 'string' ? m : m.type);

function linkMark(node: JSONContent) {
  return node.marks?.find((m) => markType(m) === 'link');
}

/** A sibling's text as it will be written, or null when that can't be known here (it carries marks, or isn't text). */
function writtenSibling(parent: JSONContent | undefined, node: JSONContent, side: -1 | 1): string | null {
  const siblings = parent?.content ?? [];
  const i = siblings.indexOf(node);
  const other = i === -1 ? undefined : siblings[i + side];
  if (!other || other.type === 'hardBreak') return '';
  if (other.type !== 'text' || other.marks?.length || !other.text) return null;
  if (side === -1) return other.text;
  // Text with no whitespace and then another inline node (`.` then **b**): the lexer would see the next node's
  // syntax right after the punctuation, and a bare URL could swallow it (`https://x.dev/a.**b**`). Unknown, so null.
  const beyond = siblings[i + 2];
  if (!/\s/.test(other.text) && beyond && beyond.type !== 'hardBreak') return null;
  return escapeMarkdownText(other.text, false, i + 1 === siblings.length - 1);
}

/** Heading text ending in `#`s after a space (or made only of `#`s) would read as the closing sequence. */
const CLOSING_HASHES = /(^|[ \t])(#+)[ \t]*$/;

/**
 * List items with nothing in them: what Enter at the end of a list leaves behind, or a plain-text draft ending in
 * `2. `. Markdown can't hold them (an empty item can't interrupt a paragraph, so `1. a\n2.\n3. b` re-reads as text).
 */
function isEmptyItem(node: JSONContent): boolean {
  return (
    (node.type === 'listItem' || node.type === 'taskItem') &&
    (node.content ?? []).every((child) => child.type === 'paragraph' && !(child.content ?? []).length)
  );
}

/** The document without empty list items (and lists left empty by that), the way it is written. */
export function withoutEmptyItems(node: JSONContent): JSONContent {
  if (!node.content) return node;
  const content = node.content
    .filter((child) => !isEmptyItem(child))
    .map(withoutEmptyItems)
    .filter((child) => !(['bulletList', 'orderedList', 'taskList'].includes(child.type ?? '') && !(child.content ?? []).length));
  return { ...node, content };
}

type Encoder = (text: string, node: JSONContent, parent?: JSONContent) => string;
type ManagerInternals = {
  encodeTextForMarkdown: Encoder;
  parseHTMLToken(token: { text?: string; raw?: string; block?: boolean }): JSONContent | JSONContent[] | null;
};

/**
 * Slate's markdown dialect on one manager (Tiptap's encoder and HTML-token parser are private, so these are instance
 * overrides): text escaped only where it would re-parse as syntax; bare URLs kept bare; empty list items dropped on
 * read and write; `<br>` (how a table cell writes a hard break) read back as a hard break, in Node as in the browser.
 */
export function withSlateTextEncoding(manager: MarkdownManager): MarkdownManager {
  const internals = manager as unknown as ManagerInternals;
  const encode: Encoder = (text, node, parent) => {
    bareLinkHref = null;
    const marks = node.marks ?? [];
    if (parent?.type === 'codeBlock' || marks.some((m) => markType(m) === 'code')) return text;
    const link = linkMark(node);
    if (link && typeof link !== 'string') {
      const href = String(link.attrs?.href ?? '');
      const linkSiblings = (parent?.content ?? []).filter((n) => {
        const l = linkMark(n);
        return l && typeof l !== 'string' && l.attrs?.href === href;
      });
      const before = writtenSibling(parent, node, -1);
      const after = writtenSibling(parent, node, 1);
      if (marks.length === 1 && linkSiblings.length === 1 && before !== null && after !== null && isBareAutolink(text, href, before.slice(-1), after)) {
        bareLinkHref = href;
        return text;
      }
    }
    const siblings = parent?.content ?? [];
    const i = siblings.indexOf(node);
    const last = i === siblings.length - 1;
    // Only a paragraph's lines can turn into blocks (a heading's text can't start a list).
    const lineStart = parent?.type === 'paragraph' && (i === 0 || (i > 0 && siblings[i - 1].type === 'hardBreak'));
    const out = escapeMarkdownText(text, lineStart, last);
    if (parent?.type === 'heading' && last) {
      const m = CLOSING_HASHES.exec(out);
      if (m) return `${out.slice(0, m.index + m[1].length)}\\${out.slice(m.index + m[1].length)}`;
    }
    return out;
  };
  internals.encodeTextForMarkdown = encode;

  const parseHTMLToken = internals.parseHTMLToken.bind(manager);
  internals.parseHTMLToken = (token) => (/^<br\s*\/?>$/i.test((token.text ?? token.raw ?? '').trim()) ? { type: 'hardBreak' } : parseHTMLToken(token));

  const serialize = manager.serialize.bind(manager);
  manager.serialize = (doc: JSONContent) => serialize(withoutEmptyItems(doc));
  // Read without them too: an empty item parses to a list item with no paragraph, which the schema rejects.
  const parse = manager.parse.bind(manager);
  manager.parse = (md: string) => withoutEmptyItems(parse(md));
  return manager;
}

/** Tiptap's Markdown extension with Slate's text encoding. */
const SlateMarkdown = Markdown.extend({
  onBeforeCreate(event) {
    const initial = this.editor.options.content;
    this.parent?.(event);
    const manager = withSlateTextEncoding(this.storage.manager);
    // The parent parsed the initial markdown before Slate's reading rules were in place: parse it again with them.
    if (this.editor.options.contentType === 'markdown' && typeof initial === 'string') {
      const json = manager.parse(initial);
      this.editor.options.content = json.content?.length ? json : '';
    }
  },
});

/** The schema shared by the editor and the read-only view; markdown in, markdown out. */
export function baseExtensions(): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: false,
      codeBlock: false,
      // Markdown has no underline.
      underline: false,
      paragraph: false,
      link: false,
    }),
    SlateLink.configure({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      protocols: [],
      isAllowedUri: (url) => safeHref(url) !== null,
      HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer nofollow' },
    }),
    SlateParagraph,
    // All six parse and render; the toolbar and slash menu offer 1–3.
    SlateHeading.configure({ levels: [1, 2, 3, 4, 5, 6] }),
    SlateCodeBlock,
    TaskList,
    TaskItem.configure({ nested: true }),
    SlateImage.configure({ inline: true }),
    SlateTable.configure({ resizable: false }),
    TableRow,
    SlateTableHeader,
    SlateTableCell,
    SlateMarkdown,
  ];
}

let shared: { manager: MarkdownManager; schema: Schema } | null = null;
const standalone = () => (shared ??= { manager: withSlateTextEncoding(new MarkdownManager({ extensions: baseExtensions() })), schema: getSchema(baseExtensions()) });

/** A standalone parser/serializer with the editor's extensions and encoding (the guard and the corpus test). */
export function markdownManager(): MarkdownManager {
  return standalone().manager;
}

/**
 * `md` parsed the way the live editor holds it: Tiptap's JSON through the ProseMirror schema (`nodeFromJSON`, which
 * is what `setContent` does), checked against the schema (throws when the content doesn't fit it), back to JSON.
 */
export function parseAsEditor(md: string): JSONContent {
  const { manager, schema } = standalone();
  const json = manager.parse(md);
  // An empty document gets the empty paragraph the editor gives it.
  const node = schema.nodeFromJSON(json.content?.length ? json : { type: 'doc', content: [{ type: 'paragraph' }] });
  node.check();
  return node.toJSON() as JSONContent;
}
