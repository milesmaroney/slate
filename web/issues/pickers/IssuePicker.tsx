import { useState, useSyncExternalStore } from 'react';
import { formatIssueId } from '../../../shared/ids';
import type { MemoryStore } from '../../../shared/memory-store';
import { searchIssues } from '../../../shared/queries';
import type { IssueRow } from '../../../shared/schema';
import type { SyncClient } from '../../sync/client';
import { useView } from '../../sync/react';
import { CommandMenu, Popover, type CommandItem } from '../../ui/primitives';
import { messageOf, toast } from '../../ui/toast';
import { searchIssueRefs } from '../search';
import { StatusIcon } from './icons';

export interface IssuePickerRequest {
  /** Names the purpose; the popover's and the menu's label ("Set parent…"). */
  label: string;
  anchor: HTMLElement | null;
  /** Never offered (the issues being edited and, for a parent, their descendants). Fixed when the picker opens. */
  exclude: ReadonlySet<string>;
  /** Shown with a check: the current choice (the current parent). */
  currentId?: string | null;
  onPick(issue: IssueRow): void;
}

/** One issue picker at a time, like the property picker. The parent chip, Shift+P and the palette open it. */
let current: IssuePickerRequest | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openIssuePicker(req: IssuePickerRequest): void {
  current = req;
  emit();
}

export function closeIssuePicker(): void {
  if (!current) return;
  current = null;
  emit();
}

function useIssuePickerRequest(): IssuePickerRequest | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => current,
  );
}

const RECENT = 20;

/**
 * A search over live issues in every project: with no query the most recently updated ones, otherwise `searchIssueRefs`
 * (exact ID, ID prefix, title, description). Trashed and excluded issues never appear.
 */
export function IssuePicker({ request, onDone }: { request: IssuePickerRequest; onDone(): void }) {
  const [query, setQuery] = useState('');
  const { exclude } = request;
  const items = useView(
    (s) => {
      const include = (i: IssueRow) => i.deletedAt === null && !exclude.has(i.id);
      const found = query.trim() ? searchIssueRefs(s, query, { include }) : searchIssues(s, {}).filter(include).slice(0, RECENT);
      return found.flatMap((issue): CommandItem<IssueRow>[] => {
        const project = s.get('projects', issue.projectId);
        if (!project) return [];
        const status = s.get('statuses', issue.statusId);
        const idText = formatIssueId(project.key, issue.number);
        return [{
          id: issue.id,
          label: `${idText} ${issue.title}`,
          content: (
            <>
              <span className="mr-1 font-mono text-xs text-faint">{idText}</span> {issue.title}
            </>
          ),
          value: issue,
          icon: status && <StatusIcon category={status.category} color={status.color} />,
        }];
      });
    },
    [query, exclude],
  );
  return (
    <CommandMenu
      label={request.label}
      placeholder="Search issues by ID or title…"
      items={items}
      onQueryChange={setQuery}
      emptyText="No issues match."
      selected={(item) => item.value.id === request.currentId}
      onSelect={(item) => {
        onDone();
        request.onPick(item.value);
      }}
    />
  );
}

/** The one mounted issue picker; without a usable anchor it hangs near the top centre of the window. */
export function IssuePickerHost() {
  const req = useIssuePickerRequest();
  const [fallback, setFallback] = useState<HTMLElement | null>(null);
  if (!req) return null;
  const anchored = !!req.anchor?.isConnected;
  return (
    <>
      <div ref={setFallback} aria-hidden="true" className="pointer-events-none fixed top-28 left-1/2 size-0" />
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) closeIssuePicker();
        }}
        anchor={anchored ? req.anchor : fallback}
        label={req.label}
        align={anchored ? 'start' : 'center'}
      >
        <IssuePicker request={req} onDone={closeIssuePicker} />
      </Popover>
    </>
  );
}

/** The issue and everything under it, through trashed sub-issues too (the mutator's loop check walks those). */
function withDescendants(s: MemoryStore, ids: string[]): Set<string> {
  const out = new Set<string>();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of s.find('issues', { parentId: id })) queue.push(child.id);
  }
  return out;
}

/**
 * "Set parent…" for these issues: offers every live issue except them and their descendants, then sets the parent on
 * each. A refusal (the pick would make a loop because someone moved an issue while the picker was open) is a toast.
 */
export function openParentPicker(s: MemoryStore, client: SyncClient, issueIds: string[], anchor: HTMLElement | null): void {
  const targets = issueIds.map((id) => s.get('issues', id)).filter((i): i is IssueRow => !!i && i.deletedAt === null);
  if (targets.length === 0) return;
  const parents = new Set(targets.map((t) => t.parentId));
  openIssuePicker({
    label: 'Set parent…',
    anchor,
    exclude: withDescendants(s, targets.map((t) => t.id)),
    currentId: parents.size === 1 ? [...parents][0] : null,
    onPick: (parent) => {
      for (const t of targets) {
        try {
          client.mutate('issue.update', { id: t.id, parentId: parent.id });
        } catch (e) {
          toast(messageOf(e));
        }
      }
    },
  });
}
