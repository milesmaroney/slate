import { useRef, useState, useSyncExternalStore, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { newId } from '../../shared/ids';
import { defaultLinkTitle, inferLinkKind } from '../../shared/links';
import { live } from '../../shared/mutators/common';
import { MAX_ATTACHMENT_BYTES } from '../../shared/mutators/attachment';
import type { AttachmentRow, IssueRow } from '../../shared/schema';
import { slateFileSrc, safeHref } from '../editor/urls';
import { uploadFile } from '../editor/upload';
import { useSync, useView } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf, toast } from '../ui/toast';
import { RemoveIcon, sectionButtonClass } from './Relations';

/** Raster images only: the file route serves just these inline (FM-40), so nothing else can be a thumbnail. */
const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;

const KIND_LABEL: Record<AttachmentRow['kind'], string> = { file: 'File', link: 'Link', pull_request: 'Pull request', commit: 'Commit' };

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** `meta.state` as text, when an integration recorded one (a pull request's "open", "merged", "closed"). */
function stateOf(a: AttachmentRow): string | null {
  const state = a.meta.state;
  return typeof state === 'string' && state.trim() ? state.trim() : null;
}

const STATE_TONE: Record<string, string> = { open: 'text-mint', merged: 'text-violet', closed: 'text-rose', draft: 'text-faint' };

/** A thumbnail is shown only for a raster image served from Slate's own file URL. */
const thumbnailOf = (a: AttachmentRow): string | null => (a.kind === 'file' && a.mime && RASTER.test(a.mime) ? slateFileSrc(a.url) : null);

/** Schemes that take no "//" but are still schemes, so "javascript:alert(1)" is never read as a host. */
const OPAQUE_SCHEMES = /^(javascript|vbscript|data|mailto|tel|sms|file|about|blob):/i;

/**
 * A URL as typed: "docs.example.com/x" and "localhost:8787/x" get https://; "x://…" and the opaque schemes above stay
 * as they are, and the mutator refuses anything but http and https (the form shows why). The kind and default title
 * come from `shared/links`, as for MCP `attach_link`.
 */
function linkArgs(issueId: string, rawUrl: string, rawTitle: string) {
  const trimmed = rawUrl.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || OPAQUE_SCHEMES.test(trimmed);
  const url = hasScheme ? trimmed : `https://${trimmed}`;
  return { id: newId(), issueId, kind: inferLinkKind(url), title: rawTitle.trim() || defaultLinkTitle(url), url };
}

/** URL plus optional title; Enter attaches. Inline in the section, or inside the palette's Attach link dialog. */
function LinkForm({ issueId, layout, onDone }: { issueId: string; layout: 'inline' | 'dialog'; onDone(): void }) {
  const { client } = useSync();
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const editUrl = (next: string) => {
    setUrl(next);
    setError(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    try {
      client.mutate('attachment.create', linkArgs(issueId, url, title));
      onDone();
    } catch (err) {
      setError(messageOf(err));
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (layout === 'inline' && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onDone();
    }
  };
  const errorText = error && (
    <p role="alert" className="mt-2 text-xs text-rose">
      {error}
    </p>
  );
  if (layout === 'dialog') {
    return (
      <form onSubmit={submit}>
        <Field label="URL">
          <input autoFocus aria-label="Link URL" className={inputClass} placeholder="https://" value={url} onChange={(e) => editUrl(e.target.value)} />
        </Field>
        <Field label="Title (optional)">
          <input aria-label="Link title" className={inputClass} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        {errorText}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onDone}>
            Cancel
          </button>
          <button type="submit" className={buttonClass} disabled={!url.trim()}>
            Attach
          </button>
        </div>
      </form>
    );
  }
  const field = 'min-w-0 rounded-md border border-line bg-wash/5 px-2.5 py-1.5 text-base text-fg outline-none placeholder:text-faint focus:border-violet/70 md:text-sm';
  return (
    <form onSubmit={submit} onKeyDown={onKeyDown} className="glass mb-2 p-2">
      <div className="flex flex-col gap-2 sm:flex-row">
        <input autoFocus aria-label="Link URL" placeholder="Paste a link: https://…" className={`${field} flex-[2]`} value={url} onChange={(e) => editUrl(e.target.value)} />
        <input aria-label="Link title" placeholder="Title (optional)" className={`${field} flex-1`} value={title} onChange={(e) => setTitle(e.target.value)} />
        <div className="flex shrink-0 gap-1.5">
          <button type="submit" disabled={!url.trim()} className="rounded-md bg-violet/90 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-violet disabled:opacity-40">
            Add
          </button>
          <button type="button" onClick={onDone} className="rounded-md px-2.5 py-1.5 text-xs text-muted transition hover:bg-wash/5 hover:text-fg">
            Cancel
          </button>
        </div>
      </div>
      {errorText}
    </form>
  );
}

function UploadIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 8V1.5M3.25 4.25 6 1.5l2.75 2.75M1.5 8.5v1a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-1" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M5 7a2.5 2.5 0 0 0 3.5 0l1.75-1.75a2.47 2.47 0 0 0-3.5-3.5l-.6.6M7 5a2.5 2.5 0 0 0-3.5 0L1.75 6.75a2.47 2.47 0 0 0 3.5 3.5l.6-.6" />
    </svg>
  );
}

/** The card's icon: a page for files, a globe for links (no favicon: no request to a foreign host), git marks for PRs and commits. */
function KindIcon({ kind }: { kind: AttachmentRow['kind'] }) {
  const common = { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  if (kind === 'file') {
    return (
      <svg {...common}>
        <path d="M9 1.75H4.5a1.25 1.25 0 0 0-1.25 1.25v10a1.25 1.25 0 0 0 1.25 1.25h7A1.25 1.25 0 0 0 12.75 13V5.5L9 1.75Z" />
        <path d="M9 1.75V5.5h3.75" />
      </svg>
    );
  }
  if (kind === 'pull_request') {
    return (
      <svg {...common}>
        <circle cx="4.5" cy="3.5" r="1.5" />
        <circle cx="4.5" cy="12.5" r="1.5" />
        <circle cx="11.5" cy="12.5" r="1.5" />
        <path d="M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7M8.5 3 7 4.5 8.5 6" />
      </svg>
    );
  }
  if (kind === 'commit') {
    return (
      <svg {...common}>
        <circle cx="8" cy="8" r="2.5" />
        <path d="M1.5 8h4M10.5 8h4" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M1.75 8h12.5M8 1.75c1.8 1.7 2.6 3.9 2.6 6.25S9.8 12.55 8 14.25C6.2 12.55 5.4 10.35 5.4 8S6.2 3.45 8 1.75Z" />
    </svg>
  );
}

function AttachmentCard({ a, canRemove, onRemove }: { a: AttachmentRow; canRemove: boolean; onRemove(a: AttachmentRow): void }) {
  const href = safeHref(a.url);
  const thumb = thumbnailOf(a);
  const state = stateOf(a);
  const detail =
    a.kind === 'file' ? (a.size !== null ? formatBytes(a.size) : 'File') : a.kind === 'link' ? hostOf(a.url) : null;
  const body = (
    <>
      {thumb && (
        <span className="block h-28 overflow-hidden border-b border-line bg-wash/[0.03]">
          <img src={thumb} alt={a.title} loading="lazy" decoding="async" className="size-full object-cover transition duration-300 ease-out-quint group-hover/att:scale-[1.03]" />
        </span>
      )}
      <span className="flex min-w-0 items-center gap-2.5 px-3 py-2.5">
        {!thumb && (
          <span className={`grid size-8 shrink-0 place-items-center rounded-lg bg-wash/[0.05] ${a.kind === 'pull_request' || a.kind === 'commit' ? 'text-violet' : 'text-muted'}`}>
            <KindIcon kind={a.kind} />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-fg">{a.title}</span>
          <span className="flex min-w-0 items-center gap-1.5 truncate text-xs text-faint">
            {(a.kind === 'pull_request' || a.kind === 'commit') && <span className="text-muted">{KIND_LABEL[a.kind]}</span>}
            {state && (
              <>
                <span aria-hidden="true">·</span>
                <span className={STATE_TONE[state.toLowerCase()] ?? 'text-muted'}>{state}</span>
              </>
            )}
            {detail && <span className="tabular truncate">{detail}</span>}
          </span>
        </span>
      </span>
    </>
  );
  const cardClass = 'glass block overflow-hidden outline-none transition hover:border-wash/15 focus-visible:ring-2 focus-visible:ring-violet/60';
  return (
    <li className="group/att relative min-w-0">
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className={cardClass}>
          {body}
        </a>
      ) : (
        <div className={cardClass}>{body}</div>
      )}
      {canRemove && (
        <button
          type="button"
          aria-label={`Remove attachment ${a.title}`}
          title="Remove"
          onClick={() => onRemove(a)}
          className="absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-md bg-ink-2/80 text-faint opacity-0 outline-none backdrop-blur transition group-hover/att:opacity-100 hover:text-fg focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-violet/60 pointer-coarse:opacity-70"
        >
          <RemoveIcon />
        </button>
      )}
    </li>
  );
}

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

/**
 * The issue's attachments, under its relations: files (a thumbnail for raster images), links, pull requests and commits
 * as cards that open in a new tab. On the page (not in the trash): "Upload" opens a file picker, files dropped anywhere
 * on the section upload too (it highlights while files are over it), and "Add link" opens an inline URL form. Each
 * card's × removes it, except while the issue is in the trash (the page is read-only then; MCP can still remove).
 */
export function Attachments({ issue, mode, readOnly }: { issue: IssueRow; mode: 'page' | 'peek'; readOnly: boolean }) {
  const { client, replica, workspace } = useSync();
  const items = useView((s) => live(s.find('attachments', { issueId: issue.id })).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)), [issue.id]);
  const [linking, setLinking] = useState(false);
  const [dragDepth, setDragDepth] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const linkButton = useRef<HTMLButtonElement>(null);
  const compact = mode === 'peek';
  const canAdd = !compact && !readOnly;
  if (items.length === 0 && !canAdd) return null;
  const dragging = canAdd && dragDepth > 0;
  // Thumbnails line up in their own grid, so a tall image card never leaves gaps among the one-line cards.
  const images = items.filter((a) => thumbnailOf(a) !== null);
  const others = items.filter((a) => thumbnailOf(a) === null);

  const upload = (files: Iterable<File>) => {
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast(`${file.name} is larger than 25 MB.`);
        continue;
      }
      uploadFile(file, { slug: workspace.slug, issueId: issue.id, client, replica }).catch(() => {}); // uploadFile shows the error
    }
  };
  const remove = (a: AttachmentRow) => {
    try {
      client.mutate('attachment.delete', { id: a.id });
    } catch (e) {
      toast(messageOf(e));
    }
  };
  const closeLink = () => {
    setLinking(false);
    requestAnimationFrame(() => linkButton.current?.focus());
  };
  const drop = canAdd
    ? {
        onDragEnter: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setDragDepth((d) => d + 1);
        },
        onDragOver: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        },
        onDragLeave: (e: DragEvent) => {
          if (hasFiles(e)) setDragDepth((d) => Math.max(0, d - 1));
        },
        onDrop: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setDragDepth(0);
          upload(Array.from(e.dataTransfer.files));
        },
      }
    : {};

  return (
    <section
      aria-label="Attachments"
      data-dragging={dragging ? 'true' : undefined}
      className={`relative rounded-[14px] ${compact ? 'mt-5' : 'mt-6'}`}
      {...drop}
    >
      <div className="mb-2 flex min-h-7 items-center gap-1">
        <h2 className="mr-auto text-sm font-semibold text-muted">Attachments</h2>
        {canAdd && (
          <>
            <button type="button" className={sectionButtonClass} onClick={() => fileInput.current?.click()}>
              <UploadIcon />
              Upload
            </button>
            {!linking && (
              <button ref={linkButton} type="button" className={sectionButtonClass} onClick={() => setLinking(true)}>
                <LinkIcon />
                Add link
              </button>
            )}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => {
                upload(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          </>
        )}
      </div>
      {linking && canAdd && <LinkForm issueId={issue.id} layout="inline" onDone={closeLink} />}
      {images.length > 0 && (
        <ul aria-label="Images" className={`grid gap-2 ${compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3'} ${others.length ? 'mb-2' : ''}`}>
          {images.map((a) => (
            <AttachmentCard key={a.id} a={a} canRemove={!readOnly} onRemove={remove} />
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul aria-label="Files and links" className={`grid gap-2 ${compact ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'}`}>
          {others.map((a) => (
            <AttachmentCard key={a.id} a={a} canRemove={!readOnly} onRemove={remove} />
          ))}
        </ul>
      )}
      {items.length === 0 && canAdd && !linking && (
        <p className="rounded-[14px] border border-dashed border-line px-4 py-3 text-xs text-faint">Drop files here to attach them.</p>
      )}
      {dragging && (
        <div
          role="status"
          className="pointer-events-none absolute -inset-2 grid place-items-center rounded-[18px] border-2 border-dashed border-violet/70 bg-violet/[0.12] backdrop-blur-[2px] animate-fade-in"
        >
          <span className="popover px-3 py-1.5 text-sm text-fg">Drop files to attach</span>
        </div>
      )}
    </section>
  );
}

/** The palette's Attach link…: one dialog for the workspace, opened through `openAttachLink`. */
let attachTarget: string | null = null;
const attachListeners = new Set<() => void>();
const emitAttach = () => attachListeners.forEach((fn) => fn());

export function openAttachLink(issueId: string): void {
  attachTarget = issueId;
  emitAttach();
}

function closeAttachLink(): void {
  attachTarget = null;
  emitAttach();
}

export function AttachLinkHost() {
  const issueId = useSyncExternalStore(
    (fn) => {
      attachListeners.add(fn);
      return () => {
        attachListeners.delete(fn);
      };
    },
    () => attachTarget,
  );
  if (!issueId) return null;
  return (
    <Dialog title="Attach link" onClose={closeAttachLink}>
      <LinkForm issueId={issueId} layout="dialog" onDone={closeAttachLink} />
    </Dialog>
  );
}
