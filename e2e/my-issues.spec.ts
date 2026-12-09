import type { Page } from '@playwright/test';
import { createIssue, createProject, createTokenInUi, escapeRegex, expect, groupHeader, issueRow, mcpClient, shot, signUp, test, tool } from './helpers';

const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
const tabs = (page: Page) => page.getByRole('tablist', { name: 'My Issues' });
const filterBar = (page: Page) => page.getByRole('group', { name: 'Filters' });
const chip = (page: Page, name: string) => filterBar(page).getByRole('button', { name, exact: true });
const filterMenu = (page: Page) => page.getByRole('dialog', { name: 'Filter' });
const option = (page: Page, name: string) => filterMenu(page).getByRole('option', { name: new RegExp(`^${escapeRegex(name)}(?: selected)?$`) });
/** The titles on screen, sorted, so a check doesn't depend on grouping. */
const titles = (page: Page) =>
  page.getByRole('row').evaluateAll((rows) => rows.map((r) => (r.getAttribute('aria-label') ?? '').split(' ').slice(1).join(' ')).sort());

async function groupBy(page: Page, label: string) {
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemradio', { name: label, exact: true }).first().click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('My Issues: assigned across two projects, others and archived projects left out; Created tab; display per tab', async ({ page }) => {
  const { slug, email } = await signUp(page);

  // Nothing yet: both tabs say so.
  await sidebar(page).getByRole('link', { name: 'My Issues', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/my$`));
  await expect(page.getByRole('heading', { level: 1, name: 'My Issues' })).toBeVisible();
  await expect(tabs(page).getByRole('tab', { name: 'Assigned' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Nothing assigned to you.')).toBeVisible();
  await tabs(page).getByRole('tab', { name: 'Created' }).click();
  await expect(page).toHaveURL(/tab=created/);
  await expect(page.getByText("You haven't created any issues.")).toBeVisible();

  // Two projects, plus an archived one. An agent makes the issues (so it, not me, is their creator).
  await createProject(page, 'Fleetdeck', 'FLEET');
  await createProject(page, 'Everdrift', 'EVERDRIFT');
  const agent = await mcpClient(await createTokenInUi(page, 'My Issues (e2e)'));
  await tool(agent, 'create_project', { name: 'Old', key: 'OLD' });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Drift sync', status: 'In Progress', assignee: 'me', priority: 'urgent' });
  await tool(agent, 'create_issue', { project: 'FLEET', title: 'Dock lights', status: 'Todo', assignee: 'me', priority: 'low' });
  await tool(agent, 'create_issue', { project: 'EVERDRIFT', title: 'Nobody owns this', status: 'Todo' });
  await tool(agent, 'create_issue', { project: 'OLD', title: 'Archived chore', status: 'Todo', assignee: 'me' });
  await tool(agent, 'update_project', { project: 'OLD', state: 'archived' });
  // One issue I make myself, not assigned.
  await sidebar(page).getByRole('link', { name: /^Everdrift/ }).click();
  await createIssue(page, 'Made by me');

  // Assigned: both projects' issues, grouped by status category, each with its project chip.
  await sidebar(page).getByRole('link', { name: /^My Issues/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/my$`));
  await expect(issueRow(page, 'Drift sync')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Dock lights', 'Drift sync']);
  await expect(issueRow(page, 'Drift sync')).toHaveAttribute('data-group', 'In Progress');
  await expect(issueRow(page, 'Dock lights')).toHaveAttribute('data-group', 'Todo');
  await expect(groupHeader(page, 'In Progress')).toBeVisible();
  await expect(issueRow(page, 'Drift sync').locator('[data-project-chip]')).toHaveText('Everdrift');
  await expect(issueRow(page, 'Dock lights').locator('[data-project-chip]')).toHaveText('Fleetdeck');
  await expect(issueRow(page, 'Dock lights')).toHaveAccessibleName(/^FLEET-1 /);
  // The sidebar counts my open assigned issues.
  await expect(sidebar(page).getByRole('link', { name: 'My Issues 2', exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, '2d-01-my-issues', { settle: true });

  // The filter bar narrows within my issues (Assignee is fixed on this tab, so it isn't offered).
  await filterBar(page).getByRole('button', { name: 'Filter', exact: true }).click();
  await expect(option(page, 'Assignee')).toHaveCount(0);
  await option(page, 'Priority').click();
  await option(page, 'Urgent').click();
  await page.keyboard.press('Escape');
  await expect(filterMenu(page)).toHaveCount(0);
  await expect.poll(() => titles(page)).toEqual(['Drift sync']);
  await filterBar(page).getByRole('button', { name: 'Clear', exact: true }).click();
  await expect.poll(() => titles(page)).toEqual(['Dock lights', 'Drift sync']);

  // Display options are kept per tab: priority grouping here...
  await groupBy(page, 'Priority');
  await expect(issueRow(page, 'Drift sync')).toHaveAttribute('data-group', 'Urgent');

  // Created: only what I made (the agent's issues are not mine), grouped by status as before.
  await tabs(page).getByRole('tab', { name: 'Created' }).click();
  await expect(tabs(page).getByRole('tab', { name: 'Created' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => titles(page)).toEqual(['Made by me']);
  await expect(issueRow(page, 'Made by me')).toHaveAttribute('data-group', 'Todo');
  // Creator is this tab's own filter, so the bar doesn't offer it here.
  await filterBar(page).getByRole('button', { name: 'Filter', exact: true }).click();
  await expect(option(page, 'Assignee')).toBeVisible();
  await expect(option(page, 'Creator')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // ...and back on Assigned (after a reload too) the priority grouping is still there.
  await tabs(page).getByRole('tab', { name: 'Assigned' }).click();
  await expect(issueRow(page, 'Drift sync')).toHaveAttribute('data-group', 'Urgent');
  await page.reload();
  await expect(issueRow(page, 'Drift sync')).toHaveAttribute('data-group', 'Urgent');

  // Opening a row goes to the issue page.
  await issueRow(page, 'Dock lights').getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/i/FLEET-1$`));

  // A creator filter from a URL shows as a chip on Assigned (the agent made these, so none match), and removing it
  // brings the list back.
  await page.goto(`/w/${slug}/my?f=${encodeURIComponent(JSON.stringify({ creator: 'me' }))}`);
  await expect(chip(page, 'Created by me')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No matching issues' })).toBeVisible();
  await filterBar(page).getByRole('button', { name: 'Remove Creator filter' }).click();
  await expect.poll(() => titles(page)).toEqual(['Dock lights', 'Drift sync']);
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/my$`));

  // A view saved over MCP with a creator (by email, stored as my id) shows the same chip; Clear removes it too.
  const view = await tool(agent, 'save_view', { name: 'Made by me', filters: { creator: email } });
  await page.goto(`/w/${slug}/v/${view.id}`);
  await expect(chip(page, 'Created by me')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['Made by me']);
  // It can be picked like Assignee: Me is checked.
  await chip(page, 'Created by me').click();
  await expect(page.getByRole('dialog', { name: 'Filter: Creator' }).getByRole('option', { name: 'Me selected' })).toBeVisible();
  await page.keyboard.press('Escape');
  await filterBar(page).getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(chip(page, 'Created by me')).toHaveCount(0);
  await expect.poll(() => titles(page)).toEqual(['Dock lights', 'Drift sync', 'Made by me', 'Nobody owns this']);
  await agent.close();
});
