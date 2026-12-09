/*
 * Map tile MEMORY bench (docs/map-engine.md §5c). Not part of `npm test`:
 * it needs Playwright's WebKit. Run:
 *
 *   NODE_PATH=~/.npm/_npx/e41f203b7505f1fb/node_modules \
 *     node test/map-memory-bench.mjs [path/to/map-tiles.js] [--base map|sat] [--json out.json]
 *
 * A self-contained page (vendored Leaflet + the given map-tiles.js, the Map
 * tab's map options and the dark-map per-tile filter) on an iPhone 14
 * (390x844 @3x), tiles from a local server that answers every tile with a
 * real 256 px PNG after 150 ms (LTE + tunnel stand-in), six at a time like
 * WebKit over HTTP/1.1. Pass a map-tiles.js WITHOUT attachBase (the one
 * before e2c5933) and it builds the old single layer the way map-view.js did.
 *
 * Reports, per zoom 4..18 at rest and as the peak over 10 pinch zoom-out/in
 * cycles (16 -> 10 -> 16, driven through Leaflet's own TouchZoom handler):
 *  - tiles: <img> tiles in the DOM with a real src (in flight or loaded)
 *  - decodedMB: loaded tiles x natural w x h x 4 (the decoded bitmaps)
 *  - layerMB: drawn size x dpr^2 x 4 for the FILTERED (dark map) tiles,
 *    the worst case for WebKit giving each filtered, translate3d tile its own
 *    backing store at screen resolution. This is the number the 1024 px
 *    underlay blew up: 37.7 MB per tile.
 *  - visMB: the same clipped to the screen (WebKit tiles big layers, so
 *    this is the floor: every stacked, filtered tile still costs its
 *    on-screen area).
 *  - rssMB: the WebKit web process's resident memory (Linux, so a proxy
 *    for iOS, but a real measurement).
 *  - grey: share of the screen with neither a sharp nor an underlay tile.
 */
import http from 'node:http';
import zlib from 'node:zlib';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const tilesJs = resolve(args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--'))) || join(root, 'web/assets/map-tiles.js'));
const BASE = opt('--base', 'map');
const DELAY = Number(opt('--delay', '150'));
const CYCLES = Number(opt('--cycles', '10'));

const require = createRequire(join(process.env.NODE_PATH || '', 'x.js'));
const { webkit, devices } = require('playwright');

/* A real 256 px RGBA PNG (noise, so it does not compress to nothing). */
function png(seed) {
  const w = 256, h = 256, raw = Buffer.alloc((w * 4 + 1) * h);
  let s = seed >>> 0 || 1;
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const o = y * (w * 4 + 1) + 1 + x * 4;
      raw[o] = 200 + (s & 31); raw[o + 1] = 190 + ((s >> 5) & 31); raw[o + 2] = 170 + ((s >> 10) & 31); raw[o + 3] = 255;
    }
  }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}
const PNGS = [1, 2, 3, 4].map(png);

const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/leaflet.css"><style>
html,body{margin:0;height:100%;background:#0b0e13}#map{position:absolute;inset:0;background:#1a1f27}
.people-tile.map .leaflet-tile{filter:invert(1) hue-rotate(180deg) saturate(.72) brightness(1.35) contrast(.82)}
.leaflet-labels-pane{opacity:0}.leaflet-labels-pane.on{opacity:1}
</style></head><body><div id="map" class="map-stage"></div>
<script src="/leaflet.js"></script>
<script type="module">
import * as mt from '/map-tiles.js';
const URLS = { map: '/api/v1/tiles/{z}/{x}/{y}.png', sat: '/api/v1/tiles/sat/{z}/{x}/{y}.jpg' };
const base = ${JSON.stringify(BASE)};
const map = L.map('map', { attributionControl: false, zoomControl: false, minZoom: 3, maxZoom: 19, zoomSnap: 0.5,
  touchZoom: true, dragging: true, inertia: true, tapHold: true });
map.setView([41.5236, -90.5776], 16, { animate: false });
const layers = {};
if (mt.attachBase) {
  const b = mt.attachBase(L, map, URLS[base], 'people-tile ' + base, 'x');
  layers.main = b.main; if (b.under) layers.under = b.under;
} else {
  layers.main = L.tileLayer(URLS[base], { minZoom: 3, maxZoom: 19, keepBuffer: 2, className: 'people-tile ' + base }).addTo(map);
}
const lbl = mt.attachLabels(L, map, () => base); layers.lbl = lbl.layer;
for (const [k, l] of Object.entries(layers)) l.on('add', () => { l.getContainer().dataset.l = k; }), l._map && (l.getContainer().dataset.l = k);
window.__map = map; window.__layers = layers;
const dpr = devicePixelRatio, W = innerWidth, H = innerHeight;
window.__measure = () => {
  const out = { tiles: 0, inflight: 0, decodedMB: 0, layerMB: 0, visMB: 0, by: {}, levels: new Set() };
  const loaded = { main: [], under: [] };
  for (const img of document.querySelectorAll('img.leaflet-tile')) {
    const src = img.getAttribute('src') || '';
    if (!src || src.startsWith('data:')) continue;
    const l = img.closest('[data-l]')?.dataset.l || '?';
    out.tiles++; out.by[l] = (out.by[l] || 0) + 1;
    const z = src.match(/\\/(\\d+)\\/\\d+\\/\\d+/)?.[1]; if (z) out.levels.add(l + z);
    const done = img.complete && img.naturalWidth > 0;
    if (!done) { out.inflight++; continue; }
    out.decodedMB += img.naturalWidth * img.naturalHeight * 4;
    const r = img.getBoundingClientRect();
    if (getComputedStyle(img).filter !== 'none') {
      out.layerMB += r.width * r.height * dpr * dpr * 4;
      const cw = Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0)), ch = Math.max(0, Math.min(r.bottom, H) - Math.max(r.top, 0));
      out.visMB += cw * ch * dpr * dpr * 4;
    }
    if (loaded[l]) loaded[l].push(r);
  }
  out.decodedMB = +(out.decodedMB / 1048576).toFixed(1); out.layerMB = +(out.layerMB / 1048576).toFixed(1); out.visMB = +(out.visMB / 1048576).toFixed(1);
  out.levels = out.levels.size;
  // Coverage on a 20x40 grid: sharp, soft (underlay only) or grey.
  let grey = 0, soft = 0, n = 0;
  const inside = (rs, x, y) => rs.some((r) => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
  for (let i = 0; i < 20; i++) for (let j = 0; j < 40; j++) {
    const x = (i + 0.5) * W / 20, y = (j + 0.5) * H / 40; n++;
    if (inside(loaded.main, x, y)) continue;
    if (inside(loaded.under, x, y)) soft++; else grey++;
  }
  out.grey = +(grey / n).toFixed(3); out.soft = +(soft / n).toFixed(3);
  return out;
};
window.__idle = () => Object.values(layers).every((l) => !l._map || !l.isLoading());
/* A pinch through Leaflet's own TouchZoom handler (the same code a finger drives). */
window.__pinch = async (fromScale, toScale, ms) => {
  const tz = map.touchZoom, cx = W / 2, cy = H / 2;
  const ev = (s) => ({ touches: [{ clientX: cx - 60 * s, clientY: cy }, { clientX: cx + 60 * s, clientY: cy }], preventDefault() {}, stopPropagation() {} });
  tz._onTouchStart(ev(fromScale));
  const t0 = performance.now();
  await new Promise((res) => { const step = () => { const k = Math.min(1, (performance.now() - t0) / ms);
    tz._onTouchMove(ev(fromScale * Math.pow(toScale / fromScale, k))); if (k < 1) requestAnimationFrame(step); else res(); };
    requestAnimationFrame(step); });
  await new Promise((r) => setTimeout(r, 50));
  tz._onTouchEnd({ touches: [] });
};
window.__ready = true;
</script></body></html>`;

let inflight = 0, maxInflight = 0, requests = 0;
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }
  if (u === '/leaflet.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(readFileSync(join(root, 'web/assets/vendor/leaflet.js'))); return; }
  if (u === '/leaflet.css') { res.writeHead(200, { 'content-type': 'text/css' }); res.end(readFileSync(join(root, 'web/assets/vendor/leaflet.css'))); return; }
  if (u === '/map-tiles.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }); res.end(readFileSync(tilesJs)); return; }
  const m = u.match(/^\/api\/v1\/tiles\/(?:(sat|lbl)\/)?(\d+)\/(\d+)\/(\d+)/);
  if (m) {
    requests++; inflight++; maxInflight = Math.max(maxInflight, inflight);
    setTimeout(() => { inflight--; res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNGS[(+m[3] + +m[4]) & 3]); }, DELAY);
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

/* This run's WebKit web process(es) (descendants of this node process
   only: other sessions on the box run WebKit too): resident memory, summed. */
function webRss() {
  const parent = new Map(), cmd = new Map();
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      parent.set(pid, readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
      cmd.set(pid, readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
    } catch { /* gone */ }
  }
  const mine = (pid) => { for (let p = pid, n = 0; p && p !== '0' && n < 20; p = parent.get(p), n++) if (p === String(process.pid)) return true; return false; };
  let kb = 0;
  for (const [pid, c] of cmd) {
    if (!/WebKitWebProcess|WPEWebProcess/.test(c) || !mine(pid)) continue;
    try { const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/); if (m) kb += +m[1]; } catch { /* gone */ }
  }
  return Math.round(kb / 1024);
}

const browser = await webkit.launch();
const ctx = await browser.newContext({ ...devices['iPhone 14'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(origin + '/');
await page.waitForFunction(() => window.__ready);
const settle = async (extra = 400) => {
  await page.waitForFunction(() => window.__idle(), null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(extra);
};
await settle();
const result = { tilesJs, base: BASE, delay: DELAY, zooms: [], cycles: null, pan: null };

// 1. At rest, zoom 4..18.
for (let z = 4; z <= 18; z++) {
  await page.evaluate((z) => window.__map.setView([41.5236, -90.5776], z, { animate: false }), z);
  await settle();
  const m = await page.evaluate(() => window.__measure());
  result.zooms.push({ z, ...m, rssMB: webRss() });
}

// 2. Pinch zoom-out/in cycles, 16 -> 10 -> 16, sampled every frame.
await page.evaluate(() => window.__map.setView([41.5236, -90.5776], 16, { animate: false }));
await settle(800);
const rss0 = webRss();
let peakRss = rss0;
const rssTimer = setInterval(() => { peakRss = Math.max(peakRss, webRss()); }, 50);
const req0 = requests;
const cyc = await page.evaluate(async (cycles) => {
  const peak = { tiles: 0, decodedMB: 0, layerMB: 0, visMB: 0, levels: 0, greyMax: 0 };
  let greySum = 0, greyN = 0, sampling = true;
  const sample = () => { const m = window.__measure();
    for (const k of ['tiles', 'decodedMB', 'layerMB', 'visMB', 'levels']) peak[k] = Math.max(peak[k], m[k]);
    peak.greyMax = Math.max(peak.greyMax, m.grey); greySum += m.grey; greyN++;
    if (sampling) requestAnimationFrame(sample); };
  requestAnimationFrame(sample);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < cycles; i++) {
    await window.__pinch(1, 1 / 64, 900);   // out six zooms
    await wait(700);
    await window.__pinch(1, 64, 900);       // back in
    await wait(700);
  }
  sampling = false;
  peak.greyAvg = +(greySum / greyN).toFixed(3);
  peak.zoom = window.__map.getZoom();
  return peak;
}, CYCLES);
clearInterval(rssTimer);
await settle(1500);
const after = await page.evaluate(() => window.__measure());
if (process.env.BENCH_DEBUG) console.log('FLAGS', JSON.stringify(await page.evaluate(() => Object.fromEntries(Object.entries(window.__layers).filter(([, l]) => l._map).map(([k, l]) => [k, { noPrune: l._noPrune, tz: l._tileZoom,
  t: Object.values(l._tiles).filter((t) => t.coords.z !== l._tileZoom + (l.options.zoomOffset || 0) || !t.active).map((t) => `${t.coords.z}:${t.current ? 'c' : ''}${t.active ? 'a' : ''}${t.loaded ? 'l' : ''}`) }])))));
if (process.env.BENCH_DEBUG) console.log(await page.evaluate(() => ({ zoom: window.__map.getZoom(), tz: Object.fromEntries(Object.entries(window.__layers).map(([k, l]) => [k, l._tileZoom])),
  tiles: [...document.querySelectorAll('img.leaflet-tile')].filter((i) => !(i.getAttribute('src') || 'data:').startsWith('data:')).map((i) => { const r = i.getBoundingClientRect();
    return `${i.closest('[data-l]')?.dataset.l}:${i.src.replace(/.*tiles\//, '')}:${Math.round(r.width)}@${Math.round(r.left)},${Math.round(r.top)}:${i.classList.contains('leaflet-tile-loaded') ? 'L' : '-'}`; }) })));
result.cycles = { ...cyc, requests: requests - req0, rssBeforeMB: rss0, rssPeakMB: peakRss, rssAfterMB: webRss(), afterSettle: after };

// 2b. Six single-step pinch-outs (one zoom each, 500 ms), from 17: grey while
// the fingers move and the 400 ms after, the "zoom out one step" of §5b.
await page.evaluate(() => window.__map.setView([41.5236, -90.5776], 17, { animate: false }));
await settle(800);
result.step = await page.evaluate(async () => {
  let max = 0, sum = 0, n = 0, run = true, peakTiles = 0;
  const sample = () => { const m = window.__measure(); max = Math.max(max, m.grey); sum += m.grey; n++; peakTiles = Math.max(peakTiles, m.tiles); if (run) requestAnimationFrame(sample); };
  requestAnimationFrame(sample);
  for (let i = 0; i < 6; i++) { await window.__pinch(1, 0.5, 500); await new Promise((r) => setTimeout(r, 400)); }
  run = false;
  return { greyMax: max, greyAvg: +(sum / n).toFixed(3), peakTiles, zoom: window.__map.getZoom() };
});
await settle(1500);
result.step.afterSettle = await page.evaluate(() => window.__measure());

// 3. Pan 600 px down, held still before release (no fling), at zoom 16.
await page.evaluate(() => window.__map.setView([41.5236, -90.5776], 16, { animate: false }));
await settle(800);
const reqP = requests;
await page.mouse.move(195, 200);
await page.mouse.down();
const panPeak = page.evaluate(async () => {
  let max = 0, sum = 0, n = 0, softMax = 0; const t0 = performance.now();
  while (performance.now() - t0 < 1500) { const m = window.__measure(); max = Math.max(max, m.grey); softMax = Math.max(softMax, m.soft); sum += m.grey; n++; await new Promise((r) => requestAnimationFrame(r)); }
  return { greyMax: max, greyAvg: +(sum / n).toFixed(3), softMax };
});
for (let i = 1; i <= 30; i++) { await page.mouse.move(195, 200 + i * 20); await page.waitForTimeout(15); }  // ~450 ms, a brisk finger
await page.waitForTimeout(300);
await page.mouse.up();
result.pan = { ...(await panPeak), requests: requests - reqP };
if (process.env.BENCH_DEBUG) console.log('pan centre', await page.evaluate(() => window.__map.getCenter()));
result.maxInflightAtServer = maxInflight;
result.errors = errors;

await browser.close();
server.close();

const pad = (v, n) => String(v).padStart(n);
console.log(`map-tiles: ${tilesJs}  base: ${BASE}  +${DELAY} ms/tile`);
console.log(' z  tiles  by(main/under/lbl)  decodedMB  layerMB  visMB  rssMB');
for (const r of result.zooms) console.log(`${pad(r.z, 2)}  ${pad(r.tiles, 5)}  ${pad(`${r.by.main || 0}/${r.by.under || 0}/${r.by.lbl || 0}`, 18)}  ${pad(r.decodedMB, 9)}  ${pad(r.layerMB, 7)}  ${pad(r.visMB, 5)}  ${pad(r.rssMB, 5)}`);
const c = result.cycles;
console.log(`pinch ${CYCLES}x 16->10->16: peak tiles ${c.tiles}, levels ${c.levels}, decoded ${c.decodedMB} MB, visible-layer ${c.visMB} MB, grey max ${c.greyMax} avg ${c.greyAvg}, requests ${c.requests}`);
console.log(`  rss before ${c.rssBeforeMB} MB, peak ${c.rssPeakMB} MB, after ${c.rssAfterMB} MB; settled: ${c.afterSettle.tiles} tiles, ${c.afterSettle.layerMB} MB layer`);
console.log(`one-step pinch-outs 17->11: grey max ${result.step.greyMax} avg ${result.step.greyAvg}, peak tiles ${result.step.peakTiles}; settled ${result.step.afterSettle.tiles} tiles, ${result.step.afterSettle.layerMB} MB layer`);
console.log(`pan 600px: grey max ${result.pan.greyMax} avg ${result.pan.greyAvg}, soft max ${result.pan.softMax}, requests ${result.pan.requests}; server max in flight ${maxInflight}`);
if (errors.length) console.log('PAGE ERRORS', errors);
const jf = opt('--json'); if (jf) writeFileSync(jf, JSON.stringify(result, null, 2));
