import { useEffect } from 'react';
import { labelColorFor } from '../../../shared/defaults';
import { newId } from '../../../shared/ids';
import type { IssueRow } from '../../../shared/schema';
import { canAdmin, useRole } from '../../app/useRole';
import { useSync, useView } from '../../sync/react';
import { CommandMenu, type CommandItem } from '../../ui/primitives';
import { messageOf, toast } from '../../ui/toast';
import { PICKER_LABELS, createPatch, isCurrent, pickerItems, sharedProject } from './options';
import { applyPatch, closePicker, type IssuePatch, type PickerRequest } from './target';

const say = (e: unknown) => toast(messageOf(e));

export function PropertyPicker({ request }: { request: PickerRequest }) {
  const { kind, issueIds } = request;
  const { client, replica, me } = useSync();
  const view = useView(
    (s) => {
      const issues = issueIds.map((id) => s.get('issues', id)).filter((i): i is IssueRow => !!i && i.deletedAt === null);
      return { issues, items: pickerItems(kind, s, issues, me.user.id) };
    },
    [kind, issueIds, me.user.id],
  );
  const { issues, items } = view;
  const admin = canAdmin(useRole());

  // Every target issue was deleted or trashed while the picker was open.
  useEffect(() => {
    if (issues.length === 0) closePicker();
  }, [issues.length]);

  const apply = (patch: IssuePatch): boolean => {
    try {
      applyPatch(client, replica.view, issueIds, patch);
      return true;
    } catch (e) {
      say(e);
      return false;
    }
  };

  const multi = kind === 'labels';
  const onSelect = (item: CommandItem<IssuePatch>) => {
    apply(item.value);
    if (!multi) closePicker();
  };

  let onCreate: ((query: string) => void) | undefined;
  let createLabel: ((query: string) => string) | undefined;
  // A selection across projects would create a workspace label, which only admins may (SLATE-93).
  if (kind === 'labels' && (admin || sharedProject(issues) !== null)) {
    createLabel = (q) => `Create label "${q}"`;
    onCreate = (name) => {
      const id = newId();
      try {
        client.mutate('label.create', { id, name, color: labelColorFor(name), projectId: sharedProject(issues) });
      } catch (e) {
        say(e);
        return;
      }
      apply({ addLabelIds: [id] });
    };
  } else if (kind === 'estimate' || kind === 'due') {
    createLabel = (q) => (kind === 'estimate' ? `Set estimate to ${q}` : `Set due date to ${q}`);
    onCreate = (q) => {
      const r = createPatch(kind, q);
      if ('error' in r) toast(r.error);
      else if (apply(r.patch)) closePicker();
    };
  }

  const { title, placeholder } = PICKER_LABELS[kind];
  return (
    <CommandMenu
      label={title}
      placeholder={placeholder}
      items={items}
      selected={(item) => isCurrent(replica.view, issues, item.value)}
      onSelect={onSelect}
      onCreate={onCreate}
      createLabel={createLabel}
      keepOpen={multi}
    />
  );
}
