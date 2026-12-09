// Slate's app-shell service worker. This is a template: the build (vite.config.ts, `serviceWorker()`) writes
// dist/sw.js with the two placeholders below replaced, the precache list by the built asset URLs plus '/', and the
// version by a hash of them. It caches only the app shell, never what the Worker serves.

const PRECACHE = self.__PRECACHE__;
const CACHE = `slate-shell-${self.__VERSION__}`;

// The Worker's own routes (wrangler.jsonc run_worker_first): never answered here, not even navigations, so OAuth
// consent and uploads always reach the network and offline fail like any request.
const WORKER_ROUTES = ['/api', '/mcp', '/oauth', '/authorize', '/.well-known'];
const isWorkerRoute = (path) => WORKER_ROUTES.some((r) => path === r || path.startsWith(`${r}/`));

/**
 * Fetches one precache URL, refusing anything that isn't the real file: a response that isn't ok, or a hashed asset
 * answered with HTML (the asset server's SPA fallback for a file this deploy no longer has). Either fails the install,
 * so this version is discarded and the browser tries again at its next update check.
 */
async function precache(cache, url) {
  const response = await fetch(new Request(url, { cache: 'reload' }));
  if (!response.ok) throw new Error(`Slate precache: ${url} answered ${response.status}.`);
  if (url.startsWith('/assets/') && (response.headers.get('content-type') || '').includes('text/html')) {
    throw new Error(`Slate precache: ${url} answered with a page, not the asset.`);
  }
  await cache.put(url, response);
}

// No skipWaiting here: a new version waits until the person reloads from "Update ready — reload".
self.addEventListener('install', (event) => {
  // A failed install may leave a partly filled cache. It is never served, since no worker of this version activates;
  // a retry fills it again, and the next activate deletes it if another version wins. Never delete it here: a worker
  // of the same version can share the cache with the active one.
  event.waitUntil(caches.open(CACHE).then((cache) => Promise.all(PRECACHE.map((url) => precache(cache, url)))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n.startsWith('slate-shell-') && n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'SKIP_WAITING') self.skipWaiting();
  // A page asks which bundle this version holds, to tell whether it already runs it (web/pwa/register.ts).
  else if (type === 'GET_PRECACHE' && event.ports[0]) event.ports[0].postMessage(PRECACHE);
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || isWorkerRoute(url.pathname)) return;
  if (request.mode === 'navigate') {
    // Network first; offline, the cached shell (index.html from this version), which then opens the cached replica.
    event.respondWith(fetch(request).catch(() => caches.open(CACHE).then((cache) => cache.match('/')).then((r) => r || Response.error())));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    // Hashed file names never change content, so a cached copy is always right.
    event.respondWith(caches.open(CACHE).then((cache) => cache.match(request)).then((r) => r || fetch(request)));
  }
});
