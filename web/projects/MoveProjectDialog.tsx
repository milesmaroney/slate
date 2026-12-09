import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import type { ProjectRow } from '../../shared/schema';
import { api } from '../api';
import { useSync } from '../sync/react';
import { Field, buttonClass, ghostButtonClass, inputClass } from '../ui/classes';
import { Dialog } from '../ui/primitives';
import { messageOf } from '../ui/toast';

/** The server's `MovePreview` (worker/workspace/do.ts). */
interface MovePreview {
  name: string;
  key: string;
  counts: { issues: number; comments: number; attachments: number; milestones: number; labels: number; views: number };
  cut: { relations: number; subIssues: number; workspaceViews: number };
  outsideLinks: number;
  /** People added to the restricted project who aren't in the previewed target. */
  accessLost: number;
}
interface Target {
  slug: string;
  name: string;
}
interface Move {
  id: string;
  step: string;
  error: string | null;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "a", "a and b", "a, b and c". */
const list = (parts: string[]) => (parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** What moves, in the dialog's words, zero parts left out. */
function movesLine(p: MovePreview): string {
  const c = p.counts;
  const parts = [
    c.issues && count(c.issues, 'issue'),
    c.comments && count(c.comments, 'comment'),
    c.attachments && count(c.attachments, 'attachment'),
    c.milestones && count(c.milestones, 'milestone'),
    c.labels && count(c.labels, 'label'),
    c.views && count(c.views, 'view'),
  ].filter((x): x is string => !!x);
  return parts.length ? `Moves ${list(parts)}, with their history. Issue ids stay the same.` : `Moves ${p.name} and its settings.`;
}

/** What the move cuts, or null when nothing reaches outside the project. */
function cutLine(p: MovePreview): string | null {
  const links = [p.cut.relations && count(p.cut.relations, 'relation'), p.cut.subIssues && count(p.cut.subIssues, 'sub-issue link')].filter((x): x is string => !!x);
  const sentences = [];
  if (links.length) sentences.push(`Cut: ${list(links)} to issues outside ${p.name}.`);
  const w = p.cut.workspaceViews;
  if (w) sentences.push(w === 1 ? '1 workspace view that names it stops matching it.' : `${w} workspace views that name it stop matching it.`);
  return sentences.length ? sentences.join(' ') : null;
}

/**
 * Project settings → "Move to another workspace…": the targets are the workspaces where this person is admin or
 * owner (FM-119). Says what moves and what is cut, then runs the move in one request; on `done` it opens the project
 * in its new workspace, on `failed` it shows why (nothing was moved).
 */
export function MoveProjectDialog({ project, onClose }: { project: ProjectRow; onClose(): void }) {
  const { workspace } = useSync();
  const navigate = useNavigate();
  /** `target`: the workspace `preview.accessLost` was counted against (SLATE-93). */
  const [data, setData] = useState<{ preview: MovePreview; targets: Target[]; target: string | null } | null>(null);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const previewedFor = data?.target ?? null;
  useEffect(() => {
    // Picking another workspace asks again, for who would lose access there.
    if (target && previewedFor === target) return;
    let current = true;
    const query = target ? `?target=${encodeURIComponent(target)}` : '';
    api<{ preview: MovePreview; targets: Target[]; target: string | null }>(`/api/w/${encodeURIComponent(workspace.slug)}/projects/${project.id}/move-preview${query}`).then(
      (r) => {
        if (!current) return;
        setData(r);
        setTarget((t) => t || (r.target ?? ''));
      },
      (e) => current && setError(messageOf(e)),
    );
    return () => {
      current = false;
    };
  }, [workspace.slug, project.id, target, previewedFor]);

  const chosen = data?.targets.find((t) => t.slug === target);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !chosen) return;
    setBusy(true);
    setError(null);
    const key = project.key;
    try {
      const { move } = await api<{ move: Move }>(`/api/w/${encodeURIComponent(workspace.slug)}/projects/${project.id}/move`, { json: { targetSlug: chosen.slug } });
      if (move.step === 'done') {
        onClose();
        void navigate({ to: '/w/$slug/p/$key', params: { slug: chosen.slug, key } });
        return;
      }
      setError(move.step === 'failed' ? (move.error ?? 'The move failed. Nothing was moved.') : 'The move is still finishing and will complete on its own. Check back in a few minutes.');
    } catch (err) {
      setError(messageOf(err));
    }
    setBusy(false);
  }

  const preview = data?.preview;
  const cut = preview && cutLine(preview);
  return (
    <Dialog title={`Move ${project.name} to another workspace`} onClose={() => !busy && onClose()}>
      <form onSubmit={submit}>
        {data && data.targets.length === 0 ? (
          <p className="text-sm leading-relaxed text-muted">You aren't an admin of another workspace. Create one first.</p>
        ) : (
          <>
            <Field label="Workspace">
              <select className={`${inputClass}`} value={target} onChange={(e) => setTarget(e.target.value)} disabled={!data || busy} autoFocus>
                {data?.targets.map((t) => (
                  <option key={t.slug} value={t.slug}>
                    {t.name}
                  </option>
                ))}
              </select>
            </Field>
            {preview && (
              <div className="flex flex-col gap-2 text-sm leading-relaxed text-pretty text-muted">
                <p>{movesLine(preview)}</p>
                {cut && <p>{cut}</p>}
                {preview.outsideLinks > 0 && (
                  <p>
                    {preview.outsideLinks === 1
                      ? '1 link to its files from outside the project will stop working.'
                      : `${preview.outsideLinks} links to its files from outside the project will stop working.`}
                  </p>
                )}
                {chosen && data?.target === chosen.slug && preview.accessLost > 0 && (
                  <p>
                    {preview.accessLost === 1
                      ? `1 person with access isn't in ${chosen.name} and will lose it.`
                      : `${preview.accessLost} people with access aren't in ${chosen.name} and will lose it.`}
                  </p>
                )}
                {chosen && (
                  <p>
                    Open tabs in {workspace.name} lose the project; it appears in {chosen.name}.
                  </p>
                )}
              </div>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-rose">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={ghostButtonClass} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {(!data || data.targets.length > 0) && (
            <button type="submit" className={buttonClass} disabled={busy || !chosen}>
              {busy ? 'Moving…' : 'Move project'}
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}
