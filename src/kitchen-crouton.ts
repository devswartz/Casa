import { createReadStream, createWriteStream } from 'node:fs';
import { open, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { formatQty, normalizeUnit, parseIngredientLine, type Ingredient, type RecipeInput } from './kitchen.js';

/**
 * Crouton recipe export (.crumb files, one JSON recipe each; a Crouton
 * export is a zip of them). Pure parts first: crumb → Kitchen recipe, the
 * de-duplication key, the zip reader. The staging and the routes are in
 * kitchen-routes.ts; docs/kitchen.md "Crouton import".
 *
 * A .crumb is untrusted data: it is only ever parsed as JSON, never run, and
 * its images are decoded by sharp (storePhoto) like any other upload.
 */

const MAX_TITLE = 200;

/** Crouton's quantityType → Kitchen's canonical unit; null = count (no unit). */
const UNIT_OF: Record<string, string | null> = {
  CUP: 'cup', TEASPOON: 'tsp', TABLESPOON: 'tbsp', OUNCE: 'oz', POUND: 'lb', GRAMS: 'g', KILOGRAMS: 'kg',
  MILLS: 'ml', MILLILITERS: 'ml', LITERS: 'l', CAN: 'can', PACKET: 'package', BUNCH: 'bunch', ITEM: null,
  PINCH: 'pinch', DASH: 'dash', CLOVE: 'clove', SLICE: 'slice', STICK: 'stick', SPRIG: 'sprig', PINT: 'pt', QUART: 'qt', GALLON: 'gal',
};

export interface CrumbRecipe {
  recipe: RecipeInput & { title: string; ingredients: Ingredient[]; steps: Array<{ text: string; grp: string | null }> };
  /** Base64 of the first picture (the recipe's own photo, else the source image); null when none. */
  photo_b64: string | null;
  /** Things that came through imperfectly (not failures). */
  warnings: string[];
  /** Crouton's own folder ids: the export carries no folder names, so they cannot become tags. */
  folders: number;
}

export class CrumbError extends Error {}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 4000): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const minutes = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 100_000 ? Math.round(v) : null);

/** The de-duplication key: title (case, spacing) + source address (case, "www.", trailing slash, #fragment). */
export function dedupeKey(title: string, sourceUrl: string | null | undefined): string {
  const t = title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  let s = '';
  if (sourceUrl) {
    s = sourceUrl.trim().toLowerCase().replace(/#.*$/, '').replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
  }
  return `${t}\n${s}`;
}

/** Map one parsed .crumb JSON value to a Kitchen recipe. Throws CrumbError with the plain reason when it cannot. */
export function parseCrumb(data: unknown): CrumbRecipe {
  if (!isObj(data)) throw new CrumbError('Not a Crouton recipe (the file is not a JSON object).');
  const title = text(data.name, MAX_TITLE);
  if (!title) throw new CrumbError('The recipe has no name.');
  const warnings: string[] = [];

  // Ingredients, in Crouton's order. A SECTION row is a heading for the rows after it.
  const ings: Ingredient[] = [];
  let grp: string | null = null;
  const rows = (Array.isArray(data.ingredients) ? data.ingredients : []).filter(isObj)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  for (const row of rows) {
    const name = text(row.ingredient?.name, 300);
    const q = isObj(row.quantity) ? row.quantity : null;
    const qt = typeof q?.quantityType === 'string' ? q.quantityType : null;
    if (qt === 'SECTION') { grp = name ? name.slice(0, 100) : null; continue; }
    if (!name) continue;
    let unit: string | null = null;
    if (qt) {
      if (qt in UNIT_OF) unit = UNIT_OF[qt]!;
      else { unit = normalizeUnit(qt.toLowerCase()); if (!unit) warnings.push(`Unknown unit ${qt} on "${name.slice(0, 40)}": kept in the line only.`); }
    }
    let qty: number | null = typeof q?.amount === 'number' && q.amount > 0 && Number.isFinite(q.amount) ? q.amount : null;
    let qtyMax: number | null = typeof q?.secondaryAmount === 'number' && Number.isFinite(q.secondaryAmount) && qty !== null && q.secondaryAmount > qty ? q.secondaryAmount : null;
    // "chicken, diced" → name + note; leave lines that start with a number alone.
    let n = name, note: string | null = null;
    const p = parseIngredientLine(name);
    if (p.qty === null && p.unit === null && p.name) { n = p.name; note = p.note; }
    const amount = qty === null ? '' : `${formatQty(qty)}${qtyMax !== null ? `–${formatQty(qtyMax)}` : ''}`;
    const raw = [amount, unit && unit !== 'piece' ? unit : '', name].filter(Boolean).join(' ').slice(0, 300);
    if (qty === null) qtyMax = null;
    ings.push({ raw, qty, qty_max: qtyMax, unit, name: n.slice(0, 200), note, grp });
  }

  const steps: Array<{ text: string; grp: string | null }> = [];
  let sgrp: string | null = null;
  const srows = (Array.isArray(data.steps) ? data.steps : []).filter(isObj)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  for (const s of srows) {
    const t = text(s.step, 4000);
    if (!t) continue;
    if (s.isSection === true) sgrp = t.slice(0, 100); else steps.push({ text: t, grp: sgrp });
  }

  if (!ings.length && !steps.length) throw new CrumbError('The recipe is empty (no ingredients and no steps).');
  if (!ings.length) warnings.push('No ingredients in the export.');
  if (!steps.length) warnings.push('No steps in the export.');

  let source: string | null = text(data.webLink, 2000);
  let notes = text(data.notes, 3000);
  if (source && !/^https?:\/\//i.test(source)) {
    warnings.push('The source was not a web address; kept in the notes.');
    notes = [notes, `Source: ${source}`].filter(Boolean).join('\n\n').slice(0, 4000);
    source = null;
  }
  const nutrition = text(data.neutritionalInfo ?? data.nutritionalInfo, 800);
  if (nutrition) notes = [notes, `Nutrition (from Crouton):\n${nutrition.replace(/,\s*$/gm, '')}`].filter(Boolean).join('\n\n').slice(0, 4000);

  const prep = minutes(data.duration), cook = minutes(data.cookingDuration);
  const servings = typeof data.serves === 'number' && data.serves > 0 && data.serves <= 1000 ? data.serves : null;
  const tags = (Array.isArray(data.tags) ? data.tags : []).map((t) => (typeof t === 'string' ? t : isObj(t) ? String(t.name ?? '') : '')).filter(Boolean);

  const img = (Array.isArray(data.images) ? data.images : []).find((x) => typeof x === 'string' && x.length > 100)
    ?? (typeof data.sourceImage === 'string' && data.sourceImage.length > 100 ? data.sourceImage : null);

  return {
    recipe: {
      title, servings, source_url: source, source_type: source ? 'url' : 'manual',
      prep_min: prep, cook_min: cook, total_min: prep !== null || cook !== null ? (prep ?? 0) + (cook ?? 0) : null,
      tags, notes, ingredients: ings, steps,
    },
    photo_b64: img ?? null,
    warnings,
    folders: Array.isArray(data.folderIDs) ? data.folderIDs.length : 0,
  };
}

/* ------------------------------------------------------------------ zip */

export interface ZipLimits { maxEntryBytes: number; maxTotalBytes: number; maxEntries: number }
export const ZIP_LIMITS: ZipLimits = { maxEntryBytes: 40 * 1024 * 1024, maxTotalBytes: 1024 * 1024 * 1024, maxEntries: 5000 };

interface ZipEntry { name: string; method: number; flags: number; crc: number; csize: number; usize: number; offset: number }

async function readAt(fh: Awaited<ReturnType<typeof open>>, pos: number, len: number): Promise<Buffer> {
  const b = Buffer.alloc(len);
  const { bytesRead } = await fh.read(b, 0, len, pos);
  if (bytesRead < len) throw new CrumbError('The zip file is cut short (is the upload complete?).');
  return b;
}

/** The central directory of a zip file (read from the end; entries are never held, only their small headers). */
async function zipEntries(path: string, maxEntries: number): Promise<ZipEntry[]> {
  const fh = await open(path, 'r');
  try {
    const size = (await fh.stat()).size;
    if (size < 22) throw new CrumbError('That is not a zip file.');
    const tailLen = Math.min(size, 22 + 65535);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new CrumbError('That is not a zip file (no end-of-archive record).');
    const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new CrumbError('Zip64 archives (over 4 GB) are not supported.');
    if (count > maxEntries) throw new CrumbError(`The zip has ${count} files (at most ${maxEntries}).`);
    if (cdOff + cdSize > size) throw new CrumbError('The zip file is damaged (bad directory).');
    const cd = await readAt(fh, cdOff, cdSize);
    const out: ZipEntry[] = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new CrumbError('The zip file is damaged (bad directory entry).');
      const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10), crc = cd.readUInt32LE(p + 16);
      const csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32), offset = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nl);
      out.push({ name, method, flags, crc, csize, usize, offset });
      p += 46 + nl + xl + cl;
    }
    return out;
  } finally { await fh.close(); }
}

export interface Extracted { files: number; skipped: number; bytes: number }

/**
 * Extract the .crumb files of a zip into `dir` as c1.crumb, c2.crumb… Streams
 * each entry through inflate to disk (nothing but one chunk in memory), checks
 * its CRC, and caps entry size, count and total size (zip bombs). Names inside
 * the zip are never used as paths. Anything that is not a .crumb is skipped.
 */
export async function extractCrumbs(zipPath: string, dir: string, startIndex = 0, limits: ZipLimits = ZIP_LIMITS): Promise<Extracted> {
  const entries = await zipEntries(zipPath, limits.maxEntries);
  let files = 0, skipped = 0, bytes = 0;
  for (const en of entries) {
    const base = en.name.split('/').pop() ?? '';
    if (en.name.endsWith('/') || !/\.crumb$/i.test(base) || en.name.startsWith('__MACOSX/') || base.startsWith('._')) { skipped++; continue; }
    if (en.flags & 1) throw new CrumbError('The zip is password-protected.');
    if (en.method !== 0 && en.method !== 8) throw new CrumbError(`"${base}" uses a zip compression this reader does not support (method ${en.method}).`);
    if (en.usize > limits.maxEntryBytes) throw new CrumbError(`"${base}" is larger than ${Math.round(limits.maxEntryBytes / 1048576)} MB.`);
    if (bytes + en.usize > limits.maxTotalBytes) throw new CrumbError('The zip expands to more than 1 GB.');
    const fh = await open(zipPath, 'r');
    let start: number;
    try {
      const lh = await readAt(fh, en.offset, 30);
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new CrumbError(`"${base}" is damaged (bad header).`);
      start = en.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    } finally { await fh.close(); }
    const out = join(dir, `c${startIndex + files + 1}.crumb`);
    let seen = 0, crc = 0;
    const check = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > en.usize) return cb(new CrumbError(`"${base}" expands beyond its stated size.`));
        crc = crc32(chunk, crc);
        cb(null, chunk);
      },
      flush(cb) {
        if (seen !== en.usize) return cb(new CrumbError(`"${base}" is damaged (size mismatch).`));
        if (crc >>> 0 !== en.crc) return cb(new CrumbError(`"${base}" is damaged (checksum mismatch).`));
        cb();
      },
    });
    const src = createReadStream(zipPath, { start, end: start + en.csize - 1 });
    try {
      if (en.method === 8) await pipeline(src, createInflateRaw(), check, createWriteStream(out));
      else await pipeline(src, check, createWriteStream(out));
    } catch (e) {
      await rm(out, { force: true });
      if (e instanceof CrumbError) throw e;
      throw new CrumbError(`"${base}" could not be unpacked: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    await writeFile(`${out}.name`, base.slice(0, 200));
    files++; bytes += seen;
  }
  return { files, skipped, bytes };
}

/* -------------------------------------------------------------- staging */

export const STAGE_MAX_AGE_MS = 6 * 3600_000;
export const stageId = (v: unknown): string | null => (typeof v === 'string' && /^[a-f0-9]{24}$/.test(v) ? v : null);

/** Remove staging directories older than the max age. */
export async function sweepStages(root: string, now = Date.now()): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(root); } catch { return; }
  for (const n of names) {
    if (!stageId(n)) continue;
    try { if (now - (await stat(join(root, n))).mtimeMs > STAGE_MAX_AGE_MS) await rm(join(root, n), { recursive: true, force: true }); } catch { /* gone */ }
  }
}

export async function stageFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((n) => /^c\d+\.crumb$/.test(n)).sort((a, b) => Number(a.slice(1, -6)) - Number(b.slice(1, -6)));
}

export async function ensureDir(dir: string): Promise<void> { await mkdir(dir, { recursive: true }); }

export type CrumbStatus = 'new' | 'existing' | 'duplicate' | 'failed';
export interface CrumbReview { file: string; title: string; status: CrumbStatus; reason?: string; warnings: string[]; has_photo: boolean; parsed?: CrumbRecipe }

/**
 * Read and classify every staged file. `have` is the set of dedupe keys already
 * in the Kitchen; a second file with the same key inside the upload is a
 * "duplicate" (only the first imports), so a re-run is safe.
 */
export async function reviewStage(dir: string, have: Set<string>, keep = false): Promise<CrumbReview[]> {
  const seen = new Set(have);
  const out: CrumbReview[] = [];
  for (const file of await stageFiles(dir)) {
    let title = file;
    try { title = (await readFile(join(dir, `${file}.name`), 'utf8')).trim() || file; } catch { /* no sidecar */ }
    try {
      let data: unknown;
      try { data = JSON.parse(await readFile(join(dir, file), 'utf8')); } catch { throw new CrumbError('Not a Crouton recipe (the file is not valid JSON).'); }
      const c = parseCrumb(data);
      title = c.recipe.title;
      const key = dedupeKey(title, c.recipe.source_url as string | null);
      const status: CrumbStatus = have.has(key) ? 'existing' : seen.has(key) ? 'duplicate' : 'new';
      seen.add(key);
      out.push({ file, title, status, warnings: c.warnings, has_photo: !!c.photo_b64, ...(keep ? { parsed: c } : {}) });
    } catch (e) {
      out.push({ file, title, status: 'failed', reason: e instanceof CrumbError ? e.message : String((e as Error)?.message ?? e).slice(0, 200), warnings: [], has_photo: false });
    }
  }
  return out;
}
