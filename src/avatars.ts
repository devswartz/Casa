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
 * iOS shell, tools/seed-avatars.mjs — exactly the same result. The browser
 * only shrinks a camera-roll picture to ≤1600 px JPEG before upload (which
 * also turns an iPhone HEIC into something sharp's prebuilt libvips reads).
 *
 * One upload makes two files, both transparent WebPs:
 *
 *   map   160 px — the marker is ~36 px across; 160 stays crisp at 3x.
 *   full  320 px — the chooser's preview and anywhere a bigger avatar is wanted.
 *
 * THE SUPPLIED ART IS SHOWN AS IT IS. The household's portraits are
 * illustrations inside a brown ring on a white page. Nothing is cropped to
 * the face and the ring is kept (it is part of the art); the only change is
 * that the white OUTSIDE the artwork becomes transparent. The outline is
 * found, not assumed to be a circle: the white that touches the page edge is
 * flood-filled, and what it cannot reach is the artwork — so a ring that is
 * slightly oval, or hair and a bandana that poke out of it, keep their true
 * shape instead of being clipped. Along the outline the alpha is graded from
 * how far a pixel is from white and the white that bled into it is taken back
 * out of the colour, so no pale fringe shows on a dark map tile.
 *
 * Anything that is not that shape (an ordinary photo: no white page) is cut
 * to its centre square and a circle. The found geometry is returned so a test
 * can hold the detection to it.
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
/** Smaller than this cannot make a 160 px marker without inventing pixels. */
export const PHOTO_MIN_PX = 96;
export const MAP_PX = 160;
export const FULL_PX = 320;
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
  /** 'art' — framed artwork on a white page; 'centre' — plain photo, centre square. */
  kind: 'art' | 'centre';
  w: number; h: number;
  /** The square that is cut out (may overhang the image on a side: that part is transparent). */
  left: number; top: number; side: number;
  /** 'art' only: per-pixel alpha (0–255, w×h) — null for 'centre', whose mask is a circle. */
  alpha: Uint8Array | null;
}

const WORK_PX = 1600;
/** Whiter than this on every channel is page, not art (JPEG noise stays above it). */
const PAGE = 236;
/** The darkest ring colour the alpha ramp assumes; anything darker is fully opaque. */
const INK = 60;
/** Colourless and at least this light is page too (a halo, not art). */
const HALO = 205;

/**
 * Find framed artwork on a white page in raw RGB pixels, or fall back to the
 * centre square. Pure: no I/O, so the tests can feed it synthetic frames.
 */
export function findFrame(px: Buffer, w: number, h: number): Frame {
  const side0 = Math.min(w, h);
  const centre: Frame = { kind: 'centre', w, h, left: Math.round((w - side0) / 2), top: Math.round((h - side0) / 2), side: side0, alpha: null };
  const lo = (i: number) => Math.min(px[i * 3]!, px[i * 3 + 1]!, px[i * 3 + 2]!);
  /* Page: white, or the grey-white of a JPEG halo around a fine hair (pale and
     colourless; the art's own cream and skin have a tint). */
  const page = (i: number) => {
    const l = lo(i);
    return l >= PAGE || (l >= HALO && Math.max(px[i * 3]!, px[i * 3 + 1]!, px[i * 3 + 2]!) - l <= 14);
  };

  /* A framed portrait sits on a white page: the whole border is white. */
  let edge = 0, edgeWhite = 0;
  for (let i = 0; i < 200; i++) {
    const t = i / 200;
    for (const [x, y] of [[t * (w - 1), 0], [t * (w - 1), h - 1], [0, t * (h - 1)], [w - 1, t * (h - 1)]] as Array<[number, number]>) {
      edge++; if (page(Math.round(y) * w + Math.round(x))) edgeWhite++;
    }
  }
  if (edgeWhite / edge < 0.97) return centre;

  /* Flood the page from every white border pixel (4-connected). */
  const bg = new Uint8Array(w * h);
  const stack: number[] = [];
  const seed = (i: number) => { if (!bg[i] && page(i)) { bg[i] = 1; stack.push(i); } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop()!, x = i % w;
    if (x > 0) seed(i - 1);
    if (x < w - 1) seed(i + 1);
    if (i >= w) seed(i - w);
    if (i < w * (h - 1)) seed(i + w);
  }

  /* Hair and bandana loops can wall off a patch of page from the rest (a pale
     curl against white): those patches are page too. They are told from the
     art's own whites (eyes, teeth, a bandana's print) by sitting right at the
     outline: every pixel of the patch within ~6% of the width of the page. */
  const reach = Math.max(6, Math.round(side0 * 0.06));
  const dist = new Uint8Array(w * h).fill(255);
  let front: number[] = [];
  for (let i = 0; i < w * h; i++) if (bg[i]) { dist[i] = 0; front.push(i); }
  for (let d = 1; d <= reach && front.length; d++) {
    const next: number[] = [];
    for (const i of front) {
      const x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx;
        if (dist[j] === 255) { dist[j] = d; next.push(j); }
      }
    }
    front = next;
  }
  const seen = new Uint8Array(w * h);
  for (let s0 = 0; s0 < w * h; s0++) {
    if (bg[s0] || seen[s0] || !page(s0)) continue;
    const comp: number[] = [s0]; seen[s0] = 1;
    let ok = true;
    for (let k = 0; k < comp.length; k++) {
      const i = comp[k]!, x = i % w, y = (i / w) | 0;
      if (dist[i] === 255) ok = false;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
        if (j >= 0 && !bg[j] && !seen[j] && page(j)) { seen[j] = 1; comp.push(j); }
      }
    }
    if (ok) for (const i of comp) bg[i] = 1;
  }

  /* Alpha: 0 on the page; across the first few pixels of the art's edge it
     follows how far from white the pixel is (the edge is anti-aliased, so
     those pixels are art mixed with page); 255 deeper in. */
  const alpha = new Uint8Array(w * h);
  const EDGE = 3;
  let x0 = w, y0 = h, x1 = -1, y1 = -1, solid = 0;
  const near = (x: number, y: number): boolean => {
    for (let dy = -EDGE; dy <= EDGE; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -EDGE; dx <= EDGE; dx++) {
        const xx = x + dx; if (xx >= 0 && xx < w && bg[yy * w + xx]) return true;
      }
    }
    return false;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (bg[i]) continue;
      let a = 255;
      if (near(x, y)) a = Math.max(0, Math.min(255, Math.round(((255 - lo(i)) / (255 - INK)) * 255)));
      alpha[i] = a;
      if (a >= 128) {
        solid++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  /* A real portrait is a big blob: not a speck, not a page-wide wash. */
  if (x1 < 0 || Math.max(bw, bh) < side0 * 0.3 || solid < bw * bh * 0.5) return centre;
  /* Stray specks outside the main blob would stretch the box; the outline's
     extent is what counts, and a speck is not connected to it. Keep only the
     largest connected component's pixels (cheap: the flood above already
     separated page from art, so labelling art components is one more pass). */
  const comp = largestArt(alpha, w, h);
  if (!comp) return centre;
  const cw = comp.x1 - comp.x0 + 1, ch = comp.y1 - comp.y0 + 1;
  const side = Math.max(cw, ch);
  const left = Math.round(comp.x0 + cw / 2 - side / 2), top = Math.round(comp.y0 + ch / 2 - side / 2);
  return { kind: 'art', w, h, left, top, side, alpha: comp.alpha };
}

/** Keep only the largest 8-connected region of alpha ≥ 128 (and the soft edge touching it). */
function largestArt(alpha: Uint8Array, w: number, h: number): { alpha: Uint8Array; x0: number; y0: number; x1: number; y1: number } | null {
  const label = new Int32Array(w * h);
  let best = 0, bestN = 0, n = 0;
  const sizes: number[] = [0];
  const stack: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (alpha[s]! < 128 || label[s]) continue;
    n++; let count = 0;
    label[s] = n; stack.push(s);
    while (stack.length) {
      const i = stack.pop()!; count++;
      const x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx;
        if (alpha[j]! >= 128 && !label[j]) { label[j] = n; stack.push(j); }
      }
    }
    sizes.push(count);
    if (count > bestN) { bestN = count; best = n; }
  }
  if (!best) return null;
  const out = new Uint8Array(w * h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== best) continue;
    out[i] = alpha[i]!;
    const x = i % w, y = (i / w) | 0;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  /* Bring back the soft edge pixels (alpha < 128) next to the kept region. */
  for (let y = Math.max(0, y0 - 4); y <= Math.min(h - 1, y1 + 4); y++) {
    for (let x = Math.max(0, x0 - 4); x <= Math.min(w - 1, x1 + 4); x++) {
      const i = y * w + x;
      if (out[i] || !alpha[i]) continue;
      let touch = false;
      for (let dy = -2; dy <= 2 && !touch; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && label[yy * w + xx] === best) { touch = true; break; }
      }
      if (touch) out[i] = alpha[i]!;
    }
  }
  return { alpha: out, x0, y0, x1, y1 };
}

const circleMask = (px: number) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}"><circle cx="${px / 2}" cy="${px / 2}" r="${px / 2}" fill="#fff"/></svg>`);

/**
 * Bytes in, two transparent WebPs out. Throws PhotoRejected for anything the
 * user can fix (wrong type, too big, too small, undecodable).
 */
export async function processPhoto(buf: Buffer): Promise<{ map: Buffer; full: Buffer; frame: Frame }> {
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

  /* RGBA of the square to cut. For art: un-mix the white from edge pixels
     (c = (p − 255(1−a)) / a) and take alpha from the outline; the square may
     overhang the image, and the overhang is transparent. */
  const { side, left, top } = frame;
  const rgba = Buffer.alloc(side * side * 4);
  for (let y = 0; y < side; y++) {
    const sy = top + y;
    if (sy < 0 || sy >= h) continue;
    for (let x = 0; x < side; x++) {
      const sx = left + x;
      if (sx < 0 || sx >= w) continue;
      const si = sy * w + sx, o = (y * side + x) * 4;
      const a = frame.alpha ? frame.alpha[si]! : 255;
      if (!a) continue;
      for (let c = 0; c < 3; c++) {
        const p = work.data[si * 3 + c]!;
        rgba[o + c] = a === 255 ? p : Math.max(0, Math.min(255, Math.round((p - 255 * (1 - a / 255)) / (a / 255))));
      }
      rgba[o + 3] = a;
    }
  }
  const out = async (px: number, q: number): Promise<Buffer> => {
    let img = sharp(rgba, { raw: { width: side, height: side, channels: 4 } }).resize(px, px, { kernel: 'lanczos3' });
    if (!frame.alpha) img = sharp(await img.png().toBuffer()).composite([{ input: circleMask(px), blend: 'dest-in' }]);
    return img.webp({ quality: q, alphaQuality: 95, effort: 5 }).toBuffer();
  };
  return { map: await out(MAP_PX, 86), full: await out(FULL_PX, 88), frame };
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
  async put(person: string, buf: Buffer, by: string): Promise<{ meta: PhotoMeta; frame: Frame }> {
    if (!SAFE_KEY.test(person)) throw new PhotoRejected('unsupported person key');
    const { map, full, frame } = await processPhoto(buf);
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
