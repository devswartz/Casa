/*
 * Map tiles, proxied and cached, so the browser never talks to a tile host.
 *
 * The privacy argument is the whole reason this file exists. A map drawn with
 * a direct `https://tile.openstreetmap.org/...` URL hands that host one
 * request per visible tile, from the household's own browser, carrying a
 * Referer and an IP — which is to say it hands a third party a live feed of
 * where this family is looking at a map, several times a second while
 * panning. Through here it sees casa's single egress IP, a tile coordinate,
 * and an honest user agent. Nothing about a session, a person or a browser.
 *
 * It also exists to be a good citizen of a free service. OSM's tile usage
 * policy asks for an identifying UA, no bulk downloading, and heavy caching:
 * so there is a real UA (`CASA_TILE_UA`), the cache is on disk for
 * `CASA_TILE_CACHE_DAYS`, and the only warming is `startTileKeeper`'s small,
 * slow, bounded one: the squares around Home and the household's most
 * visited places, under OSM's own "no more than 250 tiles at zoom 13+"
 * line, one upstream fetch at a time, missing or expired tiles only.
 * Everything else is fetched only when a person is looking at it.
 *
 * The disk cache is capped (`CASA_TILE_CACHE_MB`): past the cap the
 * oldest-fetched tiles go first, down to 90 % of it. `tileCacheStatus`
 * reports the size (GET /api/v1/tiles/status).
 *
 * EVERY byte of the upstream URL and of the on-disk path comes from the
 * operator's own template plus three validated integers. There is no other
 * user input in this module, by construction — see `parseTile`.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { env } from './config.js';

/**
 * Which picture of the world. `map` is OpenStreetMap's drawn map; `sat` is
 * Esri World Imagery (aerial photography), which needs no key. Both go through
 * the same proxy and the same guard; only the template, the cache directory
 * and the file extension differ.
 */
export type TileLayer = 'map' | 'sat' | 'lbl';

/**
 * `lbl` is the street-name overlay for satellite ("hybrid"): Esri's World
 * Transportation reference layer, transparent PNG with road names. It comes
 * from the SAME host as the imagery, so turning labels on shows no new third
 * party anything; the map only asks for it when zoomed right in (see
 * web/assets/map-tiles.js), which is the only time street names on a photo
 * help rather than clutter.
 */
export const TILE_LAYERS: readonly TileLayer[] = ['map', 'sat', 'lbl'];

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

/**
 * The only integers this module will accept, spelled the only way it accepts
 * them.
 *
 * Deliberately a *string* shape test and not `Number()`. `Number()` happily
 * turns `'1e2'`, `'0x10'`, `'+1'`, `' 1'` and `'01'` into integers, and
 * `Number.isInteger` then says yes to all of them — so a check built that way
 * accepts five different spellings of the same tile, which is five different
 * cache files and five upstream fetches for one square. Worse, any spelling
 * that survives a numeric check but is used as a *string* elsewhere is how a
 * `..` or a `%2f` eventually reaches a path join. One spelling per tile, or
 * nothing.
 *
 * Seven digits is above 2^19-1 (524287, the largest x or y at zoom 19) and
 * far below anything that could overflow.
 */
const INT = /^(0|[1-9][0-9]{0,6})$/;

/** Leaflet's own ceiling for OSM raster tiles; nothing above it exists upstream. */
export const TILE_MIN_Z = 1;
export const TILE_MAX_Z = 19;

/**
 * Validate a tile request. Pure, and exported so the guard can be tested
 * without a server or a filesystem.
 *
 * `null` means "there is no such tile", which the route answers as a 404 like
 * every other unknown thing in this app.
 *
 * Note that z is REJECTED outside 1..19 rather than clamped. Clamping would
 * answer a z=22 request with the z=19 tile at coordinates that belong to z=22
 * — a real image, of the wrong place, with no error anywhere. A hole in the
 * map is debuggable; silently wrong geography is not. The map is configured
 * with maxZoom 19 so a browser never asks.
 */
export function parseTile(z: unknown, x: unknown, y: unknown): TileCoord | null {
  if (typeof z !== 'string' || typeof x !== 'string' || typeof y !== 'string') return null;
  if (!INT.test(z) || !INT.test(x) || !INT.test(y)) return null;
  const zi = Number(z);
  const xi = Number(x);
  const yi = Number(y);
  if (zi < TILE_MIN_Z || zi > TILE_MAX_Z) return null;
  // Outside the world at this zoom. 2^z tiles per axis, 0-indexed.
  const span = 2 ** zi;
  if (xi >= span || yi >= span) return null;
  return { z: zi, x: xi, y: yi };
}

/** Where this tile is kept. Only ever called with a `parseTile` result. */
export function tilePath(dataDir: string, t: TileCoord, layer: TileLayer = 'map'): string {
  // `map` keeps its original path so the existing cache survives; satellite
  // lives beside it under `sat/` as JPEG, which is what Esri serves.
  if (layer === 'sat') return join(dataDir, 'tiles', 'sat', String(t.z), String(t.x), `${t.y}.jpg`);
  if (layer === 'lbl') return join(dataDir, 'tiles', 'lbl', String(t.z), String(t.x), `${t.y}.png`);
  return join(dataDir, 'tiles', String(t.z), String(t.x), `${t.y}.png`);
}

/**
 * The upstream URL, built from the operator's template only.
 *
 * The template is config, not input: if it does not carry all three
 * placeholders the result would be a constant URL, which is a
 * misconfiguration worth failing loudly rather than hammering one tile.
 */
export function upstreamTileUrl(template: string, t: TileCoord): string {
  return template
    .replaceAll('{z}', String(t.z))
    .replaceAll('{x}', String(t.x))
    .replaceAll('{y}', String(t.y));
}

export interface TileResult {
  body: Buffer;
  /** Strong validator: a hash of the bytes, so a revalidation is a 304, not 20 KB. */
  etag: string;
  /** Where it came from, for the response header and for debugging a cold pan. */
  from: 'cache' | 'upstream' | 'stale';
}

/*
 * One fetch per tile, however many viewers ask at once.
 *
 * A cold pan asks for twenty tiles and then asks for several of them again as
 * the animation settles. Without this, each repeat is another request to a
 * free service for a byte-identical PNG — exactly the "bulk download"
 * behaviour the tile policy asks us not to produce — and two writers racing
 * on the same cache file.
 */
const inflight = new Map<string, Promise<TileResult | null>>();

const TILE_TIMEOUT_MS = 10_000;

function templateFor(layer: TileLayer): string {
  if (layer === 'sat') return env.tileSatUrl;
  if (layer === 'lbl') return env.tileLabelUrl;
  return env.tileUrl;
}

export function tileEtag(body: Buffer): string {
  return `"${createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
}

function withEtag(body: Buffer, from: TileResult['from']): TileResult {
  return { body, etag: tileEtag(body), from };
}

/*
 * The hot set, in memory.
 *
 * A household looks at the same few dozen squares — home, work, school, the
 * route between — over and over, from two phones and an iPad. The disk cache
 * already spares upstream; this spares the disk a stat, a read and a hash for
 * every one of those repeats. Bounded by BYTES (a satellite tile is three
 * times a map tile), least-recently-used out first. A Map keeps insertion
 * order, so "move to the end on a hit, evict from the front" is the LRU.
 * Entries are only made from a fresh disk read or a fresh upstream fetch, and
 * they age out with the same `CASA_TILE_CACHE_DAYS` as the disk.
 */
interface Hot { r: TileResult; at: number }
const hot = new Map<string, Hot>();
let hotBytes = 0;

function hotKey(layer: TileLayer, t: TileCoord): string { return `${layer}/${t.z}/${t.x}/${t.y}`; }

function remember(layer: TileLayer, t: TileCoord, body: Buffer, from: TileResult['from'], at = Date.now()): TileResult {
  const r = withEtag(body, from);
  const cap = env.tileMemMb * 1_048_576;
  if (cap <= 0 || body.byteLength > cap) return r;
  const k = hotKey(layer, t);
  const old = hot.get(k);
  if (old) { hotBytes -= old.r.body.byteLength; hot.delete(k); }
  hot.set(k, { r: { ...r, from: 'cache' }, at });
  hotBytes += body.byteLength;
  for (const [key, v] of hot) {
    if (hotBytes <= cap) break;
    hot.delete(key);
    hotBytes -= v.r.body.byteLength;
  }
  return r;
}

/** For tests: forget the in-memory set. */
export function clearTileMemory(): void { hot.clear(); hotBytes = 0; }
export function tileMemoryStats(): { entries: number; bytes: number } { return { entries: hot.size, bytes: hotBytes }; }

/**
 * Response headers for a tile, shared by the route and the perf harness.
 *
 * `private` on purpose: Cloudflare sits in front of this app, and a shared
 * edge cache of exactly which squares of the world this household looks at
 * is the thing the proxy exists to avoid. A month and `immutable` because a
 * z/x/y does not change meaningfully; the ETag turns the rare revalidation
 * (a browser that kept the bytes past max-age) into a 304.
 */
export function tileHeaders(tile: TileResult, layer: TileLayer): Record<string, string> {
  return {
    'content-type': layer === 'sat' ? 'image/jpeg' : 'image/png',
    'cache-control': 'private, max-age=2592000, immutable',
    etag: tile.etag,
    'x-tile-source': tile.from,
  };
}

/** Does an If-None-Match header already name this ETag? (`*`, lists and W/ allowed.) */
export function notModified(ifNoneMatch: unknown, etag: string): boolean {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some((v) => v.trim().replace(/^W\//, '') === etag);
}
/** A 256px PNG tile is ~20 KB. A megabyte means the template points at something else. */
const MAX_TILE_BYTES = 1_048_576;

async function fetchAndStore(t: TileCoord, path: string, layer: TileLayer): Promise<TileResult | null> {
  const url = upstreamTileUrl(templateFor(layer), t);
  let body: Buffer | null = null;
  try {
    const res = await fetch(url, {
      // An honest UA is a condition of using OSM's tiles at all. It is also
      // why this never goes out from a browser: a browser cannot send one.
      headers: { 'user-agent': env.tileUa, accept: 'image/png,image/jpeg,image/*' },
      signal: AbortSignal.timeout(TILE_TIMEOUT_MS),
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > 0 && buf.byteLength <= MAX_TILE_BYTES) body = buf;
    }
  } catch {
    /* handled below, the same as a non-200: fall back to whatever is on disk */
  }

  if (body) {
    try {
      await mkdir(dirname(path), { recursive: true });
      // Rename, not write-in-place: a reader must never see a half-written
      // PNG, and a cached half-tile would stay broken for a month.
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, body);
      const before = await stat(path).then((st) => st.size, () => -1);
      await rename(tmp, path);
      noteWrite(body.byteLength - Math.max(before, 0), before < 0 ? 1 : 0);
    } catch {
      /* an unwritable cache is a performance problem, not a failure */
    }
    return remember(layer, t, body, 'upstream');
  }

  // Upstream is down, rate-limiting us, or slow. An expired tile is still the
  // right picture of the world — serving it beats a grey hole in the map.
  try {
    return withEtag(await readFile(path), 'stale');
  } catch {
    return null;
  }
}

/**
 * The tile, from disk when it is fresh enough, from upstream otherwise.
 *
 * `null` means neither place had it — the route answers 502, because this is
 * an upstream failure and not a missing resource.
 */
export async function getTile(t: TileCoord, layer: TileLayer = 'map'): Promise<TileResult | null> {
  const path = tilePath(env.dataDir, t, layer);
  const maxAgeMs = Math.max(env.tileCacheDays, 0) * 86_400_000;
  const key = hotKey(layer, t);
  const h = hot.get(key);
  if (h) {
    if (Date.now() - h.at < maxAgeMs) {
      hot.delete(key); hot.set(key, h);           // most recently used
      return h.r;
    }
    hot.delete(key); hotBytes -= h.r.body.byteLength;
  }
  try {
    const st = await stat(path);
    if (st.size > 0 && Date.now() - st.mtimeMs < maxAgeMs) {
      return remember(layer, t, await readFile(path), 'cache', st.mtimeMs);
    }
  } catch {
    /* not cached yet */
  }

  const existing = inflight.get(key);
  if (existing) return existing;
  const p = fetchAndStore(t, path, layer).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}


/* ------------------------------------------------------------------------ *
 * The disk cache: its size, its cap, and the small warm.
 * ------------------------------------------------------------------------ */

interface DiskFile { path: string; size: number; mtimeMs: number }

/** Every cached tile file under `root` (stray `.tmp` files from a crash included, so they are evicted too). */
async function walkTiles(root: string): Promise<DiskFile[]> {
  const out: DiskFile[] = [];
  const go = async (dir: string): Promise<void> => {
    let ents;
    try { ents = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await go(p);
      else if (e.isFile()) {
        try { const st = await stat(p); out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* raced an eviction */ }
      }
    }
  };
  await go(root);
  return out;
}

/** Running totals, set by the first scan and kept by every write and eviction. `bytes < 0`: not scanned yet. */
const disk = { bytes: -1, files: 0, evicted: 0, evictedBytes: 0, lastEvictAt: 0 };
let evicting: Promise<void> | null = null;

function capBytes(): number { return Math.max(env.tileCacheMb, 0) * 1_048_576; }

function noteWrite(deltaBytes: number, deltaFiles: number): void {
  if (disk.bytes < 0) return;
  disk.bytes += deltaBytes;
  disk.files += deltaFiles;
  if (capBytes() > 0 && disk.bytes > capBytes()) void enforceTileCap();
}

/**
 * Scan the cache and, if it is over the cap, delete oldest-fetched first down
 * to 90 % of the cap (so the next few writes do not trigger another scan).
 * Oldest-FETCHED rather than least-recently-read: mtime is already what
 * freshness is judged by, and a tile old enough to be first out is also the
 * one closest to being refetched anyway. Single-flight.
 */
export function enforceTileCap(dataDir = env.dataDir): Promise<void> {
  if (evicting) return evicting;
  evicting = (async () => {
    const files = await walkTiles(join(dataDir, 'tiles'));
    let bytes = files.reduce((a, f) => a + f.size, 0);
    let count = files.length;
    const cap = capBytes();
    if (cap > 0 && bytes > cap) {
      const target = cap * 0.9;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of files) {
        if (bytes <= target) break;
        try {
          await unlink(f.path);
          bytes -= f.size; count -= 1;
          disk.evicted += 1; disk.evictedBytes += f.size;
        } catch { /* already gone */ }
      }
      disk.lastEvictAt = Date.now();
    }
    disk.bytes = bytes; disk.files = count;
  })().finally(() => { evicting = null; });
  return evicting;
}

export interface WarmState {
  enabled: boolean;
  running: boolean;
  lastRunAt: number | null;
  lastPlanned: number;
  lastFetched: number;
  lastFailed: number;
  /** Why the last run stopped early, if it did. Shown, never swallowed. */
  lastError: string | null;
}
const warmState: WarmState = {
  enabled: false, running: false, lastRunAt: null, lastPlanned: 0, lastFetched: 0, lastFailed: 0, lastError: null,
};

export interface TileCacheStatus {
  disk_bytes: number | null;
  disk_files: number | null;
  cap_bytes: number;
  evicted_files: number;
  evicted_bytes: number;
  memory: { entries: number; bytes: number; cap_bytes: number };
  warm: WarmState;
}

export function tileCacheStatus(): TileCacheStatus {
  return {
    disk_bytes: disk.bytes < 0 ? null : disk.bytes,
    disk_files: disk.bytes < 0 ? null : disk.files,
    cap_bytes: capBytes(),
    evicted_files: disk.evicted,
    evicted_bytes: disk.evictedBytes,
    memory: { ...tileMemoryStats(), cap_bytes: env.tileMemMb * 1_048_576 },
    warm: { ...warmState },
  };
}

/** For tests. */
export function resetTileDiskStats(): void {
  Object.assign(disk, { bytes: -1, files: 0, evicted: 0, evictedBytes: 0, lastEvictAt: 0 });
}

/* --- the warm plan ------------------------------------------------------ */

/** OSM's tile policy forbids bulk-fetching more than 250 tiles at zoom 13+; stay under it, per layer, per run. */
export const WARM_HIGH_ZOOM = 13;
export const WARM_MAX_HIGH = 240;

/** Whole tiles covering a w×h px box centred on lat/lon at zoom z (Web Mercator; same maths as map-tiles.js). */
export function tilesCovering(lat: number, lon: number, z: number, w: number, h: number): TileCoord[] {
  const n = 2 ** z;
  const px = ((lon + 180) / 360) * n * 256;
  const sn = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  const py = (0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI)) * n * 256;
  const x0 = Math.floor((px - w / 2) / 256), x1 = Math.floor((px + w / 2) / 256);
  const y0 = Math.max(0, Math.floor((py - h / 2) / 256)), y1 = Math.min(n - 1, Math.floor((py + h / 2) / 256));
  const out: TileCoord[] = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push({ z, x: ((x % n) + n) % n, y });
  return out;
}

/**
 * Which tiles to keep warm, Home first. Pure.
 *
 * - Home, zoom 6–12: a 768 px square, the views on the way in and out of a
 *   zoom (cheap: these are a few tiles each and shared by everything nearby).
 * - Home, zoom 13–16: two phone screens wide, one and a half tall — the map's resting
 *   view and the first pans from it.
 * - Every other spot, most visited first, zoom 15–17: one phone screen, the
 *   view a tap on that place or a person there opens.
 * Zoom 13+ is capped at WARM_MAX_HIGH, so the least-visited spots are the
 * ones left out.
 */
export function warmPlan(spots: { lat: number; lon: number }[], home: { lat: number; lon: number } | null): TileCoord[] {
  const seen = new Set<string>();
  const out: TileCoord[] = [];
  let high = 0;
  const add = (ts: TileCoord[]): void => {
    for (const t of ts) {
      if (t.z < TILE_MIN_Z || t.z > TILE_MAX_Z) continue;
      const k = `${t.z}/${t.x}/${t.y}`;
      if (seen.has(k)) continue;
      if (t.z >= WARM_HIGH_ZOOM) { if (high >= WARM_MAX_HIGH) continue; high += 1; }
      seen.add(k); out.push(t);
    }
  };
  const ok = (p: { lat: number; lon: number } | null): p is { lat: number; lon: number } =>
    !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 85 && Math.abs(p.lon) <= 180;
  if (ok(home)) {
    for (let z = 6; z <= 12; z++) add(tilesCovering(home.lat, home.lon, z, 768, 768));
    for (let z = 13; z <= 16; z++) add(tilesCovering(home.lat, home.lon, z, 780, 1280));
  }
  for (const z of [15, 16, 17]) {
    for (const s of spots) if (ok(s)) add(tilesCovering(s.lat, s.lon, z, 390, 844));
  }
  return out;
}

/** Is this tile already on disk and fresh? (A stat only: the warm must not churn the memory hot set.) */
async function freshOnDisk(t: TileCoord, layer: TileLayer): Promise<boolean> {
  try {
    const st = await stat(tilePath(env.dataDir, t, layer));
    return st.size > 0 && Date.now() - st.mtimeMs < Math.max(env.tileCacheDays, 0) * 86_400_000;
  } catch { return false; }
}

const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); });

/**
 * One warm pass: for each layer, fetch the plan's missing or expired tiles,
 * one at a time with a pause between upstream fetches. Five failures in a row
 * end the pass with the reason recorded (an outage is not something to hammer
 * through); the next pass tries again.
 */
export async function warmTilesOnce(
  spots: { lat: number; lon: number }[],
  home: { lat: number; lon: number } | null,
  { layers = ['map', 'sat'] as TileLayer[], gapMs = 1000, stopped = (): boolean => false }: { layers?: TileLayer[]; gapMs?: number; stopped?: () => boolean } = {},
): Promise<WarmState> {
  if (warmState.running) return { ...warmState };
  const plan = warmPlan(spots, home);
  Object.assign(warmState, { running: true, lastRunAt: Date.now(), lastPlanned: plan.length * layers.length, lastFetched: 0, lastFailed: 0, lastError: null });
  try {
    outer: for (const layer of layers) {
      let streak = 0;
      for (const t of plan) {
        if (stopped()) break outer;
        if (await freshOnDisk(t, layer)) continue;
        const r = await getTile(t, layer);
        if (r && r.from === 'upstream') { warmState.lastFetched += 1; streak = 0; }
        else {
          warmState.lastFailed += 1; streak += 1;
          if (streak >= 5) { warmState.lastError = `${layer}: upstream failed 5 times in a row at ${t.z}/${t.x}/${t.y}; stopped this pass`; break outer; }
        }
        await sleep(gapMs);
      }
    }
  } finally {
    warmState.running = false;
  }
  return { ...warmState };
}

/**
 * Start the cache keeper: measure (and if needed trim) the disk cache now,
 * then warm two minutes after start and once a day after that. `spots` is
 * asked each time, so a new place is picked up on the next pass. Returns stop().
 */
export function startTileKeeper(
  spots: () => { home: { lat: number; lon: number } | null; others: { lat: number; lon: number }[] },
  log: { info: (m: string) => void; warn: (m: string) => void } = console,
): () => void {
  let stopped = false;
  void enforceTileCap().then(
    () => log.info(`tiles: disk cache ${(disk.bytes / 1_048_576).toFixed(1)} MB in ${disk.files} files (cap ${env.tileCacheMb} MB)`),
    (e) => log.warn(`tiles: could not measure the disk cache: ${String(e)}`),
  );
  warmState.enabled = env.tileWarm;
  if (!env.tileWarm) return () => { stopped = true; };
  const pass = async (): Promise<void> => {
    if (stopped) return;
    try {
      const s = spots();
      const r = await warmTilesOnce(s.others, s.home, { stopped: () => stopped });
      if (r.lastError) log.warn(`tiles: warm ${r.lastError}`);
      else if (r.lastFetched) log.info(`tiles: warmed ${r.lastFetched} tiles (${r.lastPlanned} planned)`);
    } catch (e) {
      warmState.lastError = String(e);
      log.warn(`tiles: warm failed: ${String(e)}`);
    }
  };
  const first = setTimeout(() => void pass(), 120_000);
  const daily = setInterval(() => void pass(), 86_400_000);
  first.unref?.(); daily.unref?.();
  return () => { stopped = true; clearTimeout(first); clearInterval(daily); };
}
