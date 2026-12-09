import { Link, Outlet, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ApiError, fetchMeStatus, type Me } from '../api';
import { SyncClient } from '../sync/client';
import { isDeleting } from '../sync/deleting';
import { rememberWorkspace } from '../sync/last-workspace';
import { openPersist } from '../sync/persist';
import { clearSignOutPending, signOutPendingFor } from '../sync/signout-intent';
import { seesEverything } from '../../shared/access';
import { remoteToasts } from '../sync/remote-toasts';
import { InboxProvider } from '../inbox/useInbox';
import { ActivityProvider } from '../insights/activity-store';
import { HistoryProvider } from '../insights/history-store';
import { AttachLinkHost } from '../issues/Attachments';
import { MoveIssueHost } from '../issues/MoveIssueDialog';
import { NewIssueHost } from '../issues/NewIssueDialog';
import { IssuePickerHost } from '../issues/pickers/IssuePicker';
import { PickerHost } from '../issues/pickers/PickerHost';
import { MilestoneDialogHost } from '../milestones/MilestoneDialog';
import { Palette } from '../palette/Palette';
import { GlobalShortcuts } from '../shortcuts/GlobalShortcuts';
import { ShortcutSheet } from '../shortcuts/ShortcutSheet';
import { startShortcuts } from '../shortcuts/registry';
import { SyncProvider, type SyncContextValue } from '../sync/react';
import { Replica } from '../sync/replica';
import { ghostButtonClass } from '../ui/classes';
import { FullScreen } from '../ui/screens';
import { messageOf, toast } from '../ui/toast';
import { WorkspaceNav } from './Sidebar';

export function WorkspaceLayout() {
  const { slug } = useParams({ from: '/w/$slug' });
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const [state, setState] = useState<SyncContextValue | { error: string } | null>(null);

  useEffect(() => {
    let client: SyncClient | null = null;
    let cancelled = false;
    setState(null);
    (async () => {
      try {
        const { me, online } = await fetchMeStatus();
        if (cancelled) return;
        const workspace = me.workspaces.find((w) => w.slug === slug);
        if (!workspace) throw new ApiError(404, 'not_found', 'Workspace not found.');
        // FM-116: cached data for a workspace the person is no longer in goes now. Offline, a remembered /api/me proves nothing.
        const replica = new Replica({ kind: 'user', id: me.user.id, name: me.user.name });
        replica.seesAll = seesEverything(workspace.role); // wording only: a missing issue reads as deleted, not hidden
        replica.onRemote = remoteToasts(replica);
        const persist = await openPersist(me.user.id);
        if (cancelled) return;
        if (online) void persist?.pruneWorkspaces(me.workspaces.map((w) => w.id)).catch((e) => console.warn('Slate: could not prune old workspaces.', e));
        let currentName = workspace.name; // the toast on losing access names the workspace as it is now
        client = new SyncClient({
          slug,
          workspaceId: workspace.id,
          userId: me.user.id,
          replica,
          persist,
          onRejected: toast,
          onSignedOut: () => void navigateRef.current({ to: '/login' }),
          onRemoved: () => {
            if (cancelled) return;
            if (!isDeleting(workspace.id)) toast(`You no longer have access to ${currentName}.`);
            void navigateRef.current({ to: '/' });
          },
          onAccessReset: async () => void (await persist?.dropInsights(workspace.id)),
          onWorkspace: (info) => {
            if (cancelled) return;
            currentName = info.name;
            const rename = <T extends { id: string; name: string }>(w: T): T => (w.id === info.id ? { ...w, name: info.name } : w);
            setState((cur) => (cur && !('error' in cur) ? { ...cur, workspace: rename(cur.workspace), me: { ...cur.me, workspaces: cur.me.workspaces.map(rename) } } : cur));
          },
          onStaleBundle: (reload) => toast('Slate was updated — reload to finish.', { key: 'stale-bundle', persistent: true, action: { label: 'Reload', run: reload } }),
        });
        await client.start();
        if (cancelled) {
          client.dispose();
          return;
        }
        const live = client;
        let actorName = me.user.name;
        const updateUser = (user: Me['user']) => {
          // Only a new name needs the actor changed and a fresh socket (the server reads the name at connect).
          if (user.name !== actorName) {
            actorName = user.name;
            replica.renameActor(user.name);
            live.reconnect();
          }
          setState((s) => (s && !('error' in s) ? { ...s, me: { ...s.me, user } } : s));
        };
        rememberWorkspace(slug);
        setState({ client, replica, me, workspace, updateUser });
      } catch (e) {
        client?.dispose();
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 401) {
          await wipeAfterPendingSignOut();
          if (!cancelled) void navigateRef.current({ to: '/login' });
        } else setState({ error: messageOf(e) });
      }
    })();
    return () => {
      cancelled = true;
      client?.dispose();
    };
  }, [slug]);

  // One keydown listener for the whole workspace; bindings register themselves through useShortcut.
  useEffect(() => startShortcuts(window), []);

  // A slug change shows the previous workspace's state for one render, before the effect clears it: never render its
  // routes under the new slug (WorkspaceHome would forward to the old workspace's first project).
  if (!state || (!('error' in state) && state.workspace.slug !== slug)) return <FullScreen>Loading your workspace…</FullScreen>;
  if ('error' in state)
    return (
      <FullScreen>
        <div className="text-center">
          <p role="alert" className="mb-5 text-rose">
            {state.error}
          </p>
          <div className="flex justify-center gap-2">
            <button type="button" className={ghostButtonClass} onClick={() => location.reload()}>
              Try again
            </button>
            <Link to="/login" className={ghostButtonClass}>
              Back to sign in
            </Link>
          </div>
        </div>
      </FullScreen>
    );
  return (
    <SyncProvider value={state}>
      <InboxProvider>
        <HistoryProvider>
          <ActivityProvider>
            <GlobalShortcuts />
            <ShortcutSheet />
            <PickerHost />
            <IssuePickerHost />
            <NewIssueHost />
            <MoveIssueHost />
            <AttachLinkHost />
            <MilestoneDialogHost />
            <Palette />
            <div className="flex h-full flex-col md:flex-row">
              <WorkspaceNav />
              <main className="min-w-0 flex-1 overflow-auto">
                <Outlet />
              </main>
            </div>
          </ActivityProvider>
        </HistoryProvider>
      </InboxProvider>
    </SyncProvider>
  );
}

/**
 * FM-105: the session is ended (401 at boot) and someone asked to sign out on this device without learning whether it
 * worked. It did: delete that user's local data as an explicit Sign out would, then forget the mark.
 */
async function wipeAfterPendingSignOut(): Promise<void> {
  const userId = signOutPendingFor();
  if (!userId) return;
  try {
    await (await openPersist(userId))?.destroy();
  } catch (e) {
    console.warn('Slate: could not delete the stored workspace data.', e);
  }
  clearSignOutPending();
}
