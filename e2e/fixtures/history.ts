import { expect, type Page } from '@playwright/test';
import { DEFAULT_STATUSES } from '../../shared/defaults';
import { newId } from '../../shared/ids';
import { mondayOf } from './weeks';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Local noon `n` days ago (n may be negative: the future). */
export const daysAgo = (n: number): number => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  return d.getTime() - n * DAY;
};
/** YYYY-MM-DD of the local day `n` days ago. */
export const dayKey = (n: number): string => {
  const d = new Date(daysAgo(n));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

type Step = { at: number; actor?: 'user' | 'agent' | 'github'; mutation: { name: string; args: unknown } };

export async function mutateAt(page: Page, slug: string, steps: Step[]): Promise<void> {
  // Send in order, at most 500 per request (the route's cap); steps must be chronological per issue (spec §2.2).
  for (let i = 0; i < steps.length; i += 500) {
    const chunk = steps.slice(i, i + 500);
    const out = await page.evaluate(
      async ({ slug, steps }) => {
        const res = await fetch('/api/dev/mutate-at', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, steps }) });
        return { status: res.status, body: await res.json() };
      },
      { slug, steps: chunk },
    );
    const failed = (out.body.results as { ok: boolean; message?: string }[]).find((r) => !r.ok);
    if (out.status !== 200 || failed || out.body.results.length !== chunk.length) throw new Error(`mutate-at failed: ${JSON.stringify(out)}`);
  }
}

export interface OrbitFixture {
  orbit: { id: string; statusIds: string[] };
  quiet: { id: string; statusIds: string[] };
  beta: string;
  gamma: string;
  someday: string;
  /** Beta's open issue ids today (8). */
  betaOpen: string[];
  /** The Beta issue the agent removed 10 days ago. */
  removed: string;
  /** The workspace's default issue type ids, by name. */
  types: Record<TypeName, string>;
  /** Gamma task 5: open, blocked by Gamma task 4 (open) since 5 days ago. Orbit's only blocked issue. */
  blocked: string;
}

const TYPE_NAMES = ['Feature', 'Bug', 'Task', 'Chore'] as const;
type TypeName = (typeof TYPE_NAMES)[number];

/**
 * Orbit (Beta, Gamma) and Quiet (Someday) over the last 70 days. Beyond the milestones' history, the issues carry types,
 * priorities and start times for the Insights tab. Today Orbit has 24 open issues (Feature 7, Bug 7, Task 10; Urgent 4,
 * High 4, Medium 4, Low 5, No priority 7) and 25 completed in the last 12 weeks, 3 of them never started. One open
 * Bug (Gamma task 2) is a sub-issue of Gamma task 3.
 *
 * For workspace Insights: Orbit is created before Quiet (sidebar order Orbit, Quiet). Gamma task 4 blocks Gamma task 5
 * (both open), so Orbit has 1 blocked issue. An agent comments on Gamma issues 4 times a day at local noon on days 2–6
 * ago (one on Gamma task 3 each day), so automation leads those days: the most people changes on any of them is 3, on
 * day 6 (Beta task 21 done, Beta tasks 22 and 23 started). Comments and relations add no issue history, so the 4a and
 * 4b numbers are unchanged. Activity per local day (people + automation; counter rows don't count):
 *   Orbit, days 13…0 ago: 2, 1, 1, 0+1, 1, 1, 1, 3+4, 2+4, 1+4, 2+4, 0+4, 1, 0 (37 in 14 days).
 *   Quiet: 1 on day 2 (Someday task 1 done) in the last 14 days.
 */
export async function seedOrbit(page: Page, slug: string): Promise<OrbitFixture> {
  const snap = (await page.evaluate(async (slug) => (await fetch(`/api/w/${slug}/snapshot`)).json(), slug)) as { rows: { issueTypes: { id: string; name: string }[] } };
  const types = Object.fromEntries(
    TYPE_NAMES.map((name) => {
      const id = snap.rows.issueTypes.find((t) => t.name === name)?.id;
      if (!id) throw new Error(`seedOrbit: no ${name} type in the workspace`);
      return [name, id];
    }),
  ) as Record<TypeName, string>;
  const steps: Step[] = [];
  const project = (name: string, key: string, at: number) => {
    const id = newId();
    const statusIds = DEFAULT_STATUSES.map(() => newId());
    steps.push({ at, mutation: { name: 'project.create', args: { id, name, key, statusIds } } });
    return { id, statusIds };
  };
  const [, , IN_PROGRESS, , DONE] = [0, 1, 2, 3, 4];
  const orbit = project('Orbit', 'ORBIT', daysAgo(70));
  // An hour later, so Orbit sorts first however the steps are ordered.
  const quiet = project('Quiet', 'QUIET', daysAgo(70) + HOUR);
  const milestone = (projectId: string, name: string, at: number, startDate: string | null, targetDate: string | null) => {
    const id = newId();
    steps.push({ at, mutation: { name: 'milestone.create', args: { id, projectId, name, startDate, targetDate } } });
    return id;
  };
  const beta = milestone(orbit.id, 'Beta', daysAgo(41), dayKey(40), dayKey(-45));
  const gamma = milestone(orbit.id, 'Gamma', daysAgo(21), dayKey(20), dayKey(-5));
  const someday = milestone(quiet.id, 'Someday', daysAgo(31), null, null);

  type Issue = { id: string; createdAt: number; events: Step[] };
  const issues: Issue[] = [];
  const issue = (projectId: string, milestoneId: string | null, at: number, title: string, opts: { estimate?: number | null; type: TypeName; priority?: number }): Issue => {
    const id = newId();
    const args = { id, projectId, title, milestoneId, estimate: opts.estimate ?? null, typeId: types[opts.type], priority: opts.priority ?? 0 };
    const i: Issue = { id, createdAt: at, events: [{ at, mutation: { name: 'issue.create', args } }] };
    issues.push(i);
    return i;
  };
  /** Done at `at`, started `leadDays` before (never before an hour after creation), or straight from Todo with no lead. */
  const complete = (i: Issue, statusIds: string[], at: number, leadDays: number | null) => {
    if (leadDays !== null) {
      const started = Math.max(at - leadDays * DAY, i.createdAt + HOUR);
      i.events.push({ at: started, mutation: { name: 'issue.update', args: { id: i.id, statusId: statusIds[IN_PROGRESS] } } });
    }
    i.events.push({ at, mutation: { name: 'issue.update', args: { id: i.id, statusId: statusIds[DONE] } } });
  };
  const cycled = (n: number): TypeName => (['Feature', 'Bug', 'Task'] as const)[n % 3];

  // Every fourth Beta task has no estimate; the rest are 2 points. Task n + 1 starts 1 + n % 5 days before it is done,
  // except n = 7, 15, 23, which go straight from Todo to Done.
  const betaIssues = Array.from({ length: 30 }, (_, n) =>
    issue(orbit.id, beta, daysAgo(40), `Beta task ${n + 1}`, { estimate: n % 4 === 0 ? null : 2, type: cycled(n), priority: n % 5 }),
  );
  betaIssues.slice(0, 24).forEach((i, n) => complete(i, orbit.statusIds, daysAgo(Math.max(1, Math.round(38 - n * 1.6))), n % 8 === 7 ? null : 1 + (n % 5)));
  const added = Array.from({ length: 3 }, (_, n) => issue(orbit.id, null, daysAgo(16), `Late addition ${n + 1}`, { estimate: 1, type: 'Task' }));
  for (const i of added) i.events.push({ at: daysAgo(15), mutation: { name: 'issue.update', args: { id: i.id, milestoneId: beta } } });
  const removed = betaIssues[29];
  removed.events.push({ at: daysAgo(10), actor: 'agent', mutation: { name: 'issue.update', args: { id: removed.id, milestoneId: null } } });

  const gammaIssues = Array.from({ length: 16 }, (_, n) => issue(orbit.id, gamma, daysAgo(20), `Gamma task ${n + 1}`, { type: cycled(n), priority: n % 5 }));
  complete(gammaIssues[0], orbit.statusIds, daysAgo(3), 2);
  // An open Bug that is a sub-issue (of Gamma task 3), so "Show sub-issues" off has something to hide.
  gammaIssues[1].events.push({ at: daysAgo(19), mutation: { name: 'issue.update', args: { id: gammaIssues[1].id, parentId: gammaIssues[2].id } } });

  // Gamma task 4 blocks Gamma task 5 (a user change, 5 days ago).
  const [blocker, blocked] = [gammaIssues[3], gammaIssues[4]];
  blocked.events.push({ at: daysAgo(5), mutation: { name: 'relation.create', args: { id: newId(), issueId: blocker.id, relatedIssueId: blocked.id, kind: 'blocks' } } });
  // Agent comments, 4 a day at local noon on days 2–6 ago: one on Gamma task 3, three on Gamma tasks 6–16 in turn.
  const others = gammaIssues.slice(5);
  let turn = 0;
  for (let day = 6; day >= 2; day--) {
    for (let k = 0; k < 4; k++) {
      const target = k === 0 ? gammaIssues[2] : others[turn++ % others.length];
      target.events.push({ at: daysAgo(day), actor: 'agent', mutation: { name: 'comment.create', args: { id: newId(), issueId: target.id, body: `Agent note ${7 - day}.${k + 1}` } } });
    }
  }

  const quietIssues = Array.from({ length: 3 }, (_, n) => issue(quiet.id, someday, daysAgo(30), `Someday task ${n + 1}`, { type: 'Chore' }));
  complete(quietIssues[0], quiet.statusIds, daysAgo(2), null);

  // Chronological overall (per issue is required; overall keeps seq and ts in step).
  for (const i of issues) steps.push(...i.events);
  steps.sort((a, b) => a.at - b.at);
  await mutateAt(page, slug, steps);

  const betaOpen = [...betaIssues.slice(24, 29), ...added].map((i) => i.id);
  return { orbit, quiet, beta, gamma, someday, betaOpen, removed: removed.id, types, blocked: blocked.id };
}

/** The page is controlled by an activated service worker (needed before an offline reload). */
export async function controlled(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state ?? null), { timeout: 10_000 }).toBe('activated');
}

type SavedEvent = { seq: number; ts: number; issueId: string; actor: { kind: string }; diff: Record<string, unknown> };

/** The history cache's events as the tab last saved them to IndexedDB (written 2 s after a change); [] before the first save. */
export async function savedHistory(page: Page): Promise<SavedEvent[]> {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('slate:'))?.name;
    if (!name) return [];
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains('replicas')) return [];
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction('replicas').objectStore('replicas').getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const key = keys.find((k) => typeof k === 'string' && k.startsWith('history:'));
      if (key === undefined) return [];
      const cache = await new Promise<{ events: SavedEvent[] } | undefined>((resolve, reject) => {
        const req = db.transaction('replicas').objectStore('replicas').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return cache?.events ?? [];
    } finally {
      db.close();
    }
  });
}

/**
 * The activity cache (`activity:<workspaceId>` in the replicas store): `op: 'read'` gives how many hourly rows it holds
 * (null when there is none), `'fetchedAt'` when it was fetched, `op: 'delete'` removes it (to load the page offline
 * with no cache, FM-93).
 */
async function activityCache(page: Page, op: 'read' | 'fetchedAt' | 'delete'): Promise<number | null> {
  return page.evaluate(async (op) => {
    const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('slate:'))?.name;
    if (!name) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains('replicas')) return null;
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction('replicas').objectStore('replicas').getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const key = keys.find((k) => typeof k === 'string' && k.startsWith('activity:'));
      if (key === undefined) return null;
      if (op === 'delete') {
        const tx = db.transaction('replicas', 'readwrite');
        tx.objectStore('replicas').delete(key);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        return null;
      }
      const cache = await new Promise<{ hours: unknown[]; fetchedAt: number } | undefined>((resolve, reject) => {
        const req = db.transaction('replicas').objectStore('replicas').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      if (!cache) return null;
      return op === 'fetchedAt' ? cache.fetchedAt : cache.hours.length;
    } finally {
      db.close();
    }
  }, op);
}

/** How many hourly rows the saved activity cache holds; null before the first save. Poll it before an offline reload. */
export const savedActivityHours = (page: Page): Promise<number | null> => activityCache(page, 'read');

/** When the saved activity cache was fetched (ms); null before the first save. */
export const savedActivityFetchedAt = (page: Page): Promise<number | null> => activityCache(page, 'fetchedAt');

/** Deletes the saved activity cache, so an offline reload has none. */
export async function forgetActivity(page: Page): Promise<void> {
  await activityCache(page, 'delete');
}

/** How many agent events newer than `since` the saved history cache holds. Poll it rather than sleeping before an offline reload. */
export async function savedAgentEventsAfter(page: Page, since: number): Promise<number> {
  return (await savedHistory(page)).filter((e) => e.actor.kind === 'agent' && e.ts > since).length;
}

/** Whether the saved history cache holds a change to `field` of the issue (e.g. its move to another project). */
export async function savedChangeTo(page: Page, issueId: string, field: string): Promise<boolean> {
  return (await savedHistory(page)).some((e) => e.issueId === issueId && field in e.diff);
}

/**
 * The project's live issues completed since Monday 00:00 local (throughput's "this week"), from the server's snapshot;
 * in points, their estimates summed (unestimated count 0). `projectId` null: every live, non-archived project's (the
 * workspace throughput).
 * The fixture's completions 1, 2 (Quiet), 3, 3, 4 and 6 days ago fall in this week or the last depending on the weekday.
 */
export async function completedThisWeek(page: Page, slug: string, projectId: string | null, measure: 'count' | 'points' = 'count'): Promise<number> {
  type Row = { projectId: string; completedAt: number | null; deletedAt: number | null; estimate: number | null };
  type Project = { id: string; state: string; deletedAt: number | null };
  const snap = (await (await page.request.get(`/api/w/${slug}/snapshot`)).json()) as { rows: { issues: Row[]; projects: Project[] } };
  const projects = new Set(snap.rows.projects.filter((p) => (projectId === null ? p.deletedAt === null && p.state !== 'archived' : p.id === projectId)).map((p) => p.id));
  const monday = mondayOf(Date.now());
  const done = snap.rows.issues.filter((i) => projects.has(i.projectId) && i.deletedAt === null && i.completedAt !== null && i.completedAt >= monday);
  return measure === 'count' ? done.length : done.reduce((sum, i) => sum + (i.estimate ?? 0), 0);
}

/** A chart's day label for the local day `n` days ago, as the page formats it (shortDate: "Sep 4"). */
export async function dayLabel(page: Page, n: number): Promise<string> {
  return page.evaluate((key) => {
    const [y, m, d] = key.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    return date.toLocaleDateString(undefined, y === new Date().getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  }, dayKey(n));
}
