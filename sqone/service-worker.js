/* SQONE offline cache. Every path is relative to the page root. */
const CACHE_NAME = 'sqone-v2';
const urlsToCache = [
  './',
  './index.html',
  './style.css',
  './midi-file.js',
  './app.js',
  './manifest.json',
  './favicon.svg',
  './icon-192x192.png',
  './icon-512x512.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(
        urlsToCache.map(url => new Request(url, { cache: 'reload' }))
      ))
      .catch(err => console.error('Cache install failed:', err))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(
      names
        .filter(name => name !== CACHE_NAME)
        .map(name => caches.delete(name))
    ))
  );
  self.clients.claim();
});

// Network first; cache as the offline fallback.
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const sameOrigin = new URL(event.request.url).origin === self.location.origin;
  if (!sameOrigin) return;

  event.respondWith(
    fetch(event.request).then(response => {
      if (response && response.status === 200) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
      }
      return response;
    }).catch(() => caches.match(event.request))
  );
});
