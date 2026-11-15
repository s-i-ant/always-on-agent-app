/**
 * The app shell, from this device first (v99).
 *
 * - index.html: served from the cache at once; the network copy is fetched
 *   behind it. If the server is now naming different file versions, they are
 *   downloaded too and every open window is told (`shell-updated`), and the
 *   app reloads into the new build (app.js `onShellUpdated`). A launch never
 *   waits on the network, and a deploy still lands within seconds — not on
 *   the second relaunch, which is why this was network-first before.
 * - `/x.js?v=<stamp>` and `/app.css?v=…`: one URL per file version (server.js
 *   `assetVersions`), so the cached copy is kept until a newer one replaces it.
 * - Fonts, icons, the manifest and Mermaid: cache first, refreshed behind.
 * - Anything else (an unversioned module on a browser without import maps):
 *   network first, the cache as the fallback, as before v99.
 *
 * API traffic is never cached — a stale transcript or a replayed chat response
 * would be worse than an error. The device copy of chats lives in IndexedDB
 * (store.js), behind its own revalidation.
 *
 * Bump CACHE only when this file's strategy changes; file versions take care
 * of every ordinary release.
 */
const CACHE = 'aaa-shell-v2';

const STATIC = [
  '/manifest.webmanifest',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/favicon-64.png',
  // Fonts are part of the shell: a cache miss means a visible reflow.
  '/fonts/literata.woff2',
  '/fonts/literata-italic.woff2',
  '/fonts/inter.woff2',
  '/fonts/atkinson.woff2',
  '/fonts/plex.woff2',
  '/fonts/grotesk.woff2',
];

/** Every versioned URL a shell page names: its stylesheet, modules and preloads. */
function versionedUrls(html) {
  return [...new Set(html.match(/\/[\w./-]+\?v=[a-z0-9]+/g) ?? [])];
}

/** A versioned file is kept only if the server vouched for exactly that version. */
async function putVersioned(cache, url, res) {
  const v = new URL(url, self.location.origin).searchParams.get('v');
  if (!res.ok || res.headers.get('X-Asset-Version') !== v) return false;
  await cache.put(url, res);
  return true;
}

async function fetchShell() {
  const res = await fetch('/', { cache: 'no-cache' });
  // v82: a 5xx is the proxy answering while the server restarts (Tailscale
  // Serve returns 502), not a page. Never cache it or act on it.
  if (!res.ok) throw new Error(`shell ${res.status}`);
  return res;
}

/** Download every file a shell names that isn't cached yet. True if all arrived. */
async function precache(cache, urls) {
  let ok = true;
  await Promise.all(urls.map(async (u) => {
    if (await cache.match(u)) return;
    try {
      if (!(await putVersioned(cache, u, await fetch(u)))) ok = false;
    } catch { ok = false; }
  }));
  return ok;
}

/** Drop file versions no shell names any more. */
async function prune(cache, keep) {
  const wanted = new Set(keep.map((u) => new URL(u, self.location.origin).href));
  for (const req of await cache.keys()) {
    const url = new URL(req.url);
    if (url.searchParams.has('v') && !wanted.has(url.href)) await cache.delete(req);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(STATIC).catch(() => {});
    const res = await fetchShell();
    const html = await res.clone().text();
    await precache(cache, versionedUrls(html));
    await cache.put('/', res);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/*
 * Behind every launch: is there a newer shell? Several windows launching at
 * once share one check.
 */
let checking = null;

function checkForUpdate() {
  if (checking) return checking;
  checking = (async () => {
    const cache = await caches.open(CACHE);
    const old = await cache.match('/');
    const res = await fetchShell();
    const html = await res.clone().text();
    const next = versionedUrls(html);
    const before = old ? versionedUrls(await old.text()) : [];
    const changed = next.join() !== before.join();
    // Files first, then the page that names them: the next launch must find
    // everything it asks for already here.
    if (changed && !(await precache(cache, next))) return;
    await cache.put('/', res);
    if (!changed) return;
    await prune(cache, next);
    if (!old) return;   // first copy: nothing was running an older build
    for (const client of await self.clients.matchAll({ type: 'window' })) {
      client.postMessage({ type: 'shell-updated' });
    }
  })().catch(() => { /* offline or restarting: the cached shell stands */ })
    .finally(() => { checking = null; });
  return checking;
}

// The app asks when it comes back to the foreground: an iOS app held in
// memory for days never navigates, so the launch-time check alone missed it.
self.addEventListener('message', (event) => {
  if (event.data?.type === 'check') event.waitUntil(checkForUpdate());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept the API, and never the SSE streams in particular.
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith((async () => {
      const hit = await caches.match('/');
      const update = checkForUpdate();
      event.waitUntil(update);
      if (hit) return hit;
      // No shell on this device yet: the network, as on a first visit.
      return fetch(request).catch(() => Response.error());
    })());
    return;
  }

  if (url.searchParams.has('v')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      const res = await fetch(request);
      event.waitUntil(putVersioned(cache, request.url, res.clone()).catch(() => {}));
      return res;
    })());
    return;
  }

  if (STATIC.includes(url.pathname) || url.pathname === '/vendor/mermaid.min.js') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      const fresh = fetch(request).then((res) => {
        if (res.ok) cache.put(request, res.clone()).catch(() => {});
        return res;
      });
      if (hit) { event.waitUntil(fresh.catch(() => {})); return hit; }
      return fresh.catch(() => Response.error());
    })());
    return;
  }

  // Network first, with the cache as an offline fallback only.
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res.status >= 500) return caches.match(request).then((hit) => hit ?? res);
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(request).then((hit) => hit ?? Response.error())),
  );
});

/*
 * Web Push.
 *
 * iOS forbids a silent push: if this handler does not show a notification,
 * Safari shows a generic one of its own. The server therefore decides whether
 * to send at all (it skips when an SSE subscriber is watching) rather than the
 * push arriving and being suppressed here.
 */
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'AAA', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || 'AAA', {
      body: payload.body || '',
      // A tag collapses repeats: a second "Claude replied" for the same chat
      // replaces the first rather than stacking.
      tag: payload.tag || 'aaa',
      data: { url: payload.url || '/', ...(payload.data || {}) },
      icon: '/icons/icon-192.png',
      badge: '/icons/favicon-64.png',
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/';
  // Focus an existing window rather than opening a second copy of the app.
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if ('focus' in client) {
        if ('navigate' in client && target !== '/') await client.navigate(target).catch(() => {});
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
