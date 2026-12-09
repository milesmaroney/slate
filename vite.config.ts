import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Writes dist/sw.js from the public/sw.js template (Vite has already copied it there verbatim): `self.__PRECACHE__`
 * becomes '/' plus every built /assets/ URL, and `self.__VERSION__` a hash of that list and index.html, so any change
 * to the shell makes a new worker.
 */
function serviceWorker(): Plugin {
  let publicDir = 'public';
  return {
    name: 'slate-service-worker',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    writeBundle(options, bundle) {
      const files = Object.keys(bundle)
        .filter((f) => f.startsWith('assets/') && !f.endsWith('.map'))
        .sort();
      const precache = ['/', ...files.map((f) => `/${f}`)];
      const index = bundle['index.html'];
      const html = index && index.type === 'asset' ? String(index.source) : '';
      const version = createHash('sha256').update(JSON.stringify(precache)).update(html).digest('hex').slice(0, 12);
      const template = readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
      // Each placeholder appears exactly once, so nothing is left unreplaced.
      for (const p of ['self.__PRECACHE__', 'self.__VERSION__']) if (template.split(p).length !== 2) throw new Error(`public/sw.js must contain ${p} exactly once.`);
      const source = template.replace('self.__PRECACHE__', JSON.stringify(precache)).replace('self.__VERSION__', JSON.stringify(version));
      writeFileSync(path.join(options.dir ?? 'dist', 'sw.js'), source);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), serviceWorker()],
  server: { proxy: { '/api': { target: 'http://localhost:8787', ws: true } } },
});
