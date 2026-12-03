const CACHE_NAME = 'nwow-wsp-monitor-v2.0.56-beta';
const TILE_CACHE_NAME = 'nwow-wsp-map-tiles-v1';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './offline-map.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(ASSETS.map((u) => cache.add(u)))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== TILE_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  const isTile =
    url.includes('tile.openstreetmap.org') ||
    url.includes('arcgisonline.com/ArcGIS/rest/services/World_Imagery');

  if (isTile) {
    event.respondWith(
      caches.open(TILE_CACHE_NAME).then(async (tileCache) => {
        const cached = await tileCache.match(event.request);
        if (cached) return cached;
        try {
          const resp = await fetch(event.request);
          if (resp && resp.ok) {
            try { await tileCache.put(event.request, resp.clone()); } catch (_) {}
          }
          return resp;
        } catch (_) {
          return new Response('', { status: 503, statusText: 'Offline tile unavailable' });
        }
      })
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request)).catch(() =>
      event.request.mode === 'navigate' ? caches.match('./index.html') : Response.error()
    )
  );
});
