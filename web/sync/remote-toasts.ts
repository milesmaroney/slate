import { createElement, Fragment } from 'react';
import { formatIssueId } from '../../shared/ids';
import { actorLabel } from '../../shared/members';
import { toast } from '../ui/toast';
import type { RemoteEdit, Replica } from './replica';

/** Edits by one actor within this long of each other share a toast. */
const MERGE_MS = 1500;

interface Burst {
  lastAt: number;
  summaries: Map<string, string>;
}

/**
 * Toasts for edits other actors make: "Claude Code changed status Todo → Done on SLATE-12". An actor's edits within
 * 1.5 s merge into one toast (keyed by actor, so it replaces the last one): "Claude Code updated 3 issues".
 */
export function remoteToasts(replica: Replica, now: () => number = Date.now): (edits: RemoteEdit[]) => void {
  const bursts = new Map<string, Burst>();
  return (edits) => {
    const byActor = new Map<string, RemoteEdit[]>();
    for (const e of edits) byActor.set(e.actor.id, [...(byActor.get(e.actor.id) ?? []), e]);
    for (const [actorId, group] of byActor) {
      const t = now();
      let burst = bursts.get(actorId);
      if (!burst || t - burst.lastAt > MERGE_MS) burst = { lastAt: t, summaries: new Map() };
      burst.lastAt = t;
      for (const e of group) burst.summaries.set(e.issueId, e.summary);
      bursts.set(actorId, burst);

      const name = actorLabel(replica.view, group[0].actor, replica.userId);
      const bold = createElement('b', { className: 'font-semibold' }, name);
      if (burst.summaries.size > 1) {
        toast(createElement(Fragment, null, bold, ` updated ${burst.summaries.size} issues`), { key: `remote:${actorId}`, polite: true });
        continue;
      }
      const [[issueId, summary]] = burst.summaries;
      const issue = replica.view.get('issues', issueId);
      const project = issue && replica.view.get('projects', issue.projectId);
      const on = issue && project ? ` on ${formatIssueId(project.key, issue.number)}` : '';
      toast(createElement(Fragment, null, bold, ` ${summary}${on}`), { key: `remote:${actorId}`, polite: true });
    }
  };
}
