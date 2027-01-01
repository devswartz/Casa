// Kitchen catalogue (docs/kitchen.md "Catalogue, stores and prices", "Matching
// items", "Alexa mirror"): pack sizes and unit prices, the deterministic
// resolver, stores (a name; items go where a person puts them), the Claude normaliser with a fake model, the
// two-way Alexa mirror against a fake Home Assistant, and the routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Kitchen, KitchenError, plainName } from '../dist/kitchen.js';
import { parsePackSize, packFrom, unitPriceMicro, formatUnitPrice, convertUnitPrice, parsePrice, toBase } from '../dist/kitchen-pack.js';
import { KitchenCatalog, chainOf, stripAmount, similarity, fuzzyCandidates } from '../dist/kitchen-catalog.js';
import { normalizePending, checkAnswer, NORMALIZE_SCHEMA } from '../dist/kitchen-normalize.js';
import { planAlexaSync, AlexaMirror, AlexaMirrors, parseAlexaLists, kitchenMirrorList, readTodo, stuckReason, DONE_GRACE_MS } from '../dist/kitchen-alexa.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';

/* --------------------------------------------------------- pack sizes */

test('parsePackSize: multipacks, sizes, counts', () => {
  const p = (s) => { const r = parsePackSize(s); return r && [r.count, r.size_qty, r.size_unit, r.dim]; };
  assert.deepEqual(p('Kirkland AP flour 2x10 lb'), [2, 10, 'lb', 'mass']);
  assert.deepEqual(p('Coke 12 x 355 ml'), [12, 355, 'ml', 'volume']);
  assert.deepEqual(p('tuna 2/16 oz'), [2, 16, 'oz', 'mass']);
  assert.deepEqual(p('LaCroix 12 pk 12 fl oz'), [12, 12, 'fl oz', 'volume']);
  assert.deepEqual(p('Great Value flour 5 lb bag'), [1, 5, 'lb', 'mass']);
  assert.deepEqual(p('yogurt 16 oz (pack of 4)'), [4, 16, 'oz', 'mass']);
  assert.deepEqual(p('Eggs 24 ct'), [1, 24, 'piece', 'count']);
  assert.deepEqual(p('paper towels 12 rolls'), [1, 12, 'piece', 'count']);
  assert.deepEqual(p('a dozen eggs'), [1, 12, 'piece', 'count']);
  assert.deepEqual(p('water 1.5L'), [1, 1.5, 'l', 'volume']);
  assert.deepEqual(p('milk 1 gallon'), [1, 1, 'gal', 'volume']);
  assert.deepEqual(p('olive oil 500 ml'), [1, 500, 'ml', 'volume']);
  assert.deepEqual(p('rice 2 kg'), [1, 2, 'kg', 'mass']);
  assert.equal(parsePackSize('bananas'), null);
  assert.equal(parsePackSize(''), null);
  assert.equal(parsePackSize(null), null);
  assert.equal(parsePackSize('Kirkland AP flour 2x10 lb').total_base, 9071.84);
  assert.equal(parsePackSize('12 x 355 ml').total_base, 4260);
  assert.deepEqual(packFrom(5, 'lb', 2) && [packFrom(5, 'lb', 2).count, packFrom(5, 'lb', 2).total_base], [2, 4535.92]);
  assert.equal(packFrom(5, 'frobs'), null);
  assert.equal(packFrom(0, 'lb'), null);
  assert.deepEqual(toBase(2, 'lb'), { qty: 907.184, dim: 'mass' });
  assert.equal(toBase(1, 'can'), null, 'a can has no base to compare');
});

test('unit prices: integer micro-cents, display, density', () => {
  const flour = parsePackSize('2x10 lb');
  const micro = unitPriceMicro(1299, flour.total_base);
  assert.equal(micro, 143190);
  assert.equal(formatUnitPrice(micro, 'mass'), '4.1¢/oz');
  assert.equal(formatUnitPrice(unitPriceMicro(399, 128 * 29.5735295625), 'volume'), '3.1¢/fl oz');
  assert.equal(formatUnitPrice(unitPriceMicro(599, 18), 'count'), '$0.33 each');
  assert.equal(formatUnitPrice(unitPriceMicro(1000, 28.3495), 'mass'), '$10.00/oz');
  assert.equal(formatUnitPrice(null, 'mass'), '');
  assert.equal(unitPriceMicro(100, 0), null);
  // price per ml at density 0.5 g/ml → per g doubles.
  assert.equal(convertUnitPrice(1000, 'volume', 'mass', 0.5), 2000);
  assert.equal(convertUnitPrice(1000, 'volume', 'mass', null), null, 'no density, no comparison');
  assert.equal(convertUnitPrice(1000, 'count', 'mass', 1), null);
  assert.equal(parsePrice('$3.49'), 349);
  assert.equal(parsePrice('12'), 1200);
  assert.equal(parsePrice('abc'), null);
});

/* ------------------------------------------------------- name matching */

test('qualifiers, amounts and similarity', () => {
  assert.deepEqual(plainName('Organic large eggs'), { name: 'eggs', attrs: ['organic', 'large'], unit: null });
  assert.deepEqual(plainName('organic'), { name: 'organic', attrs: [], unit: null }, 'never stripped to nothing');
  assert.equal(stripAmount('Milk (1 gal)'), 'Milk');
  assert.equal(similarity('flour', 'flour'), 1);
  assert.ok(similarity('all purpose flour', 'flour') >= 0.6, 'one name inside the other');
  assert.ok(similarity('tomato', 'potato') < 0.9);
  assert.ok(similarity('mozarella', 'mozzarella') >= 0.85, 'a misspelling is close');
  const c = fuzzyCandidates('mozarella', [{ key: 'mozzarella', item_id: 1, name: 'mozzarella' }, { key: 'parmesan', item_id: 2, name: 'parmesan' }]);
  assert.deepEqual(c.map((x) => x.item_id), [1]);
});

function setup() {
  const dir = tmpDir('casa-kcat-');
  const kitchen = new Kitchen({ dataDir: dir });
  let now = Date.parse('2026-12-16T12:00:00Z');
  const clock = () => now;
  const cat = new KitchenCatalog(kitchen.db, clock);
  return { dir, kitchen, cat, tick: (ms) => { now += ms; }, clock };
}

test('catalogue: seeded once from recipes and the list; aliases; merge; rename keeps the old name', () => {
  const dir = tmpDir('casa-kcat-');
  const kitchen = new Kitchen({ dataDir: dir });
  kitchen.createRecipe({ title: 'Pancakes', ingredients: ['2 cups flour', '2 large eggs', '1 cup milk'] }, 'devon');
  kitchen.addToShopping([{ name: 'Organic bananas', qty: 6, unit: null }], 'vida');
  const cat = new KitchenCatalog(kitchen.db);
  assert.deepEqual(cat.items().map((i) => i.name).sort(), ['bananas', 'eggs', 'flour', 'milk']);
  // A second construction does not seed again (an item deleted stays deleted).
  cat.deleteItem(cat.items().find((i) => i.name === 'milk').id);
  new KitchenCatalog(kitchen.db);
  assert.equal(cat.items().some((i) => i.name === 'milk'), false);

  const flour = cat.items().find((i) => i.name === 'flour');
  cat.addAlias(flour.id, 'AP flour', 'manual', 'devon');
  assert.equal(cat.resolve('2 cups AP flour').item_id, flour.id);
  assert.throws(() => cat.addAlias(flour.id, 'eggs', 'manual', 'devon'), (e) => e instanceof KitchenError && e.status === 409);
  const ap = cat.createItem({ name: 'all-purpose flour' }, 'devon');
  cat.mergeItems(flour.id, ap.id);
  assert.equal(cat.resolve('flour').item_id, ap.id, 'the merged name is an alias');
  assert.equal(cat.resolve('ap flour').item_id, ap.id, 'aliases move');
  cat.patchItem(ap.id, { name: 'plain flour' });
  assert.equal(cat.resolve('all-purpose flour').item_id, ap.id, 'the old name keeps working');
  assert.throws(() => cat.createItem({ name: 'Plain Flour' }, 'devon'), (e) => e.status === 409);
  assert.throws(() => cat.createItem({ name: 'x', dimension: 'weight' }, 'devon'), (e) => e.status === 400);
});

test('resolve: exact, alias, stripped, strict fuzzy, otherwise unmatched with candidates', () => {
  const { cat } = setup();
  const eggs = cat.createItem({ name: 'eggs' }, 'devon');
  const mozz = cat.createItem({ name: 'mozzarella' }, 'devon');
  cat.createItem({ name: 'cheddar' }, 'devon');
  const pt = cat.createItem({ name: 'paper towels', category: 'Household' }, 'devon');
  assert.deepEqual([cat.resolve('Eggs').state, cat.resolve('Eggs').via], ['exact', 'name']);
  const s = cat.resolve('a dozen organic jumbo eggs');
  assert.deepEqual([s.state, s.item_id, s.via], ['exact', eggs.id, 'stripped']);
  assert.deepEqual(s.attrs, ['organic', 'jumbo']);
  const f = cat.resolve('mozarella');
  assert.deepEqual([f.state, f.item_id, f.via], ['exact', mozz.id, 'fuzzy']);
  const u = cat.resolve('paper towel rolls');
  assert.equal(u.state, 'unmatched', 'close but not certain: asks');
  assert.equal(u.candidates[0].item_id, pt.id);
  assert.equal(cat.resolve('dragon fruit').state, 'unmatched');
});

/* ----------------------------------------------------- stores & prices */

test('stores: just a name; prices never move a row; estimates at its store; paid only from receipts', () => {
  const { kitchen, cat, tick } = setup();
  const flour = cat.createItem({ name: 'all-purpose flour' }, 'devon');
  cat.addAlias(flour.id, 'flour', 'manual', 'devon');
  const costco = cat.createStore({ name: 'Costco', chain: 'ignored', channel: 'ignored' }, 'devon');
  const walmart = cat.createStore({ name: 'Walmart' }, 'devon');
  assert.deepEqual(Object.keys(costco).sort(), ['active', 'id', 'name', 'sort'], 'a store is a name');
  assert.throws(() => cat.createStore({ name: 'costco' }, 'devon'), (e) => e.status === 409 && /already one of your stores/.test(e.message));
  assert.throws(() => cat.createStore({ name: '  ' }, 'devon'), (e) => e.status === 400);
  assert.deepEqual([chainOf('Costco Pewaukee'), chainOf('Pick n Save'), chainOf("Trader Joe's")], ['costco', 'kroger', 'other']);
  kitchen.addToShopping([{ name: 'flour', qty: 2, unit: 'lb' }], 'vida');
  cat.afterAdd('ui', 'vida');
  let row = cat.decorate(kitchen.shopping())[0];
  assert.deepEqual([row.item_id, row.store_id, row.origin, row.est_price_cents, row.usual_stores], [flour.id, null, 'ui', null, []], 'no usual store: Anywhere');

  const k = cat.createProduct({ item_id: flour.id, chain: 'costco', label: 'Kirkland AP flour 2x10 lb' }, 'devon');
  assert.deepEqual([k.pack_count, k.size_qty, k.size_unit], [2, 10, 'lb']);
  assert.equal(cat.item(flour.id).dimension, 'mass', 'the first sized product says how it is compared');
  cat.addPrice({ product_id: k.id, store_id: costco.id, price: '12.99' }, 'devon');
  assert.equal(kitchen.shopping()[0].store_id, null, 'a price does not move a row');

  // A person moves it: it is estimated there, and new flour goes there next time.
  cat.setStore(row.id, costco.id, 'devon');
  row = cat.decorate(kitchen.shopping())[0];
  assert.deepEqual([row.store_id, row.store_name, row.product_label, row.est_price_cents, row.price_source, row.unit_price], [costco.id, 'Costco', 'Kirkland AP flour 2x10 lb', 130, 'shelf', '4.1¢/oz']);
  assert.deepEqual(row.usual_stores, [costco.id]);
  const gv = cat.createProduct({ item_id: flour.id, chain: 'walmart', label: 'Great Value flour 5 lb' }, 'devon');
  cat.addPrice({ product_id: gv.id, store_id: walmart.id, price_cents: 100 }, 'devon');
  assert.equal(kitchen.shopping()[0].store_id, costco.id, 'much cheaper elsewhere: still where a person put it');
  assert.ok(cat.history(row.id).some((e) => e.kind === 'assigned' && e.actor === 'devon'));

  // Kind rules: paid only from a receipt or a check-off; bad input says why.
  assert.throws(() => cat.addPrice({ item_id: flour.id, price_cents: 100, kind: 'paid' }, 'devon'), (e) => e.status === 400);
  const paid = cat.addPrice({ product_id: k.id, store_id: costco.id, price_cents: 1199, kind: 'paid', source: 'receipt', receipt_line_id: 42 }, null);
  assert.deepEqual([paid.kind, paid.receipt_line_id, paid.unit_dim], ['paid', 42, 'mass']);
  assert.throws(() => cat.addPrice({ item_id: flour.id, price: 'free' }, 'devon'), (e) => e.status === 400);
  assert.throws(() => cat.addPrice({ item_id: 999, price_cents: 1 }, 'devon'), (e) => e.status === 404);

  // Old prices give no estimate; the row stays.
  tick(200 * 86_400_000);
  assert.equal(cat.offers(flour.id).length, 0);
  cat.reassignAll();
  assert.deepEqual([kitchen.shopping()[0].store_id, kitchen.shopping()[0].est_price_cents], [costco.id, null]);
  assert.equal(cat.prices(flour.id)[0].age_days, 200);

  // Deleting a store keeps its items, on Anywhere, and forgets it as usual store.
  cat.deleteStore(costco.id);
  assert.equal(kitchen.shopping().length, 1);
  assert.equal(kitchen.shopping()[0].store_id, null);
  assert.deepEqual(cat.itemStores(flour.id), []);
});

test('stores: an item on several lists is an entry on each; move, also add, tick off on its own', () => {
  const { kitchen, cat } = setup();
  const milk = cat.createItem({ name: 'milk' }, 'devon');
  const tp = cat.createItem({ name: 'toilet paper' }, 'devon');
  const costco = cat.createStore({ name: 'Costco' }, 'devon');
  const walmart = cat.createStore({ name: 'Walmart' }, 'devon');
  const aldi = cat.createStore({ name: 'Aldi' }, 'devon');
  cat.setItemStores(milk.id, [costco.id, walmart.id]);
  assert.throws(() => cat.setItemStores(milk.id, [999]), (e) => e.status === 404);
  assert.throws(() => cat.setItemStores(milk.id, 'costco'), (e) => e.status === 400);
  kitchen.addToShopping([{ name: 'milk', qty: 1, unit: 'gal' }, { name: 'toilet paper', qty: null, unit: null }], 'vida');
  cat.afterAdd('ui', 'vida');
  const at = (name) => kitchen.shopping().filter((i) => i.name === name && !i.checked).map((i) => i.store_id).sort();
  assert.deepEqual(at('milk'), [costco.id, walmart.id].sort(), 'milk is on both lists');
  assert.deepEqual(at('toilet paper'), [null], 'no usual store: Anywhere');

  // Toilet paper: Walmart as a stopgap, also Costco for bulk. Both remembered.
  const tpRow = kitchen.shopping().find((i) => i.name === 'toilet paper');
  cat.setStore(tpRow.id, walmart.id, 'devon');
  const copy = cat.alsoAt(tpRow.id, costco.id, 'devon');
  assert.deepEqual(at('toilet paper'), [costco.id, walmart.id].sort());
  assert.deepEqual(cat.itemStores(tp.id).sort(), [costco.id, walmart.id].sort());
  assert.throws(() => cat.alsoAt(tpRow.id, costco.id, 'devon'), (e) => e.status === 409 && /already on the Costco list/.test(e.message));
  assert.throws(() => cat.alsoAt(tpRow.id, null, 'devon'), (e) => e.status === 400);
  assert.ok(cat.history(copy).some((e) => e.kind === 'added' && e.detail.also));

  // Ticking it off at Walmart leaves Costco's entry open.
  kitchen.patchItem(tpRow.id, { checked: true }, 'vida');
  assert.deepEqual(at('toilet paper'), [costco.id]);

  // Milk moves from Walmart to Aldi; adding more milk on the Costco list adds up there only.
  const wm = kitchen.shopping().find((i) => i.name === 'milk' && i.store_id === walmart.id);
  cat.setStore(wm.id, aldi.id, 'devon');
  assert.deepEqual(cat.itemStores(milk.id).sort(), [costco.id, aldi.id].sort());
  kitchen.addToShopping([{ name: 'milk', qty: 1, unit: 'gal' }], 'devon', null, { store_id: costco.id });
  cat.afterAdd('ui', 'devon');
  const milks = kitchen.shopping().filter((i) => i.name === 'milk');
  assert.deepEqual(milks.map((i) => [i.store_id, i.qty]).sort(), [[costco.id, 2], [aldi.id, 1]].sort());

  // Moving onto a list that has it already adds up there; moving to Anywhere forgets the store.
  const ald = milks.find((i) => i.store_id === aldi.id);
  cat.setStore(ald.id, costco.id, 'devon');
  assert.deepEqual(kitchen.shopping().filter((i) => i.name === 'milk').map((i) => [i.store_id, i.qty]), [[costco.id, 3]]);
  const last = kitchen.shopping().find((i) => i.name === 'milk');
  cat.setStore(last.id, null, 'devon');
  assert.deepEqual([at('milk'), cat.itemStores(milk.id)], [[null], []]);

  // A store's list: a new item added there stays there, whatever its usual stores.
  kitchen.addToShopping([{ name: 'toilet paper', qty: null, unit: null }], 'devon', null, { store_id: aldi.id });
  cat.afterAdd('ui', 'devon');
  assert.deepEqual(at('toilet paper'), [costco.id, aldi.id].sort());
});

test('stores: the old store data is kept as it was (names; rows stay where they are)', () => {
  const dir = tmpDir('casa-kcat-');
  const kitchen = new Kitchen({ dataDir: dir });
  const cat0 = new KitchenCatalog(kitchen.db);
  // As it was before: a chain and a channel, a row placed by price (not locked).
  kitchen.db.prepare("INSERT INTO kitchen_stores (name, chain, channel, created_by, created_at) VALUES ('Costco Pewaukee', 'costco', 'pickup', 'devon', '2026-12-01')").run();
  kitchen.addToShopping([{ name: 'eggs', qty: 24, unit: null }, { name: 'bread', qty: null, unit: null }], 'devon');
  cat0.afterAdd('ui', 'devon');
  const sid = kitchen.db.prepare('SELECT id FROM kitchen_stores').get().id;
  kitchen.db.prepare("UPDATE kitchen_shopping SET store_id = ?, store_locked = 0 WHERE name = 'eggs'").run(sid);
  kitchen.db.prepare("DELETE FROM kitchen_settings WHERE key = 'stores_simple'").run();
  const cat = new KitchenCatalog(kitchen.db);
  assert.deepEqual(cat.stores().map((s) => s.name), ['Costco Pewaukee']);
  const rows = kitchen.shopping();
  assert.equal(rows.length, 2, 'no item lost');
  assert.deepEqual(rows.map((r) => [r.name, r.store_id, r.store_locked]).sort(), [['bread', null, 0], ['eggs', sid, 1]]);
  cat.reassignAll();
  assert.equal(kitchen.shopping().find((r) => r.name === 'eggs').store_id, sid);
  // Runs once.
  kitchen.db.prepare("UPDATE kitchen_shopping SET store_locked = 0 WHERE name = 'eggs'").run();
  new KitchenCatalog(kitchen.db);
  assert.equal(kitchen.shopping().find((r) => r.name === 'eggs').store_locked, 0);
});

test('a preferred product at a store is the one estimated', () => {
  const { kitchen, cat } = setup();
  const milk = cat.createItem({ name: 'milk' }, 'devon');
  const s = cat.createStore({ name: 'Pick n Save' }, 'devon');
  const a = cat.createProduct({ item_id: milk.id, chain: 'kroger', label: 'Kroger 2% milk 1 gal' }, 'devon');
  const b = cat.createProduct({ item_id: milk.id, chain: 'kroger', label: 'Fairlife 52 fl oz' }, 'devon');
  cat.addPrice({ product_id: a.id, store_id: s.id, price_cents: 299 }, 'devon');
  cat.addPrice({ product_id: b.id, store_id: s.id, price_cents: 449 }, 'devon');
  cat.setItemStores(milk.id, [s.id]);
  kitchen.addToShopping([{ name: 'milk', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  assert.equal(kitchen.shopping()[0].store_id, s.id, 'its usual store');
  assert.deepEqual([kitchen.shopping()[0].product_id, kitchen.shopping()[0].est_price_cents], [a.id, 299], 'no amount: one pack of the cheapest');
  cat.setPreference(milk.id, s.id, b.id, 'vida');
  assert.deepEqual([kitchen.shopping()[0].product_id, kitchen.shopping()[0].est_price_cents], [b.id, 449]);
  assert.equal(cat.createProduct({ item_id: milk.id, chain: 'kroger', label: 'fairlife 52 FL OZ' }, 'devon').id, b.id, 'same chain + label is the same product');
});

test('afterAdd: a new row of an item already on the list folds into it', () => {
  const { kitchen, cat } = setup();
  const ap = cat.createItem({ name: 'all-purpose flour' }, 'devon');
  cat.addAlias(ap.id, 'AP flour', 'manual', 'devon');
  kitchen.addToShopping([{ name: 'all-purpose flour', qty: 1, unit: 'lb' }], 'devon');
  cat.afterAdd('recipe', 'devon');
  kitchen.addToShopping([{ name: 'AP flour', qty: 8, unit: 'oz' }], 'vida');
  cat.afterAdd('ui', 'vida');
  const rows = kitchen.shopping();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].qty, rows[0].unit, rows[0].origin], [1.5, 'lb', 'recipe']);
  assert.ok(cat.history(rows[0].id).some((e) => e.kind === 'merged' && e.actor === 'vida'));
});

/* ---------------------------------------------------------- normaliser */

function fakeLlm(answer) {
  const calls = [];
  const llm = async (lines) => { calls.push(lines); return { answers: answer(lines), usage: { input_tokens: 300, output_tokens: 80 }, model: 'fake' }; };
  return { llm, calls };
}

test('normaliser: a sure answer is applied, an unsure one waits for a person, the words are remembered', async () => {
  const { kitchen, cat } = setup();
  const scal = cat.createItem({ name: 'green onions' }, 'devon');
  kitchen.addToShopping([{ name: 'scallions', qty: 1, unit: 'bunch' }, { name: 'tp', qty: null, unit: null }], 'vida');
  const unmatched = cat.afterAdd('ui', 'vida');
  assert.equal(unmatched.length, 2);
  const { llm, calls } = fakeLlm((lines) => lines.map((l) => (l.text === 'scallions'
    ? { index: l.index, item_id: null, new_name: 'Green onions', category: 'Produce', dimension: 'count', confidence: 0.93, brand: null, reason: 'synonym' }
    : { index: l.index, item_id: 777, new_name: 'toilet paper', category: 'Household', dimension: 'count', confidence: 0.55, brand: null, reason: 'abbreviation' })));
  const out = await normalizePending(cat, llm, { model: 'fake', dailyTokenCap: 10_000 });
  assert.deepEqual([out.asked, out.applied, out.suggested, out.error], [2, 1, 1, null]);
  assert.equal(calls.length, 1, 'one batched call');
  assert.ok(calls[0].every((l) => Array.isArray(l.candidates)), 'candidates, not the catalogue');
  const pend = cat.pendingMatches();
  assert.deepEqual(pend.map((p) => p.match_state), ['suggested']);
  const sRow = kitchen.shopping().find((r) => r.name === 'green onions');
  assert.equal(sRow.item_id, scal.id, 'a known name becomes the match');
  assert.equal(kitchen.shopping().find((r) => r.name === 'tp').item_id, null, 'an unsure answer changes nothing');
  const tp = pend.find((p) => p.name === 'tp');
  assert.equal(tp.info.llm.item_id, null, 'an id that was not a candidate is dropped');
  assert.equal(tp.info.llm.new_name, 'toilet paper');
  assert.deepEqual(cat.usage().map((u) => [u.provider, u.endpoint, u.calls, u.input_tokens, u.output_tokens]), [['anthropic', 'normalize', 1, 300, 80]]);

  // Scallions are an alias already; tp is confirmed as a new item.
  cat.confirm(tp.id, { new_item: { name: 'toilet paper', category: 'Household' } }, 'vida');
  assert.equal(cat.resolve('scallions').item_id, scal.id);
  assert.equal(cat.resolve('tp').state, 'exact');
  assert.equal(kitchen.shopping().find((r) => r.name === 'toilet paper').category, 'Household', 'the item aisle is taken');
  assert.equal(cat.pendingMatches().length, 0);
  const h = cat.history(tp.id).find((e) => e.kind === 'matched' && e.detail.confirmed);
  assert.deepEqual([h.actor, h.detail.suggested], ['vida', 'toilet paper']);
  assert.ok(cat.history(sRow.id).some((e) => e.kind === 'matched' && e.detail.via === 'claude'), 'the history says Claude did it');

  // Words seen before come from the cache; asked rows are not asked again.
  kitchen.addToShopping([{ name: 'tp', qty: 2, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  assert.equal(kitchen.shopping().filter((r) => r.name === 'toilet paper').length, 1, 'tp now resolves and folds');
  assert.equal((await normalizePending(cat, llm, { model: 'fake', dailyTokenCap: 10_000 })).asked, 0);
  assert.equal(calls.length, 1);

  // Free text by choice: stays as typed, never asked again.
  kitchen.addToShopping([{ name: 'something for the party', qty: null, unit: null }], 'devon');
  const [party] = cat.afterAdd('ui', 'devon');
  cat.confirm(party, { free: true }, 'devon');
  assert.equal(kitchen.getItem(party).match_state, 'free');
  assert.equal(cat.pendingMatches().length, 0);
});

test('normaliser: no key, over budget and errors leave rows as typed and say why', async () => {
  const { kitchen, cat } = setup();
  kitchen.addToShopping([{ name: 'zatar', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  let out = await normalizePending(cat, null, { model: 'fake', dailyTokenCap: 10 });
  assert.match(out.error, /not set up/);
  assert.match(cat.pendingMatches()[0].info.llm_error, /not set up/);

  const { kitchen: k2, cat: c2 } = setup();
  k2.addToShopping([{ name: 'zatar', qty: null, unit: null }], 'devon');
  c2.afterAdd('ui', 'devon');
  c2.meter('anthropic', 'normalize', { input_tokens: 50, output_tokens: 0 });
  const { llm, calls } = fakeLlm(() => []);
  out = await normalizePending(c2, llm, { model: 'fake', dailyTokenCap: 50 });
  assert.match(out.error, /budget/);
  assert.equal(calls.length, 0, 'over the cap: no call');

  const { kitchen: k3, cat: c3 } = setup();
  k3.addToShopping([{ name: 'zatar', qty: null, unit: null }], 'devon');
  c3.afterAdd('ui', 'devon');
  out = await normalizePending(c3, async () => { throw Object.assign(new KitchenError(502, 'Claude could not match the items: boom'), { usage: { input_tokens: 10, output_tokens: 0 } }); }, { model: 'fake', dailyTokenCap: 10_000 });
  assert.match(out.error, /boom/);
  assert.equal(c3.usage()[0].errors, 1, 'errors are metered too');
  assert.equal(k3.shopping()[0].item_id, null);
});

test('checkAnswer and the schema', () => {
  const line = { index: 0, text: 'x', candidates: [{ id: 5, name: 'a' }] };
  assert.equal(checkAnswer({ item_id: 6, new_name: null, confidence: 1 }, line), null, 'not a candidate and no name: nothing');
  assert.equal(checkAnswer({ item_id: 5, confidence: 7, category: 'Nope', dimension: 'weight' }, line).confidence, 1);
  assert.equal(checkAnswer({ item_id: 5, category: 'Nope' }, line).category, null);
  assert.equal(checkAnswer(null, line), null);
  assert.deepEqual(NORMALIZE_SCHEMA.properties.answers.items.required.slice(0, 3), ['index', 'item_id', 'new_name']);
});

/* --------------------------------------------------------- Alexa: plan */

const T0 = Date.parse('2026-12-16T12:00:00Z');
const kinds = (plan) => plan.actions.map((a) => a.kind);

test('planAlexaSync: each case in isolation', () => {
  const row = (o) => ({ id: 1, uid: 'u1', summary: 'milk', shopping_id: 10, base: 'needs_action', origin: 'casa', created_at: new Date(T0).toISOString(), missing_since: null, ...o });
  const milk = { id: 10, name: 'milk', checked: false };
  const a = (o) => ({ uid: 'u1', summary: 'milk', status: 'needs_action', ...o });
  const plan = (alexa, rows, casa, extra = {}) => planAlexaSync({ alexa, rows, casa, now: T0, ...extra });

  // In step: nothing to do.
  assert.deepEqual(kinds(plan([a()], [row()], [milk])), []);
  // New Casa item → pushed by name only.
  assert.deepEqual(plan([], [], [milk]).actions, [{ kind: 'alexa_add', shopping_id: 10, summary: 'milk' }]);
  // Checked off on Alexa → checked in Casa.
  assert.deepEqual(plan([a({ status: 'completed' })], [row()], [milk]).actions.slice(0, 1), [{ kind: 'casa_check', shopping_id: 10, checked: true }]);
  // Checked in Casa → completed on Alexa.
  assert.deepEqual(plan([a()], [row()], [{ ...milk, checked: true }]).actions[0], { kind: 'alexa_status', uid: 'u1', status: 'completed' });
  // Both moved the same way: nothing but the new base.
  assert.deepEqual(kinds(plan([a({ status: 'completed' })], [row()], [{ ...milk, checked: true }])), ['row_update']);
  // Deleted in Casa → deleted on Alexa.
  assert.deepEqual(kinds(plan([a()], [row()], [])), ['alexa_remove', 'row_drop']);
  // Deleted on Alexa (list well under the window) → deleted in Casa.
  assert.deepEqual(kinds(plan([], [row()], [milk])), ['casa_remove', 'row_drop']);
  // ...but not when Alexa's list is full: it may only have scrolled out.
  const full = Array.from({ length: 100 }, (_, i) => a({ uid: `h${i}`, summary: `old ${i}`, status: 'completed' }));
  const fp = plan(full, [row(), ...full.map((f, i) => row({ id: 100 + i, uid: f.uid, summary: f.summary, shopping_id: null, origin: 'history', base: 'completed' }))], [milk]);
  assert.deepEqual([fp.trusted, fp.missing, fp.open, fp.done], [false, 1, 0, 100]);
  // ...and the ticked ones Casa already knows are cleared off at once (30 per sync, in batches of 10), so the window frees up.
  assert.deepEqual(kinds(fp), ['row_update', 'alexa_remove_done', 'alexa_remove_done', 'alexa_remove_done']);
  assert.deepEqual([fp.clearing, fp.more], [30, 70]);
  // Said to Alexa → a Casa item.
  assert.deepEqual(plan([a({ uid: 'u9', summary: 'Hot dog buns' })], [], []).actions, [{ kind: 'casa_add', name: 'Hot dog buns', uid: 'u9' }]);
  // On both already (first sync, or the old one-way "Milk (1 gal)") → linked, not duplicated.
  assert.deepEqual(plan([a({ uid: 'u9', summary: 'Milk (1 gal)' })], [], [milk]).actions, [{ kind: 'link_new', uid: 'u9', shopping_id: 10, summary: 'Milk (1 gal)', base: 'needs_action' }]);
  // Completed items Casa never had → history, ignored from then on.
  assert.deepEqual(kinds(plan([a({ uid: 'u9', status: 'completed' })], [], [])), ['history']);
  // Echo: Casa's own add comes back with a uid → linked, not imported.
  const pending = row({ uid: null });
  assert.deepEqual(plan([a({ uid: 'u5' })], [pending], [milk]).actions, [{ kind: 'link', row_id: 1, uid: 'u5', summary: 'milk' }]);
  // Not there yet: wait (unconfirmed after 10 min), retry after a day.
  assert.deepEqual(kinds(plan([], [pending], [milk])), []);
  assert.equal(plan([], [pending], [milk], { now: T0 + 11 * 60_000 }).unconfirmed, 1);
  assert.deepEqual(kinds(plan([], [pending], [milk], { now: T0 + 25 * 3600_000 })), ['row_drop', 'alexa_add']);
  // Renamed on Alexa → renamed in Casa; renamed in Casa → renamed on Alexa.
  assert.deepEqual(plan([a({ summary: 'oat milk' })], [row()], [milk]).actions[0], { kind: 'casa_rename', shopping_id: 10, name: 'oat milk' });
  assert.deepEqual(plan([a()], [row()], [{ ...milk, name: 'oat milk' }]).actions[0], { kind: 'alexa_rename', uid: 'u1', summary: 'oat milk' });
  // Re-opened on Alexa after being history → wanted again.
  const hist = row({ shopping_id: null, origin: 'history', base: 'completed' });
  assert.deepEqual(kinds(plan([a()], [hist], [])), ['row_drop', 'casa_add']);
});

test('planAlexaSync: housekeeping removes only ticked items Casa already reflects', () => {
  const H = 3600_000;
  const row = (o) => ({ id: 1, uid: 'u1', summary: 'milk', shopping_id: 10, base: 'completed', origin: 'casa', created_at: new Date(T0 - 5 * H).toISOString(), missing_since: null, done_at: new Date(T0 - 3 * H).toISOString(), ...o });
  const milk = { id: 10, name: 'milk', checked: true };
  const a = (o) => ({ uid: 'u1', summary: 'milk', status: 'completed', ...o });
  const plan = (alexa, rows, casa, extra = {}) => planAlexaSync({ alexa, rows, casa, now: T0, ...extra });
  const removed = (p) => p.actions.filter((x) => x.kind === 'alexa_remove_done').flatMap((x) => x.items.map((i) => i.uid));

  // Ticked on both sides for longer than the grace period → removed from Alexa (Casa keeps it ticked).
  let p = plan([a()], [row()], [milk]);
  assert.deepEqual(p.actions, [{ kind: 'alexa_remove_done', items: [{ uid: 'u1', row_id: 1 }] }]);
  assert.equal(p.trusted, true);
  // Within the grace period → left alone (a slip can still be un-ticked).
  assert.deepEqual(kinds(plan([a()], [row({ done_at: new Date(T0 - DONE_GRACE_MS / 2).toISOString() })], [milk])), []);
  // Just ticked on Alexa: Casa is ticked (done_at stamped); not removed in the same sync, even with a full read.
  const fill = Array.from({ length: 99 }, (_, i) => ({ uid: `o${i}`, summary: `x${i}`, status: 'needs_action' }));
  const fillRows = fill.map((f, i) => row({ id: 200 + i, uid: f.uid, summary: f.summary, shopping_id: 200 + i, base: 'needs_action', done_at: null }));
  const fillCasa = fill.map((f, i) => ({ id: 200 + i, name: f.summary, checked: false }));
  p = plan([a(), ...fill], [row({ base: 'needs_action', done_at: null }), ...fillRows], [{ ...milk, checked: false }, ...fillCasa]);
  assert.deepEqual(p.actions, [{ kind: 'casa_check', shopping_id: 10, checked: true }, { kind: 'row_update', row_id: 1, base: 'completed', done_at: new Date(T0).toISOString() }]);
  // Open items are never housekeeping, even when they fill the window.
  assert.deepEqual([p.trusted, p.open, removed(p)], [false, 99, []]);
  // Un-ticked in Casa → re-opened on Alexa, not removed.
  assert.deepEqual(kinds(plan([a()], [row()], [{ ...milk, checked: false }])), ['alexa_status', 'row_update']);
  // A ticked Alexa item Casa never saw → recorded as history first, never removed in the same sync.
  p = plan([a({ uid: 'n1', summary: 'batteries' })], [], [], { window: 1, margin: 0 });
  assert.deepEqual([kinds(p), p.trusted], [['history'], false]);
  // ...and on the next sync (Casa reflects it now): out once the grace is over, or at once while the read is full.
  const hist = row({ id: 5, uid: 'n1', summary: 'batteries', shopping_id: null, origin: 'history', created_at: new Date(T0).toISOString(), done_at: new Date(T0).toISOString() });
  assert.deepEqual(removed(plan([a({ uid: 'n1', summary: 'batteries' })], [hist], [])), []);
  assert.deepEqual(removed(plan([a({ uid: 'n1', summary: 'batteries' })], [hist], [], { now: T0 + DONE_GRACE_MS })), ['n1']);
  assert.deepEqual(removed(plan([a({ uid: 'n1', summary: 'batteries' })], [hist], [], { window: 1, margin: 0 })), ['n1']);
  // Older rows without done_at count from when they were recorded; a pending rename holds the removal.
  assert.deepEqual(removed(plan([a()], [row({ done_at: null })], [milk])), ['u1']);
  assert.deepEqual(removed(plan([a({ summary: 'oat milk' })], [row()], [milk])), []);
});

test('Alexa stuckReason: plain, and only when really stuck', () => {
  const base = { ok: true, at: 'x', error: null, alexa_items: 40, open: 40, done: 0, trusted: true, unconfirmed: 0, missing: 0, full_since: null, failures: 0, last: null };
  assert.equal(stuckReason(base, T0), null);
  assert.equal(stuckReason({ ...base, ok: false, error: 'E', failures: 1 }, T0), null, 'a single failed sync is retried quietly');
  assert.equal(stuckReason({ ...base, ok: false, error: 'remove_item answered 500', failures: 2 }, T0), 'The Alexa list is not in step: remove_item answered 500');
  // Full read while ticked items are being cleared: quiet for a while...
  const full = { ...base, alexa_items: 100, open: 4, done: 96, trusted: false, full_since: new Date(T0).toISOString() };
  assert.equal(stuckReason(full, T0 + 60_000), null);
  // ...shown if it stays full, or at once when the OPEN items alone fill the window.
  assert.match(stuckReason(full, T0 + 31 * 60_000), /newest 100 items \(4 open\)/);
  assert.match(stuckReason({ ...full, open: 97, done: 3 }, T0), /97 open/);
  assert.match(stuckReason({ ...base, unconfirmed: 2 }, T0), /2 items sent to the Alexa list are not showing/);
});

/* ---------------------------------------------- Alexa: against fake HA */

function fakeHa(entity = 'todo.shop') {
  let n = 0;
  const items = [];
  const calls = [];
  let down = false;
  let refuse = null;
  const ha = {
    items, calls,
    set down(v) { down = v; },
    /** A service name HA refuses (500 with a reason), or null. */
    set refuse(v) { refuse = v; },
    request: async (type, payload) => {
      if (down) return null;
      assert.equal(type, 'todo/item/list');
      assert.equal(payload.entity_id, entity);
      // Like the real integration: only the newest 100 come back.
      return { items: items.slice(0, 100).map((i) => ({ ...i })) };
    },
    call: async (domain, service, data) => {
      calls.push([service, data]);
      assert.equal(domain, 'todo');
      if (service === refuse) return { status: 500, body: 'Amazon said no' };
      const find = (x = data.item) => items.findIndex((i) => i.uid === x || i.summary === x);
      if (service === 'add_item') items.unshift({ uid: `${entity === 'todo.shop' ? '' : `${entity}-`}uid${++n}`, summary: data.item, status: 'needs_action' });
      else if (service === 'update_item') { const i = find(); if (i < 0) return { status: 400, body: 'no item' }; if (data.status) items[i].status = data.status; if (data.rename) items[i].summary = data.rename; }
      else if (service === 'remove_item') {
        // HA takes one item or a list; any unknown one fails the call (as HA does).
        const all = [].concat(data.item);
        if (all.some((x) => find(x) < 0)) return { status: 400, body: 'no item' };
        for (const x of all) items.splice(find(x), 1);
      }
      return { status: 200, body: [] };
    },
    // What a person does by voice / in the Alexa app.
    say: (summary) => items.unshift({ uid: `alexa${++n}`, summary, status: 'needs_action' }),
  };
  return ha;
}

function mirrorSetup() {
  const s = setup();
  const ha = fakeHa();
  const asked = [];
  const mirror = new AlexaMirror(s.kitchen.db, { entity: 'todo.shop', list: () => readTodo(ha.request, 'todo.shop'), call: ha.call },
    kitchenMirrorList(s.kitchen, s.cat, (ids) => asked.push(...ids)), s.clock);
  return { ...s, ha, mirror, asked };
}

test('Alexa mirror: an item on two stores\' lists is one Alexa item; the other shows once it is ticked off', () => {
  const { kitchen, cat } = setup();
  const milk = cat.createItem({ name: 'milk' }, 'devon');
  const a = cat.createStore({ name: 'Costco' }, 'devon');
  const b = cat.createStore({ name: 'Walmart' }, 'devon');
  cat.setItemStores(milk.id, [a.id, b.id]);
  kitchen.addToShopping([{ name: 'milk', qty: 1, unit: 'gal' }], 'devon');
  cat.afterAdd('ui', 'devon');
  const list = kitchenMirrorList(kitchen, cat, () => {});
  assert.equal(kitchen.shopping().length, 2);
  const open = list.rows().filter((r) => !r.checked);
  assert.deepEqual(open.map((r) => r.name), ['milk']);
  list.check(open[0].id, true);
  assert.deepEqual(list.rows().map((r) => r.checked).sort(), [false, true]);
});

test('Alexa mirror: two-way round trip, idempotent, no echo', async () => {
  const { kitchen, cat, ha, mirror, asked } = mirrorSetup();
  cat.createItem({ name: 'milk' }, 'devon');
  // Already on Alexa before the mirror: one open, one old completed.
  ha.items.push({ uid: 'old1', summary: 'Milk (1 gal)', status: 'needs_action' }, { uid: 'old2', summary: 'batteries', status: 'completed' });
  kitchen.addToShopping([{ name: 'milk', qty: 1, unit: 'gal' }, { name: 'eggs', qty: 12, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');

  let st = await mirror.sync();
  assert.equal(st.ok, true);
  assert.deepEqual(ha.calls, [['add_item', { entity_id: 'todo.shop', item: 'eggs' }]], 'milk linked, eggs pushed by name only');
  assert.equal(kitchen.shopping().length, 2, 'the completed one is not imported');

  // Running again changes nothing (eggs links to its uid, no echo import).
  ha.calls.length = 0;
  await mirror.sync(); await mirror.sync();
  assert.deepEqual(ha.calls, []);
  assert.equal(kitchen.shopping().length, 2);

  // Voice: "add hot dog buns" → a Casa item, origin alexa, asked to Claude when unmatched.
  ha.say('hot dog buns');
  st = await mirror.sync();
  const buns = kitchen.shopping().find((i) => i.name === 'hot dog buns');
  assert.ok(buns);
  assert.deepEqual([buns.origin, buns.added_by], ['alexa', 'alexa']);
  assert.deepEqual(asked, [buns.id]);
  assert.equal(st.last.pulled, 1);
  assert.deepEqual(ha.calls, [], 'nothing pushed back');

  // Checked off on Alexa → checked in Casa, by alexa.
  ha.items.find((i) => i.summary === 'eggs').status = 'completed';
  await mirror.sync();
  const eggs = kitchen.shopping().find((i) => i.name === 'eggs');
  assert.deepEqual([eggs.checked, eggs.checked_by], [true, 'alexa']);
  assert.ok(cat.history(eggs.id).some((e) => e.kind === 'checked' && e.actor === 'alexa'));

  // Checked in Casa → completed on Alexa; un-checked → open again.
  const milk = kitchen.shopping().find((i) => i.name === 'milk');
  kitchen.patchItem(milk.id, { checked: true }, 'vida');
  await mirror.sync();
  assert.equal(ha.items.find((i) => i.uid === 'old1').status, 'completed');
  kitchen.patchItem(milk.id, { checked: false }, 'vida');
  await mirror.sync();
  assert.equal(ha.items.find((i) => i.uid === 'old1').status, 'needs_action');

  // Deleted on Alexa → deleted in Casa.
  ha.items.splice(ha.items.findIndex((i) => i.summary === 'hot dog buns'), 1);
  await mirror.sync();
  assert.equal(kitchen.shopping().some((i) => i.name === 'hot dog buns'), false);
  assert.ok(cat.history(buns.id).some((e) => e.kind === 'removed' && e.actor === 'alexa'));

  // Cleared in Casa → removed from Alexa (keeps Alexa's window clear).
  kitchen.clearChecked();
  ha.calls.length = 0;
  await mirror.sync();
  assert.deepEqual(ha.calls.map((c) => c[0]), ['remove_item']);
  assert.equal(ha.items.some((i) => i.summary === 'eggs'), false);

  // Renamed in Casa → renamed on Alexa.
  kitchen.patchItem(milk.id, { name: 'oat milk' }, 'vida');
  await mirror.sync();
  assert.equal(ha.items.find((i) => i.uid === 'old1').summary, 'oat milk');
  assert.deepEqual(ha.items.map((i) => i.summary).sort(), ['batteries', 'oat milk']);
});

test('Alexa mirror: HA down → nothing changes; it says why once it keeps failing', async () => {
  const { kitchen, cat, ha, mirror } = mirrorSetup();
  kitchen.addToShopping([{ name: 'bread', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  await mirror.sync();
  ha.items.length = 0; // Alexa "lost" bread, but HA is down: never read as a deletion.
  ha.down = true; ha.calls.length = 0;
  let st = await mirror.sync();
  assert.equal(st.ok, false);
  assert.match(st.error, /did not answer/);
  assert.equal(st.stuck, null, 'one blip is not shown');
  st = await mirror.sync();
  assert.match(st.stuck, /not in step: Home Assistant did not answer/);
  assert.deepEqual(ha.calls, []);
  assert.equal(kitchen.shopping().length, 1);
  ha.down = false;
  // A malformed list is not acted on.
  assert.equal(await readTodo(async () => ({ items: [{ summary: 'x' }] }), 'todo.shop'), null);
  // The constructor drops the old on/off flag.
  kitchen.db.prepare("INSERT OR REPLACE INTO kitchen_settings (key, value, updated_by, updated_at) VALUES ('alexa_mirror', 'off', 'devon', 'x')").run();
  new AlexaMirror(kitchen.db, { entity: 'todo.shop', list: async () => [], call: ha.call }, kitchenMirrorList(kitchen, cat, () => {}));
  assert.equal(cat.setting('alexa_mirror'), null);
});

test('Alexa mirror: an HA refusal is visible and retried', async () => {
  const { kitchen, cat, ha, mirror } = mirrorSetup();
  kitchen.addToShopping([{ name: 'bread', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  const real = ha.call;
  const m2 = new AlexaMirror(kitchen.db, { entity: 'todo.shop', list: () => readTodo(ha.request, 'todo.shop'), call: async () => ({ status: 500, body: 'x' }) },
    kitchenMirrorList(kitchen, cat, () => {}));
  const st = await m2.sync();
  assert.equal(st.ok, false);
  assert.match(st.error, /add_item answered 500/);
  // Nothing was recorded as pushed, so the real mirror pushes it.
  await mirror.sync();
  assert.deepEqual(ha.items.map((i) => i.summary), ['bread']);
  void real;
});

test('Alexa mirror: the live shape (96 ticked + 4 open = full) clears itself; no deletion from a partial read', async () => {
  const { kitchen, cat, ha, mirror, tick } = mirrorSetup();
  // Newest first: 4 open, 96 old ticked ones, and one older open item that has scrolled out of HA's 100.
  for (let i = 0; i < 96; i++) ha.items.push({ uid: `t${i}`, summary: `old ${i}`, status: 'completed' });
  ha.items.splice(1, 0, { uid: 'o1', summary: 'Dill pickles', status: 'needs_action' }, { uid: 'o2', summary: 'Milk', status: 'needs_action' });
  ha.items.unshift({ uid: 'o3', summary: 'Windex', status: 'needs_action' }, { uid: 'o4', summary: 'Coffee', status: 'needs_action' });
  ha.items.push({ uid: 'deep', summary: 'Paper towels', status: 'needs_action' });
  // Casa already had paper towels linked to that deep item from an earlier sync.
  const towels = kitchen.insertRow({ name: 'Paper towels', qty: null, unit: null, note: null }, 'devon');
  kitchen.db.prepare("INSERT INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at) VALUES ('todo.shop', 'deep', 'Paper towels', ?, 'needs_action', 'casa', '2026-12-01T00:00:00Z')").run(towels);

  // Sync 1: the 4 open come in, the 96 ticked are recorded (not removed yet), Paper towels is NOT deleted.
  let st = await mirror.sync();
  assert.deepEqual([st.ok, st.trusted, st.alexa_items, st.open, st.done, st.missing, st.stuck], [true, false, 100, 4, 96, 1, null]);
  assert.deepEqual(ha.calls, [], 'nothing removed on the first look');
  assert.deepEqual(kitchen.shopping().map((i) => i.name).sort(), ['Coffee', 'Dill pickles', 'Milk', 'Paper towels', 'Windex']);
  assert.ok(kitchen.getItem(towels), 'missing from a full read is not a deletion');

  // Sync 2: still a full read, so 30 ticked items go at once (batches of 10); sync 3 reads 71 items, complete.
  tick(60_000); st = await mirror.sync();
  assert.deepEqual([st.trusted, st.last.cleared, ha.items.length], [false, 30, 71]);
  tick(60_000); st = await mirror.sync();
  assert.deepEqual([st.trusted, st.missing, st.stuck, st.last.cleared], [true, 0, null, 0], 'complete again: the rest wait for their grace period');
  // After the grace period the remaining ticked items go too, 30 per sync.
  tick(DONE_GRACE_MS);
  for (let i = 0; i < 4; i++) { tick(60_000); st = await mirror.sync(); }
  assert.ok(ha.calls.every(([s, d]) => s === 'remove_item' && Array.isArray(d.item) && d.item.length <= 10));
  assert.deepEqual(ha.items.map((i) => i.summary).sort(), ['Coffee', 'Dill pickles', 'Milk', 'Paper towels', 'Windex']);
  assert.deepEqual([st.ok, st.stuck, st.missing, st.alexa_items], [true, null, 0, 5]);
  assert.ok(kitchen.getItem(towels), 'the deep item is seen again, still in Casa');
  assert.equal(kitchen.shopping().length, 5, 'no Casa item was removed or duplicated');

  // Now a complete read: deleting on Alexa deletes in Casa.
  ha.items.splice(ha.items.findIndex((i) => i.uid === 'deep'), 1);
  await mirror.sync();
  assert.equal(kitchen.getItem(towels), null);
});

test('Alexa mirror: a tick on Alexa ticks Casa, then leaves Alexa after the grace period', async () => {
  const { kitchen, ha, mirror, tick } = mirrorSetup();
  ha.say('eggs');
  await mirror.sync();
  ha.items[0].status = 'completed';
  ha.calls.length = 0;
  let st = await mirror.sync();
  const eggs = kitchen.shopping().find((i) => i.name === 'eggs');
  assert.deepEqual([eggs.checked, eggs.checked_by, st.last.checked], [true, 'alexa', 1]);
  tick(DONE_GRACE_MS - 60_000);
  await mirror.sync();
  assert.deepEqual(ha.calls, [], 'still in the grace period');
  tick(60_000);
  st = await mirror.sync();
  assert.deepEqual(ha.calls, [['remove_item', { entity_id: 'todo.shop', item: ['alexa1'] }]]);
  assert.equal(ha.items.length, 0);
  assert.equal(st.last.cleared, 1);
  assert.equal(kitchen.getItem(eggs.id).checked, true, 'Casa keeps it in the done list');
  // Un-ticked later in Casa → back on Alexa as a new item.
  kitchen.patchItem(eggs.id, { checked: false }, 'vida');
  await mirror.sync();
  assert.deepEqual(ha.items.map((i) => [i.summary, i.status]), [['eggs', 'needs_action']]);
});

test('Alexa mirror: a failing removal is retried, shown with the reason, and changes nothing else', async () => {
  const { kitchen, ha, mirror, tick } = mirrorSetup();
  ha.say('eggs');
  await mirror.sync();
  ha.items[0].status = 'completed';
  await mirror.sync();
  tick(DONE_GRACE_MS);
  ha.refuse = 'remove_item';
  let st = await mirror.sync();
  assert.deepEqual([st.ok, st.stuck], [false, null]);
  assert.match(st.error, /remove_item answered 500: Amazon said no/);
  tick(60_000);
  st = await mirror.sync();
  assert.equal(st.stuck, 'The Alexa list is not in step: Home Assistant refused 1 change(s): remove_item answered 500: Amazon said no');
  assert.equal(ha.items.length, 1);
  assert.equal(kitchen.shopping()[0].checked, true);
  ha.refuse = null;
  st = await mirror.sync();
  assert.deepEqual([st.ok, st.stuck, st.failures, ha.items.length], [true, null, 0, 0]);
});

/* ------------------------------------------ Alexa: one list per store */

test('parseAlexaLists: the plain list alone as before; store lists; a bad part is named, never guessed', () => {
  assert.deepEqual(parseAlexaLists('', ''), { lists: [], problems: [] });
  assert.deepEqual(parseAlexaLists('todo.shop', ''), { lists: [{ entity: 'todo.shop', store: null }], problems: [] });
  assert.deepEqual(parseAlexaLists('todo.shop', ' Costco=todo.costco , Trader Joe\'s = todo.tj,').lists.slice(1), [{ entity: 'todo.costco', store: 'Costco' }, { entity: 'todo.tj', store: "Trader Joe's" }]);
  const bad = parseAlexaLists('todo.shop', 'todo.x,Costco=sensor.x,Walmart=todo.shop,Aldi=todo.a,aldi=todo.b');
  assert.deepEqual(bad.lists.map((l) => l.store), [null, 'Aldi']);
  assert.equal(bad.problems.length, 4);
});

/** The plain list and a Costco list on one fake Home Assistant. */
function twoLists({ stores = ['Costco', 'Walmart'], problems } = {}) {
  const s = setup();
  const ids = Object.fromEntries(stores.map((name) => [name, s.cat.createStore({ name }, 'devon').id]));
  const plain = fakeHa('todo.shop'); const costco = fakeHa('todo.costco');
  const by = { 'todo.shop': plain, 'todo.costco': costco };
  const states = new Map(Object.keys(by).map((e) => [e, { state: '0' }]));
  const asked = [];
  const all = new AlexaMirrors({
    kitchen: s.kitchen, catalog: s.cat, clock: s.clock, added: (x) => asked.push(...x), problems,
    ha: { states, request: (t, p) => by[p.entity_id].request(t, p), callService: (d, sv, data) => by[data.entity_id].call(d, sv, data) },
    lists: [{ entity: 'todo.shop', store: null }, { entity: 'todo.costco', store: 'Costco' }],
  });
  const view = () => s.cat.decorate(s.kitchen.shopping()).map((i) => [i.name, i.store_name, i.checked]).sort((a, b) => String(a).localeCompare(String(b)));
  const names = (ha) => ha.items.filter((i) => i.status === 'needs_action').map((i) => i.summary).sort();
  const add = (name, store = null) => { s.kitchen.addToShopping([{ name, qty: null, unit: null }], 'devon', null, store && { store_id: ids[store] }); s.cat.afterAdd('ui', 'devon'); return s.kitchen.shopping().find((i) => i.name === name && (!store || i.store_id === ids[store])); };
  const settle = async () => { let st; for (let i = 0; i < 4; i++) { s.tick(60_000); st = await all.sync(); } return st; };
  const quiet = async () => { plain.calls.length = 0; costco.calls.length = 0; await settle(); assert.deepEqual([plain.calls, costco.calls], [[], []], 'settled: no echo'); };
  return { ...s, ids, plain, costco, states, asked, all, view, names, add, settle, quiet };
}

test('Alexa store list: the first sync brings in the open items at Costco, not the ticked ones; the plain list is untouched', async () => {
  const t = twoLists();
  const open = ['Butter', 'Japanese barbecue sauce', 'Brown sugar', 'Chicken broth', 'Frozen pizza', 'Perogies'];
  const ticked = ['Ground beef', 'Tuna', 'Rice', 'Chicken broth', 'Olive oil', 'Dog food'];
  open.forEach((summary, i) => t.costco.items.push({ uid: `o${i}`, summary, status: 'needs_action' }));
  ticked.forEach((summary, i) => t.costco.items.push({ uid: `d${i}`, summary, status: 'completed' }));
  t.plain.say('Pepper');
  const st = await t.all.sync();
  assert.deepEqual([st.ok, st.stuck, st.lists.map((l) => [l.store, l.open])], [true, null, [[null, 1], ['Costco', 6]]]);
  assert.deepEqual(t.view(), [...open.map((n) => [n, 'Costco', false]), ['Pepper', null, false]].sort((a, b) => String(a).localeCompare(String(b))));
  assert.equal(t.cat.stores().length, 2, 'the existing Costco is used');
  await t.quiet();
  assert.deepEqual(t.names(t.plain), ['Pepper'], 'Costco items are not copied to the plain list');
});

test('Alexa store list: two-way; Casa adds, ticks, deletes and moves reach the Costco list', async () => {
  const t = twoLists();
  t.costco.say('butter');
  const eggs = t.add('eggs', 'Costco'); t.add('soap', 'Walmart');
  await t.settle();
  assert.deepEqual([t.names(t.costco), t.names(t.plain)], [['butter', 'eggs'], ['soap']]);
  const butter = t.kitchen.shopping().find((i) => i.name === 'butter');
  assert.deepEqual([butter.origin, butter.store_id], ['alexa', t.ids.Costco]);
  assert.ok(t.cat.history(butter.id).some((e) => e.kind === 'assigned' && e.detail.reason === 'alexa list'));
  await t.quiet();
  // Ticked in Casa → ticked on Costco's list; ticked on Costco's list → ticked in Casa.
  t.kitchen.patchItem(butter.id, { checked: true }, 'vida');
  t.costco.items.find((i) => i.summary === 'eggs').status = 'completed';
  await t.all.sync();
  assert.deepEqual(t.names(t.costco), []);
  assert.equal(t.kitchen.getItem(eggs.id).checked, true);
  // Un-ticked, then moved to Walmart: off Costco's list, onto the plain one.
  t.kitchen.patchItem(eggs.id, { checked: false }, 'vida');
  await t.settle();
  t.cat.setStore(eggs.id, t.ids.Walmart, 'vida');
  await t.settle();
  assert.deepEqual([t.names(t.costco), t.names(t.plain)], [[], ['eggs', 'soap']]);
  // Deleted in Casa → gone from Alexa.
  t.costco.say('rice'); await t.settle();
  t.kitchen.removeItem(t.kitchen.shopping().find((i) => i.name === 'rice').id);
  await t.settle();
  assert.deepEqual(t.names(t.costco), []);
  await t.quiet();
});

test('Alexa store list: an item already at Costco merges; the same item at another store is its own entry', async () => {
  const t = twoLists();
  const flour = t.cat.createItem({ name: 'all-purpose flour' }, 'devon');
  t.cat.addAlias(flour.id, 'AP flour', 'manual', 'devon');
  t.add('all-purpose flour', 'Costco'); t.add('dog treats', 'Costco'); t.add('Milk', 'Walmart');
  t.costco.say('dog treats'); // the same words, before Casa pushed its own
  t.costco.say('AP flour');   // the same item in other words
  t.costco.say('milk');       // Walmart has it; Costco now too
  await t.settle();
  t.costco.say('Dog treats'); // said again while it is on both sides
  await t.settle();
  assert.deepEqual(t.view(), [['all-purpose flour', 'Costco', false], ['dog treats', 'Costco', false], ['milk', 'Costco', false], ['Milk', 'Walmart', false]]);
  assert.deepEqual([t.names(t.costco).map((x) => x.toLowerCase()), t.names(t.plain)], [['all-purpose flour', 'dog treats', 'milk'], ['Milk']]);
  await t.quiet();
});

test('Alexa plain list: an item said to it stays on it even when its usual store is Costco, one Casa row', async () => {
  const t = twoLists();
  const milk = t.cat.createItem({ name: 'milk' }, 'devon');
  t.cat.setItemStores(milk.id, [t.ids.Costco]);
  t.plain.say('milk');
  await t.settle();
  assert.deepEqual(t.view(), [['milk', 'Costco', false]]);
  assert.deepEqual([t.names(t.plain), t.names(t.costco)], [['milk'], ['milk']]);
  await t.quiet();
  // Ticked on either list: ticked everywhere.
  t.costco.items[0].status = 'completed';
  await t.settle();
  assert.deepEqual([t.view(), t.names(t.plain)], [[['milk', 'Costco', true]], []]);
});

test('Alexa store list: Costco unreachable or unavailable changes nothing there, says why, and the plain list goes on', async () => {
  const t = twoLists();
  t.costco.say('butter'); await t.settle();
  t.costco.items.length = 0; t.costco.calls.length = 0;
  t.costco.down = true;
  t.plain.say('soap');
  let st = await t.all.sync();
  assert.deepEqual([st.ok, st.stuck], [false, null], 'one blip is not shown');
  st = await t.all.sync();
  assert.equal(st.stuck, "The Alexa Costco list is not in step: Home Assistant did not answer with Alexa's Costco list, so nothing was changed.");
  assert.deepEqual(t.view(), [['butter', 'Costco', false], ['soap', null, false]]);
  assert.deepEqual(t.names(t.plain), ['soap'], 'Costco items do not spill onto the plain list');
  // HA answers, but the entity is unavailable (or gone): an empty read is not a deletion.
  t.costco.down = false;
  t.states.set('todo.costco', { state: 'unavailable' });
  assert.match((await t.all.sync()).stuck, /Alexa's Costco list is unavailable, so nothing was changed/);
  t.states.delete('todo.costco');
  assert.match((await t.all.sync()).stuck, /does not have Alexa's Costco list, so nothing was changed/);
  assert.equal(t.kitchen.shopping().length, 2);
  assert.deepEqual(t.costco.calls, []);
  // A setting that cannot be used shows on the list at once.
  const p = twoLists({ problems: ['CASA_KITCHEN_ALEXA_LISTS: "x" is not Store=todo.entity.'] });
  st = await p.all.sync();
  assert.deepEqual([st.ok, st.stuck], [false, 'CASA_KITCHEN_ALEXA_LISTS: "x" is not Store=todo.entity.']);
});

test('Alexa store list: the store is found by name, then chain, kept through a rename, made when missing, never guessed', async () => {
  const none = twoLists({ stores: [] });
  await none.all.sync();
  assert.deepEqual(none.cat.stores(), [], 'not made before something needs it');
  none.costco.say('butter'); await none.settle();
  assert.deepEqual([none.view(), none.cat.stores().map((s) => s.name)], [[['butter', 'Costco', false]], ['Costco']]);
  none.cat.patchStore(none.cat.stores()[0].id, { name: 'Warehouse' });
  none.costco.say('rice'); await none.settle();
  assert.deepEqual(none.view(), [['butter', 'Warehouse', false], ['rice', 'Warehouse', false]]);

  const one = twoLists({ stores: ['Costco Pewaukee'] });
  one.costco.say('butter'); await one.settle();
  assert.deepEqual(one.view(), [['butter', 'Costco Pewaukee', false]]);

  const two = twoLists({ stores: ['Costco Pewaukee', 'Costco Brookfield'] });
  two.costco.say('butter');
  const st = await two.settle();
  assert.match(st.stuck, /Costco Pewaukee and Costco Brookfield|Costco Brookfield and Costco Pewaukee/);
  assert.deepEqual([two.view(), two.costco.calls], [[], []]);
});

test('Alexa mirror: a refused tick or removal is tried again, never read as a change made on Alexa', async () => {
  const t = twoLists();
  t.costco.say('butter'); t.costco.say('rice'); await t.settle();
  const [butter, rice] = ['butter', 'rice'].map((n) => t.kitchen.shopping().find((i) => i.name === n));
  t.costco.refuse = 'update_item';
  t.kitchen.patchItem(butter.id, { checked: true }, 'vida');
  await t.settle();
  assert.equal(t.kitchen.getItem(butter.id).checked, true, 'not un-ticked by the unchanged Alexa item');
  t.costco.refuse = 'remove_item';
  t.kitchen.removeItem(rice.id);
  assert.equal((await t.settle()).ok, false);
  assert.equal(t.kitchen.shopping().some((i) => i.name === 'rice'), false, 'not brought back');
  t.costco.refuse = null;
  const st = await t.settle();
  assert.deepEqual([st.ok, t.names(t.costco), t.kitchen.shopping().length], [true, [], 1]);
});

/* ---------------------------------------------------------------- routes */

async function app({ normalize = null, mirror = null } = {}) {
  const { kitchen, cat, dir } = setup();
  const f = Fastify();
  f.addHook('preHandler', async (req) => {
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  const asked = [];
  let changes = 0;
  registerKitchenRoutes(f, {
    kitchen, audit: { log: () => {} }, surfaceAllowed: () => true, llm: () => null,
    catalog: cat, after: { added: (ids) => asked.push(...ids), changed: () => { changes++; } }, normalize, mirror,
  });
  await f.ready();
  const call = async (method, url, body, who) => {
    const r = await f.inject({ method, url, payload: body, headers: who ? { 'x-who': who } : {} });
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : r.rawPayload };
  };
  return { call, kitchen, cat, asked, changes: () => changes, dir };
}
const K = '/api/v1/kitchen';

test('routes: items, stores by name, products with a price, a store list, move and also add', async () => {
  const { call, asked, changes } = await app();
  const flour = (await call('POST', `${K}/items`, { name: 'all-purpose flour', category: 'Pantry' })).body.item;
  assert.equal((await call('POST', `${K}/items`, { name: 'All-purpose flour' })).status, 409);
  assert.equal((await call('POST', `${K}/items/${flour.id}/aliases`, { alias: 'flour' })).body.aliases.includes('flour'), true);
  const costco = (await call('POST', `${K}/stores`, { name: 'Costco' })).body.store;
  const walmart = (await call('POST', `${K}/stores`, { name: 'Walmart' })).body.store;
  assert.deepEqual([costco.name, costco.chain, costco.channel], ['Costco', undefined, undefined]);
  assert.equal((await call('POST', `${K}/stores`, { name: 'walmart' })).status, 409);
  assert.equal((await call('POST', `${K}/stores`, {})).status, 400);

  const add = await call('POST', `${K}/shopping`, { text: '2 lb flour\ndragonfruit' }, 'vida');
  assert.equal(add.status, 200);
  const fl = add.body.items.find((i) => i.item_name === 'all-purpose flour');
  assert.deepEqual([fl.item_name, fl.origin, fl.added_by, fl.match_state], ['all-purpose flour', 'ui', 'vida', 'matched']);
  assert.equal(asked.length, 1, 'only the unmatched row goes to Claude');
  assert.ok(changes() >= 1, 'the mirror is nudged');

  const p = await call('POST', `${K}/products`, { item_id: flour.id, store_id: costco.id, label: 'Kirkland AP flour 2x10 lb', price: '12.99' });
  assert.equal(p.status, 201);
  assert.deepEqual([p.body.product.chain, p.body.price.kind, p.body.offers[0].unit_price], ['costco', 'shelf', '4.1¢/oz']);
  await call('POST', `${K}/products`, { item_id: flour.id, store_id: walmart.id, label: 'Great Value flour 5 lb', price: '2.49' });
  let list = (await call('GET', `${K}/shopping`)).body;
  const row = list.items.find((i) => i.item_name === 'all-purpose flour');
  assert.deepEqual([row.store_id, row.est_price_cents], [null, null], 'prices do not choose a store: Anywhere');
  assert.deepEqual(list.stores.map((s) => s.name), ['Costco', 'Walmart']);
  assert.deepEqual((await call('GET', `${K}/stores/none/list`)).body.items.map((i) => i.name).sort(), ['all-purpose flour', 'dragonfruit']);

  // Move it to Walmart: estimated there, and Walmart is flour's usual store.
  list = (await call('PATCH', `${K}/shopping/${row.id}`, { store_id: walmart.id })).body;
  let r0 = list.items.find((i) => i.id === row.id);
  assert.deepEqual([r0.store_name, r0.product_label, r0.est_price, r0.usual_stores], ['Walmart', 'Great Value flour 5 lb', '$1.00', [walmart.id]]);
  assert.deepEqual(list.totals.find((t) => t.store_id === walmart.id), { store_id: walmart.id, items: 1, priced: 1, est_cents: 100 });
  const ws = (await call('GET', `${K}/stores/${walmart.id}/list`)).body;
  assert.deepEqual([ws.items.length, ws.est_cents], [1, 100]);
  assert.equal((await call('PATCH', `${K}/shopping/${row.id}`, { store_id: 999 })).status, 404);

  // Also at Costco: a second, separate entry.
  const also = await call('POST', `${K}/shopping/${row.id}/also`, { store_id: costco.id });
  assert.equal(also.status, 200);
  const flours = also.body.items.filter((i) => i.item_id === flour.id);
  assert.deepEqual(flours.map((i) => i.store_name).sort(), ['Costco', 'Walmart']);
  assert.equal((await call('POST', `${K}/shopping/${row.id}/also`, { store_id: costco.id })).status, 409);
  assert.equal((await call('POST', `${K}/shopping/${row.id}/also`, { store_id: 999 })).status, 404);
  assert.deepEqual((await call('GET', `${K}/items/${flour.id}`)).body.stores, [costco.id, walmart.id]);
  const one = (await call('PUT', `${K}/items/${flour.id}/stores`, { stores: [costco.id] })).body;
  assert.deepEqual(one.stores, [costco.id]);
  assert.equal((await call('PUT', `${K}/items/${flour.id}/stores`, { stores: [999] })).status, 404);

  // Added on a store's list: it goes there.
  const onList = (await call('POST', `${K}/shopping`, { text: 'eggs', store_id: costco.id })).body;
  assert.equal(onList.items.find((i) => i.name === 'eggs').store_name, 'Costco');
  assert.equal((await call('POST', `${K}/shopping`, { text: 'eggs', store_id: 999 })).status, 404);

  // Paid prices do not come in over the API.
  assert.equal((await call('POST', `${K}/prices`, { item_id: flour.id, price_cents: 1, kind: 'paid' })).status, 400);
  const pr = await call('POST', `${K}/prices`, { item_id: flour.id, store_id: costco.id, price_cents: 500, size_qty: 4, size_unit: 'lb' });
  assert.equal(pr.status, 201);
  assert.equal((await call('GET', `${K}/items/${flour.id}`)).body.prices.length, 3);

  // History shows who and how.
  const h = (await call('GET', `${K}/shopping/${row.id}/history`)).body.history;
  assert.deepEqual(h.slice(0, 2).map((e) => [e.kind, e.actor, e.origin]), [['added', 'vida', 'ui'], ['matched', 'casa', 'ui']]);
  assert.ok(h.some((e) => e.kind === 'assigned' && e.actor === 'devon'));

  // Resolve preview (for receipts and the add box): nothing changes.
  const r = (await call('POST', `${K}/resolve`, { text: 'flour 2x10 lb', price_cents: 1299 })).body;
  assert.deepEqual([r.pack.count, r.unit_price, r.resolution.state], [2, '4.1¢/oz', 'exact']);
});

test('routes: match confirm, Claude on demand, Alexa controls without a mirror', async () => {
  let n = 0;
  const { call, cat } = await app({ normalize: async () => { n++; return { asked: 0, cached: 0, suggested: 0, error: null }; } });
  const go = cat.createItem({ name: 'green onions' }, 'devon');
  const add = (await call('POST', `${K}/shopping`, { name: 'scallions' })).body;
  const id = add.items[0].id;
  assert.equal(add.items[0].match_state, 'unmatched');
  assert.equal((await call('GET', `${K}/matches`)).body.pending.length, 1);
  assert.equal((await call('POST', `${K}/normalize`, {})).status, 200);
  assert.equal(n, 1);
  const m = (await call('POST', `${K}/shopping/${id}/match`, { item_id: go.id }, 'vida')).body;
  assert.deepEqual([m.items[0].item_name, m.items[0].match_state], ['green onions', 'matched']);
  assert.equal((await call('POST', `${K}/shopping/${id}/match`, {})).status, 400);
  // Renaming a row matches it again.
  const r = (await call('PATCH', `${K}/shopping/${id}`, { name: 'zzz unknown' })).body;
  assert.deepEqual([r.items[0].item_id, r.items[0].match_state], [null, 'unmatched']);
  assert.equal((await call('GET', `${K}/alexa`)).status, 404);
  assert.equal((await call('POST', `${K}/alexa/sync`)).status, 409);
  assert.equal((await call('GET', `${K}/usage`)).status, 200);
});

test('routes: the Alexa mirror has no switch; sync now is there for ops', async () => {
  let synced = 0; let ok = true;
  const state = () => ({ ok, at: null, error: ok ? null : 'HA down', alexa_items: 0, open: 0, done: 0, trusted: true, unconfirmed: 0, missing: 0, full_since: null, failures: ok ? 0 : 2, stuck: ok ? null : 'The Alexa list is not in step: HA down', last: null });
  const { call } = await app({ mirror: { sync: async () => { synced++; return state(); }, state } });
  assert.equal((await call('PUT', `${K}/alexa`, { on: false })).status, 404, 'no off switch');
  assert.equal((await call('POST', `${K}/shopping/send-alexa`)).status, 404, 'no one-way send');
  assert.equal((await call('POST', `${K}/alexa/sync`)).status, 200);
  assert.equal(synced, 1);
  assert.equal((await call('GET', `${K}/shopping`)).body.mirror.stuck, null);
  ok = false;
  const r = await call('POST', `${K}/alexa/sync`);
  assert.deepEqual([r.status, r.body.error], [502, 'HA down']);
});

/* -------------------------------------------------------------- web view */

test('web: match choices put Claude first with its confidence, then candidates, then keep as typed', async () => {
  const { matchChoices, needsMatch, money, alexaWarning } = await import('../web/assets/kitchen-view.js');
  // The Alexa mirror shows nothing when healthy, only the reason when stuck.
  assert.deepEqual([alexaWarning(null), alexaWarning({ ok: true, stuck: null }), alexaWarning({ ok: false, stuck: 'HA down' })], ['', '', 'HA down']);
  const row = { name: 'scallions', checked: false, match_state: 'suggested', match_info: { candidates: [{ item_id: 3, name: 'green onions', score: 0.4 }, { item_id: 4, name: 'onions', score: 0.5 }], llm: { item_id: 3, new_name: null, confidence: 0.93, reason: 'synonym' } } };
  const m = matchChoices(row);
  assert.deepEqual(m.choices.map((c) => [c.kind, c.label, c.conf ?? null]), [['item', 'green onions', 0.93], ['item', 'onions', null], ['new', 'New item: scallions', null], ['free', 'Keep as typed', null]]);
  assert.equal(m.reason, 'synonym');
  const n = matchChoices({ match_info: { candidates: [], llm: { item_id: null, new_name: 'toilet paper', category: 'Household', confidence: 0.55 } } });
  assert.deepEqual(n.choices.map((c) => c.kind), ['new', 'free']);
  assert.equal(matchChoices({ match_info: { llm_error: 'over budget' } }).error, 'over budget');
  assert.equal(needsMatch(row), true);
  assert.equal(needsMatch({ ...row, checked: true }), false);
  assert.equal(needsMatch({ match_state: 'free' }), false);
  assert.deepEqual([money(1234), money(null), money(5)], ['$12.34', '', '$0.05']);
});

/* ---------------------------------------------- receipts hooks */

test('receipts hooks: lines match the catalogue; confirming writes paid unit prices; reopening forgets them', async () => {
  const { Receipts } = await import('../dist/receipts.js');
  const { dir, cat } = setup();
  const flour = cat.items().find((i) => i.name === 'flour') ?? cat.createItem({ name: 'flour' }, 'devon');
  const eggs = cat.items().find((i) => i.name === 'eggs') ?? cat.createItem({ name: 'eggs' }, 'devon');
  const store = cat.createStore({ name: 'Costco Waukesha' }, 'devon'); // its chain comes from the name
  const ks = cat.createProduct({ item_id: flour.id, chain: 'costco', label: 'KS AP FLOUR', size_qty: 10, size_unit: 'lb', pack_count: 2 }, 'devon');
  const rx = new Receipts({ dataDir: dir, matcher: cat.receiptMatcher(), sink: cat.receiptPriceSink() });
  const line = (raw, description, cents) => ({ raw, kind: 'item', item_code: null, code_kind: null, description, qty: 1, qty_unit: null, unit_price_cents: cents, line_cents: cents, applies_to: null, taxable: false });
  const id = rx.create({ source: 'text', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'vida' });
  const check = rx.saveDraft(id, {
    chain: 'Costco', merchant: 'Costco Wholesale', store_number: null, location: null, purchased_at: '2026-12-14',
    subtotal_cents: 2397, tax_cents: 0, total_cents: 2397, currency: 'USD', payment_last4: null, payment_method: null, items_sold: 3, warnings: [],
    lines: [line('KS AP FLOUR 15.99', 'KS AP FLOUR', 1599), line('EGGS 24 CT 6.99', 'eggs 24 ct', 699), line('BATTERIES 0.99', 'MYSTERY THING', 99)],
  });
  assert.equal(check.ok, true, JSON.stringify(check));
  const got = rx.get(id).lines;
  assert.deepEqual(got.map((l) => [l.item_id, l.product_id, l.match_how]), [[flour.id, ks.id, 'catalog:product'], [eggs.id, null, 'catalog:stripped'], [null, null, null]]);
  const done = rx.confirm(id, 'vida');
  assert.equal(done.prices.written, 2);
  assert.match(done.prices.skipped, /1 line\(s\) are not matched/);
  const fp = cat.prices(flour.id);
  assert.equal(fp.length, 1);
  assert.equal(fp[0].kind, 'paid');
  assert.equal(fp[0].source, 'receipt');
  assert.equal(fp[0].store_id, store.id, 'the only Costco store');
  assert.equal(fp[0].receipt_line_id, got[0].id);
  assert.equal(fp[0].price_cents, 1599);
  assert.ok(fp[0].unit_price_micro > 0, 'unit price from the product pack');
  assert.equal(cat.prices(eggs.id).length, 1);
  // Confirming again (an edit) does not double up.
  rx.setLine(id, got[1].line_no, { item_id: eggs.id }, 'devon');
  assert.equal(cat.prices(eggs.id).length, 1);
  rx.reopen(id);
  assert.equal(cat.prices(flour.id).length, 0);
  assert.equal(cat.prices(eggs.id).length, 0);
});

test('history: what a recipe, the week or a typed line adds into a row already there is recorded', async () => {
  const s = await app();
  const K = '/api/v1/kitchen';
  const post = async (url, payload) => { const r = await s.call('POST', url, payload, 'vida'); assert.ok(r.status < 300, JSON.stringify(r.body)); return r.body; };
  const merges = (id) => s.cat.history(id).filter((e) => e.kind === 'merged').map((e) => [e.actor, e.origin, e.detail.name, e.detail.qty, e.detail.unit, e.detail.sources.map((x) => x.title)]);
  const first = await post(`${K}/shopping`, { text: '2 eggs' });
  const eggs = first.items[0].id;
  assert.deepEqual(merges(eggs), [], 'a new row has only its added event');
  assert.equal(first.folds, undefined);

  const rid = s.kitchen.createRecipe({ title: 'Cake', ingredients: ['3 eggs', '1 cup milk'] }, 'devon');
  const pick = s.kitchen.getRecipe(rid, 'devon').ingredients.map((i, index) => ({ index, raw: i.raw }));
  const fromRecipe = await post(`${K}/shopping/from-recipe`, { recipe_id: rid, ingredients: pick });
  assert.deepEqual([fromRecipe.added, fromRecipe.merged, fromRecipe.folds], [1, 1, undefined]);
  assert.deepEqual(merges(eggs), [['vida', 'recipe', 'eggs', 3, null, ['Cake']]]);
  const milk = s.kitchen.shopping().find((i) => i.name === 'milk').id;
  assert.deepEqual(merges(milk), []);

  await post(`${K}/plan`, { date: '2026-12-16', recipe_id: rid });
  const week = await post(`${K}/plan/to-shopping`, { week: '2026-12-16' });
  assert.equal(week.folds, undefined);
  assert.deepEqual(merges(eggs).at(-1), ['vida', 'plan', 'eggs', 3, null, ['Cake']]);
  assert.deepEqual(merges(milk), [['vida', 'plan', 'milk', 1, 'cup', ['Cake']]]);

  await post(`${K}/shopping`, { text: 'eggs' });
  assert.deepEqual(merges(eggs).at(-1), ['vida', 'ui', 'eggs', null, null, []]);
});

test('Move to: the item\'s usual store follows, for open and ticked rows', () => {
  const { kitchen, cat } = setup();
  const milk = cat.createItem({ name: 'milk' }, 'devon');
  const [costco, aldi] = ['Costco', 'Aldi'].map((name) => cat.createStore({ name }, 'devon').id);
  kitchen.addToShopping([{ name: 'milk', qty: 1, unit: 'gal' }], 'devon');
  cat.afterAdd('ui', 'devon');
  const id = kitchen.shopping()[0].id;
  cat.setStore(id, costco, 'devon');
  assert.deepEqual(cat.itemStores(milk.id), [costco]);
  cat.setStore(id, aldi, 'devon');
  assert.deepEqual(cat.itemStores(milk.id), [aldi]);
  kitchen.patchItem(id, { checked: true }, 'devon');
  cat.setStore(id, costco, 'devon');
  assert.deepEqual(cat.itemStores(milk.id), [costco]);
  // The next one added goes there.
  kitchen.addToShopping([{ name: 'milk', qty: 1, unit: 'gal' }], 'devon');
  cat.afterAdd('ui', 'devon');
  assert.equal(kitchen.shopping().find((i) => !i.checked).store_id, costco);
  cat.setStore(id, null, 'devon');
  assert.deepEqual(cat.itemStores(milk.id), [costco], 'the open row still says Costco');
});

test('Alexa store list: the same words said twice on Costco are one row and one Alexa item', async () => {
  const t = twoLists();
  t.costco.say('Tuna');
  t.costco.say('tuna');
  await t.settle();
  assert.deepEqual(t.view().map(([n, st, c]) => [n.toLowerCase(), st, c]), [['tuna', 'Costco', false]]);
  assert.equal(t.names(t.costco).length, 1);
  assert.deepEqual(t.names(t.plain), []);
  await t.quiet();
});

test('Alexa store list: deleting on Costco removes only Costco\'s row; deleting on the plain list leaves Costco\'s', async () => {
  const t = twoLists();
  t.add('Milk', 'Costco'); t.add('Milk', 'Walmart'); t.add('butter', 'Costco'); t.add('soap');
  await t.settle();
  assert.deepEqual([t.names(t.costco), t.names(t.plain)], [['Milk', 'butter'].sort(), ['Milk', 'soap'].sort()]);
  t.costco.items.splice(t.costco.items.findIndex((i) => i.summary === 'Milk'), 1);
  await t.settle();
  assert.deepEqual(t.view(), [['butter', 'Costco', false], ['Milk', 'Walmart', false], ['soap', null, false]]);
  assert.deepEqual([t.names(t.costco), t.names(t.plain)], [['butter'], ['Milk', 'soap'].sort()]);
  t.plain.items.splice(t.plain.items.findIndex((i) => i.summary === 'soap'), 1);
  await t.settle();
  assert.deepEqual(t.view(), [['butter', 'Costco', false], ['Milk', 'Walmart', false]]);
  assert.deepEqual(t.names(t.costco), ['butter']);
  await t.quiet();
});
