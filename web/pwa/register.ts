/**
 * Registers the app-shell service worker (public/sw.js, production builds only; see main.tsx).
 *
 * A new version never swaps itself in: it installs and waits, and `onUpdateReady` is told so the person can choose
 * when to reload ("Update ready — reload"). Applying it activates the waiting worker, and this tab reloads when that
 * worker takes over. Other open tabs are taken over too, but are never reloaded under their person (an open editor
 * or unsent edits, as in FM-36): their own prompt stays up, and its Reload then just reloads.
 *
 * When this page already runs the bundle the waiting worker holds (it loaded from the network after a deploy, e.g.
 * FM-36's reload, while an older tab kept the old worker in charge), a reload would change nothing: the waiting
 * worker is activated quietly instead, with no prompt and no reload.
 */
export function registerServiceWorker(onUpdateReady: (apply: () => void) => void): void {
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  let applying = false;

  sw.addEventListener('controllerchange', () => {
    // Only the tab that asked reloads. The first install, or a quiet takeover, also changes the controller and
    // needs nothing.
    if (applying) location.reload();
  });

  const apply = (registration: ServiceWorkerRegistration) => () => {
    const waiting = registration.waiting;
    if (!waiting) {
      location.reload(); // another tab already applied it; this tab only needs the new shell
      return;
    }
    applying = true;
    waiting.postMessage({ type: 'SKIP_WAITING' });
  };

  const waitingFound = async (registration: ServiceWorkerRegistration) => {
    const waiting = registration.waiting;
    if (!waiting) return;
    if (await runsBundleOf(waiting)) waiting.postMessage({ type: 'SKIP_WAITING' });
    else onUpdateReady(apply(registration));
  };

  const watch = (registration: ServiceWorkerRegistration) => {
    // An update is a worker waiting behind an active one; the very first install activates straight away.
    if (registration.waiting && registration.active) void waitingFound(registration);
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed' && registration.active) void waitingFound(registration);
      });
    });
    // A long-lived tab navigates client-side, so the browser rarely re-checks sw.js on its own. Check on return to
    // the tab and hourly; offline or a failed check is fine, the next one retries.
    const check = () => void registration.update().catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
    setInterval(check, 60 * 60 * 1000);
  };

  const register = () => {
    // updateViaCache 'none': the browser re-fetches sw.js past the HTTP cache on every check.
    sw.register('/sw.js', { updateViaCache: 'none' }).then(watch, (e: unknown) => console.warn('Slate: service worker registration failed.', e));
  };
  if (document.readyState === 'complete') register();
  else addEventListener('load', register, { once: true });
}

/**
 * Whether every built asset this page loaded is in the worker's precache, i.e. the page already runs that version's
 * bundle: the entry script, and every other `/assets/` script, module preload and stylesheet in the document (a deploy
 * can change the CSS alone). Any doubt (no entry script found, no answer within 3 s) counts as no, so the prompt shows.
 */
async function runsBundleOf(worker: ServiceWorker): Promise<boolean> {
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
  if (!entry) return false;
  const urls = [
    ...[...document.querySelectorAll<HTMLScriptElement>('script[src]')].map((s) => s.src),
    ...[...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href], link[rel="modulepreload"][href]')].map((l) => l.href),
  ];
  const assets = new Set<string>();
  for (const href of urls) {
    const url = new URL(href, location.href);
    if (url.origin === location.origin && url.pathname.startsWith('/assets/')) assets.add(url.pathname);
  }
  if (!assets.has(new URL(entry).pathname)) return false;
  const precache = await new Promise<unknown>((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 3000);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    worker.postMessage({ type: 'GET_PRECACHE' }, [channel.port2]);
  });
  if (!Array.isArray(precache)) return false;
  const cached = new Set(precache);
  return [...assets].every((a) => cached.has(a));
}
