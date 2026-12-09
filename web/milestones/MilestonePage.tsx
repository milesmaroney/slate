import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { milestoneProgress } from '../../shared/queries';
import type { MilestoneRow, ProjectRow } from '../../shared/schema';
import { MarkdownEditor } from '../editor';
import { copyText } from '../issues/copy';
import { MilestoneIcon } from '../issues/pickers/icons';
import { dateChoices, dateHint, parseDate } from '../issues/pickers/options';
import { IssuesView, useProject } from '../projects/ProjectIssues';
import { useSync, useView } from '../sync/react';
import { EditableText } from '../ui/EditableText';
import { CommandMenu, Menu, Popover } from '../ui/primitives';
import { EmptyState } from '../ui/screens';
import { messageOf, toast } from '../ui/toast';
import { DotsIcon, dueLine, isOverdue } from './MilestoneCard';
import { MilestoneBurndown } from './MilestoneBurndown';
import { DeleteMilestoneDialog } from './MilestoneDialog';
import { longDate, shortDate } from './dates';
import { ProgressRing, progressCounts } from './ProgressRing';

/** `/p/$key/m/$milestoneId`: one of the project's milestones. A deleted or unknown one says so, with a way back. */
export function MilestonePage() {
  const { milestoneId } = useParams({ from: '/w/$slug/p/$key/m/$milestoneId' });
  const project = useProject();
  const { workspace } = useSync();
  const milestone = useView(
    (s) => {
      const m = s.get('milestones', milestoneId);
      return m && m.deletedAt === null && m.projectId === project.id ? m : undefined;
    },
    [milestoneId, project.id],
  );
  if (!milestone) {
    return (
      <EmptyState title="Milestone not found">
        It may have been deleted.{' '}
        <Link to="/w/$slug/p/$key/milestones" params={{ slug: workspace.slug, key: project.key }} className="text-violet underline-offset-2 hover:underline">
          Back to milestones
        </Link>
      </EmptyState>
    );
  }
  return <MilestoneView key={milestone.id} project={project} milestone={milestone} />;
}

const say = (e: unknown) => toast(messageOf(e));

/**
 * The milestone's header (ring, editable name, dates, counts, description) over its issues: the project collection
 * filtered to the milestone, with every display option. New issue preselects the milestone, and so does the palette.
 */
function MilestoneView({ project, milestone }: { project: ProjectRow; milestone: MilestoneRow }) {
  const { client, workspace } = useSync();
  const progress = useView((s) => milestoneProgress(s, milestone.id), [milestone.id]);
  const update = (patch: Partial<Pick<MilestoneRow, 'name' | 'description' | 'startDate' | 'targetDate'>>): boolean => {
    try {
      client.mutate('milestone.update', { id: milestone.id, ...patch });
      return true;
    } catch (e) {
      say(e);
      return false;
    }
  };
  const overdue = isOverdue(milestone, progress);
  const due = dueLine(milestone, progress);

  // One scroller for the page: when the header and the burndown leave the list less than 60% of the screen (a laptop,
  // a phone), the page scrolls and the list keeps a usable height with its own scroll.
  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <section aria-label="Milestone" className="relative shrink-0 overflow-hidden border-b border-line px-4 pt-4 pb-5 md:px-6 md:pt-5">
        {/* A faint mint wash behind the ring, the page's one accent. */}
        <span aria-hidden="true" className="pointer-events-none absolute -top-24 -left-16 size-72 rounded-full bg-mint/[0.07] blur-3xl" />
        <nav aria-label="Breadcrumb" className="relative mb-3 flex items-center gap-1.5 text-xs text-faint">
          <Link to="/w/$slug/p/$key/milestones" params={{ slug: workspace.slug, key: project.key }} className="rounded outline-none transition hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60">
            Milestones
          </Link>
          <span aria-hidden="true">/</span>
          <span className="truncate text-muted" aria-current="page">
            {milestone.name}
          </span>
        </nav>
        <div className="relative flex items-start gap-4 md:gap-6">
          <ProgressRing progress={progress} label={`${milestone.name} progress`} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <MilestoneIcon className="shrink-0" />
              <EditableText
                label="Milestone name"
                value={milestone.name}
                onCommit={(name) => name.trim() !== '' && update({ name: name.trim() })}
                className="-mx-1.5 min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-0.5 text-xl font-semibold tracking-tight outline-none transition hover:bg-wash/[0.04] focus:bg-wash/[0.05] focus:ring-2 focus:ring-violet/40 md:text-2xl"
              />
              <MilestoneActions milestone={milestone} project={project} />
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
              <DateChip label="Start date" value={milestone.startDate} onPick={(startDate) => update({ startDate })} />
              <span aria-hidden="true" className="text-faint">
                →
              </span>
              <DateChip label="Target date" value={milestone.targetDate} warn={overdue} onPick={(targetDate) => update({ targetDate })} />
              <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-line" />
              <span className="text-muted tabular">{progressCounts(progress)}</span>
              {progress.open > 0 && <span className="text-faint tabular">· {progress.open} open</span>}
              {due && <span className={`tabular ${due.tone}`}>· {due.text}</span>}
            </div>
            <MarkdownEditor
              key={`milestone-description-${milestone.id}`}
              label="Milestone description"
              value={milestone.description}
              placeholder="Add a description, or type / for blocks"
              onSave={(description) => update({ description })}
              compact
              className="mt-3 max-h-[24vh] max-w-3xl overflow-y-auto text-sm"
            />
          </div>
        </div>
      </section>
      <section aria-label="Burndown" className="shrink-0 border-b border-line px-4 py-3 md:px-6">
        <MilestoneBurndown milestone={milestone} project={project} />
      </section>
      <div className="min-h-[60vh] flex-1">
        <IssuesView project={project} milestoneId={milestone.id} emptyText="Press M on an issue to add it here, or create one with New issue." />
      </div>
    </div>
  );
}

const chipClass =
  'flex items-center gap-1.5 rounded-md border border-line px-2 py-1 tabular outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60 data-[state=open]:bg-wash/5';

/**
 * A milestone date as a chip that opens the same quick dates as an issue's due date (Today, Tomorrow, Next week,
 * In 2 weeks, Clear), or takes a typed YYYY-MM-DD. Accessible name "<Label>: <date>" or "<Label>: None".
 */
function DateChip({ label, value, warn, onPick }: { label: string; value: string | null; warn?: boolean; onPick(date: string | null): boolean }) {
  const [open, setOpen] = useState(false);
  const items = dateChoices(new Date()).map((o) => ({ id: o.label, label: o.label, value: o.date, hint: o.date ? dateHint(o.date) : undefined }));
  const pick = (date: string | null) => {
    if (onPick(date)) setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      label={`Set ${label.toLowerCase()}`}
      trigger={
        <button type="button" aria-label={`${label}: ${value ? longDate(value) : 'None'}`} className={`${chipClass} ${warn ? 'text-amber' : value ? 'text-fg' : 'text-faint'}`}>
          {value ? shortDate(value) : label}
        </button>
      }
    >
      <CommandMenu<string | null>
        label={`Set ${label.toLowerCase()}`}
        placeholder={`Set ${label.toLowerCase()}…`}
        items={items}
        selected={(item) => item.value !== null && item.value === value}
        onSelect={(item) => pick(item.value)}
        createLabel={(q) => `Set ${label.toLowerCase()} to ${q}`}
        onCreate={(q) => {
          const date = parseDate(q);
          if (date) pick(date);
          else toast('Enter a date as YYYY-MM-DD, for example 2026-12-31.');
        }}
      />
    </Popover>
  );
}

/** Copy link and Delete (with a confirm). Deleting leaves for the Milestones tab first, then deletes. */
function MilestoneActions({ milestone, project }: { milestone: MilestoneRow; project: ProjectRow }) {
  const { client, workspace } = useSync();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const deleting = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const remove = async () => {
    await navigate({ to: '/w/$slug/p/$key/milestones', params: { slug: workspace.slug, key: project.key } });
    try {
      client.mutate('milestone.delete', { id: milestone.id });
    } catch (e) {
      say(e);
    }
  };
  return (
    <>
      <Menu.Root>
        <Menu.Trigger asChild>
          <button
            ref={trigger}
            type="button"
            aria-label="Milestone actions"
            className="grid size-7 shrink-0 place-items-center rounded-md text-muted outline-none transition hover:bg-wash/5 hover:text-fg focus-visible:ring-2 focus-visible:ring-violet/60"
          >
            <DotsIcon />
          </button>
        </Menu.Trigger>
        <Menu.Content
          align="end"
          onCloseAutoFocus={(e) => {
            if (!deleting.current) return;
            deleting.current = false;
            e.preventDefault();
            trigger.current?.focus();
            setConfirming(true);
          }}
        >
          <Menu.Item onSelect={() => void copyText(window.location.href.replace(/\?.*$/, ''))}>Copy link</Menu.Item>
          <Menu.Separator />
          <Menu.Item onSelect={() => (deleting.current = true)} className="data-[highlighted]:text-rose">
            Delete
          </Menu.Item>
        </Menu.Content>
      </Menu.Root>
      {confirming && <DeleteMilestoneDialog milestone={milestone} onClose={() => setConfirming(false)} onDeleted={() => void remove()} />}
    </>
  );
}
