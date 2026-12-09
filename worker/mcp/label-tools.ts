import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { labelColorFor } from '../../shared/defaults';
import { newId } from '../../shared/ids';
import { MutationError } from '../../shared/errors';
import { labelsFor } from '../../shared/queries';
import { resolveLabel, resolveProject } from '../../shared/resolve';
import type { Env } from '../env';
import type { McpProps } from '../oauth/provider';
import { IDEM_REUSED, IdemKey, ctxRunner, loadStore, mutate, ok, resolveOrReplayed } from './context';
import { labelOut } from './format';

const Project = z.string().optional().describe('Project key or name. Omit for a workspace-wide label.');

export function registerLabelTools(server: McpServer, env: Env, props: McpProps) {
  const withCtx = ctxRunner(env, props);

  server.registerTool(
    'list_labels',
    {
      title: 'List labels',
      description: 'Labels you can put on issues: workspace labels, plus the project\'s own when a project is given.',
      inputSchema: z.object({ project: z.string().optional().describe('Project key or name; adds that project\'s labels.') }),
      annotations: { readOnlyHint: true },
    },
    withCtx(async (ctx, a: { project?: string }) => {
      const s = await loadStore(ctx);
      const project = a.project ? resolveProject(s, a.project) : null;
      const labels = labelsFor(s, project?.id ?? null).map((l) => labelOut(s, l));
      const summary = labels.length ? labels.map((l) => `- **${l.name}** (${l.scope})`).join('\n') : 'No labels yet. Create one with create_label.';
      return ok(summary, { labels });
    }),
  );

  server.registerTool(
    'create_label',
    {
      title: 'Create label',
      description: 'Create a label. Without a project it is workspace-wide; names are unique case-insensitively across the workspace and the project.'+
        ' Workspace-wide (no project) needs a workspace admin (a Manage connection of an admin).',
      inputSchema: z.object({ name: z.string(), color: z.string().optional().describe('#rrggbb. Defaults to a color picked from the name.'), project: Project, idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { name: string; color?: string; project?: string; idempotency_key?: string }) => {
      const project = a.project ? resolveProject(await loadStore(ctx), a.project) : null;
      const r = await mutate(
        ctx,
        'label.create',
        { id: newId(), name: a.name, color: a.color ?? labelColorFor(a.name), projectId: project?.id ?? null },
        { tool: 'create_label', input: a },
        project?.id,
      );
      const s = await loadStore(ctx);
      const stored = s.get('labels', r.entityId!);
      if (!stored) throw new MutationError('conflict', IDEM_REUSED);
      const label = labelOut(s, stored);
      // A replayed key returns the original create; the label may have been deleted since.
      if (stored.deletedAt !== null) return ok(`That label (${label.name}) was created earlier and has since been deleted.`, { ...label, deleted: true });
      return ok(`Created label ${label.name} (${label.scope}).`, label);
    }),
  );

  server.registerTool(
    'update_label',
    {
      title: 'Update label',
      description: 'Rename a label or change its color. A workspace-wide label (no project) needs a workspace admin.',
      inputSchema: z.object({ label: z.string().describe('Label name.'), project: Project.describe('Project key or name, if the label belongs to a project.'), name: z.string().optional(), color: z.string().optional(), idempotency_key: IdemKey }),
    },
    withCtx(async (ctx, a: { label: string; project?: string; name?: string; color?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const call = { tool: 'update_label', input: a };
      // A retry of a rename: the old name is gone, but this call already changed the label.
      const target = await resolveOrReplayed(ctx, 'label.update', call, s.find('labels'), () => resolveLabel(s, a.label, a.project ? resolveProject(s, a.project) : null));
      await mutate(ctx, 'label.update', { id: target.id, name: a.name, color: a.color }, call, target.id);
      const after = await loadStore(ctx);
      const label = labelOut(after, after.get('labels', target.id)!);
      return ok(`Updated label ${label.name} (${label.scope}).`, label);
    }),
  );

  server.registerTool(
    'delete_label',
    {
      title: 'Delete label',
      description: 'Delete a label and take it off every issue that has it. A workspace-wide label (no project) needs a workspace admin.',
      inputSchema: z.object({ label: z.string().describe('Label name.'), project: Project.describe('Project key or name, if the label belongs to a project.'), idempotency_key: IdemKey }),
      annotations: { destructiveHint: true },
    },
    withCtx(async (ctx, a: { label: string; project?: string; idempotency_key?: string }) => {
      const s = await loadStore(ctx);
      const target = resolveLabel(s, a.label, a.project ? resolveProject(s, a.project) : null);
      await mutate(ctx, 'label.delete', { id: target.id }, { tool: 'delete_label', input: a }, target.id);
      return ok(`Deleted label ${target.name}.`, { deleted: target.name });
    }),
  );
}
