import type { McpServer } from '@modelcontextprotocol/server';
import { ADMIN_ONLY, READ_ONLY, type Access, type CallerRole, type Role } from '../../shared/roles';
import type { McpProps } from '../oauth/provider';

const READ: Access = 'read';
const MANAGE: Access = 'manage';

/** The level a connection needs to call each tool (FM-110). `guardTools` refuses to register a tool that isn't here. */
export const TOOL_ACCESS: Record<string, Access> = {
  ...Object.fromEntries(
    ['whoami', 'list_projects', 'get_project', 'search_issues', 'get_issue', 'list_comments', 'get_activity', 'list_issue_types', 'list_labels', 'get_milestone', 'list_views', 'run_view', 'get_insights'].map((n) => [n, READ]),
  ),
  ...Object.fromEntries(['create_project', 'update_project', 'set_project_access', 'create_issue_type', 'update_issue_type', 'delete_issue_type'].map((n) => [n, MANAGE])),
  ...Object.fromEntries(
    [
      'create_issue', 'update_issue', 'bulk_update_issues', 'delete_issue', 'restore_issue', 'move_issue',
      'add_comment', 'edit_comment', 'delete_comment', 'attach_link', 'delete_attachment', 'link_issues', 'unlink_issues',
      'create_label', 'update_label', 'delete_label', 'create_milestone', 'update_milestone', 'delete_milestone', 'save_view', 'delete_view',
    ].map((n) => [n, 'edit' as Access]),
  ),
};

/**
 * A connection's level: its `grantAccess` row (or token column), else, for a grant, the deploy-time rule (FM-124): a
 * grant made before levels existed (no `accessTracked` marker) is Manage; one made since is Edit.
 */
export function grantLevel(row: Access | null, props: Pick<McpProps, 'accessTracked'>): Access {
  return row ?? (props.accessTracked ? 'edit' : 'manage');
}

/** The role the Durable Object enforces for a call: Read is read-only, Edit is a member's, Manage is the person's own. */
export function effectiveRole(level: Access, role: Role): CallerRole {
  if (level === 'read') return 'read';
  if (level === 'edit') return 'member';
  return role;
}

const WHERE = { token: 'Slate → Settings → API tokens', grant: 'Slate → Settings → Connected apps' } as const;

/** Why a connection of `level` for a person of `role` may not call a tool needing `need`, or null. In this order (FM-111, FM-110). */
export function accessRefusal(need: Access, level: Access, role: Role, via: 'token' | 'grant'): string | null {
  if (need === 'manage' && role === 'member') return ADMIN_ONLY;
  if (level === 'read' && need !== 'read') return `${READ_ONLY} Change its access in ${WHERE[via]}.`;
  if (need === 'manage' && level === 'edit') return `This connection can't manage the workspace. Change its access in ${WHERE[via]}.`;
  return null;
}

/** Wraps `registerTool` so each tool's required level (from TOOL_ACCESS) reaches its callback as `extra.slateAccess`. */
export function guardTools(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, cb: (...a: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, cb) => {
    if (!Object.hasOwn(TOOL_ACCESS, name)) throw new Error(`Unclassified MCP tool: ${name}`);
    return register(name, config, (args: unknown, extra: unknown) => (cb as (a: unknown, e: unknown) => unknown)(args, { ...(extra as object), slateAccess: TOOL_ACCESS[name] }));
  };
  return server;
}
