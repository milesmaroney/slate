import { describe, expect, it } from 'vitest';
import { defaultLinkTitle, inferLinkKind } from './links';

describe('inferLinkKind', () => {
  it('reads GitHub pull request and commit urls', () => {
    expect(inferLinkKind('https://github.com/miles/slate/pull/12')).toBe('pull_request');
    expect(inferLinkKind('https://github.com/miles/slate/pull/12/files#diff-1')).toBe('pull_request');
    expect(inferLinkKind('https://www.github.com/miles/slate/pull/12?x=1')).toBe('pull_request');
    expect(inferLinkKind('https://github.com/miles/slate/commit/0a1b2c3d4e5f')).toBe('commit');
  });

  it('treats everything else as a plain link', () => {
    expect(inferLinkKind('https://github.com/miles/slate')).toBe('link');
    expect(inferLinkKind('https://github.com/miles/slate/pull/abc')).toBe('link');
    expect(inferLinkKind('https://github.com/miles/slate/pulls')).toBe('link');
    expect(inferLinkKind('https://example.com/miles/slate/pull/12')).toBe('link');
    expect(inferLinkKind('https://notgithub.com/miles/slate/pull/12')).toBe('link');
    expect(inferLinkKind('not a url')).toBe('link');
  });
});

describe('defaultLinkTitle', () => {
  it('is the host plus the path, without query, fragment, or trailing slash', () => {
    expect(defaultLinkTitle('https://github.com/miles/slate/pull/12?x=1#top')).toBe('github.com/miles/slate/pull/12');
    expect(defaultLinkTitle('https://example.com/')).toBe('example.com');
    expect(defaultLinkTitle('https://example.com/docs/')).toBe('example.com/docs');
  });

  it('falls back to the text it was given when it is not a url, and stays within 200 characters', () => {
    expect(defaultLinkTitle('  not a url ')).toBe('not a url');
    expect(defaultLinkTitle(`https://example.com/${'a'.repeat(300)}`)).toHaveLength(200);
  });
});
