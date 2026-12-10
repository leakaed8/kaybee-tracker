// Bump this on every deploy that changes this file's own caching logic —
// it's what lets `activate` below tell "my own caches from an older
// version of this file" apart from the current ones, so they get cleaned
// up instead of piling up forever. It does NOT need to change for an
// ordinary app deploy (new JS/CSS bundle) — Vite's hashed asset filenames
// already make old bundle caches naturally unreachable once a new
// index.html stops referencing them.
const CACHE_VERSION = "kb-shell-v1";

// Fetched once here as a baseline so a genuinely fresh offline open (no
// prior page load at all on this device) still has something to show —
// belt-and-suspenders on top of the runtime caching below, which is what
// actually keeps this fresh after that.
const SHELL_URLS = ["/", "/index.html"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(SHELL_URLS).catch(() => {
      // A brand-new deploy's very first install can race a slow/offline
      // connection — not fatal, the runtime fetch handler below still
      // populates the cache on the next successful load either way.
    }))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n !== CACHE_VERSION).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* ignore malformed payload */ }
  event.waitUntil(
    self.registration.showNotification(data.title || "KayBee Tracker", {
      body: data.body || "",
      data: { url: data.url || "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow(event.notification.data?.url || "/"));
});

// ---------- Offline app-shell caching ----------
// The whole point: a rep who hasn't had signal in hours should still be
// able to OPEN the app (even if some data inside it is a bit stale) rather
// than get a blank "no connection" page before React ever gets a chance to
// run its own, already-solid offline handling (cached doctors/clients/
// products, queued visits/punches). Three tiers, by request type:
//
// 1. /api/* — never touched here. The app's own request() helper (api.js)
//    depends on a real fetch rejection to detect "no connection" and queue
//    things locally; a service worker answering from a cache here would
//    make that detection lie and could silently serve stale business data
//    instead of a real server response.
// 2. Same-origin, NOT under /assets/ — the HTML shell, this file, icons,
//    etc. These have stable URLs whose content CAN change on a later
//    deploy, so: try the network first (to pick up a new version while
//    online), fall back to whatever's cached only if that fails.
// 3. Same-origin, under /assets/ — Vite's hashed JS/CSS/image bundles.
//    The hash IS the content — the same URL can never mean different
//    bytes, so cache-first is both safe and the fastest/most offline-proof
//    option: serve from cache immediately if present, otherwise fetch once
//    and cache it for next time.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  const isHashedAsset = url.pathname.startsWith("/assets/");

  // The cache WRITE must be handed to event.waitUntil(), separately from
  // whatever's handed to respondWith() — a promise that's only ever
  // chained off the RESPONSE (as this used to be) has no guaranteed
  // lifetime of its own once that response promise settles, and the
  // browser can tear the worker down mid-write, silently dropping the
  // cache entry. waitUntil() is what actually keeps it alive long enough.
  const stash = (res) => {
    if (res.ok) {
      const copy = res.clone();
      event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy)).catch(() => {}));
    }
    return res;
  };

  if (isHashedAsset) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then(stash))
    );
    return;
  }

  const isNavigation = req.mode === "navigate";
  event.respondWith(
    fetch(req)
      .then(stash)
      .catch(() => caches.match(req).then((cached) => cached || (isNavigation ? caches.match("/index.html") : undefined)))
  );
});
