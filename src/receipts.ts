/**
 * Receipts (docs/receipts.md): one shared record of what was bought, feeding
 * both the Kitchen (what we actually paid, per store and product) and Money
 * (store, date, subtotal / tax / total and a budget category per line).
 *
 * This module owns the `receipts` and `receipt_lines` tables in casa.db and
 * the pure arithmetic: the self-check (lines + tax = total), discounts per
 * item, tax allocation and the paid price per unit. Reading a receipt
 * (Costco text parser, Claude vision/PDF) is src/receipts-extract.ts; the
 * HTTP surface is src/receipts-routes.ts.
 *
 * Amounts are integer cents everywhere. A discount is its own line with a
 * NEGATIVE line_cents, pointing at the item it reduces (applies_to); the
 * item's discount_cents is derived from those rows, never typed in twice.
 *
 * The Kitchen catalogue (kitchen_items / kitchen_products / kitchen_price_obs)
 * belongs to another module. Receipts only ever touch it through the two thin
 * hooks below: a LineMatcher that may set item_id / product_id on a line, and
 * a PriceSink that records paid prices from a confirmed receipt.
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class ReceiptError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

export type LineKind = 'item' | 'discount' | 'fee';
export type ReceiptStatus = 'draft' | 'needs_review' | 'confirmed' | 'failed';
export type ReceiptSource = 'photo' | 'pdf' | 'text' | 'manual';

/** One line as read or edited (before it has an id). */
export interface LineIn {
  raw: string;
  kind: LineKind;
  item_code: string | null;
  code_kind: string | null;
  description: string | null;
  qty: number | null;
  qty_unit: string | null;
  unit_price_cents: number | null;
  line_cents: number;
  /** For a discount: the line_no of the item it reduces (null = whole receipt). */
  applies_to: number | null;
  taxable: boolean | null;
  budget_category?: string | null;
  item_id?: number | null;
  product_id?: number | null;
  match_how?: string | null;
  match_confidence?: number | null;
}

/** What an extractor hands back: the receipt header plus its lines, unsaved. */
export interface ReceiptDraft {
  chain: string | null;
  merchant: string | null;
  store_number: string | null;
  location: string | null;
  purchased_at: string | null; // YYYY-MM-DD or YYYY-MM-DDTHH:MM
  subtotal_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  currency: string;
  payment_last4: string | null;
  payment_method: string | null;
  items_sold: number | null;
  lines: LineIn[];
  warnings: string[];
}

export interface Line extends LineIn {
  id: number;
  line_no: number;
  discount_cents: number;
  tax_alloc_cents: number | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
}

export interface Receipt {
  id: number;
  chain: string | null;
  store_id: number | null;
  merchant: string | null;
  store_number: string | null;
  location: string | null;
  purchased_at: string | null;
  subtotal_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  currency: string;
  source: ReceiptSource;
  extractor: string;
  file: string | null;
  file_type: string | null;
  file_sha256: string | null;
  status: ReceiptStatus;
  check_delta_cents: number | null;
  check_notes: string[];
  warnings: string[];
  error: string | null;
  items_sold: number | null;
  payment_last4: string | null;
  payment_method: string | null;
  sure_txn_id: string | null;
  sure_txn: { date: string | null; amount_cents: number | null; name: string | null; linked_by: string | null; linked_at: string | null } | null;
  visibility: 'household' | 'finance';
  uploaded_by: string;
  uploaded_at: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  lines: Line[];
}

/* ------------------------------------------------------------ arithmetic */

/** "12.99", "-3.00", "3.00-", "$1,234.50", 12.99 → cents; null when it is not an amount. */
export function toCents(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  if (typeof v !== 'string') return null;
  let s = v.trim().replace(/[$,\s]/g, '');
  if (!s) return null;
  let neg = false;
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.startsWith('(') && s.endsWith(')')) { neg = true; s = s.slice(1, -1); }
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0'));
  return neg ? -cents : cents;
}

export const fmtCents = (c: number | null | undefined): string =>
  c == null ? '—' : `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;

export interface CheckResult {
  /** lines + tax − total; 0 means the receipt adds up. null when there is no total to check against. */
  delta_cents: number | null;
  ok: boolean;
  notes: string[];
}

/**
 * The arithmetic self-check: Σ line_cents (items and fees positive,
 * discounts negative) + tax must equal the total exactly. The subtotal, when
 * printed, must equal Σ lines too. Any failure is a note a person can read;
 * `ok` is false and the receipt cannot be confirmed until it adds up.
 */
export function checkReceipt(d: Pick<ReceiptDraft, 'lines' | 'subtotal_cents' | 'tax_cents' | 'total_cents' | 'items_sold'>): CheckResult {
  const notes: string[] = [];
  const sum = d.lines.reduce((s, l) => s + (Number.isInteger(l.line_cents) ? l.line_cents : 0), 0);
  const bad = d.lines.filter((l) => !Number.isInteger(l.line_cents));
  if (bad.length) notes.push(`${bad.length} line(s) have no amount.`);
  if (!d.lines.length) notes.push('No lines were read.');
  if (d.subtotal_cents != null && d.subtotal_cents !== sum) {
    notes.push(`The lines add up to ${fmtCents(sum)} but the subtotal says ${fmtCents(d.subtotal_cents)} (off by ${fmtCents(sum - d.subtotal_cents)}).`);
  }
  if (d.total_cents == null) {
    notes.push('No total was read, so the receipt cannot be checked.');
    return { delta_cents: null, ok: false, notes };
  }
  if (d.tax_cents == null) notes.push('No tax line was read (counted as $0.00).');
  const delta = sum + (d.tax_cents ?? 0) - d.total_cents;
  if (delta !== 0) {
    notes.push(`Lines ${fmtCents(sum)} + tax ${fmtCents(d.tax_cents ?? 0)} = ${fmtCents(sum + (d.tax_cents ?? 0))}, but the total is ${fmtCents(d.total_cents)} (off by ${fmtCents(delta)}).`);
  }
  if (d.items_sold != null) {
    const counted = d.lines.filter((l) => l.kind === 'item')
      .reduce((s, l) => s + (l.qty != null && !l.qty_unit && Number.isInteger(l.qty) ? l.qty : 1), 0);
    if (counted !== d.items_sold) notes.push(`The receipt says ${d.items_sold} items sold; ${counted} were read.`);
  }
  const ok = delta === 0 && !bad.length && d.lines.length > 0
    && (d.subtotal_cents == null || d.subtotal_cents === sum);
  return { delta_cents: delta, ok, notes };
}

/** Per item line_no: the total of the discount rows that point at it (a positive number). */
export function discountsByItem(lines: Pick<LineIn, 'kind' | 'applies_to' | 'line_cents'>[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const l of lines) {
    if (l.kind !== 'discount' || l.applies_to == null) continue;
    out.set(l.applies_to, (out.get(l.applies_to) ?? 0) + Math.abs(l.line_cents));
  }
  return out;
}

/**
 * Spread the tax over the lines it belongs to, by largest remainder, so the
 * shares add up to the tax exactly. Taxable lines when any are marked,
 * otherwise every item/fee line. Keyed by line_no; amounts net of discounts.
 */
export function allocateTax(lines: (Pick<LineIn, 'kind' | 'taxable' | 'line_cents'> & { line_no: number })[], tax: number | null, discounts: Map<number, number>): Map<number, number> {
  const out = new Map<number, number>();
  if (!tax) return out;
  const goods = lines.filter((l) => l.kind !== 'discount');
  const marked = goods.some((l) => l.taxable === true);
  const base = goods.filter((l) => (marked ? l.taxable === true : true))
    .map((l) => ({ no: l.line_no, net: Math.max(0, l.line_cents - (discounts.get(l.line_no) ?? 0)) }))
    .filter((b) => b.net > 0);
  const total = base.reduce((s, b) => s + b.net, 0);
  if (!total) return out;
  const shares = base.map((b) => { const exact = (tax * b.net) / total; return { no: b.no, floor: Math.floor(exact), rem: exact - Math.floor(exact) }; });
  let left = tax - shares.reduce((s, x) => s + x.floor, 0);
  for (const x of [...shares].sort((a, b) => b.rem - a.rem)) { if (left <= 0) break; x.floor++; left--; }
  for (const x of shares) out.set(x.no, x.floor);
  return out;
}

/** What one unit actually cost: (line − its discounts) / qty, in cents. */
export function paidUnitCents(l: { line_cents: number; discount_cents: number; qty: number | null }): number | null {
  const q = l.qty && l.qty > 0 ? l.qty : 1;
  const net = l.line_cents - l.discount_cents;
  return net >= 0 ? Math.round(net / q) : null;
}

/** Keep the last four digits of a card and nothing else. */
export function last4(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = String(v).replace(/\D/g, '');
  return d.length >= 4 ? d.slice(-4) : null;
}

/** Mask anything that looks like a card or member number inside raw receipt text. */
export function scrubRaw(s: string): string {
  return s
    .replace(/[X*#]{4,}[\s-]*(\d{4})\b/gi, '****$1')
    .replace(/\b\d{13,19}\b/g, (m) => `****${m.slice(-4)}`)
    .replace(/\b(member|mbr)\s*#?\s*\d{6,}/gi, '$1 ****');
}

export const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

const isoNow = () => new Date().toISOString();

/* ---------------------------------------------------- kitchen hooks */

/** Sets item_id / product_id on a line (the Kitchen catalogue owns how). */
export type LineMatcher = (line: LineIn, ctx: { chain: string | null }) =>
  { item_id: number | null; product_id: number | null; how: string; confidence: number | null } | null;

export interface PaidObservation {
  receipt_line_id: number;
  item_id: number | null;
  product_id: number | null;
  store_id: number | null;
  price_cents: number;
  observed_at: string;
  observed_by: string;
}

/** Records paid prices from a confirmed receipt; says what it did not record and why. */
export interface PriceSink {
  record(receiptId: number, obs: PaidObservation[]): { written: number; skipped: string | null };
  /** Removes what record() wrote for these lines (a receipt reopened or deleted). */
  forget(lineIds: number[]): void;
}

/**
 * The default sink: kitchen_price_obs (owned by the Kitchen catalogue) as
 * kind='paid', source='receipt', receipt_line_id set. Until that table
 * exists it writes nothing and says so; prices stay readable from
 * receipt_lines meanwhile (Receipts.paidPrices).
 */
export function kitchenPriceSink(db: Database.Database): PriceSink {
  const has = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kitchen_price_obs'").get();
  return {
    record(_receiptId, obs) {
      if (!has()) return { written: 0, skipped: 'The Kitchen price list (kitchen_price_obs) is not there yet; prices are kept on the receipt lines.' };
      const usable = obs.filter((o) => o.item_id != null || o.product_id != null);
      if (!usable.length) return { written: 0, skipped: obs.length ? 'No line is matched to a Kitchen item yet, so no price was recorded.' : null };
      try {
        const ins = db.prepare(`INSERT INTO kitchen_price_obs (product_id, item_id, store_id, price_cents, kind, source, receipt_line_id, observed_at, observed_by)
          VALUES (?, ?, ?, ?, 'paid', 'receipt', ?, ?, ?)`);
        db.transaction(() => {
          this.forget(usable.map((o) => o.receipt_line_id));
          for (const o of usable) ins.run(o.product_id, o.item_id, o.store_id, o.price_cents, o.receipt_line_id, o.observed_at, o.observed_by);
        })();
      } catch (e) {
        return { written: 0, skipped: `Could not record prices in the Kitchen price list: ${String((e as Error).message).slice(0, 200)}` };
      }
      const unmatched = obs.length - usable.length;
      return { written: usable.length, skipped: unmatched ? `${unmatched} line(s) are not matched to a Kitchen item yet.` : null };
    },
    forget(lineIds) {
      if (!lineIds.length || !has()) return;
      const del = db.prepare("DELETE FROM kitchen_price_obs WHERE source = 'receipt' AND receipt_line_id = ?");
      for (const id of lineIds) del.run(id);
    },
  };
}

/* ------------------------------------------------------------ the store */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT, store_id INTEGER, merchant TEXT,
  purchased_at TEXT, subtotal_cents INTEGER, tax_cents INTEGER, total_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'USD',
  source TEXT NOT NULL, extractor TEXT NOT NULL,
  file TEXT, file_sha256 TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft',
  check_delta_cents INTEGER, sure_txn_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'household',
  uploaded_by TEXT NOT NULL, uploaded_at TEXT NOT NULL,
  confirmed_by TEXT, confirmed_at TEXT
);
CREATE TABLE IF NOT EXISTS receipt_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL, raw TEXT NOT NULL,
  item_code TEXT, code_kind TEXT, description TEXT,
  qty REAL, unit_price_cents INTEGER, line_cents INTEGER,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  taxable INTEGER, tax_alloc_cents INTEGER,
  item_id INTEGER, product_id INTEGER, match_how TEXT, match_confidence REAL,
  budget_category TEXT, confirmed_by TEXT, confirmed_at TEXT,
  UNIQUE (receipt_id, line_no)
);
CREATE INDEX IF NOT EXISTS receipt_lines_code ON receipt_lines(code_kind, item_code);
CREATE INDEX IF NOT EXISTS receipts_purchased ON receipts(purchased_at);
`;

/** Columns beyond the SUMMARY.md proposal, added in place on older databases. */
const EXTRA_COLS: Record<string, Record<string, string>> = {
  receipts: {
    store_number: 'TEXT', location: 'TEXT', payment_last4: 'TEXT', payment_method: 'TEXT',
    items_sold: 'INTEGER', file_type: 'TEXT', warnings: 'TEXT', check_notes: 'TEXT', error: 'TEXT',
    sure_txn_date: 'TEXT', sure_txn_amount_cents: 'INTEGER', sure_txn_name: 'TEXT',
    sure_linked_by: 'TEXT', sure_linked_at: 'TEXT',
  },
  receipt_lines: { kind: "TEXT NOT NULL DEFAULT 'item'", applies_to: 'INTEGER', qty_unit: 'TEXT' },
};

const json = (s: unknown): string[] => { try { const v = JSON.parse(String(s ?? '[]')); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

export interface NewReceipt {
  source: ReceiptSource;
  extractor: string;
  file: string | null;
  file_type: string | null;
  file_sha256: string | null;
  visibility: 'household' | 'finance';
  uploaded_by: string;
}

export class Receipts {
  readonly db: Database.Database;
  readonly filesDir: string;
  matcher: LineMatcher | null;
  sink: PriceSink;

  constructor(opts: { dataDir: string; matcher?: LineMatcher | null; sink?: PriceSink }) {
    this.db = new Database(join(opts.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    for (const [table, cols] of Object.entries(EXTRA_COLS)) {
      const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      for (const [c, type] of Object.entries(cols)) if (!have.has(c)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${type}`);
    }
    this.db.pragma('foreign_keys = ON');
    this.filesDir = join(opts.dataDir, 'receipts');
    if (!existsSync(this.filesDir)) mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    this.matcher = opts.matcher ?? null;
    this.sink = opts.sink ?? kitchenPriceSink(this.db);
  }

  close(): void { this.db.close(); }

  bySha(sha: string): { id: number; status: ReceiptStatus } | null {
    return (this.db.prepare('SELECT id, status FROM receipts WHERE file_sha256 = ?').get(sha) as { id: number; status: ReceiptStatus }) ?? null;
  }

  /** A new receipt row with no lines yet (status draft until a draft or a failure is written). */
  create(n: NewReceipt): number {
    const r = this.db.prepare(`INSERT INTO receipts (source, extractor, file, file_type, file_sha256, status, visibility, uploaded_by, uploaded_at)
      VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?)`).run(n.source, n.extractor, n.file, n.file_type, n.file_sha256, n.visibility, n.uploaded_by, isoNow());
    return Number(r.lastInsertRowid);
  }

  /** Reading failed: keep the row (and the original) with the reason, visibly. */
  fail(id: number, extractor: string, reason: string): void {
    this.db.prepare("UPDATE receipts SET status = 'failed', extractor = ?, error = ? WHERE id = ? AND status != 'confirmed'").run(extractor, reason, id);
  }

  /** Normalise lines from a person or an extractor: numbering, discount targets, scrubbing. */
  private cleanLines(lines: LineIn[]): (LineIn & { line_no: number })[] {
    const out = lines.map((l, i) => ({ ...l, line_no: i + 1, raw: scrubRaw(String(l.raw ?? '').slice(0, 500)) }));
    const nos = new Set(out.map((l) => l.line_no));
    for (const l of out) {
      if (l.kind !== 'discount') l.applies_to = null;
      else {
        if (l.line_cents > 0) l.line_cents = -l.line_cents; // a discount always reduces
        if (l.applies_to != null && !nos.has(l.applies_to)) l.applies_to = null;
      }
    }
    return out;
  }

  /**
   * Write a draft (from an extractor or a person's edit): header, lines, the
   * self-check. Replaces all lines; refuses on a confirmed receipt.
   * Returns the check so the caller can show it.
   */
  saveDraft(id: number, d: ReceiptDraft, opts: { extractor?: string; by?: string; finance?: boolean; keepFinanceFrom?: Receipt | null } = {}): CheckResult {
    const cur = this.db.prepare('SELECT status FROM receipts WHERE id = ?').get(id) as { status: ReceiptStatus } | undefined;
    if (!cur) throw new ReceiptError(404, 'No such receipt.');
    if (cur.status === 'confirmed') throw new ReceiptError(409, 'This receipt is confirmed. Reopen it to edit.');
    const lines = this.cleanLines(d.lines);
    // A person without Money access edits lines but never sees or sets the
    // budget categories; theirs are carried over from the stored lines by line text.
    if (opts.keepFinanceFrom) {
      const prev = new Map(opts.keepFinanceFrom.lines.map((l) => [l.raw, l.budget_category] as const));
      for (const l of lines) l.budget_category = prev.get(l.raw) ?? null;
    }
    // Remembered categories and the catalogue match, for lines that have none.
    for (const l of lines) {
      if (l.kind === 'item' && l.budget_category == null) l.budget_category = this.rememberedCategory(d.chain, l);
      if (l.kind === 'item' && l.item_id == null && l.product_id == null && this.matcher) {
        try {
          const m = this.matcher(l, { chain: d.chain });
          if (m) Object.assign(l, { item_id: m.item_id, product_id: m.product_id, match_how: m.how, match_confidence: m.confidence });
        } catch { /* a matcher failure leaves the line unmatched; it is not a reading failure */ }
      }
    }
    const check = checkReceipt({ ...d, lines });
    const disc = discountsByItem(lines);
    const status: ReceiptStatus = check.ok ? 'draft' : 'needs_review';
    this.db.transaction(() => {
      this.db.prepare(`UPDATE receipts SET chain = ?, merchant = ?, store_number = ?, location = ?, purchased_at = ?,
          subtotal_cents = ?, tax_cents = ?, total_cents = ?, currency = ?, items_sold = ?,
          payment_last4 = COALESCE(?, payment_last4), payment_method = COALESCE(?, payment_method),
          status = ?, check_delta_cents = ?, check_notes = ?, warnings = ?, error = NULL,
          extractor = COALESCE(?, extractor)
        WHERE id = ?`).run(
        d.chain, d.merchant, d.store_number, d.location, d.purchased_at,
        d.subtotal_cents, d.tax_cents, d.total_cents, d.currency || 'USD', d.items_sold,
        d.payment_last4 ? last4(d.payment_last4) : null, d.payment_method,
        status, check.delta_cents, JSON.stringify(check.notes), JSON.stringify(d.warnings ?? []),
        opts.extractor ?? null, id);
      this.db.prepare('DELETE FROM receipt_lines WHERE receipt_id = ?').run(id);
      const ins = this.db.prepare(`INSERT INTO receipt_lines (receipt_id, line_no, raw, kind, item_code, code_kind, description, qty, qty_unit,
          unit_price_cents, line_cents, discount_cents, applies_to, taxable, item_id, product_id, match_how, match_confidence, budget_category)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const l of lines) {
        ins.run(id, l.line_no, l.raw, l.kind, l.item_code, l.code_kind, l.description, l.qty, l.qty_unit,
          l.unit_price_cents, l.line_cents, l.kind === 'item' ? (disc.get(l.line_no) ?? 0) : 0, l.applies_to,
          l.taxable == null ? null : l.taxable ? 1 : 0, l.item_id ?? null, l.product_id ?? null,
          l.match_how ?? null, l.match_confidence ?? null, l.budget_category ?? null);
      }
    })();
    return check;
  }

  /** The category this item was given on an earlier confirmed receipt of the same chain. */
  private rememberedCategory(chain: string | null, l: LineIn): string | null {
    const row = l.item_code
      ? this.db.prepare(`SELECT budget_category FROM receipt_lines rl JOIN receipts r ON r.id = rl.receipt_id
          WHERE r.status = 'confirmed' AND rl.item_code = ? AND COALESCE(r.chain,'') = COALESCE(?, '') AND rl.budget_category IS NOT NULL
          ORDER BY r.confirmed_at DESC LIMIT 1`).get(l.item_code, chain)
      : l.description
        ? this.db.prepare(`SELECT budget_category FROM receipt_lines rl JOIN receipts r ON r.id = rl.receipt_id
          WHERE r.status = 'confirmed' AND rl.description = ? AND rl.budget_category IS NOT NULL
          ORDER BY r.confirmed_at DESC LIMIT 1`).get(l.description)
        : null;
    return (row as { budget_category: string } | undefined)?.budget_category ?? null;
  }

  get(id: number): Receipt | null {
    const r = this.db.prepare('SELECT * FROM receipts WHERE id = ?').get(id) as Record<string, any> | undefined;
    if (!r) return null;
    const lines = (this.db.prepare('SELECT * FROM receipt_lines WHERE receipt_id = ? ORDER BY line_no').all(id) as Record<string, any>[]).map(rowLine);
    return rowReceipt(r, lines);
  }

  /** Newest first, without lines. */
  list(opts: { finance: boolean; limit?: number; month?: string | null }): Omit<Receipt, 'lines'>[] & { line_count?: number }[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (!opts.finance) where.push("visibility = 'household'");
    if (opts.month) { where.push("substr(COALESCE(purchased_at, uploaded_at), 1, 7) = ?"); args.push(opts.month); }
    const rows = this.db.prepare(`SELECT r.*, (SELECT COUNT(*) FROM receipt_lines l WHERE l.receipt_id = r.id AND l.kind = 'item') AS line_count
      FROM receipts r ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(purchased_at, uploaded_at) DESC, id DESC LIMIT ?`).all(...args, Math.min(Math.max(opts.limit ?? 100, 1), 500)) as Record<string, any>[];
    return rows.map((r) => { const { lines: _l, ...rest } = rowReceipt(r, []); return { ...rest, line_count: Number(r.line_count) }; }) as any;
  }

  setVisibility(id: number, v: 'household' | 'finance'): void {
    this.db.prepare('UPDATE receipts SET visibility = ? WHERE id = ?').run(v, id);
  }

  /** Match (Kitchen) and budget category (Money) on one line; allowed on confirmed receipts too. */
  setLine(id: number, lineNo: number, patch: { item_id?: number | null; product_id?: number | null; budget_category?: string | null }, by: string): Line | null {
    const l = this.db.prepare('SELECT * FROM receipt_lines WHERE receipt_id = ? AND line_no = ?').get(id, lineNo) as Record<string, any> | undefined;
    if (!l) return null;
    const sets: string[] = []; const args: unknown[] = [];
    if ('item_id' in patch || 'product_id' in patch) {
      sets.push('item_id = ?', 'product_id = ?', 'match_how = ?', 'match_confidence = ?');
      const item = 'item_id' in patch ? patch.item_id ?? null : l.item_id;
      const prod = 'product_id' in patch ? patch.product_id ?? null : l.product_id;
      args.push(item, prod, item == null && prod == null ? null : 'manual', item == null && prod == null ? null : 1);
    }
    if ('budget_category' in patch) { sets.push('budget_category = ?'); args.push(patch.budget_category ?? null); }
    if (!sets.length) return rowLine(l);
    this.db.prepare(`UPDATE receipt_lines SET ${sets.join(', ')} WHERE id = ?`).run(...args, l.id);
    const r = this.get(id)!;
    // A confirmed receipt's prices follow its matches.
    if (r.status === 'confirmed' && ('item_id' in patch || 'product_id' in patch)) this.recordPrices(r, by);
    return r.lines.find((x) => x.line_no === lineNo) ?? null;
  }

  /**
   * Save for good: only a receipt that adds up. Stamps the lines, allocates
   * tax for budgeting and records the paid prices through the sink.
   */
  confirm(id: number, by: string): { receipt: Receipt; prices: { written: number; skipped: string | null } } {
    const r = this.get(id);
    if (!r) throw new ReceiptError(404, 'No such receipt.');
    if (r.status === 'confirmed') throw new ReceiptError(409, 'This receipt is already confirmed.');
    if (r.status === 'failed') throw new ReceiptError(409, `This receipt could not be read: ${r.error ?? 'unknown reason'}. Try again or type the lines in.`);
    const check = checkReceipt(r);
    if (!check.ok) throw new ReceiptError(409, `The receipt does not add up yet: ${check.notes.join(' ')} Fix the lines (or add one for what is missing) before saving.`, { check });
    if (!r.purchased_at) throw new ReceiptError(409, 'The receipt has no date. Add the purchase date before saving.');
    const disc = discountsByItem(r.lines);
    const tax = allocateTax(r.lines, r.tax_cents, disc);
    const now = isoNow();
    this.db.transaction(() => {
      const up = this.db.prepare('UPDATE receipt_lines SET tax_alloc_cents = ?, confirmed_by = ?, confirmed_at = ? WHERE id = ?');
      for (const l of r.lines) up.run(l.kind === 'discount' ? null : (tax.get(l.line_no) ?? 0), by, now, l.id);
      this.db.prepare("UPDATE receipts SET status = 'confirmed', confirmed_by = ?, confirmed_at = ?, check_delta_cents = 0 WHERE id = ?").run(by, now, id);
    })();
    const done = this.get(id)!;
    return { receipt: done, prices: this.recordPrices(done, by) };
  }

  /** Back to draft for editing; its recorded prices are withdrawn until it is confirmed again. */
  reopen(id: number): Receipt {
    const r = this.get(id);
    if (!r) throw new ReceiptError(404, 'No such receipt.');
    if (r.status !== 'confirmed') throw new ReceiptError(409, 'Only a confirmed receipt can be reopened.');
    this.sink.forget(r.lines.map((l) => l.id));
    this.db.prepare("UPDATE receipts SET status = 'draft', confirmed_by = NULL, confirmed_at = NULL WHERE id = ?").run(id);
    this.db.prepare('UPDATE receipt_lines SET confirmed_by = NULL, confirmed_at = NULL, tax_alloc_cents = NULL WHERE receipt_id = ?').run(id);
    return this.get(id)!;
  }

  /** Delete the row and its lines; returns the stored file name so the caller can remove it. */
  delete(id: number): { file: string | null } | null {
    const r = this.get(id);
    if (!r) return null;
    this.sink.forget(r.lines.map((l) => l.id));
    this.db.prepare('DELETE FROM receipts WHERE id = ?').run(id);
    const still = r.file ? this.db.prepare('SELECT 1 FROM receipts WHERE file = ?').get(r.file) : null;
    return { file: still ? null : r.file };
  }

  private recordPrices(r: Receipt, by: string): { written: number; skipped: string | null } {
    const obs: PaidObservation[] = [];
    for (const l of r.lines) {
      if (l.kind !== 'item') continue;
      const price = paidUnitCents(l);
      if (price == null) continue;
      obs.push({
        receipt_line_id: l.id, item_id: l.item_id ?? null, product_id: l.product_id ?? null, store_id: r.store_id,
        price_cents: price, observed_at: r.purchased_at ?? r.uploaded_at, observed_by: by,
      });
    }
    try { return this.sink.record(r.id, obs); } catch (e) { return { written: 0, skipped: `Prices were not recorded: ${String((e as Error).message).slice(0, 200)}` }; }
  }

  /**
   * What we actually paid, newest first, from confirmed receipts: per line,
   * the store, the date and the paid unit price after its discounts. Filter
   * by item code, Kitchen item/product, or words in the description.
   */
  paidPrices(q: { code?: string | null; item_id?: number | null; product_id?: number | null; text?: string | null; limit?: number; finance: boolean }): {
    receipt_id: number; line_no: number; chain: string | null; merchant: string | null; location: string | null; purchased_at: string | null;
    item_code: string | null; description: string | null; qty: number | null; qty_unit: string | null;
    line_cents: number; discount_cents: number; paid_unit_cents: number | null; item_id: number | null; product_id: number | null;
  }[] {
    const where = ["r.status = 'confirmed'", "l.kind = 'item'"]; const args: unknown[] = [];
    if (!q.finance) where.push("r.visibility = 'household'");
    if (q.code) { where.push('l.item_code = ?'); args.push(q.code); }
    if (q.item_id) { where.push('l.item_id = ?'); args.push(q.item_id); }
    if (q.product_id) { where.push('l.product_id = ?'); args.push(q.product_id); }
    if (q.text) { where.push("(l.description LIKE ? ESCAPE '\\' OR l.raw LIKE ? ESCAPE '\\')"); const t = `%${q.text.replace(/[%_\\]/g, (c) => `\\${c}`)}%`; args.push(t, t); }
    const rows = this.db.prepare(`SELECT l.*, r.chain, r.merchant, r.location, r.purchased_at FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
      WHERE ${where.join(' AND ')} ORDER BY r.purchased_at DESC, l.line_no LIMIT ?`).all(...args, Math.min(Math.max(q.limit ?? 100, 1), 500)) as Record<string, any>[];
    return rows.map((x) => ({
      receipt_id: x.receipt_id, line_no: x.line_no, chain: x.chain, merchant: x.merchant, location: x.location, purchased_at: x.purchased_at,
      item_code: x.item_code, description: x.description, qty: x.qty, qty_unit: x.qty_unit,
      line_cents: x.line_cents, discount_cents: x.discount_cents,
      paid_unit_cents: paidUnitCents({ line_cents: x.line_cents, discount_cents: x.discount_cents, qty: x.qty }),
      item_id: x.item_id, product_id: x.product_id,
    }));
  }

  /** Money: confirmed receipts of one month, spend per budget category (net of discounts, tax shared out). */
  monthSummary(month: string): {
    month: string; receipts: number; total_cents: number; tax_cents: number;
    categories: { category: string | null; cents: number; lines: number }[];
  } {
    const rs = this.db.prepare("SELECT id, total_cents, tax_cents FROM receipts WHERE status = 'confirmed' AND substr(purchased_at, 1, 7) = ?").all(month) as { id: number; total_cents: number; tax_cents: number }[];
    const cats = this.db.prepare(`SELECT l.budget_category AS category,
        SUM(l.line_cents - l.discount_cents + COALESCE(l.tax_alloc_cents, 0)) AS cents, COUNT(*) AS lines
      FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
      WHERE r.status = 'confirmed' AND substr(r.purchased_at, 1, 7) = ? AND l.kind != 'discount'
      GROUP BY l.budget_category ORDER BY cents DESC`).all(month) as { category: string | null; cents: number; lines: number }[];
    // Discounts with no item (a whole-receipt coupon) land in their own row so the sum still equals the totals.
    const loose = this.db.prepare(`SELECT COALESCE(SUM(l.line_cents), 0) AS c FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
      WHERE r.status = 'confirmed' AND substr(r.purchased_at, 1, 7) = ? AND l.kind = 'discount' AND l.applies_to IS NULL`).get(month) as { c: number };
    if (loose.c) cats.push({ category: 'Receipt discounts', cents: loose.c, lines: 0 });
    return {
      month, receipts: rs.length,
      total_cents: rs.reduce((s, r) => s + (r.total_cents ?? 0), 0),
      tax_cents: rs.reduce((s, r) => s + (r.tax_cents ?? 0), 0),
      categories: cats,
    };
  }

  linkSure(id: number, txn: { id: string; date: string | null; amount_cents: number | null; name: string | null } | null, by: string): Receipt {
    const r = this.get(id);
    if (!r) throw new ReceiptError(404, 'No such receipt.');
    if (txn) {
      const other = this.db.prepare('SELECT id FROM receipts WHERE sure_txn_id = ? AND id != ?').get(txn.id, id) as { id: number } | undefined;
      if (other) throw new ReceiptError(409, `That transaction is already linked to receipt ${other.id}.`);
      this.db.prepare(`UPDATE receipts SET sure_txn_id = ?, sure_txn_date = ?, sure_txn_amount_cents = ?, sure_txn_name = ?, sure_linked_by = ?, sure_linked_at = ? WHERE id = ?`)
        .run(txn.id, txn.date, txn.amount_cents, txn.name, by, isoNow(), id);
    } else {
      this.db.prepare(`UPDATE receipts SET sure_txn_id = NULL, sure_txn_date = NULL, sure_txn_amount_cents = NULL, sure_txn_name = NULL, sure_linked_by = NULL, sure_linked_at = NULL WHERE id = ?`).run(id);
    }
    return this.get(id)!;
  }

  linkedTxnIds(): Map<string, number> {
    const rows = this.db.prepare('SELECT id, sure_txn_id FROM receipts WHERE sure_txn_id IS NOT NULL').all() as { id: number; sure_txn_id: string }[];
    return new Map(rows.map((r) => [r.sure_txn_id, r.id]));
  }
}

function rowLine(l: Record<string, any>): Line {
  return {
    id: l.id, line_no: l.line_no, raw: l.raw, kind: (l.kind ?? 'item') as LineKind,
    item_code: l.item_code, code_kind: l.code_kind, description: l.description,
    qty: l.qty, qty_unit: l.qty_unit, unit_price_cents: l.unit_price_cents, line_cents: l.line_cents,
    discount_cents: l.discount_cents ?? 0, applies_to: l.applies_to,
    taxable: l.taxable == null ? null : !!l.taxable, tax_alloc_cents: l.tax_alloc_cents,
    item_id: l.item_id, product_id: l.product_id, match_how: l.match_how, match_confidence: l.match_confidence,
    budget_category: l.budget_category, confirmed_by: l.confirmed_by, confirmed_at: l.confirmed_at,
  };
}

function rowReceipt(r: Record<string, any>, lines: Line[]): Receipt {
  return {
    id: r.id, chain: r.chain, store_id: r.store_id, merchant: r.merchant, store_number: r.store_number, location: r.location,
    purchased_at: r.purchased_at, subtotal_cents: r.subtotal_cents, tax_cents: r.tax_cents, total_cents: r.total_cents,
    currency: r.currency, source: r.source, extractor: r.extractor, file: r.file, file_type: r.file_type, file_sha256: r.file_sha256,
    status: r.status, check_delta_cents: r.check_delta_cents, check_notes: json(r.check_notes), warnings: json(r.warnings), error: r.error,
    items_sold: r.items_sold, payment_last4: r.payment_last4, payment_method: r.payment_method,
    sure_txn_id: r.sure_txn_id,
    sure_txn: r.sure_txn_id ? { date: r.sure_txn_date, amount_cents: r.sure_txn_amount_cents, name: r.sure_txn_name, linked_by: r.sure_linked_by, linked_at: r.sure_linked_at } : null,
    visibility: r.visibility === 'finance' ? 'finance' : 'household',
    uploaded_by: r.uploaded_by, uploaded_at: r.uploaded_at, confirmed_by: r.confirmed_by, confirmed_at: r.confirmed_at,
    lines,
  };
}

/** The receipt as a person without Money access sees it: no payment card, no budget categories, no bank link. */
export function householdView(r: Receipt): Receipt {
  return {
    ...r, payment_last4: null, payment_method: null, sure_txn_id: null, sure_txn: null,
    lines: r.lines.map((l) => ({ ...l, budget_category: null })),
  };
}
