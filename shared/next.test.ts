import { describe, expect, it } from 'vitest';
import { safeNext } from './next';

describe('safeNext (review focus 5)', () => {
  it('keeps same-origin paths and drops everything that could leave the site', () => {
    expect(safeNext('/authorize?client_id=a&state=b')).toBe('/authorize?client_id=a&state=b');
    for (const bad of ['//evil.test', 'https://evil.test', '/\\evil.test', 'javascript:alert(1)', '', null, undefined, '/\n/evil.test', 'evil.test']) {
      expect(safeNext(bad)).toBeNull();
    }
  });
});
