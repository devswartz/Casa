import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import type Anthropic from '@anthropic-ai/sdk';
import { RECIPE_SCHEMA, claudeErrorReason, draftFromModel, importFromPhoto, importFromUrl, type FetchLike, type RecipeLlm } from './kitchen-import.js';
import { KitchenError, formatQty, normalizeUnit, parseIngredientLine, type Draft, type Ingredient, type RecipeInput } from './kitchen.js';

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
  /** Parts the export has none of (ingredients and/or steps). With a photo they are read from it (readPhotoRecipe). */
  missing: Missing[];
  /** Crouton's own folder ids: the export carries no folder names, so they cannot become tags. */
  folders: number;
}

export type Missing = 'ingredients' | 'steps';
export class CrumbError extends Error {}
/** A recipe saved without its text is tagged and says why in the first line of its notes. */
export const NEEDS_TAG = 'needs recipe';
export const NEEDS_PREFIX = 'Needs a recipe: ';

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

const normText = (x: unknown) => String(x ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const sha = (x: string) => createHash('sha256').update(x).digest('hex');

/**
 * What a recipe says (ingredient lines and steps, case and spacing aside), as a short
 * hash. A recipe with no text is told apart by its picture. Same content = same hash,
 * so it works on a .crumb and on a recipe saved from it alike.
 */
export function contentHash(r: { ingredients: ReadonlyArray<{ raw?: string | null; name?: string | null }>; steps: ReadonlyArray<{ text: string }> }, photoB64?: string | null): string {
  const parts = [...r.ingredients.map((i) => `i:${normText(i.raw ?? i.name)}`), ...r.steps.map((x) => `s:${normText(x.text)}`)];
  if (!parts.length && photoB64) parts.push(`p:${sha(photoB64)}`);
  return sha(parts.join('\n')).slice(0, 16);
}

/**
 * The key a Crouton recipe is remembered by. With a source link: title + link (a
 * re-export of the same page is the same recipe). With no link the title alone is not
 * enough (two different "Pancakes" are two recipes), so the content hash is added.
 */
export function croutonKey(c: Pick<CrumbRecipe, 'recipe' | 'photo_b64'>): string {
  const src = c.recipe.source_url as string | null;
  const k = dedupeKey(c.recipe.title, src);
  return k.endsWith('\n') ? `${k}#${contentHash(c.recipe, c.photo_b64)}` : k;
}
const isTitleOnly = (k: string) => k.endsWith('\n');

/**
 * What the Kitchen already has, for the import review.
 *   keys:  exact keys (title + link, title + content) that mean "already imported";
 *   slots: by title key, recipes with no link that carry no content key (imported before
 *          content keys existed, or added by hand). Each one stands for ONE Crouton recipe
 *          of that title: the one with the same content, else the first in the export.
 */
export interface KnownRecipes { keys: Set<string>; slots: Map<string, Array<{ id: number; hash: string | null }>> }

export function knownRecipes(
  recipes: ReadonlyArray<{ id: number; title: string; source_url: string | null; hash: string | null }>,
  marks: ReadonlyArray<{ key: string; recipe_id: number }>,
): KnownRecipes {
  const keys = new Set<string>();
  const slots = new Map<string, Array<{ id: number; hash: string | null }>>();
  const keyed = new Set<number>();
  const slotted = new Set<number>();
  const hashOf = new Map(recipes.map((r) => [r.id, r.hash]));
  const addSlot = (title: string, id: number) => {
    if (keyed.has(id) || slotted.has(id)) return;
    slotted.add(id);
    const list = slots.get(title) ?? [];
    list.push({ id, hash: hashOf.get(id) ?? null });
    slots.set(title, list);
  };
  for (const m of marks) if (!isTitleOnly(m.key)) { keys.add(m.key); if (m.key.includes('\n#')) keyed.add(m.recipe_id); }
  // An old title-only mark first: a rebuilt recipe may carry another title than the export's.
  for (const m of marks) if (isTitleOnly(m.key)) addSlot(m.key, m.recipe_id);
  for (const r of recipes) {
    const k = dedupeKey(r.title, r.source_url);
    if (isTitleOnly(k)) addSlot(k, r.id); else keys.add(k);
  }
  return { keys, slots };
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

  const img = (Array.isArray(data.images) ? data.images : []).find((x) => typeof x === 'string' && x.length > 100)
    ?? (typeof data.sourceImage === 'string' && data.sourceImage.length > 100 ? data.sourceImage : null);
  const missing: Missing[] = [...(ings.length ? [] : ['ingredients' as const]), ...(steps.length ? [] : ['steps' as const])];
  // No text at all is only a failure with no picture to read it from (the picture may be the recipe itself).
  if (missing.length === 2 && !img) throw new CrumbError('The recipe is empty (no ingredients and no steps) and has no picture to read it from.');
  if (missing.length === 2) warnings.push('No text in the export; will read from the photo.');
  else if (missing.length) warnings.push(`No ${missing[0]} in the export${img ? `; will read ${missing[0]} from the photo` : ''}.`);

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


  return {
    recipe: {
      title, servings, source_url: source, source_type: source ? 'url' : 'manual',
      prep_min: prep, cook_min: cook, total_min: prep !== null || cook !== null ? (prep ?? 0) + (cook ?? 0) : null,
      tags, notes, ingredients: ings, steps,
    },
    photo_b64: img ?? null,
    missing,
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
export interface CrumbReview { file: string; title: string; status: CrumbStatus; reason?: string; warnings: string[]; has_photo: boolean; /** Parts to read from the photo (empty when none are missing or there is no photo). */ photo_fill: Missing[]; parsed?: CrumbRecipe }

/**
 * Read and classify every staged file against what the Kitchen already has
 * (knownRecipes). A second file with the same key inside the upload is a
 * "duplicate" (only the first imports), so a re-run is safe. Two recipes with
 * the same title, no link and different content are both new.
 */
export async function reviewStage(dir: string, known: KnownRecipes, keep = false): Promise<CrumbReview[]> {
  const out: CrumbReview[] = [];
  const parsed: Array<{ i: number; c: CrumbRecipe; key: string }> = [];
  for (const file of await stageFiles(dir)) {
    let title = file;
    try { title = (await readFile(join(dir, `${file}.name`), 'utf8')).trim() || file; } catch { /* no sidecar */ }
    try {
      let data: unknown;
      try { data = JSON.parse(await readFile(join(dir, file), 'utf8')); } catch { throw new CrumbError('Not a Crouton recipe (the file is not valid JSON).'); }
      const c = parseCrumb(data);
      parsed.push({ i: out.length, c, key: croutonKey(c) });
      out.push({ file, title: c.recipe.title, status: 'new', warnings: c.warnings, has_photo: !!c.photo_b64, photo_fill: c.photo_b64 ? c.missing : [], ...(keep ? { parsed: c } : {}) });
    } catch (e) {
      out.push({ file, title, status: 'failed', reason: e instanceof CrumbError ? e.message : String((e as Error)?.message ?? e).slice(0, 200), warnings: [], has_photo: false, photo_fill: [] });
    }
  }
  // The first file of each key decides; repeats follow it.
  const first = new Map<string, (typeof parsed)[number]>();
  for (const p of parsed) if (!first.has(p.key)) first.set(p.key, p);
  const existing = new Set<string>([...first.keys()].filter((k) => known.keys.has(k)));
  // Old title-only matches: each claims one recipe of its title, same content first, then in file order.
  const free = new Map([...known.slots].map(([t, l]) => [t, [...l]]));
  const open = [...first.values()].filter((p) => !existing.has(p.key) && isTitleOnly(dedupeKey(p.c.recipe.title, p.c.recipe.source_url as string | null)));
  const claim = (p: (typeof parsed)[number], pick: (l: Array<{ id: number; hash: string | null }>) => number) => {
    const l = free.get(dedupeKey(p.c.recipe.title, null));
    const at = l ? pick(l) : -1;
    if (at >= 0) { l!.splice(at, 1); existing.add(p.key); }
  };
  for (const p of open) { const h = p.key.slice(p.key.lastIndexOf('#') + 1); claim(p, (l) => l.findIndex((x) => x.hash === h)); }
  for (const p of open) if (!existing.has(p.key)) claim(p, (l) => (l.length ? 0 : -1));
  for (const p of parsed) {
    out[p.i]!.status = existing.has(p.key) ? 'existing' : first.get(p.key) === p ? 'new' : 'duplicate';
  }
  return out;
}


/* -------------------------------------------------------------- rebuild */

/**
 * "Rebuild": re-extract a Crouton recipe through Kitchen's own pipeline, to be
 * shown beside the original (nothing is replaced until a person accepts).
 *   1. a source link → the URL importer (JSON-LD, else Claude on the text);
 *   2. no link and a photo → vision (kept only if the photo is a recipe);
 *   3. otherwise (or when those fail) → Claude tidies the Crouton text itself.
 * Every model call goes through injected functions, so tests use fakes.
 */

export type CleanupLlm = (recipeText: string) => Promise<unknown>;

const CLEANUP_SYSTEM = `You tidy a cooking recipe that was exported from a recipe app. The text may have typos, ingredient lines that mix quantity, unit and notes, and run-on steps.
Rules (strict):
- NEVER invent, drop or change an ingredient, a quantity or a time. Every ingredient given must appear once, in the same order, with the same amount.
- Fix obvious spelling mistakes and stray characters. Write ingredients as "quantity unit name, preparation" (e.g. "2 cups flour, sifted"; keep ranges like 2-3).
- One step per entry, in order, in clear sentences; split a run-on paragraph into separate steps but add no new instructions. "group" is a section heading such as "For the sauce", else null.
- Keep title, servings and times as given. tags: up to 6 short lower-case words only if they are obvious from the text.
- Always set is_recipe true and reason "".`;

/** The Anthropic-backed cleanup, or null with no client. Reuses the recipe schema; metering is the caller's (wrap the client). */
export function claudeCleanupLlm(opts: { client: Anthropic | null; model: string }): CleanupLlm | null {
  const client = opts.client;
  if (!client) return null;
  return async (recipeText) => {
    let msg: Anthropic.Message;
    try {
      msg = await client.messages.create({
        model: opts.model, max_tokens: 16_000, system: CLEANUP_SYSTEM,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: RECIPE_SCHEMA as unknown as Record<string, unknown> } },
        messages: [{ role: 'user', content: `<recipe>\n${recipeText}\n</recipe>\n\nTidy this recipe.` }],
      });
    } catch (e) { throw new KitchenError(502, `Claude could not tidy the recipe: ${claudeErrorReason(e)}`); }
    if (msg.stop_reason === 'refusal') throw new KitchenError(502, 'Claude could not tidy the recipe: it declined.');
    if (msg.stop_reason === 'max_tokens') throw new KitchenError(502, 'Claude could not tidy the recipe: the answer was cut off.');
    const t = msg.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text;
    try { return JSON.parse(t ?? ''); } catch { throw new KitchenError(502, 'Claude could not tidy the recipe: its answer was not valid JSON.'); }
  };
}

/** The Crouton recipe as plain text for the cleanup prompt. */
export function recipeAsText(r: CrumbRecipe['recipe']): string {
  const out = [`Title: ${r.title}`];
  if (r.servings) out.push(`Servings: ${r.servings}`);
  if (r.prep_min) out.push(`Prep: ${r.prep_min} min`);
  if (r.cook_min) out.push(`Cook: ${r.cook_min} min`);
  out.push('', 'Ingredients:');
  let g: string | null | undefined;
  for (const i of r.ingredients) { if (i.grp !== g) { g = i.grp; if (g) out.push(`[${g}]`); } out.push(`- ${i.raw}`); }
  out.push('', 'Steps:');
  g = undefined;
  r.steps.forEach((x, n) => { if (x.grp !== g) { g = x.grp; if (g) out.push(`[${g}]`); } out.push(`${n + 1}. ${x.text}`); });
  if (r.notes) out.push('', `Notes: ${r.notes}`);
  return out.join('\n');
}

/** One at a time per site, with a gap between requests (politeness to recipe sites). */
export class DomainGate {
  private tails = new Map<string, Promise<unknown>>();
  private last = new Map<string, number>();
  constructor(private gapMs: number, private now: () => number = Date.now, private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {}
  run<T>(domain: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(domain) ?? Promise.resolve();
    const task = prev.catch(() => {}).then(async () => {
      const wait = (this.last.get(domain) ?? 0) + this.gapMs - this.now();
      if (wait > 0) await this.sleep(wait);
      try { return await fn(); } finally { this.last.set(domain, this.now()); }
    });
    this.tails.set(domain, task);
    return task;
  }
}

export interface ImageKind { type: 'dish_photo' | 'recipe_text' | null; confidence: number | null; unsure: boolean; note: string }
export type ClassifyLlm = (jpegBase64: string) => Promise<unknown>;
/** Below this confidence a "recipe_text" answer is not trusted and the image is treated as a dish photo. */
export const IMAGE_CONFIDENCE = 0.7;

const CLASSIFY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['type', 'confidence'],
  properties: { type: { type: 'string', enum: ['dish_photo', 'recipe_text'] }, confidence: { type: 'number' } },
} as const;

/** One cheap vision call on a small copy: is this a picture of the finished dish, or a photo of a recipe page/card with text? */
export function claudeImageClassifier(opts: { client: Anthropic | null; model: string }): ClassifyLlm | null {
  const client = opts.client;
  if (!client) return null;
  return async (b64) => {
    let msg: Anthropic.Message;
    try {
      msg = await client.messages.create({
        model: opts.model, max_tokens: 200,
        system: 'You classify one image from a recipe app. "recipe_text": a photo or screenshot of a recipe as text (a cookbook page, a recipe card, a screen with ingredients or steps). "dish_photo": a picture of food or a dish, with no readable recipe. confidence is 0 to 1.',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: CLASSIFY_SCHEMA as unknown as Record<string, unknown> } },
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }, { type: 'text', text: 'Classify this image.' }] }],
      });
    } catch (e) { throw new KitchenError(502, `Claude could not look at the picture: ${claudeErrorReason(e)}`); }
    const t = msg.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text;
    try { return JSON.parse(t ?? ''); } catch { throw new KitchenError(502, 'Claude could not look at the picture: its answer was not valid JSON.'); }
  };
}

/** A small upright JPEG (long side 640) for classification. */
export async function smallJpeg(b64: string): Promise<string> {
  const { default: sharp } = await import('sharp');
  return (await sharp(Buffer.from(b64, 'base64')).rotate().resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer()).toString('base64');
}

/** The model's answer → a decision. Unsure (low confidence, odd answer) means "dish photo", said so. */
export function imageKindOf(ans: unknown): ImageKind {
  const o = (ans && typeof ans === 'object' ? ans : {}) as any;
  const conf = typeof o.confidence === 'number' && Number.isFinite(o.confidence) ? Math.max(0, Math.min(1, o.confidence)) : null;
  const type = o.type === 'recipe_text' || o.type === 'dish_photo' ? o.type : null;
  if (!type || conf === null) return { type: 'dish_photo', confidence: conf, unsure: true, note: 'Could not tell what kind of picture this is: treated as a dish photo.' };
  if (conf < IMAGE_CONFIDENCE) return { type: 'dish_photo', confidence: conf, unsure: true, note: `Not sure what this picture is (${type.replace('_', ' ')}, ${Math.round(conf * 100)}%): treated as a dish photo.` };
  return { type, confidence: conf, unsure: false, note: type === 'recipe_text' ? 'A photo of the recipe itself.' : 'A photo of the dish.' };
}

export interface RebuildDeps {
  llm: RecipeLlm | null;
  cleanup: CleanupLlm | null;
  /** Classify the recipe's picture (cached by the caller); null = no key, the picture is not used as a text source. */
  classify?: ((jpegBase64: string, original: string) => Promise<unknown>) | null;
  fetch?: FetchLike;
  /** True while today's token budget has room (checked before every model call). */
  budget: () => boolean;
  gate: DomainGate;
}
export interface Rebuilt { via: 'json-ld' | 'claude' | 'claude-vision' | 'claude-cleanup'; draft: Draft; warnings: string[]; attempts: Array<{ via: string; error: string }>; image: ImageKind | null; /** Parts filled in from the photo (never overwriting text the export had). */ filled?: Missing[] }

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 240);

export async function rebuildOne(c: CrumbRecipe, deps: RebuildDeps): Promise<Rebuilt> {
  const attempts: Rebuilt['attempts'] = [];
  const overBudget = () => new KitchenError(429, "Today's Claude token budget for Kitchen is used up.");
  const guarded: RecipeLlm | null = deps.llm && (async (input) => {
    if (!deps.budget()) throw overBudget();
    return deps.llm!(input);
  });
  // 0. What is the picture? Only a recipe-text picture may be read as text.
  let image: ImageKind | null = null;
  if (c.photo_b64 && deps.classify) {
    try {
      if (!deps.budget()) throw overBudget();
      image = imageKindOf(await deps.classify(await smallJpeg(c.photo_b64), c.photo_b64));
    } catch (e) {
      image = { type: 'dish_photo', confidence: null, unsure: true, note: `Could not classify the picture (${reasonOf(e)}): treated as a dish photo.` };
      attempts.push({ via: 'picture', error: reasonOf(e) });
    }
  }
  const url = c.recipe.source_url as string | null;
  if (url) {
    try {
      let host = 'unknown';
      try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* checkUrl reports it */ }
      const r = await deps.gate.run(host, () => importFromUrl(url, { llm: guarded, fetch: deps.fetch }));
      return { via: r.via as Rebuilt['via'], draft: r.draft, warnings: r.warnings, attempts, image };
    } catch (e) { attempts.push({ via: 'link', error: reasonOf(e) }); }
  }
  if (c.photo_b64 && image?.type === 'recipe_text') {
    try {
      const r = await importFromPhoto(Buffer.from(c.photo_b64, 'base64'), { llm: guarded });
      if (c.missing.length) {
        // Only the missing parts come from the photo; the export's own text is never replaced.
        const m = mergeMissing(c.recipe, r.draft);
        if (!m.filled.length) throw new KitchenError(502, `the photo has no ${c.missing.join(' or ')} to read`);
        return { via: 'claude-vision', draft: m.draft, warnings: [...r.warnings, `Filled from the photo: ${m.filled.join(' and ')}. The rest is the Crouton text.`], attempts, image, filled: m.filled };
      }
      // The photo's lines replace the export's, but the export's title, times and servings stay.
      return { via: 'claude-vision', draft: { ...keepExportFacts(c.recipe, r.draft), source_url: url }, warnings: r.warnings, attempts, image };
    } catch (e) { attempts.push({ via: 'photo', error: reasonOf(e) }); }
  }
  if (c.missing.length) {
    // Nothing to tidy: Claude would have to invent the missing part.
    attempts.push({ via: 'cleanup', error: `no ${c.missing.join(' or ')} in the export${c.photo_b64 ? '' : ' and no picture'}: nothing to tidy it from` });
    throw new RebuildFailed(attempts, image);
  }
  if (!deps.cleanup) { attempts.push({ via: 'cleanup', error: 'Claude is not set up (ANTHROPIC_API_KEY).' }); throw new RebuildFailed(attempts, image); }
  try {
    if (!deps.budget()) throw overBudget();
    const obj = await deps.cleanup(recipeAsText(c.recipe));
    // The Crouton text is the only source: title, times and servings are exactly the export's (none invented).
    const draft = { ...draftFromModel(obj, { source_url: url, source_type: url ? 'url' : 'photo' }), ...exportFacts(c.recipe) };
    draft.source_type = url ? 'url' : 'manual';
    return { via: 'claude-cleanup', draft, warnings: ['Tidied by Claude from the Crouton text: compare it with the original.'], attempts, image };
  } catch (e) { attempts.push({ via: 'cleanup', error: reasonOf(e) }); throw new RebuildFailed(attempts, image); }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** The export's own title, times and servings, as they are (null where the export has none). */
function exportFacts(orig: CrumbRecipe['recipe']) {
  const o = orig as any;
  return {
    title: orig.title, servings: num(o.servings), yield_text: typeof o.yield_text === 'string' && o.yield_text ? o.yield_text : null,
    prep_min: num(o.prep_min), cook_min: num(o.cook_min), total_min: num(o.total_min),
  };
}

/**
 * Title, times and servings for a recipe read from its photo: the export's always win.
 * The title is never the model's (a photo often has none, and the model would make one
 * up). Times are one set: the photo's are used only when the export has no time at all,
 * so a read time never mixes with (or quietly replaces) the export's.
 */
export function keepExportFacts(orig: CrumbRecipe['recipe'], read: Draft): Draft {
  const e = exportFacts(orig);
  const hasTime = e.prep_min !== null || e.cook_min !== null || e.total_min !== null;
  const hasYield = e.servings !== null || e.yield_text !== null;
  return {
    ...read,
    title: e.title,
    servings: hasYield ? e.servings : read.servings ?? null,
    yield_text: hasYield ? e.yield_text : read.yield_text ?? null,
    prep_min: hasTime ? e.prep_min : read.prep_min ?? null,
    cook_min: hasTime ? e.cook_min : read.cook_min ?? null,
    total_min: hasTime ? e.total_min : read.total_min ?? null,
  };
}

/** The export's recipe with only its empty parts (and empty fields) filled from a read of the photo. Never overwrites. */
export function mergeMissing(orig: CrumbRecipe['recipe'], read: Draft): { draft: Draft; filled: Missing[] } {
  const filled: Missing[] = [];
  const o = orig as any;
  let ingredients: Ingredient[] = orig.ingredients, steps = orig.steps;
  if (!ingredients.length && read.ingredients.length) { ingredients = read.ingredients; filled.push('ingredients'); }
  if (!steps.length && read.steps.length) { steps = read.steps; filled.push('steps'); }
  const k = keepExportFacts(orig, read);
  const draft: Draft = {
    title: k.title, description: o.description ?? read.description ?? null, servings: k.servings,
    yield_text: k.yield_text, source_url: o.source_url ?? null, source_type: o.source_url ? 'url' : 'manual', image_url: null,
    tags: o.tags ?? [], prep_min: k.prep_min, cook_min: k.cook_min, total_min: k.total_min,
    ingredients, steps, notes: o.notes ?? null,
  };
  return { draft, filled };
}

export type PhotoRead =
  | { state: 'filled'; draft: Draft; filled: Missing[]; image: ImageKind }
  | { state: 'dish'; reason: string; image: ImageKind }
  | { state: 'failed'; reason: string; image: ImageKind | null };

export interface PhotoDeps {
  llm: RecipeLlm | null;
  /** Classify the picture (small jpeg, original base64); null = Claude is not set up. */
  classify: ((jpegBase64: string, original: string) => Promise<unknown>) | null;
  budget: () => boolean;
  /** Optional result cache (by picture), so a retry or a second pass costs nothing. */
  cache?: { get: (k: string) => unknown | null; put: (k: string, v: unknown) => void };
}

/**
 * A recipe with no ingredients and/or no steps, read from its picture: classify it,
 * and only a picture of recipe text is read (vision). Missing parts are filled; text
 * that exists is kept. A dish photo is "dish" (the caller flags it), a model or
 * budget failure is "failed" with the reason (the caller keeps a draft with Retry).
 */
export async function readPhotoRecipe(photoB64: string, orig: CrumbRecipe['recipe'], deps: PhotoDeps): Promise<PhotoRead> {
  if (!deps.llm || !deps.classify) return { state: 'failed', reason: 'Claude is not set up (ANTHROPIC_API_KEY), so the picture cannot be read.', image: null };
  let image: ImageKind;
  try {
    if (!deps.budget()) throw new KitchenError(429, "Today's Claude token budget for Kitchen is used up.");
    image = imageKindOf(await deps.classify(await smallJpeg(photoB64), photoB64));
  } catch (e) { return { state: 'failed', reason: `Could not look at the picture: ${reasonOf(e)}`, image: null }; }
  if (image.type !== 'recipe_text') return { state: 'dish', reason: `${image.unsure ? image.note : 'The picture is a photo of the dish, with no recipe text to read.'}`, image };
  try {
    const ck = `vis:v1:${createHash('sha256').update(photoB64).digest('hex')}`;
    let draft = deps.cache?.get(ck) as Draft | null | undefined;
    if (!draft) {
      if (!deps.budget()) throw new KitchenError(429, "Today's Claude token budget for Kitchen is used up.");
      draft = (await importFromPhoto(Buffer.from(photoB64, 'base64'), { llm: deps.llm })).draft;
      deps.cache?.put(ck, draft);
    }
    const m = mergeMissing(orig, draft);
    if (!m.filled.length) return { state: 'failed', reason: `Claude read the picture but found no ${[!orig.ingredients.length ? 'ingredients' : '', !orig.steps.length ? 'steps' : ''].filter(Boolean).join(' or ')} in it.`, image };
    return { state: 'filled', draft: m.draft, filled: m.filled, image };
  } catch (e) { return { state: 'failed', reason: `Could not read the recipe from the picture: ${reasonOf(e)}`, image }; }
}

export class RebuildFailed extends Error {
  constructor(public attempts: Array<{ via: string; error: string }>, public image: ImageKind | null = null) { super(attempts.map((a) => `${a.via}: ${a.error}`).join('; ')); }
}

export interface Counts { ingredients: number; steps: number; prep_min: number | null; cook_min: number | null; total_min: number | null; servings: number | null }
export const countsOf = (r: { ingredients: unknown[]; steps: unknown[]; prep_min?: unknown; cook_min?: unknown; total_min?: unknown; servings?: unknown }): Counts => ({
  ingredients: r.ingredients.length, steps: r.steps.length,
  prep_min: (r.prep_min as number) ?? null, cook_min: (r.cook_min as number) ?? null, total_min: (r.total_min as number) ?? null, servings: (r.servings as number) ?? null,
});

const words = (t: string) => new Set(t.toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2));

/** Flags for the side-by-side view, and whether the counts "look sane" (for accept-all). */
export function compareDrafts(orig: CrumbRecipe['recipe'], rebuilt: Draft, via: string): { flags: string[]; sane: boolean; original: Counts; rebuilt: Counts } {
  const a = countsOf(orig as any), b = countsOf(rebuilt);
  const flags: string[] = [];
  let sane = true;
  const tol = (n: number) => Math.max(2, Math.round(n * (via === 'claude-cleanup' ? 0.1 : 0.3)));
  if (a.ingredients !== b.ingredients) { flags.push(`ingredients ${a.ingredients} → ${b.ingredients}`); if (Math.abs(a.ingredients - b.ingredients) > tol(a.ingredients) || b.ingredients === 0) sane = false; }
  if (via === 'claude-cleanup' && a.ingredients !== b.ingredients && Math.abs(a.ingredients - b.ingredients) > 1) sane = false;
  if (a.steps !== b.steps) {
    flags.push(`steps ${a.steps} → ${b.steps}`);
    if (b.steps === 0 || (a.steps > 0 && (b.steps < a.steps / 2 || b.steps > a.steps * 2.5 + 2))) sane = false;
  }
  const t = (x: Counts) => x.total_min ?? ((x.prep_min ?? 0) + (x.cook_min ?? 0) || null);
  const ta = t(a), tb = t(b);
  if (ta !== tb && !(ta === null || tb === null)) { flags.push(`time ${ta} → ${tb} min`); if (tb > ta * 2 || tb < ta / 2) sane = false; }
  else if (ta === null && tb !== null) flags.push(`time added: ${tb} min`);
  else if (ta !== null && tb === null) flags.push(`time ${ta} → none`);
  if (a.servings !== b.servings) flags.push(`servings ${a.servings ?? '—'} → ${b.servings ?? '—'}`);
  const wa = words(orig.title), wb = words(rebuilt.title);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  if (orig.title.trim().toLowerCase() !== rebuilt.title.trim().toLowerCase()) { flags.push(`title “${rebuilt.title}”`); if (shared === 0 && wa.size && wb.size) sane = false; }
  return { flags, sane, original: a, rebuilt: b };
}
