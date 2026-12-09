import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect } from 'react';
import { parseIssueRef } from '../../shared/ids';
import { findIssue, issueRef } from '../../shared/queries';
import { useMovedRedirect } from '../app/useMovedRedirect';
import { useView } from '../sync/react';
import { EmptyState } from '../ui/screens';
import { IssueView } from './IssueView';

/**
 * The issue page route: resolves `KEY-n`, a UUID, a branch name or an old ID from before a move, and renders the
 * full-page IssueView. The URL is then swapped (replace) for the issue's current ID: an old ID shows the new one, and a
 * page opened by id (a new or just-moved issue, still KEY-?) gets its number once the server assigns it.
 */
export function IssueDetail() {
  const { slug, ref } = useParams({ from: '/w/$slug/i/$ref' });
  const navigate = useNavigate();
  const id = useView((s) => findIssue(s, ref)?.id, [ref]);
  const canonical = useView(
    (s) => {
      const issue = id ? s.get('issues', id) : undefined;
      const project = issue && s.get('projects', issue.projectId);
      return issue && project ? issueRef(project, issue) : undefined;
    },
    [id],
  );
  useEffect(() => {
    if (canonical && canonical !== ref) void navigate({ to: '/w/$slug/i/$ref', params: { slug, ref: canonical }, replace: true });
  }, [canonical, ref, slug, navigate]);
  if (!id) return <IssueNotFound issueRef={ref} />;
  return <IssueView key={id} issueId={id} mode="page" />;
}

/** No issue has that id here: its project may have moved to another workspace (FM-118), which forwards there. */
function IssueNotFound({ issueRef }: { issueRef: string }) {
  const moved = useMovedRedirect(parseIssueRef(issueRef)?.key ?? null);
  if (moved === 'checking') return null;
  if (moved === 'moved') return <EmptyState title="This project moved to another workspace." />;
  return <EmptyState title="Issue not found">It may have moved, or the link is wrong.</EmptyState>;
}
