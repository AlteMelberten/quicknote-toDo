/**
 * QuickTask Service Worker
 * Bietet Offline-Caching der App-Shell, sodass die PWA unter Windows (Edge/Chrome)
 * und Android sofort startet und ohne Netzwerkverbindung vollständig funktioniert.
 */

const CACHE_NAME = 'quicktask-shell-v3';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/parser.js',
  './js/storage.js',
  './js/config.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Externe Worker- und API-Endpunkte niemals cachen
  if (url.origin !== self.location.origin) {
    return;
  }

  // Network-First mit Cache-Fallback für lokale App-Shell-Dateien (sofortige Updates bei Online-Nutzung)
  event.respondWith(
    fetch(request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const copy = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return networkResponse;
      })
      .catch(() => caches.match(request))
  );
});
