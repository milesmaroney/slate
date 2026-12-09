import { describe, expect, it } from 'vitest';
import { safeHref, slateFileSrc } from './urls';

const ORIGIN = 'https://slate.example.com';
const UUID = '01a139ad-2e03-718e-ac7f-875621a1e8e5';
const FILE = `/api/w/miles/files/${UUID}`;

/** A rendered href must never leave for another origin unless it is an absolute http(s)/mailto link, and never run script. */
function assertHarmlessHref(out: string | null) {
  if (out === null) return;
  const resolved = new URL(out, ORIGIN);
  if (out.startsWith('/')) {
    expect(out.startsWith('//')).toBe(false);
    expect(out).not.toMatch(/[\\\s]/);
    expect(resolved.origin).toBe(ORIGIN);
  } else expect(['http:', 'https:', 'mailto:']).toContain(resolved.protocol);
}

describe('safeHref (FM-42)', () => {
  it.each([
    ['https://example.com/a?b=1#c', 'https://example.com/a?b=1#c'],
    ['http://example.com', 'http://example.com/'],
    ['  https://example.com/x  ', 'https://example.com/x'],
    ['mailto:miles@example.com', 'mailto:miles@example.com'],
    ['/w/miles/i/SLATE-12', '/w/miles/i/SLATE-12'],
    ['/w/miles/i/SLATE-12?tab=activity#c1', '/w/miles/i/SLATE-12?tab=activity#c1'],
    ['/w/miles/../miles/i/SLATE-1', '/w/miles/i/SLATE-1'],
    [`${ORIGIN}/w/miles`, `${ORIGIN}/w/miles`],
  ])('allows %j as %j', (raw, out) => {
    expect(safeHref(raw, ORIGIN)).toBe(out);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'javascript\t:alert(1)',
    '\u0001javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:text/html;base64,PHNjcmlwdD4=',
    'file:///etc/passwd',
    'ftp://example.com/x',
    '//evil.com',
    '  //evil.com',
    '/\\evil.com',
    '\\/\\/evil.com',
    '\\\\evil.com',
    '/\tevil.com',
    '/\t/evil.com',
    '/ /evil.com',
    '/\n/evil.com',
    '/\u00a0/evil.com',
    '/\u2028/evil.com',
    '',
    '   ',
  ])('refuses %j', (raw) => {
    expect(safeHref(raw, ORIGIN)).toBeNull();
  });

  it.each([
    '/%5Cevil.com',
    '/%2F%2Fevil.com',
    'javascript&colon;alert(1)',
    'javascript&#58;alert(1)',
    '&#106;avascript:alert(1)',
    'evil.com',
    '?x=1',
    '#top',
    '/..//evil.com',
    '/./%2e%2e//evil.com',
  ])('anything %j becomes is harmless', (raw) => {
    assertHarmlessHref(safeHref(raw, ORIGIN));
  });

  it('refuses null and undefined', () => {
    expect(safeHref(null, ORIGIN)).toBeNull();
    expect(safeHref(undefined, ORIGIN)).toBeNull();
  });
});

describe('slateFileSrc (FM-43)', () => {
  it.each([
    [FILE, FILE],
    [`${ORIGIN}${FILE}`, FILE],
    [`//slate.example.com${FILE}`, FILE],
    // Dot segments resolve before the check, and the resolved path is what renders.
    [`${FILE}/../${UUID}`, FILE],
    [`/api/w/miles/files/x/../${UUID}`, FILE],
  ])('allows %j as %j', (raw, out) => {
    expect(slateFileSrc(raw, ORIGIN)).toBe(out);
  });

  it.each([
    'https://example.com/p.png',
    `https://example.com${FILE}`,
    `//example.com${FILE}`,
    `http://slate.example.com${FILE}`,
    'data:image/png;base64,iVBORw0KGgo=',
    'javascript:alert(1)',
    `${FILE}/..`,
    `${FILE}?x=1`,
    `${FILE}#frag`,
    `${FILE}?`,
    `/api/w/miles/files/${UUID}%2f..`,
    `/api/w/miles%2Ffiles/${UUID}`,
    `/api/w/miles/files%5C${UUID}`,
    `/api/w/miles/files/%2e%2e/${UUID}`,
    `/api/w/miles/files\\${UUID}`,
    `\\api\\w\\miles\\files\\${UUID}`,
    `/api/w/miles/files/ ${UUID}`,
    `/api/w/miles/files/\t${UUID}`,
    ` ${FILE}`,
    `${FILE}\n`,
    `/api/w/miles/files/${UUID.toUpperCase()}`,
    `/api/w/miles/files/${UUID}x`,
    `/api/w//files/${UUID}`,
    '/api/w/miles/files/',
    `/API/w/miles/files/${UUID}`,
    '',
  ])('refuses %j', (raw) => {
    expect(slateFileSrc(raw, ORIGIN)).toBeNull();
  });

  it('refuses null and undefined', () => {
    expect(slateFileSrc(null, ORIGIN)).toBeNull();
    expect(slateFileSrc(undefined, ORIGIN)).toBeNull();
  });
});
