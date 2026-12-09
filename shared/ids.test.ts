import { describe, expect, it } from 'vitest';
import { formatIssueId, isUuid, newId, parseIssueRef } from './ids';

describe('ids', () => {
  it('newId produces sortable UUIDv7 strings', () => {
    const a = newId();
    const b = newId();
    expect(isUuid(a)).toBe(true);
    expect(a < b).toBe(true);
  });

  it('formats unnumbered (optimistic) issues as KEY-? (FM-20)', () => {
    expect(formatIssueId('EVERDRIFT', 12)).toBe('EVERDRIFT-12');
    expect(formatIssueId('EVERDRIFT', null)).toBe('EVERDRIFT-?');
  });

  it('parses issue refs in id, lowercase, and branch-name form', () => {
    expect(parseIssueRef('EVERDRIFT-12')).toEqual({ key: 'EVERDRIFT', number: 12 });
    expect(parseIssueRef('everdrift-12')).toEqual({ key: 'EVERDRIFT', number: 12 });
    expect(parseIssueRef('everdrift-12-fix-drift-sync')).toEqual({ key: 'EVERDRIFT', number: 12 });
    expect(parseIssueRef('MAR-40')).toEqual({ key: 'MAR', number: 40 });
    expect(parseIssueRef('not an id')).toBeNull();
    expect(parseIssueRef('12-EVER')).toBeNull();
  });
});

import { branchName } from './ids';

describe('branchName', () => {
  it('slugifies the title and caps it at 40 characters without a trailing dash', () => {
    expect(branchName('EVERDRIFT', 12, 'Fix drift sync!')).toBe('everdrift-12-fix-drift-sync');
    expect(branchName('SLATE', 3, 'Naïve café — Ünïcode & emoji 🚀 support for every client everywhere')).toBe('slate-3-naive-cafe-unicode-emoji-support-for-eve');
    expect(branchName('SLATE', 4, '🚀🚀')).toBe('slate-4');
  });
});
