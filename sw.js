// Sube la versión cada vez que cambies algún archivo de la app.
const CACHE = 'comics-pwa-v5';
const FILES = [
  './', './index.html', './styles.css', './app.js', './manifest.webmanifest',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png',
  './fonts/bricolage-grotesque-latin-600-normal.woff2',
  './fonts/bricolage-grotesque-latin-800-normal.woff2',
  './fonts/instrument-sans-latin-400-normal.woff2',
  './fonts/instrument-sans-latin-600-normal.woff2',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

// Primero la caché (arranque instantáneo y sin conexión); en paralelo se baja la versión nueva.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.match(req).then(cached => {
    const network = fetch(req).then(res => {
      if (res.ok) {
        const copy = res.clone();               // clonar YA, antes de entregar la respuesta
        caches.open(CACHE).then(c => c.put(req, copy));
      }
      return res;
    }).catch(() => cached || Response.error());
    if (cached) e.waitUntil(network.catch(() => {}));
    return cached || network;
  }));
});
