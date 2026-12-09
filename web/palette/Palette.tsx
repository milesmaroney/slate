import * as RD from '@radix-ui/react-dialog';
import { useNavigate } from '@tanstack/react-router';
import { Command } from 'cmdk';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { issueRef } from '../../shared/queries';
import { markAllRead } from '../inbox/unread';
import { useInbox, useUnreadCount } from '../inbox/useInbox';
import { openNewIssue } from '../issues/newIssue';
import { openMilestoneDialog } from '../milestones/MilestoneDialog';
import { NewWorkspaceDialog } from '../app/NewWorkspaceDialog';
import { NewProjectDialog } from '../projects/NewProjectDialog';
import { shortcutFor } from '../shortcuts/registry';
import { usePopupGuard, useShortcut } from '../shortcuts/useShortcut';
import { canAdmin, useRole } from '../app/useRole';
import { useSync, useView } from '../sync/react';
import { Kbd } from '../ui/primitives';
import { PAGE_TITLES, issueSubject, matches, pageCommands, rootCommands, type PageId, type PaletteCommand, type PaletteEnv } from './commands';
import { usePaletteContext } from './context';
import { openPalette, setPaletteOpen, takeStartPage, usePaletteOpen } from './open';

const PLACES = { inbox: '/w/$slug/inbox', my: '/w/$slug/my', insights: '/w/$slug/insights', trash: '/w/$slug/trash', settings: '/w/$slug/settings' } as const;

const rowClass =
  'flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted data-[selected=true]:bg-wash/[0.07] data-[selected=true]:text-fg';
const groupClass =
  '[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-faint [&_[cmdk-group-heading]]:uppercase';

/**
 * The command palette ($mod+K): search issues, go anywhere, create, act on the issues in context, change the view.
 * Mounted once per workspace. New project opens from here too, so the palette owns that dialog.
 */
export function Palette() {
  const open = usePaletteOpen();
  const [creatingProject, setCreatingProject] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  // The palette belongs to the workspace: leaving it (sign-out, another workspace) must not leave it open for the next.
  useEffect(() => () => setPaletteOpen(false), []);
  // Runs once the palette has closed and focus is back where it was, so a dialog opened next restores focus there.
  const pending = useRef<(() => void) | null>(null);
  useShortcut({ keys: '$mod+KeyK', scope: 'global', group: 'General', label: 'Command palette', allowInInputs: true, run: openPalette }, []);

  const close = (then?: () => void) => {
    pending.current = then ?? null;
    setPaletteOpen(false);
  };
  const closed = () => {
    const run = pending.current;
    pending.current = null;
    run?.();
  };
  return (
    <>
      {open && <PaletteDialog onClose={close} onClosed={closed} onNewProject={() => setCreatingProject(true)} onNewWorkspace={() => setCreatingWorkspace(true)} />}
      {creatingWorkspace && <NewWorkspaceDialog onClose={() => setCreatingWorkspace(false)} />}
      {creatingProject && <NewProjectDialog onClose={() => setCreatingProject(false)} />}
    </>
  );
}

function PaletteDialog({ onClose, onClosed, onNewProject, onNewWorkspace }: { onClose(then?: () => void): void; onClosed(): void; onNewProject(): void; onNewWorkspace(): void }) {
  const { client, me, workspace, replica } = useSync();
  const role = useRole();
  const navigate = useNavigate();
  const ctx = usePaletteContext();
  const { items: inboxItems } = useInbox();
  const unread = useUnreadCount();
  const [pages, setPages] = useState<PageId[]>(() => {
    const start = takeStartPage();
    return start ? [start] : [];
  });
  const [query, setQuery] = useState('');
  const [active, setActive] = useState('');
  const page = pages.at(-1);
  usePopupGuard(true);

  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);

  const { commands, subject } = useView(
    (s) => {
      const env: PaletteEnv = {
        s,
        ctx,
        client,
        meId: me.user.id,
        slug: workspace.slug,
        openIssue: (project, issue) => void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: issueRef(project, issue) } }),
        openProject: (key) => void navigate({ to: '/w/$slug/p/$key', params: { slug: workspace.slug, key } }),
        openMilestones: (key) => void navigate({ to: '/w/$slug/p/$key/milestones', params: { slug: workspace.slug, key } }),
        openInsights: (key) => void navigate({ to: '/w/$slug/p/$key/insights', params: { slug: workspace.slug, key } }),
        openView: (viewId) => void navigate({ to: '/w/$slug/v/$viewId', params: { slug: workspace.slug, viewId } }),
        go: (place) => void navigate({ to: PLACES[place], params: { slug: workspace.slug } }),
        newIssue: openNewIssue,
        newProject: canAdmin(role) ? onNewProject : undefined,
        admin: canAdmin(role),
        workspaces: {
          list: me.workspaces,
          open: (slug) => void navigate({ to: '/w/$slug', params: { slug } }),
          create: onNewWorkspace,
        },
        newMilestone: (projectId) => openMilestoneDialog({ projectId }),
        inbox: { unread, markAllRead: () => void markAllRead(client, replica.view, me.user.id, inboxItems) },
      };
      const subjectText = issueSubject(env);
      return {
        commands: page ? pageCommands(env, page, query) : rootCommands(env, query),
        subject: subjectText && subjectText !== 'Issue' ? subjectText : null,
      };
    },
    [ctx, page, query, me.user.id, me.workspaces, workspace.slug, inboxItems, unread],
  );
  const visible = commands.filter((c) => matches(c, query));
  const groups = [...new Set(visible.map((c) => c.group ?? ''))];
  const valueOf = (c: PaletteCommand) => c.id.toLowerCase();
  const activeValue = visible.some((c) => valueOf(c) === active) ? active : visible[0] ? valueOf(visible[0]) : '';

  const pushPage = (p: PageId) => {
    setPages((ps) => [...ps, p]);
    setQuery('');
    setActive('');
  };
  const popPage = () => {
    setPages((ps) => ps.slice(0, -1));
    setQuery('');
    setActive('');
  };

  const select = (c: PaletteCommand) => {
    if (c.page) return pushPage(c.page);
    if (c.keepOpen) {
      c.run?.();
      setQuery('');
      return;
    }
    if (c.afterClose) return onClose(c.run);
    onClose();
    c.run?.();
  };

  return (
    <RD.Root open onOpenChange={(o) => !o && onClose()}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" />
        <RD.Content
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            // Escape steps back out of a page first, then closes.
            if (pages.length > 0) {
              e.preventDefault();
              popPage();
            }
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (opener.current?.isConnected) opener.current.focus();
            onClosed();
          }}
          className="popover fixed top-[12vh] left-1/2 z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 overflow-hidden p-0 animate-pop-in"
        >
          <RD.Title className="sr-only">Command palette</RD.Title>
          <Command label="Command palette" shouldFilter={false} loop value={activeValue} onValueChange={setActive} className="flex max-h-[min(28rem,70vh)] flex-col">
            {page && (
              <div className="flex items-center gap-1.5 px-3 pt-2.5 text-xs text-faint">
                {subject && <span className="rounded-md border border-line px-1.5 py-0.5">{subject}</span>}
                <span className="rounded-md border border-line px-1.5 py-0.5 text-muted">{PAGE_TITLES[page]}</span>
              </div>
            )}
            <Command.Input
              value={query}
              onValueChange={(q) => {
                setQuery(q);
                setActive('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Backspace' && query === '' && pages.length > 0) {
                  e.preventDefault();
                  popPage();
                }
              }}
              placeholder={page ? `${PAGE_TITLES[page]}…` : 'Type a command or search issues…'}
              className="w-full border-b border-line bg-transparent px-4 py-3 text-base text-fg outline-none placeholder:text-faint md:text-sm"
            />
            {/* A click on a row must not move focus off the input: Backspace and typing keep working on the next page. */}
            <Command.List className="overflow-y-auto p-1.5" onMouseDown={(e) => e.preventDefault()}>
              <Command.Empty className="px-3 py-2 text-sm text-faint">No matches.</Command.Empty>
              {groups.map((g) => (
                <Command.Group key={g} heading={g || undefined} className={groupClass}>
                  {visible
                    .filter((c) => (c.group ?? '') === g)
                    .map((c) => (
                      <Row key={c.id} command={c} value={valueOf(c)} onSelect={() => select(c)} />
                    ))}
                </Command.Group>
              ))}
            </Command.List>
          </Command>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

function Row({ command: c, value, onSelect }: { command: PaletteCommand; value: string; onSelect(): void }) {
  const keys = c.shortcut ? shortcutFor(c.shortcut) : undefined;
  return (
    <Command.Item value={value} onSelect={onSelect} disabled={c.disabled} className={`${rowClass} data-[disabled=true]:text-faint`}>
      <span className="grid size-4 shrink-0 place-items-center">{c.icon}</span>
      <span className="min-w-0 flex-1 truncate">{c.label}</span>
      {c.hint && <span className="font-mono text-xs text-faint">{c.hint}</span>}
      {c.selected && (
        <span role="img" aria-label="selected" className="text-violet">
          ✓
        </span>
      )}
      {keys && (
        <span aria-hidden="true" className="ml-2 flex">
          <Kbd keys={keys} />
        </span>
      )}
    </Command.Item>
  );
}
