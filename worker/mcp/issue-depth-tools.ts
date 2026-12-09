import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { MutationError } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { defaultLinkTitle, inferLinkKind } from '../../shared/links';
import type { MemoryStore } from '../../shared/memory-store';
import { live } from '../../shared/mutators/common';
import { resolveIssue, resolveProject, resolveStatus } from '../../shared/resolve';
import type { AttachmentRow, RelationRow } from '../../shared/schema';
import type { Env } from '../env';
import type { McpProps } from '../oauth/provider';
import { IDEM_REUSED, IdemKey, ToolInputError, alreadyApplied, ctxRunner, loadStore, mutate, ok } from './context';
import { attachmentOut, issueIdOf, issueUrl, relationsOut } from './format';

const LinkKind = z.enum(['blocks', 'blocked_by', 'related', 'duplicate_of']);
type LinkKindInput = z.infer<typeof LinkKind>;

const KindHelp = 'blocks: issue blocks related. blocked_by: issue is blocked by related. related: they are related. duplicate_of: issue duplicates related.';

/** The stored direction of a link: `blocked_by` is `blocks` read from the other side. */
function relationOf(issueId: string, relatedId: string, kind: LinkKindInput) {
  if (kind === 'blocked_by') return { issueId: relatedId, relatedIssueId: issueId, kind: 'blocks' as const };
  return { issueId, relatedIssueId: relatedId, kind };
}

/** Whether a stored relation is the named kind between the two issues (`related` reads the same both ways). */
function isKind(r: RelationRow, issueId: string, relatedId: string, kind: LinkKindInput): boolean {
  const want = relationOf(issueId, relatedId, kind);
  return r.kind === want.kind && (kind === 'related' || (r.issueId === want.issueId && r.relatedIssueId === want.relatedIssueId));
}

const NOT_LINKED: Record<LinkKindInput, (a: string, b: string) => string> = {
  blocks: (a, b) => `${a} does not block ${b}`,
  blocked_by: (a, b) => `${a} is not blocked by ${b}`,
  related: (a, b) => `${a} is not related to ${b}`,
  duplicate_of: (a, b) => `${a} is not a duplicate of ${b}`,
};

const sentence = (s: MemoryStore, r: RelationRow): string => {
  const from = issueIdOf(s, s.get('issues', r.issueId)!);
  const to = issueIdOf(s, s.get('issues', r.relatedIssueId)!);
  if (r.kind === 'blocks') return `${from} blocks ${to}`;
  if (r.kind === 'related') return `${from} is related to ${to}`;
  return `${from} is a duplicate of ${to}`;
};

const byAge = <T extends { createdAt: number; id: string }>(a: T, b: T) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);

export function registerIssueDepthTools(server: McpServer, env: Env, props: McpProps) {
  const withCtx = ctxRunner(env, props);

  server.registerTool(
    'link_issues',
    {
      title: 'Link issues',
      description: `Relate two issues. ${KindHelp} Linking the same pair again changes nothing. Unlink with unlink_issues.`,
      inputSchema: z.object({ issue: z.string(), related: z.string().describe('The other issue.'), kind: LinkKind, idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { issue: string; related: string; kind: LinkKindInput; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue);
      const related = resolveIssue(s, a.related);
      const r = await mutate(ctx, 'relation.create', { id: newId(), ...relationOf(issue.id, related.id, a.kind) }, { tool: 'link_issues', input: a }, issue.id);
      const after = await loadStore(ctx);
      const [id, relatedId] = [issueIdOf(after, issue), issueIdOf(after, related)];
      // A replayed key returns the original link; it may have been removed since.
      const between = [...after.find('relations', { issueId: issue.id, relatedIssueId: related.id }), ...after.find('relations', { issueId: related.id, relatedIssueId: issue.id })];
      if (r.duplicate && !live(between).some((x) => isKind(x, issue.id, related.id, a.kind))) {
        return ok(`${id} and ${relatedId} were linked earlier and the link has since been removed.`, { issue: id, related: relatedId, kind: a.kind, removed: true, relations: relationsOut(after, issue.id) });
      }
      const summary = { blocks: `${id} blocks ${relatedId}`, blocked_by: `${id} is blocked by ${relatedId}`, related: `${id} is related to ${relatedId}`, duplicate_of: `${id} is a duplicate of ${relatedId}` }[a.kind];
      return ok(`${summary}.`, { issue: id, related: relatedId, kind: a.kind, relations: relationsOut(after, issue.id) });
    }),
  );

  server.registerTool(
    'unlink_issues',
    {
      title: 'Unlink issues',
      description: `Remove the relation between two issues. Without kind, every relation between them goes; with kind, only that one (${KindHelp}). Works on trashed issues.`,
      inputSchema: z.object({ issue: z.string(), related: z.string().describe('The other issue.'), kind: LinkKind.optional(), idempotency_key: IdemKey }),
      annotations: { destructiveHint: true },
    },
    withCtx(async (ctx, a: { issue: string; related: string; kind?: LinkKindInput; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      // Trashed issues resolve too: removing a reference is not editing the issue (FM-41).
      const issue = resolveIssue(s, a.issue, { includeDeleted: true });
      const related = resolveIssue(s, a.related, { includeDeleted: true });
      const [id, relatedId] = [issueIdOf(s, issue), issueIdOf(s, related)];
      const between = [...s.find('relations', { issueId: issue.id, relatedIssueId: related.id }), ...s.find('relations', { issueId: related.id, relatedIssueId: issue.id })].sort(byAge);
      const matching = (rows: RelationRow[]) => rows.filter((r) => !a.kind || isKind(r, issue.id, related.id, a.kind));
      let targets = matching(live(between));
      if (!targets.length) {
        // Nothing live: this is a retry only if the DO recorded this same call for the relations that are gone.
        const gone = matching(between.filter((r) => r.deletedAt !== null));
        const replayed: RelationRow[] = [];
        for (const r of gone) if (await alreadyApplied(ctx, 'relation.delete', { tool: 'unlink_issues', input: a, issueId: r.id }, r.id)) replayed.push(r);
        targets = replayed;
      }
      if (!targets.length) {
        const existing = live(between).map((r) => sentence(s, r));
        if (!existing.length) throw new ToolInputError(`${id} and ${relatedId} have no relations.`);
        throw new ToolInputError(`${NOT_LINKED[a.kind!](id, relatedId)}. Existing: ${existing.join('; ')}.`);
      }
      // mutate replays a retried key without applying anything, so the same loop serves the first call and a retry.
      for (const r of targets) await mutate(ctx, 'relation.delete', { id: r.id }, { tool: 'unlink_issues', input: a, issueId: r.id }, r.id);
      const after = await loadStore(ctx);
      return ok(`Removed ${targets.length} relation${targets.length === 1 ? '' : 's'} between ${id} and ${relatedId}.`, { issue: id, related: relatedId, removed: targets.length, relations: relationsOut(after, issue.id) });
    }),
  );

  server.registerTool(
    'attach_link',
    {
      title: 'Attach link',
      description: 'Attach a URL to an issue. GitHub pull request and commit URLs are recognized as such; the title defaults to the URL\'s host and path.',
      inputSchema: z.object({ issue: z.string(), url: z.string().describe('A full http:// or https:// address.'), title: z.string().optional(), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { issue: string; url: string; title?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue);
      const r = await mutate(
        ctx,
        'attachment.create',
        { id: newId(), issueId: issue.id, kind: inferLinkKind(a.url), title: a.title ?? defaultLinkTitle(a.url), url: a.url },
        { tool: 'attach_link', input: a },
        issue.id,
      );
      const after = await loadStore(ctx);
      const stored = after.get('attachments', r.entityId!);
      if (!stored || stored.issueId !== issue.id) throw new MutationError('conflict', IDEM_REUSED);
      const attachment = attachmentOut(ctx, stored);
      // A replayed key returns the original attach; the attachment may have been removed since.
      if (stored.deletedAt !== null) return ok(`That link (${attachment.title}) was attached earlier and has since been removed.`, { ...attachment, deleted: true });
      return ok(`Attached ${attachment.title} to ${issueIdOf(after, issue)}.`, attachment);
    }),
  );

  server.registerTool(
    'delete_attachment',
    {
      title: 'Delete attachment',
      description: 'Remove an attachment (link, pull request, commit, or file) from an issue, by its id or its title. get_issue lists them. Works on trashed issues.',
      inputSchema: z.object({ issue: z.string(), attachment: z.string().describe('Attachment id or title (case-insensitive).'), idempotency_key: IdemKey }),
      annotations: { destructiveHint: true },
    },
    withCtx(async (ctx, a: { issue: string; attachment: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue, { includeDeleted: true });
      const all = s.find('attachments', { issueId: issue.id }).sort(byAge);
      const ref = a.attachment.trim();
      const pick = (rows: AttachmentRow[]) => {
        const byId = rows.filter((r) => r.id === ref);
        return byId.length ? byId : rows.filter((r) => r.title.trim().toLowerCase() === ref.toLowerCase());
      };
      let matches = pick(live(all));
      if (!matches.length) {
        // Nothing live: this is a retry only if the DO recorded this same call for an attachment that is gone.
        const replayed: AttachmentRow[] = [];
        for (const r of pick(all.filter((x) => x.deletedAt !== null))) {
          if (await alreadyApplied(ctx, 'attachment.delete', { tool: 'delete_attachment', input: a }, r.id)) replayed.push(r);
        }
        matches = replayed;
      }
      if (!matches.length) {
        const titles = live(all).map((r) => r.title);
        throw new ToolInputError(`No attachment "${a.attachment}" on this issue. ${titles.length ? `Attachments: ${titles.join(', ')}.` : 'It has no attachments.'}`);
      }
      if (matches.length > 1) {
        throw new ToolInputError(`"${a.attachment}" matches several attachments: ${matches.map((m) => `${m.title} (${m.id})`).join(', ')}. Use an id.`);
      }
      const [target] = matches;
      await mutate(ctx, 'attachment.delete', { id: target.id }, { tool: 'delete_attachment', input: a }, target.id);
      return ok(`Removed ${target.title} from ${issueIdOf(s, issue)}.`, { issue: issueIdOf(s, issue), deleted: target.title });
    }),
  );

  server.registerTool(
    'move_issue',
    {
      title: 'Move issue',
      description: 'Move an issue to another project. It gets a new id there; the old id keeps resolving to it. The status is matched by name, then category, unless one is given.',
      inputSchema: z.object({ issue: z.string(), project: z.string().describe('Destination project key or name.'), status: z.string().optional().describe('Status in the destination project.'), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { issue: string; project: string; status?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const issue = resolveIssue(s, a.issue);
      const target = resolveProject(s, a.project);
      const statusId = a.status !== undefined ? resolveStatus(s, target, a.status).id : undefined;
      const r = await mutate(ctx, 'issue.move', { id: issue.id, projectId: target.id, statusId, aliasId: newId() }, { tool: 'move_issue', input: a }, issue.id);
      const after = await loadStore(ctx);
      const moved = after.get('issues', issue.id)!;
      // A replayed key finds the issue already moved, so its previous id is the newest alias, not what it was just now.
      const latestAlias = live(after.find('issueAliases', { issueId: issue.id })).sort(byAge).at(-1);
      const previousId = r.duplicate ? (latestAlias?.legacyId ?? issueIdOf(s, issue)) : issueIdOf(s, issue);
      const id = issueIdOf(after, moved);
      return ok(`Moved ${previousId} to ${id}. ${previousId} still resolves to it.`, {
        id,
        previousId,
        alias: previousId,
        url: issueUrl(ctx, target, moved),
      });
    }),
  );
}
