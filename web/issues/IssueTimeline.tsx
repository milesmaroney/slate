import { useEffect, useState } from 'react';
import { newId } from '../../shared/ids';
import { coalesceDescriptionEdits } from '../../shared/activity';
import { commentsFor } from '../../shared/queries';
import type { IssueRow } from '../../shared/schema';
import { api } from '../api';
import { MarkdownEditor, MarkdownView } from '../editor';
import { useSync, useView } from '../sync/react';
import { messageOf, toast } from '../ui/toast';

interface ActivityEntry {
  seq: number;
  at: number;
  actorName: string;
  actorKind: 'user' | 'agent' | 'github' | 'system';
  mutation: string;
  summary: string;
}

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function AgentBadge() {
  return <span className="rounded-full bg-violet/20 px-1.5 py-px text-[10px] font-semibold tracking-wide text-violet uppercase">agent</span>;
}

const DESCRIPTION_REFRESH_MS = 2000;

/** Comments and activity, oldest first. `readOnly` (a trashed issue): the composer is disabled, comments cannot be deleted. */
export function IssueTimeline({ issue, readOnly = false }: { issue: IssueRow; readOnly?: boolean }) {
  const { client, workspace, me } = useSync();
  const comments = useView((s) => commentsFor(s, issue.id), [issue.id]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  // Relations (either end) and attachments change without touching the issue row; their rows count too, or the feed
  // would miss "attached …" and "marked as blocked by …" until the next issue edit.
  const sideKey = useView(
    (s) => {
      const rows = [...s.find('relations', { issueId: issue.id }), ...s.find('relations', { relatedIssueId: issue.id }), ...s.find('attachments', { issueId: issue.id })];
      const latest = rows.reduce((max, r) => Math.max(max, r.updatedAt, r.deletedAt ?? 0), 0);
      return `${rows.length}:${latest}`;
    },
    [issue.id],
  );
  // Every field but the description refetches at once. The description saves itself while someone types, so its
  // changes refetch only once it has been still for 2 s (DESCRIPTION_REFRESH_MS): one request per pause, not one per autosave.
  const { description, updatedAt: _updatedAt, ...fields } = issue;
  const [settledDescription, setSettledDescription] = useState(description);
  useEffect(() => {
    const t = window.setTimeout(() => setSettledDescription(description), DESCRIPTION_REFRESH_MS);
    return () => window.clearTimeout(t);
  }, [description]);
  const refreshKey = `${JSON.stringify(fields)}:${comments.length}:${sideKey}`;

  useEffect(() => {
    let cancelled = false;
    api<{ activity: ActivityEntry[] }>(`/api/w/${encodeURIComponent(workspace.slug)}/issues/${issue.id}/activity`).then(
      (r) => {
        if (!cancelled) setActivity(r.activity);
      },
      (e) => console.warn('Slate: could not load activity.', e),
    );
    return () => {
      cancelled = true;
    };
  }, [workspace.slug, issue.id, refreshKey, settledDescription]);

  function submit(body: string): boolean {
    if (readOnly) return false;
    try {
      client.mutate('comment.create', { id: newId(), issueId: issue.id, body });
      return true;
    } catch (err) {
      toast(messageOf(err));
      return false;
    }
  }

  function remove(id: string) {
    try {
      client.mutate('comment.delete', { id });
    } catch (err) {
      toast(messageOf(err));
    }
  }

  const items = coalesceDescriptionEdits(
    [
      ...activity.filter((a) => !a.mutation.startsWith('comment.')).map((a) => ({ kind: 'activity' as const, at: a.at, key: `a${a.seq}`, a })),
      ...comments.map((c) => ({ kind: 'comment' as const, at: c.createdAt, key: c.id, c })),
    ].sort((x, y) => x.at - y.at),
    (item) => (item.kind === 'activity' ? item.a : undefined),
    (first, latest) => ({ ...latest, key: first.key }), // the row keeps its key, so React updates it in place
  );

  return (
    <section aria-label="Activity" className="mt-6">
      <h2 className="mb-3 text-sm font-semibold text-muted">Activity</h2>
      <ol className="space-y-3">
        {items.map((item) =>
          item.kind === 'activity' ? (
            <li key={item.key} className="flex flex-wrap items-center gap-1.5 px-1 text-xs text-faint">
              <span className="text-muted">{item.a.actorName}</span>
              {item.a.actorKind === 'agent' && <AgentBadge />}
              <span>{item.a.summary}</span>
              <span>· {when(item.a.at)}</span>
            </li>
          ) : (
            <li key={item.key}>
              <article aria-label={`Comment by ${item.c.authorName}`} className="glass px-4 py-3">
                <header className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-muted">
                  <span className="font-semibold text-fg">{item.c.authorName}</span>
                  {item.c.authorKind === 'agent' && <AgentBadge />}
                  <span>{when(item.c.createdAt)}</span>
                  {item.c.editedAt !== null && <span>(edited)</span>}
                  {!readOnly && item.c.authorKind === 'user' && item.c.authorId === me.user.id && (
                    <button type="button" className="ml-auto rounded px-1.5 hover:bg-wash/5 hover:text-rose" onClick={() => remove(item.c.id)}>
                      Delete comment
                    </button>
                  )}
                </header>
                <MarkdownView markdown={item.c.body} />
              </article>
            </li>
          ),
        )}
      </ol>
      <MarkdownEditor
        compact
        label="Add a comment"
        issueId={issue.id}
        value=""
        disabled={readOnly}
        placeholder={readOnly ? 'Restore the issue to comment' : 'Add a comment…'}
        onSubmit={submit}
        className="mt-4 [&_.ProseMirror]:rounded-lg [&_.ProseMirror]:border [&_.ProseMirror]:border-line [&_.ProseMirror]:bg-wash/5 [&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2 [&_.ProseMirror]:transition-colors [&_.ProseMirror-focused]:border-violet/70 [&_.ProseMirror-focused]:ring-2 [&_.ProseMirror-focused]:ring-violet/30 [&_.ProseMirror[aria-disabled=true]]:opacity-50"
      />
    </section>
  );
}
