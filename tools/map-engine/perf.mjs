// Map load performance, measured through casa's REAL tile proxy code.
//
//   npm run build && node tools/map-engine/perf.mjs [--json out.json] [--net 4g|none] [--runs N] [--route map|home] [--h2]
//
// A mock casa (tools/movies-render/mock.mjs) serves web/ and canned people and
// places; /api/v1/tiles/* is answered by dist/tiles.js (`getTile` and
// `tileHeaders`), the same functions routes.ts uses, with a throwaway cache
// directory, so cold numbers include the real upstream fetch to OSM / Esri.
//
// Three passes on an iPhone 14 viewport (390 x 844 @3x):
//   cold        empty server tile cache, empty browser cache
//   warm-server server cache filled by `cold`, empty browser cache (a new phone,
//               or a phone whose cache was evicted: the common case for tiles)
//   warm        same browser context reloaded (the browser HTTP cache is warm)
// Times are ms from navigation start. `--net 4g` emulates a phone on LTE
// (70 ms RTT, 12 Mbit/s down) through CDP; `none` is loopback.
//
// web/ itself is served by the real src/static.ts (dist/static.js) through the
// mock, so cache headers, compression and modulepreload hints are measured.
// `--route home` opens `/` instead of `/#map` and waits for the app shell
// (boot screen gone) rather than tiles. `--h2` serves HTTPS + HTTP/2 with a
// throwaway self-signed certificate, as Cloudflare serves production (all
// requests multiplexed on one connection); without it the mock is HTTP/1.1,
// where Chromium queues requests six at a time per host, which is pessimistic.
//
// Module waterfall: `moduleWaves` is the depth of the app's own ES module
// fetches as the network saw it (a module is one wave deeper than the latest
// module that had finished arriving before its request started; app.js is
// wave 1). `moduleDone` is when the last of them arrived. Without preload
// hints the waves follow the import graph's depth; with them every module is
// requested as soon as the HTML is parsed.
import { chromium, devices } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEngineMock } from './mock.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const NET = arg('--net', '4g');
const RUNS = Number(arg('--runs', '1'));
const OUT = arg('--json', null);
const BASE = arg('--base', 'map');           // map | sat (which layer is remembered)
const ROUTE = arg('--route', 'map');         // map | home

const H2 = process.argv.includes('--h2');

function selfSigned() {
  const d = mkdtempSync(join(tmpdir(), 'casa-perf-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', join(d, 'k.pem'), '-out', join(d, 'c.pem')], { stdio: 'ignore' });
  const tls = { key: readFileSync(join(d, 'k.pem')), cert: readFileSync(join(d, 'c.pem')) };
  rmSync(d, { recursive: true, force: true });
  return tls;
}

const T = await startEngineMock({ tls: H2 ? selfSigned() : null });
const dataDir = T.dataDir;

// Marks taken inside the page, against performance.now() (= ms since navigation start).
const PROBE = () => {
  const M = (window.__mapPerf = { firstTile: null, partnerPin: null, settled: null, tilesLoaded: 0, appReady: null });
  const check = () => {
    const now = performance.now();
    if (M.appReady == null && document.getElementById('boot')?.hidden && document.getElementById('app') && !document.getElementById('app').hidden) M.appReady = now;
    if (M.partnerPin == null && document.querySelectorAll('#map-stage .people-icon').length >= 2) M.partnerPin = now;
    const imgs = document.querySelectorAll('#map-stage img.leaflet-tile');
    const loaded = document.querySelectorAll('#map-stage img.leaflet-tile-loaded').length;
    if (loaded && M.firstTile == null) M.firstTile = now;
    if (imgs.length && loaded === imgs.length && loaded !== M.tilesLoaded) M.settled = now;
    M.tilesLoaded = loaded;
  };
  new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
};

async function pass(ctx, label) {
  const page = await ctx.newPage();
  if (NET === '4g') {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 70, downloadThroughput: 12e6 / 8, uploadThroughput: 4e6 / 8 });
  }
  await page.addInitScript(PROBE);
  await page.addInitScript((b) => { try { localStorage.setItem('casa.map.base', b); } catch {} }, BASE);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(T.url + (ROUTE === 'home' ? '/' : '/#map'));
  // Map: settled = every tile image in the DOM has loaded and nothing new arrived for 1.5 s.
  // Home: the shell is up and no new resource arrived for 1.5 s.
  const t0 = Date.now();
  let last = -1, quiet = 0;
  while (Date.now() - t0 < 30_000) {
    await page.waitForTimeout(250);
    const s = await page.evaluate((home) => (home
      ? (window.__mapPerf?.appReady != null ? performance.getEntriesByType('resource').length : null)
      : window.__mapPerf?.settled ?? null), ROUTE === 'home');
    if (s != null && s === last) { if ((quiet += 250) >= 1500) break; } else quiet = 0;
    last = s;
  }
  const r = await page.evaluate(() => {
    const res = performance.getEntriesByType('resource');
    const isTile = (e) => e.name.includes('/api/v1/tiles/');
    const tilesE = res.filter(isTile);
    const js = res.filter((e) => /\.m?js(\?|$)/.test(new URL(e.name).pathname + new URL(e.name).search.slice(0, 1)) || /\.js\?/.test(e.name));
    const sum = (a, k) => a.reduce((s, e) => s + (e[k] || 0), 0);
    const nav = performance.getEntriesByType('navigation')[0];
    // The app's own modules (not vendor scripts), in request order.
    const mods = js.filter((e) => /\/assets\/[^/]+\.js/.test(new URL(e.name).pathname)).sort((a, b) => a.startTime - b.startTime);
    const wave = new Map();
    for (const m of mods) {
      let w = 1;
      for (const o of mods) if (o !== m && wave.has(o) && o.responseEnd <= m.startTime + 1) w = Math.max(w, wave.get(o) + 1);
      wave.set(m, w);
    }
    return {
      ...window.__mapPerf,
      domContentLoaded: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      tileRequests: tilesE.length,
      tileBytes: sum(tilesE, 'encodedBodySize'),
      tileTransfer: sum(tilesE, 'transferSize'),
      tileMedianMs: (() => { const d = tilesE.map((e) => e.duration).sort((a, b) => a - b); return d.length ? Math.round(d[d.length >> 1]) : null; })(),
      tileMaxMs: Math.round(Math.max(0, ...tilesE.map((e) => e.duration))),
      modules: mods.length,
      moduleWaves: Math.max(0, ...wave.values()),
      moduleDone: mods.length ? Math.round(Math.max(...mods.map((e) => e.responseEnd))) : null,
      appReady: window.__mapPerf?.appReady != null ? Math.round(window.__mapPerf.appReady) : null,
      jsRequests: js.length,
      jsBytes: sum(js, 'decodedBodySize'),
      jsTransfer: sum(js, 'transferSize'),
      domNodes: document.getElementsByTagName('*').length,
      mapNodes: document.querySelectorAll('#view-map *').length,
    };
  });
  for (const k of ['firstTile', 'partnerPin', 'settled']) if (r[k] != null) r[k] = Math.round(r[k]);
  r.errors = errors;
  r.label = label;
  return { page, r };
}

const browser = await chromium.launch(H2 ? { args: ['--ignore-certificate-errors'] } : {});
const results = [];
for (let i = 0; i < RUNS; i++) {
  T.clearTiles();
  const opts = { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined, ignoreHTTPSErrors: H2 };
  const c1 = await browser.newContext(opts);
  const cold = await pass(c1, 'cold'); await cold.page.close(); await c1.close();
  const c2 = await browser.newContext(opts);
  const ws = await pass(c2, 'warm-server'); await ws.page.close();
  const warm = await pass(c2, 'warm'); await warm.page.close(); await c2.close();
  results.push(cold.r, ws.r, warm.r);
}
await browser.close(); T.cleanup();

const cols = ['label', 'appReady', 'moduleDone', 'moduleWaves', 'partnerPin', 'firstTile', 'settled', 'tileRequests', 'tileTransfer', 'tileMedianMs', 'jsRequests', 'jsTransfer', 'mapNodes'];
console.log(`net=${NET} base=${BASE} route=${ROUTE} http=${H2 ? '2' : '1.1'}`);
console.log(cols.join('\t'));
for (const r of results) console.log(cols.map((c) => r[c] ?? '-').join('\t') + (r.errors.length ? `\tERR ${r.errors.join('; ')}` : ''));
if (OUT) writeFileSync(OUT, JSON.stringify({ net: NET, base: BASE, route: ROUTE, http: H2 ? 2 : 1.1, at: new Date().toISOString(), results }, null, 2));
