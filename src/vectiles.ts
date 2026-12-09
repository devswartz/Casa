/*
 * Vector map tiles from local PMTiles archives (the map-next prototype; see
 * docs/map-next.md). Nothing leaves the box: the browser asks casa for
 * /api/v1/tiles/vec/{z}/{x}/{y}, casa reads that one tile out of a
 * single-file archive on disk with two or three positioned reads, and sends
 * the bytes as they are stored (gzip MVT).
 *
 * Why a z/x/y route and not the archive as a static file with HTTP Range
 * (the usual PMTiles setup): the browser would then fetch the directory
 * itself (an extra round trip before the first tile), every request would
 * be a Range request through Cloudflare (which does not cache or coalesce
 * them for a private, authenticated file), and the client would need the
 * pmtiles library. A z/x/y URL is cached by the browser like any image, gets
 * an ETag, and sits behind the same `people` gate as the raster tiles.
 *
 * Several archives can be present (`<data>/map/*.pmtiles`, or
 * CASA_VECTOR_DIR): e.g. a world overview to zoom 6 and a regional extract
 * to zoom 15. For each tile the most detailed archive whose zoom range and
 * bounds cover it answers; a tile no archive has is "no content" (204),
 * which MapLibre draws as empty. The client also gets the coverage
 * (`vectorMeta`) so it can fall back to the raster map outside it.
 *
 * Only the PMTiles v3 subset this needs is implemented: header, directories
 * (gzip or uncompressed), leaf directories, run lengths. Coordinates come in
 * through `parseTile` (src/tiles.ts): three validated integers, nothing else.
 */
import { createHash } from 'node:crypto';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { env } from './config.js';
import type { TileCoord } from './tiles.js';

export const HEADER_BYTES = 127;
export const Compression = { Unknown: 0, None: 1, Gzip: 2, Brotli: 3, Zstd: 4 } as const;

export interface PmHeader {
  rootOffset: number; rootLength: number;
  metadataOffset: number; metadataLength: number;
  leafOffset: number; leafLength: number;
  dataOffset: number; dataLength: number;
  internalCompression: number; tileCompression: number; tileType: number;
  minZoom: number; maxZoom: number;
  /** [west, south, east, north] in degrees. */
  bounds: [number, number, number, number];
  center: [number, number, number];
}

export interface DirEntry { tileId: number; offset: number; length: number; runLength: number }

/** Little-endian u64 as a JS number (archives here are far below 2^53 bytes). */
function u64(b: Buffer, at: number): number {
  return b.readUInt32LE(at) + b.readUInt32LE(at + 4) * 2 ** 32;
}

export function parseHeader(b: Buffer): PmHeader {
  if (b.length < HEADER_BYTES || b.toString('latin1', 0, 7) !== 'PMTiles') throw new Error('not a PMTiles archive');
  if (b[7] !== 3) throw new Error(`PMTiles version ${b[7]} not supported (need 3)`);
  const e7 = (at: number) => b.readInt32LE(at) / 1e7;
  return {
    rootOffset: u64(b, 8), rootLength: u64(b, 16),
    metadataOffset: u64(b, 24), metadataLength: u64(b, 32),
    leafOffset: u64(b, 40), leafLength: u64(b, 48),
    dataOffset: u64(b, 56), dataLength: u64(b, 64),
    internalCompression: b[97]!, tileCompression: b[98]!, tileType: b[99]!,
    minZoom: b[100]!, maxZoom: b[101]!,
    bounds: [e7(102), e7(106), e7(110), e7(114)],
    center: [e7(119), e7(123), b[118]!],
  };
}

/** Hilbert-curve tile id, exactly as the PMTiles spec defines it. */
export function zxyToTileId(z: number, x: number, y: number): number {
  if (z > 26) throw new Error('zoom too deep');
  let id = ((2 ** z) * (2 ** z) - 1) / 3;
  let tx = x;
  let ty = y;
  for (let s = 2 ** (z - 1); s >= 1; s /= 2) {
    const rx = (tx & s) > 0 ? 1 : 0;
    const ry = (ty & s) > 0 ? 1 : 0;
    id += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) { tx = s - 1 - tx; ty = s - 1 - ty; }
      [tx, ty] = [ty, tx];
    }
  }
  return id;
}

function readVarint(b: Buffer, pos: { p: number }): number {
  let v = 0;
  let mul = 1;
  for (let i = 0; i < 10; i++) {
    const byte = b[pos.p++];
    if (byte === undefined) throw new Error('truncated directory');
    v += (byte & 0x7f) * mul;
    if (byte < 0x80) return v;
    mul *= 128;
  }
  throw new Error('varint too long');
}

export function parseDirectory(raw: Buffer): DirEntry[] {
  const pos = { p: 0 };
  const n = readVarint(raw, pos);
  const out: DirEntry[] = new Array(n);
  let last = 0;
  for (let i = 0; i < n; i++) { last += readVarint(raw, pos); out[i] = { tileId: last, offset: 0, length: 0, runLength: 0 }; }
  for (let i = 0; i < n; i++) out[i]!.runLength = readVarint(raw, pos);
  for (let i = 0; i < n; i++) out[i]!.length = readVarint(raw, pos);
  for (let i = 0; i < n; i++) {
    const v = readVarint(raw, pos);
    out[i]!.offset = v === 0 && i > 0 ? out[i - 1]!.offset + out[i - 1]!.length : v - 1;
  }
  return out;
}

/** The entry covering `id`: an exact or run-length hit, or the leaf directory that may hold it. */
export function findEntry(entries: DirEntry[], id: number): DirEntry | null {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = id - entries[mid]!.tileId;
    if (d > 0) lo = mid + 1;
    else if (d < 0) hi = mid - 1;
    else return entries[mid]!;
  }
  if (hi >= 0) {
    const e = entries[hi]!;
    if (e.runLength === 0) return e;
    if (id - e.tileId < e.runLength) return e;
  }
  return null;
}

function decompress(b: Buffer, c: number): Buffer {
  if (c === Compression.None || c === Compression.Unknown) return b;
  if (c === Compression.Gzip) return gunzipSync(b);
  throw new Error(`PMTiles internal compression ${c} not supported`);
}

/** Tile x/y range → lon/lat box, to test it against an archive's bounds. */
export function tileBounds(t: TileCoord): [number, number, number, number] {
  const n = 2 ** t.z;
  const lon = (x: number) => (x / n) * 360 - 180;
  const lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  return [lon(t.x), lat(t.y + 1), lon(t.x + 1), lat(t.y)];
}

const LEAF_CACHE = 64;

/** One open archive: header and root directory in memory, a few leaf directories cached. */
export class PmArchive {
  readonly name: string;
  readonly header: PmHeader;
  /** Changes whenever the file is replaced: part of every ETag. */
  readonly version: string;
  private fh: FileHandle;
  private root: DirEntry[];
  private leaves = new Map<number, DirEntry[]>();

  private constructor(name: string, fh: FileHandle, header: PmHeader, root: DirEntry[], version: string) {
    this.name = name; this.fh = fh; this.header = header; this.root = root; this.version = version;
  }

  static async open(path: string, name = path): Promise<PmArchive> {
    const fh = await open(path, 'r');
    try {
      const st = await fh.stat();
      const head = await read(fh, 0, HEADER_BYTES);
      const header = parseHeader(head);
      if (header.tileType !== 1) throw new Error(`${name}: not a vector (MVT) archive`);
      const root = parseDirectory(decompress(await read(fh, header.rootOffset, header.rootLength), header.internalCompression));
      const version = createHash('sha256').update(`${name}|${st.size}|${st.mtimeMs}`).digest('base64url').slice(0, 12);
      return new PmArchive(name, fh, header, root, version);
    } catch (e) {
      await fh.close();
      throw e;
    }
  }

  covers(t: TileCoord): boolean {
    const h = this.header;
    if (t.z < h.minZoom || t.z > h.maxZoom) return false;
    const [w, s, e, n] = tileBounds(t);
    const [bw, bs, be, bn] = h.bounds;
    return w < be && e > bw && s < bn && n > bs;
  }

  /** The stored bytes of one tile (still compressed as `header.tileCompression`), or null. */
  async tile(t: TileCoord): Promise<Buffer | null> {
    if (!this.covers(t)) return null;
    const id = zxyToTileId(t.z, t.x, t.y);
    let dir = this.root;
    for (let depth = 0; depth < 4; depth++) {
      const e = findEntry(dir, id);
      if (!e) return null;
      if (e.runLength > 0) return read(this.fh, this.header.dataOffset + e.offset, e.length);
      dir = await this.leaf(e.offset, e.length);
    }
    throw new Error(`${this.name}: directory deeper than the spec allows`);
  }

  private async leaf(offset: number, length: number): Promise<DirEntry[]> {
    const hit = this.leaves.get(offset);
    if (hit) { this.leaves.delete(offset); this.leaves.set(offset, hit); return hit; }
    const raw = await read(this.fh, this.header.leafOffset + offset, length);
    const dir = parseDirectory(decompress(raw, this.header.internalCompression));
    this.leaves.set(offset, dir);
    if (this.leaves.size > LEAF_CACHE) this.leaves.delete(this.leaves.keys().next().value!);
    return dir;
  }

  async close(): Promise<void> { await this.fh.close(); }
}

/** Largest tile we will hand out. Protomaps tiles are capped near 500 KB by its build. */
const MAX_TILE_BYTES = 4 * 1024 * 1024;

async function read(fh: FileHandle, at: number, len: number): Promise<Buffer> {
  if (len > MAX_TILE_BYTES * 8) throw new Error('read too large');
  const b = Buffer.allocUnsafe(len);
  const { bytesRead } = await fh.read(b, 0, len, at);
  if (bytesRead !== len) throw new Error('archive truncated');
  return b;
}

/* -------------------------------------------------------------- the set -- */

export function vectorDir(): string {
  return process.env.CASA_VECTOR_DIR || join(env.dataDir, 'map');
}

interface ArchiveSet { dir: string; archives: PmArchive[]; errors: string[] }
let loaded: ArchiveSet | null = null;
let loading: Promise<ArchiveSet> | null = null;

/**
 * Every *.pmtiles in the directory, most detailed first. Opened once; a
 * broken archive is skipped and reported (vectorMeta.errors), never silently.
 */
export async function vectorArchives(): Promise<ArchiveSet> {
  const dir = vectorDir();
  if (loaded && loaded.dir === dir) return loaded;
  if (loading) return loading;
  loading = (async () => {
    const archives: PmArchive[] = [];
    const errors: string[] = [];
    let names: string[] = [];
    try { names = (await readdir(dir)).filter((n) => n.endsWith('.pmtiles')).sort(); } catch { /* no dir: no vector map */ }
    for (const n of names) {
      try { archives.push(await PmArchive.open(join(dir, n), n)); } catch (e) { errors.push(`${n}: ${(e as Error).message}`); }
    }
    archives.sort((a, b) => b.header.maxZoom - a.header.maxZoom);
    loaded = { dir, archives, errors };
    loading = null;
    return loaded;
  })();
  return loading;
}

/** Forget open archives (tests; after an archive is replaced on disk). */
export async function resetVectorArchives(): Promise<void> {
  const l = loaded;
  loaded = null;
  if (l) await Promise.all(l.archives.map((a) => a.close().catch(() => {})));
}

export interface VectorTile { body: Buffer; gzip: boolean; etag: string; archive: string }

export async function getVectorTile(t: TileCoord): Promise<VectorTile | null> {
  const { archives } = await vectorArchives();
  for (const a of archives) {
    const body = await a.tile(t);
    if (body && body.length <= MAX_TILE_BYTES) {
      return { body, gzip: a.header.tileCompression === Compression.Gzip, etag: `"${a.version}-${t.z}-${t.x}-${t.y}"`, archive: a.name };
    }
  }
  return null;
}

/** What the map needs to know: zoom range, where the detail is, and anything that failed to open. */
export async function vectorMeta(): Promise<{
  available: boolean; minzoom: number; maxzoom: number;
  archives: { name: string; minzoom: number; maxzoom: number; bounds: number[] }[];
  errors: string[]; attribution: string;
}> {
  const { archives, errors } = await vectorArchives();
  return {
    available: archives.length > 0,
    minzoom: Math.min(...archives.map((a) => a.header.minZoom), 0),
    maxzoom: Math.max(...archives.map((a) => a.header.maxZoom), 0),
    archives: archives.map((a) => ({ name: a.name, minzoom: a.header.minZoom, maxzoom: a.header.maxZoom, bounds: a.header.bounds })),
    errors,
    attribution: '<a href="https://protomaps.com">Protomaps</a> © <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
  };
}

/* ------------------------------------------------------- glyphs, sprite -- */

/** Font stacks and ranges as MapLibre asks for them; anything else is refused before a path is built. */
const FONTSTACK = /^[A-Za-z][A-Za-z ]{0,63}$/;
const RANGE = /^(\d{1,5})-(\d{1,5})$/;
const SPRITE = /^(light|dark)(@2x)?\.(json|png)$/;

/** Path of a glyph range or sprite file under `<vectorDir>/assets`, or null if the name is not one we serve. */
export function assetPath(kind: 'glyphs' | 'sprite', a: string, b?: string): string | null {
  const base = join(vectorDir(), 'assets');
  if (kind === 'sprite') return SPRITE.test(a) ? join(base, 'sprites', a) : null;
  // MapLibre sends the whole stack ("Noto Sans Medium,Noto Sans Regular"); the first font we hold wins later.
  const m = RANGE.exec(b ?? '');
  if (!m || Number(m[1]) % 256 !== 0 || Number(m[2]) !== Number(m[1]) + 255) return null;
  const first = a.split(',')[0]!.trim();
  if (!FONTSTACK.test(first)) return null;
  return join(base, 'fonts', first, `${m[1]}-${m[2]}.pbf`);
}

export async function fileExists(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}
