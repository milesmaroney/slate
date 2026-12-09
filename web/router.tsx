import type { GroupBy, Layout, OrderBy, ViewFilters } from '../shared/view-query';
import { filtersFromSearch } from '../shared/view-schema';
import { Outlet, createRootRoute, createRoute, createRouter, redirect } from '@tanstack/react-router';
import { fetchMe } from './api';
import { lastWorkspace } from './sync/last-workspace';
import { WorkspaceHome } from './app/WorkspaceHome';
import { WorkspaceLayout } from './app/WorkspaceLayout';
import { LoginPage } from './auth/LoginPage';
import { InvitePage } from './auth/InvitePage';
import { VerifyPage } from './auth/VerifyPage';
import { IssueDetail } from './issues/IssueDetail';
import { ProjectInsights } from './insights/ProjectInsights';
import { WorkspaceInsights } from './insights/WorkspaceInsights';
import { MilestonePage } from './milestones/MilestonePage';
import { MilestonesTab } from './milestones/MilestonesTab';
import { InboxPage } from './inbox/InboxPage';
import { MyIssuesPage } from './my/MyIssuesPage';
import { ProjectIssues, ProjectLayout } from './projects/ProjectIssues';
import { ProjectSettings } from './projects/ProjectSettings';
import { SettingsPage } from './settings/SettingsPage';
import { TrashPage } from './trash/TrashPage';
import { TooltipProvider } from './ui/primitives';
import { Toaster } from './ui/toast';
import { ViewPage } from './views/ViewPage';

export interface ProjectSearch {
  group?: GroupBy;
  order?: OrderBy;
  layout?: Layout;
  /** Show sub-issues: `hide` leaves out issues that have a parent. */
  sub?: 'show' | 'hide';
  /**
   * Filters, as JSON (TanStack's search serialisation), so Back and Forward restore them. On a project page an empty
   * set is no param at all. On a view page the param overrides the view's saved filters, so there `{}` means "none".
   */
  f?: ViewFilters;
}

/** My Issues: the tab (Assigned when absent) and the filter bar's filters, as on a project page. */
export interface MySearch {
  tab?: 'created';
  f?: ViewFilters;
}

/** Display options read from the URL; unknown values are dropped. */
const displaySearch = (s: Record<string, unknown>): Omit<ProjectSearch, 'f'> => ({
  group: (['status', 'priority', 'type', 'label', 'milestone', 'none'] as const).find((g) => g === s.group),
  order: (['manual', 'priority', 'updated', 'created'] as const).find((o) => o === s.order),
  layout: (['list', 'board'] as const).find((l) => l === s.layout),
  sub: (['show', 'hide'] as const).find((v) => v === s.sub),
});

const rootRoute = createRootRoute({
  component: () => (
    <TooltipProvider>
      <Outlet />
      <Toaster />
    </TooltipProvider>
  ),
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: async () => {
    const me = await fetchMe().catch(() => null); // offline, the remembered account opens its cached workspace
    const target = me?.workspaces.find((w) => w.slug === lastWorkspace()) ?? me?.workspaces[0];
    if (!target) throw redirect({ to: '/login' });
    throw redirect({ to: '/w/$slug', params: { slug: target.slug } });
  },
});

const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: '/login', component: LoginPage });
const verifyRoute = createRoute({ getParentRoute: () => rootRoute, path: '/verify', component: VerifyPage });
const inviteRoute = createRoute({ getParentRoute: () => rootRoute, path: '/invite', component: InvitePage });
const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: '/w/$slug', component: WorkspaceLayout });
const workspaceIndexRoute = createRoute({ getParentRoute: () => workspaceRoute, path: '/', component: WorkspaceHome });
// The project is a layout: its header and tabs over the tab in view. The issues stay at `p/$key`.
const projectRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'p/$key',
  component: ProjectLayout,
  // Display options live in the URL so a view can be shared and survives reload; unknown values are dropped. The
  // Issues tab and milestone pages both read them.
  validateSearch: (s: Record<string, unknown>): ProjectSearch => {
    const f = filtersFromSearch(s.f);
    return { ...displaySearch(s), f: f && Object.keys(f).length > 0 ? f : undefined };
  },
});
const projectIssuesRoute = createRoute({ getParentRoute: () => projectRoute, path: '/', component: ProjectIssues });
const milestonesRoute = createRoute({ getParentRoute: () => projectRoute, path: 'milestones', component: MilestonesTab });
const milestoneRoute = createRoute({ getParentRoute: () => projectRoute, path: 'm/$milestoneId', component: MilestonePage });
// Insights: the cumulative-flow range is `?range=90`; 30 days, the default, is no param.
const projectInsightsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'insights',
  component: ProjectInsights,
  validateSearch: (s: Record<string, unknown>): { range?: 90 } => (Number(s.range) === 90 ? { range: 90 } : {}),
});
const projectSettingsRoute = createRoute({ getParentRoute: () => projectRoute, path: 'settings', component: ProjectSettings });
const issueRoute = createRoute({ getParentRoute: () => workspaceRoute, path: 'i/$ref', component: IssueDetail });
// A saved view. Search params override what it saved until Update view (or Save as new) stores them.
const viewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'v/$viewId',
  component: ViewPage,
  validateSearch: (s: Record<string, unknown>): ProjectSearch => ({ ...displaySearch(s), f: filtersFromSearch(s.f) }),
});

const settingsRoute = createRoute({ getParentRoute: () => workspaceRoute, path: 'settings', component: SettingsPage });
const inboxRoute = createRoute({ getParentRoute: () => workspaceRoute, path: 'inbox', component: InboxPage });
const myIssuesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'my',
  component: MyIssuesPage,
  validateSearch: (s: Record<string, unknown>): MySearch => {
    const f = filtersFromSearch(s.f);
    return { tab: s.tab === 'created' ? 'created' : undefined, f: f && Object.keys(f).length > 0 ? f : undefined };
  },
});
const trashRoute = createRoute({ getParentRoute: () => workspaceRoute, path: 'trash', component: TrashPage });
const insightsRoute = createRoute({ getParentRoute: () => workspaceRoute, path: 'insights', component: WorkspaceInsights });

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  verifyRoute,
  inviteRoute,
  workspaceRoute.addChildren([
    workspaceIndexRoute,
    projectRoute.addChildren([projectIssuesRoute, milestonesRoute, milestoneRoute, projectInsightsRoute, projectSettingsRoute]),
    issueRoute,
    viewRoute,
    settingsRoute,
    inboxRoute,
    myIssuesRoute,
    insightsRoute,
    trashRoute,
  ]),
]);

export const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
