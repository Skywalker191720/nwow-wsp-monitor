const CACHE_NAME = 'nwow-wsp-monitor-v2.0.5-beta';
const TILE_CACHE_NAME = 'nwow-wsp-map-tiles-v1';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './map-module.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'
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
      caches.open(TILE_CACHE_NAME).then((tileCache) =>
        fetch(event.request)
          .then((resp) => {
            if (resp && resp.ok) {
              tileCache.put(event.request, resp.clone());
            }
            return resp;
          })
          .catch(() => tileCache.match(event.request))
      )
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
