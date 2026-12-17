/* Casa's service worker: a fast start and an honest offline page.
 *
 * WHAT IT CACHES: the app's own code and styles, and nothing else. Versioned
 * assets (`/assets/…?v=<hash>`) are cache-first because a given URL can never
 * change; the handful of unversioned ones (the backdrop, the app icons) are
 * stale-while-revalidate. One offline page is kept for when the network is
 * gone.
 *
 * WHAT IT NEVER TOUCHES: anything under /api/ (states, rooms, cameras, money,
 * people, the signed snapshot and the map tiles all live there), /auth/ (the
 * sign-in redirects and their Set-Cookie), /.well-known/, any non-GET, any
 * other origin, and any URL carrying a signature or a cache-buster (`sig`,
 * `t`, `exp`, `access_token`, `token`) wherever it lives. For those the worker
 * does not call respondWith at all, so the browser handles them exactly as if
 * there were no worker. A house app that showed a cached "locked" would be
 * worse than one that showed nothing, and a signed camera URL is a
 * credential that must not outlive its expiry in a cache.
 *
 * VERSIONING: the page registers `/sw.js?v=<hash>`, where <hash> is the same
 * content hash the image build stamps into every asset URL (see Dockerfile).
 * A deploy therefore changes the worker's URL, the browser installs the new
 * worker, and `activate` deletes every cache that is not this version's. No
 * number is bumped by hand.
 *
 * NAVIGATIONS are network-first, never served from cache: the page is tiny,
 * and a cached shell would boot, fail to reach /api/v1/me and show the
 * sign-in screen, which is a lie about why nothing works. Offline gets the
 * offline page instead, which says so.
 *
 * SHARING: the manifest's share_target POSTs a shared link, text or picture
 * to /share/kitchen (Kitchen → Add recipe). The worker answers that one POST
 * itself: a picture goes into the `share-inbox` cache (the page reads it once
 * and deletes it; that cache is not `casa-`, so a deploy does not drop it
 * mid-share) and the page opens at #kitchen/add?url=…&photo=1. Without the
 * worker the server's /share/kitchen redirects the same way, minus the
 * picture (docs/kitchen.md "Sharing to casa").
 *
 * Kept as a classic script (not a module worker) so it registers in every
 * browser that has service workers at all. `casaRoute` is the whole policy as
 * one pure function, exposed so test/pwa.test.mjs can exercise it in Node.
 */
'use strict';

const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const CACHE = `casa-shell-${VERSION}`;
const OFFLINE = '/offline.html';

/* Query keys that make a URL a capability or a one-off. A URL carrying any of
   these is never cached, even outside /api/ — belt and braces for the `&t=`
   signed-URL rule. */
const SIGNED = ['sig', 't', 'exp', 'access_token', 'token'];
/* Paths the worker must never answer for, by prefix. */
/* `/s/` is the Library's open share links (capabilities, revocable): never cached, never the offline page. */
const NEVER = ['/api/', '/auth/', '/.well-known/', '/healthz', '/sw.js', '/s/'];

/**
 * The whole caching policy. Returns one of:
 *   'pass'   — do not respondWith; the browser fetches as if there were no worker
 *   'page'   — a navigation: network first, the offline page if that fails
 *   'shell'  — a versioned asset of THIS build: cache first
 *   'static' — an unversioned asset: stale-while-revalidate
 */
function casaRoute(href, method, mode, origin, version) {
  let u;
  try { u = new URL(href); } catch { return 'pass'; }
  if (method !== 'GET') return 'pass';
  if (u.origin !== origin) return 'pass';
  const path = u.pathname;
  if (NEVER.some((p) => path === p.replace(/\/$/, '') || path.startsWith(p))) return 'pass';
  for (const k of SIGNED) if (u.searchParams.has(k)) return 'pass';
  if (mode === 'navigate') return 'page';
  if (path.startsWith('/assets/')) {
    const v = u.searchParams.get('v');
    if (v != null) return v === version ? 'shell' : 'pass';
    return u.search === '' ? 'static' : 'pass';
  }
  return 'pass';
}
self.casaRoute = casaRoute;

/** Is this the share sheet's POST to Kitchen (manifest share_target)? */
function casaShare(href, method, origin) {
  let u;
  try { u = new URL(href); } catch { return false; }
  return method === 'POST' && u.origin === origin && u.pathname === '/share/kitchen';
}
self.casaShare = casaShare;

/** The shared fields → the page that reads them (src/kitchen-add.ts shareRedirect is the server twin). */
function shareTarget(fields, photo) {
  const q = new URLSearchParams();
  for (const k of ['url', 'text', 'title']) {
    const v = String(fields[k] || '').trim();
    if (v) q.set(k, v.slice(0, 4000));
  }
  if (photo) q.set('photo', '1');
  const s = q.toString();
  return '/#kitchen/add' + (s ? '?' + s : '');
}
self.shareTarget = shareTarget;

async function takeShare(req) {
  const fields = {};
  let photo = false;
  try {
    const form = await req.formData();
    for (const k of ['url', 'text', 'title']) fields[k] = form.get(k) || '';
    const file = form.getAll('photo').find((f) => f && typeof f === 'object' && f.size > 0);
    if (file) {
      const inbox = await caches.open('share-inbox');
      await inbox.put('/share/kitchen/photo', new Response(file, { headers: { 'content-type': file.type || 'image/jpeg' } }));
      photo = true;
    }
  } catch { /* an unreadable share still opens Add recipe, empty */ }
  return Response.redirect(new URL(shareTarget(fields, photo), self.location.origin).href, 303);
}

/** Only a plain, complete, same-origin 200 that does not forbid storing. */
function storable(res) {
  if (!res || res.status !== 200 || res.type !== 'basic') return false;
  const cc = (res.headers.get('cache-control') || '').toLowerCase();
  return !/no-store|private/.test(cc);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // The offline page is the one thing install must have.
    await cache.add(new Request(OFFLINE, { cache: 'reload' }));
    // The rest warms the first start; a miss here is filled on first use.
    await Promise.allSettled([
      `/assets/styles.css?v=${VERSION}`,
      `/assets/desktop.css?v=${VERSION}`,
      `/assets/app.js?v=${VERSION}`,
      `/assets/shell.js?v=${VERSION}`,
      '/assets/backdrop.jpg',
    ].map((u) => cache.add(new Request(u, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('casa-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (storable(res)) cache.put(req, res.clone());
  return res;
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(event.request);
  const fresh = fetch(event.request).then((res) => {
    if (storable(res)) cache.put(event.request, res.clone());
    return res;
  });
  if (hit) {
    event.waitUntil(fresh.catch(() => {}));
    return hit;
  }
  return fresh;
}

async function networkFirstPage(req) {
  try {
    return await fetch(req);
  } catch {
    const cache = await caches.open(CACHE);
    return (await cache.match(OFFLINE))
      || new Response('Casa is offline.', { status: 503, headers: { 'content-type': 'text/plain' } });
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (casaShare(req.url, req.method, self.location.origin)) { event.respondWith(takeShare(req)); return; }
  const kind = casaRoute(req.url, req.method, req.mode, self.location.origin, VERSION);
  if (kind === 'page') event.respondWith(networkFirstPage(req));
  else if (kind === 'shell') event.respondWith(cacheFirst(req));
  else if (kind === 'static') event.respondWith(staleWhileRevalidate(event));
  // 'pass': no respondWith — the request never touches this worker's cache.
});
