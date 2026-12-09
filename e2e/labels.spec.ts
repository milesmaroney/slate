import { createIssue, createProject, createTokenInUi, expect, groupHeader, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

test('labels: create inline, group by label, delete; an agent edit glows and toasts', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  await createIssue(page, 'Alpha');
  await page.keyboard.press('j');
  await page.keyboard.press('l');
  await page.getByPlaceholder('Add labels…').fill('Perf');
  await page.getByRole('option', { name: 'Create label "Perf"' }).click();
  await page.keyboard.press('Escape');
  await expect(issueRow(page, 'Alpha')).toContainText('Perf');

  const token = await createTokenInUi(page, 'Claude Code (e2e)');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  const agent = await mcpClient(token);
  await tool(agent, 'create_label', { name: 'Bug' });
  await tool(agent, 'update_issue', { issue: 'SLATE-1', add_labels: ['Bug'] });
  await expect(issueRow(page, 'Alpha')).toContainText('Bug', { timeout: 2_000 });
  await expect(issueRow(page, 'Alpha')).toHaveClass(/animate-glow/);
  await expect(page.getByRole('status').filter({ hasText: 'Claude Code (e2e)' })).toContainText('SLATE-1');
  await shot(page, '2a-10-agent-glow-toast');

  await page.goto(`${page.url().split('?')[0]}?group=label`);
  await expect(groupHeader(page, 'Bug')).toContainText('1');
  await expect(groupHeader(page, 'Perf')).toContainText('1');
  await tool(agent, 'delete_label', { label: 'Perf', project: 'SLATE' });
  await expect(groupHeader(page, 'Perf')).toHaveCount(0, { timeout: 2_000 });
  await expect(issueRow(page, 'Alpha')).not.toContainText('Perf');
  await agent.close();
});
