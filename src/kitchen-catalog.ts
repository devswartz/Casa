/**
 * The Kitchen catalogue (docs/kitchen.md "Catalogue, stores and prices"):
 * canonical items and their aliases, stores, products (a concrete pack at a
 * chain), price observations, and the rich detail on each shopping-list row
 * (item, product, store, estimated price, where it came from, its history).
 *
 * Casa is the source of truth: the list row holds every detail; Alexa only
 * mirrors its name (src/kitchen-alexa.ts).
 *
 * Resolving text to an item is deterministic first (exact name or alias,
 * then the plain name of src/kitchen-names.ts, then a strict fuzzy match). A
 * matched row takes its item's name, so the same thing reads the same on
 * every list; the words as typed stay in match_info.typed. What the rules
 * cannot place goes to Claude (src/kitchen-normalize.ts): a sure answer is
 * applied, anything less is a suggestion a person confirms. Either writes an
 * alias, so the same words never need asking again.
 *
 * Shares casa.db with Kitchen. Receipts (another area) write paid prices
 * through `addPrice({kind: 'paid', source: 'receipt', receipt_line_id})`.
 */
import { LlmSpend, type Tokens } from './llm-spend.js';
import type Database from 'better-sqlite3';
import { CATEGORIES, KitchenError, categoryFor, joinNotes, mergeQty, nameKey, parseListLine, plainKeys, plainLine, plainName, type ItemKeys, type ShoppingItem } from './kitchen.js';
import type { LineMatcher, PriceSink } from './receipts.js';
import { sizedGoods } from './kitchen-names.js';
import { formatCents, formatUnitPrice, packFrom, parsePackSize, toBase, unitPriceMicro, convertUnitPrice, type PackDim } from './kitchen-pack.js';

/* ------------------------------------------------------------ pure logic */

/** The pack size in a name; the size of a bag or a pan is not one. */
const packIn = (s: string) => parsePackSize(sizedGoods(s)?.bare ?? s);
/** A name without an amount in brackets: "Milk (1 gal)" → "Milk" (the old one-way Alexa format). */
export const stripAmount = (s: string) => String(s ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();

const bigrams = (s: string) => {
  const t = ` ${s} `; const out = new Map<string, number>();
  for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); out.set(g, (out.get(g) ?? 0) + 1); }
  return out;
};

/** 0..1: how alike two name keys are (bigram Dice, lifted when one's words contain the other's). */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a); const B = bigrams(b);
  let both = 0; let total = 0;
  for (const [g, n] of A) { both += Math.min(n, B.get(g) ?? 0); total += n; }
  for (const n of B.values()) total += n;
  let dice = (2 * both) / total;
  const wa = a.split(' '); const wb = b.split(' ');
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (short.every((w) => long.includes(w))) dice = Math.max(dice, 0.6 + 0.3 * (short.length / long.length));
  return Math.round(dice * 1000) / 1000;
}

export interface Candidate { item_id: number; name: string; score: number }

/** The best fuzzy candidates for a key among [key, item] entries (an item once, at its best score). */
export function fuzzyCandidates(key: string, entries: Array<{ key: string; item_id: number; name: string }>, n = 5, min = 0.5): Candidate[] {
  const best = new Map<number, Candidate>();
  for (const e of entries) {
    const score = similarity(key, e.key);
    if (score < min) continue;
    const have = best.get(e.item_id);
    if (!have || score > have.score) best.set(e.item_id, { item_id: e.item_id, name: e.name, score });
  }
  return [...best.values()].sort((x, y) => y.score - x.score || x.name.localeCompare(y.name)).slice(0, n);
}

/** Fuzzy is applied on its own only when it is near-certain and alone. */
export const FUZZY_AUTO = 0.9;
export const FUZZY_GAP = 0.25;

export type Resolution =
  | { state: 'exact'; item_id: number; name: string; via: 'name' | 'alias' | 'stripped' | 'fuzzy'; attrs: string[]; candidates: Candidate[] }
  | { state: 'unmatched'; candidates: Candidate[]; attrs: string[] };

/* ---------------------------------------------------------------- types */

export interface Item { id: number; name: string; name_key: string; category: string | null; dimension: PackDim | null; density_g_per_ml: number | null; staple: number; created_by: string; created_at: string }
/** A store is just a name ("Costco", "Walmart"). */
export interface Store { id: number; name: string; active: number; sort: number }
export interface Product { id: number; item_id: number; chain: string; label: string; brand: string | null; variant: string | null; size_qty: number | null; size_unit: string | null; pack_count: number; source: string }
export interface PriceObs { id: number; product_id: number | null; item_id: number; store_id: number | null; price_cents: number; promo: number; unit_price_micro: number | null; unit_dim: PackDim | null; kind: string; source: string; receipt_line_id: number | null; observed_at: string; observed_by: string | null; size_qty: number | null; size_unit: string | null; pack_count: number | null; qty: number | null; data_use: string | null; policy_ref: string | null }
export interface Offer { store_id: number; product_id: number | null; unit_price_micro: number; dim: PackDim; price_cents: number; kind: string; observed_at: string; label: string | null }

export const PRICE_KINDS = ['paid', 'shelf', 'listed', 'estimate'] as const;
export const ORIGINS = ['ui', 'recipe', 'plan', 'alexa', 'receipt', 'api'] as const;
export const CHAINS = ['costco', 'kroger', 'walmart', 'amazon', 'aldi', 'target', 'other'] as const;

/**
 * What a source's prices may be used for, decided by the source alone and
 * never by the caller. Only the household's own data (receipts, check-offs,
 * what a person typed or captured) is compared; any other source is shown and
 * no more until its terms have been read and it is added here. null = casa may
 * not keep prices from it at all.
 */
export function dataUse(source: string): { data_use: 'compare' | 'display_only'; policy_ref: string } | null {
  if (source === 'adapter:kroger_api') return null;
  return ['receipt', 'checkoff', 'manual', 'user_capture'].includes(source)
    ? { data_use: 'compare', policy_ref: 'own-data' } : { data_use: 'display_only', policy_ref: 'not-reviewed' };
}

/** Why a recorded price is not compared, or null when it is. No data_use counts as display only. */
export const notCompared = (use: string | null): string | null =>
  use === 'compare' ? null : use === 'no_store' ? 'not compared: this source may not be kept' : 'shown only, not compared';

/** Prices older than this give no estimate (they still show, with their age). */
export const FRESH_DAYS = 180;

/** The chain a store name belongs to, for receipts and products ("Costco Pewaukee" → costco); never asked of a person. */
export function chainOf(name: string): string {
  const n = String(name ?? '').toLowerCase();
  if (/\b(pick ?n ?save|mariano'?s|metro market)\b/.test(n)) return 'kroger';
  return CHAINS.find((c) => c !== 'other' && new RegExp(`\\b${c}\\b`).test(n)) ?? 'other';
}

const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const idOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new KitchenError(400, 'ids are positive whole numbers');
  return n;
};
const daysAgo = (iso: string, now: number) => Math.max(0, Math.floor((now - Date.parse(iso)) / 86_400_000));

export class KitchenCatalog {
  /** What the Kitchen and Receipts spend on Claude, and the limits on it. */
  readonly spend: LlmSpend;

  /** `model`: the Claude model a metered call is priced as when it does not say. */
  constructor(readonly db: Database.Database, private readonly clock: () => number = Date.now, private readonly model = 'unknown') {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kitchen_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, category TEXT, dimension TEXT,
        density_g_per_ml REAL, staple INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kitchen_item_aliases (
        alias_key TEXT PRIMARY KEY,
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        source TEXT NOT NULL, confirmed_by TEXT, confirmed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS kitchen_stores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, chain TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'in_store',
        location_ref TEXT, fee_cents INTEGER, free_over_cents INTEGER, min_order_cents INTEGER, trip_minutes INTEGER,
        list_entity TEXT, active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kitchen_products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        chain TEXT NOT NULL, label TEXT NOT NULL, brand TEXT, variant TEXT,
        size_qty REAL, size_unit TEXT, pack_count INTEGER NOT NULL DEFAULT 1,
        gtin TEXT, retailer_ref TEXT, ref_kind TEXT, source TEXT NOT NULL, expires_at TEXT,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kitchen_products_item ON kitchen_products(item_id);
      CREATE TABLE IF NOT EXISTS kitchen_product_prefs (
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        store_id INTEGER REFERENCES kitchen_stores(id) ON DELETE CASCADE,
        product_id INTEGER REFERENCES kitchen_products(id) ON DELETE CASCADE,
        search_terms TEXT, brand TEXT, size_qty REAL, size_unit TEXT,
        rank INTEGER NOT NULL DEFAULT 0, how TEXT NOT NULL,
        times_bought INTEGER NOT NULL DEFAULT 0, last_bought_at TEXT,
        updated_by TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (item_id, store_id, rank)
      );
      CREATE TABLE IF NOT EXISTS kitchen_price_obs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER REFERENCES kitchen_products(id) ON DELETE CASCADE,
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        store_id INTEGER REFERENCES kitchen_stores(id) ON DELETE SET NULL,
        price_cents INTEGER NOT NULL, promo INTEGER NOT NULL DEFAULT 0,
        unit_price_micro INTEGER, unit_dim TEXT,
        kind TEXT NOT NULL, source TEXT NOT NULL,
        receipt_line_id INTEGER,
        observed_at TEXT NOT NULL, observed_by TEXT, expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS kitchen_price_obs_item ON kitchen_price_obs(item_id, store_id, observed_at);
      CREATE TABLE IF NOT EXISTS kitchen_shopping_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shopping_id INTEGER NOT NULL, at TEXT NOT NULL, actor TEXT, origin TEXT NOT NULL,
        kind TEXT NOT NULL, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS kitchen_shopping_events_item ON kitchen_shopping_events(shopping_id);
      CREATE TABLE IF NOT EXISTS kitchen_llm_cache (
        key TEXT PRIMARY KEY, task TEXT NOT NULL, model TEXT NOT NULL, result TEXT NOT NULL,
        confidence REAL, created_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS kitchen_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kitchen_item_stores (
        item_id INTEGER NOT NULL, store_id INTEGER NOT NULL,
        PRIMARY KEY (item_id, store_id)
      );
    `);
    // Rich detail on each list row (guarded: CREATE TABLE does not touch a live table).
    const have = new Set((db.prepare('PRAGMA table_info(kitchen_shopping)').all() as Array<{ name: string }>).map((c) => c.name));
    const add: Array<[string, string]> = [
      ['item_id', 'INTEGER'], ['product_id', 'INTEGER'], ['store_id', 'INTEGER'], ['store_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['est_price_cents', 'INTEGER'], ['price_source', 'TEXT'], ['price_observed_at', 'TEXT'],
      ['origin', 'TEXT'], ['match_state', 'TEXT'], ['match_info', 'TEXT'], ['updated_at', 'TEXT'],
    ];
    for (const [col, type] of add) if (!have.has(col)) db.exec(`ALTER TABLE kitchen_shopping ADD COLUMN ${col} ${type}`);
    this.spend = new LlmSpend(db, clock);
    this.priceColumns();
    this.seed();
    this.simpleStores();
  }

  /**
   * Later columns of kitchen_price_obs. When they are first added, the
   * household's own prices are marked comparable and each linked price keeps
   * the pack size it has now. Once only: a row without data_use that turns up
   * later stays out of comparisons.
   */
  private priceColumns() {
    const have = new Set((this.db.prepare('PRAGMA table_info(kitchen_price_obs)').all() as Array<{ name: string }>).map((c) => c.name));
    const add: Array<[string, string]> = [
      ['size_qty', 'REAL'], ['size_unit', 'TEXT'], ['pack_count', 'INTEGER'], ['qty', 'REAL'],
      ['seller', 'TEXT'], ['seller_kind', 'TEXT'], ['channel', 'TEXT'], ['regular_price_cents', 'INTEGER'], ['promo_terms', 'TEXT'], ['valid_until', 'TEXT'],
      ['data_use', 'TEXT'], ['policy_ref', 'TEXT'], ['order_line_id', 'INTEGER'], ['idem_key', 'TEXT'],
    ];
    this.db.transaction(() => {
      for (const [col, type] of add) if (!have.has(col)) this.db.exec(`ALTER TABLE kitchen_price_obs ADD COLUMN ${col} ${type}`);
      if (!have.has('data_use')) {
        this.db.exec(`UPDATE kitchen_price_obs SET data_use = 'compare', policy_ref = 'own-data' WHERE data_use IS NULL AND source IN ('receipt', 'checkoff', 'manual');
          UPDATE kitchen_price_obs SET (size_qty, size_unit, pack_count) =
            (SELECT p.size_qty, p.size_unit, p.pack_count FROM kitchen_products p WHERE p.id = kitchen_price_obs.product_id AND p.size_qty IS NOT NULL)
            WHERE size_qty IS NULL AND product_id IS NOT NULL;`);
      }
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS kitchen_price_obs_idem ON kitchen_price_obs(idem_key) WHERE idem_key IS NOT NULL');
    })();
  }

  /**
   * Once (2026-12-18): stores became plain names and an item goes where a
   * person puts it, not where it was cheapest. Every row stays exactly where
   * it is, now as a person's placement, so nothing moves or is lost. A
   * store's old chain/channel columns stay in the table, unused.
   */
  private simpleStores() {
    if (this.setting('stores_simple')) return;
    this.db.transaction(() => {
      this.db.prepare('UPDATE kitchen_shopping SET store_locked = 1 WHERE store_id IS NOT NULL').run();
      this.setSetting('stores_simple', this.now(), 'migration');
    })();
  }

  private now() { return new Date(this.clock()).toISOString(); }

  /* -------------------------------------------------------- settings */

  setting(key: string): string | null {
    return (this.db.prepare('SELECT value FROM kitchen_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setSetting(key: string, value: string, user: string) {
    this.db.prepare('INSERT INTO kitchen_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
      .run(key, value, user, this.now());
  }

  /* ---------------------------------------------------------- seeding */

  /**
   * Once: every distinct ingredient and list name becomes an item, so the
   * catalogue starts from what the household already cooks and buys.
   */
  private seed() {
    if (this.setting('catalog_seeded')) return;
    const names = this.db.prepare(`SELECT name, unit FROM kitchen_ingredients UNION ALL SELECT name, unit FROM kitchen_shopping`).all() as Array<{ name: string; unit: string | null }>;
    this.db.transaction(() => {
      for (const l of names) {
        const { name } = plainLine(l);
        if (nameKey(name)) this.ensureItem(name, 'seed');
      }
      this.setSetting('catalog_seeded', this.now(), 'seed');
    })();
  }

  /* ------------------------------------------------------------ items */

  items(q?: string): Array<Item & { aliases: string[]; products: number }> {
    const rows = this.db.prepare(`SELECT i.*, (SELECT count(*) FROM kitchen_products p WHERE p.item_id = i.id) AS products,
      (SELECT group_concat(alias_key, '|') FROM kitchen_item_aliases a WHERE a.item_id = i.id) AS al FROM kitchen_items i ORDER BY lower(i.name)`).all() as any[];
    const key = q ? nameKey(q) : '';
    return rows
      .map(({ al, ...r }) => ({ ...r, aliases: al ? String(al).split('|') : [] }))
      .filter((r) => !key || r.name_key.includes(key) || r.aliases.some((a: string) => a.includes(key)));
  }

  item(id: number): Item | null {
    return (this.db.prepare('SELECT * FROM kitchen_items WHERE id = ?').get(id) as Item | undefined) ?? null;
  }

  itemByKey(key: string): Item | null {
    return (this.db.prepare('SELECT * FROM kitchen_items WHERE name_key = ?').get(key) as Item | undefined) ?? null;
  }

  /** The item with this name (or alias), created under its plain name when new. */
  ensureItem(name: string, user: string, extra: { category?: unknown; dimension?: unknown } = {}): Item {
    const key = nameKey(name);
    if (!key) throw new KitchenError(400, 'An item needs a name.');
    const plain = nameKey(plainName(name).name);
    return this.itemByKey(key) ?? this.aliasItem(key) ?? this.itemByKey(plain) ?? this.aliasItem(plain) ?? this.createItem({ name, ...extra }, user);
  }

  createItem(b: { name?: unknown; category?: unknown; dimension?: unknown; density_g_per_ml?: unknown }, user: string): Item {
    const typed = str(b.name, 120);
    if (!typed) throw new KitchenError(400, 'An item needs a name.');
    const name = plainName(typed).name;
    const key = nameKey(name);
    if (this.itemByKey(key) || this.aliasItem(key)) throw new KitchenError(409, `"${name}" is already in the catalogue.`);
    const cat = b.category !== undefined && b.category !== null ? this.category(b.category) : categoryFor(name);
    const dim = this.dimension(b.dimension);
    const dens = b.density_g_per_ml === undefined || b.density_g_per_ml === null ? null : Number(b.density_g_per_ml);
    if (dens !== null && !(dens > 0 && dens < 30)) throw new KitchenError(400, 'density_g_per_ml must be a positive number (water is 1)');
    const r = this.db.prepare('INSERT INTO kitchen_items (name, name_key, category, dimension, density_g_per_ml, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(name, key, cat, dim, dens, user, this.now());
    return this.item(Number(r.lastInsertRowid))!;
  }

  patchItem(id: number, b: { name?: unknown; category?: unknown; dimension?: unknown; density_g_per_ml?: unknown; staple?: unknown }, user = 'casa'): Item {
    const it = this.item(id);
    if (!it) throw new KitchenError(404, 'No such item.');
    if (b.name !== undefined) {
      const name = str(b.name, 120);
      if (!name) throw new KitchenError(400, 'An item needs a name.');
      const key = nameKey(name);
      const clash = this.itemByKey(key) ?? this.aliasItem(key);
      if (clash && clash.id !== id) throw new KitchenError(409, `"${name}" is already "${clash.name}" in the catalogue (merge them instead).`);
      this.db.prepare('DELETE FROM kitchen_item_aliases WHERE alias_key = ? AND item_id = ?').run(key, id);
      // The old name keeps working as an alias.
      if (key !== it.name_key) this.db.prepare('INSERT OR IGNORE INTO kitchen_item_aliases (alias_key, item_id, source) VALUES (?, ?, ?)').run(it.name_key, id, 'rename');
      this.db.prepare('UPDATE kitchen_items SET name = ?, name_key = ? WHERE id = ?').run(name, key, id);
      this.settle(id, user);
    }
    if (b.category !== undefined) this.db.prepare('UPDATE kitchen_items SET category = ? WHERE id = ?').run(this.category(b.category), id);
    if (b.dimension !== undefined) this.db.prepare('UPDATE kitchen_items SET dimension = ? WHERE id = ?').run(this.dimension(b.dimension), id);
    if (b.density_g_per_ml !== undefined) {
      const d = b.density_g_per_ml === null ? null : Number(b.density_g_per_ml);
      if (d !== null && !(d > 0 && d < 30)) throw new KitchenError(400, 'density_g_per_ml must be a positive number (water is 1)');
      this.db.prepare('UPDATE kitchen_items SET density_g_per_ml = ? WHERE id = ?').run(d, id);
    }
    if (b.staple !== undefined) this.db.prepare('UPDATE kitchen_items SET staple = ? WHERE id = ?').run(b.staple ? 1 : 0, id);
    return this.item(id)!;
  }

  /** Delete an item. List rows keep their text and lose the link. */
  deleteItem(id: number): boolean {
    return this.db.transaction(() => {
      this.db.prepare("UPDATE kitchen_shopping SET item_id = NULL, product_id = NULL, match_state = NULL, match_info = NULL WHERE item_id = ?").run(id);
      this.db.prepare('DELETE FROM kitchen_item_stores WHERE item_id = ?').run(id);
      return this.db.prepare('DELETE FROM kitchen_items WHERE id = ?').run(id).changes > 0;
    })();
  }

  /**
   * Merge `from` into `into`: its name becomes an alias; aliases, products,
   * prices, receipt lines and list rows move, and open rows that are now the
   * same thing on the same list become one.
   */
  mergeItems(from: number, into: number, user = 'casa'): Item {
    const a = this.item(from); const b = this.item(into);
    if (!a || !b) throw new KitchenError(404, 'No such item.');
    if (from === into) throw new KitchenError(400, 'An item cannot merge into itself.');
    this.db.transaction(() => {
      this.db.prepare('UPDATE kitchen_item_aliases SET item_id = ? WHERE item_id = ?').run(into, from);
      this.db.prepare('INSERT OR REPLACE INTO kitchen_item_aliases (alias_key, item_id, source) VALUES (?, ?, ?)').run(a.name_key, into, 'merge');
      this.db.prepare('UPDATE kitchen_products SET item_id = ? WHERE item_id = ?').run(into, from);
      this.db.prepare('UPDATE kitchen_price_obs SET item_id = ? WHERE item_id = ?').run(into, from);
      this.db.prepare('UPDATE OR IGNORE kitchen_product_prefs SET item_id = ? WHERE item_id = ?').run(into, from);
      this.db.prepare('UPDATE kitchen_shopping SET item_id = ? WHERE item_id = ?').run(into, from);
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipt_lines'").get()) {
        this.db.prepare('UPDATE receipt_lines SET item_id = ? WHERE item_id = ?').run(into, from);
      }
      this.db.prepare('INSERT OR IGNORE INTO kitchen_item_stores (item_id, store_id) SELECT ?, store_id FROM kitchen_item_stores WHERE item_id = ?').run(into, from);
      this.db.prepare('DELETE FROM kitchen_item_stores WHERE item_id = ?').run(from);
      this.db.prepare('DELETE FROM kitchen_items WHERE id = ?').run(from);
      this.settle(into, user);
    })();
    return this.item(into)!;
  }

  private aliasItem(key: string): Item | null {
    return (this.db.prepare('SELECT i.* FROM kitchen_item_aliases a JOIN kitchen_items i ON i.id = a.item_id WHERE a.alias_key = ?').get(key) as Item | undefined) ?? null;
  }

  addAlias(itemId: number, text: unknown, source: string, user: string | null): string {
    const t = str(text, 120);
    if (!t) throw new KitchenError(400, 'An alias needs some words.');
    if (!this.item(itemId)) throw new KitchenError(404, 'No such item.');
    const key = nameKey(t);
    const owner = this.itemByKey(key);
    if (owner && owner.id !== itemId) throw new KitchenError(409, `"${t}" is the item "${owner.name}" itself (merge them instead).`);
    if (owner) return key;
    this.db.prepare('INSERT OR REPLACE INTO kitchen_item_aliases (alias_key, item_id, source, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?)')
      .run(key, itemId, source, user, user ? this.now() : null);
    return key;
  }

  removeAlias(itemId: number, alias: string): boolean {
    return this.db.prepare('DELETE FROM kitchen_item_aliases WHERE item_id = ? AND alias_key = ?').run(itemId, nameKey(alias)).changes > 0;
  }

  private category(v: unknown): string {
    if (!(CATEGORIES as readonly string[]).includes(String(v))) throw new KitchenError(400, `category must be one of: ${CATEGORIES.join(', ')}`);
    return String(v);
  }

  private dimension(v: unknown): PackDim | null {
    if (v === undefined || v === null || v === '') return null;
    if (v !== 'mass' && v !== 'volume' && v !== 'count') throw new KitchenError(400, 'dimension must be mass, volume or count');
    return v;
  }

  /* -------------------------------------------------------- resolving */

  private entries(): Array<{ key: string; item_id: number; name: string }> {
    return this.db.prepare(`SELECT name_key AS key, id AS item_id, name FROM kitchen_items
      UNION ALL SELECT a.alias_key, i.id, i.name FROM kitchen_item_aliases a JOIN kitchen_items i ON i.id = a.item_id`).all() as any[];
  }

  /**
   * Text to an item, deterministically: exact name or alias; then its plain
   * name ("organic large eggs" → eggs); then fuzzy, applied on its own only
   * when near-certain and alone. Otherwise unmatched with candidates, for
   * Claude or a person to decide. `unit` is the line's own, when it has one
   * (a can of tomatoes is "canned tomatoes").
   */
  resolve(text: string, unit: string | null = null): Resolution {
    const parsed = parseListLine(text);
    const words = parsed.name || text;
    // Product labels and receipt lines carry their pack size ("flour 2x10 lb", "a dozen eggs").
    const pack = packIn(words);
    const unsized = pack?.matched ? words.replace(pack.matched, ' ').replace(/^\s*(a|an)\s+/i, '').trim() : '';
    const { name: plain, attrs } = plainLine({ name: unsized || words, unit: unit ?? parsed.unit });
    const key = nameKey(plain);
    // The words as they are come first, unless they left out that it is a can.
    const raw = /^canned /.test(key) ? key : nameKey(words);
    const exact = (k: string) => {
      const i = this.itemByKey(k); if (i) return { i, via: 'name' as const };
      const a = this.aliasItem(k); if (a) return { i: a, via: 'alias' as const };
      return null;
    };
    const hit = exact(raw) ?? (key !== raw ? exact(key) : null);
    if (hit) return { state: 'exact', item_id: hit.i.id, name: hit.i.name, via: hit.i.name_key === raw || this.aliasItem(raw)?.id === hit.i.id ? hit.via : 'stripped', attrs, candidates: [] };
    const candidates = fuzzyCandidates(key, this.entries());
    const [a, b] = candidates;
    // A misspelling is a whole word; "aa" and "aaa", or sizes 10 and 11, are not one.
    const typo = (x: string, y: string) => x.split(' ').every((w) => y.split(' ').includes(w) || /^[a-z]{4,}$/.test(w));
    const same = (k: string) => typo(k, key) && typo(key, k);
    if (a && a.score >= FUZZY_AUTO && (!b || a.score - b.score >= FUZZY_GAP) && this.entries().some((e) => e.item_id === a.item_id && similarity(key, e.key) === a.score && same(e.key))) {
      return { state: 'exact', item_id: a.item_id, name: a.name, via: 'fuzzy', attrs, candidates };
    }
    return { state: 'unmatched', candidates, attrs };
  }

  /** `plainKeys` plus the catalogue item (a list row's own, else what resolve() is sure of), so an alias is the same thing. */
  keysOf: ItemKeys = (name, unit, itemId) => {
    const r = itemId ? null : this.resolve(name, unit);
    const item = itemId || (r?.state === 'exact' ? r.item_id : null);
    return [...plainKeys(name, unit), ...(item ? [`item:${item}`] : [])];
  };

  /* ------------------------------------------- receipts (docs/receipts.md) */

  /**
   * The receipts LineMatcher: a product of the receipt's chain whose label is
   * the line's text exactly, else the item resolve() is sure of. Anything
   * less certain stays unmatched for a person to decide.
   */
  receiptMatcher(): LineMatcher {
    return (line, ctx) => {
      const text = String(line.description ?? line.raw ?? '').trim();
      if (!text) return null;
      if (ctx.chain) {
        const p = this.db.prepare('SELECT id, item_id FROM kitchen_products WHERE chain = lower(?) AND lower(label) = lower(?)').get(ctx.chain, text) as { id: number; item_id: number } | undefined;
        if (p) return { item_id: p.item_id, product_id: p.id, how: 'catalog:product', confidence: 1 };
      }
      const r = this.resolve(text);
      if (r.state !== 'exact') return null;
      return { item_id: r.item_id, product_id: null, how: `catalog:${r.via}`, confidence: r.via === 'fuzzy' ? 0.9 : 1 };
    };
  }

  /**
   * The receipts PriceSink, through addPrice (kind paid, source receipt), so
   * unit prices are computed and open list rows are placed again. The store
   * is the receipt's when it is a Kitchen store, else the only active Kitchen
   * store of the receipt's chain (by its name: "Costco Pewaukee" is costco),
   * else none.
   */
  receiptPriceSink(): PriceSink {
    return {
      record: (receiptId, obs) => {
        const usable = obs.filter((o) => o.item_id != null || o.product_id != null);
        if (!usable.length) return { written: 0, skipped: obs.length ? 'No line is matched to a Kitchen item yet, so no price was recorded.' : null };
        const rc = this.db.prepare('SELECT chain FROM receipts WHERE id = ?').get(receiptId) as { chain: string | null } | undefined;
        const byChain = rc?.chain ? this.storesOfChain(rc.chain) : [];
        const storeFor = (id: number | null) => (id != null && this.store(id) ? id : byChain.length === 1 ? byChain[0]!.id : null);
        let written = 0;
        const failed: string[] = [];
        this.db.transaction(() => {
          this.forgetReceiptLines(usable.map((o) => o.receipt_line_id));
          for (const o of usable) {
            try {
              this.addPrice({ product_id: o.product_id, item_id: o.item_id, store_id: storeFor(o.store_id), price_cents: o.price_cents, kind: 'paid', source: 'receipt', receipt_line_id: o.receipt_line_id, observed_at: o.observed_at, qty: o.qty }, o.observed_by);
              written++;
            } catch (e) { failed.push(String((e as Error).message).slice(0, 120)); }
          }
        })();
        const notes = [obs.length - usable.length ? `${obs.length - usable.length} line(s) are not matched to a Kitchen item yet.` : '', failed.length ? `${failed.length} price(s) not recorded: ${failed[0]}` : ''].filter(Boolean);
        return { written, skipped: notes.length ? notes.join(' ') : null };
      },
      forget: (lineIds) => this.forgetReceiptLines(lineIds),
    };
  }

  private forgetReceiptLines(lineIds: number[]) {
    if (!lineIds.length) return;
    const items = new Set<number>();
    const sel = this.db.prepare("SELECT DISTINCT item_id FROM kitchen_price_obs WHERE source = 'receipt' AND receipt_line_id = ?");
    const del = this.db.prepare("DELETE FROM kitchen_price_obs WHERE source = 'receipt' AND receipt_line_id = ?");
    for (const id of lineIds) { for (const r of sel.all(id) as { item_id: number }[]) items.add(r.item_id); del.run(id); }
    for (const i of items) this.reassignItem(i);
  }

  /* ----------------------------------------------------------- stores */

  stores(all = false): Store[] {
    return this.db.prepare(`SELECT id, name, active, sort FROM kitchen_stores ${all ? '' : 'WHERE active = 1'} ORDER BY sort, lower(name)`).all() as Store[];
  }

  store(id: number): Store | null {
    return (this.db.prepare('SELECT id, name, active, sort FROM kitchen_stores WHERE id = ?').get(id) as Store | undefined) ?? null;
  }

  /** Active stores of a receipt's chain: the chain recorded before, or the chain's word in the name. */
  private storesOfChain(chain: string): Array<{ id: number }> {
    const c = chain.toLowerCase();
    return (this.db.prepare('SELECT id, name, chain FROM kitchen_stores WHERE active = 1').all() as Array<{ id: number; name: string; chain: string }>)
      .filter((s) => s.chain === c || chainOf(s.name) === c).map((s) => ({ id: s.id }));
  }

  /**
   * The active store a configured name means: the one it meant before (so a
   * rename keeps it), else the store of that name, else the only store of
   * that chain ("Costco" → "Costco Pewaukee"). Null when there is none yet;
   * several candidates is an error, never a guess.
   */
  storeNamed(name: string): Store | null {
    const k = `store_named:${name.toLowerCase()}`;
    const active = this.stores();
    const before = active.find((s) => String(s.id) === this.setting(k));
    if (before) return before;
    const chain = chainOf(name);
    let hit = active.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (!hit && chain !== 'other') {
      const ids = this.storesOfChain(chain).map((s) => s.id);
      if (ids.length > 1) throw new KitchenError(409, `${active.filter((s) => ids.includes(s.id)).map((s) => s.name).join(' and ')} could each be the store ${name}`);
      hit = active.find((s) => s.id === ids[0]);
    }
    if (hit) this.setSetting(k, String(hit.id), 'casa');
    return hit ?? null;
  }

  /** A store is a name. Another active store with the same name is refused. */
  createStore(b: { name?: unknown; sort?: unknown }, user: string): Store {
    const name = str(b.name, 80);
    if (!name) throw new KitchenError(400, 'A store needs a name.');
    this.sameName(name, null);
    const r = this.db.prepare('INSERT INTO kitchen_stores (name, chain, channel, sort, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, chainOf(name), 'in_store', Number.isInteger(b.sort) ? b.sort : 0, user, this.now());
    return this.store(Number(r.lastInsertRowid))!;
  }

  private sameName(name: string, id: number | null) {
    const clash = this.stores().find((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new KitchenError(409, `${clash.name} is already one of your stores.`);
  }

  patchStore(id: number, b: { name?: unknown; active?: unknown; sort?: unknown }): Store {
    if (!this.store(id)) throw new KitchenError(404, 'No such store.');
    if (b.name !== undefined) {
      const n = str(b.name, 80);
      if (!n) throw new KitchenError(400, 'A store needs a name.');
      this.sameName(n, id);
      this.db.prepare('UPDATE kitchen_stores SET name = ?, chain = ? WHERE id = ?').run(n, chainOf(n), id);
    }
    if (b.sort !== undefined) this.db.prepare('UPDATE kitchen_stores SET sort = ? WHERE id = ?').run(Number(b.sort) || 0, id);
    if (b.active !== undefined) {
      this.db.prepare('UPDATE kitchen_stores SET active = ? WHERE id = ?').run(b.active ? 1 : 0, id);
      if (!b.active) this.releaseStore(id);
    }
    return this.store(id)!;
  }

  /** Delete a store: its open items move to Anywhere (none is lost), its prices stay without a store. */
  deleteStore(id: number): boolean {
    return this.db.transaction(() => {
      this.releaseStore(id);
      return this.db.prepare('DELETE FROM kitchen_stores WHERE id = ?').run(id).changes > 0;
    })();
  }

  private releaseStore(id: number) {
    const rows = this.db.prepare('SELECT id FROM kitchen_shopping WHERE store_id = ?').all(id) as Array<{ id: number }>;
    this.db.prepare('UPDATE kitchen_shopping SET store_id = NULL, store_locked = 1, product_id = NULL, est_price_cents = NULL, price_source = NULL, price_observed_at = NULL WHERE store_id = ?').run(id);
    this.db.prepare('DELETE FROM kitchen_item_stores WHERE store_id = ?').run(id);
    for (const r of rows) this.assign(r.id);
  }

  private chain(v: unknown): string {
    const c = String(v ?? '').toLowerCase().trim();
    if (!(CHAINS as readonly string[]).includes(c)) throw new KitchenError(400, `chain must be one of: ${CHAINS.join(', ')}`);
    return c;
  }



  /* --------------------------------------------------------- products */

  products(itemId: number): Array<Product & { unit_price: string; best: Offer | null }> {
    const rows = this.db.prepare('SELECT * FROM kitchen_products WHERE item_id = ? ORDER BY chain, lower(label)').all(itemId) as Product[];
    const offers = this.offers(itemId, true);
    return rows.map((p) => {
      const best = offers.filter((o) => o.product_id === p.id).sort((a, b) => a.unit_price_micro - b.unit_price_micro)[0] ?? null;
      return { ...p, best, unit_price: best ? formatUnitPrice(best.unit_price_micro, best.dim) : '' };
    });
  }

  product(id: number): Product | null {
    return (this.db.prepare('SELECT * FROM kitchen_products WHERE id = ?').get(id) as Product | undefined) ?? null;
  }

  /**
   * A product: `label` is our words ("Kirkland AP flour 2x10 lb"); the size
   * is read from it unless size_qty/size_unit/pack_count are given. The same
   * chain + label is the same product (returned, not duplicated).
   */
  createProduct(b: { item_id?: unknown; chain?: unknown; label?: unknown; brand?: unknown; variant?: unknown; size_qty?: unknown; size_unit?: unknown; pack_count?: unknown; gtin?: unknown; source?: unknown }, user: string): Product {
    const itemId = idOrNull(b.item_id);
    if (!itemId || !this.item(itemId)) throw new KitchenError(404, 'No such item.');
    const label = str(b.label, 160);
    if (!label) throw new KitchenError(400, 'A product needs a label, e.g. "Great Value flour 5 lb".');
    const chain = this.chain(b.chain ?? 'other');
    const same = this.db.prepare('SELECT * FROM kitchen_products WHERE item_id = ? AND chain = ? AND lower(label) = lower(?)').get(itemId, chain, label) as Product | undefined;
    if (same) return same;
    const pack = b.size_qty !== undefined && b.size_qty !== null && b.size_qty !== '' ? packFrom(b.size_qty, b.size_unit, b.pack_count) : parsePackSize(label);
    if (b.size_qty !== undefined && b.size_qty !== null && b.size_qty !== '' && !pack) throw new KitchenError(400, 'size_qty and size_unit do not make a pack size (e.g. 5 and "lb").');
    const src = str(b.source, 40) ?? 'manual';
    if (!/^(receipt|manual|choice|adapter:[a-z0-9_-]+)$/.test(src)) throw new KitchenError(400, 'source must be receipt, manual, choice or adapter:<name>');
    const r = this.db.prepare(`INSERT INTO kitchen_products (item_id, chain, label, brand, variant, size_qty, size_unit, pack_count, gtin, source, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(itemId, chain, label, str(b.brand, 80), str(b.variant, 80), pack?.size_qty ?? null, pack?.size_unit ?? null, pack?.count ?? 1, str(b.gtin, 20), src, user, this.now());
    // The first sized product tells the item how it is compared.
    const it = this.item(itemId)!;
    if (pack && !it.dimension) this.db.prepare('UPDATE kitchen_items SET dimension = ? WHERE id = ?').run(pack.dim, itemId);
    return this.product(Number(r.lastInsertRowid))!;
  }

  deleteProduct(id: number): boolean {
    return this.db.transaction(() => {
      this.db.prepare('UPDATE kitchen_shopping SET product_id = NULL WHERE product_id = ?').run(id);
      return this.db.prepare('DELETE FROM kitchen_products WHERE id = ?').run(id).changes > 0;
    })();
  }

  /** "Always this one at <store>" (store null = anywhere). Replaces the explicit choice there. */
  setPreference(itemId: number, storeId: number | null, productId: number | null, user: string) {
    if (!this.item(itemId)) throw new KitchenError(404, 'No such item.');
    if (storeId !== null && !this.store(storeId)) throw new KitchenError(404, 'No such store.');
    if (productId !== null) { const p = this.product(productId); if (!p || p.item_id !== itemId) throw new KitchenError(404, 'That product is not this item.'); }
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM kitchen_product_prefs WHERE item_id = ? AND store_id IS ? AND how = 'explicit'").run(itemId, storeId);
      if (productId !== null) {
        this.db.prepare("INSERT OR REPLACE INTO kitchen_product_prefs (item_id, store_id, product_id, rank, how, updated_by, updated_at) VALUES (?, ?, ?, 0, 'explicit', ?, ?)")
          .run(itemId, storeId, productId, user, this.now());
      }
    })();
    this.reassignItem(itemId);
  }

  preferences(itemId: number) {
    return this.db.prepare('SELECT item_id, store_id, product_id, how, updated_by, updated_at FROM kitchen_product_prefs WHERE item_id = ? ORDER BY rank').all(itemId);
  }

  private preferred(itemId: number, storeId: number | null): number | null {
    const r = this.db.prepare('SELECT product_id FROM kitchen_product_prefs WHERE item_id = ? AND (store_id IS ? OR store_id IS NULL) AND product_id IS NOT NULL ORDER BY store_id IS NULL, rank LIMIT 1').get(itemId, storeId) as { product_id: number } | undefined;
    return r?.product_id ?? null;
  }

  /* ----------------------------------------------------------- prices */

  /**
   * Record a price. `kind`: paid (a confirmed receipt line only), shelf (seen
   * or typed in), listed (an adapter), estimate (derived). The unit price is
   * computed from the product's pack size, or from size fields given here.
   * The pack is kept with the price, so a later change of the product does not
   * rewrite it. Open list rows of the item are placed again (unless locked).
   */
  addPrice(b: { product_id?: unknown; item_id?: unknown; store_id?: unknown; price_cents?: unknown; price?: unknown; kind?: unknown; source?: unknown; promo?: unknown; receipt_line_id?: unknown; observed_at?: unknown; size_qty?: unknown; size_unit?: unknown; pack_count?: unknown; qty?: unknown }, user: string | null): PriceObs {
    const productId = idOrNull(b.product_id);
    const product = productId ? this.product(productId) : null;
    if (productId && !product) throw new KitchenError(404, 'No such product.');
    const itemId = product?.item_id ?? idOrNull(b.item_id);
    if (!itemId || !this.item(itemId)) throw new KitchenError(404, 'A price needs an item or a product.');
    const storeId = idOrNull(b.store_id);
    if (storeId !== null && !this.store(storeId)) throw new KitchenError(404, 'No such store.');
    let cents: number | null = null;
    if (b.price_cents !== undefined && b.price_cents !== null) { const c = Number(b.price_cents); cents = Number.isInteger(c) && c >= 0 ? c : null; }
    else if (b.price !== undefined) { const m = /^\s*\$?\s*(\d{1,6}(?:\.\d{1,2})?)\s*$/.exec(String(b.price)); cents = m ? Math.round(Number(m[1]) * 100) : null; }
    if (cents === null || cents > 10_000_000) throw new KitchenError(400, 'A price needs price_cents (whole cents) or price ("3.49").');
    const kind = String(b.kind ?? 'shelf');
    if (!(PRICE_KINDS as readonly string[]).includes(kind)) throw new KitchenError(400, `kind must be one of: ${PRICE_KINDS.join(', ')}`);
    const source = String(b.source ?? 'manual');
    if (!/^(receipt|checkoff|manual|user_capture|order_email|adapter:[a-z0-9_-]+)$/.test(source)) throw new KitchenError(400, 'source must be receipt, checkoff, manual, user_capture, order_email or adapter:<name>');
    const use = dataUse(source);
    if (!use) throw new KitchenError(403, `Prices from ${source} may not be kept.`);
    if (kind === 'paid' && source !== 'receipt' && source !== 'checkoff') throw new KitchenError(400, 'A paid price comes only from a receipt or a check-off.');
    const at = b.observed_at === undefined || b.observed_at === null ? this.now() : String(b.observed_at);
    if (Number.isNaN(Date.parse(at))) throw new KitchenError(400, 'observed_at must be an ISO date');
    const pack = b.size_qty !== undefined && b.size_qty !== null && b.size_qty !== ''
      ? packFrom(b.size_qty, b.size_unit, b.pack_count)
      : product ? packFrom(product.size_qty, product.size_unit, product.pack_count) : null;
    const micro = pack ? unitPriceMicro(cents, pack.total_base) : null;
    const r = this.db.prepare(`INSERT INTO kitchen_price_obs (product_id, item_id, store_id, price_cents, promo, unit_price_micro, unit_dim, kind, source, receipt_line_id, observed_at, observed_by, size_qty, size_unit, pack_count, qty, data_use, policy_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(productId, itemId, storeId, cents, b.promo ? 1 : 0, micro, pack?.dim ?? null, kind, source, idOrNull(b.receipt_line_id), new Date(at).toISOString(), user,
        pack?.size_qty ?? null, pack?.size_unit ?? null, pack?.count ?? null, Number(b.qty) > 0 ? Number(b.qty) : null, use.data_use, use.policy_ref);
    if (pack && !this.item(itemId)!.dimension) this.db.prepare('UPDATE kitchen_items SET dimension = ? WHERE id = ?').run(pack.dim, itemId);
    this.reassignItem(itemId);
    return this.db.prepare('SELECT * FROM kitchen_price_obs WHERE id = ?').get(Number(r.lastInsertRowid)) as PriceObs;
  }

  /** An item's price history, newest first: every row, the ones not compared with the reason. */
  prices(itemId: number, limit = 50): Array<PriceObs & { store: string | null; label: string | null; unit_price: string; age_days: number; not_compared: string | null }> {
    const now = this.clock();
    return (this.db.prepare(`SELECT o.*, s.name AS store, p.label FROM kitchen_price_obs o LEFT JOIN kitchen_stores s ON s.id = o.store_id
      LEFT JOIN kitchen_products p ON p.id = o.product_id WHERE o.item_id = ? ORDER BY o.observed_at DESC LIMIT ?`).all(itemId, limit) as any[])
      .map((o) => ({ ...o, unit_price: formatUnitPrice(o.unit_price_micro, o.unit_dim), age_days: daysAgo(o.observed_at, now), not_compared: notCompared(o.data_use) }));
  }

  deletePrice(id: number): boolean {
    const r = this.db.prepare('SELECT item_id FROM kitchen_price_obs WHERE id = ?').get(id) as { item_id: number } | undefined;
    if (!r) return false;
    this.db.prepare('DELETE FROM kitchen_price_obs WHERE id = ?').run(id);
    this.reassignItem(r.item_id);
    return true;
  }

  /**
   * The newest price per (store, product) of an item, as unit prices in the
   * item's dimension. Only prices casa may compare (dataUse). Fresh only unless `includeStale`. Prices with no pack
   * size cannot be compared and are left out.
   */
  offers(itemId: number, includeStale = false): Offer[] {
    const it = this.item(itemId);
    if (!it) return [];
    const cutoff = new Date(this.clock() - FRESH_DAYS * 86_400_000).toISOString();
    const rows = this.db.prepare(`SELECT o.*, p.label FROM kitchen_price_obs o LEFT JOIN kitchen_products p ON p.id = o.product_id
      WHERE o.item_id = ? AND o.data_use = 'compare' AND o.store_id IS NOT NULL AND o.unit_price_micro IS NOT NULL AND (? OR o.observed_at >= ?)
      ORDER BY o.observed_at DESC, o.id DESC`).all(itemId, includeStale ? 1 : 0, cutoff) as Array<PriceObs & { label: string | null }>;
    const active = new Set(this.stores().map((s) => s.id));
    const seen = new Set<string>(); const out: Offer[] = [];
    const dim = it.dimension ?? rows[0]?.unit_dim ?? null;
    for (const r of rows) {
      const k = `${r.store_id}:${r.product_id ?? 0}`;
      if (seen.has(k) || !active.has(r.store_id!)) continue;
      seen.add(k);
      const micro = dim && r.unit_dim ? convertUnitPrice(r.unit_price_micro!, r.unit_dim, dim, it.density_g_per_ml) : null;
      if (micro === null || !dim) continue;
      out.push({ store_id: r.store_id!, product_id: r.product_id, unit_price_micro: micro, dim, price_cents: r.price_cents, kind: r.kind, observed_at: r.observed_at, label: r.label });
    }
    return out;
  }

  /* ---------------------------------------------- list rows: stores */

  /**
   * A row's estimate at its store: the preferred product there, else the
   * cheapest fresh offer's; unit price × the row's amount when the units
   * meet, else one pack. Never moves the row: where an item goes is a
   * person's choice (its usual stores, or move / also add).
   */
  assign(shoppingId: number): void {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(shoppingId) as any;
    if (!row || row.checked) return;
    if (!row.item_id || row.store_id === null) {
      this.db.prepare('UPDATE kitchen_shopping SET product_id = ?, est_price_cents = NULL, price_source = NULL, price_observed_at = NULL WHERE id = ?')
        .run(row.item_id ? this.preferred(row.item_id, null) ?? row.product_id : null, shoppingId);
      return;
    }
    const here = this.offers(row.item_id).filter((o) => o.store_id === row.store_id);
    const pref = this.preferred(row.item_id, row.store_id);
    const offer = here.find((o) => o.product_id === pref) ?? [...here].sort((a, b) => a.unit_price_micro - b.unit_price_micro)[0] ?? null;
    const productId = pref ?? offer?.product_id ?? null;
    let est: number | null = null;
    if (offer) {
      const it = this.item(row.item_id)!;
      const base = toBase(row.qty, row.unit);
      const inDim = base ? (base.dim === offer.dim ? base.qty : this.crossDim(base.qty, base.dim, offer.dim, it.density_g_per_ml)) : null;
      est = inDim !== null ? Math.max(1, Math.round((offer.unit_price_micro * inDim) / 1_000_000)) : offer.price_cents;
    }
    this.db.prepare('UPDATE kitchen_shopping SET product_id = ?, est_price_cents = ?, price_source = ?, price_observed_at = ? WHERE id = ?')
      .run(productId, est, offer?.kind ?? null, offer?.observed_at ?? null, shoppingId);
  }

  private crossDim(qty: number, from: PackDim, to: PackDim, density: number | null): number | null {
    if (!density) return null;
    if (from === 'volume' && to === 'mass') return qty * density;
    if (from === 'mass' && to === 'volume') return qty / density;
    return null;
  }

  /** Estimate every open row of an item again (after a price or preference change). */
  reassignItem(itemId: number) {
    for (const r of this.db.prepare('SELECT id FROM kitchen_shopping WHERE item_id = ? AND checked = 0').all(itemId) as Array<{ id: number }>) this.assign(r.id);
  }

  /** Estimate every open row again. */
  reassignAll() {
    for (const r of this.db.prepare('SELECT id FROM kitchen_shopping WHERE checked = 0').all() as Array<{ id: number }>) this.assign(r.id);
  }

  /** The stores an item usually goes to (active ones, in store order). */
  itemStores(itemId: number): number[] {
    const mine = new Set((this.db.prepare('SELECT store_id FROM kitchen_item_stores WHERE item_id = ?').all(itemId) as Array<{ store_id: number }>).map((r) => r.store_id));
    return this.stores().filter((s) => mine.has(s.id)).map((s) => s.id);
  }

  /** Set an item's usual stores (none = Anywhere). Rows already on the list do not move. */
  setItemStores(itemId: number, stores: unknown) {
    if (!this.item(itemId)) throw new KitchenError(404, 'No such item.');
    if (!Array.isArray(stores)) throw new KitchenError(400, 'stores must be a list of store ids (empty = Anywhere).');
    const ids = [...new Set(stores.map((v) => idOrNull(v)).filter((v): v is number => v !== null))];
    for (const id of ids) if (!this.store(id)) throw new KitchenError(404, 'No such store.');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM kitchen_item_stores WHERE item_id = ?').run(itemId);
      const ins = this.db.prepare('INSERT INTO kitchen_item_stores (item_id, store_id) VALUES (?, ?)');
      for (const id of ids) ins.run(itemId, id);
    })();
  }

  /**
   * After a person moves or adds an item: its usual stores are where it now is
   * on the list, plus `also` (where a ticked row, not an open one, was moved).
   */
  private remember(itemId: number | null, also: number | null = null) {
    if (!itemId) return;
    const at = (this.db.prepare('SELECT DISTINCT store_id FROM kitchen_shopping WHERE item_id = ? AND checked = 0 AND store_id IS NOT NULL').all(itemId) as Array<{ store_id: number }>).map((r) => r.store_id);
    this.setItemStores(itemId, also === null ? at : [...at, also]);
  }

  /** The open row of the same thing (same item, or same words when free text) on a store's list (null = Anywhere). */
  private twin(row: any, storeId: number | null): any | null { return this.twins(row, storeId)[0] ?? null; }

  private twins(row: any, storeId: number | null): any[] {
    const open = this.db.prepare('SELECT * FROM kitchen_shopping WHERE checked = 0 AND id <> ? AND store_id IS ? ORDER BY id').all(row.id, storeId) as any[];
    return open.filter((o) => (row.item_id ? o.item_id === row.item_id : !o.item_id && nameKey(o.name) === nameKey(row.name)));
  }

  private shoppingRow(id: number): any {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(id) as any;
    if (!row) throw new KitchenError(404, 'No such list item.');
    return row;
  }

  private storeName(id: number | null) { return id === null ? 'Anywhere' : this.store(id)?.name ?? 'that store'; }

  /**
   * A new matched row goes to its item's usual stores: the row itself to the
   * first, a copy to each other one (each list entry is its own: ticking it
   * off one list leaves the others). No usual store: Anywhere. A row put on
   * a list on purpose (or an Anywhere a person chose) stays. Then each lands
   * in an open row of the same item on that list when the amounts add up.
   */
  place(shoppingId: number, user: string) {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(shoppingId) as any;
    if (!row || row.checked) return;
    const ids = [row.id];
    if (row.item_id && row.store_id === null && !row.store_locked) {
      const stores = this.itemStores(row.item_id);
      if (stores.length) {
        this.db.prepare('UPDATE kitchen_shopping SET store_id = ?, store_locked = 1 WHERE id = ?').run(stores[0], row.id);
        this.event(row.id, 'casa', row.origin ?? 'api', 'assigned', { to: stores[0], reason: 'usual store' });
        for (const s of stores.slice(1)) {
          const id = this.copyRow(row, s);
          this.event(id, 'casa', row.origin ?? 'api', 'added', { name: row.name, qty: row.qty, unit: row.unit, also: true, from: row.id, store: s });
          ids.push(id);
        }
      }
    }
    for (const id of ids) if (!this.foldInto(id, user)) this.assign(id);
  }

  private copyRow(row: any, storeId: number | null): number {
    const r = this.db.prepare(`INSERT INTO kitchen_shopping (name, qty, unit, note, category, added_by, added_at, sources, item_id, product_id, store_id, store_locked, origin, match_state, match_info, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?)`)
      .run(row.name, row.qty, row.unit, row.note, row.category, row.added_by, row.added_at, row.sources ?? '[]', row.item_id, storeId, row.origin ?? 'ui', row.match_state, row.match_info, this.now());
    return Number(r.lastInsertRowid);
  }

  /**
   * Move a row to another store's list (null = Anywhere). When that list
   * already has the same thing open, the amounts add up there (or both stay
   * when the units cannot be added). The item remembers where it now goes.
   */
  setStore(shoppingId: number, store: unknown, user: string) {
    const row = this.shoppingRow(shoppingId);
    const id = store === 'auto' ? null : idOrNull(store);
    if (id !== null && !this.store(id)) throw new KitchenError(404, 'No such store.');
    if (id === row.store_id) return;
    this.db.prepare('UPDATE kitchen_shopping SET store_id = ?, store_locked = 1, updated_at = ? WHERE id = ?').run(id, this.now(), shoppingId);
    this.event(shoppingId, user, 'ui', 'assigned', { from: row.store_id, to: id });
    if (!row.checked && !this.foldInto(shoppingId, user)) this.assign(shoppingId);
    this.remember(row.item_id, row.checked ? id : null);
  }

  /** Put a row on another store's list too: a separate entry there, ticked off on its own. */
  alsoAt(shoppingId: number, store: unknown, user: string): number {
    const row = this.shoppingRow(shoppingId);
    const id = idOrNull(store);
    if (id === null) throw new KitchenError(400, 'Choose a store to also put it on.');
    if (!this.store(id)) throw new KitchenError(404, 'No such store.');
    if (id === row.store_id || this.twin(row, id)) throw new KitchenError(409, `${row.name} is already on the ${this.storeName(id)} list.`);
    const copy = this.copyRow({ ...row, added_by: user, added_at: this.now() }, id);
    this.event(copy, user, 'ui', 'added', { name: row.name, qty: row.qty, unit: row.unit, also: true, from: row.id, store: id });
    this.assign(copy);
    this.remember(row.item_id);
    return copy;
  }

  /** Choose the product on a row; it must be the row's item. */
  setProduct(shoppingId: number, product: unknown, user: string) {
    const row = this.db.prepare('SELECT item_id, store_id FROM kitchen_shopping WHERE id = ?').get(shoppingId) as { item_id: number | null; store_id: number | null } | undefined;
    if (!row) throw new KitchenError(404, 'No such list item.');
    const id = idOrNull(product);
    if (id !== null) {
      const p = this.product(id);
      if (!p || p.item_id !== row.item_id) throw new KitchenError(400, 'That product is not this item.');
    }
    this.db.prepare('UPDATE kitchen_shopping SET product_id = ?, updated_at = ? WHERE id = ?').run(id, this.now(), shoppingId);
    this.event(shoppingId, user, 'ui', 'product', { product_id: id });
  }

  /* ------------------------------------------ list rows: matching */

  /**
   * After rows are added: stamp where they came from, match them to items
   * deterministically, fold a row into an open row of the same item when the
   * amounts add up, and place them. Returns ids still unmatched.
   */
  afterAdd(origin: string, user: string): number[] {
    const o = (ORIGINS as readonly string[]).includes(origin) ? origin : 'api';
    const fresh = this.db.prepare('SELECT * FROM kitchen_shopping WHERE origin IS NULL').all() as any[];
    const now = this.now();
    const unmatched: number[] = [];
    for (const r of fresh) {
      this.db.prepare('UPDATE kitchen_shopping SET origin = ?, updated_at = ? WHERE id = ?').run(o, now, r.id);
      this.event(r.id, user, o, 'added', { name: r.name, qty: r.qty, unit: r.unit, sources: JSON.parse(r.sources ?? '[]') });
      if (r.item_id || r.checked) continue;
      if (!this.matchRow(r, o, user)) unmatched.push(r.id);
    }
    return unmatched;
  }

  /**
   * Match one row deterministically; true when it now has an item (or was
   * folded into another row). Matched or not, the row takes a plain name.
   */
  private matchRow(r: any, origin: string, user: string): boolean {
    const res = this.resolve(r.name, r.unit);
    if (res.state === 'exact') {
      this.become(r, this.item(res.item_id)!, { via: res.via, attrs: res.attrs });
      this.event(r.id, 'casa', origin, 'matched', { item_id: res.item_id, via: res.via });
      this.place(r.id, user);
      return true;
    }
    const plain = plainLine(r);
    const info = { candidates: res.candidates, attrs: plain.attrs, ...(plain.name === r.name ? {} : { typed: r.name }) };
    this.db.prepare("UPDATE kitchen_shopping SET name = ?, qty = ?, unit = ?, note = ?, item_id = NULL, product_id = NULL, match_state = 'unmatched', match_info = ? WHERE id = ?")
      .run(plain.name, plain.qty, plain.unit, joinNotes(r.note, ...plain.attrs), JSON.stringify(info), r.id);
    this.assign(r.id);
    return false;
  }

  /**
   * The row is this item now: it takes the item's name, and what the old words
   * said beyond that stays with it (a dropped "organic" or a pack size in the
   * note, an amount in the quantity, the words themselves in match_info.typed).
   */
  private become(r: any, item: Item, info: Record<string, unknown> & { attrs?: string[] }) {
    const typed: string = (r.match_info ? JSON.parse(r.match_info).typed : undefined) ?? r.name;
    const parsed = parseListLine(r.name);
    const amount = parsed.qty !== null ? r.name.slice(0, Math.max(0, r.name.length - parsed.name.length)).trim() : '';
    const l = plainLine({ name: parsed.name, qty: r.qty ?? parsed.qty_max ?? parsed.qty, unit: r.qty === null ? r.unit ?? parsed.unit : r.unit });
    const pack = packIn(parsed.name)?.matched?.trim();
    const own = new Set(nameKey(item.name).split(' '));
    const attrs = (info.attrs ?? []).filter((a) => !a.split(' ').every((w) => own.has(nameKey(w))));
    // The same words in other capitals stay as they are; the page and Alexa show them alike.
    const name = r.name.toLowerCase() === item.name.toLowerCase() ? r.name : item.name;
    this.db.prepare("UPDATE kitchen_shopping SET name = ?, qty = ?, unit = ?, note = ?, item_id = ?, product_id = NULL, match_state = 'matched', match_info = ?, updated_at = ? WHERE id = ?")
      .run(name, l.qty, l.unit, joinNotes(r.note, parsed.note, r.qty !== null ? amount : null, pack, ...attrs), item.id,
        JSON.stringify({ ...info, attrs, ...(typed.toLowerCase() === name.toLowerCase() ? {} : { typed }) }), this.now(), r.id);
    this.takeCategory(r.id, item.id);
  }

  /** After an item was renamed or merged: its open rows take its name, and same rows on one list become one (the oldest). */
  settle(itemId: number, user: string) {
    const item = this.item(itemId);
    if (!item) return;
    const open = this.db.prepare('SELECT * FROM kitchen_shopping WHERE item_id = ? AND checked = 0 ORDER BY id DESC').all(itemId) as any[];
    for (const r of open) {
      if (r.name.toLowerCase() === item.name.toLowerCase()) continue;
      const info = r.match_info ? JSON.parse(r.match_info) : {};
      this.db.prepare('UPDATE kitchen_shopping SET name = ?, match_info = ?, updated_at = ? WHERE id = ?')
        .run(item.name, JSON.stringify({ typed: r.name, ...info }), this.now(), r.id);
      this.event(r.id, user, 'ui', 'edited', { field: 'name', from: r.name, to: item.name });
    }
    for (const r of open) this.foldInto(r.id, user, true);
  }

  /** A matched row shows in its item's aisle. */
  private takeCategory(id: number, itemId: number) {
    const c = this.item(itemId)?.category;
    if (c) this.db.prepare('UPDATE kitchen_shopping SET category = ? WHERE id = ?').run(c, id);
  }

  /**
   * A row was renamed: match it again from its new words, without the note the
   * old words left. True when it has an item or went into another row.
   */
  rematch(id: number, user: string): boolean {
    const r = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(id) as any;
    if (!r || r.checked) return false;
    return this.matchRow({ ...r, note: this.ownNote(r), match_info: null }, r.origin ?? 'ui', user) || this.foldInto(id, user);
  }

  /** A row's note without the words its name once had ("organic"). */
  private ownNote(r: any): string | null {
    const attrs: string[] = (r.match_info ? JSON.parse(r.match_info).attrs : null) ?? [];
    return joinNotes(...String(r.note ?? '').split(',').filter((p) => !attrs.includes(p.trim().toLowerCase())));
  }

  /**
   * "AP flour" added while "all-purpose flour" is open on the same list: the
   * same item, so the amounts add up in the older row and the new row goes.
   * Only on the same store's list (each list's entry is its own), and not
   * when the units cannot be added (then both stay, as today). `older` folds
   * only into a row that was there before.
   */
  private foldInto(id: number, user: string, older = false): boolean {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(id) as any;
    if (!row || row.checked) return false;
    const fits = (o: any) => mergeQty({ name: o.name, qty: o.qty, unit: o.unit }, { name: row.name, qty: row.qty, unit: row.unit });
    const other = this.twins(row, row.store_id).find((o) => (!older || o.id < id) && fits(o));
    if (!other) return false;
    const merged = fits(other)!;
    const sources = [...JSON.parse(other.sources ?? '[]')];
    for (const s of JSON.parse(row.sources ?? '[]')) if (!sources.some((x: any) => x.recipe_id === s.recipe_id)) sources.push(s);
    this.db.prepare('UPDATE kitchen_shopping SET qty = ?, unit = ?, sources = ?, note = ?, updated_at = ? WHERE id = ?').run(merged.qty, merged.unit, JSON.stringify(sources), joinNotes(other.note, row.note), this.now(), other.id);
    this.db.prepare('DELETE FROM kitchen_shopping WHERE id = ?').run(id);
    this.event(other.id, user, row.origin ?? 'ui', 'merged', { name: row.name, qty: row.qty, unit: row.unit, from: id });
    this.assign(other.id);
    return true;
  }

  /** Merge a row into the open row of the same thing on its own list, if there is one; true when it went. */
  foldSame(id: number, user: string): boolean { return this.foldInto(id, user); }

  /** Store a suggestion (Claude's, or none) on an unmatched row for a person to confirm. */
  suggest(id: number, info: Record<string, unknown>, state: 'suggested' | 'unmatched' = 'suggested') {
    const row = this.db.prepare('SELECT match_info FROM kitchen_shopping WHERE id = ?').get(id) as { match_info: string | null } | undefined;
    if (!row) return;
    const before = row.match_info ? JSON.parse(row.match_info) : {};
    this.db.prepare('UPDATE kitchen_shopping SET match_state = ?, match_info = ? WHERE id = ?').run(state, JSON.stringify({ ...before, ...info }), id);
  }

  /**
   * A person decides what a row is: an existing item, a new item, or "leave
   * it as free text". Confirming remembers the row's words as an alias.
   */
  confirm(id: number, b: { item_id?: unknown; new_item?: { name?: unknown; category?: unknown; dimension?: unknown } | null; free?: unknown; remember?: unknown }, user: string) {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(id) as any;
    if (!row) throw new KitchenError(404, 'No such list item.');
    const info = row.match_info ? JSON.parse(row.match_info) : {};
    if (b.free) {
      // Words Claude took for this item on its own were wrong: do not take them for it again.
      if (info.via === 'claude' && row.item_id) this.db.prepare('DELETE FROM kitchen_item_aliases WHERE alias_key = ? AND item_id = ? AND confirmed_by IS NULL').run(nameKey(this.wordsOf(row)), row.item_id);
      // Free text is the person's own words again.
      const { typed, attrs: _attrs, ...rest } = info;
      this.db.prepare("UPDATE kitchen_shopping SET name = ?, note = ?, item_id = NULL, product_id = NULL, match_state = 'free', match_info = ?, updated_at = ? WHERE id = ?")
        .run(typed ?? row.name, typed ? this.ownNote(row) : row.note, JSON.stringify(rest), this.now(), id);
      this.event(id, user, 'ui', 'matched', { free: true });
      this.assign(id);
      return;
    }
    let item: Item | null = null;
    const itemId = idOrNull(b.item_id);
    if (itemId) { item = this.item(itemId); if (!item) throw new KitchenError(404, 'No such item.'); }
    else if (b.new_item && typeof b.new_item === 'object') item = this.ensureItem(String(b.new_item.name ?? ''), user, { category: b.new_item.category ?? undefined, dimension: b.new_item.dimension ?? undefined });
    else throw new KitchenError(400, 'Choose an item (item_id), a new item (new_item {name}) or free text (free: true).');
    if (b.remember !== false) this.learn(row, item, info.llm ? 'llm' : 'manual', user);
    this.become(row, item, { via: 'confirmed', by: user, attrs: info.attrs ?? [] });
    this.event(id, user, 'ui', 'matched', { item_id: item.id, name: item.name, confirmed: true, suggested: info.llm?.item_id ?? info.llm?.new_name ?? null });
    this.place(id, user);
  }

  /** The plain name of the words a row came with. */
  private wordsOf(row: any): string {
    const typed = (row.match_info ? JSON.parse(row.match_info).typed : undefined) ?? row.name;
    return plainLine({ name: parseListLine(stripAmount(typed)).name, unit: row.unit }).name;
  }

  /** The words a row came with become an alias of its item, unless they are another item's own name. */
  private learn(row: any, item: Item, source: 'llm' | 'manual', user: string | null) {
    const words = this.wordsOf(row);
    if (!nameKey(words) || nameKey(words) === item.name_key) return;
    try { this.addAlias(item.id, words, source, user); } catch (e) { if (!(e instanceof KitchenError)) throw e; }
  }

  /**
   * Claude was sure (src/kitchen-normalize.ts decides what that means): the row
   * becomes the item without asking. The alias has no confirmed_by, and the
   * history says casa did it, so it can be told apart and put right.
   */
  applyLlm(id: number, llm: { item_id: number | null; new_name: string | null; category: string | null; dimension: PackDim | null; confidence: number }, user: string): Item | null {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ? AND checked = 0').get(id) as any;
      if (!row) return null;
      const item = llm.item_id !== null ? this.item(llm.item_id) : this.ensureItem(llm.new_name ?? '', user, { category: llm.category ?? undefined, dimension: llm.dimension });
      if (!item) return null;
      const attrs = (row.match_info ? JSON.parse(row.match_info).attrs : null) ?? [];
      this.learn(row, item, 'llm', null);
      this.become(row, item, { via: 'claude', confidence: llm.confidence, attrs });
      this.event(id, user, row.origin ?? 'api', 'matched', { item_id: item.id, name: item.name, via: 'claude', confidence: llm.confidence });
      this.place(id, user);
      return item;
    })();
  }

  /** Rows waiting for a decision: unmatched (no confident match) and suggested (Claude proposed one). */
  pendingMatches(): Array<{ id: number; name: string; match_state: string; info: any }> {
    return (this.db.prepare("SELECT id, name, match_state, match_info FROM kitchen_shopping WHERE checked = 0 AND match_state IN ('unmatched', 'suggested') ORDER BY id").all() as any[])
      .map((r) => ({ id: r.id, name: r.name, match_state: r.match_state, info: r.match_info ? JSON.parse(r.match_info) : {} }));
  }

  /* ---------------------------------------------------------- history */

  event(shoppingId: number, actor: string | null, origin: string, kind: string, detail?: Record<string, unknown>) {
    this.db.prepare('INSERT INTO kitchen_shopping_events (shopping_id, at, actor, origin, kind, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(shoppingId, this.now(), actor, origin, kind, detail ? JSON.stringify(detail) : null);
  }

  history(shoppingId: number) {
    return (this.db.prepare('SELECT at, actor, origin, kind, detail FROM kitchen_shopping_events WHERE shopping_id = ? ORDER BY id').all(shoppingId) as any[])
      .map((e) => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null }));
  }

  /* ------------------------------------------------------------ views */

  /** List rows with names for their item, product and store, the item's usual stores, and their estimate shown. */
  decorate(items: ShoppingItem[]) {
    const names = new Map((this.db.prepare('SELECT id, name FROM kitchen_items').all() as any[]).map((r) => [r.id, r.name]));
    const stores = new Map(this.stores(true).map((s) => [s.id, s.name]));
    const usual = new Map<number, number[]>();
    for (const r of this.db.prepare('SELECT item_id, store_id FROM kitchen_item_stores').all() as Array<{ item_id: number; store_id: number }>) {
      if (stores.has(r.store_id)) usual.set(r.item_id, [...(usual.get(r.item_id) ?? []), r.store_id]);
    }
    const now = this.clock();
    return items.map((i: any) => {
      const p = i.product_id ? this.product(i.product_id) : null;
      const offer = i.item_id && i.store_id && !i.checked ? this.offers(i.item_id).find((o) => o.store_id === i.store_id && (!i.product_id || o.product_id === i.product_id)) : null;
      return {
        ...i,
        store_locked: !!i.store_locked,
        item_name: i.item_id ? names.get(i.item_id) ?? null : null,
        store_name: i.store_id ? stores.get(i.store_id) ?? null : null,
        usual_stores: i.item_id ? usual.get(i.item_id) ?? [] : [],
        product_label: p?.label ?? null,
        est_price: formatCents(i.est_price_cents),
        unit_price: offer ? formatUnitPrice(offer.unit_price_micro, offer.dim) : '',
        price_age_days: i.price_observed_at ? daysAgo(i.price_observed_at, now) : null,
        match_info: i.match_info ? JSON.parse(i.match_info) : null,
      };
    });
  }

  /** Totals per store for open rows (Anywhere is store null). */
  storeTotals(items: Array<{ checked: boolean; store_id: number | null; est_price_cents: number | null }>) {
    const out = new Map<number | null, { store_id: number | null; items: number; priced: number; est_cents: number }>();
    for (const i of items) {
      if (i.checked) continue;
      const t = out.get(i.store_id) ?? { store_id: i.store_id, items: 0, priced: 0, est_cents: 0 };
      t.items++;
      if (i.est_price_cents !== null && i.est_price_cents !== undefined) { t.priced++; t.est_cents += i.est_price_cents; }
      out.set(i.store_id, t);
    }
    return [...out.values()];
  }

  /* ------------------------------------------------------------ usage */

  /** A Claude call by the Kitchen (llm-spend.ts writes it down, in tokens and dollars). */
  meter(_provider: 'anthropic', endpoint: string, u: Tokens & { model?: string; error?: boolean }) {
    this.spend.meter({ area: `kitchen-${endpoint}`, task: endpoint, model: u.model ?? this.model, usage: u, error: u.error });
  }

  tokensToday(provider: string, endpoint: string): number {
    const r = this.db.prepare('SELECT coalesce(input_tokens, 0) + coalesce(output_tokens, 0) AS t FROM kitchen_api_usage WHERE day = ? AND provider = ? AND endpoint = ?').get(this.now().slice(0, 10), provider, endpoint) as { t: number } | undefined;
    return r?.t ?? 0;
  }

  usage(days = 14) {
    const since = new Date(this.clock() - days * 86_400_000).toISOString().slice(0, 10);
    return this.db.prepare('SELECT * FROM kitchen_api_usage WHERE day >= ? ORDER BY day DESC, provider, endpoint').all(since);
  }

  cacheGet(key: string): unknown | null {
    const r = this.db.prepare('SELECT result FROM kitchen_llm_cache WHERE key = ?').get(key) as { result: string } | undefined;
    if (!r) return null;
    this.db.prepare('UPDATE kitchen_llm_cache SET hits = hits + 1 WHERE key = ?').run(key);
    return JSON.parse(r.result);
  }

  cachePut(key: string, task: string, model: string, result: unknown, confidence: number | null) {
    this.db.prepare('INSERT OR REPLACE INTO kitchen_llm_cache (key, task, model, result, confidence, created_at, hits) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(key, task, model, JSON.stringify(result), confidence, this.now());
  }
}

