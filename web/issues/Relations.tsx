import { Link } from '@tanstack/react-router';
import { useId, useRef } from 'react';
import { formatIssueId, newId } from '../../shared/ids';
import type { MemoryStore } from '../../shared/memory-store';
import { issueRef, relationsFor, type IssueRelations } from '../../shared/queries';
import type { IssueRow, RelationKind, StatusRow } from '../../shared/schema';
import type { SyncClient } from '../sync/client';
import { useSync, useView } from '../sync/react';
import { Menu } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';
import { openIssuePicker } from './pickers/IssuePicker';
import { StatusIcon } from './pickers/icons';

/** What "Add relation" offers, read from this issue's side. "Blocked by" is stored as the other issue blocking this one. */
export type RelationChoice = 'blocks' | 'blocked_by' | 'related' | 'duplicate_of';

export const RELATION_CHOICES: { choice: RelationChoice; label: string; keywords: string[] }[] = [
  { choice: 'blocks', label: 'Blocks…', keywords: ['blocking', 'depends'] },
  { choice: 'blocked_by', label: 'Blocked by…', keywords: ['blocker', 'depends', 'waiting'] },
  { choice: 'related', label: 'Related to…', keywords: ['relates', 'see also'] },
  { choice: 'duplicate_of', label: 'Duplicate of…', keywords: ['dupe', 'same'] },
];

/** The stored row for a choice made on `issueId` about `otherId`. */
function relationArgs(issueId: string, otherId: string, choice: RelationChoice): { issueId: string; relatedIssueId: string; kind: RelationKind } {
  if (choice === 'blocked_by') return { issueId: otherId, relatedIssueId: issueId, kind: 'blocks' };
  return { issueId, relatedIssueId: otherId, kind: choice };
}

/** Which of `relationsFor`'s groups a choice lands in, seen from the issue it was made on. */
const GROUP_OF: Record<RelationChoice, keyof IssueRelations> = { blocks: 'blocks', blocked_by: 'blockedBy', related: 'related', duplicate_of: 'duplicateOf' };

/**
 * Opens the issue picker for one kind of relation on `issueId` and creates it on pick. The picker leaves out the issue
 * itself and the issues already related that way (picking one would change nothing). A refusal (the other issue went
 * to the trash meanwhile) is a toast.
 */
export function openRelationPicker(s: MemoryStore, client: SyncClient, issueId: string, choice: RelationChoice, anchor: HTMLElement | null): void {
  const issue = s.get('issues', issueId);
  if (!issue || issue.deletedAt !== null) return;
  const already = relationsFor(s, issueId)[GROUP_OF[choice]].map((r) => r.issue.id);
  openIssuePicker({
    label: RELATION_CHOICES.find((c) => c.choice === choice)!.label,
    anchor,
    exclude: new Set([issueId, ...already]),
    onPick: (other) => {
      try {
        client.mutate('relation.create', { id: newId(), ...relationArgs(issueId, other.id, choice) });
      } catch (e) {
        toast(messageOf(e));
      }
    },
  });
}

interface Entry {
  relationId: string;
  issue: IssueRow;
  idText: string;
  ref: string;
  status: StatusRow | undefined;
}

const GROUPS: { key: keyof IssueRelations; label: string }[] = [
  { key: 'blocks', label: 'Blocks' },
  { key: 'blockedBy', label: 'Blocked by' },
  { key: 'related', label: 'Related' },
  { key: 'duplicateOf', label: 'Duplicate of' },
  { key: 'duplicates', label: 'Duplicates' },
];

function PlusIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M5 1.5v7M1.5 5h7" />
    </svg>
  );
}

export function RemoveIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M2.5 2.5l5 5M7.5 2.5l-5 5" />
    </svg>
  );
}

export const sectionButtonClass =
  'flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 data-[state=open]:bg-wash/5 data-[state=open]:text-fg';

/**
 * The issue's relations, under its sub-issues: one group per non-empty kind ("Blocks", "Blocked by", "Related",
 * "Duplicate of", "Duplicates"), each row the other issue's status, ID (its own project's) and title link, and a remove
 * ×. A trashed related issue still shows, struck through (FM-41), and can be unlinked. "Add relation" (page only, not
 * while this issue is in the trash) picks the kind, then the issue.
 */
export function Relations({ issue, mode, readOnly }: { issue: IssueRow; mode: 'page' | 'peek'; readOnly: boolean }) {
  const { client, replica, workspace } = useSync();
  const groups = useView(
    (s) => {
      const all = relationsFor(s, issue.id);
      return GROUPS.flatMap(({ key, label }) => {
        const entries = all[key].flatMap(({ issue: other, relationId }): Entry[] => {
          const project = s.get('projects', other.projectId);
          if (!project) return [];
          return [{ relationId, issue: other, idText: formatIssueId(project.key, other.number), ref: issueRef(project, other), status: s.get('statuses', other.statusId) }];
        });
        return entries.length ? [{ key, label, entries }] : [];
      });
    },
    [issue.id],
  );
  const trigger = useRef<HTMLButtonElement>(null);
  // The kind picked in the menu; the issue picker opens once the menu has closed (it would take focus back otherwise).
  const chosen = useRef<RelationChoice | null>(null);
  const compact = mode === 'peek';
  const canAdd = !compact && !readOnly;
  if (groups.length === 0 && !canAdd) return null;

  const remove = (entry: Entry) => {
    try {
      client.mutate('relation.delete', { id: entry.relationId });
    } catch (e) {
      toast(messageOf(e));
    }
  };

  return (
    <section aria-label="Relations" className={compact ? 'mt-5' : 'mt-6'}>
      <div className="mb-2 flex min-h-7 items-center gap-3">
        <h2 className="text-sm font-semibold text-muted">Relations</h2>
        {canAdd && (
          <Menu.Root>
            <Menu.Trigger asChild>
              <button ref={trigger} type="button" className={`ml-auto ${sectionButtonClass}`}>
                <PlusIcon />
                Add relation
              </button>
            </Menu.Trigger>
            <Menu.Content
              align="end"
              onCloseAutoFocus={(e) => {
                const choice = chosen.current;
                if (!choice) return;
                chosen.current = null;
                e.preventDefault();
                trigger.current?.focus();
                openRelationPicker(replica.view, client, issue.id, choice, trigger.current);
              }}
            >
              {RELATION_CHOICES.map((c) => (
                <Menu.Item key={c.choice} onSelect={() => (chosen.current = c.choice)}>
                  {c.label}
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Root>
        )}
      </div>
      {groups.length > 0 && (
        <div className="glass overflow-hidden py-1">
          {groups.map((g) => (
            <RelationGroup key={g.key} label={g.label} entries={g.entries} slug={workspace.slug} compact={compact} canRemove={!readOnly} onRemove={remove} />
          ))}
        </div>
      )}
    </section>
  );
}

function RelationGroup({ label, entries, slug, compact, canRemove, onRemove }: {
  label: string; entries: Entry[]; slug: string; compact: boolean; canRemove: boolean; onRemove(entry: Entry): void;
}) {
  const headingId = useId();
  return (
    <div role="group" aria-labelledby={headingId} className="[&+&]:mt-1 [&+&]:border-t [&+&]:border-wash/[0.04]">
      <h3 id={headingId} className="px-3 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-faint uppercase">
        {label}
      </h3>
      <ul>
        {entries.map((e) => (
          <RelationRowView key={e.relationId} entry={e} slug={slug} compact={compact} canRemove={canRemove} onRemove={onRemove} />
        ))}
      </ul>
    </div>
  );
}

function RelationRowView({ entry, slug, compact, canRemove, onRemove }: { entry: Entry; slug: string; compact: boolean; canRemove: boolean; onRemove(entry: Entry): void }) {
  const { issue, idText, ref, status } = entry;
  const trashed = issue.deletedAt !== null;
  const closed = status?.category === 'completed' || status?.category === 'canceled';
  return (
    <li className={`group/rel flex items-center gap-2.5 px-3 transition-colors hover:bg-wash/[0.03] ${compact ? 'py-1' : 'py-1.5'}`}>
      <span className="grid size-5 shrink-0 place-items-center" title={status?.name}>
        {status && <StatusIcon category={status.category} color={status.color} />}
      </span>
      <span className={`shrink-0 font-mono text-xs ${trashed ? 'text-faint/70 line-through' : 'text-faint'}`}>{idText}</span>
      <Link
        to="/w/$slug/i/$ref"
        params={{ slug, ref }}
        title={trashed ? 'In the trash' : undefined}
        className={`min-w-0 flex-1 truncate rounded-sm text-sm outline-none focus-visible:ring-2 focus-visible:ring-violet/60 ${
          trashed ? 'text-faint line-through decoration-faint/60' : closed ? 'text-muted' : 'text-fg hover:text-wash'
        }`}
      >
        {issue.title}
      </Link>
      {canRemove && (
        <button
          type="button"
          aria-label={`Remove relation to ${idText}`}
          title="Remove relation"
          onClick={() => onRemove(entry)}
          className="grid size-6 shrink-0 place-items-center rounded-md text-faint opacity-0 outline-none transition group-hover/rel:opacity-100 hover:bg-wash/10 hover:text-fg focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-violet/60 pointer-coarse:opacity-60"
        >
          <RemoveIcon />
        </button>
      )}
    </li>
  );
}
