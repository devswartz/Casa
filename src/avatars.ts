/**
 * PHOTO AVATARS: a picture of each household member (Miley's collar
 * included) that the Map can draw instead of their emoji.
 *
 * THE PHOTOS ARE NEVER IN THE REPO. The repo is public; a photo of a person
 * lives only under `<dataDir>/avatars/` (data/ is gitignored) and is served
 * only through the authenticated GET /api/v1/people/:key/photo, behind the
 * same `people` surface and per-person visibility as the pins themselves.
 *
 * PROCESSING IS SERVER-SIDE, WITH sharp, because sharp is already a
 * dependency (src/archive.ts makes the footage thumbnails with it), so doing
 * it here costs no new package and gives every client — the web page, the
 * iOS shell, tools/seed-avatars.mjs — exactly the same crop. The browser
 * only shrinks a camera-roll picture to ≤1600 px JPEG before upload (which
 * also turns an iPhone HEIC into something sharp's prebuilt libvips reads).
 *
 * One upload makes two files:
 *
 *   map   128 px, a circle (alpha outside it), cropped TIGHT to the face: the
 *         marker on the map is ~36 px across, so every pixel spent on
 *         shoulders or background is a pixel the face does not get.
 *   full  256 px, the whole inner portrait, a circle too: the chooser's
 *         preview and anywhere a bigger avatar is wanted.
 *
 * The ring in the person's colour is NOT baked in: it is CSS (a border in
 * `hsl(var(--h) …)`), so changing someone's accent recolours it at once and
 * an old file never shows a stale colour.
 *
 * FRAMED PORTRAITS. The household's portraits are illustrations inside a
 * thick dark ring on a white page. A ring baked into a 36 px marker is mush,
 * and the white margin wastes a third of the width. So the analysis looks for
 * exactly that shape: white page, then a dark circular band. It fits a circle
 * to where the band starts along 48 rays from the centre (rays that hit hair
 * breaking out of the frame land outside the fit and are dropped), measures
 * the band's thickness, and crops to the circle INSIDE it. Anything that is
 * not that shape (an ordinary photo) is cropped to its centre square. The
 * found geometry is returned, so a test can hold the detection to it.
 *
 * STORAGE: files named `<key>.<v>.<size>.webp`, `v` the upload's millisecond
 * stamp, so a URL carrying `?v=` can be cached forever; one row per person in
 * casa.db (`person_photos`) holds `v` and whether the map uses the photo
 * (`on`). The row is written after the files and old files are removed after
 * the row, so a crash mid-way leaves an orphan file, never a row pointing at
 * nothing.
 */
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Upload ceiling. A phone photo straight off the camera roll is ~3–6 MB. */
export const PHOTO_MAX_BYTES = 12 * 1024 * 1024;
/** Smaller than this cannot make a 128 px marker without inventing pixels. */
export const PHOTO_MIN_PX = 96;
export const MAP_PX = 128;
export const FULL_PX = 256;
export type PhotoSize = 'map' | 'full';
export const PHOTO_SIZES: readonly PhotoSize[] = ['map', 'full'];

/** Thrown for input the user can fix; the route answers 400 with `message`. */
export class PhotoRejected extends Error {}

/** What the bytes are, by their magic number — never by the Content-Type. */
export function sniffImage(buf: Buffer): 'jpeg' | 'png' | 'webp' | 'heic' | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|avif)/.test(buf.toString('latin1', 8, 12))) return 'heic';
  return null;
}

/** Where a portrait sits in the (oriented, ≤1600 px) working image. */
export interface Frame {
  /** 'ring' — a framed portrait was found; 'centre' — plain photo, centre square. */
  kind: 'ring' | 'centre';
  w: number; h: number;
  /** Centre and radius of the circle INSIDE the ring (or the centre square's inscribed circle). */
  cx: number; cy: number; r: number;
  /** The ring's outer radius and thickness; 0 for 'centre'. */
  ringR: number; ringT: number;
}

const WORK_PX = 1600;
const RAYS = 48;

/** Kasa least-squares circle through points. */
function fitCircle(pts: Array<[number, number]>): { cx: number; cy: number; r: number } | null {
  const n = pts.length;
  if (n < 3) return null;
  let sx = 0, sy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; }
  const mx = sx / n, my = sy / n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) {
    const u = x - mx, v = y - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-9) return null;
  const a = (suuu + suvv) / 2, b = (svvv + svuu) / 2;
  const uc = (a * svv - b * suv) / det, vc = (b * suu - a * suv) / det;
  return { cx: mx + uc, cy: my + vc, r: Math.sqrt(uc * uc + vc * vc + (suu + svv) / n) };
}

const median = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1]! : 0; };

/**
 * Find the framed portrait in raw RGB pixels, or fall back to the centre
 * square. Pure: no I/O, so the tests can feed it synthetic frames.
 */
export function findFrame(px: Buffer, w: number, h: number): Frame {
  const at = (x: number, y: number): [number, number, number] => {
    const i = (Math.min(h - 1, Math.max(0, y | 0)) * w + Math.min(w - 1, Math.max(0, x | 0))) * 3;
    return [px[i]!, px[i + 1]!, px[i + 2]!];
  };
  const white = (x: number, y: number) => Math.min(...at(x, y)) >= 228;
  const dark = (x: number, y: number) => { const [r, g, b] = at(x, y); return 0.299 * r + 0.587 * g + 0.114 * b < 125; };
  const side = Math.min(w, h);
  const centre: Frame = { kind: 'centre', w, h, cx: w / 2, cy: h / 2, r: side / 2, ringR: 0, ringT: 0 };

  /* A framed portrait sits on a white page: the whole border is white. */
  let edge = 0, edgeWhite = 0;
  for (let i = 0; i < 200; i++) {
    const t = i / 200;
    for (const [x, y] of [[t * (w - 1), 0], [t * (w - 1), h - 1], [0, t * (h - 1)], [w - 1, t * (h - 1)]] as Array<[number, number]>) {
      edge++; if (white(x, y)) edgeWhite++;
    }
  }
  if (edgeWhite / edge < 0.97) return centre;

  /* Along each ray, from outside in: the first non-white pixel, and how long
     the dark run starting there lasts (the ring's thickness on that ray). */
  const ox = w / 2, oy = h / 2;
  const hits: Array<{ x: number; y: number; t: number }> = [];
  for (let k = 0; k < RAYS; k++) {
    const a = (2 * Math.PI * k) / RAYS, dx = Math.cos(a), dy = Math.sin(a);
    const far = Math.min(dx ? Math.abs((dx > 0 ? w - 1 - ox : ox) / dx) : Infinity, dy ? Math.abs((dy > 0 ? h - 1 - oy : oy) / dy) : Infinity);
    let d = far;
    while (d > 0 && white(ox + dx * d, oy + dy * d)) d--;
    if (d <= side * 0.15) continue;
    /* The band's outer edge is anti-aliased: skip a few half-tone pixels. */
    for (let s = 0; s < 6 && d > 0 && !dark(ox + dx * d, oy + dy * d); s++) d--;
    let t = 0;
    while (d - t > 0 && dark(ox + dx * (d - t), oy + dy * (d - t))) t++;
    if (t >= 2) hits.push({ x: ox + dx * d, y: oy + dy * d, t });
  }
  if (hits.length < RAYS * 0.5) return centre;
  let fit = fitCircle(hits.map((p) => [p.x, p.y]));
  if (!fit) return centre;
  /* Hair or ears breaking out of the frame hit first and land well outside
     the circle; drop them and fit again. */
  let inl = hits;
  for (let pass = 0; pass < 2 && fit; pass++) {
    const f = fit;
    inl = hits.filter((p) => Math.abs(Math.hypot(p.x - f.cx, p.y - f.cy) - f.r) < f.r * 0.03);
    if (inl.length < RAYS * 0.4) return centre;
    fit = fitCircle(inl.map((p) => [p.x, p.y]));
  }
  if (!fit) return centre;
  const ringT = median(inl.map((p) => p.t));
  if (fit.r < side * 0.3 || fit.r > side * 0.55 || ringT > fit.r * 0.15) return centre;
  /* Inside the band, plus a hair more: anti-aliasing at the band's inner
     edge is half ring colour, and a brown hairline under a coloured CSS ring
     reads as a double ring. */
  const r = fit.r - ringT - Math.max(2, fit.r * 0.015);
  return { kind: 'ring', w, h, cx: fit.cx, cy: fit.cy, r, ringR: fit.r, ringT };
}

/**
 * Where the map crop sits, in units of the inner circle's radius: centre
 * offset (`x` right, `y` down, from the circle's centre) and radius `r`.
 * Without one, a portrait's face is assumed to sit above its centre
 * (shoulders fill the bottom), so the default lifts the crop and tightens
 * it. A portrait whose face sits elsewhere (turned, a dog's head high in the
 * frame) passes its own: tools/seed-avatars.mjs reads them from focus.json,
 * the upload route from ?fx=&fy=&fr=.
 */
export interface Focus { x: number; y: number; r: number }
export const DEFAULT_FOCUS: Readonly<Record<Frame['kind'], Focus>> = {
  ring: { x: 0, y: -0.2, r: 0.72 },
  centre: { x: 0, y: -0.08, r: 0.86 },
};

/** A focus forced inside the circle: the map crop must never reach the ring. */
export function clampFocus(f: Focus): Focus {
  const r = Math.min(1, Math.max(0.3, Number.isFinite(f.r) ? f.r : 0.72));
  let x = Number.isFinite(f.x) ? f.x : 0, y = Number.isFinite(f.y) ? f.y : 0;
  const d = Math.hypot(x, y), room = 1 - r;
  if (d > room) { x = (x / d) * room; y = (y / d) * room; }
  return { x, y, r };
}

/** Parse a focus from untrusted input; null when absent or malformed. */
export function parseFocus(v: unknown): Focus | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const n = (k: string) => (o[k] === undefined || o[k] === '' ? NaN : Number(o[k]));
  const x = n('x'), y = n('y'), r = n('r');
  if (![x, y, r].every((k) => Number.isFinite(k) && Math.abs(k) <= 1) || r <= 0) return null;
  return clampFocus({ x, y, r });
}

/**
 * The two crops, as circles in working-image pixels. `full` is the whole
 * inner portrait; `map` is the face, per `focus`.
 */
export function crops(f: Frame, focus?: Focus | null): Record<PhotoSize, { cx: number; cy: number; r: number }> {
  const z = clampFocus(focus ?? DEFAULT_FOCUS[f.kind]);
  return {
    full: { cx: f.cx, cy: f.cy, r: f.r },
    map: { cx: f.cx + z.x * f.r, cy: f.cy + z.y * f.r, r: f.r * z.r },
  };
}

const circleMask = (px: number) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}"><circle cx="${px / 2}" cy="${px / 2}" r="${px / 2}" fill="#fff"/></svg>`);

/**
 * Bytes in, two circular WebPs out. Throws PhotoRejected for anything the
 * user can fix (wrong type, too big, too small, undecodable).
 */
export async function processPhoto(buf: Buffer, focus?: Focus | null): Promise<{ map: Buffer; full: Buffer; frame: Frame }> {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw new PhotoRejected('no image in the request body');
  if (buf.length > PHOTO_MAX_BYTES) throw new PhotoRejected(`image is over ${PHOTO_MAX_BYTES / 1024 / 1024} MB`);
  const kind = sniffImage(buf);
  if (kind === 'heic') throw new PhotoRejected('HEIC/AVIF is not accepted: send a JPEG, PNG or WebP');
  if (!kind) throw new PhotoRejected('not a JPEG, PNG or WebP image');
  let work: { data: Buffer; info: { width: number; height: number } };
  try {
    const meta = await sharp(buf, { limitInputPixels: 50_000_000 }).metadata();
    if (!meta.width || !meta.height) throw new Error('no dimensions');
    if (Math.min(meta.width, meta.height) < PHOTO_MIN_PX) throw new PhotoRejected(`image is smaller than ${PHOTO_MIN_PX} px`);
    work = await sharp(buf, { limitInputPixels: 50_000_000 }).rotate()
      .resize(WORK_PX, WORK_PX, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }).removeAlpha().toColourspace('srgb')
      .raw().toBuffer({ resolveWithObject: true });
  } catch (e) {
    if (e instanceof PhotoRejected) throw e;
    throw new PhotoRejected('the image could not be read');
  }
  const { width: w, height: h } = work.info;
  const frame = findFrame(work.data, w, h);
  const c = crops(frame, focus);
  const out = async (size: PhotoSize, px: number): Promise<Buffer> => {
    const { cx, cy, r } = c[size];
    /* Clamp to the image, keeping it square. */
    const s = Math.max(1, Math.floor(Math.min(2 * r, w, h)));
    const left = Math.round(Math.min(w - s, Math.max(0, cx - s / 2)));
    const top = Math.round(Math.min(h - s, Math.max(0, cy - s / 2)));
    const sq = await sharp(work.data, { raw: { width: w, height: h, channels: 3 } })
      .extract({ left, top, width: s, height: s })
      .resize(px, px, { kernel: 'lanczos3' })
      .ensureAlpha().png().toBuffer();
    return sharp(sq).composite([{ input: circleMask(px), blend: 'dest-in' }])
      .webp({ quality: size === 'map' ? 80 : 84, alphaQuality: 90, effort: 5 }).toBuffer();
  };
  return { map: await out('map', MAP_PX), full: await out('full', FULL_PX), frame };
}

export interface PhotoMeta { v: number; on: boolean }
/** What a /api/v1/people row carries: present only when a photo is stored. */
export interface RowPhoto extends PhotoMeta { map: string; full: string }

/** Keys become file names: refuse anything that could leave the directory. */
const SAFE_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

export const photoUrl = (person: string, size: PhotoSize, v: number): string =>
  `/api/v1/people/${encodeURIComponent(person)}/photo?size=${size}&v=${v}`;

export class Avatars {
  private db: Database.Database;
  readonly dir: string;
  private cache: Map<string, PhotoMeta> | null = null;

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.dir = join(dataDir, 'avatars');
    mkdirSync(this.dir, { recursive: true });
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS person_photos (
        person     TEXT PRIMARY KEY,
        v          INTEGER NOT NULL,
        on_map     INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL,
        updated_by TEXT
      );
    `);
  }

  private seen = -1;

  private rows(): Map<string, PhotoMeta> {
    /* Another connection (tools/seed-avatars.mjs, run beside the live
       server) bumps data_version when it commits: reload then, so a seeded
       photo shows without a restart. */
    const dv = Number(this.db.pragma('data_version', { simple: true }));
    if (dv !== this.seen) { this.seen = dv; this.cache = null; }
    if (!this.cache) {
      this.cache = new Map((this.db.prepare('SELECT person,v,on_map FROM person_photos').all() as Array<{ person: string; v: number; on_map: number }>)
        .map((r) => [r.person, { v: r.v, on: r.on_map === 1 }]));
    }
    return this.cache;
  }

  meta(person: string): PhotoMeta | null {
    return this.rows().get(person) ?? null;
  }

  /** The row's `photo`: null when none is stored. */
  row(person: string): RowPhoto | null {
    const m = this.meta(person);
    return m ? { ...m, map: photoUrl(person, 'map', m.v), full: photoUrl(person, 'full', m.v) } : null;
  }

  private file(person: string, v: number, size: PhotoSize): string {
    if (!SAFE_KEY.test(person)) throw new Error(`unsafe person key: ${person}`);
    return join(this.dir, `${person}.${v}.${size}.webp`);
  }

  /** The stored file for a size, or null. */
  read(person: string, size: PhotoSize): { bytes: Buffer; v: number } | null {
    const m = this.meta(person);
    if (!m) return null;
    try { return { bytes: readFileSync(this.file(person, m.v, size)), v: m.v }; } catch { return null; }
  }

  /** Remove every file of this person's except version `keep`. */
  private sweep(person: string, keep: number | null): void {
    const pre = `${person}.`;
    for (const f of readdirSync(this.dir)) {
      if (!f.startsWith(pre) || !f.endsWith('.webp')) continue;
      const v = Number(f.slice(pre.length).split('.')[0]);
      if (!Number.isFinite(v) || v === keep) continue;
      /* `devon.` must not sweep `devon.jr.…`: the rest must be exactly `<v>.<size>.webp`. */
      if (!/^\d+\.(map|full)\.webp$/.test(f.slice(pre.length))) continue;
      rmSync(join(this.dir, f), { force: true });
    }
  }

  /**
   * Process and store an upload, and switch the map to it (uploading a photo
   * is choosing it). Throws PhotoRejected for bad input.
   */
  async put(person: string, buf: Buffer, by: string, focus?: Focus | null): Promise<{ meta: PhotoMeta; frame: Frame }> {
    if (!SAFE_KEY.test(person)) throw new PhotoRejected('unsupported person key');
    const { map, full, frame } = await processPhoto(buf, focus);
    const prev = this.meta(person);
    const v = Math.max(this.now(), (prev?.v ?? 0) + 1);
    for (const [size, bytes] of [['map', map], ['full', full]] as const) {
      const f = this.file(person, v, size);
      writeFileSync(`${f}.tmp`, bytes);
      renameSync(`${f}.tmp`, f);
    }
    this.db.prepare(`INSERT INTO person_photos (person,v,on_map,updated_ms,updated_by) VALUES (?,?,1,?,?)
      ON CONFLICT(person) DO UPDATE SET v=excluded.v, on_map=1, updated_ms=excluded.updated_ms, updated_by=excluded.updated_by`)
      .run(person, v, this.now(), by);
    this.cache = null;
    this.sweep(person, v);
    return { meta: this.meta(person)!, frame };
  }

  /** Map uses the photo (true) or the emoji/initials (false). Null when there is no photo. */
  use(person: string, on: boolean, by: string): PhotoMeta | null {
    if (!this.meta(person)) return null;
    this.db.prepare('UPDATE person_photos SET on_map=?, updated_ms=?, updated_by=? WHERE person=?').run(on ? 1 : 0, this.now(), by, person);
    this.cache = null;
    return this.meta(person);
  }

  /** Delete the photo. True if there was one. */
  remove(person: string): boolean {
    const had = !!this.meta(person);
    this.db.prepare('DELETE FROM person_photos WHERE person=?').run(person);
    this.cache = null;
    if (SAFE_KEY.test(person)) this.sweep(person, null);
    return had;
  }

  close(): void { this.db.close(); }
}
