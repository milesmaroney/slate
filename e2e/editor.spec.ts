import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { Editor } from '@tiptap/core';
import { createIssue, createProject, createTokenInUi, editorsReady, expect, issueLink, mcpClient, shot, signUp, test, tool } from './helpers';

// Two tests delay or fail the lazy editor chunk with page.route. The service worker precaches that chunk and serves
// it itself, and Playwright cannot route requests a service worker answers, so this spec runs without one.
test.use({ serviceWorkers: 'block' });

const PIXEL = path.join('e2e', 'fixtures', 'pixel.png');
const AGENT = 'Claude Code (editor e2e)';

/** Signs up, makes project SLATE with one issue, opens it, and connects an MCP agent. */
async function openIssueWithAgent(page: Page, title: string) {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  const token = await createTokenInUi(page, AGENT);
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await createIssue(page, title);
  await issueLink(page, title).click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  return mcpClient(token);
}

const RICH = [
  '## Reconnect',
  '',
  'Queue edits in **IndexedDB** and replay them with `replay()` on reconnect. See [the spec](https://slate.example.com/docs).',
  '',
  '- Persist pending mutations',
  '- Drop ones the server *refused*',
  '',
  '- [x] Write the failure modes',
  '- [ ] Wire up the replica',
  '',
  '> Last writer wins, as ruled.',
  '',
  '```',
  'client.mutate(\'issue.update\', { id, description });',
  '```',
  '',
  'Repro screenshot:',
].join('\n');

const description = (page: Page) => page.getByRole('textbox', { name: 'Description' });

/**
 * Puts the caret at the end of the description's last paragraph with text. ProseMirror adopts a click's DOM selection
 * on the next selectionchange, which can land after Playwright's next key; Enter would then split at the old caret.
 * The caret is placed through the editor rather than with End: a click beside an inline image can leave the DOM caret
 * at the paragraph's start, and once the page is taller than the window, End then scrolls <main> instead of moving it.
 */
async function caretAtEnd(page: Page) {
  await description(page).locator('p').filter({ hasText: /\S/ }).last().click();
  await description(page).evaluate((el) => {
    const { editor } = el as unknown as { editor: Editor };
    let end = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'paragraph' && /\S/.test(node.textContent)) end = pos + node.nodeSize - 1;
    });
    // Via a neighbour: a selection equal to the current state would leave the stale DOM caret alone.
    editor.commands.setTextSelection(end - 1);
    editor.commands.setTextSelection(end);
  });
  const adopted = () =>
    description(page).evaluate((el) => {
      const { view, state } = (el as unknown as { editor: Editor }).editor;
      const dom = window.getSelection()!;
      return view.posAtDOM(dom.anchorNode!, dom.anchorOffset) === state.selection.from;
    });
  await expect.poll(adopted).toBe(true);
}

const remoteDescription = async (agent: Awaited<ReturnType<typeof mcpClient>>) => (await tool(agent, 'get_issue', { issue: 'SLATE-1' })).description as string;

test('the description is markdown: slash commands, lists, bold and tasks survive a reload and reach MCP', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Markdown round trip');
  const editor = description(page);
  await expect(editor).toHaveAttribute('aria-multiline', 'true');
  await editor.click();
  await page.keyboard.type('/heading 1');
  const menu = page.getByRole('listbox', { name: 'Insert block' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('option', { name: 'Heading 1' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type('Title');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- item');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('**bold**');
  await page.keyboard.press('Enter');
  await page.keyboard.type('[ ] task');
  await editor.blur();

  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toContain('- [ ] task');
  const md = await remoteDescription(agent);
  const lines = md.split('\n');
  for (const line of ['# Title', '- item', '**bold**', '- [ ] task']) expect(lines).toContain(line);

  await page.reload();
  await expect(editor.getByRole('heading', { level: 1, name: 'Title' })).toBeVisible();
  await expect(editor.getByRole('listitem').filter({ hasText: 'item' }).first()).toBeVisible();
  await expect(editor.locator('strong', { hasText: 'bold' })).toBeVisible();
  await expect(editor.getByRole('checkbox')).toHaveCount(1);
  await expect(editor.getByRole('checkbox')).not.toBeChecked();
  await agent.close();
});

test('a pasted image uploads, shows inline, and is served as image/png after a reload', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Paste an image');
  const editor = description(page);
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: RICH });
  await expect(editor.getByRole('heading', { level: 2, name: 'Reconnect' })).toBeVisible({ timeout: 2_000 });
  await caretAtEnd(page);
  await page.keyboard.press('Enter');
  await page.keyboard.type('Screenshot below');
  const bytes = readFileSync(PIXEL).toString('base64');
  await editor.evaluate((el, b64) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bin], 'pixel.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, bytes);
  await expect(editor.locator('img[src*="/files/"]')).toHaveCount(1);
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toMatch(/!\[pixel\.png\]\(\/api\/w\/[^/]+\/files\/[0-9a-f-]+\)/);
  // The upload is also an attachment of the issue.
  expect((await tool(agent, 'get_issue', { issue: 'SLATE-1' })).attachments).toEqual([expect.objectContaining({ title: 'pixel.png' })]);

  await page.reload();
  const img = editor.locator('img[src*="/files/"]');
  await expect(img).toHaveCount(1);
  const src = await img.getAttribute('src');
  const res = await page.request.get(src!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('image/png');
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
  await shot(page, '2b-01-editor', { settle: true });
  await caretAtEnd(page);
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await expect(page.getByRole('listbox', { name: 'Insert block' })).toBeVisible();
  await shot(page, '2b-01-editor-slash-menu', { settle: true });
  await page.keyboard.press('Escape');
  await agent.close();
});

test('an agent edit never clobbers a focused draft, and shows live when the editor is not focused (review focus 4)', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Concurrent edits');
  const editor = description(page);

  // Not focused: the agent's text shows within 2 s.
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent wrote this' });
  await expect(editor).toHaveText('Agent wrote this', { timeout: 2_000 });

  // Focused with a draft: a second agent edit arrives (the activity shows it) but the draft stays.
  await caretAtEnd(page);
  await page.keyboard.type(' and my draft');
  // The priority rides along so the page shows when the edit has arrived.
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent rewrote it', priority: 'high' });
  await expect(page.getByRole('button', { name: 'Priority: High', exact: true })).toBeVisible({ timeout: 2_000 });
  await expect(editor).toHaveText('Agent wrote this and my draft');
  await page.keyboard.type('!');
  await expect(editor).toHaveText('Agent wrote this and my draft!');

  // Blur: last writer wins, and the draft is saved.
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toBe('Agent wrote this and my draft!');
  await expect(editor).toHaveText('Agent wrote this and my draft!');

  // Not focused again: the next agent edit shows within 2 s.
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent has the last word' });
  await expect(editor).toHaveText('Agent has the last word', { timeout: 2_000 });
  await agent.close();
});

test('a debounced save keeps typing that is followed by navigation', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Debounce');
  const editor = description(page);
  await editor.click();
  await page.keyboard.type('Saved without a blur');
  // The debounce saves while still focused.
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe('Saved without a blur');
  await page.keyboard.type(' and on navigation');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Slate' })).toBeVisible();
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe('Saved without a blur and on navigation');
  await agent.close();
});

test('comments are markdown: bold renders bold, and $mod+Enter submits', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Comment markdown');
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await composer.click();
  await page.keyboard.type('This is **important** news');
  await page.keyboard.press('ControlOrMeta+Enter');
  const comment = page.getByRole('article', { name: /Comment by/ });
  await expect(comment.locator('strong', { hasText: 'important' })).toBeVisible();
  await expect(composer).toHaveText('');
  const { comments } = await tool(agent, 'list_comments', { issue: 'SLATE-1' });
  expect(comments[0].body).toBe('This is **important** news');

  await composer.click();
  await page.keyboard.type('Second, with the button');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByRole('article', { name: /Comment by/ })).toHaveCount(2);
  await agent.close();
});

test('no javascript: link can exist, typed or written by an agent', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Link safety');
  const editor = description(page);
  await editor.click();
  await page.keyboard.type('[x](javascript:alert(1)) and https://example.com ');
  await editor.blur();
  await expect(editor.locator('a[href^="javascript"]')).toHaveCount(0);
  // Rendered hrefs are the resolved URL, not the raw text.
  await expect(editor.locator('a[href="https://example.com/"]')).toHaveCount(1);

  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: '[click me](javascript:alert(1)) [ok](https://example.com/ok)' });
  await expect(editor.getByText('click me')).toBeVisible({ timeout: 2_000 });
  await expect(page.locator('a[href^="javascript"]')).toHaveCount(0);
  await expect(editor.locator('a[href="https://example.com/ok"]')).toHaveCount(1);

  await tool(agent, 'add_comment', { issue: 'SLATE-1', body: 'See [this](javascript:alert(1)) and [that](JaVaScRiPt:alert(2))' });
  await expect(page.getByRole('article', { name: /Comment by/ })).toContainText('See this and that', { timeout: 2_000 });
  await expect(page.locator('a[href^="javascript" i]')).toHaveCount(0);

  // Paths inside Slate link; protocol-relative and backslash tricks do not.
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: '[inside](/w/miles/i/SLATE-12) [proto](//evil.example/x) [slash](/\\evil.example/y) [dots](/..//evil.example/z) [data](data:text/html,hi)' });
  await expect(editor.getByText('inside')).toBeVisible({ timeout: 2_000 });
  await expect(editor.locator('a[href="/w/miles/i/SLATE-12"]')).toHaveCount(1);
  await expect(page.locator('a[href*="evil.example"], a[href^="data:"], a[href^="//"]')).toHaveCount(0);
  await expect(editor).toContainText('dots');
  await agent.close();
});

test('only Slate uploads load as images; outside images show as links and are never fetched', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Outside images');
  const outside: string[] = [];
  page.on('request', (r) => r.url().includes('example.com') && outside.push(r.url()));
  page.on('dialog', (d) => {
    outside.push(`dialog: ${d.message()}`);
    void d.dismiss();
  });
  const editor = description(page);
  await tool(agent, 'update_issue', {
    issue: 'SLATE-1',
    description: 'Markdown ![tracker](https://example.com/p.png)\n\n<img src="https://example.com/q.png" onerror="alert(1)">\n\n![inline](data:image/png;base64,iVBORw0KGgo=)\n\n![enc](/api/w/x/files/01a139ad-2e03-718e-ac7f-875621a1e8e5%2f..) ![rel](//example.com/api/w/x/files/01a139ad-2e03-718e-ac7f-875621a1e8e5) ![q](/api/w/x/files/01a139ad-2e03-718e-ac7f-875621a1e8e5?x=1)\n\nEnd.',
  });
  await expect(editor.getByRole('link', { name: 'Image: tracker' })).toHaveAttribute('href', 'https://example.com/p.png', { timeout: 2_000 });
  await expect(editor).toContainText('example.com/q.png');
  await expect(page.locator('img[src*="example.com"], img[src^="data:"]')).toHaveCount(0);
  await expect(editor.getByText('Image: enc')).toBeVisible();
  await expect(editor.locator('img:not(.ProseMirror-separator)')).toHaveCount(0);

  // The same through a comment (MarkdownView) and through pasted HTML.
  await tool(agent, 'add_comment', { issue: 'SLATE-1', body: 'Look ![shot](https://example.com/c.png)' });
  await expect(page.getByRole('article', { name: /Comment by/ }).getByRole('link', { name: 'Image: shot' })).toBeVisible({ timeout: 2_000 });
  // The raw <img> is HTML the editor can't hold (FM-45), so the description above was the read-only view. Without it,
  // the rich editor takes over and a paste goes through the editor's own rules.
  await expect(page.getByRole('status').filter({ hasText: 'can’t edit safely' })).toBeVisible();
  await tool(agent, 'update_issue', {
    issue: 'SLATE-1',
    description: 'Markdown ![tracker](https://example.com/p.png)\n\n![inline](data:image/png;base64,iVBORw0KGgo=)\n\nEnd.',
  });
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible({ timeout: 2_000 });
  await caretAtEnd(page);
  await editor.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/html', '<p>pasted <img src="https://example.com/pasted.png" alt="pasted pic"></p>');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(editor.getByText('Image: pasted pic')).toBeVisible();
  await expect(page.locator('img[src*="example.com"]')).toHaveCount(0);

  // The markdown keeps the images as written.
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toContain('![pasted pic](https://example.com/pasted.png)');
  expect(await remoteDescription(agent)).toContain('![tracker](https://example.com/p.png)');
  await page.reload();
  await expect(editor.getByRole('link', { name: 'Image: tracker' })).toBeVisible();
  await expect(page.locator('img[src*="example.com"]')).toHaveCount(0);
  expect(outside).toEqual([]);
  await agent.close();
});

test('an image inside a sentence stays in its paragraph, and a paste there lands in that paragraph', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Inline images');
  const editor = description(page);
  const pastePixel = (name: string) =>
    editor.evaluate(
      (el, [b64, fileName]) => {
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], fileName, { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      },
      [readFileSync(PIXEL).toString('base64'), name] as const,
    );
  // An upload gives a real Slate file URL for the agent to use.
  await editor.click();
  await pastePixel('first.png');
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toMatch(/\/files\//);
  const url = (await remoteDescription(agent)).match(/\/api\/w\/[^/]+\/files\/[0-9a-f-]{36}/)![0];

  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: `See ![pix](${url}) here` });
  const sentence = editor.locator('p').filter({ hasText: 'See' });
  await expect(sentence).toHaveText('See  here', { timeout: 2_000 });
  await expect(sentence.locator(`img[src="${url}"]`)).toHaveCount(1);
  await expect(editor.locator('p')).toHaveCount(1);

  await caretAtEnd(page);
  await pastePixel('second.png');
  await expect(sentence.locator('img[src*="/files/"]')).toHaveCount(2);
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toMatch(/^See !\[pix\]\(\/api\/w\/[^)]+\) here!\[second\.png\]\(\/api\/w\/[^/]+\/files\/[0-9a-f-]{36}\)$/);

  await page.reload();
  await expect(sentence.locator('img[src*="/files/"]')).toHaveCount(2);
  await expect(editor.locator('p')).toHaveCount(1);
  for (const src of await sentence.locator('img[src*="/files/"]').evaluateAll((imgs) => imgs.map((i) => i.getAttribute('src')!))) {
    const res = await page.request.get(src);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe('image/png');
  }
  await agent.close();
});

test('a file name with brackets and parentheses cannot break the stored markdown', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Odd names');
  const editor = description(page);
  await editor.click();
  await page.keyboard.type('Before');
  const bytes = readFileSync(PIXEL).toString('base64');
  await editor.evaluate((el, b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'shot [1] (final)](x).png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, bytes);
  await expect(editor.locator('img[src*="/files/"]')).toHaveCount(1);
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 5_000 }).toMatch(/!\[shot \\\[1\\\] \(final\)\\\]\(x\)\.png\]\(\/api\/w\/[^/]+\/files\/[0-9a-f-]{36}\)/);
  await page.reload();
  await expect(editor.locator('img[src*="/files/"]')).toHaveAttribute('alt', 'shot [1] (final)](x).png');
  await expect(editor).toContainText('Before');
  await agent.close();
});

test('the slash menu lets go of the keyboard when the editor loses focus', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Slash then leave');
  await description(page).click();
  await page.keyboard.type('/he');
  const menu = page.getByRole('listbox', { name: 'Insert block' });
  await expect(menu).toBeVisible();
  await page.getByRole('heading', { name: 'Activity' }).click();
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('s');
  await expect(page.getByPlaceholder('Set status…')).toBeVisible();
  await agent.close();
});

test('an already-saved draft does not overwrite a newer agent edit on blur, and a refused save keeps the draft while focused', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Saved then remote');
  const editor = description(page);
  await editor.click();
  await page.keyboard.type('Mine, saved');
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe('Mine, saved');
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent, newer', priority: 'high' });
  await expect(page.getByRole('button', { name: 'Priority: High', exact: true })).toBeVisible({ timeout: 2_000 });
  await expect(editor).toHaveText('Mine, saved');
  await editor.blur();
  await expect(editor).toHaveText('Agent, newer', { timeout: 2_000 });
  await page.waitForTimeout(1_000);
  expect(await remoteDescription(agent)).toBe('Agent, newer');

  // Too long: the debounced save is refused with a toast, but the draft stays while focused; blur reverts.
  await caretAtEnd(page);
  await editor.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'x'.repeat(200_001));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole('alert').filter({ hasText: '200,000 characters' }).first()).toBeVisible({ timeout: 3_000 });
  await page.waitForTimeout(300);
  expect(await editor.evaluate((el) => el.textContent!.length)).toBeGreaterThan(200_000);
  await editor.blur();
  await expect(editor).toHaveText('Agent, newer');
  expect(await remoteDescription(agent)).toBe('Agent, newer');
  await agent.close();
});

test('consecutive description saves by one person read as one activity row', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Coalesced');
  const editor = description(page);
  const rows = page.getByRole('region', { name: 'Activity' }).getByRole('listitem').filter({ hasText: 'changed the description' });
  // The feed refetches once the description has been still for 2 s, not on every autosave.
  let fetches = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/activity')) fetches++;
  });
  await editor.click();
  await page.keyboard.type('First pass');
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe('First pass');
  await page.keyboard.type(', second pass');
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe('First pass, second pass');
  await page.keyboard.type(', third');
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe('First pass, second pass, third');
  expect(fetches).toBeLessThan(3);
  await expect(rows).toHaveCount(1, { timeout: 4_000 });
  const { activity } = await tool(agent, 'get_activity', { issue: 'SLATE-1' });
  expect(activity.filter((a: { summary: string }) => a.summary === 'changed the description')).toHaveLength(3);

  await page.reload();
  await expect(page.getByRole('region', { name: 'Activity' })).toContainText('created the issue');
  await expect(rows).toHaveCount(1);
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent turn' });
  await expect(rows).toHaveCount(2, { timeout: 4_000 });
  await expect(rows.last()).toContainText(AGENT);
  await agent.close();
});

test('the slash menu holds the keyboard: Escape closes it without leaving the issue', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Slash menu keys');
  const editor = description(page);
  await editor.click();
  await page.keyboard.type('/');
  const menu = page.getByRole('listbox', { name: 'Insert block' });
  await expect(menu.getByRole('option')).toHaveCount(10);
  await page.keyboard.type('quo');
  await expect(menu.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('/divider');
  await page.keyboard.press('Enter');
  await expect(editor.locator('hr')).toHaveCount(1);
  await agent.close();
});

test('while the editor chunk loads, the placeholder shows the same prompt and holds the layout', async ({ page }) => {
  await signUp(page);
  await createProject(page, 'Slate', 'SLATE');
  await createIssue(page, 'Lazy editor');
  await issueLink(page, 'Lazy editor').click();
  await expect(page).toHaveURL(/\/i\/SLATE-1$/);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/assets/MarkdownEditor-*.js', async (route) => {
    await held;
    await route.continue();
  });
  await page.reload();
  const busy = page.locator('[role="textbox"][aria-busy="true"]');
  await expect(busy.first()).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Description' })).toContainText('Add a description, or type / for blocks');
  await expect(page.getByRole('textbox', { name: 'Add a comment' })).toContainText('Add a comment');
  // The text starts where the real editor's will (under the toolbar's row), and the section below stays put.
  const top = async (name: string, role: 'textbox' | 'heading') => (await page.getByRole(role, { name }).boundingBox())!.y;
  const before = { text: await top('Description', 'textbox'), activity: await top('Activity', 'heading') };
  await shot(page, '2b-01-editor-loading', { settle: true });
  release();
  await editorsReady(page);
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  expect(Math.abs((await top('Description', 'textbox')) - before.text)).toBeLessThanOrEqual(1);
  expect(Math.abs((await top('Activity', 'heading')) - before.activity)).toBeLessThanOrEqual(1);
});

test('typed prose is stored exactly as typed: no entities, no stray backslashes, bare URLs stay bare (FM-45)', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Plain prose');
  const typed = 'A -> B => C, and x < 5. snake_case_name for R&D, see https://example.com/a_b';
  await description(page).click();
  await page.keyboard.type(typed);
  await description(page).blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe(typed);

  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await composer.click();
  await page.keyboard.type(typed);
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByRole('article', { name: /Comment by/ })).toContainText('x < 5');
  expect((await tool(agent, 'list_comments', { issue: 'SLATE-1' })).comments[0].body).toBe(typed);
  await agent.close();
});

test('tables render, and an edit elsewhere keeps the table and its alignment (FM-45)', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Table keeper');
  // Written the way the editor writes tables (padded), so the stored markdown must come back byte for byte.
  const table = ['| Metric | Before | After |', '| :------ | ------: | :-----: |', '| p95    | 410 ms | 95 ms |'].join('\n');
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: `Latency${'\n\n'}${table}${'\n\n'}Notes[^1] here.` });
  const editor = description(page);
  await expect(editor.locator('table')).toBeVisible({ timeout: 2_000 });
  await expect(editor.locator('th')).toHaveText(['Metric', 'Before', 'After']);
  await expect(editor.locator('td').nth(1)).toHaveCSS('text-align', 'right');
  await editorsReady(page);
  await shot(page, '2b-01-editor-table', { settle: true });
  await editor.locator('p', { hasText: 'Latency' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' by route');
  await editor.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe(`Latency by route${'\n\n'}${table}${'\n\n'}Notes[^1] here.`);
  await agent.close();
});

test('markdown the editor cannot hold is shown read-only and edited as plain text, never rewritten (FM-45)', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Guarded');
  const html = '<details><summary>Logs</summary>\n\nStack trace here\n\n</details>\n\nAfter the logs.';
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: html });
  const notice = page.getByRole('status').filter({ hasText: 'This has formatting the editor can’t edit safely.' });
  await expect(notice).toBeVisible({ timeout: 2_000 });
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);
  await expect(description(page)).toContainText('After the logs.');
  await shot(page, '2b-01-editor-guarded', { settle: true });
  // Nothing re-saves it: the page leaves the stored markdown alone.
  await page.waitForTimeout(1_200);
  expect(await remoteDescription(agent)).toBe(html);

  await notice.getByRole('button', { name: 'Edit as plain text' }).click();
  const plain = description(page);
  await expect(plain).toHaveValue(html);
  await plain.click();
  await plain.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.type('\n\nAdded <b>raw</b>.');
  // The debounce saves while focused, exactly what was typed.
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe(`${html}\n\nAdded <b>raw</b>.`);
  // An agent edit while focused does not replace the draft; after blur, the next one shows.
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent <i>tweak</i>', priority: 'high' });
  await expect(page.getByRole('button', { name: 'Priority: High', exact: true })).toBeVisible({ timeout: 2_000 });
  await expect(plain).toHaveValue(`${html}\n\nAdded <b>raw</b>.`);
  await page.keyboard.type('!');
  await plain.blur();
  await expect.poll(() => remoteDescription(agent), { timeout: 3_000 }).toBe(`${html}\n\nAdded <b>raw</b>.!`);
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Agent <i>again</i>' });
  await expect(plain).toHaveValue('Agent <i>again</i>', { timeout: 2_000 });
  await shot(page, '2b-01-editor-plain-text', { settle: true });

  // Reopened, markdown the editor can hold gets the rich editor back.
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Just **bold** now' });
  await page.reload();
  await expect(description(page).locator('strong')).toHaveText('bold');
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  await agent.close();
});

test('if the editor chunk fails to load, the description shows read-only with a reload notice, and the next mount retries', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Chunk failure');
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: 'Stored *text*' });
  await page.route('**/assets/MarkdownEditor-*.js', (route) => route.abort());
  await page.reload();
  // The description's frame (the comment composer shows the same notice).
  const notice = page.getByRole('status').filter({ hasText: 'The editor didn’t load. Reload to edit.' }).first();
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect(description(page)).toHaveText('Stored *text*');
  await expect(description(page)).toHaveAttribute('aria-readonly', 'true');
  await shot(page, '2b-01-editor-unavailable', { settle: true });

  await page.unroute('**/assets/MarkdownEditor-*.js');
  await page.getByRole('link', { name: 'Slate' }).first().click();
  await issueLink(page, 'Chunk failure').click();
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  await expect(description(page).locator('em')).toHaveText('text');
  await agent.close();
});

test('Enter at the end of a list, an empty heading, and a half-typed list item never push the description into read-only (FM-45)', async ({ page }) => {
  const agent = await openIssueWithAgent(page, 'Edge blocks');
  const editor = description(page);
  const notice = page.getByRole('status').filter({ hasText: 'can’t edit safely' });
  await tool(agent, 'update_issue', { issue: 'SLATE-1', description: '1. first' });
  await expect(editor.locator('li')).toHaveText(['first'], { timeout: 2_000 });
  await editor.locator('li p').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(editor.locator('li')).toHaveCount(2);
  await editor.blur();
  await page.waitForTimeout(1_200);
  expect(await remoteDescription(agent)).toBe('1. first');
  await expect(notice).toHaveCount(0);

  // What the plain-text editor saves mid-typing, and an empty heading: the rich editor takes both and stays.
  for (const md of ['Steps:\n\n1. first\n2. ', 'a\n\n##\n\nb']) {
    await tool(agent, 'update_issue', { issue: 'SLATE-1', description: md });
    await expect(editor).toContainText(md.startsWith('Steps') ? 'Steps:' : 'b', { timeout: 2_000 });
    await page.waitForTimeout(500);
    await expect(notice).toHaveCount(0);
    await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
    expect(await remoteDescription(agent)).toBe(md);
  }
  await agent.close();
});
