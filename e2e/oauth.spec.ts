import { authorizeUrl, callbackServer, exchangeCode, expect, mcpClient, pkcePair, registerClient, shot, signUp, test, tool } from './helpers';

// The app's redirect URI is a real loopback listener (see callbackServer) rather than a page.route stub.
test('a signed-out person approves Claude over OAuth after a passkey sign-in, and disconnecting cuts it off', async ({ page }) => {
  const app = await callbackServer();
  try {
    await signUp(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);

    const clientId = await registerClient('Claude Code (e2e)', app.redirectUri);
    const { verifier, challenge } = pkcePair();

    // Review focus 3: signed out → login with next → passkey → back on the consent page.
    await page.goto(authorizeUrl(clientId, app.redirectUri, challenge, 'st-1'));
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.getByRole('button', { name: 'Sign in with passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Connect Claude Code (e2e) to Slate' })).toBeVisible();
    await shot(page, '10-consent');

    // The consent page asks for a level, defaulting to Edit. This owner may also pick Manage.
    const level = page.locator('select[name=access]');
    await expect(level).toHaveValue('edit');
    await expect(level.locator('option')).toHaveText(['Read', 'Edit', 'Manage (admins and owners)']);
    await shot(page, 'consent-access');

    const callback = page.waitForURL(/127\.0\.0\.1:\d+\/callback/);
    await page.getByRole('button', { name: 'Allow' }).click();
    await callback;
    const url = new URL(page.url());
    expect(url.searchParams.get('state')).toBe('st-1');
    const access = await exchangeCode(clientId, app.redirectUri, url.searchParams.get('code')!, verifier);

    const agent = await mcpClient(access);
    expect((await tool(agent, 'whoami')).client.name).toBe('Claude Code (e2e)');
    await agent.close();

    // Review focus 2: disconnecting in Settings ends access at once.
    await page.goto('/');
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByLabel('Access for Claude Code (e2e)')).toHaveValue('edit');
    const disconnect = page.getByRole('button', { name: /^Disconnect Claude Code \(e2e\), connected / });
    await disconnect.click();
    const dialog = page.getByRole('dialog', { name: 'Disconnect Claude Code (e2e)?' });
    await expect(dialog).toContainText('It loses access to Slate at once. It can ask to connect again.');
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(disconnect).toHaveCount(0);
    await expect(mcpClient(access)).rejects.toThrow();
  } finally {
    await app.close();
  }
});

test('denying returns access_denied to the app', async ({ page }) => {
  const app = await callbackServer();
  try {
    await signUp(page);
    const clientId = await registerClient('Some App', app.redirectUri);
    const { challenge } = pkcePair();
    await page.goto(authorizeUrl(clientId, app.redirectUri, challenge, 'st-2'));
    const callback = page.waitForURL(/127\.0\.0\.1:\d+\/callback/);
    await page.getByRole('button', { name: 'Deny' }).click();
    await callback;
    expect(new URL(page.url()).searchParams.get('error')).toBe('access_denied');
  } finally {
    await app.close();
  }
});
