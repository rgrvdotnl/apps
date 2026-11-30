/* SPDX-License-Identifier: MIT */
/* service-worker.js -- the PT Player offline cache.
 *
 * This is a template: dist.sh replaces cde9ad88eb440b1e with a hash of the
 * files in the pack, so a new build gets a new cache without anyone having to
 * bump a version by hand. The source tree is not served, so the placeholder
 * never runs where it matters.
 */
const CACHE_NAME = "ptplayer-cde9ad88eb440b1e";
const ASSETS = [
  "./index.html",
  "./app.js",
  "./remote.js",
  "./worklet.js",
  "./style.css",
  "./manifest.json",
  "./petcore.js",
  "./petcore.wasm",
  "./console/fire.js",
  "./console/tracker.js",
  "./console/tracker_page.js",
  "./console/tracker.css",
  "./icon-192x192.png",
  "./icon-512x512.png",
  "./apple-touch-icon.png",
  "./favicon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(
        ASSETS.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.map((name) => {
        if (name.startsWith("ptplayer-") && name !== CACHE_NAME)
          return caches.delete(name);
        return undefined;
      })))
      .then(() => self.clients.claim())
  );
});

/* Cache first: the page is a single pack with a cache version derived from
 * its contents, so an installed copy works offline and a new deployment is
 * what changes the version. Navigations fall back to the shell when the
 * network is absent. */
self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;

      return fetch(request).then((response) => {
        if (response && response.status === 200 &&
            response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      }).catch(() => {
        if (request.mode === "navigate")
          return caches.match("./index.html");
        return undefined;
      });
    })
  );
});
