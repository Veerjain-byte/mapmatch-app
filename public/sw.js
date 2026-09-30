// Service worker: caches the static app shell so pages open instantly and
// offline. It never touches /api/* (live data, auth, the SSE stream) or
// other origins (basemap tiles): those always go to the
// network untouched.
//
// Pages: network first, falling back to the cached copy when offline.
// Assets: served from cache, refreshed in the background (the next load gets
// the new version). Bump VERSION to drop old caches on deploy.

const VERSION = 'mapmatch-shell-v7';
const SHELL = [
  '/',
  '/dashboard',
  '/tracker',
  '/css/base.css',
  '/css/app.css',
  '/css/pages.css',
  '/css/tracker.css',
  '/fonts/inter-var-latin.woff2',
  '/fonts/jetbrains-mono-var-latin.woff2',
  '/js/main.js',
  '/js/ui.js',
  '/js/charts.js',
  '/js/app.js',
  '/js/map.js',
  '/js/overview.js',
  '/js/simulator.js',
  '/js/validation.js',
  '/js/system.js',
  '/js/admin.js',
  '/js/account.js',
  '/js/landing.js',
  '/js/tracker.js',
  '/js/pwa.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) =>
      // One missing file must not fail the whole install.
      Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('mapmatch-shell-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/** Only complete, same-origin, non-redirected 200s are worth keeping. */
const cacheable = (res) => res && res.ok && res.status === 200 && !res.redirected && res.type === 'basic';

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // tiles, geocoder, router: network only
  if (url.pathname.startsWith('/api/')) return; // never live data, never the stream
  if (url.pathname === '/login' || url.pathname === '/logout' || url.pathname === '/sw.js') return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (cacheable(res)) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(async () => (await caches.match(req)) || (await caches.match('/')) || Response.error())
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const fresh = fetch(req)
        .then((res) => {
          if (cacheable(res)) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || fresh;
    })
  );
});
