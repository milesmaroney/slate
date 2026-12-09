import { requireSession } from './auth/session';
import { seesEverything } from '../shared/access';
import { requireMembership, workspaceStub } from './directory';
import { isUuid } from '../shared/ids';
import type { Role } from '../shared/roles';
import type { Env } from './env';
import { HttpError, WORKSPACE_DELETED, assertSameOrigin } from './http';

export const MAX_FILE_BYTES = 26_214_400;

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
// The only types ever rendered in a page. SVG, HTML and everything else download.
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
// Control characters, zero-width and bidi format characters, line/paragraph separators, and path separators.
const UNSAFE_NAME_CHARS = /[\p{Cc}\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff/\\]/gu;

/** Object key for a file, derived only from the route's workspace and id, never from client-chosen paths. */
const keyFor = (workspaceId: string, id: string) => `ws/${workspaceId}/${id}`;

// Lowercase only, so the object key, the attachment id and the url all spell the id one way.
function fileId(raw: string): string | null {
  return isUuid(raw) && raw === raw.toLowerCase() ? raw : null;
}

/** Content-Type is untrusted input: keep the bare type/subtype, or fall back to octet-stream. */
function cleanMime(header: string | null): string {
  const essence = (header ?? '').split(';')[0].trim().toLowerCase();
  return essence.length <= 127 && MIME.test(essence) ? essence : 'application/octet-stream';
}

function cleanName(header: string | null): string {
  let name = header ?? '';
  try {
    name = decodeURIComponent(name);
  } catch {
    return 'file';
  }
  name = name.replace(UNSAFE_NAME_CHARS, '').trim();
  name = Array.from(name).slice(0, 200).join('').trim();
  return name === '' || /^\.+$/.test(name) ? 'file' : name;
}

/** RFC 5987 value: encodeURIComponent leaves ' ( ) * alone, and ' and * are not attr-chars. */
const encodeFilename = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export async function putFile(req: Request, env: Env, slug: string, rawId: string): Promise<Response> {
  assertSameOrigin(req, env);
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  const id = fileId(rawId);
  if (!id) throw new HttpError(400, 'invalid', 'File ids are lowercase UUIDs.');

  const length = req.headers.get('Content-Length');
  if (length === null || !/^\d+$/.test(length)) throw new HttpError(411, 'length_required', 'Send a Content-Length with the file.');
  const size = Number(length);
  if (size > MAX_FILE_BYTES) throw new HttpError(413, 'too_large', 'Files can be up to 25 MB.');
  // An empty file arrives with no body stream at all.
  const body = req.body ?? (size === 0 ? new Uint8Array(0) : null);
  if (!body) throw new HttpError(400, 'invalid', 'Send the file as the request body.');

  // FM-121: nothing new lands in a workspace that is being deleted (the delete sweeps R2 again at its end for an upload already past here).
  if (await workspaceStub(env, workspace.id).isDeleting()) throw new HttpError(404, 'not_found', WORKSPACE_DELETED);
  const key = keyFor(workspace.id, id);
  const exists = () => new HttpError(409, 'exists', 'A file with this id was already uploaded.');
  if (await env.FILES.head(key)) throw exists();

  const mime = cleanMime(req.headers.get('Content-Type'));
  const name = cleanName(req.headers.get('X-File-Name'));
  // etagDoesNotMatch '*' makes the put atomic: of two racing uploads to one id, the loser gets null.
  const stored = await env.FILES.put(key, body, {
    httpMetadata: { contentType: mime },
    customMetadata: { name },
    onlyIf: { etagDoesNotMatch: '*' },
  });
  if (!stored) throw exists();
  return Response.json({ url: `/api/w/${workspace.slug}/files/${id}`, r2Key: key, size: stored.size, mime, name }, { status: 201 });
}

/** If-None-Match: `*`, or a list of entity tags compared weakly. */
function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, '');
  return header.trim() === '*' || header.split(',').some((t) => bare(t) === bare(etag));
}

export async function getFile(req: Request, env: Env, slug: string, rawId: string): Promise<Response> {
  const session = await requireSession(req, env);
  const workspace = await requireMembership(env, session.userId, slug);
  const id = fileId(rawId);
  const object = id ? await env.FILES.get(keyFor(workspace.id, id)) : null;
  // SLATE-93 (FM-138): a file in a project the person can't see answers exactly like a missing one. Owners and admins see every project.
  if (object && id && !seesEverything(workspace.role as Role) && !(await workspaceStub(env, workspace.id).fileVisible(id, { userId: session.userId, role: workspace.role as Role }))) {
    await object.body.cancel();
    throw new HttpError(404, 'not_found', 'No such file.');
  }
  if (!object) throw new HttpError(404, 'not_found', 'No such file.');

  // Revalidate on every use: access can change, so the bytes are never served from a cache without asking (after the check above).
  const revalidate = 'private, no-cache';
  if (matchesEtag(req.headers.get('If-None-Match'), object.httpEtag)) {
    await object.body.cancel();
    return new Response(null, { status: 304, headers: { ETag: object.httpEtag, 'Cache-Control': revalidate } });
  }

  const stored = object.httpMetadata?.contentType ?? 'application/octet-stream';
  const inline = INLINE_IMAGES.has(stored);
  // Only raster images keep their type. Anything else is octet-stream so it can't be loaded as a same-origin
  // script, stylesheet or worker; the real type stays in R2 metadata and on the attachment row.
  const mime = inline ? stored : 'application/octet-stream';
  const disposition = inline ? 'inline' : 'attachment';
  const name = object.customMetadata?.name ?? 'file'; // sanitised when stored
  // Uploaded files are untrusted: never let one run in Slate's origin (FM-40).
  return new Response(object.body, {
    headers: {
      'Content-Type': mime,
      'Content-Length': String(object.size),
      'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeFilename(name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': revalidate,
      ETag: object.httpEtag,
    },
  });
}
