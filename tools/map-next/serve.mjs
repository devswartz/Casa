// A throwaway server for the map-next prototype and its perf runs:
//   web/ (map-next.html, assets), tools/map-next/leaflet.html at /leaflet,
//   /api/v1/tiles/vec/* from the REAL dist/vectiles.js over local archives,
//   /api/v1/tiles/{,sat/}z/x/y from the REAL dist/tiles.js (upstream + disk cache).
// No auth: it only listens on 127.0.0.1. Needs `npm run build`.
//
//   CASA_VECTOR_DIR=~/scratch/map-next/data node tools/map-next/serve.mjs [--port 8790] [--delay 150] [--cache DIR]
//
// --delay adds that many ms to every tile response (LTE + tunnel stand-in, as in docs/map-engine.md §5b).
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { homedir } from 'node:os';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const port = Number(arg('port', 8790));
const delay = Number(arg('delay', 0));
process.env.CASA_DATA = arg('cache', join(homedir(), 'scratch', 'map-next', 'tilecache'));
process.env.CASA_TILE_WARM = 'off';
const repo = new URL('../..', import.meta.url).pathname;
const web = join(repo, 'web');
const tiles = await import(join(repo, 'dist', 'tiles.js'));
const vec = await import(join(repo, 'dist', 'vectiles.js'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const stats = { vec: 0, vecBytes: 0, raster: 0, rasterBytes: 0 };

async function file(res, path) {
  try {
    const st = await stat(path);
    if (!st.isFile()) throw new Error('not a file');
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(await readFile(path));
  } catch { res.writeHead(404); res.end(); }
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  try {
    if (p === '/__stats') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(stats)); return; }
    if (p === '/__stats/reset') { for (const k of Object.keys(stats)) stats[k] = 0; res.writeHead(204); res.end(); return; }
    if (p === '/map-next') return file(res, join(web, 'map-next.html'));
    if (p === '/leaflet') return file(res, join(repo, 'tools', 'map-next', 'leaflet.html'));
    if (p === '/api/v1/tiles/vec/meta') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(await vec.vectorMeta())); return; }
    let m = p.match(/^\/api\/v1\/tiles\/vec\/glyphs\/([^/]+)\/(\d+-\d+)\.pbf$/);
    if (m) return file(res, vec.assetPath('glyphs', m[1], m[2]) || '/nonexistent');
    m = p.match(/^\/api\/v1\/tiles\/vec\/sprite\/([^/]+)$/);
    if (m) return file(res, vec.assetPath('sprite', m[1]) || '/nonexistent');
    m = p.match(/^\/api\/v1\/tiles\/vec\/(\d+)\/(\d+)\/(\d+)\.mvt$/);
    if (m) {
      const t = tiles.parseTile(m[1], m[2], m[3]);
      if (!t) { res.writeHead(404); res.end(); return; }
      if (delay) await wait(delay);
      const tile = await vec.getVectorTile(t);
      if (!tile) { res.writeHead(204, { 'cache-control': 'private, max-age=604800' }); res.end(); return; }
      stats.vec++; stats.vecBytes += tile.body.length;
      const gz = /gzip/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, { 'content-type': 'application/vnd.mapbox-vector-tile', 'cache-control': 'private, max-age=604800', etag: tile.etag, ...(gz && tile.gzip ? { 'content-encoding': 'gzip' } : {}) });
      res.end(gz || !tile.gzip ? tile.body : gunzipSync(tile.body));
      return;
    }
    m = p.match(/^\/api\/v1\/tiles\/(?:(sat|lbl)\/)?(\d+)\/(\d+)\/(\d+)(?:\.(?:png|jpg))?$/);
    if (m) {
      const t = tiles.parseTile(m[2], m[3], m[4]);
      if (!t) { res.writeHead(404); res.end(); return; }
      if (delay) await wait(delay);
      const tile = await tiles.getTile(t, m[1] || 'map');
      if (!tile) { res.writeHead(502); res.end(); return; }
      stats.raster++; stats.rasterBytes += tile.body.length;
      res.writeHead(200, tiles.tileHeaders(tile, m[1] || 'map')); res.end(tile.body); return;
    }
    if (p.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
    const rel = normalize(p).replace(/^(\.\.[/\\])+/, '');
    return file(res, join(web, rel));
  } catch (e) { res.writeHead(500); res.end(String(e && e.message)); }
});
server.listen(port, '127.0.0.1', () => console.log(`map-next on http://127.0.0.1:${port}/map-next?demo=1  (leaflet baseline: /leaflet)`));
