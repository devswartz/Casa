/**
 * Pack sizes and price per unit for the Kitchen catalogue (docs/kitchen.md
 * "Products and prices"). Pure functions, unit-tested.
 *
 *   parsePackSize("Kirkland AP flour 2x10 lb") → 2 packs of 10 lb = 9071.84 g
 *   unitPriceMicro(1299, 9071.84)              → price per gram (millionths of a cent)
 *
 * Every comparison happens in a dimension's base unit: grams, millilitres or
 * pieces. Volume and mass meet only through an item's density (g per ml),
 * which someone has to enter; without it they are not compared.
 */
import { UNITS, normalizeUnit } from './kitchen.js';

export type PackDim = 'mass' | 'volume' | 'count';

export interface PackSize {
  /** How many units in the pack ("12 x 355 ml" → 12). */
  count: number;
  /** One unit's size, in a canonical unit code (355, 'ml'). */
  size_qty: number;
  size_unit: string;
  dim: PackDim;
  /** count × size in the base unit (g, ml or piece). */
  total_base: number;
  /** The words the size was read from, for display. */
  matched: string;
}

const BASE_OF: Record<PackDim, string> = { mass: 'g', volume: 'ml', count: 'piece' };
export const baseUnit = (dim: PackDim) => BASE_OF[dim];

const UNIT_WORD = String.raw`fl\.?\s*oz|fluid\s+ounces?|oz|ounces?|lbs?|pounds?|kg|kilograms?|g|grams?|gr|mg|ml|millilit(?:er|re)s?|cl|l|lit(?:er|re)s?|ltr|gal(?:lons?)?|qt|quarts?|pt|pints?`;
const COUNT_WORD = String.raw`ct|count|pk|pack|pcs?|pieces?|ea|each|rolls?|bags?|pods?|cans?|bottles?`;
const NUMBER = String.raw`\d+(?:[.,]\d+)?`;

const num = (s: string) => Number(s.replace(',', '.'));

/** A measure word to a canonical mass/volume unit, or null. */
function measureUnit(word: string): string | null {
  const w = word.toLowerCase().replace(/\s+/g, ' ').replace(/^fl\.? ?oz$/, 'fl oz').replace(/^fluid ounces?$/, 'fl oz');
  if (w === 'fl oz') return 'fl oz';
  const u = normalizeUnit(w);
  if (!u) return null;
  const d = UNITS[u]?.dim;
  return d === 'mass' || d === 'volume' ? u : null;
}

/**
 * Read a pack size out of a product label or a size string. Handles
 * "5 lb bag", "2x10 lb", "12 x 355 ml", "2/16 oz", "24 ct", "12 pk 12 fl oz",
 * "16 oz (pack of 4)", "6-pack", "a dozen", "1.5L". Null when no size is
 * written (the product then has no price per unit until someone adds it).
 */
export function parsePackSize(text: string | null | undefined): PackSize | null {
  const t = String(text ?? '').toLowerCase().replace(/×/g, 'x').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const out = (count: number, qty: number, unit: string, matched: string): PackSize | null => {
    if (!(count > 0) || !(qty > 0) || !Number.isFinite(count) || !Number.isFinite(qty)) return null;
    const def = UNITS[unit];
    if (!def) return null;
    const dim: PackDim = def.dim === 'mass' ? 'mass' : def.dim === 'volume' ? 'volume' : 'count';
    return { count, size_qty: qty, size_unit: unit, dim, total_base: Math.round(count * qty * def.base * 1000) / 1000, matched: matched.trim() };
  };

  // "2x10 lb", "12 x 355 ml", "2/16 oz"
  let m = new RegExp(String.raw`\b(\d+)\s*(?:x|\/)\s*(${NUMBER})\s*(${UNIT_WORD})\b`).exec(t);
  if (m) { const u = measureUnit(m[3]!); if (u) return out(Number(m[1]), num(m[2]!), u, m[0]); }

  // "12 pk 12 fl oz", "6 pack 16.9 oz", "24 ct 8 oz"
  m = new RegExp(String.raw`\b(\d+)\s*-?\s*(?:${COUNT_WORD})\b[^\d]{0,12}?(${NUMBER})\s*(${UNIT_WORD})\b`).exec(t);
  if (m) { const u = measureUnit(m[3]!); if (u) return out(Number(m[1]), num(m[2]!), u, m[0]); }

  const size = new RegExp(String.raw`(?:^|[^\d.,])(${NUMBER})\s*-?\s*(${UNIT_WORD})\b`).exec(t);
  // "pack of 4" / "4 pack" / "4-pk" next to a size: "16 oz (pack of 4)"
  const packOf = /\b(?:pack|case|box) of (\d+)\b/.exec(t) ?? /\b(\d+)\s*-?\s*(?:pk|pack|packs)\b/.exec(t);
  if (size) {
    const u = measureUnit(size[2]!);
    if (u) {
      const count = packOf ? Number(packOf[1]) : 1;
      return out(count, num(size[1]!), u, packOf ? `${size[0]} ${packOf[0]}` : size[0]);
    }
  }
  // Count only: "24 ct", "18 count", "12 rolls", "a dozen", "6-pack".
  m = new RegExp(String.raw`\b(\d+)\s*-?\s*(?:${COUNT_WORD})\b`).exec(t);
  if (m) return out(1, Number(m[1]), 'piece', m[0]);
  if (packOf) return out(1, Number(packOf[1]), 'piece', packOf[0]);
  m = /\b(?:(\d+)\s+)?dozen\b/.exec(t);
  if (m) return out(1, 12 * (m[1] ? Number(m[1]) : 1), 'piece', m[0]);
  return null;
}

/** A pack from explicit fields (size_qty + size_unit + pack_count), or null when they do not make one. */
export function packFrom(sizeQty: unknown, sizeUnit: unknown, packCount: unknown = 1): PackSize | null {
  const q = Number(sizeQty); const c = packCount === null || packCount === undefined || packCount === '' ? 1 : Number(packCount);
  const u = typeof sizeUnit === 'string' ? (measureUnit(sizeUnit) ?? normalizeUnit(sizeUnit)) : null;
  if (!u || !UNITS[u] || !(q > 0) || !(c > 0)) return null;
  const def = UNITS[u]!;
  if (def.dim !== 'mass' && def.dim !== 'volume' && def.dim !== 'count') return null;
  const dim: PackDim = def.dim;
  return { count: c, size_qty: q, size_unit: u, dim, total_base: Math.round(c * q * def.base * 1000) / 1000, matched: `${c > 1 ? `${c} x ` : ''}${q} ${u}` };
}

/** A quantity in a unit to the base of its dimension, or null (self units like "can" have no base). */
export function toBase(qty: number | null, unit: string | null): { qty: number; dim: PackDim } | null {
  if (qty === null || !(qty > 0)) return null;
  const def = UNITS[unit ?? 'piece'];
  if (!def || (def.dim !== 'mass' && def.dim !== 'volume' && def.dim !== 'count')) return null;
  return { qty: qty * def.base, dim: def.dim };
}

/**
 * Price per base unit as an integer: millionths of a cent per gram,
 * millilitre or piece. Integer so the database compares exactly.
 */
export function unitPriceMicro(priceCents: number, totalBase: number): number | null {
  if (!(priceCents >= 0) || !(totalBase > 0) || !Number.isFinite(priceCents) || !Number.isFinite(totalBase)) return null;
  return Math.round((priceCents * 1_000_000) / totalBase);
}

/** Move a unit price into another dimension with a density (g per ml). Null when it cannot. */
export function convertUnitPrice(micro: number, from: PackDim, to: PackDim, densityGPerMl: number | null): number | null {
  if (from === to) return micro;
  if (!densityGPerMl || !(densityGPerMl > 0)) return null;
  // price per ml → per g: one g is 1/density ml.
  if (from === 'volume' && to === 'mass') return Math.round(micro / densityGPerMl);
  if (from === 'mass' && to === 'volume') return Math.round(micro * densityGPerMl);
  return null;
}

/** How a unit price is shown: per oz (mass), per fl oz (volume), each (count). */
const SHOW: Record<PackDim, { unit: string; base: number }> = {
  mass: { unit: 'oz', base: UNITS.oz!.base },
  volume: { unit: 'fl oz', base: UNITS['fl oz']!.base },
  count: { unit: 'each', base: 1 },
};

/** "$0.13/oz", "$0.05/fl oz", "$0.33 each". */
export function formatUnitPrice(micro: number | null, dim: PackDim | null): string {
  if (micro === null || micro === undefined || !dim || !SHOW[dim]) return '';
  const cents = (micro / 1_000_000) * SHOW[dim].base;
  const s = cents >= 100 ? `$${(cents / 100).toFixed(2)}` : cents >= 10 ? `$${(cents / 100).toFixed(2)}` : `${cents.toFixed(cents < 1 ? 2 : 1)}¢`;
  return dim === 'count' ? `${s} each` : `${s}/${SHOW[dim].unit}`;
}

/** "$12.99". */
export const formatCents = (c: number | null | undefined) => (c === null || c === undefined || !Number.isFinite(c) ? '' : `$${(c / 100).toFixed(2)}`);

/** "$12.99" / "12.99" / "12" / 1299 (already cents when an integer is given as cents_ok) → cents. */
export function parsePrice(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
  const m = /^\s*\$?\s*(\d{1,6}(?:\.\d{1,2})?)\s*$/.exec(String(v ?? ''));
  return m ? Math.round(Number(m[1]) * 100) : null;
}

/**
 * The store to put an item in, from the best fresh unit price per store.
 * Hysteresis: an item already at a priced store stays unless another is
 * more than `minPct` % cheaper per unit, so lists do not churn every time a
 * price arrives. With nothing priced the current store (or null) stands.
 */
export function pickStore(current: number | null, offers: Array<{ store_id: number; unit_price_micro: number }>, minPct = 5): number | null {
  if (!offers.length) return current;
  const best = offers.reduce((a, b) => (b.unit_price_micro < a.unit_price_micro ? b : a));
  if (current === null) return best.store_id;
  const here = offers.find((o) => o.store_id === current);
  if (!here) return best.store_id;
  if (here.store_id === best.store_id) return current;
  return here.unit_price_micro > best.unit_price_micro * (1 + minPct / 100) ? best.store_id : current;
}
