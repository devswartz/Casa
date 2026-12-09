/*
 * The map feels already there: the base layer streams tiles during a pan,
 * loads a ring beyond the screen and sits on a coarse underlay
 * (web/assets/map-tiles.js attachBase); the server keeps Home and the most
 * visited places warm under a hard budget and caps its disk cache
 * (src/tiles.ts). docs/map-engine.md §6 has the why and the numbers.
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

test('base layers load during a pan, one ring beyond the screen, over a 2-zoom-coarser underlay', () => {
  const main = mt.baseOptions('people-tile map', '© OSM', { lean: false });
  assert.equal(main.updateWhenIdle, false, 'Leaflet mobile default (true) is the "catching up"');
  assert.equal(main.edgeBufferTiles, 1);
  assert.ok(main.keepBuffer >= 2);
  assert.equal(main.attribution, '© OSM');
  assert.equal(main.maxZoom, 19);
  const under = mt.baseOptions('people-tile map', '© OSM', { under: true, lean: false });
  assert.equal(under.tileSize, 1024);
  assert.equal(under.zoomOffset, -2);
  assert.equal(under.updateWhenIdle, false);
  assert.ok(under.zIndex < main.zIndex, 'underlay draws under the sharp layer');
  // The underlay asks for z-2; the proxy refuses z<1, so it must start at map zoom 3+2.
  assert.ok(under.minZoom - 2 >= 1);
  assert.equal(mt.baseOptions('x', 'y', { lean: true }).edgeBufferTiles, 0, 'Save-Data: no extra ring');
});

/** Just enough of Leaflet for the subclass and the wiring. */
function fakeL() {
  class Pt { constructor(x, y) { this.x = x; this.y = y; } multiplyBy(n) { return new Pt(this.x * n, this.y * n); }
    subtract(p) { return new Pt(this.x - p.x, this.y - p.y); } add(p) { return new Pt(this.x + p.x, this.y + p.y); } }
  class Bounds { constructor(a, b) { this.min = a; this.max = b; } }
  function TileLayer(url, opts) { this._url = url; this.options = { ...opts }; this.handlers = {}; }
  TileLayer.prototype = {
    _getTiledPixelBounds() { return new Bounds(new Pt(1000, 2000), new Pt(1390, 2844)); },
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
  const b = a._getTiledPixelBounds();
  assert.deepEqual([b.min.x, b.min.y, b.max.x, b.max.y], [744, 1744, 1646, 3100]);
  const big = mt.bufferedTileLayer(L, '/t', { edgeBufferTiles: 1, tileSize: 1024 })._getTiledPixelBounds();
  assert.equal(big.min.x, 1000 - 1024);
  const none = mt.bufferedTileLayer(L, '/t', { edgeBufferTiles: 0 })._getTiledPixelBounds();
  assert.deepEqual([none.min.x, none.max.x], [1000, 1390]);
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
