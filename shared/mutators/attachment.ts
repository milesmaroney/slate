import * as v from 'valibot';
import { MutationError } from '../errors';
import type { AttachmentRow } from '../schema';
import type { Tx } from '../tx';
import { Id, defineMutator } from './common';
import { liveIssueOrThrow } from './issue';

export const ATTACHMENT_KINDS = ['file', 'link', 'pull_request', 'commit'] as const;
/** 25 MB. The upload endpoint enforces the same limit on the bytes themselves. */
export const MAX_ATTACHMENT_BYTES = 26_214_400;
const MAX_URL = 2048;
const MAX_META_JSON = 8000;
/** The only url shape a `file` attachment may carry: a file served by this app, never a foreign host. */
const FILE_URL = /^\/api\/w\/[^/]+\/files\/[0-9a-f-]{36}$/;

const AttachmentTitle = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, 'Title is required.'),
  v.maxLength(200, 'Title must be 200 characters or fewer.'),
);
const Meta = v.record(v.string(), v.unknown());

/** Returns the url to store: a file path as given, anything else in its canonical `URL.href` form. */
function checkUrl(kind: AttachmentRow['kind'], url: string): string {
  if (url.length > MAX_URL) throw new MutationError('invalid', `URL must be ${MAX_URL} characters or fewer.`);
  if (kind === 'file') {
    if (!FILE_URL.test(url)) throw new MutationError('invalid', "A file attachment's URL must be /api/w/<workspace>/files/<id>.");
    return url;
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(url.trim());
  } catch {
    // Falls through to the error below.
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new MutationError('invalid', 'URL must be a full http:// or https:// address.');
  }
  return parsed.href;
}

/** File fields belong to uploads only; an upload's url and key both name the attachment's own id. */
function checkFileFields(a: { id: string; kind: AttachmentRow['kind']; url: string; r2Key: string | null; size: number | null; mime: string | null }): void {
  if (a.kind !== 'file') {
    if (a.r2Key !== null || a.size !== null || a.mime !== null) {
      throw new MutationError('invalid', 'r2Key, size and mime are only for file attachments.');
    }
    return;
  }
  // The upload route only accepts lowercase ids, and the R2 key, the url and this row must spell the id one way.
  if (a.id !== a.id.toLowerCase()) throw new MutationError('invalid', "A file attachment's id must be lowercase.");
  const id = a.id;
  if (a.url.slice(a.url.lastIndexOf('/') + 1) !== id) {
    throw new MutationError('invalid', "A file attachment's URL must end in the attachment's own id.");
  }
  if (a.r2Key !== null && !new RegExp(`^ws/[^/]+/${id}$`).test(a.r2Key)) {
    throw new MutationError('invalid', "A file attachment's r2Key must be ws/<workspace>/<id>.");
  }
}

function checkMeta(meta: Record<string, unknown>): void {
  if (JSON.stringify(meta).length > MAX_META_JSON) throw new MutationError('invalid', `Attachment details must be ${MAX_META_JSON} characters or fewer.`);
}

function liveAttachment(tx: Tx, id: string): AttachmentRow {
  const attachment = tx.get('attachments', id);
  if (!attachment || attachment.deletedAt !== null) throw new MutationError('not_found', `No attachment with id ${id}.`);
  return attachment;
}

export const attachmentCreate = defineMutator({
  args: v.object({
    id: Id,
    issueId: Id,
    kind: v.picklist(ATTACHMENT_KINDS, `Attachment kind must be one of: ${ATTACHMENT_KINDS.join(', ')}.`),
    title: AttachmentTitle,
    url: v.string(),
    r2Key: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(300))), null),
    size: v.optional(
      v.nullable(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(0, 'File size must be between 0 and 25 MB.'),
          v.maxValue(MAX_ATTACHMENT_BYTES, 'File size must be 25 MB or less.'),
        ),
      ),
      null,
    ),
    mime: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(200))), null),
    meta: v.optional(Meta, {}),
  }),
  run({ tx, now }, a) {
    liveIssueOrThrow(tx, a.issueId);
    const url = checkUrl(a.kind, a.url);
    checkFileFields({ ...a, url });
    checkMeta(a.meta);
    tx.insert('attachments', {
      id: a.id,
      issueId: a.issueId,
      kind: a.kind,
      title: a.title,
      url,
      r2Key: a.r2Key,
      size: a.size,
      mime: a.mime,
      meta: a.meta,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
  },
});

/** Allowed on a trashed issue, like relation.delete (FM-41): removing a reference is not editing the issue. */
export const attachmentDelete = defineMutator({
  args: v.object({ id: Id }),
  run({ tx, now }, a) {
    const attachment = tx.get('attachments', a.id);
    if (!attachment) throw new MutationError('not_found', `No attachment with id ${a.id}.`);
    if (attachment.deletedAt === null) tx.update('attachments', a.id, { deletedAt: now });
  },
});

/** Merges keys into `meta` (GitHub PR state, say). Keys not mentioned are kept. */
export const attachmentUpdateMeta = defineMutator({
  args: v.object({ id: Id, meta: Meta }),
  run({ tx }, a) {
    const attachment = liveAttachment(tx, a.id);
    const meta = { ...attachment.meta, ...a.meta };
    checkMeta(meta);
    tx.update('attachments', a.id, { meta });
  },
});
