/**
 * Catalogue, stores, products, prices, matching and the Alexa mirror's
 * controls (docs/kitchen.md API table). Registered by registerKitchenRoutes
 * with its gate and audit log, so every rule there holds here too.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Principal } from './auth.js';
import { KitchenError, nameKey, parseIngredientLine } from './kitchen.js';
import { formatUnitPrice, parsePackSize, unitPriceMicro } from './kitchen-pack.js';
import { chainOf, type KitchenCatalog } from './kitchen-catalog.js';
import type { NormalizeOutcome } from './kitchen-normalize.js';
import type { MirrorStatus } from './kitchen-alexa.js';

type Guarded = (fn: (req: FastifyRequest & { body: any; params: any; query: any }, reply: FastifyReply, p: Principal) => Promise<unknown>) =>
  (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export interface CatalogRouteDeps {
  catalog: KitchenCatalog;
  guard: Guarded;
  log: (p: Principal, method: string, target: string, params?: Record<string, unknown>) => void;
  listView: () => Record<string, unknown>;
  changed: () => void;
  /** Ask Claude about unmatched rows now (awaited); null when matching by Claude is not wired. */
  normalize: ((ids?: number[]) => Promise<NormalizeOutcome>) | null;
  /** The Alexa mirror (always on while configured): its state, and a sync now for ops/tests. Null when no Alexa list is configured. */
  mirror: { sync: () => Promise<MirrorStatus>; state: () => MirrorStatus } | null;
}

export function registerCatalogRoutes(app: FastifyInstance, d: CatalogRouteDeps): void {
  const { catalog: cat, guard, log } = d;
  const K = '/api/v1/kitchen';
  const idOf = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const need = (v: unknown, what: string) => { const n = idOf(v); if (!n) throw new KitchenError(404, `No such ${what}.`); return n; };

  /* ----------------------------------------------------------- items */

  app.get(`${K}/items`, guard(async (req) => ({ items: cat.items(typeof req.query?.q === 'string' ? req.query.q : undefined) })));

  app.post(`${K}/items`, guard(async (req, reply, p) => {
    const it = cat.createItem(req.body ?? {}, p.user);
    log(p, `POST ${K}/items`, it.name);
    return reply.code(201).send({ item: it });
  }));

  const itemDetail = (id: number) => {
    const item = cat.item(id);
    if (!item) throw new KitchenError(404, 'No such item.');
    const stores = new Map(cat.stores(true).map((s) => [s.id, s.name]));
    const aliases = cat.items().find((i) => i.id === id)?.aliases ?? [];
    return {
      item, aliases,
      products: cat.products(id),
      prices: cat.prices(id),
      preferences: cat.preferences(id),
      stores: cat.itemStores(id),
      offers: cat.offers(id).sort((a, b) => a.unit_price_micro - b.unit_price_micro)
        .map((o) => ({ ...o, store: stores.get(o.store_id) ?? null, unit_price: formatUnitPrice(o.unit_price_micro, o.dim) })),
    };
  };

  app.get(`${K}/items/:id`, guard(async (req) => itemDetail(need(req.params.id, 'item'))));

  app.patch(`${K}/items/:id`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'item');
    const it = cat.patchItem(id, req.body ?? {}, p.user);
    if (req.body?.density_g_per_ml !== undefined || req.body?.dimension !== undefined) cat.reassignItem(id);
    if (req.body?.name !== undefined) d.changed();
    log(p, `PATCH ${K}/items/:id`, `${id} ${it.name}`, req.body ?? {});
    return itemDetail(id);
  }));

  app.delete(`${K}/items/:id`, guard(async (req, reply, p) => {
    const id = need(req.params.id, 'item');
    if (!cat.deleteItem(id)) return reply.code(404).send({ error: 'No such item.' });
    log(p, `DELETE ${K}/items/:id`, String(id));
    return { ok: true };
  }));

  app.post(`${K}/items/:id/merge`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'item');
    const into = need(req.body?.into, 'item');
    const it = cat.mergeItems(id, into, p.user);
    cat.reassignItem(into);
    d.changed();
    log(p, `POST ${K}/items/:id/merge`, `${id} → ${into}`);
    return itemDetail(it.id);
  }));

  app.post(`${K}/items/:id/aliases`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'item');
    const key = cat.addAlias(id, req.body?.alias, 'manual', p.user);
    log(p, `POST ${K}/items/:id/aliases`, `${id} ${key}`);
    return itemDetail(id);
  }));

  app.delete(`${K}/items/:id/aliases/:alias`, guard(async (req, reply, p) => {
    const id = need(req.params.id, 'item');
    if (!cat.removeAlias(id, String(req.params.alias))) return reply.code(404).send({ error: 'No such alias.' });
    log(p, `DELETE ${K}/items/:id/aliases/:alias`, `${id} ${req.params.alias}`);
    return itemDetail(id);
  }));

  app.put(`${K}/items/:id/preference`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'item');
    const b = req.body ?? {};
    const store = b.store_id === null || b.store_id === undefined ? null : need(b.store_id, 'store');
    const product = b.product_id === null || b.product_id === undefined ? null : need(b.product_id, 'product');
    cat.setPreference(id, store, product, p.user);
    d.changed();
    log(p, `PUT ${K}/items/:id/preference`, String(id), { store, product });
    return itemDetail(id);
  }));

  /** An item's usual stores: {stores: [ids]} (empty = Anywhere). New rows of it go to each. */
  app.put(`${K}/items/:id/stores`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'item');
    cat.setItemStores(id, req.body?.stores);
    log(p, `PUT ${K}/items/:id/stores`, String(id), { stores: req.body?.stores });
    return itemDetail(id);
  }));

  /* ---------------------------------------------------------- stores */

  app.get(`${K}/stores`, guard(async () => ({ stores: cat.stores(true) })));

  app.post(`${K}/stores`, guard(async (req, reply, p) => {
    const s = cat.createStore(req.body ?? {}, p.user);
    log(p, `POST ${K}/stores`, s.name);
    return reply.code(201).send({ store: s, stores: cat.stores(true) });
  }));

  app.patch(`${K}/stores/:id`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'store');
    const s = cat.patchStore(id, req.body ?? {});
    log(p, `PATCH ${K}/stores/:id`, `${id} ${s.name}`, req.body ?? {});
    return { store: s, stores: cat.stores(true) };
  }));

  app.delete(`${K}/stores/:id`, guard(async (req, reply, p) => {
    const id = need(req.params.id, 'store');
    if (!cat.deleteStore(id)) return reply.code(404).send({ error: 'No such store.' });
    log(p, `DELETE ${K}/stores/:id`, String(id));
    return { stores: cat.stores(true) };
  }));

  /** One store's part of the list (`none` = Anywhere: on no store's list), with its estimate. */
  app.get(`${K}/stores/:id/list`, guard(async (req) => {
    const id = req.params.id === 'none' ? null : need(req.params.id, 'store');
    if (id !== null && !cat.store(id)) throw new KitchenError(404, 'No such store.');
    const view = d.listView() as { items: Array<{ checked: boolean; store_id: number | null; est_price_cents: number | null }> };
    const items = view.items.filter((i) => !i.checked && i.store_id === id);
    const priced = items.filter((i) => i.est_price_cents !== null);
    return { store: id === null ? null : cat.store(id), items, priced: priced.length, est_cents: priced.reduce((t, i) => t + (i.est_price_cents ?? 0), 0) };
  }));

  /* -------------------------------------------------- products, prices */

  /**
   * A product, optionally with a price seen at a store in the same step
   * (`store_id` + `price`): "Great Value flour 5 lb, $3.49 at Walmart".
   */
  app.post(`${K}/products`, guard(async (req, reply, p) => {
    const b = req.body ?? {};
    const store = b.store_id === undefined || b.store_id === null || b.store_id === '' ? null : cat.store(need(b.store_id, 'store'));
    if (b.store_id && !store) throw new KitchenError(404, 'No such store.');
    const prod = cat.createProduct({ ...b, chain: b.chain ?? (store ? chainOf(store.name) : 'other') }, p.user);
    const price = b.price !== undefined && b.price !== null && b.price !== ''
      ? cat.addPrice({ product_id: prod.id, store_id: store?.id ?? null, price: b.price, kind: b.kind ?? 'shelf', source: 'manual', promo: b.promo }, p.user)
      : null;
    d.changed();
    log(p, `POST ${K}/products`, prod.label, { item: prod.item_id, store: store?.id ?? null, price: price?.price_cents ?? null });
    return reply.code(201).send({ product: prod, price, ...itemDetail(prod.item_id) });
  }));

  app.delete(`${K}/products/:id`, guard(async (req, reply, p) => {
    const id = need(req.params.id, 'product');
    const prod = cat.product(id);
    if (!prod || !cat.deleteProduct(id)) return reply.code(404).send({ error: 'No such product.' });
    cat.reassignItem(prod.item_id);
    log(p, `DELETE ${K}/products/:id`, `${id} ${prod.label}`);
    return itemDetail(prod.item_id);
  }));

  app.post(`${K}/prices`, guard(async (req, reply, p) => {
    const b = req.body ?? {};
    // Over the API a person can record shelf prices or estimates; "paid" comes from receipts (in-process).
    if (b.kind === 'paid') throw new KitchenError(400, 'A paid price comes only from a confirmed receipt.');
    const o = cat.addPrice({ ...b, source: b.source === 'checkoff' ? 'checkoff' : 'manual' }, p.user);
    d.changed();
    log(p, `POST ${K}/prices`, String(o.item_id), { product: o.product_id, store: o.store_id, cents: o.price_cents, kind: o.kind });
    return reply.code(201).send({ price: o, ...itemDetail(o.item_id) });
  }));

  app.delete(`${K}/prices/:id`, guard(async (req, reply, p) => {
    const id = need(req.params.id, 'price');
    if (!cat.deletePrice(id)) return reply.code(404).send({ error: 'No such price.' });
    log(p, `DELETE ${K}/prices/:id`, String(id));
    return { ok: true };
  }));

  /** What Casa makes of some words, without changing anything: amount, pack size, item. */
  app.post(`${K}/resolve`, guard(async (req) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.slice(0, 300) : '';
    if (!text.trim()) throw new KitchenError(400, 'Send text to resolve.');
    const parsed = parseIngredientLine(text);
    const pack = parsePackSize(text);
    const price = typeof req.body?.price_cents === 'number' && pack ? unitPriceMicro(req.body.price_cents, pack.total_base) : null;
    return { text, key: nameKey(parsed.name), parsed, pack, unit_price: price !== null && pack ? formatUnitPrice(price, pack.dim) : null, resolution: cat.resolve(text) };
  }));

  /* -------------------------------------------------------- matching */

  app.get(`${K}/matches`, guard(async () => ({ pending: cat.pendingMatches() })));

  /** Ask Claude about the unmatched rows now (it also runs by itself after adds). */
  app.post(`${K}/normalize`, guard(async (req, _reply, p) => {
    if (!d.normalize) throw new KitchenError(409, 'Matching by Claude is not set up (ANTHROPIC_API_KEY).');
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0) : undefined;
    const out = await d.normalize(ids);
    log(p, `POST ${K}/normalize`, 'list', { ...out });
    return { ...d.listView(), outcome: out };
  }));

  /** A person decides: {item_id} | {new_item: {name, category?, dimension?}} | {free: true}. */
  app.post(`${K}/shopping/:id/match`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'list item');
    cat.confirm(id, req.body ?? {}, p.user);
    d.changed();
    log(p, `POST ${K}/shopping/:id/match`, String(id), req.body ?? {});
    return d.listView();
  }));

  /** Put a list row on another store's list too ({store_id}); a separate entry there. Moving is PATCH {store_id}. */
  app.post(`${K}/shopping/:id/also`, guard(async (req, _reply, p) => {
    const id = need(req.params.id, 'list item');
    const copy = cat.alsoAt(id, req.body?.store_id, p.user);
    d.changed();
    log(p, `POST ${K}/shopping/:id/also`, String(id), { store: req.body?.store_id, copy });
    return d.listView();
  }));

  app.get(`${K}/shopping/:id/history`, guard(async (req) => ({ history: cat.history(need(req.params.id, 'list item')) })));

  /* ----------------------------------------------------------- Alexa */

  app.get(`${K}/alexa`, guard(async (_req, reply) => (d.mirror ? { mirror: d.mirror.state() } : reply.code(404).send({ error: 'The Alexa list is not set up (CASA_KITCHEN_ALEXA_TODO).' }))));

  app.post(`${K}/alexa/sync`, guard(async (_req, reply, p) => {
    if (!d.mirror) return reply.code(409).send({ error: 'The Alexa list is not set up (CASA_KITCHEN_ALEXA_TODO).' });
    const mirror = await d.mirror.sync();
    log(p, `POST ${K}/alexa/sync`, 'mirror', { ok: mirror.ok, ...(mirror.last ?? {}) });
    if (mirror.ok === false) return reply.code(502).send({ error: mirror.error, mirror });
    return { ...d.listView(), mirror };
  }));

  /* ----------------------------------------------------------- usage */

  app.get(`${K}/usage`, guard(async () => ({ usage: cat.usage() })));
}
