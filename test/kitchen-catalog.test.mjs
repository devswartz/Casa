// Kitchen catalogue (docs/kitchen.md "Catalogue, stores and prices", "Matching
// items", "Alexa mirror"): pack sizes and unit prices, the deterministic
// resolver, store placement, the Claude normaliser with a fake model, the
// two-way Alexa mirror against a fake Home Assistant, and the routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Kitchen, KitchenError } from '../dist/kitchen.js';
import { parsePackSize, packFrom, unitPriceMicro, formatUnitPrice, convertUnitPrice, pickStore, parsePrice, toBase } from '../dist/kitchen-pack.js';
import { KitchenCatalog, stripQualifiers, stripAmount, similarity, fuzzyCandidates } from '../dist/kitchen-catalog.js';
import { normalizePending, checkAnswer, NORMALIZE_SCHEMA } from '../dist/kitchen-normalize.js';
import { planAlexaSync, AlexaMirror, kitchenMirrorList, readTodo } from '../dist/kitchen-alexa.js';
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

test('unit prices: integer micro-cents, display, density, store choice with hysteresis', () => {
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
  // Cheapest wins from nothing; a store already chosen keeps the row within 5 %.
  assert.equal(pickStore(null, [{ store_id: 1, unit_price_micro: 100 }, { store_id: 2, unit_price_micro: 90 }]), 2);
  assert.equal(pickStore(1, [{ store_id: 1, unit_price_micro: 100 }, { store_id: 2, unit_price_micro: 97 }]), 1);
  assert.equal(pickStore(1, [{ store_id: 1, unit_price_micro: 100 }, { store_id: 2, unit_price_micro: 90 }]), 2);
  assert.equal(pickStore(3, [{ store_id: 1, unit_price_micro: 100 }]), 1, 'a store with no price loses to one with a price');
  assert.equal(pickStore(3, []), 3);
});

/* ------------------------------------------------------- name matching */

test('qualifiers, amounts and similarity', () => {
  assert.deepEqual(stripQualifiers('Organic large eggs'), { name: 'eggs', attrs: ['organic', 'large'] });
  assert.deepEqual(stripQualifiers('organic'), { name: 'organic', attrs: [] }, 'never stripped to nothing');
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

test('placement: cheapest fresh unit price picks the store; locks hold; estimates; paid only from receipts', () => {
  const { kitchen, cat, tick } = setup();
  const flour = cat.createItem({ name: 'all-purpose flour' }, 'devon');
  cat.addAlias(flour.id, 'flour', 'manual', 'devon');
  const costco = cat.createStore({ name: 'Costco', chain: 'costco' }, 'devon');
  const walmart = cat.createStore({ name: 'Walmart', chain: 'walmart', channel: 'pickup' }, 'devon');
  kitchen.addToShopping([{ name: 'flour', qty: 2, unit: 'lb' }], 'vida');
  cat.afterAdd('ui', 'vida');
  let row = cat.decorate(kitchen.shopping())[0];
  assert.deepEqual([row.item_id, row.store_id, row.origin, row.est_price_cents], [flour.id, null, 'ui', null], 'matched, no price yet: unassigned');

  const k = cat.createProduct({ item_id: flour.id, chain: 'costco', label: 'Kirkland AP flour 2x10 lb' }, 'devon');
  assert.deepEqual([k.pack_count, k.size_qty, k.size_unit], [2, 10, 'lb']);
  assert.equal(cat.item(flour.id).dimension, 'mass', 'the first sized product says how it is compared');
  cat.addPrice({ product_id: k.id, store_id: costco.id, price: '12.99' }, 'devon');
  row = cat.decorate(kitchen.shopping())[0];
  assert.equal(row.store_id, costco.id);
  assert.equal(row.store_name, 'Costco');
  assert.equal(row.product_label, 'Kirkland AP flour 2x10 lb');
  assert.equal(row.est_price_cents, 130, '2 lb at 4.1¢/oz');
  assert.equal(row.price_source, 'shelf');
  assert.equal(row.unit_price, '4.1¢/oz');

  // Walmart a little cheaper (under 5 %): the row stays; much cheaper: it moves.
  const gv = cat.createProduct({ item_id: flour.id, chain: 'walmart', label: 'Great Value flour 5 lb' }, 'devon');
  cat.addPrice({ product_id: gv.id, store_id: walmart.id, price_cents: 320 }, 'devon');
  assert.equal(kitchen.shopping()[0].store_id, costco.id);
  cat.addPrice({ product_id: gv.id, store_id: walmart.id, price_cents: 249 }, 'devon');
  row = kitchen.shopping()[0];
  assert.equal(row.store_id, walmart.id);
  assert.equal(row.product_id, gv.id);

  // A person's choice locks the row: prices never move it; "auto" gives it back.
  cat.setStore(row.id, costco.id, 'devon');
  cat.addPrice({ product_id: gv.id, store_id: walmart.id, price_cents: 100 }, 'devon');
  assert.deepEqual([kitchen.shopping()[0].store_id, kitchen.shopping()[0].store_locked], [costco.id, 1]);
  cat.setStore(row.id, 'auto', 'devon');
  assert.deepEqual([kitchen.shopping()[0].store_id, kitchen.shopping()[0].store_locked], [walmart.id, 0]);
  const kinds = cat.history(row.id).map((e) => e.kind);
  assert.ok(kinds.includes('added') && kinds.includes('matched') && kinds.includes('assigned'));

  // Kind rules: paid only from a receipt or a check-off; bad input says why.
  assert.throws(() => cat.addPrice({ item_id: flour.id, price_cents: 100, kind: 'paid' }, 'devon'), (e) => e.status === 400);
  const paid = cat.addPrice({ product_id: k.id, store_id: costco.id, price_cents: 1199, kind: 'paid', source: 'receipt', receipt_line_id: 42 }, null);
  assert.deepEqual([paid.kind, paid.receipt_line_id, paid.unit_dim], ['paid', 42, 'mass']);
  assert.throws(() => cat.addPrice({ item_id: flour.id, price: 'free' }, 'devon'), (e) => e.status === 400);
  assert.throws(() => cat.addPrice({ item_id: 999, price_cents: 1 }, 'devon'), (e) => e.status === 404);

  // Old prices do not place rows.
  tick(200 * 86_400_000);
  assert.equal(cat.offers(flour.id).length, 0);
  cat.reassignAll();
  assert.equal(kitchen.shopping()[0].store_id, walmart.id, 'no fresh price: the row stays where it was');
  assert.equal(cat.prices(flour.id)[0].age_days, 200);

  // Deleting a store frees its rows.
  cat.deleteStore(walmart.id);
  assert.equal(kitchen.shopping()[0].store_id, null);
});

test('a preferred product at a store is the one estimated', () => {
  const { kitchen, cat } = setup();
  const milk = cat.createItem({ name: 'milk' }, 'devon');
  const s = cat.createStore({ name: 'Pick n Save', chain: 'kroger' }, 'devon');
  const a = cat.createProduct({ item_id: milk.id, chain: 'kroger', label: 'Kroger 2% milk 1 gal' }, 'devon');
  const b = cat.createProduct({ item_id: milk.id, chain: 'kroger', label: 'Fairlife 52 fl oz' }, 'devon');
  cat.addPrice({ product_id: a.id, store_id: s.id, price_cents: 299 }, 'devon');
  cat.addPrice({ product_id: b.id, store_id: s.id, price_cents: 449 }, 'devon');
  kitchen.addToShopping([{ name: 'milk', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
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

test('normaliser: Claude suggests, a person confirms, the words are remembered', async () => {
  const { kitchen, cat } = setup();
  const scal = cat.createItem({ name: 'green onions' }, 'devon');
  kitchen.addToShopping([{ name: 'scallions', qty: 1, unit: 'bunch' }, { name: 'tp', qty: null, unit: null }], 'vida');
  const unmatched = cat.afterAdd('ui', 'vida');
  assert.equal(unmatched.length, 2);
  const { llm, calls } = fakeLlm((lines) => lines.map((l) => (l.text === 'scallions'
    ? { index: l.index, item_id: null, new_name: 'Green onions', category: 'Produce', dimension: 'count', confidence: 0.93, brand: null, reason: 'synonym' }
    : { index: l.index, item_id: 777, new_name: 'toilet paper', category: 'Household', dimension: 'count', confidence: 0.55, brand: null, reason: 'abbreviation' })));
  const out = await normalizePending(cat, llm, { model: 'fake', dailyTokenCap: 10_000 });
  assert.deepEqual([out.asked, out.suggested, out.error], [2, 2, null]);
  assert.equal(calls.length, 1, 'one batched call');
  assert.ok(calls[0].every((l) => Array.isArray(l.candidates)), 'candidates, not the catalogue');
  const pend = cat.pendingMatches();
  assert.deepEqual(pend.map((p) => p.match_state), ['suggested', 'suggested']);
  assert.equal(kitchen.shopping().every((r) => r.item_id === null), true, 'nothing applied by Claude alone');
  const tp = pend.find((p) => p.name === 'tp');
  assert.equal(tp.info.llm.item_id, null, 'an id that was not a candidate is dropped');
  assert.equal(tp.info.llm.new_name, 'toilet paper');
  assert.equal(pend.find((p) => p.name === 'scallions').info.llm.item_id, scal.id, 'a known name becomes the match');
  assert.deepEqual(cat.usage().map((u) => [u.provider, u.endpoint, u.calls, u.input_tokens, u.output_tokens]), [['anthropic', 'normalize', 1, 300, 80]]);

  // Confirm: scallions → green onions (alias), tp → a new item.
  const sRow = pend.find((p) => p.name === 'scallions');
  cat.confirm(sRow.id, { item_id: scal.id }, 'vida');
  cat.confirm(tp.id, { new_item: { name: 'toilet paper', category: 'Household' } }, 'vida');
  assert.equal(cat.resolve('scallions').item_id, scal.id);
  assert.equal(cat.resolve('tp').state, 'exact');
  assert.equal(kitchen.shopping().find((r) => r.name === 'tp').category, 'Household', 'the item aisle is taken');
  assert.equal(cat.pendingMatches().length, 0);
  const h = cat.history(sRow.id).find((e) => e.kind === 'matched' && e.detail.confirmed);
  assert.deepEqual([h.actor, h.detail.suggested], ['vida', scal.id]);

  // Words seen before come from the cache; asked rows are not asked again.
  kitchen.addToShopping([{ name: 'tp', qty: 2, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  assert.equal(kitchen.shopping().filter((r) => r.name === 'tp').length, 1, 'tp now resolves and folds');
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
  assert.deepEqual([fp.trusted, fp.missing, kinds(fp)], [false, 1, ['row_update']]);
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

/* ---------------------------------------------- Alexa: against fake HA */

function fakeHa() {
  let n = 0;
  const items = [];
  const calls = [];
  let down = false;
  const ha = {
    items, calls,
    set down(v) { down = v; },
    request: async (type, payload) => {
      if (down) return null;
      assert.equal(type, 'todo/item/list');
      assert.equal(payload.entity_id, 'todo.shop');
      return { items: items.map((i) => ({ ...i })) };
    },
    call: async (domain, service, data) => {
      calls.push([service, data]);
      assert.equal(domain, 'todo');
      const find = () => items.findIndex((i) => i.uid === data.item || i.summary === data.item);
      if (service === 'add_item') items.unshift({ uid: `uid${++n}`, summary: data.item, status: 'needs_action' });
      else if (service === 'update_item') { const i = find(); if (i < 0) return { status: 400, body: 'no item' }; if (data.status) items[i].status = data.status; if (data.rename) items[i].summary = data.rename; }
      else if (service === 'remove_item') { const i = find(); if (i < 0) return { status: 400, body: 'no item' }; items.splice(i, 1); }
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
  let on = true;
  const mirror = new AlexaMirror(s.kitchen.db, { entity: 'todo.shop', list: () => readTodo(ha.request, 'todo.shop'), call: ha.call },
    kitchenMirrorList(s.kitchen, s.cat, (ids) => asked.push(...ids)), () => on, s.clock);
  return { ...s, ha, mirror, asked, setOn: (v) => { on = v; } };
}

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

test('Alexa mirror: HA down or off → nothing changes, and it says why', async () => {
  const { kitchen, cat, ha, mirror, setOn } = mirrorSetup();
  kitchen.addToShopping([{ name: 'bread', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  ha.down = true;
  const st = await mirror.sync();
  assert.equal(st.ok, false);
  assert.match(st.error, /did not answer/);
  assert.deepEqual(ha.calls, []);
  assert.equal(kitchen.shopping().length, 1);
  ha.down = false;
  setOn(false);
  assert.equal((await mirror.sync()).on, false);
  assert.deepEqual(ha.calls, []);
  // A malformed list is not acted on.
  assert.equal(await readTodo(async () => ({ items: [{ summary: 'x' }] }), 'todo.shop'), null);
});

test('Alexa mirror: an HA refusal is visible and retried', async () => {
  const { kitchen, cat, ha, mirror } = mirrorSetup();
  kitchen.addToShopping([{ name: 'bread', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  const real = ha.call;
  const m2 = new AlexaMirror(kitchen.db, { entity: 'todo.shop', list: () => readTodo(ha.request, 'todo.shop'), call: async () => ({ status: 500, body: 'x' }) },
    kitchenMirrorList(kitchen, cat, () => {}), () => true);
  const st = await m2.sync();
  assert.equal(st.ok, false);
  assert.match(st.error, /add_item answered 500/);
  // Nothing was recorded as pushed, so the real mirror pushes it.
  await mirror.sync();
  assert.deepEqual(ha.items.map((i) => i.summary), ['bread']);
  void real;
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
    kitchen, audit: { log: () => {} }, surfaceAllowed: () => true, llm: () => null, alexa: null,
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

test('routes: items, stores, products with a price, the store list and an override', async () => {
  const { call, asked, changes } = await app();
  const flour = (await call('POST', `${K}/items`, { name: 'all-purpose flour', category: 'Pantry' })).body.item;
  assert.equal((await call('POST', `${K}/items`, { name: 'All-purpose flour' })).status, 409);
  assert.equal((await call('POST', `${K}/items/${flour.id}/aliases`, { alias: 'flour' })).body.aliases.includes('flour'), true);
  const costco = (await call('POST', `${K}/stores`, { name: 'Costco', chain: 'costco' })).body.store;
  const walmart = (await call('POST', `${K}/stores`, { name: 'Walmart', chain: 'walmart' })).body.store;
  assert.equal((await call('POST', `${K}/stores`, { name: 'X', chain: 'nope' })).status, 400);

  const add = await call('POST', `${K}/shopping`, { text: '2 lb flour\ndragonfruit' }, 'vida');
  assert.equal(add.status, 200);
  const fl = add.body.items.find((i) => i.name === 'flour');
  assert.deepEqual([fl.item_name, fl.origin, fl.added_by, fl.match_state], ['all-purpose flour', 'ui', 'vida', 'matched']);
  assert.equal(asked.length, 1, 'only the unmatched row goes to Claude');
  assert.ok(changes() >= 1, 'the mirror is nudged');

  const p = await call('POST', `${K}/products`, { item_id: flour.id, store_id: costco.id, label: 'Kirkland AP flour 2x10 lb', price: '12.99' });
  assert.equal(p.status, 201);
  assert.deepEqual([p.body.product.chain, p.body.price.kind, p.body.offers[0].unit_price], ['costco', 'shelf', '4.1¢/oz']);
  await call('POST', `${K}/products`, { item_id: flour.id, store_id: walmart.id, label: 'Great Value flour 5 lb', price: '2.49' });
  let list = (await call('GET', `${K}/shopping`)).body;
  const row = list.items.find((i) => i.name === 'flour');
  assert.deepEqual([row.store_name, row.product_label, row.est_price], ['Walmart', 'Great Value flour 5 lb', '$1.00']);
  assert.deepEqual(list.stores.map((s) => s.name), ['Costco', 'Walmart']);
  assert.deepEqual(list.totals.find((t) => t.store_id === walmart.id), { store_id: walmart.id, items: 1, priced: 1, est_cents: 100 });

  const ws = (await call('GET', `${K}/stores/${walmart.id}/list`)).body;
  assert.deepEqual([ws.items.length, ws.est_cents], [1, 100]);
  assert.deepEqual((await call('GET', `${K}/stores/none/list`)).body.items.map((i) => i.name), ['dragonfruit']);

  // Override: move it to Costco by hand (locked), back to automatic.
  list = (await call('PATCH', `${K}/shopping/${row.id}`, { store_id: costco.id })).body;
  assert.deepEqual([list.items.find((i) => i.id === row.id).store_name, list.items.find((i) => i.id === row.id).store_locked], ['Costco', true]);
  list = (await call('PATCH', `${K}/shopping/${row.id}`, { store_id: 'auto' })).body;
  assert.equal(list.items.find((i) => i.id === row.id).store_name, 'Walmart');
  assert.equal((await call('PATCH', `${K}/shopping/${row.id}`, { store_id: 999 })).status, 404);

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

test('routes: the Alexa mirror switch and sync', async () => {
  let on = false; let synced = 0;
  const state = () => ({ on, ok: true, at: null, error: null, alexa_items: 0, trusted: true, unconfirmed: 0, missing: 0, last: null });
  const { call } = await app({ mirror: { sync: async () => { synced++; return state(); }, state, setOn: (v) => { on = v; } } });
  assert.equal((await call('POST', `${K}/alexa/sync`)).status, 409, 'off: refused with a reason');
  assert.equal((await call('PUT', `${K}/alexa`, { on: 'yes' })).status, 400);
  const r = await call('PUT', `${K}/alexa`, { on: true });
  assert.deepEqual([r.status, r.body.mirror.on, synced], [200, true, 1]);
  assert.equal((await call('POST', `${K}/alexa/sync`)).status, 200);
  assert.equal((await call('GET', `${K}/shopping`)).body.mirror.on, true);
  assert.equal((await call('POST', `${K}/shopping/send-alexa`)).status, 409, 'the one-way send is off while mirroring');
});

/* -------------------------------------------------------------- web view */

test('web: match choices put Claude first with its confidence, then candidates, then keep as typed', async () => {
  const { matchChoices, needsMatch, money } = await import('../web/assets/kitchen-view.js');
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
  const store = cat.createStore({ name: 'Costco Waukesha', chain: 'costco' }, 'devon');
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
