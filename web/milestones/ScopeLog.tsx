import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { localCalendar } from '../../shared/insights/calendar';
import type { ScopeEntry } from '../../shared/insights/scope-log';
import { issueRef } from '../../shared/queries';
import type { IssueRow, ProjectRow } from '../../shared/schema';
import { longDay, shortDay } from '../charts/format';
import { useSync, useView } from '../sync/react';

/** Spec §3: fifty entries, then "Show all". */
const SHOWN = 50;

/** `short` is the phone's narrower column. */
const VERB: Record<ScopeEntry['kind'], { text: string; short?: string; tone: string }> = {
  created: { text: 'Created in milestone', short: 'Created', tone: 'text-muted' },
  added: { text: 'Added', tone: 'text-mint' },
  removed: { text: 'Removed', tone: 'text-rose' },
  trashed: { text: 'Trashed', tone: 'text-rose' },
  restored: { text: 'Restored', tone: 'text-mint' },
};

interface Row {
  entry: ScopeEntry;
  issue: IssueRow;
  project: ProjectRow;
}

/**
 * How the milestone's scope changed, newest first (scopeLog in shared/insights): verb, issue id and title, who and
 * when. Entries of issues that no longer exist (purged) are skipped; a trashed issue still links (its page says so).
 */
export function ScopeLog({ entries }: { entries: ScopeEntry[] }) {
  const { workspace } = useSync();
  const [all, setAll] = useState(false);
  const rows = useView(
    (s) =>
      entries.flatMap((entry): Row[] => {
        const issue = s.get('issues', entry.issueId);
        const project = issue && s.get('projects', issue.projectId);
        return issue && project ? [{ entry, issue, project }] : [];
      }),
    [entries],
  );
  if (rows.length === 0) return <p className="py-2 text-sm text-faint">No scope changes yet.</p>;
  const shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <div>
      <ul aria-label="Scope changes" className="divide-y divide-line/60">
        {shown.map(({ entry, issue, project }) => {
          const verb = VERB[entry.kind];
          const ref = issueRef(project, issue);
          const day = localCalendar.dayOf(entry.at);
          return (
            <li key={`${entry.kind}:${entry.issueId}:${entry.at}`} className="flex min-w-0 items-center gap-2.5 py-1.5 text-[13px]">
              <span className={`w-16 shrink-0 text-xs font-medium whitespace-nowrap md:w-36 ${verb.tone}`}>
                {verb.short ? (
                  <>
                    <span className="md:hidden">{verb.short}</span>
                    <span className="max-md:hidden">{verb.text}</span>
                  </>
                ) : (
                  verb.text
                )}
              </span>
              <Link
                to="/w/$slug/i/$ref"
                params={{ slug: workspace.slug, ref }}
                className="flex min-w-0 flex-1 items-baseline gap-2 rounded outline-none transition hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
              >
                <span className="shrink-0 font-mono text-xs text-faint">{ref}</span>
                <span className="truncate text-muted">{issue.title}</span>
              </Link>
              {entry.actor && <span className="max-w-24 shrink-0 truncate text-xs text-faint sm:max-w-40">{entry.actor}</span>}
              <time dateTime={day} title={longDay(day)} className="w-14 shrink-0 text-right text-xs text-faint tabular">
                {shortDay(day)}
              </time>
            </li>
          );
        })}
      </ul>
      {!all && rows.length > SHOWN && (
        <button type="button" onClick={() => setAll(true)} className="mt-1 rounded-md px-2 py-1 text-xs text-violet outline-none transition hover:bg-wash/5 focus-visible:ring-2 focus-visible:ring-violet/60">
          Show all ({rows.length})
        </button>
      )}
    </div>
  );
}
