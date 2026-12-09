import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const logo = readFileSync('web/brand/logo.svg', 'utf8');
// At install-icon sizes the glow's filter region visibly clips its blur; give it room.
const pwaLogo = logo.replace('x="-30%" y="-30%" width="160%" height="160%"', 'x="-50%" y="-50%" width="200%" height="200%"');
if (pwaLogo === logo) throw new Error('web/brand/logo.svg changed its glow filter; update scripts/render-icons.ts.');

/**
 * The maskable PWA icon: launchers crop it to any shape inside a circle of 80% of its width, so the tile is full
 * bleed (no rounded corners, no rim) and the S, glow included, is scaled to 80% around the centre.
 */
const maskable = pwaLogo
  .replace('<rect width="64" height="64" rx="16" fill="#0d0f18"/>', '<rect width="64" height="64" fill="#0d0f18"/>')
  .replace(/\s*<rect x="\.5"[^>]*\/>/, '')
  .replace('<g fill="none"', '<g transform="translate(32 32) scale(.8) translate(-32 -32)"><g fill="none"')
  .replace('</g>\n</svg>', '</g></g>\n</svg>');
if (!maskable.includes('scale(.8)') || !maskable.includes('</g></g>') || maskable.includes('rx=')) {
  throw new Error('web/brand/logo.svg changed shape; update the maskable icon in scripts/render-icons.ts.');
}

// Opaque icons (iOS fills transparency with black) sit on the app's background colour.
const targets: Array<{ svg: string; out: string; size: number; background: string }> = [
  { svg: readFileSync('public/favicon.svg', 'utf8'), out: 'public/favicon-32.png', size: 32, background: 'transparent' },
  { svg: logo, out: 'public/apple-touch-icon.png', size: 180, background: '#07080d' },
  // PWA install icons (public/manifest.webmanifest): the rounded tile, and the full-bleed maskable tile.
  { svg: pwaLogo, out: 'public/icon-192.png', size: 192, background: 'transparent' },
  { svg: pwaLogo, out: 'public/icon-512.png', size: 512, background: 'transparent' },
  { svg: maskable, out: 'public/icon-maskable-512.png', size: 512, background: '#0d0f18' },
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const t of targets) {
  await page.setViewportSize({ width: t.size, height: t.size });
  await page.setContent(
    `<html><body style="margin:0;background:${t.background}">${t.svg.replace('<svg ', `<svg width="${t.size}" height="${t.size}" style="display:block" `)}</body></html>`,
  );
  await page.locator('svg').screenshot({ path: t.out, omitBackground: t.background === 'transparent' });
  console.log(`wrote ${t.out}`);
}
await browser.close();
