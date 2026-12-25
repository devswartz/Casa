/**
 * The Amazon order export (Order History CSV) → one draft per order and ship
 * date (docs/receipts.md "Imports"). Columns are found by name, never by
 * position; only the ones below are looked at, so addresses, gift messages,
 * tracking and serial numbers never leave this file. Nothing is balanced: a
 * group that does not add up is saved as "needs review" by saveDraft().
 */
import { ReceiptError, toCents, type LineIn, type ReceiptDraft } from './receipts.js';

/** RFC 4180: quotes, commas and line breaks inside a field, either line end, a byte-order mark. Blank lines are left out. */
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], field = '', quoted = false, i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endRow = () => { row.push(field); field = ''; if (row.length > 1 || row[0]) out.push(row); row = []; };
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
    } else if (c === '"' && !field) quoted = true;
    else if (c === ',') { row.push(field); field = ''; } else if (c === '\n') endRow();
    else if (c !== '\r' || text[i + 1] !== '\n') field += c;
  }
  if (quoted) throw new ReceiptError(422, 'The file ends inside a quote: it is cut off or not a CSV. Nothing was imported.');
  if (field || row.length) endRow();
  return out;
}

/** Column → the other names Amazon has used for it. */
const COLUMNS = {
  'Order ID': [], 'Order Date': [], 'Currency': [], 'Unit Price': [], 'Unit Price Tax': [], 'Shipping Charge': [], 'Total Discounts': [],
  'Total Owed': ['Total Amount'], 'ASIN': [], 'Quantity': ['Original Quantity'], 'Order Status': [], 'Ship Date': [], 'Product Name': [],
} as const satisfies Record<string, readonly string[]>;
type Column = keyof typeof COLUMNS;

export interface AmazonGroup {
  order_id: string;
  external_id: string;
  placed_at: string | null;
  /** Record numbers in the file, the first after the header being 1. */
  rows: number[];
  draft: ReceiptDraft;
}
export interface AmazonFile {
  total: number; cancelled: number; pending: number;
  failed: { row: number; order_id: string | null; reason: string }[];
  groups: AmazonGroup[];
}

const CHICAGO = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The day in Chicago of an instant. */
export const chicagoDay = (d: Date): string => CHICAGO.format(d);

/** "2026-11-06T03:30:00Z" → the day in Chicago; a date alone stays that day; null when it is neither. */
function shipDay(v: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(v);
  if (!m) return null;
  const at = new Date(m[2] ? `${m[1]}T${m[2]}${m[3] ?? 'Z'}` : `${m[1]}T12:00:00Z`);
  return Number.isNaN(at.getTime()) ? null : chicagoDay(at);
}

const missing = (v: string) => !v || /^not (?:available|applicable)$/i.test(v);

interface Item { row: number; asin: string; name: string; qty: number; unit: number; tax: number; shipping: number; discount: number; owed: number }

/** Throws a ReceiptError when the file cannot be used at all (422 names the missing columns). */
export function readAmazon(text: string): AmazonFile {
  const [header, ...records] = parseCsv(text);
  if (!header) throw new ReceiptError(400, 'The file is empty.');
  const names = header.map((h) => h.trim().toLowerCase());
  const at = {} as Record<Column, number>;
  for (const [c, others] of Object.entries(COLUMNS) as [Column, readonly string[]][]) {
    at[c] = [c, ...others].map((n) => names.indexOf(n.toLowerCase())).find((i) => i >= 0) ?? -1;
  }
  const none = (Object.keys(at) as Column[]).filter((c) => at[c] < 0);
  if (none.length) throw new ReceiptError(422, `This is not an Amazon order history file casa can read: no column ${none.map((c) => `"${c}"`).join(', ')}. Nothing was imported.`);

  const file: AmazonFile = { total: records.length, cancelled: 0, pending: 0, failed: [], groups: [] };
  const groups = new Map<string, { order_id: string; day: string; placed_at: string | null; rows: number[]; items: Item[]; bad: Map<number, string> }>();
  /** Orders with a row that could belong to any of their shipments. */
  const lost = new Map<string, { row: number; reason: string }>();
  for (const [i, r] of records.entries()) {
    const row = i + 1;
    const get = (c: Column) => (r[at[c]] ?? '').trim().replace(/^'(.*)'$/, '$1');
    const order = /^[A-Z0-9][A-Z0-9-]{4,39}$/i.test(get('Order ID')) ? get('Order ID') : null;
    if (r.length !== header.length || !order) {
      const reason = order || r.length !== header.length ? `The row has ${r.length} fields and the header ${header.length}.` : 'The Order ID could not be read.';
      file.failed.push({ row, order_id: order, reason });
      if (order) lost.set(order, { row, reason });
      continue;
    }
    if (/cancel/i.test(get('Order Status'))) { file.cancelled++; continue; }
    if (missing(get('Ship Date'))) { file.pending++; continue; }
    const day = shipDay(get('Ship Date'));
    if (!day) {
      const reason = 'The Ship Date could not be read.';
      file.failed.push({ row, order_id: order, reason });
      lost.set(order, { row, reason });
      continue;
    }
    const key = `${order}:${day}`;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { order_id: order, day, placed_at: shipDay(get('Order Date')), rows: [], items: [], bad: new Map() });
    g.rows.push(row);
    // Only the column is named, not its content: in a damaged row that could be anything.
    const cents = (c: Column): number => { const n = toCents(get(c)); if (n == null) g.bad.set(row, `${c} is not an amount.`); return n ?? 0; };
    const qty = Number(get('Quantity'));
    const item: Item = {
      row, asin: get('ASIN'), name: get('Product Name'), qty, unit: cents('Unit Price'), tax: cents('Unit Price Tax'),
      shipping: cents('Shipping Charge'), discount: cents('Total Discounts'), owed: cents('Total Owed'),
    };
    if (!Number.isInteger(qty) || qty < 1) g.bad.set(row, 'Quantity is not a whole number.');
    if (!/^[A-Z0-9]{5,20}$/i.test(item.asin)) g.bad.set(row, 'ASIN could not be read.');
    const cur = get('Currency').toUpperCase();
    if (cur !== 'USD') g.bad.set(row, /^[A-Z]{3}$/.test(cur) ? `The currency is ${cur}, not USD.` : 'The Currency could not be read.');
    g.items.push(item);
  }
  for (const [key, g] of groups) {
    const other = lost.get(g.order_id);
    if (g.bad.size || other) {
      const first = other?.row ?? [...g.bad.keys()][0];
      for (const row of g.rows) file.failed.push({ row, order_id: g.order_id, reason: g.bad.get(row) ?? `Left out with row ${first} of the same order, which could not be read.` });
      continue;
    }
    file.groups.push({ order_id: g.order_id, external_id: key, placed_at: g.placed_at, rows: g.rows, draft: toDraft(g.day, g.items) });
  }
  file.failed.sort((a, b) => a.row - b.row);
  return file;
}

function toDraft(day: string, items: Item[]): ReceiptDraft {
  const lines: LineIn[] = [];
  const base = { item_code: null, code_kind: null, qty: null, qty_unit: null, unit_price_cents: null, applies_to: null, taxable: null } as const;
  const seen = new Map<string, number>();
  for (const x of items) {
    const n = (seen.get(x.asin) ?? 0) + 1;
    seen.set(x.asin, n);
    const name = x.name || x.asin;
    lines.push({ ...base, raw: name, kind: 'item', item_code: x.asin, code_kind: 'asin', description: name.slice(0, 200), qty: x.qty, unit_price_cents: x.unit, line_cents: x.unit * x.qty, line_key: `${x.asin}:${n}` });
    if (x.discount) lines.push({ ...base, raw: 'Total Discounts', kind: 'discount', description: 'Discount', line_cents: -Math.abs(x.discount), applies_to: lines.length });
  }
  const shipping = items.reduce((s, x) => s + x.shipping, 0);
  if (shipping) lines.push({ ...base, raw: 'Shipping Charge', kind: 'fee', description: 'Shipping', line_cents: shipping });
  return {
    chain: 'Amazon', merchant: 'Amazon', store_number: null, location: null, purchased_at: day,
    subtotal_cents: null, tax_cents: items.reduce((s, x) => s + x.tax * x.qty, 0), total_cents: items.reduce((s, x) => s + x.owed, 0),
    currency: 'USD', payment_last4: null, payment_method: null, items_sold: null, lines, warnings: [],
  };
}
