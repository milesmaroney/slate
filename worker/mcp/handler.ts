import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import type { Env } from '../env';
import { guardTools } from './access';
import type { FetchHandler, McpProps } from '../oauth/provider';
import { registerInsightTools } from './insight-tools';
import { registerIssueDepthTools } from './issue-depth-tools';
import { registerLabelTools } from './label-tools';
import { registerPlanningTools } from './planning-tools';
import { registerReadTools } from './read-tools';
import { registerWriteTools } from './write-tools';

export function buildServer(env: Env, props: McpProps): McpServer {
  const server = guardTools(new McpServer({ name: 'slate', version: '0.3.0' }));
  registerReadTools(server, env, props);
  registerWriteTools(server, env, props);
  registerLabelTools(server, env, props);
  registerIssueDepthTools(server, env, props);
  registerPlanningTools(server, env, props);
  registerInsightTools(server, env, props);
  return server;
}

/** Stateless Streamable HTTP: a fresh server per request, closed over the caller's props. */
export const mcpApiHandler: FetchHandler = {
  async fetch(request, env, ctx) {
    const props = (ctx as ExecutionContext & { props: McpProps }).props;
    const host = new URL(env.PUBLIC_ORIGIN).hostname;
    const handler = createMcpHandler(() => buildServer(env, props), {
      route: '/mcp',
      responseMode: 'json',
      allowedHostnames: [host],
      allowedOriginHostnames: [host],
    });
    return handler(request, env, ctx);
  },
};
