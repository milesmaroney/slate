/** Only same-origin absolute paths survive: no scheme, no protocol-relative `//host`, no `/\host`, no control characters. */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(next)) return null;
  return next;
}
