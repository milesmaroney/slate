import type { AttachmentKind } from './schema';

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const MAX_TITLE = 200;

function parse(url: string): URL | null {
  try {
    return new URL(url.trim());
  } catch {
    return null;
  }
}

/** A GitHub pull request or commit url is that kind of attachment; anything else is a plain link. */
export function inferLinkKind(url: string): Extract<AttachmentKind, 'pull_request' | 'commit' | 'link'> {
  const parsed = parse(url);
  if (!parsed || !GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) return 'link';
  const [, , , kind, ref] = parsed.pathname.split('/');
  if (kind === 'pull' && /^\d+$/.test(ref ?? '')) return 'pull_request';
  if (kind === 'commit' && /^[0-9a-f]{7,64}$/i.test(ref ?? '')) return 'commit';
  return 'link';
}

/** The title an attachment gets when none is given: the host plus the path, no query, fragment, or trailing slash. */
export function defaultLinkTitle(url: string): string {
  const parsed = parse(url);
  const title = parsed ? `${parsed.host}${parsed.pathname.replace(/\/+$/, '')}` : url.trim();
  return title.slice(0, MAX_TITLE);
}
