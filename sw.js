// Service worker : l'application s'ouvre sans réseau. Changer VERSION à chaque mise en ligne.
const VERSION = "terrain-srt-0.1.1";
const FICHIERS = ["./", "index.html", "style.css", "app.js", "config.js", "manifest.webmanifest", "icones/icone-192.png", "icones/icone-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FICHIERS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((cles) => Promise.all(cles.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Réseau d'abord pour nos fichiers (mise à jour immédiate quand il y a du réseau), cache sinon.
// Les appels Google ne passent jamais par le cache.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => { const copie = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copie)); return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html")))
  );
});
