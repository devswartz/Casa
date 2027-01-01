/**
 * The Kitchen: the household's recipes, shopping list and week plan. One
 * SHARED set for everybody who can open it (Devon and Vida, 2026-12-16): the
 * only per-person things are "added by" stamps and each person's favourites.
 * Design: docs/kitchen.md. Routes: src/kitchen-routes.ts. Import (JSON-LD,
 * Claude): src/kitchen-import.ts.
 *
 * The pure logic (ingredient parsing, units, scaling, list merging, aisle
 * guessing, JSON-LD/HTML reading) is exported for tests; the Kitchen class
 * owns the `kitchen_*` tables in casa.db.
 */
import Database from 'better-sqlite3';
import { mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { goodsLine, itemFirst, joinNotes, nameKey, plainLine, plainName, sizeFirst } from './kitchen-names.js';

export { joinNotes, nameKey, plainLine, plainName };

export class KitchenError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/* ------------------------------------------------------------------ units */

type Dim = 'volume' | 'mass' | 'length' | 'count' | 'self';
interface UnitDef { dim: Dim; base: number }

/** Canonical unit codes (larder's units.py). Factor is to the dimension's base (ml, g, cm). */
const TSP = 4.92892159375;
export const UNITS: Record<string, UnitDef> = {
  ml: { dim: 'volume', base: 1 }, cl: { dim: 'volume', base: 10 }, dl: { dim: 'volume', base: 100 },
  // US measures as exact multiples of the teaspoon, so 3 tsp is exactly 1 tbsp.
  l: { dim: 'volume', base: 1000 }, tsp: { dim: 'volume', base: TSP }, tbsp: { dim: 'volume', base: 3 * TSP },
  'fl oz': { dim: 'volume', base: 6 * TSP }, cup: { dim: 'volume', base: 48 * TSP }, pt: { dim: 'volume', base: 96 * TSP },
  qt: { dim: 'volume', base: 192 * TSP }, gal: { dim: 'volume', base: 768 * TSP },
  mg: { dim: 'mass', base: 0.001 }, g: { dim: 'mass', base: 1 }, kg: { dim: 'mass', base: 1000 },
  oz: { dim: 'mass', base: 28.3495 }, lb: { dim: 'mass', base: 453.592 },
  cm: { dim: 'length', base: 1 }, inch: { dim: 'length', base: 2.54 },
  piece: { dim: 'count', base: 1 },
};
const SELF_UNITS = ['can', 'clove', 'stick', 'sheet', 'pinch', 'dash', 'bunch', 'package', 'slice', 'sprig', 'drop', 'jar', 'handful', 'head', 'stalk'];
for (const u of SELF_UNITS) UNITS[u] = { dim: 'self', base: 1 };

const ALIASES: Record<string, string> = {
  milliliter: 'ml', millilitre: 'ml', milliliters: 'ml', millilitres: 'ml', mls: 'ml',
  centiliter: 'cl', centilitre: 'cl', deciliter: 'dl', decilitre: 'dl',
  liter: 'l', litre: 'l', liters: 'l', litres: 'l', ltr: 'l',
  teaspoon: 'tsp', teaspoons: 'tsp', tsps: 'tsp', 'tsp.': 'tsp',
  tablespoon: 'tbsp', tablespoons: 'tbsp', tbs: 'tbsp', tbl: 'tbsp', tbsps: 'tbsp', tblsp: 'tbsp', 'tbsp.': 'tbsp',
  'fl. oz': 'fl oz', 'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz', floz: 'fl oz',
  c: 'cup', cups: 'cup', pint: 'pt', pints: 'pt', quart: 'qt', quarts: 'qt', gallon: 'gal', gallons: 'gal',
  milligram: 'mg', milligrams: 'mg', gram: 'g', grams: 'g', gr: 'g', gm: 'g', gms: 'g',
  kilogram: 'kg', kilograms: 'kg', kilo: 'kg', kilos: 'kg', kgs: 'kg',
  ounce: 'oz', ounces: 'oz', 'oz.': 'oz', pound: 'lb', pounds: 'lb', lbs: 'lb', 'lb.': 'lb',
  centimeter: 'cm', centimetre: 'cm', centimeters: 'cm', centimetres: 'cm', inches: 'inch', in: 'inch',
  each: 'piece', ea: 'piece', ct: 'piece', pc: 'piece', pcs: 'piece', pieces: 'piece',
  cans: 'can', tin: 'can', tins: 'can', cloves: 'clove', sticks: 'stick', sheets: 'sheet',
  pinches: 'pinch', dashes: 'dash', bunches: 'bunch', packages: 'package', pkg: 'package', packet: 'package', packets: 'package', pack: 'package', packs: 'package',
  slices: 'slice', sprigs: 'sprig', drops: 'drop', jars: 'jar', handfuls: 'handful', heads: 'head', stalks: 'stalk',
};

/** A unit word to its canonical code, or null when it is not a unit. `T` is tbsp and `t` tsp (case matters only there). */
export function normalizeUnit(word: string | null | undefined): string | null {
  if (!word) return null;
  const w = word.trim();
  if (w === 'T' || w === 'Tb' || w === 'Tbsp' || w === 'TB') return 'tbsp';
  if (w === 't') return 'tsp';
  const k = w.toLowerCase().replace(/\s+/g, ' ');
  if (UNITS[k]) return k;
  if (ALIASES[k]) return ALIASES[k]!;
  const noDot = k.replace(/\.$/, '');
  if (UNITS[noDot]) return noDot;
  return ALIASES[noDot] ?? null;
}

/** Convert `qty` from one unit to another of the same dimension; null when they are not compatible. */
export function convert(qty: number, from: string | null, to: string | null): number | null {
  const f = from ?? 'piece';
  const t = to ?? 'piece';
  if (f === t) return qty;
  const a = UNITS[f]; const b = UNITS[t];
  if (!a || !b || a.dim !== b.dim || a.dim === 'self') return null;
  return (qty * a.base) / b.base;
}

/* ------------------------------------------------------- ingredient lines */

const UNICODE_FRACTIONS: Record<string, string> = {
  '½': '1/2', '⅓': '1/3', '⅔': '2/3', '¼': '1/4', '¾': '3/4', '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5',
  '⅙': '1/6', '⅚': '5/6', '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8',
};

// A leading-dot decimal (".5 cup") counts too.
const NUM = String.raw`(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:[.,]\d+)?|\.\d+)`;
const QTY_RE = new RegExp(String.raw`^(${NUM})(?:\s*(?:-|–|—|to|or)\s*(${NUM}))?\s*`, 'i');

function parseNum(s: string): number {
  const t = s.trim().replace(',', '.');
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(t);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const frac = /^(\d+)\/(\d+)$/.exec(t);
  if (frac) return Number(frac[2]) === 0 ? NaN : Number(frac[1]) / Number(frac[2]);
  return Number(t);
}

export interface Ingredient {
  raw: string; qty: number | null; qty_max: number | null; unit: string | null;
  name: string; note: string | null; grp?: string | null;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Index of the ")" closing the "(" at `open`, or -1 when it is never closed. */
function matchingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Words that only describe an ingredient (size, state, cut), never name it. */
const DESCRIPTORS = new Set([
  'large', 'small', 'medium', 'big', 'jumbo', 'extra', 'ripe', 'fresh', 'firm', 'whole', 'raw', 'cooked', 'hot', 'cold', 'warm',
  'frozen', 'thawed', 'dried', 'dry', 'unsalted', 'salted', 'mild', 'lean', 'thick', 'thin', 'organic', 'softened', 'peeled',
  'seedless', 'boneless', 'skinless', 'virgin', 'heaping', 'heaped', 'level', 'scant', 'packed', 'loosely', 'firmly', 'good', 'quality',
  'young', 'baby', 'room', 'temperature', 'very', 'nice',
]);
const isDescriptorsOnly = (s: string) => {
  const w = s.toLowerCase().split(/[\s-]+/).filter(Boolean);
  return w.length > 0 && w.every((x) => DESCRIPTORS.has(x));
};

/** "1½" → "1 1/2"; a list bullet goes. */
const plainDigits = (s: string) => s
  .replace(/(\d)\s*([½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞])/g, (_m, d, f) => `${d} ${UNICODE_FRACTIONS[f]}`)
  .replace(/[½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/g, (f) => UNICODE_FRACTIONS[f]!)
  .replace(/⁄/g, '/')
  .replace(/^[-•*▢□]\s*/, '');

/**
 * A line of the SHOPPING LIST: as a recipe line, but a measure that says which
 * one to buy stays in the name ("2 boxes 13 gallon trash bags" → 2 box of
 * "13 gallon trash bags"; docs/kitchen.md "Goods sold by a size").
 */
export function parseListLine(line: string): Ingredient {
  const raw = String(line ?? '').replace(/\s+/g, ' ').trim();
  const g = goodsLine(plainDigits(raw));
  if (!g) return parseIngredientLine(line);
  const qty = g.qty === null ? null : round3(parseNum(g.qty));
  const max = g.qtyMax === null ? null : round3(parseNum(g.qtyMax));
  const unit = g.unit && (normalizeUnit(g.unit) ?? (g.unit.toLowerCase() === 'pk' ? 'package' : g.unit.toLowerCase().replace(/(?<=x)es$|s$/, '')));
  return { raw, qty, qty_max: max !== null && qty !== null && max > qty ? max : null, unit: unit === 'count' ? 'piece' : unit, name: g.name, note: g.notes.join(', ') || null };
}

/** A line without its leading amount (the number only). */
const parseLead = (s: string) => { const t = plainDigits(s); return t.replace(QTY_RE, ''); };

/** A line stored before the parser could read it ("boneless", from "1 lb boneless, skinless chicken breasts") is read again. */
function readable<T extends Ingredient>(i: T): T {
  if (!isDescriptorsOnly(i.name)) return i;
  const { name, note } = parseIngredientLine(i.raw);
  return { ...i, name, note };
}

/** "1 1/2 cups flour, sifted" → {qty 1.5, unit cup, name flour, note sifted}. Never throws; an unparseable line is all name. */
export function parseIngredientLine(line: string): Ingredient {
  const raw = String(line ?? '').replace(/\s+/g, ' ').trim();
  let s = plainDigits(raw);
  let qty: number | null = null; let qtyMax: number | null = null;
  const m = QTY_RE.exec(s);
  if (m) {
    const a = parseNum(m[1]!);
    if (Number.isFinite(a)) {
      qty = round3(a);
      if (m[2]) { const b = parseNum(m[2]); if (Number.isFinite(b) && b > a) qtyMax = round3(b); }
      s = s.slice(m[0].length);
    }
  } else {
    const art = /^(a|an|one)\s+(?=\S)/i.exec(s);
    if (art) {
      const after = s.slice(art[0].length);
      const w = /^([A-Za-z.]+)/.exec(after)?.[1];
      if (w && normalizeUnit(w)) { qty = 1; s = after; }
    }
  }
  const notes: string[] = [];
  // "(14 oz)" or "(400 g)" asides right after the number: kept as a note.
  if (s.startsWith('(')) {
    const close = matchingParen(s, 0);
    if (close > 0) { notes.push(s.slice(1, close).trim()); s = s.slice(close + 1).trimStart(); }
  }
  let unit: string | null = null;
  if (qty !== null || /^[A-Za-z]/.test(s)) {
    const two = /^([A-Za-z.]+\s+[A-Za-z.]+)\b\.?\s*/.exec(s);
    const one = /^([A-Za-z]+\.?)(?=\s|$|,)\s*/.exec(s);
    if (two && normalizeUnit(two[1]) === 'fl oz') { unit = 'fl oz'; s = s.slice(two[0].length); }
    else if (one && qty !== null) {
      const u = normalizeUnit(one[1]);
      // "1 can tomatoes" yes; "2 in" alone is not "2 inch" unless followed by more words.
      if (u && !(u === 'inch' && one[1]!.toLowerCase() === 'in' && !/\S/.test(s.slice(one[0].length)))) { unit = u; s = s.slice(one[0].length); }
    }
  }
  s = s.replace(/^of\s+/i, '');
  // Asides in the name, nested ones whole: "flour (all-purpose (plain) flour)". An unclosed "(" stays text.
  for (let guard = 0; guard < 5; guard++) {
    const open = s.indexOf('(');
    const close = open >= 0 ? matchingParen(s, open) : -1;
    if (close < 0) break;
    notes.push(s.slice(open + 1, close).trim());
    s = (s.slice(0, open) + ' ' + s.slice(close + 1)).replace(/\s+([,;])/g, '$1').trim();
  }
  // The name ends at the first comma, unless everything before it only describes
  // the thing ("2 large, ripe tomatoes", "1 lb boneless, skinless chicken").
  const parts = s.split(',').map((x) => x.trim());
  let name = parts.shift() ?? '';
  while (parts.length && isDescriptorsOnly(name) && parts[0]) name = `${name} ${parts.shift()}`;
  notes.push(...parts.filter(Boolean));
  name = name.replace(/\s+/g, ' ').trim();
  const taste = /\s+(to taste|as needed|for serving|optional)$/i.exec(name);
  if (taste && taste.index > 0) { notes.unshift(taste[1]!.toLowerCase()); name = name.slice(0, taste.index).trim(); }
  if (!name) { name = raw; qty = null; qtyMax = null; unit = null; notes.length = 0; }
  const sized = sizeFirst(name, notes.filter(Boolean));
  return { raw, qty, qty_max: qtyMax, unit, name: sized.name, note: sized.notes.join(', ') || null };
}

/** How a recipe line is shown after its amount: the item in bold and its details, or (`name` null) `note` as written. */
export interface ShownLine { unit: string | null; name: string | null; note: string | null }

/** Words of `raw` that `shown` does not say (units count as the same word however written; the leading amount is not looked at). */
export function lostWords(raw: string, shown: string): string[] {
  const list = (s: string) => (plainDigits(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z]+|\d+(?:[.,/]\d+)*/g) ?? [])
    .filter((w) => !/^(a|an|of)$/.test(w)).map((w) => normalizeUnit(w) ?? nameKey(w));
  const have = list(shown);
  return list(parseLead(raw)).filter((w) => { const at = have.indexOf(w); if (at >= 0) have.splice(at, 1); return at < 0; });
}

/**
 * A recipe line for reading, the item first: "1/2 cup finely chopped fresh parsley" → parsley; fresh, finely
 * chopped. Derived each time, never stored. A line that is not a sure split (alternatives, several things,
 * or any word that would get lost) comes back as written.
 */
export function shownLine(line: Ingredient): ShownLine {
  const i = readable(line);
  let note = i.note?.replace(/^[\s,;]+/, '') || null;
  // The parser puts a bracket before the comma parts; here they keep the recipe's order, so each still describes what it did.
  const from = note ? i.raw.indexOf(i.name) : -1;
  if (from >= 0) {
    const rest = i.raw.slice(from + i.name.length).replace(/\s*[()]\s*/g, ', ').replace(/\s+(?=[,;])/g, '').replace(/(\s*[,;]\s*){2,}/g, ', ').replace(/^[\s,;]+|[\s,;]+$/g, '');
    if (!lostWords(`x ${rest}`, `x ${note}`).length && !lostWords(`x ${note}`, `x ${rest}`).length) note = rest;
  }
  const s = itemFirst(i.name);
  // "chicken, tofu or prawns", "or breasts", "1 tsp each paprika & salt", or a list of things without amounts: more than one item.
  const several = /,[^,]*\bor (?!(more|as) )/i.test(i.raw.replace(/\([^)]*\)/g, '')) || /(^|, )(and )?or (?!(more|as) )|\beach\b/i.test(note ?? '') || (i.qty === null && (note?.split(',').length ?? 0) > 2);
  // "3 cloves garlic" counts cloves, unless the line has a unit already or no number to count with.
  const unitless = i.unit === null || i.unit === 'piece';
  const unitOk = s?.unit ? i.qty !== null && unitless : !(unitless && i.qty !== null && normalizeUnit(i.name.split(' ')[0]!.replace(/\.$/, '')));
  if (s && !several && unitOk) {
    const unit = s.unit ?? i.unit;
    const rest = [...s.details, note].filter(Boolean).join(', ') || null;
    if (!lostWords(i.raw, [unit, s.name, rest].join(' ')).length) return { unit, name: s.name, note: rest };
  }
  const at = Math.max(i.raw.indexOf(i.name), i.raw.indexOf(i.name.split(' ')[0]!));
  const tail = at < 0 ? '' : i.raw.slice(at);
  if (tail && !lostWords(i.raw, `${i.unit ?? ''} ${tail}`).length) return { unit: i.unit, name: null, note: tail };
  return { unit: null, name: null, note: i.qty === null ? i.raw : parseLead(i.raw) };
}

/** A recipe line as it goes on the shopping list. A pan's size is not an amount ("9-inch pie plate"), unless someone filled the fields in differently. */
function toBuy<T extends Ingredient>(line: T): T {
  const i = readable(line), was = parseIngredientLine(i.raw), l = parseListLine(i.raw);
  return l.name !== was.name && was.name === i.name && was.qty === i.qty && was.unit === i.unit ? { ...i, name: l.name, qty: l.qty, qty_max: l.qty_max, unit: l.unit } : i;
}

/** What a line is the same thing as: two lines are one thing when they share a key. The catalogue's `keysOf` adds its item (aliases). */
export type ItemKeys = (name: string, unit: string | null, itemId?: number | null) => string[];
/** No key for a line without a name ("(", "1/2"): two of those are not the same thing. */
export const plainKeys: ItemKeys = (name, unit) => [nameKey(plainLine({ name, unit }).name)].filter(Boolean);

/* ---------------------------------------------------------------- scaling */

export function scaleIngredients<T extends { qty: number | null; qty_max: number | null }>(list: T[], factor: number): T[] {
  if (!Number.isFinite(factor) || factor <= 0) return list;
  return list.map((i) => ({
    ...i,
    qty: i.qty === null ? null : round3(i.qty * factor),
    qty_max: i.qty_max === null ? null : round3(i.qty_max * factor),
  }));
}

/** 1.5 → "1 1/2", 0.333 → "1/3", 2.4 → "2.4". The web page has the same rule for display. */
export function formatQty(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '';
  const whole = Math.floor(n + 1e-9);
  const frac = n - whole;
  const fr: Array<[number, string]> = [[0, ''], [1 / 8, '1/8'], [1 / 4, '1/4'], [1 / 3, '1/3'], [3 / 8, '3/8'], [1 / 2, '1/2'], [5 / 8, '5/8'], [2 / 3, '2/3'], [3 / 4, '3/4'], [7 / 8, '7/8'], [1, '']];
  for (const [v, s] of fr) {
    if (Math.abs(frac - v) < 0.02) {
      const w = v === 1 ? whole + 1 : whole;
      if (!s) return String(w);
      return w ? `${w} ${s}` : s;
    }
  }
  return String(round3(n)).replace(/(\.\d{2})\d+$/, '$1');
}

/* ---------------------------------------------------------------- merging */

export interface ListLine { id?: number; name: string; qty: number | null; unit: string | null; checked?: boolean }

/**
 * How `add` folds into `have` (an open item with the same name key), or null
 * when the units cannot be added (cups vs grams, cans vs pieces): then it is
 * a separate line. Quantities are kept in the existing item's unit.
 */
export function mergeQty(have: ListLine, add: ListLine): { qty: number | null; unit: string | null } | null {
  if (add.qty === null) return { qty: have.qty, unit: have.unit };
  if (have.qty === null) return { qty: add.qty, unit: add.unit };
  const c = convert(add.qty, add.unit, have.unit);
  if (c === null) return null;
  return { qty: round3(have.qty + c), unit: have.unit };
}

/** What a line counts of what: "3 garlic cloves" and "2 cloves garlic, minced" are both cloves of garlic. */
const amount = (l: ListLine) => { const p = plainLine(l); return { key: nameKey(p.name), qty: p.qty, unit: p.unit }; };

/**
 * Plan of how additions land on a list: each addition either updates an open
 * item (same plain name, compatible unit) or becomes a new one. Additions in
 * the same batch merge with each other too. Checked items never take merges.
 */
export function mergeIntoList(existing: ListLine[], additions: ListLine[]): {
  updates: Map<number, { qty: number | null; unit: string | null }>;
  inserts: ListLine[];
  merged: Array<{ line: ListLine; into: number | 'new' }>;
} {
  const pool: Array<ListLine & { key: string; ref: number | { insert: number } }> = existing
    .filter((e) => !e.checked && typeof e.id === 'number')
    .map((e) => ({ ...e, ...amount(e), ref: e.id! }));
  const updates = new Map<number, { qty: number | null; unit: string | null }>();
  const inserts: ListLine[] = [];
  const merged: Array<{ line: ListLine; into: number | 'new' }> = [];
  for (const a of additions) {
    const add = amount(a);
    let done = false;
    for (const p of pool) {
      if (p.key !== add.key) continue;
      const r = mergeQty(p, { ...a, qty: add.qty, unit: add.unit });
      if (!r) continue;
      p.qty = r.qty; p.unit = r.unit;
      if (typeof p.ref === 'number') { updates.set(p.ref, r); merged.push({ line: a, into: p.ref }); }
      else { inserts[p.ref.insert] = { ...inserts[p.ref.insert]!, qty: r.qty, unit: r.unit }; merged.push({ line: a, into: 'new' }); }
      done = true; break;
    }
    if (!done) {
      const line = { ...a };
      inserts.push(line);
      pool.push({ ...line, ...add, ref: { insert: inserts.length - 1 } });
    }
  }
  return { updates, inserts, merged };
}

/* ------------------------------------------------------------ categories */

export const CATEGORIES = ['Produce', 'Meat & fish', 'Dairy & eggs', 'Bakery', 'Pantry', 'Spices', 'Frozen', 'Drinks', 'Household', 'Other'] as const;

const AISLE_WORDS: Array<[string, string[]]> = [
  ['Frozen', ['frozen', 'ice cream']],
  ['Spices', ['salt', 'pepper', 'peppercorn', 'cumin', 'paprika', 'cinnamon', 'oregano', 'chili powder', 'chilli powder', 'curry powder', 'nutmeg', 'turmeric', 'bay leaf', 'bay leaves', 'spice', 'seasoning', 'vanilla', 'vanilla extract', 'cayenne', 'allspice', 'dried']],
  ['Meat & fish', ['chicken', 'beef', 'pork', 'lamb', 'turkey', 'bacon', 'sausage', 'ham', 'mince', 'steak', 'fish', 'salmon', 'tuna', 'cod', 'shrimp', 'prawn', 'anchovy', 'anchovies', 'chorizo', 'prosciutto', 'pancetta']],
  ['Dairy & eggs', ['milk', 'butter', 'cheese', 'cream', 'yogurt', 'yoghurt', 'egg', 'parmesan', 'mozzarella', 'cheddar', 'feta', 'ricotta', 'buttermilk', 'creme fraiche', 'ghee']],
  ['Bakery', ['bread', 'bun', 'roll', 'bagel', 'tortilla', 'pita', 'baguette', 'croissant', 'naan', 'brioche']],
  ['Drinks', ['wine', 'beer', 'juice', 'soda', 'coffee', 'tea', 'sparkling water']],
  ['Household', ['paper towel', 'foil', 'detergent', 'soap', 'sponge', 'trash bag', 'bin bag', 'cling film', 'parchment']],
  ['Produce', ['onion', 'garlic', 'tomato', 'potato', 'carrot', 'celery', 'lettuce', 'spinach', 'kale', 'chili', 'chilli', 'jalapeno', 'lemon', 'lime', 'orange', 'apple', 'banana', 'berry', 'berries', 'strawberry', 'strawberries', 'blueberry', 'blueberries', 'avocado', 'cucumber', 'zucchini', 'courgette', 'mushroom', 'broccoli', 'cauliflower', 'cabbage', 'herb', 'parsley', 'cilantro', 'coriander', 'basil', 'mint', 'dill', 'rosemary', 'thyme', 'scallion', 'green onion', 'spring onion', 'shallot', 'leek', 'ginger', 'squash', 'pumpkin', 'corn', 'pea', 'grape', 'pear', 'peach', 'peaches', 'mango', 'mangoes', 'pineapple', 'fruit', 'vegetable', 'salad', 'eggplant', 'aubergine', 'radish', 'radishes', 'beet', 'sweet potato', 'asparagus', 'arugula', 'rocket']],
  ['Pantry', ['flour', 'sugar', 'rice', 'pasta', 'spaghetti', 'noodle', 'oil', 'olive oil', 'vinegar', 'sauce', 'bean', 'lentil', 'chickpea', 'oat', 'honey', 'syrup', 'baking powder', 'baking soda', 'yeast', 'cocoa', 'chocolate', 'nut', 'almond', 'peanut', 'walnut', 'pecan', 'cereal', 'mustard', 'ketchup', 'mayo', 'mayonnaise', 'jam', 'stock', 'broth', 'bouillon', 'cornstarch', 'breadcrumb', 'quinoa', 'couscous', 'tomato paste', 'coconut milk']],
];

const escRe = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const AISLE_RES: Array<[string, RegExp]> = AISLE_WORDS.map(([cat, words]) =>
  [cat, new RegExp(`\\b(?:${words.map(escRe).join('|')})(?:s|es)?\\b`)]);

/** A best guess at the aisle from the item name; "Other" when nothing matches. Editable per item. */
export function categoryFor(name: string): string {
  const n = String(name ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // Phrases whose last word would pull them into the wrong aisle.
  if (/\b(tomato paste|tomato sauce|coconut milk|coconut cream|soy sauce|peanut butter|canned|tinned|chicken stock|beef stock|vegetable stock|chicken broth|beef broth|vegetable broth)\b/.test(n)) return 'Pantry';
  if (/\b(garlic powder|onion powder|ground ginger|ground cinnamon|black pepper|white pepper|chili flakes|chilli flakes|red pepper flakes|dried \w+)\b/.test(n)) return 'Spices';
  if (/\b(bell|red|green|yellow|orange) peppers?\b/.test(n)) return 'Produce';
  for (const [cat, re] of AISLE_RES) if (re.test(n)) return cat;
  return 'Other';
}

/* ----------------------------------------------------- HTML and JSON-LD */

export function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', deg: '°', frac12: '½', frac14: '¼', frac34: '¾', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', eacute: 'é', egrave: 'è', times: '×' };
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return named[e.toLowerCase()] ?? m;
  });
}

/** Text from a fragment of HTML (instructions often carry <p>, <br>, <a>). */
export function stripTags(s: string): string {
  return decodeEntities(String(s ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|div|h\d)>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/[ \t ]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/** Readable text of a page for the model: chrome removed, main/article preferred, capped. */
export function htmlToText(html: string, max = 40_000): string {
  let h = String(html ?? '');
  h = h.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of ['script', 'style', 'noscript', 'svg', 'nav', 'header', 'footer', 'aside', 'form', 'iframe', 'template']) {
    h = h.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  }
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(h)?.[1];
  const main = /<main\b[\s\S]*?<\/main>/i.exec(h)?.[0] ?? /<article\b[\s\S]*?<\/article>/i.exec(h)?.[0];
  const body = main && stripTags(main).length > 300 ? main : (/<body\b[\s\S]*<\/body>/i.exec(h)?.[0] ?? h);
  const text = stripTags(body.replace(/<\/(tr|section|ul|ol|table)>/gi, '\n')).replace(/\n{3,}/g, '\n\n');
  const full = (title ? `${stripTags(title)}\n\n` : '') + text;
  return full.length > max ? full.slice(0, max) : full;
}

/** "PT1H15M" → 75. Null when absent or not a duration. */
export function isoMinutes(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(v.trim());
  if (!m || v.trim().toUpperCase() === 'P' || v.trim().toUpperCase() === 'PT') return null;
  const mins = Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 60;
  return mins > 0 ? Math.round(mins) : null;
}

/** recipeYield (number, "4 servings", ["4", "4 servings"]) → servings + the text. */
export function parseYield(v: unknown): { servings: number | null; text: string | null } {
  const list = Array.isArray(v) ? v : [v];
  let servings: number | null = null; let text: string | null = null;
  for (const x of list) {
    if (typeof x === 'number' && x > 0 && servings === null) servings = x;
    if (typeof x === 'string' && x.trim()) {
      const t = stripTags(x);
      const n = /(\d+(?:\.\d+)?)/.exec(t);
      if (n && servings === null) servings = Number(n[1]);
      if (!text || /\D/.test(t)) text = t;
    }
  }
  if (text && /^\d+(?:\.\d+)?$/.test(text)) text = null;
  return { servings: servings && servings > 0 && servings < 1000 ? servings : null, text };
}

export interface Draft {
  title: string;
  description: string | null;
  servings: number | null;
  yield_text: string | null;
  source_url: string | null;
  source_type: 'manual' | 'url' | 'photo';
  image_url: string | null;
  tags: string[];
  prep_min: number | null;
  cook_min: number | null;
  total_min: number | null;
  ingredients: Ingredient[];
  steps: Array<{ text: string; grp: string | null }>;
  notes: string | null;
}

const typeHas = (o: any, t: string) => {
  const ty = o?.['@type'];
  return Array.isArray(ty) ? ty.some((x) => String(x).toLowerCase() === t) : String(ty ?? '').toLowerCase() === t;
};

function findRecipe(node: unknown, depth = 0): any | null {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const n of node) { const r = findRecipe(n, depth + 1); if (r) return r; }
    return null;
  }
  const o = node as any;
  if (typeHas(o, 'recipe')) return o;
  if (o['@graph']) { const r = findRecipe(o['@graph'], depth + 1); if (r) return r; }
  if (o.mainEntity) { const r = findRecipe(o.mainEntity, depth + 1); if (r) return r; }
  return null;
}

function imageOf(v: unknown): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) { for (const x of v) { const r = imageOf(x); if (r) return r; } return null; }
  if (typeof v === 'object') { const o = v as any; return typeof o.url === 'string' ? o.url : (typeof o['@id'] === 'string' && /^https?:/.test(o['@id']) ? o['@id'] : null); }
  return null;
}

function stepsOf(v: unknown, grp: string | null = null, out: Array<{ text: string; grp: string | null }> = [], depth = 0): Array<{ text: string; grp: string | null }> {
  if (!v || depth > 6) return out;
  if (typeof v === 'string') {
    const t = stripTags(v);
    // A single blob of text: one step per line/paragraph.
    for (const line of t.split(/\n+/)) { const l = line.replace(/^\d+[.)]\s*/, '').trim(); if (l) out.push({ text: l, grp }); }
    return out;
  }
  if (Array.isArray(v)) { for (const x of v) stepsOf(x, grp, out, depth + 1); return out; }
  if (typeof v === 'object') {
    const o = v as any;
    if (typeHas(o, 'howtosection') || (o.itemListElement && !o.text)) {
      const name = typeof o.name === 'string' && o.name.trim() ? stripTags(o.name) : grp;
      return stepsOf(o.itemListElement, name, out, depth + 1);
    }
    const t = typeof o.text === 'string' ? o.text : (typeof o.name === 'string' ? o.name : '');
    if (t) stepsOf(t, grp, out, depth + 1);
  }
  return out;
}

const strList = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.flatMap(strList);
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
};

export function cleanTags(v: unknown): string[] {
  const out: string[] = [];
  for (const t of strList(v)) {
    const k = stripTags(t).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 40);
    if (k && !out.includes(k)) out.push(k);
  }
  return out.slice(0, 12);
}

/** Parse every ld+json block; tolerant of junk around the JSON. */
export function jsonLdBlocks(html: string): unknown[] {
  const out: unknown[] = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(html ?? '')))) {
    const body = m[1]!.trim().replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').replace(/^\s*\/\/.*$/m, '');
    try { out.push(JSON.parse(body)); continue; } catch { /* try cleaned */ }
    try { out.push(JSON.parse(body.replace(/[\u0000-\u001f]+/g, ' '))); } catch { /* skip */ }
  }
  return out;
}

/** The schema.org Recipe on a page as a draft, or null when there is none with ingredients. */
export function extractJsonLdRecipe(html: string, sourceUrl: string | null = null): Draft | null {
  for (const block of jsonLdBlocks(html)) {
    const r = findRecipe(block);
    if (!r) continue;
    const rawIng = r.recipeIngredient ?? r.ingredients;
    const ingredients = (Array.isArray(rawIng) ? rawIng : rawIng ? [rawIng] : [])
      .filter((x: unknown): x is string => typeof x === 'string' && !!x.trim())
      .map((x: string) => parseIngredientLine(stripTags(x)));
    const title = stripTags(String(r.name ?? r.headline ?? '')).trim();
    if (!title || ingredients.length === 0) continue;
    const y = parseYield(r.recipeYield ?? r.yield);
    const prep = isoMinutes(r.prepTime); const cook = isoMinutes(r.cookTime);
    return {
      title,
      description: typeof r.description === 'string' ? stripTags(r.description).slice(0, 2000) || null : null,
      servings: y.servings,
      yield_text: y.text,
      source_url: sourceUrl,
      source_type: 'url',
      image_url: imageOf(r.image),
      tags: cleanTags([...strList(r.recipeCategory), ...strList(r.recipeCuisine), ...strList(r.keywords)]),
      prep_min: prep,
      cook_min: cook,
      total_min: isoMinutes(r.totalTime) ?? (prep !== null || cook !== null ? (prep ?? 0) + (cook ?? 0) : null),
      ingredients,
      steps: stepsOf(r.recipeInstructions),
      notes: null,
    };
  }
  return null;
}

/* ------------------------------------------------------------- dates */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const isIsoDate = (s: unknown): s is string => typeof s === 'string' && ISO_DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** The Monday on or before a YYYY-MM-DD date. */
export function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Mon 0 .. Sun 6
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------ the store */

export interface RecipeInput {
  title?: unknown; description?: unknown; servings?: unknown; yield_text?: unknown; source_url?: unknown;
  source_type?: unknown; tags?: unknown; prep_min?: unknown; cook_min?: unknown; total_min?: unknown;
  notes?: unknown; ingredients?: unknown; steps?: unknown;
}

const str = (v: unknown, max: number): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};
const posNum = (v: unknown, max = 100_000): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
};

/** Validate and normalise a recipe body. Ingredients may be raw strings or objects. */
export function cleanRecipe(b: RecipeInput) {
  const title = str(b.title, 200);
  if (!title) throw new KitchenError(400, 'A recipe needs a title.');
  const ingIn = Array.isArray(b.ingredients) ? b.ingredients : [];
  if (ingIn.length > 200) throw new KitchenError(400, 'Too many ingredients (200 at most).');
  const ingredients: Ingredient[] = [];
  for (const x of ingIn) {
    if (typeof x === 'string') { if (x.trim()) ingredients.push(parseIngredientLine(x.slice(0, 300))); continue; }
    if (!x || typeof x !== 'object') continue;
    const o = x as any;
    const raw = str(o.raw, 300);
    const name = str(o.name, 200);
    if (!name && !raw) continue;
    if (!name) { ingredients.push({ ...parseIngredientLine(raw!), grp: str(o.grp, 100) }); continue; }
    const qty = o.qty === null || o.qty === undefined || o.qty === '' ? null : Number(o.qty);
    const qtyMax = o.qty_max === null || o.qty_max === undefined || o.qty_max === '' ? null : Number(o.qty_max);
    ingredients.push({
      raw: raw ?? name,
      qty: qty !== null && Number.isFinite(qty) && qty >= 0 ? round3(qty) : null,
      qty_max: qtyMax !== null && Number.isFinite(qtyMax) && qtyMax > 0 ? round3(qtyMax) : null,
      unit: normalizeUnit(o.unit) ?? (str(o.unit, 20) ? String(o.unit).trim().toLowerCase().slice(0, 20) : null),
      name,
      note: str(o.note, 200),
      grp: str(o.grp, 100),
    });
  }
  const stIn = Array.isArray(b.steps) ? b.steps : (typeof b.steps === 'string' ? b.steps.split(/\n+/) : []);
  if (stIn.length > 200) throw new KitchenError(400, 'Too many steps (200 at most).');
  const steps: Array<{ text: string; grp: string | null }> = [];
  for (const x of stIn) {
    const text = typeof x === 'string' ? str(x, 4000) : str((x as any)?.text, 4000);
    if (text) steps.push({ text, grp: typeof x === 'string' ? null : str((x as any)?.grp, 100) });
  }
  const url = str(b.source_url, 2000);
  if (url && !/^https?:\/\//i.test(url)) throw new KitchenError(400, 'The source must be a web address (http or https).');
  const st = String(b.source_type ?? 'manual');
  return {
    title,
    description: str(b.description, 2000),
    servings: posNum(b.servings, 1000),
    yield_text: str(b.yield_text, 100),
    source_url: url,
    source_type: (['manual', 'url', 'photo'].includes(st) ? st : 'manual') as 'manual' | 'url' | 'photo',
    tags: cleanTags(b.tags),
    prep_min: posNum(b.prep_min, 100_000),
    cook_min: posNum(b.cook_min, 100_000),
    total_min: posNum(b.total_min, 100_000),
    notes: str(b.notes, 4000),
    ingredients,
    steps,
  };
}

export interface ShoppingItem {
  id: number; name: string; qty: number | null; unit: string | null; note: string | null; category: string;
  checked: boolean; checked_by: string | null; checked_at: string | null; added_by: string; added_at: string;
  sources: Array<{ recipe_id: number; title: string }>; alexa_sent_at: string | null;
}

export interface PlanEntry {
  id: number; date: string; slot: string; recipe_id: number | null; title: string; servings: number | null;
  photo: string | null; added_by: string;
}

export const SLOTS = ['breakfast', 'lunch', 'dinner', 'other'] as const;

export class Kitchen {
  readonly db: Database.Database;
  readonly photosDir: string;

  constructor(opts: { dataDir: string }) {
    this.db = new Database(join(opts.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.photosDir = join(opts.dataDir, 'kitchen', 'photos');
    mkdirSync(this.photosDir, { recursive: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kitchen_recipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, description TEXT, servings REAL, yield_text TEXT,
        source_url TEXT, source_type TEXT NOT NULL DEFAULT 'manual', photo TEXT, notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]', prep_min INTEGER, cook_min INTEGER, total_min INTEGER,
        created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kitchen_ingredients (
        recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, raw TEXT NOT NULL, qty REAL, qty_max REAL, unit TEXT,
        name TEXT NOT NULL, note TEXT, grp TEXT,
        PRIMARY KEY (recipe_id, position)
      );
      CREATE TABLE IF NOT EXISTS kitchen_steps (
        recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, text TEXT NOT NULL, grp TEXT,
        PRIMARY KEY (recipe_id, position)
      );
      CREATE TABLE IF NOT EXISTS kitchen_favourites (
        user TEXT NOT NULL, recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL, PRIMARY KEY (user, recipe_id)
      );
      CREATE TABLE IF NOT EXISTS kitchen_shopping (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, qty REAL, unit TEXT, note TEXT, category TEXT NOT NULL DEFAULT 'Other',
        checked INTEGER NOT NULL DEFAULT 0, checked_by TEXT, checked_at TEXT,
        added_by TEXT NOT NULL, added_at TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]', alexa_sent_at TEXT
      );
      CREATE TABLE IF NOT EXISTS kitchen_plan (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL, slot TEXT NOT NULL DEFAULT 'dinner',
        recipe_id INTEGER REFERENCES kitchen_recipes(id) ON DELETE SET NULL,
        text TEXT, servings REAL, added_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kitchen_plan_date ON kitchen_plan(date);
      CREATE TABLE IF NOT EXISTS kitchen_crouton_seen (
        key TEXT PRIMARY KEY, recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS kitchen_rebuild_cache (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    this.db.pragma('foreign_keys = ON');
  }

  close(): void { this.db.close(); }

  /* recipes */

  /** `q` finds its words in the title, tags and ingredient names, or the recipes that use that item under another wording (`keysOf`). */
  listRecipes(user: string, opts: { q?: string; tag?: string; fav?: boolean } = {}, keysOf: ItemKeys = plainKeys) {
    const rows = this.db.prepare(`
      SELECT r.id, r.title, r.tags, r.photo, r.servings, r.total_min, r.prep_min, r.cook_min, r.source_type,
             r.created_by, r.updated_at, (f.user IS NOT NULL) AS fav,
             (SELECT group_concat(name, ' ') FROM kitchen_ingredients i WHERE i.recipe_id = r.id) AS ing
      FROM kitchen_recipes r LEFT JOIN kitchen_favourites f ON f.recipe_id = r.id AND f.user = ?
      ORDER BY lower(r.title)`).all(user) as any[];
    const words = String(opts.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const tag = String(opts.tag ?? '').toLowerCase().trim();
    const using = words.length ? this.recipesUsing(String(opts.q), keysOf) : null;
    return rows
      .map((r) => ({ ...r, tags: JSON.parse(r.tags) as string[], fav: !!r.fav }))
      .filter((r) => !opts.fav || r.fav)
      .filter((r) => !tag || r.tags.includes(tag))
      .filter((r) => {
        if (!using || using.has(r.id)) return true;
        const hay = `${r.title} ${r.tags.join(' ')} ${r.ing ?? ''}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .map(({ ing: _ing, ...r }) => r);
  }

  private recipesUsing(text: string, keysOf: ItemKeys): Set<number> {
    const want = new Set(keysOf(text, null));
    const seen = new Map<string, boolean>();
    const out = new Set<number>();
    for (const row of this.db.prepare('SELECT recipe_id, raw, qty, qty_max, unit, name, note FROM kitchen_ingredients').all() as Array<Ingredient & { recipe_id: number }>) {
      const i = toBuy(row), k = `${i.unit}|${i.name}`;
      if (!seen.has(k)) seen.set(k, keysOf(i.name, i.unit).some((x) => want.has(x)));
      if (seen.get(k)) out.add(row.recipe_id);
    }
    return out;
  }

  /** A recipe's ingredients that are on the shopping list, not ticked off, each with its rows there. Null: no such recipe. */
  onList(id: number, user: string, keysOf: ItemKeys = plainKeys) {
    const r = this.getRecipe(id, user);
    if (!r) return null;
    const open = this.shopping().filter((x) => !x.checked)
      .map((x) => { const row = x as ShoppingItem & { item_id?: number | null; store_id?: number | null }; return { row, keys: keysOf(row.name, row.unit, row.item_id) }; });
    return (r.ingredients as Ingredient[]).flatMap((line, index) => {
      const i = toBuy(line), keys = keysOf(i.name, i.unit);
      const rows = open.filter((o) => o.keys.some((k) => keys.includes(k))).map(({ row }) => ({ qty: row.qty, unit: row.unit, store_id: row.store_id ?? null }));
      return rows.length ? [{ index, raw: line.raw, rows }] : [];
    });
  }

  markCrouton(key: string, recipeId: number): void {
    this.db.prepare('INSERT OR REPLACE INTO kitchen_crouton_seen (key, recipe_id) VALUES (?, ?)').run(key, recipeId);
  }
  /** Rebuild results by content hash, so a repeat run (or a new session of the same export) costs nothing. */
  cacheGet(key: string): unknown | null {
    const r = this.db.prepare('SELECT value FROM kitchen_rebuild_cache WHERE key = ?').get(key) as { value: string } | undefined;
    if (!r) return null;
    try { return JSON.parse(r.value); } catch { return null; }
  }
  cachePut(key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO kitchen_rebuild_cache (key, value, created_at) VALUES (?, ?, ?)').run(key, JSON.stringify(value), new Date().toISOString());
  }

  /** Crouton marks with the recipe each stands for (for the import's de-duplication). */
  croutonMarks(): Array<{ key: string; recipe_id: number }> {
    return this.db.prepare('SELECT key, recipe_id FROM kitchen_crouton_seen').all() as any[];
  }

  /** Id, title and source of every recipe (for Crouton's de-duplication). */
  recipeSources(): Array<{ id: number; title: string; source_url: string | null }> {
    return this.db.prepare('SELECT id, title, source_url FROM kitchen_recipes').all() as any[];
  }

  /** Ingredient lines and step texts of one recipe, in order (for a content comparison). */
  recipeContent(id: number): { ingredients: Array<{ raw: string; name: string }>; steps: Array<{ text: string }> } {
    return {
      ingredients: this.db.prepare('SELECT raw, name FROM kitchen_ingredients WHERE recipe_id = ? ORDER BY position').all(id) as any[],
      steps: this.db.prepare('SELECT text FROM kitchen_steps WHERE recipe_id = ? ORDER BY position').all(id) as any[],
    };
  }

  tags(): string[] {
    const all = new Set<string>();
    for (const r of this.db.prepare('SELECT tags FROM kitchen_recipes').all() as any[]) for (const t of JSON.parse(r.tags)) all.add(t);
    return [...all].sort();
  }

  getRecipe(id: number, user: string) {
    const r = this.db.prepare(`SELECT r.*, (SELECT 1 FROM kitchen_favourites f WHERE f.recipe_id = r.id AND f.user = ?) AS fav FROM kitchen_recipes r WHERE r.id = ?`).get(user, id) as any;
    if (!r) return null;
    const ingredients = this.db.prepare('SELECT raw, qty, qty_max, unit, name, note, grp FROM kitchen_ingredients WHERE recipe_id = ? ORDER BY position').all(id) as Array<Ingredient & { shown: ShownLine }>;
    for (const i of ingredients) i.shown = shownLine(i);
    const steps = this.db.prepare('SELECT text, grp FROM kitchen_steps WHERE recipe_id = ? ORDER BY position').all(id) as Array<{ text: string; grp: string | null }>;
    return { ...r, tags: JSON.parse(r.tags) as string[], fav: !!r.fav, ingredients, steps };
  }

  private writeParts(id: number, c: ReturnType<typeof cleanRecipe>) {
    this.db.prepare('DELETE FROM kitchen_ingredients WHERE recipe_id = ?').run(id);
    this.db.prepare('DELETE FROM kitchen_steps WHERE recipe_id = ?').run(id);
    const ins = this.db.prepare('INSERT INTO kitchen_ingredients (recipe_id, position, raw, qty, qty_max, unit, name, note, grp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    c.ingredients.forEach((i, n) => ins.run(id, n, i.raw, i.qty, i.qty_max, i.unit, i.name, i.note, i.grp ?? null));
    const st = this.db.prepare('INSERT INTO kitchen_steps (recipe_id, position, text, grp) VALUES (?, ?, ?, ?)');
    c.steps.forEach((s, n) => st.run(id, n, s.text, s.grp));
  }

  createRecipe(input: RecipeInput, user: string): number {
    const c = cleanRecipe(input);
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const res = this.db.prepare(`INSERT INTO kitchen_recipes (title, description, servings, yield_text, source_url, source_type, notes, tags, prep_min, cook_min, total_min, created_by, updated_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.title, c.description, c.servings, c.yield_text, c.source_url, c.source_type, c.notes, JSON.stringify(c.tags), c.prep_min, c.cook_min, c.total_min, user, user, now, now);
      const id = Number(res.lastInsertRowid);
      this.writeParts(id, c);
      return id;
    })();
  }

  updateRecipe(id: number, input: RecipeInput, user: string): boolean {
    const c = cleanRecipe(input);
    return this.db.transaction(() => {
      const res = this.db.prepare(`UPDATE kitchen_recipes SET title = ?, description = ?, servings = ?, yield_text = ?, source_url = ?, source_type = ?, notes = ?, tags = ?, prep_min = ?, cook_min = ?, total_min = ?, updated_by = ?, updated_at = ? WHERE id = ?`)
        .run(c.title, c.description, c.servings, c.yield_text, c.source_url, c.source_type, c.notes, JSON.stringify(c.tags), c.prep_min, c.cook_min, c.total_min, user, new Date().toISOString(), id);
      if (res.changes === 0) return false;
      this.writeParts(id, c);
      return true;
    })();
  }

  /** Delete a recipe. Its plan entries stay as free text with the title, so the week does not silently lose a meal. */
  deleteRecipe(id: number): boolean {
    const r = this.db.prepare('SELECT title, photo FROM kitchen_recipes WHERE id = ?').get(id) as any;
    if (!r) return false;
    this.db.transaction(() => {
      this.db.prepare('UPDATE kitchen_plan SET text = ?, recipe_id = NULL WHERE recipe_id = ?').run(r.title, id);
      this.db.prepare('DELETE FROM kitchen_recipes WHERE id = ?').run(id);
    })();
    if (r.photo) this.removePhotoFile(r.photo);
    return true;
  }

  setFavourite(user: string, id: number, on: boolean): boolean {
    if (!this.db.prepare('SELECT 1 FROM kitchen_recipes WHERE id = ?').get(id)) return false;
    if (on) this.db.prepare('INSERT OR IGNORE INTO kitchen_favourites (user, recipe_id, created_at) VALUES (?, ?, ?)').run(user, id, new Date().toISOString());
    else this.db.prepare('DELETE FROM kitchen_favourites WHERE user = ? AND recipe_id = ?').run(user, id);
    return true;
  }

  /** Record a stored photo file for a recipe; the old file is removed. */
  setPhoto(id: number, file: string | null, user: string): boolean {
    const r = this.db.prepare('SELECT photo FROM kitchen_recipes WHERE id = ?').get(id) as any;
    if (!r) return false;
    this.db.prepare('UPDATE kitchen_recipes SET photo = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(file, user, new Date().toISOString(), id);
    if (r.photo && r.photo !== file) this.removePhotoFile(r.photo);
    return true;
  }

  private removePhotoFile(file: string) {
    if (!/^[\w-]+\.jpg$/.test(file)) return;
    try { unlinkSync(join(this.photosDir, file)); } catch { /* already gone */ }
  }

  /* shopping */

  shopping(): ShoppingItem[] {
    const rows = this.db.prepare('SELECT * FROM kitchen_shopping ORDER BY checked, category, lower(name)').all() as any[];
    return rows.map((r) => ({ ...r, checked: !!r.checked, sources: JSON.parse(r.sources) }));
  }

  getItem(id: number): ShoppingItem | null {
    return this.shopping().find((i) => i.id === id) ?? null;
  }

  /**
   * Add lines to the list, merging into open items with the same plain name
   * and a compatible unit (see mergeIntoList); a merged line's note, and what
   * its plain name leaves out ("organic"), is added to the row's note. Returns how many were merged vs new.
   * With `to.store_id` (a store's list chosen while adding; needs the
   * catalogue's columns) the lines merge only into that list and land on it.
   * `folds` = each line added into a row that was already in the history, for
   * the caller to record there (rows new here get their own 'added' event).
   */
  addToShopping(lines: Array<{ name: string; qty: number | null; unit: string | null; note?: string | null; category?: string | null }>, user: string, source: { recipe_id: number; title: string } | null = null, to: { store_id: number } | null = null) {
    return this.db.transaction(() => {
      const all = this.shopping();
      const existing = to ? all.filter((e: any) => e.store_id === to.store_id) : all;
      const plan = mergeIntoList(existing, lines);
      const now = new Date().toISOString();
      const up = this.db.prepare('UPDATE kitchen_shopping SET qty = ?, unit = ?, sources = ?, note = ? WHERE id = ?');
      const folds: Array<{ id: number; name: string; qty: number | null; unit: string | null; sources: Array<{ recipe_id: number; title: string }> }> = [];
      for (const m of plan.merged) {
        if (m.into === 'new' || !(all.find((e) => e.id === m.into) as any).origin) continue;
        folds.push({ id: m.into, name: m.line.name, qty: m.line.qty, unit: m.line.unit, sources: source ? [source] : [] });
      }
      for (const [id, r] of plan.updates) {
        const it = all.find((e) => e.id === id)!;
        const sources = source && !it.sources.some((s) => s.recipe_id === source.recipe_id) ? [...it.sources, source] : it.sources;
        const into = plan.merged.filter((m) => m.into === id).map((m) => m.line as (typeof lines)[number]);
        up.run(r.qty, r.unit, JSON.stringify(sources), joinNotes(it.note, ...into.flatMap((l) => [l.note, ...plainLine(l).attrs])), id);
      }
      const ins = to
        ? this.db.prepare(`INSERT INTO kitchen_shopping (name, qty, unit, note, category, added_by, added_at, sources, store_id, store_locked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${Number(to.store_id)}, 1)`)
        : this.db.prepare('INSERT INTO kitchen_shopping (name, qty, unit, note, category, added_by, added_at, sources) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const l of plan.inserts) {
        const same = lines.filter((x) => amount(x).key === amount(l).key);
        const cat = same[0]?.category && (CATEGORIES as readonly string[]).includes(same[0].category) ? same[0].category : categoryFor(l.name);
        const note = joinNotes(...same.flatMap((x) => [x.note, ...(x.name === l.name ? [] : plainLine(x).attrs)]));
        ins.run(l.name, l.qty, l.unit, note, cat, user, now, JSON.stringify(source ? [source] : []));
      }
      return { added: plan.inserts.length, merged: plan.updates.size, folds };
    })();
  }

  /** One new row as given, never merged (the Alexa mirror keeps one Casa row per Alexa item). `to` puts it on that store's list. */
  insertRow(l: { name: string; qty: number | null; unit: string | null; note?: string | null }, user: string, to: { store_id: number } | null = null): number {
    const name = str(l.name, 200) ?? 'item';
    const r = this.db.prepare('INSERT INTO kitchen_shopping (name, qty, unit, note, category, added_by, added_at, sources) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(name, l.qty, l.unit, l.note ?? null, categoryFor(name), user, new Date().toISOString(), '[]');
    const id = Number(r.lastInsertRowid);
    if (to) this.db.prepare('UPDATE kitchen_shopping SET store_id = ?, store_locked = 1 WHERE id = ?').run(to.store_id, id);
    return id;
  }

  patchItem(id: number, b: { checked?: unknown; name?: unknown; qty?: unknown; unit?: unknown; category?: unknown; note?: unknown }, user: string): ShoppingItem | null {
    const it = this.getItem(id);
    if (!it) return null;
    if (b.checked !== undefined) {
      if (typeof b.checked !== 'boolean') throw new KitchenError(400, 'checked must be true or false');
      this.db.prepare('UPDATE kitchen_shopping SET checked = ?, checked_by = ?, checked_at = ? WHERE id = ?')
        .run(b.checked ? 1 : 0, b.checked ? user : null, b.checked ? new Date().toISOString() : null, id);
    }
    if (b.name !== undefined) {
      const n = str(b.name, 200);
      if (!n) throw new KitchenError(400, 'An item needs a name.');
      this.db.prepare('UPDATE kitchen_shopping SET name = ? WHERE id = ?').run(n, id);
    }
    if (b.qty !== undefined) {
      const q = b.qty === null || b.qty === '' ? null : Number(b.qty);
      if (q !== null && (!Number.isFinite(q) || q < 0)) throw new KitchenError(400, 'qty must be a number or null');
      this.db.prepare('UPDATE kitchen_shopping SET qty = ? WHERE id = ?').run(q === null ? null : round3(q), id);
    }
    if (b.unit !== undefined) this.db.prepare('UPDATE kitchen_shopping SET unit = ? WHERE id = ?').run(normalizeUnit(b.unit as string) ?? str(b.unit, 20), id);
    if (b.note !== undefined) this.db.prepare('UPDATE kitchen_shopping SET note = ? WHERE id = ?').run(str(b.note, 200), id);
    if (b.category !== undefined) {
      if (!(CATEGORIES as readonly string[]).includes(String(b.category))) throw new KitchenError(400, `category must be one of: ${CATEGORIES.join(', ')}`);
      this.db.prepare('UPDATE kitchen_shopping SET category = ? WHERE id = ?').run(String(b.category), id);
    }
    return this.getItem(id);
  }

  removeItem(id: number): boolean {
    return this.db.prepare('DELETE FROM kitchen_shopping WHERE id = ?').run(id).changes > 0;
  }

  clearChecked(): number {
    return this.db.prepare('DELETE FROM kitchen_shopping WHERE checked = 1').run().changes;
  }

  /**
   * Add a recipe's ingredients (scaled to `servings` when the recipe has a serving count).
   * `pick` = only these lines, each by its place in the recipe plus its text; a line that no
   * longer reads that way (the recipe was edited meanwhile) refuses the whole request.
   */
  addRecipeToShopping(id: number, servings: number | null, user: string, pick: Array<{ index: number; raw: string }> | null = null) {
    const r = this.getRecipe(id, user);
    if (!r) return null;
    let chosen = r.ingredients as Ingredient[];
    if (pick) {
      if (pick.some((p) => chosen[p.index]?.raw !== p.raw)) throw new KitchenError(409, 'This recipe was edited since you opened it, so nothing was added. Cancel and pick again.');
      const want = new Set(pick.map((p) => p.index));
      chosen = chosen.filter((_, n) => want.has(n));
    }
    chosen = chosen.map(toBuy);
    const factor = servings && r.servings ? servings / r.servings : 1;
    const lines = scaleIngredients<Ingredient>(chosen, factor).map((i) => ({ name: i.name, qty: i.qty_max ?? i.qty, unit: i.unit, note: null }));
    return this.addToShopping(lines, user, { recipe_id: r.id, title: r.title });
  }

  /* plan */

  week(monday: string): { week: string; days: string[]; entries: PlanEntry[] } {
    const start = mondayOf(monday);
    const end = addDays(start, 6);
    const rows = this.db.prepare(`SELECT p.id, p.date, p.slot, p.recipe_id, coalesce(r.title, p.text, '') AS title, p.servings, r.photo, p.added_by
      FROM kitchen_plan p LEFT JOIN kitchen_recipes r ON r.id = p.recipe_id
      WHERE p.date BETWEEN ? AND ? ORDER BY p.date, CASE p.slot WHEN 'breakfast' THEN 0 WHEN 'lunch' THEN 1 WHEN 'dinner' THEN 2 ELSE 3 END, p.id`).all(start, end) as PlanEntry[];
    return { week: start, days: Array.from({ length: 7 }, (_, i) => addDays(start, i)), entries: rows };
  }

  addPlan(b: { date?: unknown; slot?: unknown; recipe_id?: unknown; text?: unknown; servings?: unknown }, user: string): number {
    if (!isIsoDate(b.date)) throw new KitchenError(400, 'date must be YYYY-MM-DD');
    const slot = String(b.slot ?? 'dinner');
    if (!(SLOTS as readonly string[]).includes(slot)) throw new KitchenError(400, `slot must be one of: ${SLOTS.join(', ')}`);
    let recipeId: number | null = null;
    if (b.recipe_id !== undefined && b.recipe_id !== null) {
      recipeId = Number(b.recipe_id);
      if (!Number.isInteger(recipeId) || !this.db.prepare('SELECT 1 FROM kitchen_recipes WHERE id = ?').get(recipeId)) throw new KitchenError(404, 'No such recipe.');
    }
    const text = recipeId === null ? str(b.text, 200) : null;
    if (recipeId === null && !text) throw new KitchenError(400, 'Choose a recipe or type what is for this meal.');
    const res = this.db.prepare('INSERT INTO kitchen_plan (date, slot, recipe_id, text, servings, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(b.date, slot, recipeId, text, posNum(b.servings, 1000), user, new Date().toISOString());
    return Number(res.lastInsertRowid);
  }

  removePlan(id: number): boolean {
    return this.db.prepare('DELETE FROM kitchen_plan WHERE id = ?').run(id).changes > 0;
  }

  /** Every planned recipe of the week, scaled to its planned servings, merged into the list. */
  weekToShopping(monday: string, user: string) {
    const { entries } = this.week(monday);
    let added = 0; let merged = 0; let recipes = 0;
    const folds: ReturnType<Kitchen['addToShopping']>['folds'] = [];
    for (const e of entries) {
      if (e.recipe_id === null) continue;
      const r = this.addRecipeToShopping(e.recipe_id, e.servings, user);
      if (r) { added += r.added; merged += r.merged; folds.push(...r.folds); recipes++; }
    }
    return { recipes, added, merged, folds };
  }
}
