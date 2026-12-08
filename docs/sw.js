const CACHE = "track-correct-v4";

const PRECACHE = [
  "./",
  "./index.html",
  "./css/app.css?v=3",
  "./js/app.js",
  "./js/map.js",
  "./js/process.js",
  "./js/detect.js",
  "./js/detect_dol.js",
  "./js/csv.js",
  "./js/coords.js",
  "./js/anchors.js",
  "./js/zip.js",
  "./correct.worker.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./vendor/leaflet/leaflet.js",
  "./vendor/leaflet/leaflet.css",
  "./vendor/leaflet/images/layers.png",
  "./vendor/leaflet/images/layers-2x.png",
  "./vendor/leaflet/images/marker-icon.png",
  "./vendor/leaflet/images/marker-icon-2x.png",
  "./vendor/leaflet/images/marker-shadow.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("/sw.js")) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstPage(request));
    return;
  }

  event.respondWith(cacheFirst(request));
});

async function networkFirstPage(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put("./index.html", response.clone());
    return response;
  } catch {
    return (await cache.match("./index.html")) || (await cache.match("./"));
  }
}

async function cacheFirst(request) {
  if (request.cache === "reload" || request.cache === "no-store" || request.cache === "no-cache") {
    return fetch(request);
  }
  const hit = await caches.match(request);
  if (hit) return hit;
  return fetch(request);
}
