import { Link, useNavigate } from '@tanstack/react-router';
import { useRef } from 'react';
import { formatIssueId } from '../../shared/ids';
import type { MutationArgs } from '../../shared/mutators';
import { blockersOf, issueRef } from '../../shared/queries';
import type { IssueRow, ProjectRow } from '../../shared/schema';
import { usePublishPaletteContext } from '../palette/context';
import { useShortcut } from '../shortcuts/useShortcut';
import { useRemoteEdit, useSync, useView } from '../sync/react';
import { MarkdownEditor } from '../editor';
import { EditableText } from '../ui/EditableText';
import { ghostButtonClass } from '../ui/classes';
import { Menu } from '../ui/primitives';
import { EmptyState } from '../ui/screens';
import { messageOf, toast } from '../ui/toast';
import { Attachments } from './Attachments';
import { BlockedChip } from './collection/IssueRowView';
import { copyText, copyValues } from './copy';
import { IssueTimeline } from './IssueTimeline';
import { openMoveIssue } from './MoveIssueDialog';
import { PhoneActionBar } from './PhoneActionBar';
import { openParentPicker } from './pickers/IssuePicker';
import { openPicker, type PickerKind } from './pickers/target';
import { PropertiesColumn } from './PropertiesColumn';
import { Relations } from './Relations';
import { SubIssues } from './SubIssues';

const PICKER_KEYS: { keys: string; kind: PickerKind; label: string }[] = [
  { keys: 's', kind: 'status', label: 'Set status' },
  { keys: 'p', kind: 'priority', label: 'Set priority' },
  { keys: 't', kind: 'type', label: 'Set type' },
  { keys: 'l', kind: 'labels', label: 'Add labels' },
  { keys: 'e', kind: 'estimate', label: 'Set estimate' },
  { keys: 'd', kind: 'due', label: 'Set due date' },
  { keys: 'a', kind: 'assignee', label: 'Assign' },
  { keys: 'm', kind: 'milestone', label: 'Set milestone' },
];

/** Runs a mutation; a refused one (MutationError) becomes a toast and returns false. */
function attempt(run: () => void): boolean {
  try {
    run();
    return true;
  } catch (e) {
    toast(messageOf(e));
    return false;
  }
}

function DotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      {[3, 7, 11].map((x) => (
        <circle key={x} cx={x} cy="7" r="1.2" fill="currentColor" />
      ))}
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <path d="M8.5 1.5h-5a2 2 0 0 0-2 2v5" />
    </svg>
  );
}

const iconButtonClass =
  'grid size-7 place-items-center rounded-md text-muted outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60';

/** Copy ID, branch name and link, Move to project…, then Delete (or Restore for a trashed issue). */
function IssueActions({ issue, project, onDelete, onRestore }: { issue: IssueRow; project: ProjectRow; onDelete(): void; onRestore(): void }) {
  const { workspace } = useSync();
  const values = copyValues(project, issue, workspace.slug);
  const trigger = useRef<HTMLButtonElement>(null);
  // Move opens its dialog once the menu has handed focus back to the trigger, so the dialog returns focus there.
  const moving = useRef(false);
  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <button ref={trigger} type="button" aria-label="Issue actions" className={iconButtonClass}>
          <DotsIcon />
        </button>
      </Menu.Trigger>
      <Menu.Content
        align="end"
        onCloseAutoFocus={(e) => {
          if (!moving.current) return;
          moving.current = false;
          e.preventDefault();
          trigger.current?.focus();
          openMoveIssue(issue.id);
        }}
      >
        <Menu.Item disabled={values.id === null} onSelect={() => values.id && void copyText(values.id)}>
          Copy ID
        </Menu.Item>
        <Menu.Item disabled={values.branch === null} onSelect={() => values.branch && void copyText(values.branch)}>
          Copy branch name
        </Menu.Item>
        <Menu.Item onSelect={() => void copyText(values.link)}>Copy link</Menu.Item>
        <Menu.Separator />
        <Menu.Item disabled={issue.deletedAt !== null} onSelect={() => (moving.current = true)}>
          Move to project…
        </Menu.Item>
        <Menu.Separator />
        {issue.deletedAt === null ? (
          <Menu.Item onSelect={onDelete} className="data-[highlighted]:text-rose">
            Delete
          </Menu.Item>
        ) : (
          <Menu.Item onSelect={onRestore}>Restore</Menu.Item>
        )}
      </Menu.Content>
    </Menu.Root>
  );
}

/**
 * One issue: title, description, properties, comments and activity. `page` is the full issue page (properties in a
 * column on the right from `md` up, a chip row under the title below it); `peek` is the narrow single column inside
 * `IssuePeek`, with a header carrying the ID, Open full page ($mod+Enter) and Close. A trashed issue is read-only until
 * restored: every control is disabled, because the mutators refuse edits to it anyway.
 *
 * Keyboard: the page registers the issue-scope property and trash shortcuts (`PageShortcuts`). The peek registers only
 * Open full page (`PeekShortcuts`); the list keeps property keys, trash and Escape, so they act on the selection if
 * there is one, else on the focused issue, which is the peeked one.
 */
export function IssueView({ issueId, mode, onClose }: { issueId: string; mode: 'page' | 'peek'; onClose?(): void }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const issue = useView((s) => s.get('issues', issueId), [issueId]);
  const project = useView((s) => (issue ? s.get('projects', issue.projectId) : undefined), [issue?.projectId]);
  const trashed = issue?.deletedAt != null;
  const glow = useRemoteEdit(issueId) ? 'animate-glow' : '';
  const blockedBy = useView(
    (s) =>
      blockersOf(s, issueId)
        .map((b) => formatIssueId(s.get('projects', b.projectId)?.key ?? '?', b.number))
        .join(', '),
    [issueId],
  );

  const update = (patch: Omit<MutationArgs<'issue.update'>, 'id'>): boolean => attempt(() => client.mutate('issue.update', { id: issueId, ...patch }));
  const restore = () => attempt(() => client.mutate('issue.restore', { id: issueId }));
  const remove = () => {
    if (!issue || !project) return;
    if (!attempt(() => client.mutate('issue.delete', { id: issueId }))) return;
    toast(`Moved ${formatIssueId(project.key, issue.number)} to the trash`, { key: 'trash', action: { label: 'Undo', run: restore } });
    if (mode === 'page') void navigate({ to: '/w/$slug/p/$key', params: { slug: workspace.slug, key: project.key } });
  };

  const openPage = () => {
    if (issue && project) void navigate({ to: '/w/$slug/i/$ref', params: { slug: workspace.slug, ref: issueRef(project, issue) } });
  };

  if (!issue || !project) return <EmptyState title="Issue not found">It may have been deleted.</EmptyState>;

  const idText = formatIssueId(project.key, issue.number);
  const titleInput = (
    <EditableText
      label="Title"
      value={issue.title}
      disabled={trashed}
      onCommit={(t) => update({ title: t })}
      className={`w-full min-w-0 rounded-lg border border-transparent bg-transparent px-2 py-1 font-semibold tracking-tight outline-none hover:border-line focus:border-violet/60 disabled:hover:border-transparent ${
        mode === 'page' ? 'text-2xl' : 'text-xl'
      } ${blockedBy ? 'supports-[field-sizing:content]:[field-sizing:content]' : ''}`}
    />
  );
  // While an open issue blocks this one, the rose chip follows the title: the field shrinks to its text where the
  // browser can size a field to its content, and the chip sits at the end of the row where it can't.
  const title = (
    <div className={`flex items-center gap-2 ${mode === 'page' ? 'mb-4' : 'mb-3'}`}>
      <div className={`min-w-0 flex-1 ${blockedBy ? 'supports-[field-sizing:content]:flex-initial' : ''}`}>{titleInput}</div>
      {blockedBy && <BlockedChip by={blockedBy} />}
    </div>
  );
  const description = (
    <MarkdownEditor
      key={`description-${issue.id}`}
      label="Description"
      issueId={issue.id}
      value={issue.description}
      disabled={trashed}
      placeholder={trashed ? 'No description' : 'Add a description, or type / for blocks'}
      onSave={(d) => update({ description: d })}
      className={`glass group w-full px-4 py-3 transition-colors focus-within:border-violet/60 ${mode === 'page' ? 'min-h-48' : 'min-h-32'}`}
    />
  );
  const banner = trashed && (
    <div role="status" className="glass mb-4 flex items-center justify-between gap-3 border-rose/30 px-4 py-2.5 text-sm">
      <span className="text-muted">In the trash — restore to edit</span>
      <button type="button" className={ghostButtonClass} onClick={restore}>
        Restore
      </button>
    </div>
  );
  const actions = <IssueActions issue={issue} project={project} onDelete={remove} onRestore={restore} />;

  if (mode === 'peek') {
    return (
      <div className={`flex min-h-full flex-col ${glow}`}>
        <PeekShortcuts openPage={openPage} />
        <header className="sticky top-0 z-10 flex items-center gap-1 border-b border-line bg-ink-2/90 px-4 py-2 backdrop-blur">
          <span className="mr-auto font-mono text-xs text-muted">{idText}</span>
          <button type="button" className={`${ghostButtonClass} px-2.5 py-1 text-xs`} onClick={openPage}>
            Open full page
          </button>
          {actions}
          <button type="button" aria-label="Close peek" title="Close (Esc)" className={iconButtonClass} onClick={() => onClose?.()}>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
            </svg>
          </button>
        </header>
        <div className="px-4 pt-4 pb-6">
          {banner}
          {title}
          <div className="mb-4 px-2">
            <PropertiesColumn issue={issue} disabled={trashed} layout="row" />
          </div>
          {description}
          <SubIssues issue={issue} mode="peek" readOnly={trashed} />
          <Relations issue={issue} mode="peek" readOnly={trashed} />
          <Attachments issue={issue} mode="peek" readOnly={trashed} />
          <IssueTimeline key={issue.id} issue={issue} readOnly={trashed} />
        </div>
      </div>
    );
  }

  const { id: copyId } = copyValues(project, issue, workspace.slug);
  return (
    <div
      data-testid="issue-page"
      // Below md the action bar covers the bottom of the screen: the page ends above it.
      className={`mx-auto grid max-w-6xl gap-8 rounded-xl p-4 pb-[calc(6rem+env(safe-area-inset-bottom))] md:grid-cols-[1fr_17rem] md:p-8 md:pb-8 ${glow}`}
    >
      <PageShortcuts issueId={issue.id} live={!trashed} onDelete={remove} />
      <PagePaletteContext issueId={issue.id} projectId={project.id} />
      <div className="min-w-0">
        <div className="mb-4 flex items-center gap-2 text-sm text-muted">
          <Link to="/w/$slug/p/$key" params={{ slug: workspace.slug, key: project.key }} className="hover:text-fg">
            {project.name}
          </Link>
          <span aria-hidden="true">›</span>
          <span className="font-mono text-xs">{idText}</span>
          <button
            type="button"
            aria-label="Copy ID"
            title="Copy ID"
            disabled={copyId === null}
            className={`${iconButtonClass} size-6 disabled:opacity-40`}
            onClick={() => copyId && void copyText(copyId)}
          >
            <CopyIcon />
          </button>
        </div>
        {banner}
        {title}
        <div className="mb-4 px-2 md:hidden">
          <PropertiesColumn issue={issue} disabled={trashed} layout="row" />
        </div>
        {description}
        <SubIssues issue={issue} mode="page" readOnly={trashed} />
        <Relations issue={issue} mode="page" readOnly={trashed} />
        <Attachments issue={issue} mode="page" readOnly={trashed} />
        <IssueTimeline key={issue.id} issue={issue} readOnly={trashed} />
      </div>
      <aside className="hidden md:block">
        <div className="glass sticky top-8 p-3">
          <div className="mb-1 flex items-center justify-between pl-2.5">
            <h2 className="text-xs font-semibold tracking-wide text-faint uppercase">Properties</h2>
            {actions}
          </div>
          <PropertiesColumn issue={issue} disabled={trashed} layout="column" />
        </div>
      </aside>
      <PhoneActionBar issue={issue} project={project} trashed={trashed} onDelete={remove} onRestore={restore} />
    </div>
  );
}

/** The issue page's keys: property pickers on this issue and Move to trash. Not mounted in the peek. */
function PageShortcuts({ issueId, live, onDelete }: { issueId: string; live: boolean; onDelete(): void }) {
  const { client, replica } = useSync();
  const scope = { scope: 'issue', group: 'Issue' } as const;
  for (const p of PICKER_KEYS) {
    // PICKER_KEYS is a constant, so the hook order is fixed.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useShortcut(
      {
        ...scope,
        keys: p.keys,
        label: p.label,
        when: () => live,
        // The chip for this property is the anchor; on a phone it is the one in the chip row.
        run: () => openPicker({ kind: p.kind, issueIds: [issueId], anchor: visibleChip(CHIP_LABEL[p.kind]) }),
      },
      [issueId],
    );
  }
  useShortcut(
    { ...scope, keys: 'Shift+P', label: 'Set parent', when: () => live, run: () => openParentPicker(replica.view, client, [issueId], visibleChip('Parent')) },
    [issueId],
  );
  useShortcut({ ...scope, keys: '$mod+Backspace', label: 'Move to trash', when: () => live, run: onDelete }, [issueId]);
  return null;
}

/**
 * The issue page publishes its issue to the command palette. The peek does not: the list under it already publishes
 * its selection, else its focused issue, which is the peeked one.
 */
function PagePaletteContext({ issueId, projectId }: { issueId: string; projectId: string }) {
  usePublishPaletteContext({ projectId, issueIds: [issueId] }, [issueId, projectId]);
  return null;
}

/** The peek's own key. Escape, the property keys and trash stay with the list (selection first, then focus). */
function PeekShortcuts({ openPage }: { openPage(): void }) {
  useShortcut({ scope: 'issue', group: 'Issue', keys: '$mod+Enter', label: 'Open full page', run: openPage }, []);
  return null;
}

const CHIP_LABEL: Record<PickerKind, string> = {
  status: 'Status', priority: 'Priority', type: 'Type', labels: 'Labels', estimate: 'Estimate', due: 'Due date', assignee: 'Assignee',
  milestone: 'Milestone',
};

/**
 * The visible chip named "<label>: …" (the page renders a column and a phone-only row; one of them is display:none).
 * The Parent chip is a link once a parent is set, so any element with that name counts.
 */
function visibleChip(label: string): HTMLElement | null {
  const chips = document.querySelectorAll<HTMLElement>(`[role="group"][aria-label="Properties"] [aria-label^="${label}:"]`);
  return [...chips].find((el) => el.offsetParent !== null) ?? null;
}
