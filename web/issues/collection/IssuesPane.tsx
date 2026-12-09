import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { issueRef } from '../../../shared/queries';
import type { ProjectRow } from '../../../shared/schema';
import { evaluate, type ViewQuery } from '../../../shared/view-query';
import { useSync, useView } from '../../sync/react';
import { EmptyState } from '../../ui/screens';
import { IssuePeek, PEEK_MEDIA, canPeek, refocusRow } from '../IssuePeek';
import type { NewIssueDefaults } from './IssueBoard';
import { IssueCollection } from './IssueCollection';

/**
 * A view's issues: the collection (list or board) for `query`, the peek, and an empty state. `project` is the project
 * in view, or null for a workspace-wide view (each issue opens in its own project).
 */
export function IssuesPane({ query, project, onCreate, emptyTitle, emptyText }: {
  query: ViewQuery; project: ProjectRow | null; onCreate?(defaults: NewIssueDefaults): void; emptyTitle: string; emptyText: ReactNode;
}) {
  const { workspace, me, replica } = useSync();
  const navigate = useNavigate();
  const groups = useView((s) => evaluate(s, query, { meId: me.user.id }), [query, me.user.id]);
  // The board keeps its (empty) status columns: they are where the first issue gets created or dropped. A workspace
  // board groups by status category and has no empty columns, so with nothing in it there is nothing to show.
  const empty = groups.every((g) => g.issues.length === 0) && (query.layout === 'list' || groups.length === 0);
  const [peekId, setPeekId] = useState<string | null>(null);
  /** Space toggles the peek on the focused issue; while it is open, IssueCollection moves it with list focus. */
  const peek = (issueId: string) => {
    if (!canPeek()) return;
    setPeekId((current) => (current === issueId ? null : issueId));
  };
  const closePeek = () => {
    setPeekId(null);
    refocusRow();
  };
  // Below md the peek is hidden; close it so its bindings cannot act on an issue nobody can see.
  useEffect(() => {
    if (peekId === null) return;
    const mq = window.matchMedia(PEEK_MEDIA);
    const onChange = () => {
      if (!mq.matches) setPeekId(null);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [peekId]);

  const open = (issueId: string) => {
    const issue = groups.flatMap((g) => g.issues).find((i) => i.id === issueId);
    const home = issue && (project ?? replica.view.get('projects', issue.projectId));
    if (issue && home) void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: issueRef(home, issue) } });
  };

  return (
    <>
      {empty ? (
        <EmptyState title={emptyTitle}>{emptyText}</EmptyState>
      ) : (
        <IssueCollection query={query} groups={groups} project={project} onOpen={open} onPeek={peek} peekId={peekId} onClosePeek={closePeek} onCreate={onCreate} />
      )}
      {peekId && <IssuePeek issueId={peekId} onClose={closePeek} />}
    </>
  );
}
