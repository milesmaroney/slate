import { useRef, useState, type KeyboardEvent } from 'react';
import { PROJECT_COLORS } from '../../shared/defaults';
import { newId } from '../../shared/ids';
import { issueTypesList } from '../../shared/queries';
import { ISSUE_TYPE_ICONS, type IssueTypeIcon, type IssueTypeRow } from '../../shared/schema';
import { AdminOnly } from '../app/AdminOnly';
import { TYPE_ICON_LABEL, TypeIcon } from '../issues/pickers/icons';
import { useSync, useView } from '../sync/react';
import { ColorButton } from '../ui/ColorPicker';
import { AddRow, NO_USAGE, attempt, usageBy, attemptOrToast, DeleteButton, MoveIssuesDialog, NameField, SortableRow, SortableRows, RowEnd, UsageCount, iconButtonClass, moveNeighbours } from '../ui/SettingsRows';
import { Popover } from '../ui/primitives';

const LAST_TYPE = 'There must be at least one issue type.';

/**
 * The workspace's issue types: drag to reorder, an icon and a colour each, inline rename, and delete into a
 * replacement type (its issues move there). The last type can't be deleted.
 */
export function IssueTypesEditor() {
  const { client } = useSync();
  const types = useView(issueTypesList, []);
  // Trashed issues move on delete too; the row counts live ones.
  const usage = useView((s) => usageBy(s.find('issues'), (i) => i.typeId), []);
  const [deleting, setDeleting] = useState<IssueTypeRow | null>(null);
  const ids = types.map((t) => t.id);

  return (
    <AdminOnly>
      <div>
        <SortableRows
          label="Issue types"
          ids={ids}
          nameOf={(id) => types.find((t) => t.id === id)?.name ?? 'type'}
          onMove={(from, to) => attemptOrToast(() => client.mutate('issueType.reorder', { id: ids[from], ...moveNeighbours(ids, from, to) }))}
        >
          {types.map((t) => (
            <SortableRow key={t.id} id={t.id} name={t.name}>
              <IconButton type={t} onPick={(icon) => attemptOrToast(() => client.mutate('issueType.update', { id: t.id, icon }))} />
              <ColorButton color={t.color} label={`Colour of ${t.name}`} onPick={(color) => attemptOrToast(() => client.mutate('issueType.update', { id: t.id, color }))} />
              <NameField name={t.name} label={`Name of ${t.name}`} onCommit={(name) => attemptOrToast(() => client.mutate('issueType.update', { id: t.id, name }))} />
              <RowEnd>
                <UsageCount count={usage.get(t.id)?.live ?? 0} />
                <DeleteButton name={t.name} reason={types.length === 1 ? LAST_TYPE : null} onClick={() => setDeleting(t)} />
              </RowEnd>
            </SortableRow>
          ))}
        </SortableRows>
        <AddRow
          label="Add issue type"
          inset
          inputLabel="New issue type name"
          placeholder="Issue type name"
          onCreate={(name) =>
            attempt(() => client.mutate('issueType.create', { id: newId(), name, icon: 'check', color: PROJECT_COLORS[types.length % PROJECT_COLORS.length] }))
          }
        />
        {deleting && (
          <MoveIssuesDialog
            title="Delete issue type"
            name={deleting.name}
            usage={usage.get(deleting.id) ?? NO_USAGE}
            options={types.filter((t) => t.id !== deleting.id).map((t) => ({ id: t.id, label: t.name }))}
            defaultId={types.find((t) => t.id !== deleting.id)?.id ?? ''}
            confirmLabel="Delete issue type"
            onConfirm={(replacementTypeId) => attempt(() => client.mutate('issueType.delete', { id: deleting.id, replacementTypeId }))}
            onClose={() => setDeleting(null)}
          />
        )}
      </div>
    </AdminOnly>
  );
}

/** The type's glyph; opens a grid of the icons to pick from (a radio group: arrow keys move, Enter or Space picks). */
function IconButton({ type, onPick }: { type: IssueTypeRow; onPick(icon: IssueTypeIcon): void }) {
  const [open, setOpen] = useState(false);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = refs.current.findIndex((el) => el === document.activeElement);
    const cols = 6;
    const n = ISSUE_TYPE_ICONS.length;
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, ArrowDown: at + cols, ArrowUp: at - cols, Home: 0, End: n - 1 }[e.key];
    if (at < 0 || next === undefined) return;
    e.preventDefault();
    refs.current[Math.min(n - 1, Math.max(0, next))]?.focus();
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      label="Icon"
      trigger={
        <button type="button" aria-label={`Icon of ${type.name}`} data-icon={type.icon} className={`${iconButtonClass} data-[state=open]:bg-wash/[0.07]`}>
          <TypeIcon icon={type.icon} color={type.color} />
        </button>
      }
    >
      <div role="radiogroup" aria-label="Icons" className="grid grid-cols-6 gap-1 p-1.5" onKeyDown={onKeyDown}>
        {ISSUE_TYPE_ICONS.map((icon, i) => {
          const checked = icon === type.icon;
          return (
            <button
              key={icon}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={TYPE_ICON_LABEL[icon]}
              title={TYPE_ICON_LABEL[icon]}
              tabIndex={checked ? 0 : -1}
              onClick={() => {
                setOpen(false);
                if (!checked) onPick(icon);
              }}
              className={`grid aspect-square place-items-center rounded-lg outline-none transition hover:bg-wash/[0.08] focus-visible:ring-2 focus-visible:ring-violet/60 ${
                checked ? 'bg-wash/[0.08] ring-1 ring-wash/15' : ''
              }`}
            >
              <TypeIcon icon={icon} color={checked ? type.color : 'var(--color-muted)'} className="size-4" />
            </button>
          );
        })}
      </div>
    </Popover>
  );
}
