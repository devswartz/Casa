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
 * then qualifiers stripped, then a strict fuzzy match). Anything else stays
 * free text with suggestions; Claude may add a suggestion
 * (src/kitchen-normalize.ts), and a person confirms it. Confirming writes an
 * alias so the same words never need asking again.
 *
 * Shares casa.db with Kitchen. Receipts (another area) write paid prices
 * through `addPrice({kind: 'paid', source: 'receipt', receipt_line_id})`.
 */
import type Database from 'better-sqlite3';
import { CATEGORIES, KitchenError, categoryFor, mergeQty, nameKey, parseIngredientLine, type ShoppingItem } from './kitchen.js';
import type { LineMatcher, PriceSink } from './receipts.js';
import { formatCents, formatUnitPrice, packFrom, parsePackSize, pickStore, toBase, unitPriceMicro, convertUnitPrice, type PackDim } from './kitchen-pack.js';

/* ------------------------------------------------------------ pure logic */

/** Words that describe a product, not a different thing to buy. Kept as product attributes. */
const QUALIFIERS = ['organic', 'natural', 'fresh', 'large', 'small', 'medium', 'jumbo', 'extra', 'ripe', 'big', 'store brand', 'generic', 'name brand', 'family size', 'value pack', 'bulk'];

/** "Organic large eggs" → {name: "eggs", attrs: ["organic", "large"]}. Never strips to nothing. */
export function stripQualifiers(name: string): { name: string; attrs: string[] } {
  let s = ` ${String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim()} `;
  const attrs: string[] = [];
  for (const q of QUALIFIERS) {
    const re = new RegExp(` ${q} `, 'g');
    if (re.test(s)) { attrs.push(q); s = s.replace(re, ' '); }
  }
  const out = s.replace(/\s+/g, ' ').trim();
  return out ? { name: out, attrs } : { name: String(name ?? '').trim(), attrs: [] };
}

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
export interface Store { id: number; name: string; chain: string; channel: string; location_ref: string | null; active: number; sort: number }
export interface Product { id: number; item_id: number; chain: string; label: string; brand: string | null; variant: string | null; size_qty: number | null; size_unit: string | null; pack_count: number; source: string }
export interface PriceObs { id: number; product_id: number | null; item_id: number; store_id: number | null; price_cents: number; promo: number; unit_price_micro: number | null; unit_dim: PackDim | null; kind: string; source: string; receipt_line_id: number | null; observed_at: string; observed_by: string | null }
export interface Offer { store_id: number; product_id: number | null; unit_price_micro: number; dim: PackDim; price_cents: number; kind: string; observed_at: string; label: string | null }

export const PRICE_KINDS = ['paid', 'shelf', 'listed', 'estimate'] as const;
export const ORIGINS = ['ui', 'recipe', 'plan', 'alexa', 'receipt', 'api'] as const;
export const CHAINS = ['costco', 'kroger', 'walmart', 'amazon', 'aldi', 'target', 'other'] as const;
export const CHANNELS = ['in_store', 'pickup', 'delivery', 'ship', 'same_day'] as const;

/** Prices older than this do not choose a store (they still show, with their age). */
export const FRESH_DAYS = 180;

const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const idOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new KitchenError(400, 'ids are positive whole numbers');
  return n;
};
const daysAgo = (iso: string, now: number) => Math.max(0, Math.floor((now - Date.parse(iso)) / 86_400_000));

export class KitchenCatalog {
  constructor(readonly db: Database.Database, private readonly clock: () => number = Date.now) {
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
      CREATE TABLE IF NOT EXISTS kitchen_api_usage (
        day TEXT NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL DEFAULT '',
        calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER, output_tokens INTEGER, limit_calls INTEGER,
        PRIMARY KEY (day, provider, endpoint)
      );
      CREATE TABLE IF NOT EXISTS kitchen_llm_cache (
        key TEXT PRIMARY KEY, task TEXT NOT NULL, model TEXT NOT NULL, result TEXT NOT NULL,
        confidence REAL, created_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS kitchen_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL);
    `);
    // Rich detail on each list row (guarded: CREATE TABLE does not touch a live table).
    const have = new Set((db.prepare('PRAGMA table_info(kitchen_shopping)').all() as Array<{ name: string }>).map((c) => c.name));
    const add: Array<[string, string]> = [
      ['item_id', 'INTEGER'], ['product_id', 'INTEGER'], ['store_id', 'INTEGER'], ['store_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['est_price_cents', 'INTEGER'], ['price_source', 'TEXT'], ['price_observed_at', 'TEXT'],
      ['origin', 'TEXT'], ['match_state', 'TEXT'], ['match_info', 'TEXT'], ['updated_at', 'TEXT'],
    ];
    for (const [col, type] of add) if (!have.has(col)) db.exec(`ALTER TABLE kitchen_shopping ADD COLUMN ${col} ${type}`);
    this.seed();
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
    const names = this.db.prepare(`SELECT name FROM kitchen_ingredients UNION ALL SELECT name FROM kitchen_shopping`).all() as Array<{ name: string }>;
    this.db.transaction(() => {
      for (const { name } of names) {
        const clean = stripQualifiers(name).name;
        if (!nameKey(clean)) continue;
        this.ensureItem(clean, 'seed');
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

  private itemByKey(key: string): Item | null {
    return (this.db.prepare('SELECT * FROM kitchen_items WHERE name_key = ?').get(key) as Item | undefined) ?? null;
  }

  /** The item with this name (or alias), created when new. */
  ensureItem(name: string, user: string, extra: { category?: unknown; dimension?: unknown } = {}): Item {
    const key = nameKey(name);
    if (!key) throw new KitchenError(400, 'An item needs a name.');
    const hit = this.itemByKey(key) ?? this.aliasItem(key);
    if (hit) return hit;
    return this.createItem({ name, ...extra }, user);
  }

  createItem(b: { name?: unknown; category?: unknown; dimension?: unknown; density_g_per_ml?: unknown }, user: string): Item {
    const name = str(b.name, 120);
    if (!name) throw new KitchenError(400, 'An item needs a name.');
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

  patchItem(id: number, b: { name?: unknown; category?: unknown; dimension?: unknown; density_g_per_ml?: unknown; staple?: unknown }): Item {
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
      return this.db.prepare('DELETE FROM kitchen_items WHERE id = ?').run(id).changes > 0;
    })();
  }

  /** Merge `from` into `into`: its name becomes an alias; aliases, products, prices and list rows move. */
  mergeItems(from: number, into: number): Item {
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
      this.db.prepare('DELETE FROM kitchen_items WHERE id = ?').run(from);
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
   * Text to an item, deterministically: exact name or alias; then with
   * qualifiers stripped ("organic large eggs" → eggs); then fuzzy, applied on
   * its own only when near-certain and alone. Otherwise unmatched with
   * candidates, for a person (or Claude, then a person) to decide.
   */
  resolve(text: string): Resolution {
    const parsed = parseIngredientLine(text);
    const raw = nameKey(parsed.name || text);
    // Product labels and receipt lines carry their pack size ("flour 2x10 lb", "a dozen eggs").
    const pack = parsePackSize(parsed.name || text);
    const unsized = pack?.matched ? (parsed.name || text).replace(pack.matched, ' ').replace(/^\s*(a|an)\s+/i, '').trim() : '';
    const { name: stripped, attrs } = stripQualifiers(unsized || parsed.name || text);
    const key = nameKey(stripped);
    const exact = (k: string) => {
      const i = this.itemByKey(k); if (i) return { i, via: 'name' as const };
      const a = this.aliasItem(k); if (a) return { i: a, via: 'alias' as const };
      return null;
    };
    const hit = exact(raw) ?? (key !== raw ? exact(key) : null);
    if (hit) return { state: 'exact', item_id: hit.i.id, name: hit.i.name, via: hit.i.name_key === raw || this.aliasItem(raw)?.id === hit.i.id ? hit.via : 'stripped', attrs, candidates: [] };
    const candidates = fuzzyCandidates(key, this.entries());
    const [a, b] = candidates;
    if (a && a.score >= FUZZY_AUTO && (!b || a.score - b.score >= FUZZY_GAP)) {
      return { state: 'exact', item_id: a.item_id, name: a.name, via: 'fuzzy', attrs, candidates };
    }
    return { state: 'unmatched', candidates, attrs };
  }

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
   * store of the receipt's chain, else none.
   */
  receiptPriceSink(): PriceSink {
    return {
      record: (receiptId, obs) => {
        const usable = obs.filter((o) => o.item_id != null || o.product_id != null);
        if (!usable.length) return { written: 0, skipped: obs.length ? 'No line is matched to a Kitchen item yet, so no price was recorded.' : null };
        const rc = this.db.prepare('SELECT chain FROM receipts WHERE id = ?').get(receiptId) as { chain: string | null } | undefined;
        const byChain = rc?.chain ? this.db.prepare('SELECT id FROM kitchen_stores WHERE chain = lower(?) AND active = 1').all(rc.chain) as { id: number }[] : [];
        const storeFor = (id: number | null) => (id != null && this.store(id) ? id : byChain.length === 1 ? byChain[0]!.id : null);
        let written = 0;
        const failed: string[] = [];
        this.db.transaction(() => {
          this.forgetReceiptLines(usable.map((o) => o.receipt_line_id));
          for (const o of usable) {
            try {
              this.addPrice({ product_id: o.product_id, item_id: o.item_id, store_id: storeFor(o.store_id), price_cents: o.price_cents, kind: 'paid', source: 'receipt', receipt_line_id: o.receipt_line_id, observed_at: o.observed_at }, o.observed_by);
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
    return this.db.prepare(`SELECT id, name, chain, channel, location_ref, active, sort FROM kitchen_stores ${all ? '' : 'WHERE active = 1'} ORDER BY sort, lower(name)`).all() as Store[];
  }

  store(id: number): Store | null {
    return (this.db.prepare('SELECT id, name, chain, channel, location_ref, active, sort FROM kitchen_stores WHERE id = ?').get(id) as Store | undefined) ?? null;
  }

  createStore(b: { name?: unknown; chain?: unknown; channel?: unknown; location_ref?: unknown; sort?: unknown }, user: string): Store {
    const name = str(b.name, 80);
    if (!name) throw new KitchenError(400, 'A store needs a name.');
    const chain = this.chain(b.chain ?? 'other');
    const channel = this.channel(b.channel ?? 'in_store');
    const r = this.db.prepare('INSERT INTO kitchen_stores (name, chain, channel, location_ref, sort, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(name, chain, channel, str(b.location_ref, 80), Number.isInteger(b.sort) ? b.sort : 0, user, this.now());
    return this.store(Number(r.lastInsertRowid))!;
  }

  patchStore(id: number, b: { name?: unknown; chain?: unknown; channel?: unknown; location_ref?: unknown; active?: unknown; sort?: unknown }): Store {
    if (!this.store(id)) throw new KitchenError(404, 'No such store.');
    if (b.name !== undefined) { const n = str(b.name, 80); if (!n) throw new KitchenError(400, 'A store needs a name.'); this.db.prepare('UPDATE kitchen_stores SET name = ? WHERE id = ?').run(n, id); }
    if (b.chain !== undefined) this.db.prepare('UPDATE kitchen_stores SET chain = ? WHERE id = ?').run(this.chain(b.chain), id);
    if (b.channel !== undefined) this.db.prepare('UPDATE kitchen_stores SET channel = ? WHERE id = ?').run(this.channel(b.channel), id);
    if (b.location_ref !== undefined) this.db.prepare('UPDATE kitchen_stores SET location_ref = ? WHERE id = ?').run(str(b.location_ref, 80), id);
    if (b.sort !== undefined) this.db.prepare('UPDATE kitchen_stores SET sort = ? WHERE id = ?').run(Number(b.sort) || 0, id);
    if (b.active !== undefined) {
      this.db.prepare('UPDATE kitchen_stores SET active = ? WHERE id = ?').run(b.active ? 1 : 0, id);
      if (!b.active) this.releaseStore(id);
    }
    return this.store(id)!;
  }

  /** Delete a store: its list rows become unassigned (and are placed again), its prices stay without a store. */
  deleteStore(id: number): boolean {
    return this.db.transaction(() => {
      this.releaseStore(id);
      return this.db.prepare('DELETE FROM kitchen_stores WHERE id = ?').run(id).changes > 0;
    })();
  }

  private releaseStore(id: number) {
    const rows = this.db.prepare('SELECT id FROM kitchen_shopping WHERE store_id = ?').all(id) as Array<{ id: number }>;
    this.db.prepare('UPDATE kitchen_shopping SET store_id = NULL, store_locked = 0, product_id = NULL, est_price_cents = NULL, price_source = NULL, price_observed_at = NULL WHERE store_id = ?').run(id);
    for (const r of rows) this.assign(r.id);
  }

  private chain(v: unknown): string {
    const c = String(v ?? '').toLowerCase().trim();
    if (!(CHAINS as readonly string[]).includes(c)) throw new KitchenError(400, `chain must be one of: ${CHAINS.join(', ')}`);
    return c;
  }

  private channel(v: unknown): string {
    const c = String(v ?? '').toLowerCase().trim();
    if (!(CHANNELS as readonly string[]).includes(c)) throw new KitchenError(400, `channel must be one of: ${CHANNELS.join(', ')}`);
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
   * Open list rows of the item are placed again (unless locked).
   */
  addPrice(b: { product_id?: unknown; item_id?: unknown; store_id?: unknown; price_cents?: unknown; price?: unknown; kind?: unknown; source?: unknown; promo?: unknown; receipt_line_id?: unknown; observed_at?: unknown; size_qty?: unknown; size_unit?: unknown; pack_count?: unknown }, user: string | null): PriceObs {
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
    if (!/^(receipt|checkoff|manual|adapter:[a-z0-9_-]+)$/.test(source)) throw new KitchenError(400, 'source must be receipt, checkoff, manual or adapter:<name>');
    if (kind === 'paid' && source !== 'receipt' && source !== 'checkoff') throw new KitchenError(400, 'A paid price comes only from a receipt or a check-off.');
    const at = b.observed_at === undefined || b.observed_at === null ? this.now() : String(b.observed_at);
    if (Number.isNaN(Date.parse(at))) throw new KitchenError(400, 'observed_at must be an ISO date');
    const pack = b.size_qty !== undefined && b.size_qty !== null && b.size_qty !== ''
      ? packFrom(b.size_qty, b.size_unit, b.pack_count)
      : product ? packFrom(product.size_qty, product.size_unit, product.pack_count) : null;
    const micro = pack ? unitPriceMicro(cents, pack.total_base) : null;
    const r = this.db.prepare(`INSERT INTO kitchen_price_obs (product_id, item_id, store_id, price_cents, promo, unit_price_micro, unit_dim, kind, source, receipt_line_id, observed_at, observed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(productId, itemId, storeId, cents, b.promo ? 1 : 0, micro, pack?.dim ?? null, kind, source, idOrNull(b.receipt_line_id), new Date(at).toISOString(), user);
    if (pack && !this.item(itemId)!.dimension) this.db.prepare('UPDATE kitchen_items SET dimension = ? WHERE id = ?').run(pack.dim, itemId);
    this.reassignItem(itemId);
    return this.db.prepare('SELECT * FROM kitchen_price_obs WHERE id = ?').get(Number(r.lastInsertRowid)) as PriceObs;
  }

  prices(itemId: number, limit = 50): Array<PriceObs & { store: string | null; label: string | null; unit_price: string; age_days: number }> {
    const now = this.clock();
    return (this.db.prepare(`SELECT o.*, s.name AS store, p.label FROM kitchen_price_obs o LEFT JOIN kitchen_stores s ON s.id = o.store_id
      LEFT JOIN kitchen_products p ON p.id = o.product_id WHERE o.item_id = ? ORDER BY o.observed_at DESC LIMIT ?`).all(itemId, limit) as any[])
      .map((o) => ({ ...o, unit_price: formatUnitPrice(o.unit_price_micro, o.unit_dim), age_days: daysAgo(o.observed_at, now) }));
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
   * item's dimension. Fresh only unless `includeStale`. Prices with no pack
   * size cannot be compared and are left out.
   */
  offers(itemId: number, includeStale = false): Offer[] {
    const it = this.item(itemId);
    if (!it) return [];
    const cutoff = new Date(this.clock() - FRESH_DAYS * 86_400_000).toISOString();
    const rows = this.db.prepare(`SELECT o.*, p.label FROM kitchen_price_obs o LEFT JOIN kitchen_products p ON p.id = o.product_id
      WHERE o.item_id = ? AND o.store_id IS NOT NULL AND o.unit_price_micro IS NOT NULL AND (? OR o.observed_at >= ?)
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

  /* ---------------------------------------------- list rows: placement */

  /**
   * Place one list row: a locked row keeps its store; otherwise the store
   * with the best fresh unit price (sticky within 5 %), else unassigned. The
   * product is the preferred one at that store, else the cheapest offer's.
   * The estimate is unit price × the row's amount when the units meet, else
   * one pack.
   */
  assign(shoppingId: number): void {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(shoppingId) as any;
    if (!row || row.checked) return;
    if (!row.item_id) {
      if (!row.store_locked && row.store_id !== null) this.db.prepare('UPDATE kitchen_shopping SET store_id = NULL, product_id = NULL, est_price_cents = NULL, price_source = NULL, price_observed_at = NULL WHERE id = ?').run(shoppingId);
      return;
    }
    const offers = this.offers(row.item_id);
    const storeId = row.store_locked ? row.store_id : pickStore(row.store_id, offers.map((o) => ({ store_id: o.store_id, unit_price_micro: o.unit_price_micro })));
    const here = offers.filter((o) => o.store_id === storeId);
    const pref = storeId !== null ? this.preferred(row.item_id, storeId) : this.preferred(row.item_id, null);
    const offer = here.find((o) => o.product_id === pref) ?? [...here].sort((a, b) => a.unit_price_micro - b.unit_price_micro)[0] ?? null;
    const productId = pref ?? offer?.product_id ?? null;
    let est: number | null = null;
    if (offer) {
      const it = this.item(row.item_id)!;
      const base = toBase(row.qty, row.unit);
      const inDim = base ? (base.dim === offer.dim ? base.qty : this.crossDim(base.qty, base.dim, offer.dim, it.density_g_per_ml)) : null;
      est = inDim !== null ? Math.max(1, Math.round((offer.unit_price_micro * inDim) / 1_000_000)) : offer.price_cents;
    }
    this.db.prepare('UPDATE kitchen_shopping SET store_id = ?, product_id = ?, est_price_cents = ?, price_source = ?, price_observed_at = ? WHERE id = ?')
      .run(storeId, productId, est, offer?.kind ?? null, offer?.observed_at ?? null, shoppingId);
    if (storeId !== row.store_id && !row.store_locked) {
      this.event(shoppingId, 'casa', 'api', 'assigned', { from: row.store_id, to: storeId, reason: offers.length ? 'price' : 'no price' });
    }
  }

  private crossDim(qty: number, from: PackDim, to: PackDim, density: number | null): number | null {
    if (!density) return null;
    if (from === 'volume' && to === 'mass') return qty * density;
    if (from === 'mass' && to === 'volume') return qty / density;
    return null;
  }

  /** Place every open row of an item again (after a price or preference change). */
  reassignItem(itemId: number) {
    for (const r of this.db.prepare('SELECT id FROM kitchen_shopping WHERE item_id = ? AND checked = 0').all(itemId) as Array<{ id: number }>) this.assign(r.id);
  }

  /** Place every open row again. */
  reassignAll() {
    for (const r of this.db.prepare('SELECT id FROM kitchen_shopping WHERE checked = 0').all() as Array<{ id: number }>) this.assign(r.id);
  }

  /**
   * Set a row's store by hand (locks it: prices never move it) or give it
   * back to automatic placement (`store_id: 'auto'`).
   */
  setStore(shoppingId: number, store: unknown, user: string) {
    const row = this.db.prepare('SELECT store_id FROM kitchen_shopping WHERE id = ?').get(shoppingId) as { store_id: number | null } | undefined;
    if (!row) throw new KitchenError(404, 'No such list item.');
    if (store === 'auto') {
      this.db.prepare('UPDATE kitchen_shopping SET store_locked = 0 WHERE id = ?').run(shoppingId);
      this.event(shoppingId, user, 'ui', 'assigned', { to: 'auto' });
      this.assign(shoppingId);
      return;
    }
    const id = idOrNull(store);
    if (id !== null && !this.store(id)) throw new KitchenError(404, 'No such store.');
    this.db.prepare('UPDATE kitchen_shopping SET store_id = ?, store_locked = 1, updated_at = ? WHERE id = ?').run(id, this.now(), shoppingId);
    this.event(shoppingId, user, 'ui', 'assigned', { from: row.store_id, to: id, locked: true });
    this.assign(shoppingId);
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

  /** Match one row deterministically; true when it now has an item (or was folded into another row). */
  private matchRow(r: { id: number; name: string }, origin: string, user: string): boolean {
    const res = this.resolve(r.name);
    if (res.state === 'exact') {
      this.db.prepare("UPDATE kitchen_shopping SET item_id = ?, match_state = 'matched', match_info = ? WHERE id = ?").run(res.item_id, JSON.stringify({ via: res.via, attrs: res.attrs }), r.id);
      this.event(r.id, 'casa', origin, 'matched', { item_id: res.item_id, via: res.via });
      this.takeCategory(r.id, res.item_id);
      if (!this.foldInto(r.id, res.item_id, user)) this.assign(r.id);
      return true;
    }
    this.db.prepare("UPDATE kitchen_shopping SET item_id = NULL, product_id = NULL, match_state = 'unmatched', match_info = ? WHERE id = ?").run(JSON.stringify({ candidates: res.candidates, attrs: res.attrs }), r.id);
    this.assign(r.id);
    return false;
  }

  /** A matched row shows in its item's aisle. */
  private takeCategory(id: number, itemId: number) {
    const c = this.item(itemId)?.category;
    if (c) this.db.prepare('UPDATE kitchen_shopping SET category = ? WHERE id = ?').run(c, id);
  }

  /** A row was renamed: match it again from its new words (a confirmed free-text row stays free). */
  rematch(id: number, user: string): boolean {
    const r = this.db.prepare('SELECT id, name, origin, match_state, checked FROM kitchen_shopping WHERE id = ?').get(id) as any;
    if (!r || r.checked) return false;
    return this.matchRow(r, r.origin ?? 'ui', user);
  }

  /**
   * "AP flour" added while "all-purpose flour" is open: the same item, so
   * the amounts add up in the older row and the new row goes. Not when the
   * units cannot be added (then both stay, as today).
   */
  private foldInto(id: number, itemId: number, user: string): boolean {
    const row = this.db.prepare('SELECT * FROM kitchen_shopping WHERE id = ?').get(id) as any;
    const other = this.db.prepare('SELECT * FROM kitchen_shopping WHERE item_id = ? AND checked = 0 AND id <> ? ORDER BY id LIMIT 1').get(itemId, id) as any;
    if (!row || !other) return false;
    const merged = mergeQty({ name: other.name, qty: other.qty, unit: other.unit }, { name: row.name, qty: row.qty, unit: row.unit });
    if (!merged) return false;
    const sources = [...JSON.parse(other.sources ?? '[]')];
    for (const s of JSON.parse(row.sources ?? '[]')) if (!sources.some((x: any) => x.recipe_id === s.recipe_id)) sources.push(s);
    this.db.prepare('UPDATE kitchen_shopping SET qty = ?, unit = ?, sources = ?, updated_at = ? WHERE id = ?').run(merged.qty, merged.unit, JSON.stringify(sources), this.now(), other.id);
    this.db.prepare('DELETE FROM kitchen_shopping WHERE id = ?').run(id);
    this.event(other.id, user, row.origin ?? 'ui', 'merged', { name: row.name, qty: row.qty, unit: row.unit, from: id });
    this.assign(other.id);
    return true;
  }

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
    if (b.free) {
      this.db.prepare("UPDATE kitchen_shopping SET item_id = NULL, product_id = NULL, match_state = 'free', updated_at = ? WHERE id = ?").run(this.now(), id);
      this.event(id, user, 'ui', 'matched', { free: true });
      this.assign(id);
      return;
    }
    let item: Item | null = null;
    const itemId = idOrNull(b.item_id);
    if (itemId) { item = this.item(itemId); if (!item) throw new KitchenError(404, 'No such item.'); }
    else if (b.new_item && typeof b.new_item === 'object') item = this.ensureItem(String(b.new_item.name ?? ''), user, { category: b.new_item.category ?? undefined, dimension: b.new_item.dimension ?? undefined });
    else throw new KitchenError(400, 'Choose an item (item_id), a new item (new_item {name}) or free text (free: true).');
    const info = row.match_info ? JSON.parse(row.match_info) : {};
    const words = stripQualifiers(stripAmount(row.name)).name;
    if (b.remember !== false && nameKey(words) !== item.name_key) {
      try { this.addAlias(item.id, words, info.llm ? 'llm' : 'manual', user); } catch (e) { if (!(e instanceof KitchenError)) throw e; }
    }
    this.db.prepare("UPDATE kitchen_shopping SET item_id = ?, product_id = NULL, match_state = 'matched', match_info = ?, updated_at = ? WHERE id = ?")
      .run(item.id, JSON.stringify({ via: 'confirmed', by: user, attrs: info.attrs ?? [] }), this.now(), id);
    this.takeCategory(id, item.id);
    this.event(id, user, 'ui', 'matched', { item_id: item.id, name: item.name, confirmed: true, suggested: info.llm?.item_id ?? info.llm?.new_name ?? null });
    if (!this.foldInto(id, item.id, user)) this.assign(id);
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

  /** List rows with names for their item, product and store, and their estimate shown. */
  decorate(items: ShoppingItem[]) {
    const names = new Map((this.db.prepare('SELECT id, name FROM kitchen_items').all() as any[]).map((r) => [r.id, r.name]));
    const stores = new Map(this.stores(true).map((s) => [s.id, s.name]));
    const now = this.clock();
    return items.map((i: any) => {
      const p = i.product_id ? this.product(i.product_id) : null;
      const offer = i.item_id && i.store_id && !i.checked ? this.offers(i.item_id).find((o) => o.store_id === i.store_id && (!i.product_id || o.product_id === i.product_id)) : null;
      return {
        ...i,
        store_locked: !!i.store_locked,
        item_name: i.item_id ? names.get(i.item_id) ?? null : null,
        store_name: i.store_id ? stores.get(i.store_id) ?? null : null,
        product_label: p?.label ?? null,
        est_price: formatCents(i.est_price_cents),
        unit_price: offer ? formatUnitPrice(offer.unit_price_micro, offer.dim) : '',
        price_age_days: i.price_observed_at ? daysAgo(i.price_observed_at, now) : null,
        match_info: i.match_info ? JSON.parse(i.match_info) : null,
      };
    });
  }

  /** Totals per store for open rows ("unassigned" is store null). */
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

  meter(provider: string, endpoint: string, u: { input_tokens?: number; output_tokens?: number; error?: boolean }) {
    const day = this.now().slice(0, 10);
    this.db.prepare(`INSERT INTO kitchen_api_usage (day, provider, endpoint, calls, errors, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(day, provider, endpoint) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors,
        input_tokens = coalesce(input_tokens, 0) + coalesce(excluded.input_tokens, 0), output_tokens = coalesce(output_tokens, 0) + coalesce(excluded.output_tokens, 0)`)
      .run(day, provider, endpoint, u.error ? 1 : 0, u.input_tokens ?? 0, u.output_tokens ?? 0);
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

