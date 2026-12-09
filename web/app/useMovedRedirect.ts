import { useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useSync } from '../sync/react';

/**
 * For a project or issue page whose key isn't in this workspace: asks whether a project with `key` moved out (FM-118,
 * FM-119). When the viewer is a member of where it went, the page is replaced by the same path there; otherwise the
 * answer is `moved` ("This project moved to another workspace."). `missing` (nothing moved, offline, no key) keeps
 * the page's own not-found copy; `checking` shows nothing meanwhile, so that copy doesn't flash before a redirect.
 */
export function useMovedRedirect(key: string | null): 'checking' | 'moved' | 'missing' {
  const { workspace } = useSync();
  const navigate = useNavigate();
  const location = useLocation();
  const here = useRef(location);
  here.current = location;
  const [state, setState] = useState<'checking' | 'moved' | 'missing'>(key ? 'checking' : 'missing');

  useEffect(() => {
    if (!key) {
      setState('missing');
      return;
    }
    let current = true;
    setState('checking');
    api<{ slug?: string; moved?: boolean }>(`/api/w/${encodeURIComponent(workspace.slug)}/moved?key=${encodeURIComponent(key)}`).then(
      (r) => {
        if (!current) return;
        if (!r.slug) {
          setState('moved');
          return;
        }
        const { pathname, searchStr, hash } = here.current;
        const path = pathname.replace(/^\/w\/[^/]+/, `/w/${encodeURIComponent(r.slug)}`);
        void navigate({ href: `${path}${searchStr}${hash ? `#${hash}` : ''}`, replace: true });
      },
      () => current && setState('missing'),
    );
    return () => {
      current = false;
    };
  }, [key, workspace.slug, navigate]);

  return state;
}
