/*
 * The map feels already there: the base layer streams tiles during a pan,
 * loads a ring beyond the screen and sits on a coarse underlay
 * (web/assets/map-tiles.js attachBase); the server keeps Home and the most
 * visited places warm under a hard budget and caps its disk cache
 * (src/tiles.ts). docs/map-engine.md §5b and §5c (memory) have the why
 * and the numbers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'casa-instant-'));
process.env.CASA_DATA = dataDir;
process.env.CASA_TILE_MEM_MB = '1';
process.env.CASA_TILE_CACHE_MB = '1';
for (const k of ['CASA_TILE_URL', 'CASA_TILE_SAT_URL', 'CASA_TILE_LABEL_URL']) process.env[k] = 'http://127.0.0.1:9/{z}/{x}/{y}';
process.env.CASA_POLICY = join(root, 'config', 'policy.example.yaml');
process.env.CASA_PEOPLE_PATH = join(root, 'config', 'people.example.yaml');
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const tiles = await import('../dist/tiles.js');
const mt = await import('../web/assets/map-tiles.js');
process.on('exit', () => { try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp */ } });

/* ---------------------------------------------------------------- client */

test('base layers load during a pan; the sharp layer rings the screen only close in; a 1-zoom-coarser 512 px underlay', () => {
  const main = mt.baseOptions('people-tile map', '© OSM', { lean: false });
  assert.equal(main.updateWhenIdle, false, 'Leaflet mobile default (true) is the "catching up"');
  assert.equal(main.edgeBufferTiles, 1);
  assert.equal(main.edgeMinZoom, 14, 'no ring zoomed out');
  assert.equal(main.keepBuffer, 1);
  assert.equal(main.updateWhenZooming, false, 'a pinch must not fetch every zoom it passes through');
  assert.equal(main.attribution, '© OSM');
  assert.equal(main.maxZoom, 19);
  const under = mt.baseOptions('people-tile map', '© OSM', { under: true, lean: false });
  assert.equal(under.tileSize, 512, 'never 1024 px tiles again: ~38 MB each as a filtered layer at 3x');
  assert.equal(under.zoomOffset, -1);
  assert.equal(under.keepBuffer, 0);
  assert.equal(under.edgeBufferTiles, 0);
  assert.equal(under.updateWhenZooming, true, 'the underlay is what follows a pinch');
  assert.equal(under.minZoom, mt.UNDER_MIN_ZOOM);
  assert.ok(under.minZoom >= 12, 'no underlay zoomed far out');
  assert.ok(under.zIndex < main.zIndex, 'underlay draws under the sharp layer');
  assert.equal(mt.baseOptions('x', 'y', { lean: true }).edgeBufferTiles, 0, 'Save-Data: no extra ring');
});

test('memory budget: an iPhone screen of base tiles stays well under 150 MB even as filtered 3x layers', () => {
  /* Worst case per layer: the screen's tile range (+1 for alignment), the
     ring, and keepBuffer beyond it; each tile counted at drawn size x dpr^2
     x 4 bytes (what WebKit may allocate for a filtered translate3d tile). */
  const w = 390, h = 844, dpr = 3;
  const kept = (o) => {
    const ts = o.tileSize || 256, ring = o.edgeBufferTiles || 0, kb = o.keepBuffer || 0;
    const n = (len) => Math.ceil(len / ts) + 1 + 2 * ring;
    return { visible: n(w) * n(h), all: (n(w) + 2 * kb) * (n(h) + 2 * kb), mb: (ts * dpr) ** 2 * 4 / 1048576 };
  };
  const m = kept(mt.baseOptions('x', 'y', { lean: false }));
  const u = kept(mt.baseOptions('x', 'y', { under: true, lean: false }));
  const loaded = m.visible * m.mb + u.visible * u.mb;
  assert.ok(loaded < 150, `${loaded.toFixed(0)} MB loaded at rest`);
  const decoded = (m.all + u.all) * 0.25;            // 256x256x4 bitmaps, kept ones included
  assert.ok(decoded < 25, `${decoded} MB decoded`);
  // What e2c5933 did (ring + keepBuffer 3, 1024 px underlay with a ring) was ~10x this.
  const old = kept({ edgeBufferTiles: 1 }).visible * m.mb + kept({ tileSize: 1024, edgeBufferTiles: 1 }).visible * (1024 * dpr) ** 2 * 4 / 1048576;
  assert.ok(old > 4 * loaded, `${old.toFixed(0)} vs ${loaded.toFixed(0)}`);
});

/** Just enough of Leaflet for the subclass and the wiring. */
function fakeL() {
  class Pt { constructor(x, y) { this.x = x; this.y = y; } multiplyBy(n) { return new Pt(this.x * n, this.y * n); }
    subtract(p) { return new Pt(this.x - p.x, this.y - p.y); } add(p) { return new Pt(this.x + p.x, this.y + p.y); } }
  class Bounds { constructor(a, b) { this.min = a; this.max = b; } }
  function TileLayer(url, opts) { this._url = url; this.options = { ...opts }; this.handlers = {}; }
  TileLayer.prototype = {
    _getTiledPixelBounds() { return new Bounds(new Pt(1000, 2000), new Pt(1390, 2844)); },
    _pruneTiles() { this.pruned = (this.pruned || 0) + 1; },
    _removeTile(k) { delete this._tiles[k]; },
    _onMoveEnd() { this.updated = (this.updated || 0) + 1; },
    _resetView() { this.reset = (this.reset || 0) + 1; },
    _clampZoom(z) { return z; },
    createTile() { return 'stock'; },
    getTileSize() { return new Pt(this.options.tileSize || 256, this.options.tileSize || 256); },
    on(ev, fn) { (this.handlers[ev] ||= []).push(fn); return this; },
    fire(ev) { for (const f of this.handlers[ev] || []) f(); },
    addTo(m) { this._map = m; m.layers.push(this); return this; },
    setUrl(u) { this._url = u; },
  };
  TileLayer.extend = (proto) => {
    function Sub(url, opts) { TileLayer.call(this, url, opts); }
    Sub.prototype = Object.assign(Object.create(TileLayer.prototype), proto);
    return Sub;
  };
  return { TileLayer, Bounds };
}

test('the buffered layer widens the tile range by edgeBufferTiles whole tiles each side', () => {
  const L = fakeL();
  const a = mt.bufferedTileLayer(L, '/t/{z}/{x}/{y}.png', { edgeBufferTiles: 1 });
  a._tileZoom = 16;
  const b = a._getTiledPixelBounds();
  assert.deepEqual([b.min.x, b.min.y, b.max.x, b.max.y], [744, 1744, 1646, 3100]);
  const big = mt.bufferedTileLayer(L, '/t', { edgeBufferTiles: 1, tileSize: 1024 })._getTiledPixelBounds();
  assert.equal(big.min.x, 1000 - 1024);
  const none = mt.bufferedTileLayer(L, '/t', { edgeBufferTiles: 0 })._getTiledPixelBounds();
  assert.deepEqual([none.min.x, none.max.x], [1000, 1390]);
});

test('the ring is only loaded from edgeMinZoom in', () => {
  const L = fakeL();
  const a = mt.bufferedTileLayer(L, '/t', { edgeBufferTiles: 1, edgeMinZoom: 14 });
  a._tileZoom = 13;
  assert.equal(a._getTiledPixelBounds().min.x, 1000, 'zoom 13: screen only');
  a._tileZoom = 14;
  assert.equal(a._getTiledPixelBounds().min.x, 1000 - 256, 'zoom 14: one ring');
});

test('pruning drops levels more than one zoom finer than the current one (left by a zoom out)', () => {
  const L = fakeL();
  const a = mt.bufferedTileLayer(L, '/t', {});
  a._map = {};
  a._tileZoom = 12;
  a._tiles = { a: { coords: { z: 11 } }, b: { coords: { z: 12 } }, c: { coords: { z: 13 } }, d: { coords: { z: 14 } }, e: { coords: { z: 16 } } };
  a._pruneTiles();
  assert.equal(a.pruned, 1, "Leaflet's own prune still runs first");
  assert.deepEqual(Object.keys(a._tiles), ['a', 'b', 'c']);
});

test('a move that ends on a stale tile zoom (a pinch ending on a snap) re-settles the layer', () => {
  const L = fakeL();
  const a = mt.bufferedTileLayer(L, '/t', { minZoom: 3, maxZoom: 19 });
  let zoom = 16;
  a._map = { getZoom: () => zoom, _animatingZoom: false };
  a._tileZoom = 16; a._noPrune = false;
  a._onMoveEnd();
  assert.equal(a.updated, 1); assert.equal(a.reset, undefined, 'in step: the plain update');
  a._tileZoom = 15;
  a._onMoveEnd();
  assert.equal(a.reset, 1, 'stale tile zoom: reset the view');
  a._tileZoom = 16; a._noPrune = true;
  a._onMoveEnd();
  assert.equal(a.reset, 2, 'a pinch left pruning off: reset turns it back on');
  a._map._animatingZoom = true; a._onMoveEnd();
  assert.equal(a.reset, 2, 'not mid-animation');
});

test('once a tile is opaque its parents are pruned on the next frame, unless a pinch holds them', async () => {
  const L = fakeL();
  const a = mt.bufferedTileLayer(L, '/t', {});
  a._map = {}; a._tileZoom = 10; a._tiles = {};
  a._onOpaqueTile(); a._onOpaqueTile();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(a.pruned, 1, 'one prune for a frame of tiles');
  a._noPrune = true;
  a._onOpaqueTile();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(a.pruned, 1);
});

/** An <img> stand-in: src via attribute, load/error listeners. */
function fakeImg() {
  const h = {};
  return {
    src: '', getAttribute(k) { return k === 'src' ? this.src : null; },
    addEventListener(e, f) { (h[e] ||= []).push(f); }, removeEventListener(e, f) { h[e] = (h[e] || []).filter((x) => x !== f); },
    fire(e) { for (const f of [...(h[e] || [])]) f(); },
  };
}

test('tile queue: at most N in flight, a tile pruned while waiting is never fetched', () => {
  const q = mt.tileQueue(2);
  const imgs = Array.from({ length: 5 }, fakeImg);
  imgs.forEach((im, i) => q.load(im, `/t/${i}`));
  assert.equal(q.inflight, 2); assert.equal(q.waiting, 3);
  assert.deepEqual(imgs.map((i) => i.src), ['/t/0', '/t/1', '', '', '']);
  imgs[2].src = 'data:image/gif;base64,blank';          // Leaflet pruned it
  imgs[0].fire('load');
  assert.equal(imgs[3].src, '/t/3', 'the pruned one was skipped');
  assert.equal(imgs[2].src, 'data:image/gif;base64,blank');
  imgs[1].fire('error');
  assert.equal(imgs[4].src, '/t/4', 'an error frees the slot too');
  imgs[3].fire('load'); imgs[4].fire('load');
  assert.equal(q.inflight, 0); assert.equal(q.waiting, 0);
  assert.ok(mt.MAX_INFLIGHT >= 6 && mt.MAX_INFLIGHT <= 12);
});

test('attachBase: underlay then sharp layer; a failed tile is said, a clean view clears it; swap moves both', () => {
  const L = fakeL();
  const map = { layers: [], removeLayer(l) { this.layers = this.layers.filter((x) => x !== l); l._map = null; } };
  const said = [];
  const b = mt.attachBase(L, map, '/api/v1/tiles/{z}/{x}/{y}.png', 'people-tile map', '© OSM', (m) => said.push(m));
  assert.equal(map.layers.length, 2);
  assert.equal(map.layers[0], b.under);
  assert.equal(map.layers[1], b.main);
  b.main.fire('tileerror'); b.main.fire('load');
  assert.match(said.at(-1), /could not load/);
  b.main.fire('load');
  assert.equal(said.at(-1), '', 'next clean load clears the fault');
  b.swap('/api/v1/tiles/sat/{z}/{x}/{y}.jpg', 'people-tile sat', 'Esri');
  assert.equal(b.main._url, '/api/v1/tiles/sat/{z}/{x}/{y}.jpg');
  assert.equal(b.under._url, '/api/v1/tiles/sat/{z}/{x}/{y}.jpg');
  assert.equal(b.main.options.className, 'people-tile sat');
  assert.equal(b.main.options.attribution, 'Esri');
  assert.equal(map.layers.length, 2, 'both back on the map');
  assert.ok(b.queue && b.main.options.queue === b.queue && b.under.options.queue === b.queue, 'one load queue for the base');
});

/* ---------------------------------------------------------------- server */

const HOME = { lat: 41.52, lon: -90.57 };

test('warm plan: Home first, de-duplicated, valid tiles only, zoom 13+ under OSM\'s 250 line', () => {
  const spots = Array.from({ length: 40 }, (_, i) => ({ lat: 41 + i * 0.05, lon: -91 + i * 0.05 }));
  const plan = tiles.warmPlan(spots, HOME);
  const keys = plan.map((t) => `${t.z}/${t.x}/${t.y}`);
  assert.equal(new Set(keys).size, keys.length);
  const high = plan.filter((t) => t.z >= 13).length;
  assert.ok(high <= tiles.WARM_MAX_HIGH && tiles.WARM_MAX_HIGH < 250, `${high} tiles at z13+`);
  for (const t of plan) assert.ok(tiles.parseTile(String(t.z), String(t.x), String(t.y)), `${t.z}/${t.x}/${t.y}`);
  assert.equal(plan[0].z, 6, 'Home\'s low zooms lead');
  // Home's own z16 view is in, whatever the other spots do to the budget.
  const homeZ16 = tiles.tilesCovering(HOME.lat, HOME.lon, 16, 390, 844);
  for (const t of homeZ16) assert.ok(keys.includes(`16/${t.x}/${t.y}`));
  // Small households stay small.
  const one = tiles.warmPlan([{ lat: 41.6, lon: -90.4 }], HOME);
  assert.ok(one.length < 300, `${one.length}`);
  assert.deepEqual(tiles.warmPlan([{ lat: NaN, lon: 0 }], null), []);
});

test('warming skips fresh tiles, and stops (visibly) after five upstream failures in a row', async () => {
  const home = { lat: 10, lon: 10 };
  const plan = tiles.warmPlan([], home);
  // Make the first four fresh on disk: they are never refetched.
  for (const t of plan.slice(0, 4)) {
    const p = tiles.tilePath(dataDir, t, 'map');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, Buffer.from('fresh'));
  }
  const r = await tiles.warmTilesOnce([], home, { layers: ['map'], gapMs: 0 });
  assert.equal(r.running, false);
  assert.equal(r.lastFetched, 0);
  assert.equal(r.lastFailed, 5);
  assert.match(r.lastError, /failed 5 times in a row/);
  assert.equal(tiles.tileCacheStatus().warm.lastError, r.lastError, 'reported on the status endpoint');
});

test('disk cache: measured, capped, oldest-fetched evicted first down to 90 %', async () => {
  rmSync(join(dataDir, 'tiles'), { recursive: true, force: true });
  tiles.resetTileDiskStats();
  const made = [];
  for (let i = 0; i < 10; i++) {              // 10 × 200 KB = 2 MB against a 1 MB cap
    const t = { z: 14, x: 100 + i, y: 200 };
    const p = tiles.tilePath(dataDir, t, i % 2 ? 'sat' : 'map');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, Buffer.alloc(200_000, i));
    const when = new Date(Date.now() - (20 - i) * 60_000);   // i=0 is oldest
    utimesSync(p, when, when);
    made.push(p);
  }
  assert.equal(tiles.tileCacheStatus().disk_bytes, null, 'unknown before the first scan');
  await tiles.enforceTileCap(dataDir);
  const s = tiles.tileCacheStatus();
  assert.equal(s.cap_bytes, 1_048_576);
  assert.ok(s.disk_bytes <= 0.9 * 1_048_576, `${s.disk_bytes}`);
  assert.equal(s.disk_files, 4);
  assert.equal(s.evicted_files, 6);
  assert.deepEqual(made.map((p) => existsSync(p)), [false, false, false, false, false, false, true, true, true, true]);
});

test('placesByVisits: most visited saved places first, unvisited keep their order', async () => {
  const { People } = await import('../dist/people.js');
  const dir = mkdtempSync(join(tmpdir(), 'casa-pv-'));
  const ha = { states: new Map(), onState() { return () => {}; }, areaOf: () => null, callService() { throw new Error('no'); } };
  const people = new People(dir, [], ha, () => {});
  const a = people.savePlace({ name: 'Alpha', lat: 41.5, lon: -90.5 }).place;
  const b = people.savePlace({ name: 'Bravo', lat: 41.6, lon: -90.6 }).place;
  const c = people.savePlace({ name: 'Charlie', lat: 41.7, lon: -90.7 }).place;
  const now = Date.now();
  const ins = people.db.prepare('INSERT INTO place_visits (person,place_id,arrived_ms,source) VALUES (?,?,?,?)');
  ins.run('p', c.id, now - 1000, 'test'); ins.run('p', c.id, now - 2000, 'test'); ins.run('p', b.id, now - 3000, 'test');
  ins.run('p', a.id, now - 400 * 86_400_000, 'test');          // too old to count
  const order = people.placesByVisits(now - 60 * 86_400_000).map((p) => p.name).filter((n) => ['Alpha', 'Bravo', 'Charlie'].includes(n));
  assert.deepEqual(order, ['Charlie', 'Bravo', 'Alpha']);
  people.close?.();
  rmSync(dir, { recursive: true, force: true });
});
