import { createProject, createTokenInUi, expect, issueLink, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

test('an agent runs the CLAUDE.md routine over MCP and every step shows up live', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  const token = await createTokenInUi(page, 'Claude Code (e2e)');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  const agent = await mcpClient(token);

  expect((await tool(agent, 'search_issues', { project: 'SLATE', text: 'MCP' })).issues).toEqual([]);
  const created = await tool(agent, 'create_issue', { project: 'SLATE', title: 'Wire up MCP', idempotency_key: 'e2e-create' });
  expect(created).toMatchObject({ id: 'SLATE-1', branchName: 'slate-1-wire-up-mcp' });
  await expect(issueRow(page, 'Wire up MCP')).toContainText('SLATE-1', { timeout: 2_000 });

  await tool(agent, 'update_issue', { issue: 'slate-1', status: 'In Progress' });
  await expect(issueRow(page, 'Wire up MCP')).toHaveAttribute('data-group', 'In Progress', { timeout: 2_000 });

  await issueLink(page, 'Wire up MCP').click();
  await tool(agent, 'add_comment', { issue: 'SLATE-1', body: 'Started on branch slate-1-wire-up-mcp' });
  const comment = page.getByRole('article', { name: 'Comment by Claude Code (e2e)' });
  await expect(comment).toContainText('Started on branch slate-1-wire-up-mcp', { timeout: 2_000 });
  await expect(comment).toContainText('agent');

  await tool(agent, 'update_issue', { issue: 'SLATE-1', status: 'Done' });
  await expect(page.getByRole('button', { name: 'Status: Done', exact: true })).toBeVisible({ timeout: 2_000 });
  await expect(page.getByRole('region', { name: 'Activity' })).toContainText('status In Progress → Done');
  await shot(page, '09-agent-live');

  // Review focus 1: a retried create returns the same issue.
  expect((await tool(agent, 'create_issue', { project: 'SLATE', title: 'Wire up MCP', idempotency_key: 'e2e-create' })).id).toBe('SLATE-1');
  expect((await tool(agent, 'search_issues', { project: 'SLATE' })).issues).toHaveLength(1);
  await agent.close();
});
