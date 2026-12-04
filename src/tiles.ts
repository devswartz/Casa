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
 * `CASA_TILE_CACHE_DAYS`, and nothing in here ever warms it — unlike the
 * archive thumbnails, tiles are fetched only when a person is actually
 * looking at that square of the world.
 *
 * EVERY byte of the upstream URL and of the on-disk path comes from the
 * operator's own template plus three validated integers. There is no other
 * user input in this module, by construction — see `parseTile`.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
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
      await rename(tmp, path);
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
