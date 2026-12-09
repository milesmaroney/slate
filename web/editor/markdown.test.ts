import { getSchema, type JSONContent } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import { editorCanHold, keepsEverything, normalizedHtml } from './fidelity';
import { baseExtensions, escapeMarkdownText, isBareAutolink, markdownManager, parseAsEditor, withoutEmptyItems } from './schema';

/**
 * FM-45: markdown the editor can't hold is never silently dropped. The corpus goes through the same extensions and
 * text encoding the editor uses (`markdownManager()` is built from `baseExtensions()`), parsed into the document the
 * live editor holds (`parseAsEditor`: through the ProseMirror schema), then serialized.
 */
const roundTrip = (md: string) => markdownManager().serialize(parseAsEditor(md)).replace(/\s+$/, '');
const schema = getSchema(baseExtensions());

/** Comes back byte for byte. */
const exact: [string, string][] = [
  ['heading', '# Title\n\n## Section\n\n### Sub'],
  ['deep heading', '#### Four\n\n###### Six'],
  ['numbered heading', '## 1. Overview\n\n### - dash'],
  ['bullets', '- one\n- two\n- three'],
  ['nested list', '- one\n  - inner\n  - inner two\n- two'],
  ['ordered', '1. first\n2. second'],
  ['task list', '- [ ] todo\n- [x] done'],
  ['code block with < and &', '```ts\nif (a < b && c > d) return "<div>&amp;";\n```'],
  ['inline code', 'Run `a < b && c` now.'],
  ['bold and italic', 'Some **bold** and *italic* text.'],
  ['link', 'See [the docs](https://example.com/docs) here.'],
  ['slate image inline', 'Before ![shot.png](/api/w/miles/files/01a139ad-2e03-718e-ac7f-875621a1e8e5) after'],
  ['table', '| a   | b   |\n| --- | --- |\n| 1   | 2   |'],
  ['aligned table', '| left | right | mid |\n| :---- | -----: | :---: |\n| 1    | 2     | 3   |'],
  ['table after text', 'Intro\n\n| a   |\n| --- |\n| `x` |'],
  ['table between paragraphs', 'Latency\n\n| Metric | Before | After |\n| :------ | ------: | :-----: |\n| p95    | 410 ms | 95 ms |\n\nNotes[^1] here.'],
  ['arrows', 'A -> B => C'],
  ['R&D', 'R&D and AT&T'],
  ['less than', 'and x < 5, y <= 6, a < b'],
  ['snake_case', 'snake_case_name and my_var_2 ok'],
  ['bare URL', 'See https://example.com/a_b/c?x=1&y=2 for more'],
  ['bare www', 'Visit www.example.com today'],
  ['blockquote', '> quoted\n> more'],
  ['stars as math', '2 * 3 * 4 = 24'],
  ['tilde approx', 'about ~ 5 minutes'],
  ['bracketed', 'see [draft] and [x]'],
  ['hard break', 'line one  \nline two'],
];

/** Typed text (a text node) that must serialize so it re-parses to the same text. */
const typed = [
  'A -> B => C, and x < 5.',
  'snake_case_name',
  'R&D',
  '&amp; is an entity',
  '<div> is a tag, </p> too, <!-- a comment -->',
  '*not bold* and _not italic_ and ~~not struck~~',
  '[not a link](/docs)',
  '[ref]: /docs',
  '# not a heading',
  '- not a list',
  '1. not a list',
  '2024. was a year',
  '> not a quote',
  '---',
  'a \\ backslash and \\* escaped star and C:\\path',
  'tick ` mark',
  'trailing backslash \\',
  '![not an image](x.png)',
];

describe('markdown round trip (FM-45)', () => {
  it.each(exact)('%s comes back exactly', (_name, md) => {
    expect(roundTrip(md)).toBe(md);
  });

  it.each(typed)('typed %j re-parses to the same text', (text) => {
    const m = markdownManager();
    const md = m.serialize({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const back = m.parse(md);
    expect(back.content).toHaveLength(1);
    expect(back.content?.[0].type).toBe('paragraph');
    expect(back.content?.[0].content).toEqual([{ type: 'text', text }]);
  });

  it('typed prose is not over-escaped', () => {
    expect(escapeMarkdownText('A -> B => C, and x < 5.', true, true)).toBe('A -> B => C, and x < 5.');
    expect(escapeMarkdownText('snake_case_name', true, true)).toBe('snake_case_name');
    expect(escapeMarkdownText('R&D', true, true)).toBe('R&D');
  });

  it('a bare URL stays bare; a URL whose text differs stays a link', () => {
    expect(roundTrip('https://example.com/x')).toBe('https://example.com/x');
    expect(roundTrip('[https://example.com/x](https://example.com/y)')).toBe('[https://example.com/x](https://example.com/y)');
    expect(isBareAutolink('https://example.com/x', 'https://example.com/x')).toBe(true);
    expect(isBareAutolink('https://example.com/x.', 'https://example.com/x.')).toBe(false);
  });

  it('a link that is its own URL but runs into other text keeps its brackets', () => {
    const m = markdownManager();
    const link = { type: 'link', attrs: { href: 'https://example.com', title: null } };
    const md = m.serialize({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'https://example.com', marks: [link] }, { type: 'text', text: '/more' }] }],
    });
    expect(md.trim()).toBe('[https://example.com](https://example.com)/more');
  });
});

describe('lossless guard (FM-45)', () => {
  it.each(exact)('%s: the editor can hold it', (_name, md) => {
    expect(editorCanHold(md)).toBe(true);
  });

  it.each([
    ['unpadded table', '| a | b |\n|---|---|\n| 1 | 2 |'],
    ['table with alignment', '| a | b | c |\n|:--|--:|:-:|\n| 1 | 2 | 3 |'],
    ['table with a pipe in a cell', '| a |\n| --- |\n| x \\| y |'],
    ['footnote', 'Text[^1] here.\n\n[^1]: The note.'],
    ['dunder', '__init__ and a<b'],
    ['star bullets and setext', 'Title\n=====\n\n* a\n* b'],
  ])('%s: held, possibly rewritten, nothing lost', (_name, md) => {
    expect(editorCanHold(md)).toBe(true);
  });

  it('keeps table alignment', () => {
    expect(roundTrip('| a | b | c |\n|:--|--:|:-:|\n| 1 | 2 | 3 |')).toBe('| a   | b   | c   |\n| :--- | ---: | :---: |\n| 1   | 2   | 3   |');
  });

  it.each([
    ['HTML block', '<details><summary>x</summary>y</details>'],
    ['inline HTML', 'Some <b>bold</b> and <kbd>Ctrl</kbd>.'],
    ['reference link', 'See [the docs][docs].\n\n[docs]: https://example.com'],
    ['HTML comment', 'Visible\n\n<!-- hidden note -->'],
  ])('%s: the editor would lose something, so it is guarded', (_name, md) => {
    expect(editorCanHold(md)).toBe(false);
  });

  it.each([
    ['star bullets', '* a\n* b', '- a\n- b'],
    ['underscore emphasis', '_x_ and __y__', '*x* and **y**'],
    ['paren ordered list', '1) a\n2) b', '1. a\n2. b'],
    ['setext heading', 'Title\n=====', '# Title'],
    ['escaped underscore', 'snake\\_case', 'snake_case'],
    ['entity', 'x &lt; 5', 'x < 5'],
    ['loose list', '- a\n\n- b', '- a\n- b'],
    ['angle autolink', '<https://example.com>', 'https://example.com'],
  ])('%s is a benign difference', (_name, before, after) => {
    expect(keepsEverything(before, after)).toBe(true);
  });

  it.each([
    ['dropped table', '| a |\n| - |\n| 1 |', ''],
    ['lost alignment', '| a |\n| :-: |\n| 1 |', '| a |\n| --- |\n| 1 |'],
    ['escaped HTML', '<details>x</details>', '&lt;details>x&lt;/details>'],
    ['lost definition label', '[a][ref]\n\n[ref]: https://x.dev', '[a](https://x.dev)'],
    ['lost text', 'one two', 'one'],
  ])('%s is a loss', (_name, before, after) => {
    expect(keepsEverything(before, after)).toBe(false);
  });

  it('normalizes tight and loose lists alike', () => {
    expect(normalizedHtml('- a\n\n- b')).toBe(normalizedHtml('- a\n- b'));
  });
});

const t = (text: string, marks?: string[]): JSONContent => (marks ? { type: 'text', text, marks: marks.map((type) => ({ type })) } : { type: 'text', text });
const p = (...content: JSONContent[]): JSONContent => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' });
const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content });
const list = (type: 'bulletList' | 'orderedList' | 'taskList', ...items: JSONContent[][]): JSONContent => ({
  type,
  ...(type === 'orderedList' ? { attrs: { start: 1 } } : {}),
  content: items.map((content) => ({ type: type === 'taskList' ? 'taskItem' : 'listItem', ...(type === 'taskList' ? { attrs: { checked: false } } : {}), content })),
});
const tableWith = (...cell: JSONContent[]): JSONContent =>
  doc({ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [p(t('h'))] }] }, { type: 'tableRow', content: [{ type: 'tableCell', content: cell }] }] });

/** A document as the editor holds it, with adjacent text nodes of the same marks merged (parsing may split them). */
function normalize(json: JSONContent): JSONContent {
  const node = schema.nodeFromJSON(json).toJSON() as JSONContent;
  const merge = (n: JSONContent): JSONContent => {
    if (!n.content) return n;
    const out: JSONContent[] = [];
    for (const child of n.content.map(merge)) {
      const prev = out[out.length - 1];
      if (prev?.type === 'text' && child.type === 'text' && JSON.stringify(prev.marks ?? []) === JSON.stringify(child.marks ?? [])) {
        out[out.length - 1] = { ...prev, text: `${prev.text}${child.text}` };
      } else out.push(child);
    }
    return { ...n, content: out };
  };
  return merge(node);
}

describe('fix-wave regressions (FM-45)', () => {
  // B1: an empty ordered-list item made Tiptap's serializer throw inside the guard, and the boundary then locked the
  // description. These are what the plain-text editor saves mid-typing.
  it.each(['1.', '3.', '1. ', '1.\n2. b', '- a\n  1. ', 'Steps:\n\n1. first\n2. ', '-', '* a\n*', '- a\n-\n- b'])(
    'an empty list item never throws, and the editor holds %j (it drops the empty item)',
    (md) => {
      expect(() => editorCanHold(md)).not.toThrow();
      expect(editorCanHold(md)).toBe(true);
    },
  );

  it.each(['>', '- [ ] ', '- [ ] a\n- [ ] ', '- [ ] a\n- [ ]\n- [ ] b', '1. a\n2.\n3. b', 'Steps:\n\n1. first\n2.\n\nmore', '* '])(
    '%j never throws; what the editor would change is guarded',
    (md) => {
      expect(() => editorCanHold(md)).not.toThrow();
      expect(editorCanHold(md)).toBe(false);
    },
  );

  it('content the schema rejects (a link mark on code) is "can\'t hold", not an error', () => {
    expect(() => parseAsEditor('[`code`](https://x.dev)')).toThrow();
    expect(editorCanHold('[`code`](https://x.dev)')).toBe(false);
  });

  // B2: empty headings passed the standalone check but the live editor wrote nothing, so the page flipped between
  // the read-only view and the editor forever.
  it.each(['#', '##', '## ', 'a\n\n##\n\nb', '###### '])('empty heading %j round-trips through the editor path', (md) => {
    expect(editorCanHold(md)).toBe(true);
    expect(keepsEverything(md, roundTrip(md))).toBe(true);
  });

  it('the standalone and editor paths write the same markdown for everything the guard holds', () => {
    const m = markdownManager();
    const corpus = [...exact.map(([, md]) => md), '#', 'a\n\n##\n\nb', '- a\n-\n- b', '1.\n2. b', '| a |\n|---|\n|  |', '```\n```', 'a\n\n===\n'];
    for (const md of corpus.filter(editorCanHold)) expect(roundTrip(md), md).toBe(m.serialize(m.parse(md)).replace(/\s+$/, ''));
  });

  // O1: Enter at the end of a list leaves an empty item; it must not push the description into read-only.
  it.each(['orderedList', 'bulletList', 'taskList'] as const)('a trailing empty %s item is dropped on save', (type) => {
    const md = markdownManager().serialize(normalize(doc(list(type, [p(t('first'))], [p()]))));
    expect(md.trim()).toBe(type === 'orderedList' ? '1. first' : type === 'taskList' ? '- [ ] first' : '- first');
    expect(editorCanHold(md)).toBe(true);
  });

  it.each([
    ['trailing #', 'Issue #', '## Issue \\#'],
    ['only hashes at the end', '#hash ##', '## #hash \\##'],
    ['a lone #', '#', '## \\#'],
  ])('heading text with a %s keeps it', (_name, text, md) => {
    const json = doc({ type: 'heading', attrs: { level: 2 }, content: [t(text)] });
    expect(markdownManager().serialize(json)).toBe(md);
    expect(normalize(parseAsEditor(md))).toEqual(normalize(json));
  });

  it('a code block containing ``` gets a longer fence', () => {
    const json = doc({ type: 'codeBlock', attrs: { language: null }, content: [t('```\ninner\n```')] });
    expect(markdownManager().serialize(json)).toBe('````\n```\ninner\n```\n````');
    expect(normalize(parseAsEditor('````\n```\ninner\n```\n````'))).toEqual(normalize(json));
  });

  // B3: block content in a table cell was flattened to text on save; the schema no longer allows it.
  it.each([
    ['heading', { type: 'heading', attrs: { level: 2 }, content: [t('x')] }],
    ['quote', { type: 'blockquote', content: [p(t('x'))] }],
    ['bullet list', list('bulletList', [p(t('x'))])],
    ['task list', list('taskList', [p(t('x'))])],
    ['ordered list', list('orderedList', [p(t('x'))], [p(t('y'))])],
    ['rule', { type: 'horizontalRule' }],
    ['code block', { type: 'codeBlock', content: [t('x')] }],
  ] as [string, JSONContent][])('a table cell can\'t hold a %s', (_name, block) => {
    expect(() => schema.nodeFromJSON(tableWith(block)).check()).toThrow();
  });

  it('a table cell can\'t hold two paragraphs, but a hard break round-trips as <br>', () => {
    expect(() => schema.nodeFromJSON(tableWith(p(t('a')), p(t('b')))).check()).toThrow();
    const json = tableWith(p(t('a'), { type: 'hardBreak' }, t('b')));
    const md = markdownManager().serialize(json);
    expect(md).toBe('| h      |\n| ------ |\n| a<br>b |');
    expect(normalize(parseAsEditor(md))).toEqual(normalize(json));
  });

  // B4: bare URLs before punctuation, and `<` before a letter as a backslash escape.
  it.each([
    ['period', 'See https://x.dev/a.'],
    ['comma', 'See https://x.dev/a, then'],
    ['paren', '(see https://x.dev/a)'],
    ['quote', '"https://x.dev/a"'],
    ['colon before', 'Docs: https://x.dev/a'],
    ['www period', 'Visit www.x.dev.'],
    ['email period', 'Mail a@b.dev.'],
  ])('a bare URL followed by %s stays bare', (_name, md) => {
    expect(roundTrip(md)).toBe(md);
  });

  it('a bare URL before punctuation and another inline node keeps its brackets (N1)', () => {
    const link = { type: 'text', text: 'https://x.dev/a', marks: [{ type: 'link', attrs: { href: 'https://x.dev/a', title: null } }] };
    const md = markdownManager().serialize(doc(p(link, t('.'), t('b', ['bold']))));
    expect(md).toBe('[https://x.dev/a](https://x.dev/a).**b**');
    expect(markdownManager().serialize(doc(p(link, t('. More '), t('b', ['bold']))))).toBe('https://x.dev/a. More **b**');
  });

  it('a URL that would run into the next text keeps its brackets', () => {
    expect(isBareAutolink('https://x.dev/a', 'https://x.dev/a', '', '\\_b')).toBe(false);
    expect(isBareAutolink('https://x.dev/a', 'https://x.dev/a', '', '. Next')).toBe(true);
  });

  it('`<` before a letter is written as \\<', () => {
    expect(roundTrip('if x<y then')).toBe('if x\\<y then');
    expect(escapeMarkdownText('Promise<void>', true, true)).toBe('Promise\\<void>');
  });
});

/**
 * Save-side assertion (test only): for documents the editor can produce, reading back what it writes gives the same
 * document (empty list items aside, which it drops on purpose).
 */
describe('parse(serialize(doc)) is doc (FM-45)', () => {
  const link = (text: string, href: string): JSONContent => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href, title: null } }] });
  it.each([
    ['prose', doc(p(t('A -> B => C, and x < 5. snake_case_name for R&D, x<y, a\\b, `tick`, [x](y), *star*, _u_, ~t~')))],
    ['block starts', doc(p(t('# not')), p(t('- not')), p(t('2024. year')), p(t('> not')), p(t('---')), p(t('===')))],
    ['hard break then block start', doc(p(t('a'), { type: 'hardBreak' }, t('- b')))],
    // Tiptap writes a mark's edge whitespace outside its delimiters (`**bold** next`), so marks here don't start or end with it.
    ['marks', doc(p(t('bold', ['bold']), t(' next '), t('it', ['italic']), t('b '), t('code`s', ['code'])))],
    ['bare links', doc(p(t('See '), link('https://x.dev/a', 'https://x.dev/a'), t('. And '), link('www.x.dev', 'http://www.x.dev'), t(', ok')))],
    ['link text differs', doc(p(link('https://x.dev/a', 'https://x.dev/b'), t('/more')))],
    ['heading hashes', doc({ type: 'heading', attrs: { level: 3 }, content: [t('C# and F# #')] })],
    ['empty heading', doc(p(t('a')), { type: 'heading', attrs: { level: 2 } }, p(t('b')))],
    ['fenced code', doc({ type: 'codeBlock', attrs: { language: 'md' }, content: [t('````\n```js\nx < 1 && y\n```\n````')] })],
    ['lists with an empty item', doc(list('orderedList', [p(t('a'))], [p()], [p(t('b'))]), list('taskList', [p(t('x'))], [p()]))],
    // N1: a bare URL, punctuation, then another inline node: the URL keeps its brackets so it can't swallow the node.
    ['url . bold', doc(p(link('https://x.dev/a', 'https://x.dev/a'), t('.'), t('b', ['bold'])))],
    ['url , code', doc(p(link('https://x.dev/a', 'https://x.dev/a'), t(','), t('c', ['code'])))],
    ['url ) link', doc(p(t('('), link('https://x.dev/a', 'https://x.dev/a'), t(')'), link('z', 'https://z.dev')))],
    ['url . image', doc(p(link('https://x.dev/a', 'https://x.dev/a'), t('.'), { type: 'image', attrs: { src: '/api/w/x/files/01a139ad-2e03-718e-ac7f-875621a1e8e5', alt: 'i', title: null } }))],
    ['url ! italic', doc(p(link('https://x.dev/a', 'https://x.dev/a'), t('!'), t('b', ['italic'])))],
    ['url ) strike', doc(p(t('('), link('https://x.dev/a', 'https://x.dev/a'), t(')'), t('old', ['strike'])))],
    ['url : link', doc(p(link('https://x.dev/a', 'https://x.dev/a'), t(':'), link('b.dev', 'https://b.dev')))],
    ['url . then text with a space stays bare', doc(p(link('https://x.dev/a', 'https://x.dev/a'), t('. More '), t('b', ['bold'])))],
    ['table cells', tableWith(p(t('a|b '), t('code|', ['code']), { type: 'hardBreak' }, t('1. x')))],
  ] as [string, JSONContent][])('%s', (_name, json) => {
    const md = markdownManager().serialize(json);
    expect(normalize(parseAsEditor(md)), md).toEqual(normalize(withoutEmptyItems(json)));
  });
});
