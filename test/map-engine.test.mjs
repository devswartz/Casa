/*
 * The map engine: tile headers and revalidation, the in-memory hot set, the
 * satellite street-name overlay's zoom rule, tile warming, and ETags on the
 * static assets. docs/map-engine.md has the why and the numbers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'casa-engine-'));
process.env.CASA_DATA = dataDir;
process.env.CASA_TILE_MEM_MB = '1';
// No network in tests: every upstream is a closed local port.
for (const k of ['CASA_TILE_URL', 'CASA_TILE_SAT_URL', 'CASA_TILE_LABEL_URL']) process.env[k] = 'http://127.0.0.1:9/{z}/{x}/{y}';
const tiles = await import('../dist/tiles.js');
const { serveStatic } = await import('../dist/static.js');
const mt = await import('../web/assets/map-tiles.js');

test('label tiles cache under lbl/ as png, apart from map and satellite', () => {
  const t = { z: 18, x: 65115, y: 97777 };
  assert.equal(tiles.tilePath('/d', t, 'lbl'), '/d/tiles/lbl/18/65115/97777.png');
  assert.deepEqual([...tiles.TILE_LAYERS], ['map', 'sat', 'lbl']);
});

test('tile headers: private, a month, immutable, a strong ETag of the bytes', () => {
  const body = Buffer.from('png-bytes');
  const h = tiles.tileHeaders({ body, etag: tiles.tileEtag(body), from: 'cache' }, 'sat');
  assert.equal(h['content-type'], 'image/jpeg');
  assert.match(h['cache-control'], /^private, max-age=2592000, immutable$/);
  assert.match(h.etag, /^"[A-Za-z0-9_-]{22}"$/);
  assert.equal(tiles.tileHeaders({ body, etag: 'x', from: 'cache' }, 'lbl')['content-type'], 'image/png');
  assert.equal(tiles.tileEtag(body), tiles.tileEtag(Buffer.from('png-bytes')), 'same bytes, same tag');
  assert.notEqual(tiles.tileEtag(body), tiles.tileEtag(Buffer.from('other')));
});

test('If-None-Match: exact, listed, weak and * match; others do not', () => {
  const e = '"abc"';
  assert.equal(tiles.notModified('"abc"', e), true);
  assert.equal(tiles.notModified('"x", "abc"', e), true);
  assert.equal(tiles.notModified('W/"abc"', e), true);
  assert.equal(tiles.notModified('*', e), true);
  assert.equal(tiles.notModified('"abd"', e), false);
  assert.equal(tiles.notModified(undefined, e), false);
  assert.equal(tiles.notModified(['"abc"'], e), false, 'only a string header counts');
});

test('a disk tile is served from memory afterwards, and the hot set is bounded', async () => {
  tiles.clearTileMemory();
  const t = { z: 15, x: 8000, y: 12000 };
  const path = tiles.tilePath(dataDir, t, 'map');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.from('tile-one'));
  const a = await tiles.getTile(t, 'map');
  assert.equal(a.from, 'cache');
  assert.equal(a.body.toString(), 'tile-one');
  rmSync(path);                                   // gone from disk: memory still has it
  const b = await tiles.getTile(t, 'map');
  assert.equal(b.body.toString(), 'tile-one');
  assert.equal(b.etag, a.etag);
  // Fill past 1 MB: the oldest goes first, and the byte count stays under the cap.
  for (let i = 0; i < 6; i++) {
    const u = { z: 15, x: 9000 + i, y: 12000 };
    const p = tiles.tilePath(dataDir, u, 'sat');
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, Buffer.alloc(300_000, i));
    await tiles.getTile(u, 'sat');
  }
  const s = tiles.tileMemoryStats();
  assert.ok(s.bytes <= 1_048_576, `hot set ${s.bytes} bytes`);
  assert.ok(s.entries <= 4);
});

test('an expired disk tile is not promoted into memory as fresh', async () => {
  tiles.clearTileMemory();
  const t = { z: 15, x: 7000, y: 12000 };
  const path = tiles.tilePath(dataDir, t, 'map');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.from('old'));
  const old = new Date(Date.now() - 400 * 86_400_000);
  utimesSync(path, old, old);
  // Upstream is a closed port: the stale copy is served as `stale`, and
  // nothing lands in memory.
  const r = await tiles.getTile(t, 'map');
  assert.equal(r.from, 'stale');
  assert.equal(r.body.toString(), 'old');
  assert.equal(tiles.tileMemoryStats().entries, 0);
});

test('street names show on satellite only at LABEL_MIN_ZOOM and above', () => {
  assert.equal(mt.LABEL_MIN_ZOOM, 18);
  assert.equal(mt.labelsVisible('sat', 18), true);
  assert.equal(mt.labelsVisible('sat', 19), true);
  assert.equal(mt.labelsVisible('sat', 17.5), false);
  assert.equal(mt.labelsVisible('sat', 16), false);
  assert.equal(mt.labelsVisible('map', 19), false, 'the drawn map has its own names');
  assert.equal(mt.labelsVisible('sat', NaN), false);
  assert.equal(mt.LABEL_URL, '/api/v1/tiles/lbl/{z}/{x}/{y}.png', 'through casa’s proxy only');
});

test('tilesAround covers a phone view at zoom 16 with whole tiles', () => {
  const ts = mt.tilesAround(41.5236, -90.5776, 16, 390, 844);
  assert.ok(ts.length >= 6 && ts.length <= 12, `${ts.length} tiles`);
  assert.ok(ts.some((t) => t.x === 16278 && t.y === 24444), 'the centre tile is in it');
  for (const t of ts) assert.equal(t.z, 16);
  // Wraps at the antimeridian rather than asking for x = -1.
  for (const t of mt.tilesAround(0, -179.999, 3, 600, 600)) assert.ok(t.x >= 0 && t.x < 8);
});

test('warming is bounded, de-duplicated and only ever casa URLs', () => {
  const urls = mt.warmAround('/api/v1/tiles/{z}/{x}/{y}.png', [[41.52, -90.57], [41.52, -90.57], [41.6, -90.4]], { w: 390, h: 844 });
  assert.ok(urls.length > 0 && urls.length <= mt.WARM_MAX_TILES);
  assert.equal(new Set(urls).size, urls.length);
  for (const u of urls) assert.match(u, /^\/api\/v1\/tiles\/16\/\d+\/\d+\.png$/);
  assert.deepEqual(mt.warmAround('/x/{z}/{x}/{y}', [[NaN, 1]]), []);
});

function fakeReply() {
  const r = { code_: 0, h: {}, body: undefined };
  r.code = (c) => { r.code_ = c; return r; };
  r.header = (k, v) => { r.h[k.toLowerCase()] = v; return r; };
  r.send = (b) => { r.body = b; b?.destroy?.(); return r; };
  return r;
}

test('static assets carry an ETag and answer a matching revalidation with 304', async () => {
  const root = mkdtempSync(join(tmpdir(), 'casa-web-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'a.js'), 'export const a = 1;');
  const r1 = fakeReply();
  await serveStatic({ url: '/assets/a.js?v=64', method: 'GET', headers: {} }, r1, root);
  assert.equal(r1.code_, 200);
  assert.equal(r1.h['cache-control'], 'no-cache', 'freshness rule unchanged');
  assert.match(r1.h.etag, /^W\/"[0-9a-z]+-[0-9a-z]+"$/);
  const r2 = fakeReply();
  await serveStatic({ url: '/assets/a.js?v=64', method: 'GET', headers: { 'if-none-match': r1.h.etag } }, r2, root);
  assert.equal(r2.code_, 304);
  writeFileSync(join(root, 'assets', 'a.js'), 'export const a = 22;');
  const r3 = fakeReply();
  await serveStatic({ url: '/assets/a.js?v=64', method: 'GET', headers: { 'if-none-match': r1.h.etag } }, r3, root);
  assert.equal(r3.code_, 200, 'a changed file is sent again');
});

test('Map/Satellite toggle re-adds the layer instead of setUrl() redraw (half-zoom grey map)', async () => {
  /* Leaflet 1.9.4 redraw() takes the map's zoom unrounded, so setUrl() at
     zoom 13.5 asked for /tiles/sat/13.5/... — 404s, a grey map (2026-12-05). */
  const calls = [];
  const map = { removeLayer: (l) => { calls.push('remove'); l._map = null; } };
  const layer = {
    _map: map, options: { className: 'people-tile map' },
    setUrl: (u, noRedraw) => { calls.push(`setUrl ${u} ${noRedraw === true ? 'noRedraw' : 'REDRAW'}`); },
    addTo: (m) => { calls.push('add'); layer._map = m; return layer; },
  };
  assert.equal(mt.swapTileUrl(layer, '/api/v1/tiles/sat/{z}/{x}/{y}.jpg', 'people-tile sat'), layer);
  assert.deepEqual(calls, ['remove', 'setUrl /api/v1/tiles/sat/{z}/{x}/{y}.jpg noRedraw', 'add']);
  assert.equal(layer.options.className, 'people-tile sat', 'the fresh container carries the new base class');
  assert.equal(layer._map, map);
  /* Off the map: just the URL, nothing added. */
  calls.length = 0; layer._map = null;
  mt.swapTileUrl(layer, '/x/{z}/{x}/{y}.png');
  assert.deepEqual(calls, ['setUrl /x/{z}/{x}/{y}.png noRedraw']);
  /* And map-view uses it: no bare setUrl() anywhere in the Map tab. */
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../web/assets/map-view.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\.setUrl\(/);
  assert.match(src, /swapTileUrl\(st\.tiles, TILE_URLS\[b\]/);
});
