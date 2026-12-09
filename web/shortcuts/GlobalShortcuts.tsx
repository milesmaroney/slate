import { useNavigate } from '@tanstack/react-router';
import { firstActiveProject } from '../../shared/queries';
import { openPaletteAt } from '../palette/open';
import { useSync, useView } from '../sync/react';
import { useShortcut } from './useShortcut';

/** Workspace-wide navigation: `g` then a letter. Mounted once inside the sync provider. */
export function GlobalShortcuts() {
  const { workspace } = useSync();
  const navigate = useNavigate();
  const first = useView(firstActiveProject, []);
  const nav = { scope: 'global', group: 'Go to' } as const;

  useShortcut({ ...nav, keys: 'g s', label: 'Settings', run: () => void navigate({ to: '/w/$slug/settings', params: { slug: workspace.slug } }) }, [workspace.slug]);
  useShortcut(
    { ...nav, keys: 'g p', label: 'First project', run: () => { if (first) void navigate({ to: '/w/$slug/p/$key', params: { slug: workspace.slug, key: first.key } }); } },
    [workspace.slug],
  );
  // Inbox and My Issues are placeholder pages until 2d.
  useShortcut({ ...nav, keys: 'g i', label: 'Inbox', run: () => void navigate({ to: '/w/$slug/inbox', params: { slug: workspace.slug } }) }, [workspace.slug]);
  useShortcut({ ...nav, keys: 'g m', label: 'My Issues', run: () => void navigate({ to: '/w/$slug/my', params: { slug: workspace.slug } }) }, [workspace.slug]);
  // Saved views are many and named: the palette's view list, filtered as you type.
  useShortcut({ ...nav, keys: 'g v', label: 'Go to view', run: () => openPaletteAt('views') }, []);
  // $mod+K (Command palette) is registered by the palette itself, `c` (New issue) by NewIssueHost.
  return null;
}
