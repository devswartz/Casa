// A mock casa for the map-engine tools: web/ plus canned people and places,
// with /api/v1/tiles/* answered by the REAL dist/tiles.js (getTile,
// tileHeaders, notModified) over a throwaway cache directory.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMock } from '../movies-render/mock.mjs';

export async function startEngineMock({ tls = null } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'casa-tiles-'));
  process.env.CASA_DATA = dataDir;
  const tiles = await import('../../dist/tiles.js');
  /* web/ is served by the REAL src/static.ts (dist/static.js), so its cache
     headers, ETags, compression and modulepreload hints are what is measured,
     not the base mock's no-store file reader. */
  const { serveStatic } = await import('../../dist/static.js');
  const webRoot = new URL('../../web', import.meta.url).pathname;

  // Real household-ish geometry: the Quad Cities.
  const NOW = Date.now();
  const LAT = 41.5236, LON = -90.5776;
  const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
  const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
    since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
    geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
  const people = [
    person('devon', 'Devon Swartz', { is_me: true, lat: LAT + 0.012, lon: LON + 0.01, distance_m: 1500 }),
    person('vida', 'Vida Swartz', { lat: LAT - 0.02, lon: LON - 0.035, distance_m: 3600 }),
  ];

  const T = await startMock('web', { tls, surfaces: ['people'], extra: async ({ req, res, p, json }) => {
    if (p === '/api/v1/people') { json(res, 200, { people, asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
    if (p === '/api/v1/places') { json(res, 200, { places: [home] }); return true; }
    if (/^\/api\/v1\/people\/[a-z]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
    const m = p.match(/^\/api\/v1\/tiles\/(?:(sat|lbl)\/)?(\d+)\/(\d+)\/(\d+)(?:\.(?:png|jpg))?$/);
    if (m) {
      const layer = m[1] || 'map';
      const t = tiles.parseTile(m[2], m[3], m[4]);
      if (!t) { res.writeHead(404); res.end(); return true; }
      const tile = await tiles.getTile(t, layer);
      if (!tile) { res.writeHead(502); res.end(); return true; }
      const h = tiles.tileHeaders ? tiles.tileHeaders(tile, layer)
        : { 'content-type': layer === 'sat' ? 'image/jpeg' : 'image/png', 'cache-control': 'private, max-age=2592000, immutable', 'x-tile-source': tile.from };
      if (tiles.notModified && tiles.notModified(req.headers['if-none-match'], h.etag)) { res.writeHead(304, h); res.end(); return true; }
      res.writeHead(200, h); res.end(tile.body); return true;
    }
    if (!p.startsWith('/api/')) { await staticVia(serveStatic, req, res, webRoot); return true; }
    return false;
  } });
  T.dataDir = dataDir;
  T.LAT = LAT; T.LON = LON; T.people = people;
  T.clearTiles = () => rmSync(join(dataDir, 'tiles'), { recursive: true, force: true });
  T.cleanup = () => { T.close?.(); rmSync(dataDir, { recursive: true, force: true }); };
  return T;
}

/* A Fastify-reply-shaped adapter over a bare http.ServerResponse, enough for
   serveStatic: code(), header(), send(Buffer | string | stream | object). */
async function staticVia(serveStatic, req, res, root) {
  const h = {}; let code = 200;
  const reply = {
    code(c) { code = c; return reply; },
    header(k, v) { h[k.toLowerCase()] = v; return reply; },
    send(b) {
      if (b && typeof b.pipe === 'function') { res.writeHead(code, h); b.pipe(res); return reply; }
      if (b != null && !Buffer.isBuffer(b) && typeof b !== 'string') { b = JSON.stringify(b); h['content-type'] ??= 'application/json'; }
      res.writeHead(code, h); res.end(req.method === 'HEAD' ? undefined : b); return reply;
    },
  };
  await serveStatic(req, reply, root);
}
