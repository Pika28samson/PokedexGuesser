const SHELL_CACHE = "pokedex-guesser-shell-v139";
const OFFLINE_CACHE = "pokedex-guesser-offline-v1";
const appUrl = self.registration.scope;
const shellUrls = [
  "./",
  "./static/online-score.js?v=13",
  "./static/line-mode.js?v=13",
  "./static/larp-roster.js?v=1",
  "./static/online.js?v=68",
  "./static/online-room.js?v=49",
  "./static/online-webrtc.js?v=3",
  "./static/online-doodle.js?v=18",
  "./static/invite-qr.js?v=2",
  "./static/emotes.js?v=15",
  "./static/emote_king_thumbs_up_01.webp",
  "./static/emote_king_cry.webp",
  "./static/emote_king_laugh.webp",
  "./static/emote_king_angry.webp",
  "./static/manifest.json",
  "./static/logo.png",
  "./static/icon-192.png",
  "./static/icon-512.png"
].map(path => new URL(path, appUrl).href);

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const page = await fetch(appUrl, { cache: "reload" });
    if (!page.ok || !page.headers.get("Content-Type")?.includes("text/html")) {
      throw new Error("Could not save the game page");
    }
    await cache.addAll(shellUrls.slice(1, 14).map(url => new Request(url, { cache: "reload" })));
    await cache.put(appUrl, page);
    await Promise.allSettled(shellUrls.slice(14).map(url => cache.add(new Request(url, { cache: "reload" }))));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith("pokedex-guesser-shell-") && key !== SHELL_CACHE)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const page = request.mode === "navigate" && [appUrl, new URL("index.html", appUrl).href]
    .includes(url.origin + url.pathname);
  if (page) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok && response.headers.get("Content-Type")?.includes("text/html")) {
          await caches.open(SHELL_CACHE)
            .then(cache => cache.put(appUrl, response.clone()))
            .catch(() => {});
        }
        return response;
      } catch {
        return await matchCached(SHELL_CACHE, appUrl) || Response.error();
      }
    })());
    return;
  }
  if (shellUrls.includes(url.href)) {
    event.respondWith(matchCached(SHELL_CACHE, request).then(response => response || fetch(request)));
    return;
  }
  if (url.hostname === "raw.githubusercontent.com" &&
      /^\/PokeAPI\/sprites\/[^/]+\/sprites\/pokemon\//i.test(url.pathname)) {
    let saved;
    const response = (async () => {
      const cached = await matchCached(OFFLINE_CACHE, request);
      if (cached) return cached;
      const sprite = await fetch(request);
      if (sprite.ok && sprite.headers.get("Content-Type")?.startsWith("image/")) {
        const copy = sprite.clone();
        saved = caches.open(OFFLINE_CACHE)
          .then(cache => cache.put(request, copy))
          .catch(() => {});
      }
      return sprite;
    })();
    event.respondWith(response);
    event.waitUntil(response.then(() => saved, () => {}));
  }
});

function matchCached(name, request) {
  return caches.match(request, { cacheName: name, ignoreVary: true }).catch(() => undefined);
}
