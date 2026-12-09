import { newId } from '../../shared/ids';
import type { AttachmentRow } from '../../shared/schema';
import { api } from '../api';
import type { SyncClient } from '../sync/client';
import type { Replica } from '../sync/replica';
import { dismissToast, messageOf, toast } from '../ui/toast';

export interface UploadContext {
  slug: string;
  issueId: string;
  client: SyncClient;
  /** Reads back the attachment row the mutation created. */
  replica: Replica;
}

interface Uploaded {
  url: string;
  r2Key: string;
  size: number;
  mime: string;
  name: string;
}

/** Raster images render inline (the server serves only these as `inline`); everything else is a download. */
export const isInlineImage = (file: File): boolean => /^image\/(png|jpeg|gif|webp|avif)$/.test(file.type);

/**
 * Stores `file` in R2 under a fresh id, then records it as a `file` attachment of the issue with that same id. Shows
 * "Uploading name…" meanwhile; a failure becomes a toast and rejects.
 */
export async function uploadFile(file: File, ctx: UploadContext): Promise<AttachmentRow> {
  const id = newId();
  const key = `upload-${id}`;
  toast(`Uploading ${file.name}…`, { key, polite: true, persistent: true });
  try {
    const up = await api<Uploaded>(`/api/w/${encodeURIComponent(ctx.slug)}/files/${id}`, {
      method: 'PUT',
      body: file,
      headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) },
    });
    ctx.client.mutate('attachment.create', { id, issueId: ctx.issueId, kind: 'file', title: up.name, url: up.url, r2Key: up.r2Key, size: up.size, mime: up.mime });
    dismissToast(key);
    return ctx.replica.view.get('attachments', id)!;
  } catch (e) {
    dismissToast(key);
    toast(`Could not upload ${file.name}: ${messageOf(e)}`);
    throw e;
  }
}
