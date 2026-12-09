/*
 * map-next: vector tiles read out of local PMTiles archives (src/vectiles.ts)
 * and the /api/v1/tiles/vec/* routes. Archives here are written by a tiny
 * PMTiles v3 writer below, so nothing big is needed; the reader was also
 * checked byte-for-byte against go-pmtiles' `pmtiles tile` on the real
 * Wisconsin extract (docs/map-next.md).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import Fastify from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'casa-mapnext-'));
process.env.CASA_DATA = dataDir;
process.env.CASA_POLICY = join(root, 'config', 'policy.example.yaml');
process.env.CASA_LAB = join(root, 'config', 'lab.example.yaml');
process.env.CASA_HOUSE = join(root, 'config', 'critical.example.yaml');
process.env.CASA_HOME = join(root, 'config', 'home.example.yaml');
process.env.CASA_USERS = join(root, 'config', 'users.example.yaml');
process.env.CASA_PEOPLE_PATH = join(root, 'config', 'people.example.yaml');
process.env.CASA_LOCATION_KEEP_DAYS = '0';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const V = await import('../dist/vectiles.js');

/* ------------------------------------------------------ a tiny writer -- */

function varint(n) {
  const out = [];
  while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}
function dirBytes(entries) {
  const b = [...varint(entries.length)];
  let last = 0;
  for (const e of entries) { b.push(...varint(e.tileId - last)); last = e.tileId; }
  for (const e of entries) b.push(...varint(e.runLength));
  for (const e of entries) b.push(...varint(e.length));
  for (const e of entries) b.push(...varint(e.offset + 1));
  return gzipSync(Buffer.from(b));
}
/**
 * tiles: [{z,x,y,body}] (body stored as given, flagged gzip). `leaves`
 * splits the entries into two leaf directories so that path is covered too.
 */
function writePm(path, tiles, { minZoom = 0, maxZoom = 15, bounds = [-180, -85, 180, 85], leaves = false, tileType = 1 } = {}) {
  const sorted = tiles.map((t) => ({ ...t, tileId: V.zxyToTileId(t.z, t.x, t.y) })).sort((a, b) => a.tileId - b.tileId);
  let off = 0;
  const entries = sorted.map((t) => { const e = { tileId: t.tileId, offset: off, length: t.body.length, runLength: 1 }; off += t.body.length; return e; });
  const data = Buffer.concat(sorted.map((t) => t.body));
  let rootDir; let leafDir = Buffer.alloc(0);
  if (leaves && entries.length >= 2) {
    const half = Math.ceil(entries.length / 2);
    const l1 = dirBytes(entries.slice(0, half));
    const l2 = dirBytes(entries.slice(half));
    leafDir = Buffer.concat([l1, l2]);
    rootDir = dirBytes([
      { tileId: entries[0].tileId, offset: 0, length: l1.length, runLength: 0 },
      { tileId: entries[half].tileId, offset: l1.length, length: l2.length, runLength: 0 },
    ]);
  } else rootDir = dirBytes(entries);
  const meta = gzipSync(Buffer.from('{}'));
  const h = Buffer.alloc(127);
  h.write('PMTiles', 0, 'latin1'); h[7] = 3;
  const u64 = (at, v) => { h.writeUInt32LE(v % 2 ** 32, at); h.writeUInt32LE(Math.floor(v / 2 ** 32), at + 4); };
  let at = 127;
  u64(8, at); u64(16, rootDir.length); at += rootDir.length;
  u64(24, at); u64(32, meta.length); at += meta.length;
  u64(40, at); u64(48, leafDir.length); at += leafDir.length;
  u64(56, at); u64(64, data.length);
  h[96] = 1; h[97] = 2; h[98] = 2; h[99] = tileType; h[100] = minZoom; h[101] = maxZoom;
  bounds.forEach((v, i) => h.writeInt32LE(Math.round(v * 1e7), 102 + i * 4));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([h, rootDir, meta, leafDir, data]));
}
const mvt = (s) => gzipSync(Buffer.from(s));

/* -------------------------------------------------------------- reader -- */

test('zxyToTileId follows the PMTiles Hilbert numbering', () => {
  assert.equal(V.zxyToTileId(0, 0, 0), 0);
  assert.deepEqual([[0, 0], [0, 1], [1, 1], [1, 0]].map(([x, y]) => V.zxyToTileId(1, x, y)), [1, 2, 3, 4]);
  assert.equal(V.zxyToTileId(2, 0, 0), 5);
  // Values go.pmtiles agrees with (spot checks from its test suite).
  assert.equal(V.zxyToTileId(3, 0, 0), 21);
  assert.equal(V.zxyToTileId(20, 0, 0), 366503875925);
  const seen = new Set();
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) seen.add(V.zxyToTileId(3, x, y));
  assert.equal(seen.size, 64);
  assert.equal(Math.min(...seen), 21);
  assert.equal(Math.max(...seen), 84);
});

test('findEntry: exact hit, run lengths, leaf pointers, misses', () => {
  const dir = [
    { tileId: 5, offset: 0, length: 10, runLength: 3 },
    { tileId: 20, offset: 0, length: 50, runLength: 0 },
  ];
  assert.equal(V.findEntry(dir, 5), dir[0]);
  assert.equal(V.findEntry(dir, 7), dir[0], 'inside the run');
  assert.equal(V.findEntry(dir, 8), null, 'past the run');
  assert.equal(V.findEntry(dir, 4), null, 'before the first');
  assert.equal(V.findEntry(dir, 900), dir[1], 'a leaf pointer covers everything after it');
});

test('archive: root-only and leaf directories both find every tile', async () => {
  const tiles = [];
  for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) tiles.push({ z: 2, x, y, body: mvt(`t2-${x}-${y}`) });
  tiles.push({ z: 0, x: 0, y: 0, body: mvt('world') });
  for (const leaves of [false, true]) {
    const p = join(dataDir, `t-${leaves}.pmtiles`);
    writePm(p, tiles, { maxZoom: 2, leaves });
    const a = await V.PmArchive.open(p);
    for (const t of tiles) assert.equal(gunzipSync(await a.tile(t)).toString(), gunzipSync(t.body).toString());
    assert.equal(await a.tile({ z: 1, x: 0, y: 0 }), null, 'a tile the archive does not have');
    assert.equal(await a.tile({ z: 3, x: 0, y: 0 }), null, 'beyond max zoom');
    await a.close();
  }
});

test('a raster or broken archive is refused with a reason', async () => {
  const p = join(dataDir, 'raster.pmtiles');
  writePm(p, [{ z: 0, x: 0, y: 0, body: mvt('x') }], { tileType: 2 });
  await assert.rejects(V.PmArchive.open(p), /not a vector/);
  const q = join(dataDir, 'junk.pmtiles');
  writeFileSync(q, Buffer.alloc(200));
  await assert.rejects(V.PmArchive.open(q), /not a PMTiles/);
});

test('asset names: only font ranges and the two sprite flavours make a path', () => {
  process.env.CASA_VECTOR_DIR = '/v';
  assert.equal(V.assetPath('glyphs', 'Noto Sans Regular', '0-255'), '/v/assets/fonts/Noto Sans Regular/0-255.pbf');
  assert.equal(V.assetPath('glyphs', 'Noto Sans Medium,Noto Sans Regular', '256-511'), '/v/assets/fonts/Noto Sans Medium/256-511.pbf');
  for (const [s, r] of [['../etc', '0-255'], ['Noto/..', '0-255'], ['Noto', '0-254'], ['Noto', '1-256'], ['Noto', '0-255x'], ['', '0-255']]) {
    assert.equal(V.assetPath('glyphs', s, r), null, `${s} ${r}`);
  }
  assert.equal(V.assetPath('sprite', 'light@2x.png'), '/v/assets/sprites/light@2x.png');
  assert.equal(V.assetPath('sprite', 'dark.json'), '/v/assets/sprites/dark.json');
  for (const n of ['../x.png', 'white.json', 'light.svg', 'light@3x.png']) assert.equal(V.assetPath('sprite', n), null, n);
  delete process.env.CASA_VECTOR_DIR;
});

/* -------------------------------------------------------------- routes -- */

async function harness(vecDir) {
  process.env.CASA_VECTOR_DIR = vecDir;
  await V.resetVectorArchives();
  const { registerRoutes } = await import('../dist/routes.js');
  const { loadPolicy } = await import('../dist/config.js');
  const { People } = await import('../dist/people.js');
  const { Audit } = await import('../dist/audit.js');
  const { Push } = await import('../dist/push.js');
  const { Chat } = await import('../dist/chat.js');
  const { DeviceCreds } = await import('../dist/devicecreds.js');
  const { PersonAccents } = await import('../dist/person-accent.js');
  const dir = mkdtempSync(join(tmpdir(), 'casa-mapnext-app-'));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA'); } };
  const people = new People(dir, [], ha, () => {});
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    const user = String(req.headers['x-test-user'] ?? 'devon');
    req.principal = { sub: `sub-${user}`, user, role: String(req.headers['x-test-role'] ?? 'admin'), device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc' };
  });
  registerRoutes(app, { policy: loadPolicy(), audit: new Audit(dir), ha, push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir), accents: new PersonAccents(dir) });
  await app.ready();
  return app;
}

test('routes: detailed archive first, world below it, 204 outside both, gate, ETag', async () => {
  const vec = join(dataDir, 'vec');
  // World overview to z2; a "region" (the north-west quarter) to z4.
  const world = [{ z: 0, x: 0, y: 0, body: mvt('world-0') }, { z: 2, x: 3, y: 3, body: mvt('world-2-3-3') }, { z: 2, x: 0, y: 0, body: mvt('world-2-0-0') }];
  writePm(join(vec, 'a-world.pmtiles'), world, { maxZoom: 2 });
  writePm(join(vec, 'b-region.pmtiles'), [{ z: 2, x: 0, y: 0, body: mvt('region-2-0-0') }, { z: 4, x: 1, y: 1, body: mvt('region-4-1-1') }], { maxZoom: 4, bounds: [-180, 0, 0, 85] });
  writeFileSync(join(vec, 'broken.pmtiles'), 'nope');
  mkdirSync(join(vec, 'assets', 'fonts', 'Noto Sans Regular'), { recursive: true });
  writeFileSync(join(vec, 'assets', 'fonts', 'Noto Sans Regular', '0-255.pbf'), 'glyphs');
  const app = await harness(vec);
  const get = (url, headers = {}) => app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip, br', ...headers } });

  let r = await get('/api/v1/tiles/vec/meta');
  assert.equal(r.statusCode, 200);
  const m = r.json();
  assert.equal(m.available, true);
  assert.equal(m.maxzoom, 4);
  assert.deepEqual(m.archives.map((a) => a.name), ['b-region.pmtiles', 'a-world.pmtiles'], 'most detailed first');
  assert.equal(m.errors.length, 1, 'the broken archive is reported, not hidden');
  assert.match(m.errors[0], /broken\.pmtiles/);
  assert.match(m.attribution, /OpenStreetMap/);

  r = await get('/api/v1/tiles/vec/2/0/0.mvt');
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-encoding'], 'gzip');
  assert.equal(r.headers['content-type'], 'application/vnd.mapbox-vector-tile');
  assert.equal(r.headers['x-tile-source'], 'b-region.pmtiles');
  assert.equal(gunzipSync(r.rawPayload).toString(), 'region-2-0-0');
  const etag = r.headers.etag;
  assert.match(etag, /^"[A-Za-z0-9_-]{12}-2-0-0"$/);

  r = await get('/api/v1/tiles/vec/2/3/3', { 'if-none-match': etag });
  assert.equal(r.statusCode, 200, 'another tile, another tag');
  assert.equal(r.headers['x-tile-source'], 'a-world.pmtiles', 'outside the region the world answers');
  r = await get('/api/v1/tiles/vec/2/0/0.mvt', { 'if-none-match': etag });
  assert.equal(r.statusCode, 304);

  r = await get('/api/v1/tiles/vec/2/0/0', { 'accept-encoding': 'identity' });
  assert.equal(r.headers['content-encoding'], undefined);
  assert.equal(r.payload, 'region-2-0-0', 'unpacked for a client without gzip');

  r = await get('/api/v1/tiles/vec/3/7/7');
  assert.equal(r.statusCode, 204, 'nobody has it: empty, not an error');
  for (const bad of ['/api/v1/tiles/vec/1/2/0', '/api/v1/tiles/vec/01/0/0', '/api/v1/tiles/vec/20/0/0', '/api/v1/tiles/vec/2/0/0.png']) {
    assert.equal((await get(bad)).statusCode, 404, bad);
  }

  r = await get('/api/v1/tiles/vec/glyphs/Noto%20Sans%20Regular,Noto%20Sans%20Medium/0-255.pbf');
  assert.equal(r.statusCode, 200);
  assert.equal(r.payload, 'glyphs');
  assert.equal((await get('/api/v1/tiles/vec/glyphs/Noto%20Sans%20Regular/256-511.pbf')).statusCode, 404, 'missing range');
  assert.equal((await get('/api/v1/tiles/vec/glyphs/..%2F..%2Fsecrets/0-255.pbf')).statusCode, 404);
  assert.equal((await get('/api/v1/tiles/vec/sprite/light.json')).statusCode, 404, 'no sprite provisioned');

  for (const url of ['/api/v1/tiles/vec/meta', '/api/v1/tiles/vec/2/0/0', '/api/v1/tiles/vec/glyphs/Noto%20Sans%20Regular/0-255.pbf']) {
    r = await get(url, { 'x-test-user': 'stranger', 'x-test-role': 'guest' });
    assert.notEqual(r.statusCode, 200, `${url} needs the people surface`);
  }
  await app.close();
  await V.resetVectorArchives();
});

test('routes: no archives means not available (the client keeps the raster map)', async () => {
  const app = await harness(join(dataDir, 'none-here'));
  const r = await app.inject({ method: 'GET', url: '/api/v1/tiles/vec/meta' });
  assert.equal(r.json().available, false);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/tiles/vec/1/0/0' })).statusCode, 204);
  await app.close();
  await V.resetVectorArchives();
});
