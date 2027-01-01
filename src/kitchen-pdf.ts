/*
 * One recipe as a PDF to text to somebody (docs/kitchen.md "Sharing a recipe").
 * US Letter, dark on white. Drawn with @napi-rs/canvas (Skia's PDF backend,
 * already here for Library previews), so the text stays text and the font is
 * embedded. Only what the recipe says goes in: no names, tags or casa URLs.
 */
import { PDFDocument, GlobalFonts, createCanvas, loadImage, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import type { Ingredient, ShownLine } from './kitchen.js';
import { NEEDS_PREFIX } from './kitchen-crouton.js';

export interface PdfRecipe {
  title: string; servings: number | null; yield_text: string | null; source_url: string | null; notes: string | null;
  prep_min: number | null; cook_min: number | null; total_min: number | null;
  ingredients: Array<Ingredient & { shown: ShownLine }>; steps: Array<{ text: string; grp: string | null }>;
}
/** What the PDF had to do without: the page says so before it is sent. */
export type LeftOut = 'photo' | 'characters';

/* ------------------------------------------------------------------ font */

// Noto Sans (OFL, src/fonts/NotoSans-OFL.txt), read beside dist/ like src/geo. The container has no system fonts.
const FAMILY = 'CasaRecipe';
let glyphs: ((cp: number) => boolean) | null = null;
function fonts(): (cp: number) => boolean {
  if (glyphs) return glyphs;
  const file = (w: string) => readFileSync(fileURLToPath(new URL(`../src/fonts/NotoSans-${w}.ttf`, import.meta.url)));
  const regular = file('Regular');
  if (!GlobalFonts.register(regular, FAMILY) || !GlobalFonts.register(file('Bold'), FAMILY)) throw new Error('The recipe font could not be loaded.');
  return (glyphs = coverage(regular));
}

/** Which characters a TrueType file can draw (its format 4 cmap). */
function coverage(b: Buffer): (cp: number) => boolean {
  const seen = new Set<number>();
  for (let t = 0; t < b.readUInt16BE(4); t++) {
    const rec = 12 + t * 16;
    if (b.toString('latin1', rec, rec + 4) !== 'cmap') continue;
    const cmap = b.readUInt32BE(rec + 8);
    for (let i = 0; i < b.readUInt16BE(cmap + 2); i++) {
      const s = cmap + b.readUInt32BE(cmap + 4 + i * 8 + 4);
      if (b.readUInt16BE(s) !== 4) continue;
      const segs = b.readUInt16BE(s + 6) / 2;
      for (let n = 0; n < segs; n++) {
        const end = b.readUInt16BE(s + 14 + n * 2), start = b.readUInt16BE(s + 16 + segs * 2 + n * 2);
        for (let c = start; c <= end && c < 0xffff; c++) seen.add(c);
      }
    }
  }
  return (cp) => seen.has(cp);
}

const SWAP: Record<string, string> = { '→': '->', '←': '<-', '≤': '<=', '≥': '>=', '≈': '~', '\t': ' ', '\u00a0': ' ', '\u202f': ' ', '\u2009': ' ' };

/** Text the font can draw. Emoji go quietly; any other character it lacks goes too, and `lost` is told. */
export function printable(s: string, lost: () => void = () => {}): string {
  const has = fonts();
  const out = [...s.normalize('NFC')].map((c) => {
    if (SWAP[c]) return SWAP[c];
    if (c === '\n') return c;
    if (/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{C}\ufe0e\ufe0f\u20e3✓✔☐☑★☆]/u.test(c) && !/[©®™]/.test(c)) return '';
    if (has(c.codePointAt(0)!)) return c;
    lost();
    return '';
  }).join('');
  return out.replace(/ {2,}/g, ' ').trim();
}

/* ------------------------------------------------------------------ words */

const GLYPH: Array<[number, string]> = [[0, ''], [1 / 8, '⅛'], [1 / 4, '¼'], [1 / 3, '⅓'], [3 / 8, '⅜'], [1 / 2, '½'], [5 / 8, '⅝'], [2 / 3, '⅔'], [3 / 4, '¾'], [7 / 8, '⅞'], [1, '']];
function num(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '';
  const whole = Math.floor(n + 1e-9), hit = GLYPH.find(([v]) => Math.abs(n - whole - v) < 0.02);
  if (!hit) return String(Math.round(n * 100) / 100);
  const w = hit[0] === 1 ? whole + 1 : whole;
  return !hit[1] ? String(w) : w ? `${w} ${hit[1]}` : hit[1];
}
const ABBR = new Set(['ml', 'cl', 'dl', 'l', 'tsp', 'tbsp', 'fl oz', 'pt', 'qt', 'gal', 'mg', 'g', 'kg', 'oz', 'lb', 'cm']);
const PLURAL: Record<string, string> = { pinch: 'pinches', dash: 'dashes', bunch: 'bunches', inch: 'inches', handful: 'handfuls' };
/** "2 ½ cups": the same words as the page (amount() in web/assets/kitchen-view.js; a test compares the two). */
export function amountText(qty: number | null, qtyMax: number | null, unit: string | null): string {
  const q = num(qty), qm = qtyMax ? num(qtyMax) : '';
  const n = q && qm ? `${q}–${qm}` : q;
  if (!unit || unit === 'piece') return n;
  const u = (qtyMax ?? qty ?? 0) <= 1 || ABBR.has(unit) ? unit : (PLURAL[unit] ?? `${unit}s`);
  return n ? `${n} ${u}` : u;
}
const mins = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);

/** The source as a link for somebody else: no login, no tracking or "shared by" ids; null for anything not on the public web. */
export function publicSource(raw: string | null): string | null {
  let u: URL;
  try { u = new URL(raw ?? ''); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!/^https?:$/.test(u.protocol) || !h.includes('.') || /^[\d.]+$/.test(h) || h.startsWith('[')) return null;
  if (/(^|\.)(devswartz\.com|local|lan|home|internal|arpa|localhost|ts\.net)$/.test(h)) return null;
  u.username = ''; u.password = ''; u.port = ''; u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_.*|fbclid|gclid|igsh|igshid|mibextid|si|rdid|share_url|mc_[ce]id|_ga)$/i.test(k)) u.searchParams.delete(k);
  return u.href;
}

/** "Chicken Casserole.pdf": safe on every phone and PC. */
export function pdfName(title: string): string {
  const t = title.normalize('NFC').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/[\p{Extended_Pictographic}\ufe0f]/gu, '')
    .replace(/["<>|*?]/g, '').replace(/\s*[/\\:]\s*/g, '-').replace(/\s+/g, ' ');
  return `${[...t].slice(0, 80).join('').replace(/^[\s.-]+|[\s.-]+$/g, '') || 'Recipe'}.pdf`;
}

/* ----------------------------------------------------------------- layout */

const W = 612, H = 792, M = 50, BOTTOM = H - 54, INK = '#111', SOFT = '#444';
type Ctx = SKRSContext2D;
interface Run { text: string; bold?: boolean }
interface Line { parts: Array<Run & { x: number }> }
/** Kept whole unless it is taller than half a page. `head`: stays with what follows. */
interface Block { lines: Line[]; size: number; lead: number; gap: number; label?: string; head?: boolean; indent: number; color?: string; link?: string }
type Draw = (c: Ctx) => void;

const SPACING = '0.01px'; // any spacing turns ligatures off, so "flour" can be searched and copied
const pen = createCanvas(1, 1).getContext('2d');
const font = (size: number, bold?: boolean) => `${bold ? 'bold' : 'normal'} ${size}px ${FAMILY}`;
function width(text: string, size: number, bold?: boolean): number {
  pen.font = font(size, bold); pen.letterSpacing = SPACING;
  return pen.measureText(text).width;
}

/** Word wrap of bold and plain runs (a no-break space does not break); a word wider than the line (a long link) is cut. */
function wrap(runs: Run[], size: number, max: number): Line[] {
  const lines: Line[] = [];
  let parts: Line['parts'] = [], x = 0;
  const end = () => { lines.push({ parts }); parts = []; x = 0; };
  for (const r of runs) {
    for (let word of r.text.match(/[ \n]+|[^ \n]+/g) ?? []) {
      if (/^[ \n]/.test(word)) { if (x) x += width(' ', size, r.bold); continue; }
      if (x && x + width(word, size, r.bold) > max) end();
      while (width(word, size, r.bold) > max) {
        let n = [...word].length - 1;
        while (n > 1 && width([...word].slice(0, n).join(''), size, r.bold) > max) n--;
        parts.push({ text: [...word].slice(0, n).join(''), bold: r.bold, x }); end();
        word = [...word].slice(n).join('');
      }
      const last = parts.at(-1), w = width(word, size, r.bold);
      // One string per run, so copying the text out of the PDF gives words and spaces.
      if (last && !last.bold === !r.bold && Math.abs(last.x + width(`${last.text} `, size, r.bold) - x) < 0.5) { last.text += ` ${word}`; x = last.x + width(last.text, size, r.bold); } else { parts.push({ text: word, bold: r.bold, x }); x += w; }
    }
  }
  if (parts.length) end();
  return lines;
}

const tall = (b: Block) => b.lines.length * b.lead + b.gap;
const drawBlock = (b: Block, x: number, y: number, lines = b.lines, label = b.label): Draw => (c) => {
  c.fillStyle = b.color ?? INK; c.letterSpacing = SPACING;
  const base = (i: number) => y + i * b.lead + b.size;
  if (label) { c.font = font(b.size, true); c.fillText(label, x, base(0)); }
  lines.forEach((l, i) => {
    for (const p of l.parts) { c.font = font(b.size, p.bold); c.fillText(p.text.replace(/\u00a0/g, ' '), x + b.indent + p.x, base(i)); }
    const z = l.parts.at(-1);
    if (b.link && z) c.annotateLinkUrl(x + b.indent, y + i * b.lead, x + b.indent + z.x + width(z.text, b.size, z.bold), y + (i + 1) * b.lead, b.link);
  });
};

/** How many of `blocks` (from `from`) fit in height `h`; a heading is never left last. */
function fit(blocks: Block[], from: number, h: number): number {
  let n = from, used = 0;
  while (n < blocks.length && used + tall(blocks[n]!) - blocks[n]!.gap <= h) used += tall(blocks[n++]!);
  if (n < blocks.length) while (n > from && blocks[n - 1]!.head) n--;
  return n;
}

function layout(r: PdfRecipe, photo: { w: number; h: number; image: Image } | null, k: number): Draw[][] {
  const pages: Draw[][] = [[]];
  let y = M;
  const put = (d: Draw) => pages.at(-1)!.push(d);
  const rule = (at: number) => put((c) => { c.fillStyle = '#999'; c.fillRect(M, at, W - 2 * M, 0.75); });
  const head = (t: string, size: number, max: number, gap = 4): Block => ({ lines: wrap([{ text: t, bold: true }], size, max), size, lead: size * 1.3, gap, head: true, indent: 0 });
  const turn = () => {
    pages.push([]); y = M;
    const t = head(r.title, 10, W - 2 * M);
    const first = t.lines[0]; // one line is enough to know whose page this is
    if (first) put(drawBlock({ ...t, color: SOFT }, M, y, [first]));
    y += 15; rule(y); y += 12;
  };
  const body = 11.5 * k, lead = body * 1.42, full = W - 2 * M;

  /* Title, servings and times, with the photo at the right. */
  const side = photo ? photo.w + 18 : 0;
  const title = head(r.title, 23 * k, full - side, 6);
  put(drawBlock(title, M, y)); y += tall(title);
  const facts = [r.servings ? `Serves ${num(r.servings)}` : '', r.yield_text && !/^\s*(serves|servings:?)?\s*\d+\s*(servings?|people)?\s*$/i.test(r.yield_text) ? `Makes ${r.yield_text.replace(/^(makes|yields?):?\s+/i, '')}` : '',
    r.prep_min ? `Prep ${mins(r.prep_min)}` : '', r.cook_min ? `Cook ${mins(r.cook_min)}` : '', r.total_min ? `Total ${mins(r.total_min)}` : ''].filter(Boolean);
  if (facts.length) {
    const b: Block = { lines: wrap([{ text: facts.map((f) => f.replace(/ /g, '\u00a0')).join('\u00a0· ') }], body, full - side), size: body, lead, gap: 4, indent: 0, color: SOFT };
    put(drawBlock(b, M, y)); y += tall(b);
  }
  if (photo) { put((c) => c.drawImage(photo.image, W - M - photo.w, M, photo.w, photo.h)); y = Math.max(y, M + photo.h + 6); }
  y += 4; rule(y); y += 12 * k;

  const section = (name: string, next: number) => {
    const b = head(name, 14 * k, full, 5 * k);
    if (y + tall(b) + next > BOTTOM) turn();
    put(drawBlock(b, M, y)); y += tall(b);
  };
  /** What must fit under a section's name: its first row, with that row's own heading. */
  const start = (b: Block[]) => Math.min(tall(b[0]!) + (b[0]!.head && b[1] ? tall(b[1]) : 0), 120);
  /** Groups as headings between the rows. */
  const grouped = <T extends { grp?: string | null }>(list: T[], max: number, row: (x: T, n: number) => Block): Block[] => {
    const out: Block[] = [];
    let grp: string | null = null;
    list.forEach((x, n) => {
      if ((x.grp || null) !== grp) {
        grp = x.grp || null;
        const above = out.at(-1);
        if (above) above.gap += 5 * k;
        if (grp) out.push({ ...head(grp, body, max, 2 * k), lead });
      }
      out.push(row(x, n));
    });
    return out;
  };

  if (r.ingredients.length) {
    /* Two balanced columns (one for a short list); a row is never split. */
    const cols = r.ingredients.length > 5 ? 2 : 1, gutter = 24, cw = (full - gutter * (cols - 1)) / cols;
    const rows = grouped(r.ingredients, cw, (i) => ({
      lines: wrap(i.shown.name
        ? [{ text: `${amountText(i.qty, i.qty_max, i.shown.unit)} ` }, { text: `${i.shown.name}${i.shown.note ? ',' : ''}`, bold: true }, { text: ` ${i.shown.note ?? ''}` }]
        : [{ text: `${amountText(i.qty, i.qty_max, i.shown.unit)} ${i.shown.note}` }], body, cw - 12),
      size: body, lead: body * 1.34, gap: 3.5 * k, label: '•', indent: 12 }));
    section('Ingredients', Math.min(90, rows.reduce((a, b) => a + tall(b), 0) / cols));
    let at = 0;
    while (at < rows.length) {
      const room = BOTTOM - y;
      const split = (h: number) => { const cuts = [at]; for (let c = 0; c < cols; c++) cuts.push(fit(rows, cuts[c]!, h)); return cuts; };
      let h = Math.max(room, 1);
      if (split(h)[cols] === rows.length) for (let t = lead; t < room; t += 3) if (split(t)[cols] === rows.length) { h = t; break; }
      let cuts = split(h);
      if (cuts[cols] === at) { // nothing fits here: a new page, or (a row taller than a page) as it is
        if (y > M + 30) { turn(); continue; }
        cuts = [at, at + 1, at + 1].slice(0, cols + 1);
      }
      let low = y;
      for (let c = 0; c < cols; c++) {
        let cy = y;
        for (const b of rows.slice(cuts[c], cuts[c + 1])) { put(drawBlock(b, M + c * (cw + gutter), cy)); cy += tall(b); }
        low = Math.max(low, cy);
      }
      y = low; at = cuts[cols]!;
      if (at < rows.length) turn();
    }
    y += 9 * k;
  }

  /** Blocks down the page; one taller than half a page may split, at least three lines each side. */
  const flow = (blocks: Block[]) => blocks.forEach((b, i) => {
    const next = blocks[i + 1], follow = b.head && next ? Math.min(tall(next), next.lead * 3) : 0;
    let lines = b.lines, label = b.label;
    if (y + lines.length * b.lead + follow > BOTTOM) {
      if (lines.length * b.lead <= (BOTTOM - M) / 2) turn();
      else while (y + lines.length * b.lead > BOTTOM) {
        const n = Math.min(Math.floor((BOTTOM - y) / b.lead), lines.length - 3);
        if (n >= 3) { put(drawBlock(b, M, y, lines.slice(0, n), label)); lines = lines.slice(n); label = undefined; }
        turn();
      }
    }
    put(drawBlock(b, M, y, lines, label)); y += lines.length * b.lead + b.gap;
  });
  const text = (t: string, indent = 0): Line[] => t.split('\n').filter((p) => p.trim()).flatMap((p) => wrap([{ text: p }], body, full - indent));

  if (r.steps.length) {
    const indent = r.steps.length > 99 ? 32 : 24;
    const rows = grouped(r.steps, full, (s, n) => ({ lines: text(s.text, indent), size: body, lead, gap: 6 * k, label: `${n + 1}.`, indent }));
    section('Steps', start(rows));
    flow(rows); y += 4 * k;
  }
  if (r.notes) {
    const rows = r.notes.split('\n').filter((p) => p.trim()).map((p): Block => ({ lines: text(p), size: body, lead, gap: 4 * k, indent: 0 }));
    section('Notes', start(rows));
    flow(rows); y += 4 * k;
  }
  if (r.source_url) {
    const shown = r.source_url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
    flow([{ lines: wrap([{ text: `From ${shown}` }], 9.5, full), size: 9.5, lead: 13, gap: 0, indent: 0, color: SOFT, link: r.source_url }]);
  }
  if (pages.length > 1) pages.forEach((p, i) => p.push((c) => {
    const t = `${i + 1} of ${pages.length}`;
    c.fillStyle = SOFT; c.font = font(9); c.fillText(t, (W - width(t, 9)) / 2, H - 30);
  }));
  return pages;
}

/** The PDF of `recipe`, scaled to `servings` when given. `photo`: the file's bytes, null for none, an Error when it could not be read. */
export async function recipePdf(recipe: PdfRecipe, opts: { servings?: number | null; photo?: Buffer | Error | null } = {}): Promise<{ pdf: Buffer; name: string; pages: number; leftOut: LeftOut[] }> {
  const leftOut = new Set<LeftOut>();
  const say = (s: string | null | undefined) => printable(s ?? '', () => leftOut.add('characters'));
  const want = recipe.servings && opts.servings ? opts.servings : recipe.servings;
  const factor = recipe.servings && want ? want / recipe.servings : 1;
  const r: PdfRecipe = {
    ...recipe, servings: want, title: say(recipe.title) || 'Recipe',
    // "24 cookies" is only true of the recipe as written.
    yield_text: factor === 1 ? say(recipe.yield_text) : null,
    source_url: publicSource(recipe.source_url),
    notes: say(recipe.notes?.startsWith(NEEDS_PREFIX) ? recipe.notes.replace(/^.*\n*/, '') : recipe.notes),
    ingredients: recipe.ingredients.map((i) => ({ ...i, qty: i.qty === null ? null : i.qty * factor, qty_max: i.qty_max === null ? null : i.qty_max * factor, shown: { unit: i.shown.unit, name: i.shown.name && say(i.shown.name), note: say(i.shown.note) }, grp: say(i.grp) })),
    steps: recipe.steps.map((s) => ({ text: say(s.text), grp: say(s.grp) })).filter((s) => s.text),
  };
  let photo = null;
  if (opts.photo instanceof Error) leftOut.add('photo');
  else if (opts.photo) {
    try {
      // Re-encoded at print size: drops EXIF (a phone photo's GPS), odd formats and transparency.
      const jpg = await sharp(opts.photo).rotate().resize({ width: 800, height: 620, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).toColourspace('srgb').jpeg({ quality: 84 }).toBuffer();
      const image = await loadImage(jpg);
      const s = Math.min(190 / image.width, 148 / image.height);
      photo = { image, w: image.width * s, h: image.height * s };
    } catch { leftOut.add('photo'); }
  }
  fonts();
  // A little smaller if that saves the second page; otherwise full size over as many as it takes.
  let pages = layout(r, photo, 1);
  for (const k of [0.94, 0.88]) {
    if (pages.length === 1) break;
    const p = layout(r, photo, k);
    if (p.length === 1) pages = p;
  }
  const doc = new PDFDocument({ title: r.title, producer: 'Recipe', encodingQuality: 84 });
  for (const p of pages) {
    const c = doc.beginPage(W, H) as unknown as Ctx; // the package types it as the DOM's context
    for (const d of p) d(c);
    doc.endPage();
  }
  return { pdf: doc.close(), name: pdfName(recipe.title), pages: pages.length, leftOut: [...leftOut] };
}
