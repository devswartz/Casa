/*
 * map-next client helpers (web/assets/map-next.js): the style it builds, the
 * zone circles, coverage for the raster fallback, and the remembered camera.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const MN = await import('../web/assets/map-next.js');

const meta = {
  available: true, maxzoom: 15,
  archives: [
    { name: 'region-z15.pmtiles', minzoom: 0, maxzoom: 15, bounds: [-93.2, 42.3, -86.2, 47.4] },
    { name: 'world-z6.pmtiles', minzoom: 0, maxzoom: 6, bounds: [-180, -85, 180, 85] },
  ],
};

test('style: casa-only URLs, light and dark, overlays above the base and below nothing that hides them', () => {
  for (const flavor of ['light', 'dark']) {
    const s = MN.buildStyle({ origin: 'https://h', flavor, maxzoom: 15, sat: false, fallback: false, data: MN.overlayData({}) });
    const urls = [s.glyphs, s.sprite, ...Object.values(s.sources).flatMap((x) => x.tiles || [])];
    for (const u of urls) assert.match(u, /^https:\/\/h\/api\/v1\/tiles\//, `${u} stays on casa`);
    assert.equal(s.sources.protomaps.maxzoom, 15);
    assert.match(s.sources.protomaps.attribution, /OpenStreetMap/);
    const ids = s.layers.map((l) => l.id);
    assert.equal(new Set(ids).size, ids.length, 'layer ids unique');
    const at = (id) => ids.indexOf(id);
    const firstSymbol = s.layers.findIndex((l) => l.type === 'symbol');
    assert.ok(at('sat') < firstSymbol, 'satellite sits under the labels (vector street names over imagery)');
    assert.ok(at('fallback') < at('sat'));
    assert.ok(at('track') > at('sat') && at('zone-fill') > at('sat'), 'overlays over the imagery');
    assert.ok(at('place-cluster') > firstSymbol, 'clusters over the map labels');
    const sat = s.layers[at('sat')];
    assert.equal(sat.minzoom, MN.SAT_FROM, 'no satellite request below street level');
    assert.equal(s.sources.sat.tileSize, 256);
    assert.equal(sat.layout.visibility, 'none');
    for (const l of s.layers) for (const f of [l.layout?.['text-font']].filter(Array.isArray)) {
      if (typeof f[0] === 'string' && f[0] !== 'case' && f[0] !== 'literal') assert.match(f[0], /^Noto Sans (Regular|Medium|Italic)$/);
    }
  }
  const on = MN.buildStyle({ origin: '', flavor: 'light', maxzoom: 15, sat: true, fallback: true, data: MN.overlayData({}) });
  assert.equal(on.layers.find((l) => l.id === 'sat').layout.visibility, 'visible');
  assert.equal(on.layers.find((l) => l.id === 'fallback').layout.visibility, 'visible');
});

test('zone circle: closed 64-gon at the right radius', () => {
  const g = MN.circlePolygon(43, -88, 100);
  const ring = g.coordinates[0];
  assert.equal(ring.length, 65);
  assert.deepEqual(ring[0], ring[64]);
  const toM = ([lon, lat]) => Math.hypot((lon + 88) * 111_320 * Math.cos((43 * Math.PI) / 180), (lat - 43) * 110_574);
  for (const p of ring) assert.ok(Math.abs(toM(p) - 100) < 1.5, String(toM(p)));
});

test('coverage: the raster fallback is for views outside the detailed extract only', () => {
  assert.equal(MN.detailCovers(meta, { west: -88.3, south: 43.3, east: -88.1, north: 43.5 }), true);
  assert.equal(MN.detailCovers(meta, { west: -87.8, south: 41.8, east: -87.5, north: 42.0 }), false, 'Chicago');
  assert.equal(MN.detailCovers(meta, { west: -94, south: 43, east: -92, north: 44 }), false, 'straddling the edge');
  assert.equal(MN.detailCovers({ available: false, archives: [] }, { west: 0, south: 0, east: 1, north: 1 }), false);
});

test('camera: remembered when sane, ignored otherwise', () => {
  const store = new Map();
  const st = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const map = { getCenter: () => ({ lat: 43.1234567, lng: -88.7654321 }), getZoom: () => 15.256 };
  MN.writeCamera(st, map);
  assert.deepEqual(MN.readCamera(st), { lat: 43.123457, lon: -88.765432, zoom: 15.26 });
  for (const bad of ['{', 'null', '{"lat":95,"lon":0,"zoom":5}', '{"lat":1,"lon":1,"zoom":40}', '{"lat":"x","lon":1,"zoom":5}']) {
    store.set('casa.mapnext.camera', bad);
    assert.equal(MN.readCamera(st), null, bad);
  }
});

test('overlays: places become zones and points, a track needs two fixes, people need coordinates', () => {
  const d = MN.overlayData({
    places: [{ id: 'a', name: 'A', lat: 43, lon: -88, radius_m: 50 }, { id: 'b', lat: 'x', lon: 1 }],
    track: [{ lat: 43, lon: -88 }],
    people: [{ key: 'p', lat: 43, lon: -88 }, { key: 'q', lat: null, lon: null }],
  });
  assert.equal(d.zones.features.length, 1);
  assert.equal(d.places.features[0].properties.name, 'A');
  assert.equal(d.track.features.length, 0);
  assert.deepEqual(d.people.map((p) => p.key), ['p']);
  const demo = MN.overlayData(MN.demoData());
  assert.equal(demo.track.features[0].geometry.coordinates.length, 121);
});

test('the prototype page loads MapLibre and the module, and nothing links to it from the app', () => {
  const html = readFileSync(new URL('../web/map-next.html', import.meta.url), 'utf8');
  assert.match(html, /vendor\/maplibre-gl\.js/);
  assert.match(html, /assets\/map-next\.js/);
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(index, /map-next/);
});
