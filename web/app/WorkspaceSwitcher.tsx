import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useSync } from '../sync/react';
import { Menu } from '../ui/primitives';
import { Logo } from '../ui/screens';
import { NewWorkspaceDialog } from './NewWorkspaceDialog';
import { PlusIcon } from './icons';

/** The workspace's logo and name, which open a menu of every workspace this person belongs to and "New workspace". */
export function WorkspaceSwitcher({ onNavigate }: { onNavigate?(): void }) {
  const { workspace, me } = useSync();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <Menu.Root>
        <Menu.Trigger asChild>
          <button
            type="button"
            aria-label={workspace.name}
            className={`mb-3 flex h-8 w-full items-center gap-2.5 rounded-lg px-1.5 text-left outline-none transition-colors hover:bg-wash/[0.04] focus-visible:ring-2 focus-visible:ring-violet/60`}
          >
            <span className="shrink-0">
              <Logo size={24} />
            </span>
            <span className="truncate text-sm font-semibold tracking-tight text-fg">{workspace.name}</span>
            <span aria-hidden="true" className="ml-auto text-faint">
              ⌄
            </span>
          </button>
        </Menu.Trigger>
        <Menu.Content align="start" className="w-60 max-w-[calc(100vw-2rem)]">
          {me.workspaces.map((w) => (
            <Menu.Item key={w.id} asChild>
              <Link to="/w/$slug" params={{ slug: w.slug }} aria-current={w.slug === workspace.slug ? 'page' : undefined} onClick={onNavigate}>
                <span className="min-w-0 flex-1 truncate">{w.name}</span>
                {w.slug === workspace.slug && (
                  <span aria-hidden="true" className="text-violet">
                    ✓
                  </span>
                )}
              </Link>
            </Menu.Item>
          ))}
          <Menu.Separator />
          <Menu.Item onSelect={() => setCreating(true)}>
            <PlusIcon className="size-3.5" />
            New workspace
          </Menu.Item>
        </Menu.Content>
      </Menu.Root>
      {creating && <NewWorkspaceDialog onClose={() => setCreating(false)} />}
    </>
  );
}
