import { expect, shot, signUp, test } from './helpers';

test('favicon, touch icon, and the sidebar logo', async ({ page, request }) => {
  // Content type matters: an unknown path falls back to index.html with a 200.
  for (const [path, type] of [['/favicon.svg', 'image/svg+xml'], ['/favicon-32.png', 'image/png'], ['/apple-touch-icon.png', 'image/png']]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    expect(res.headers()['content-type'], path).toContain(type);
  }
  await page.goto('/login');
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute('href', '/favicon.svg');
  await expect(page.getByRole('img', { name: 'Slate' }).first()).toBeVisible();
  await signUp(page);
  await expect(page.getByRole('navigation').getByRole('img', { name: 'Slate' })).toBeVisible();
  await shot(page, '2a-01-sidebar-logo');
});
