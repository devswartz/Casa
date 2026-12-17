/*
 * The installable app: its manifest, its service worker, and the desktop
 * shell's promise that its nav is the phone's nav.
 *
 * The worker is the part that can do real harm quietly. A worker that cached
 * one /api/ response would show a stale "locked" for as long as the cache
 * lived, and one that cached a signed camera URL would keep a credential past
 * its expiry. Neither would ever error. So the policy is tested twice: as the
 * pure `casaRoute` function, and through the worker's REAL fetch listener,
 * run in a sandbox with a fake cache that records every write.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import {
  DESKTOP, SW_URL, isNativeShell, renderedViews, shouldRegisterSW, stepIndex, tabForKey,
} from '../web/assets/shell.js';

const web = (p) => new URL(`../web/${p}`, import.meta.url);
const read = (p) => readFileSync(web(p), 'utf8');

/* ------------------------------------------------------------ manifest -- */

/** Width, height, colour type, and whether a tRNS chunk adds transparency. */
function pngInfo(buf) {
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG', 'not a PNG');
  let off = 8;
  let info = null;
  let trns = false;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    if (type === 'IHDR') {
      info = { w: buf.readUInt32BE(off + 8), h: buf.readUInt32BE(off + 12), colorType: buf[off + 17] };
    }
    if (type === 'tRNS') trns = true;
    if (type === 'IEND') break;
    off += 12 + len;
  }
  return { ...info, trns };
}

const manifest = JSON.parse(read('app.webmanifest'));

test('the manifest names the app and opens it standalone at the root', () => {
  assert.equal(manifest.name, 'Casa');
  assert.equal(manifest.short_name, 'Casa');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.id, '/');
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
});

test('index.html links the manifest, and the theme colour agrees with it', () => {
  const html = read('index.html');
  assert.match(html, /<link rel="manifest" href="\/app\.webmanifest">/);
  const meta = html.match(/<meta name="theme-color" content="([^"]+)">/);
  assert.ok(meta, 'no theme-color meta');
  assert.equal(meta[1].toLowerCase(), manifest.theme_color.toLowerCase());
});

test('every manifest icon exists, is the size it claims, and is OPAQUE', () => {
  assert.ok(manifest.icons.length >= 4);
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\/assets\//, `${icon.src} must live under /assets/`);
    assert.equal(icon.type, 'image/png', `${icon.src}: PNG only — an SVG with rounded corners is not opaque`);
    const file = web(icon.src.slice(1));
    assert.ok(existsSync(file), `${icon.src} is missing`);
    const { w, h, colorType, trns } = pngInfo(readFileSync(file));
    assert.equal(`${w}x${h}`, icon.sizes, `${icon.src} claims ${icon.sizes}, is ${w}x${h}`);
    // 2 = truecolour without alpha; 4 and 6 carry an alpha channel.
    assert.equal(colorType, 2, `${icon.src} has an alpha channel (colour type ${colorType})`);
    assert.equal(trns, false, `${icon.src} has a tRNS transparency chunk`);
  }
});

test('the install-required sizes are present: 192 and 512, plus a maskable 512', () => {
  const has = (size, purpose) => manifest.icons.some((i) => i.sizes === size && (i.purpose || 'any').split(' ').includes(purpose));
  assert.ok(has('192x192', 'any'));
  assert.ok(has('512x512', 'any'));
  assert.ok(has('512x512', 'maskable'));
});

test('the touch icon and favicon index.html names exist and are opaque', () => {
  const html = read('index.html');
  for (const m of html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]*href="\/([^"]+)"/g)) {
    const file = web(m[1]);
    assert.ok(existsSync(file), `${m[1]} is missing`);
    assert.equal(pngInfo(readFileSync(file)).colorType, 2, `${m[1]} is not opaque`);
  }
});

/* ------------------------------------------------------ service worker -- */

const SW_SRC = read('sw.js');
const ORIGIN = 'https://home.devswartz.com';
const V = 'abc12345';

/**
 * Load web/sw.js the way a browser would — as a classic script with `self` —
 * with fakes for fetch and the Cache API that record what happens.
 */
function loadWorker({ version = V, response } = {}) {
  const listeners = {};
  const puts = [];
  const added = [];
  const deleted = [];
  const store = new Map();
  // Like the real Cache API, a string key resolves against the worker's URL.
  const key = (req) => new URL(typeof req === 'string' ? req : req.url, ORIGIN).href;
  const cache = {
    match: async (req) => store.get(key(req)) ?? undefined,
    put: async (req, res) => { puts.push(key(req)); store.set(key(req), res); },
    add: async (req) => { added.push(key(req)); store.set(key(req), fakeResponse()); },
  };
  const names = new Set(['casa-shell-old1', 'casa-shell-' + version, 'someone-else']);
  const fetched = [];
  const self = {
    location: { href: `${ORIGIN}/sw.js?v=${version}`, origin: ORIGIN },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const ctx = {
    self,
    URL,
    URLSearchParams,
    Request: class { constructor(url) { this.url = new URL(url, ORIGIN).href; } },
    Response: class { constructor(body, init) { this.body = body; this.status = init?.status ?? 200; } static redirect(url, status) { return { redirected: url, status }; } },
    caches: {
      open: async () => cache,
      keys: async () => [...names],
      delete: async (k) => { deleted.push(k); names.delete(k); return true; },
      match: cache.match,
    },
    fetch: async (req) => { fetched.push(req.url); return response ? response(req) : fakeResponse(); },
    console,
  };
  vm.runInNewContext(SW_SRC, ctx, { filename: 'sw.js' });
  return { self, listeners, puts, added, deleted, fetched };
}

function fakeResponse({ status = 200, type = 'basic', cc = 'no-cache' } = {}) {
  return {
    status, type,
    headers: { get: (k) => (k.toLowerCase() === 'cache-control' ? cc : null) },
    clone() { return this; },
  };
}

/** Dispatch one fetch through the worker's own listener. */
async function dispatch(w, url, { method = 'GET', mode = 'cors' } = {}) {
  let responded = null;
  const waits = [];
  w.listeners.fetch({
    request: { url: new URL(url, ORIGIN).href, method, mode },
    respondWith: (p) => { responded = p; },
    waitUntil: (p) => waits.push(p),
  });
  if (responded) await responded;
  await Promise.all(waits);
  await new Promise((r) => setImmediate(r));
  return responded !== null;
}

const route = (url, opts = {}) => loadWorker().self.casaRoute(
  new URL(url, ORIGIN).href, opts.method ?? 'GET', opts.mode ?? 'cors', ORIGIN, V);

test('the API is never the worker\'s business, whatever the request looks like', () => {
  for (const u of ['/api/v1/me', '/api/v1/rooms', '/api/v1/states/light.x', '/api/v1/finance',
    '/api/v1/people', '/api/v1/tiles/12/1/2.png', '/api/v1/clips/abc/video', '/api', '/api/']) {
    assert.equal(route(u), 'pass', u);
    assert.equal(route(u, { mode: 'navigate' }), 'pass', `${u} as a navigation`);
  }
});

test('signed and cache-busted URLs pass straight through, wherever they live', () => {
  for (const u of [
    '/api/v1/s/cam/front_door?exp=1&sig=abc&t=123',
    '/api/v1/snapshot/abc?sig=x',
    '/assets/backdrop.jpg?sig=abc',
    `/assets/app.js?v=${V}&t=1`,
    '/assets/x.png?access_token=zzz',
    '/?token=abc',
  ]) assert.equal(route(u), 'pass', u);
});

test('sign-in is untouched: /auth/*, the well-known file, the IdP, and every non-GET', () => {
  for (const u of ['/auth/login?next=%2F', '/auth/callback?code=a&state=b', '/auth/demo', '/auth/logout']) {
    assert.equal(route(u, { mode: 'navigate' }), 'pass', u);
  }
  assert.equal(route('/auth/demo', { method: 'POST', mode: 'navigate' }), 'pass');
  assert.equal(route('/.well-known/apple-app-site-association'), 'pass');
  assert.equal(route('https://id.devswartz.com/authorize?x=1', { mode: 'navigate' }), 'pass');
  assert.equal(route('/assets/app.js', { method: 'POST' }), 'pass');
  assert.equal(route('/sw.js?v=1'), 'pass');
});

test('the app\'s own pages are network-first navigations; its assets are cached', () => {
  assert.equal(route('/', { mode: 'navigate' }), 'page');
  assert.equal(route('/#map', { mode: 'navigate' }), 'page');
  assert.equal(route('/privacy', { mode: 'navigate' }), 'page');
  assert.equal(route(`/assets/app.js?v=${V}`), 'shell');
  assert.equal(route(`/assets/vendor/leaflet.js?v=${V}`), 'shell');
  assert.equal(route('/assets/backdrop.jpg'), 'static');
  assert.equal(route('/assets/app-icons/icon-192.png'), 'static');
  // Another build's asset is not this cache's to keep.
  assert.equal(route('/assets/app.js?v=deadbeef'), 'pass');
});

test('through the real fetch listener: no /api/ or signed URL ever reaches the cache', async () => {
  const w = loadWorker();
  const never = [
    '/api/v1/me', '/api/v1/rooms', '/api/v1/cameras', '/api/v1/s/cam/porch?exp=9&sig=abc&t=1',
    '/api/v1/snapshot/x?sig=y', '/api/v1/tiles/3/1/1.png', '/assets/backdrop.jpg?sig=a',
    `/assets/app.js?v=${V}&t=5`, '/auth/callback?code=1&state=2',
  ];
  for (const u of never) {
    const handled = await dispatch(w, u);
    assert.equal(handled, false, `${u} must not be answered by the worker`);
  }
  assert.deepEqual(w.puts, [], 'something was written to the cache');

  // And the positive control, through the same listener: an asset IS cached.
  assert.equal(await dispatch(w, `/assets/app.js?v=${V}`), true);
  assert.deepEqual(w.puts, [`${ORIGIN}/assets/app.js?v=${V}`]);
});

test('a response that says private or no-store is not cached even on an asset path', async () => {
  const w = loadWorker({ response: () => fakeResponse({ cc: 'private, max-age=60' }) });
  assert.equal(await dispatch(w, `/assets/x.js?v=${V}`), true);
  const w2 = loadWorker({ response: () => fakeResponse({ cc: 'no-store' }) });
  await dispatch(w2, '/assets/backdrop.jpg');
  assert.deepEqual([...w.puts, ...w2.puts], []);
});

test('an error or an opaque response is never cached', async () => {
  const w = loadWorker({ response: () => fakeResponse({ status: 404 }) });
  await dispatch(w, `/assets/gone.js?v=${V}`);
  const w2 = loadWorker({ response: () => fakeResponse({ type: 'opaque' }) });
  await dispatch(w2, `/assets/x.js?v=${V}`);
  assert.deepEqual([...w.puts, ...w2.puts], []);
});

test('the cache is keyed by the build: install fills this version, activate drops the others', async () => {
  const w = loadWorker({ version: 'feedf00d' });
  const waits = [];
  w.listeners.install({ waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.ok(w.added.includes(`${ORIGIN}/offline.html`), 'the offline page is precached');
  assert.ok(w.added.includes(`${ORIGIN}/assets/app.js?v=feedf00d`));
  assert.ok(w.added.every((u) => !u.includes('/api/')));
  const waits2 = [];
  w.listeners.activate({ waitUntil: (p) => waits2.push(p) });
  await Promise.all(waits2);
  assert.deepEqual(w.deleted, ['casa-shell-old1'], 'old casa caches go; other caches are not ours');
});

test('offline, a navigation gets the offline page instead of a broken app', async () => {
  const w = loadWorker({ response: () => { throw new TypeError('Failed to fetch'); } });
  const waits = [];
  w.listeners.install({ waitUntil: (p) => waits.push(p) });
  // install itself uses cache.add, which the fake does not route through fetch
  await Promise.all(waits);
  let res = null;
  w.listeners.fetch({
    request: { url: `${ORIGIN}/`, method: 'GET', mode: 'navigate' },
    respondWith: (p) => { res = p; },
    waitUntil: () => {},
  });
  assert.ok(res, 'a navigation is answered');
  const out = await res;
  assert.equal(out.status, 200);
  assert.ok(existsSync(web('offline.html')));
  assert.match(read('offline.html'), /offline/i);
});

test('the worker URL carries the build stamp, so a deploy replaces the worker', () => {
  assert.match(SW_URL, /^\/sw\.js\?v=[0-9a-f]+$/);
  // The Dockerfile's sed rewrites `?v=<hex>` in web/assets/*.js, and fails the
  // build if this one is not rewritten.
  const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(docker, /grep -q "sw\.js\?v=\$V" web\/assets\/shell\.js/);
  assert.match(docker, /find web\/assets web\/sw\.js web\/offline\.html/);
});

/* --------------------------------------------------------- the shell ---- */

test('CasaHub is recognised by the message handler it registers, and gets no worker', () => {
  const shell = { webkit: { messageHandlers: { casa: { postMessage() {} } } }, isSecureContext: true,
    navigator: { serviceWorker: {} } };
  const browser = { isSecureContext: true, navigator: { serviceWorker: {} } };
  assert.equal(isNativeShell(shell), true);
  assert.equal(isNativeShell(browser), false);
  assert.equal(isNativeShell({ webkit: { messageHandlers: {} } }), false, 'plain Safari has webkit but no casa handler');
  assert.equal(shouldRegisterSW(shell), false);
  assert.equal(shouldRegisterSW(browser), true);
  assert.equal(shouldRegisterSW({ ...browser, isSecureContext: false }), false);
  assert.equal(shouldRegisterSW({ isSecureContext: true, navigator: {} }), false);
});

test('the marker is the one the iOS shell really registers', () => {
  const swift = readFileSync(new URL('../ios/Casa/WebShellView.swift', import.meta.url), 'utf8');
  assert.match(swift, /controller\.add\([^)]*name:\s*"casa"\)/);
});

test('the desktop breakpoint is one number: the <link media> matches shell.js', () => {
  const html = read('index.html');
  const link = html.match(/<link rel="stylesheet" href="\/assets\/desktop\.css\?v=[0-9a-f]+" media="([^"]+)">/);
  assert.ok(link, 'desktop.css is not linked with a media query (or not ?v= stamped)');
  assert.equal(link[1], DESKTOP);
  // and it comes AFTER styles.css, which is what lets it win at equal specificity
  assert.ok(html.indexOf('desktop.css') > html.indexOf('styles.css'));
});

test('the sidebar is the phone\'s tab bar: one nav, rendered from TABS, read back by the shell', () => {
  const html = read('index.html');
  assert.equal((html.match(/<nav\b/g) || []).length, 1, 'a second nav would be a second list to keep in step');
  const app = read('assets/app.js');
  assert.match(app, /\$\('tabs'\)\.innerHTML = show\.map\(/, 'app.js no longer renders #tabs from TABS');
  assert.equal((app.match(/import '\.\/shell\.js\?v=[0-9a-f]+';/g) || []).length, 1, 'app.js imports shell.js once');
  const css = read('assets/desktop.css');
  assert.match(css, /^\.tabs\{/m, 'desktop.css restyles .tabs rather than adding a nav');
  // shell.js reads tab names off the rendered buttons; it carries no list of its own.
  const shell = read('assets/shell.js');
  assert.doesNotMatch(shell, /\[\s*['"]home['"]\s*,/, 'shell.js has its own tab list');
});

test('number keys follow whatever tabs are rendered, including ones added later', () => {
  const buttons = ['home', 'map', 'cameras', 'claude'].map((v) => ({ dataset: { view: v } }));
  const doc = { querySelectorAll: (sel) => (sel === '#tabs [data-view]' ? buttons : []) };
  const views = renderedViews(doc);
  assert.deepEqual(views, ['home', 'map', 'cameras', 'claude']);
  assert.equal(tabForKey('1', views), 'home');
  assert.equal(tabForKey('4', views), 'claude');
  assert.equal(tabForKey('5', views), null);
  assert.equal(tabForKey('0', views), null);
  assert.equal(tabForKey('a', views), null);
});

test('arrow stepping wraps both ways', () => {
  assert.equal(stepIndex(0, 1, 3), 1);
  assert.equal(stepIndex(2, 1, 3), 0);
  assert.equal(stepIndex(0, -1, 3), 2);
  assert.equal(stepIndex(0, 1, 0), -1);
});

/* ------------------------------------------------- share to Kitchen -- */

test('the share sheet lands in Kitchen: the worker keeps a shared picture and opens Add recipe', async () => {
  assert.equal(manifest.share_target.action, '/share/kitchen');
  const w = loadWorker();
  assert.equal(w.self.casaShare(`${ORIGIN}/share/kitchen`, 'POST', ORIGIN), true);
  assert.equal(w.self.casaShare(`${ORIGIN}/share/kitchen`, 'GET', ORIGIN), false, 'a GET goes to the server, which redirects the same way');
  assert.equal(w.self.casaShare('https://evil.example/share/kitchen', 'POST', ORIGIN), false);
  assert.equal(w.self.shareTarget({ url: 'https://x.example/A', text: ' ', title: 'Chili' }, true), '/#kitchen/add?url=https%3A%2F%2Fx.example%2FA&title=Chili&photo=1');
  const file = { size: 3, type: 'image/png' };
  const form = new Map([['url', ''], ['text', 'see https://x.example/B'], ['title', '']]);
  let responded = null;
  w.listeners.fetch({
    request: { url: `${ORIGIN}/share/kitchen`, method: 'POST', mode: 'navigate', formData: async () => ({ get: (k) => form.get(k) ?? null, getAll: (k) => (k === 'photo' ? [file] : []) }) },
    respondWith: (p) => { responded = p; },
    waitUntil: () => {},
  });
  const res = await responded;
  assert.equal(res.status, 303);
  assert.equal(res.redirected, `${ORIGIN}/#kitchen/add?text=see+https%3A%2F%2Fx.example%2FB&photo=1`);
  assert.deepEqual(w.puts, [`${ORIGIN}/share/kitchen/photo`], 'the picture waits in the share inbox for the page');
  // Any other POST is still none of the worker's business.
  assert.equal(await dispatch(loadWorker(), '/api/v1/kitchen/import/url', { method: 'POST' }), false);
});
