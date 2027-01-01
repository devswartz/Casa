// One plain name per thing to buy (docs/kitchen.md "One plain name"): the
// rules, every way an ingredient arrives, the Alexa mirror when a name
// changes, and the one-off cleanup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpDir } from './tmp.mjs';
import { Kitchen, nameKey, plainName, plainLine, mergeIntoList, joinNotes, parseIngredientLine, parseListLine } from '../dist/kitchen.js';
import { KitchenCatalog } from '../dist/kitchen-catalog.js';
import { normalizePending, certain } from '../dist/kitchen-normalize.js';
import { AlexaMirror, kitchenMirrorList } from '../dist/kitchen-alexa.js';
import { Receipts } from '../dist/receipts.js';
import { tidy, tidyPreview, tidyText } from '../dist/kitchen-tidy.js';

const key = (s) => nameKey(plainName(s).name);

test('plain names: the same thing to buy has one name', () => {
  const same = {
    'chicken breasts': ['boneless skinless chicken breasts', 'Boneless, skinless chicken breasts', 'boneless & skinless chicken breast', 'chicken breasts, boneless skinless', 'large boneless skinless chicken breasts, cubed'],
    garlic: ['garlic cloves', 'cloves garlic, minced', 'minced garlic', 'fat garlic cloves, finely chopped'],
    onion: ['large onion, diced', 'onions', 'finely chopped onion', 'medium onion, thinly sliced'],
    butter: ['softened butter', 'butter, melted', 'cold butter, cubed'],
    parsley: ['fresh parsley', 'chopped fresh parsley', 'parsley leaves', 'freshly chopped parsley'],
    parmesan: ['parmesan cheese', 'freshly grated parmesan cheese', 'grated parmesan'],
    eggs: ['large eggs', 'organic eggs', 'eggs, beaten', 'eggs at room temperature'],
    'black pepper': ['ground black pepper', 'freshly ground black pepper'],
    salt: ['salt to taste'],
    walnuts: ['chopped walnuts'],
  };
  for (const [name, forms] of Object.entries(same)) for (const f of forms) assert.equal(key(f), nameKey(name), `${f} → ${plainName(f).name}`);
});

test('plain names: different products stay apart', () => {
  const apart = [
    ['chicken breasts', 'chicken thighs', 'bone-in chicken breasts', 'skin-on chicken breasts', 'canned chicken', 'ground chicken'],
    ['butter', 'salted butter', 'unsalted butter', 'peanut butter'],
    ['sugar', 'brown sugar', 'dark brown sugar', 'white sugar', 'powdered sugar'],
    ['tomatoes', 'canned tomatoes', 'diced tomatoes', 'crushed tomatoes', 'cherry tomatoes', 'sun-dried tomatoes', 'tomato paste'],
    ['ginger', 'ground ginger'], ['nutmeg', 'whole nutmeg'], ['cinnamon', 'cinnamon sticks'], ['parsley', 'dried parsley'],
    ['milk', 'whole milk', 'skim milk', 'coconut milk'], ['spinach', 'frozen spinach'], ['salmon', 'smoked salmon'],
    ['soy sauce', 'low-sodium soy sauce'], ['garlic', 'garlic powder'], ['mozzarella', 'fresh mozzarella'],
    ['olive oil', 'extra virgin olive oil'], ['beef', 'ground beef'], ['pepper', 'bell pepper', 'black pepper', 'crushed red pepper'],
    ['cheese', 'shredded cheese', 'sliced cheese'], ['rice', 'brown rice'], ['salt and pepper', 'salt', 'pepper'],
  ];
  for (const g of apart) assert.equal(new Set(g.map(key)).size, g.length, g.map((x) => `${x} → ${plainName(x).name}`).join('; '));
});

test('plain names: never nothing, stable, capitals kept when there is nothing to take off; notes and units', () => {
  for (const s of ['organic', 'chopped', 'fresh', 'boneless', 'Dill pickles', 'can opener', 'jar lids', '']) assert.equal(plainName(s).name, s);
  for (const s of ['2 lb pkg. boneless skinless chicken breasts', 'Large fresh basil leaves, torn', 'can tomatoes']) { const once = plainName(s).name; assert.equal(plainName(once).name, once); }
  assert.deepEqual(plainLine({ name: 'boneless skinless chicken breasts', qty: 2, unit: 'lb' }), { name: 'chicken breasts', qty: 2, unit: 'lb', attrs: ['boneless', 'skinless'] });
  assert.deepEqual(plainLine({ name: 'garlic cloves', qty: 3, unit: null }), { name: 'garlic', qty: 3, unit: 'clove', attrs: [] });
  assert.equal(plainLine({ name: 'tomatoes', qty: 1, unit: 'can' }).name, 'canned tomatoes', 'a can of tomatoes is another shelf');
  assert.equal(joinNotes('organic, large', null, 'Organic', 'for Sunday'), 'organic, large, for Sunday');
  assert.equal(joinNotes(null, ''), null);
  const m = mergeIntoList([{ id: 1, name: 'chicken breasts', qty: 1, unit: 'lb', checked: false }], [{ name: 'boneless skinless chicken breasts', qty: 2, unit: 'lb' }, { name: 'chicken thighs', qty: 1, unit: 'lb' }]);
  assert.deepEqual([m.updates.get(1), m.inserts.map((i) => i.name)], [{ qty: 3, unit: 'lb' }, ['chicken thighs']]);
});

test('sizes: noise on food, part of the name on anything else', () => {
  for (const thing of ['trash bags', 'zip bags', 'freezer bags', 'storage bags', 'leaf bags', 'gloves', 'diapers', 'bandages', 'batteries', 'foil pans', 'paper cups', 'paper plates', 'coffee filters', 'storage containers', 'dog treats', 'wing nuts', 'widgets']) {
    const forms = ['small', 'medium', 'large', 'extra large', 'jumbo', 'family size'].map((x) => `${x} ${thing}`);
    for (const x of forms) assert.deepEqual([plainName(x).name, plainName(x).attrs], [x, []]);
    assert.equal(new Set([thing, ...forms].map(key)).size, 7, thing);
    assert.equal(new Set([thing, ...forms].map(nameKey)).size, 7, `${thing}: nameKey alone`);
  }
  for (const [food, ...forms] of [['eggs', 'large eggs', 'medium eggs', 'extra large eggs', 'extra-large eggs', 'jumbo eggs', 'eggs, large'], ['onions', 'large onions', 'small onion', 'medium onion, diced'],
    ['egg whites', 'large egg whites'], ['shrimp', 'jumbo shrimp', 'large shrimp'], ['bananas', 'ripe bananas'], ['blueberries', 'fresh blueberries']]) {
    for (const x of forms) assert.equal(key(x), nameKey(food), x);
  }
  assert.deepEqual(plainName('large eggs').attrs, ['large']);
  const said = (x) => { const p = parseIngredientLine(x); return [p.name, p.note]; };
  assert.deepEqual(['gloves, large, blue', 'trash bags (small)', 'diapers, size 4', 'eggs, large'].map(said), [['large gloves', 'blue'], ['small trash bags', null], ['size 4 diapers', null], ['eggs', 'large']]);
});

test('brands that start with a dropped word keep it', () => {
  for (const x of ['Fresh Step cat litter', 'Fresh Express spinach', 'Big Red', 'Big Red gum', 'Extra gum', 'Jumbo Buddies', 'Organic Valley milk', 'Natural Balance dog food', 'Big K cola']) {
    assert.equal(plainName(x).name, x);
    assert.equal(nameKey(x).split(' ')[0], x.split(' ')[0].toLowerCase());
  }
});

test('nameKey and plainName agree: a plain name is found under its own key, and nameKey never joins what plainName keeps apart', () => {
  const sizes = ['small', 'medium', 'large', 'jumbo', 'extra', 'extra large', 'fresh', 'ripe', 'big'];
  const things = ['eggs', 'onions', 'chicken breasts', 'basil', 'trash bags', 'gloves', 'Step cat litter', 'curd cottage cheese', 'mozzarella', 'virgin olive oil', 'tortillas', 'pasta shells'];
  for (const t of things) for (const x of sizes) {
    const name = `${x} ${t}`; const plain = plainName(name).name;
    assert.equal(nameKey(plain), nameKey(name), `${name} → ${plain}`);
    assert.equal(key(plain), nameKey(plain));
  }
});

test('goods sold by a size: the measure is part of the name, a count in front is the amount', () => {
  const said = (x) => { const p = parseListLine(x); return [p.qty, p.unit, p.name, p.note]; };
  const bags = '13 gallon trash bags';
  const cases = {
    [bags]: [null, null, bags, null], '13-gallon trash bags': [null, null, bags, null], '13 gal trash bags': [null, null, bags, null], '13gal. trash bags': [null, null, bags, null],
    'trash bags 13 gallon': [null, null, bags, null], 'trash bags, 13 gallon': [null, null, bags, null], 'trash bags (13-gallon), scented': [null, null, bags, 'scented'],
    '2 boxes 13 gallon trash bags': [2, 'box', bags, null], '2 boxes of 13-gal trash bags': [2, 'box', bags, null], 'box of 13 gallon trash bags': [1, 'box', bags, null],
    '2 boxes trash bags, 13 gallon': [2, 'box', bags, null], '2 x 13 gallon trash bags': [2, null, bags, null], '2 (13-gallon) trash bags': [2, null, bags, null],
    '3 30 gallon trash bags': [3, null, '30 gallon trash bags', null], '50 ct 13 gallon trash bags': [50, 'piece', bags, null], 'large 13 gallon trash bags': [null, null, 'large 13 gallon trash bags', null],
    '9 inch pie plates': [null, null, '9 inch pie plates', null], 'a 9" pie plate': [1, null, '9 inch pie plate', null], '2 9-inch pie plates': [2, null, '9 inch pie plates', null],
    '9 x 13 inch baking pan': [null, null, '9x13 inch baking pan', null], '9x13 pan': [null, null, '9x13 pan', null],
    '20 oz paper cups': [null, null, '20 oz paper cups', null], '50 20 fl oz paper cups': [50, null, '20 oz paper cups', null], '12 oz coffee cups': [null, null, '12 oz coffee cups', null],
    '2 quart storage containers': [null, null, '2 quart storage containers', null], '1½ qt containers': [null, null, '1 1/2 quart containers', null],
    '9 volt battery': [null, null, '9 volt battery', null], '4-pack 9V batteries': [4, 'package', '9 volt batteries', null], '60 watt light bulbs': [null, null, '60 watt light bulbs', null],
    '3 inch nails': [null, null, '3 inch nails', null], '20 paper cups': [20, null, 'paper cups', null],
  };
  for (const [x, want] of Object.entries(cases)) {
    assert.deepEqual(said(x), want, x);
    // Read again (a stored row, Alexa) it is the same name, under one key.
    assert.equal(parseListLine(want[2]).name, want[2]);
    assert.equal(key(want[2]), nameKey(want[2]));
  }
  for (const x of ['13-gallon trash bags', '13 gal trash bag', 'Trash Bags 13 gallon', 'trash bags, 13-gal']) assert.deepEqual([nameKey(x), key(x)], ['13 gallon trash bag', '13 gallon trash bag'], x);
  assert.equal(new Set(['trash bags', bags, '30 gallon trash bags', '1.5 quart containers', '1 1/2 quart containers', '5 quart containers'].map(key)).size, 6);
});

test('food, true amounts and things nobody can class are read as before; recipe lines always are', () => {
  for (const x of ['2 lb chicken', '1 gallon milk', '16 oz pasta', '16 oz bag spinach', '5 lb bag potatoes', '2 quart container of strawberries', '4 oz fruit cups', '8 oz peanut butter cups',
    '50 oz laundry detergent', '40 lb dog food', '40 lb bag dog food', '1 gallon bleach', '20 lb cat litter', '10 oz dish soap', '2 lb nails', '9 inch pie crust', '2 lb widgets', '3 cups', '4 cups and lids', '2 boxes pasta', '13 gallon', '']) {
    assert.deepEqual(parseListLine(x), parseIngredientLine(x), x);
    assert.equal(nameKey(x), x.toLowerCase().split(' ').map(nameKey).join(' ').trim(), `${x}: key`);
  }
  const p = parseIngredientLine('13 gallon trash bags');
  assert.deepEqual([p.qty, p.unit, p.name], [13, 'gal', 'trash bags']);
});

/* ---------------------------------------------------------- arrival paths */

function setup() {
  const dir = tmpDir('casa-knames-');
  const kitchen = new Kitchen({ dataDir: dir });
  return { dir, kitchen, cat: new KitchenCatalog(kitchen.db) };
}
const open = (k) => k.shopping().filter((i) => !i.checked);
const show = (k) => open(k).map((i) => [i.name, i.qty, i.unit]);

test('typed, recipe, week plan and Alexa all end in one row under one name; the recipe keeps its text', () => {
  for (const known of [true, false]) {
    const { kitchen, cat } = setup();
    if (known) cat.createItem({ name: 'chicken breasts' }, 'devon');
    const text = '2 lb boneless, skinless chicken breasts, cut into 1-inch pieces';
    const rid = kitchen.createRecipe({ title: 'Curry', ingredients: [text] }, 'devon');
    const add = (fn) => { fn(); for (const id of cat.afterAdd('ui', 'devon')) cat.foldSame(id, 'devon'); };
    add(() => kitchen.addToShopping([{ name: 'chicken breasts', qty: 1, unit: 'lb' }], 'vida'));
    add(() => kitchen.addRecipeToShopping(rid, null, 'devon'));
    kitchen.addPlan({ date: '2026-12-16', recipe_id: rid }, 'devon');
    add(() => kitchen.weekToShopping('2026-12-14', 'devon'));
    kitchenMirrorList(kitchen, cat, () => {}).add('1 lb boneless skinless chicken breasts');
    assert.deepEqual(show(kitchen), [['chicken breasts', 6, 'lb']], `item known: ${known}`);
    assert.match(open(kitchen)[0].note, /boneless, skinless/, 'the dropped words are the note');
    assert.equal(kitchen.getRecipe(rid, 'devon').ingredients[0].raw, text);
    assert.match(kitchen.getRecipe(rid, 'devon').ingredients[0].name, /boneless/);
  }
});

test('small and large trash bags are two rows, two items and two Alexa entries', async () => {
  const t = alexa();
  const bags = t.cat.createItem({ name: 'trash bags' }, 'devon');
  t.kitchen.addToShopping([{ name: 'small trash bags', qty: 1, unit: null }, { name: 'Large trash bags', qty: 1, unit: null }], 'devon');
  t.cat.afterAdd('ui', 'devon');
  // Claude calling them the same thing is not enough to join them.
  const out = await ask(t.cat, () => ({ item_id: bags.id, confidence: 0.99 }));
  assert.deepEqual([out.applied, out.suggested], [0, 2]);
  await ask(t.cat, () => ({ new_name: 'trash bags' }));
  const small = t.cat.createItem({ name: 'small trash bags' }, 'devon'); const large = t.cat.createItem({ name: 'large trash bags' }, 'devon');
  assert.deepEqual(['Small trash bag', 'trash bags, large', 'large trash bags', 'trash bags'].map((x) => t.cat.resolve(x).item_id ?? null), [small.id, large.id, large.id, bags.id]);
  await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual(t.names().map((x) => x.toLowerCase()), ['large trash bags', 'small trash bags']);
  await t.calm();
});

test('13 and 30 gallon trash bags never add up, in the catalogue, from a recipe or on Alexa', async () => {
  const t = alexa();
  const plain = t.cat.createItem({ name: 'trash bags' }, 'devon');
  t.say('13 gallon trash bags'); t.say('2 boxes 30-gallon trash bags');
  await t.mirror.sync(); await t.mirror.sync();
  const rows = () => show(t.kitchen).sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(rows(), [['13 gallon trash bags', null, null], ['30 gallon trash bags', 2, 'box']]);
  assert.deepEqual(t.names(), ['13 gallon trash bags', '30 gallon trash bags']);
  await t.calm();
  // Claude may neither join them to the plain ones nor drop the size.
  const out = await ask(t.cat, (l) => (l.text.startsWith('13') ? { item_id: plain.id, confidence: 0.99 } : { new_name: 'trash bags', confidence: 0.99 }));
  assert.deepEqual([out.applied, out.suggested], [0, 2]);
  const small = t.cat.createItem({ name: '13-gal trash bags' }, 'devon'); const big = t.cat.createItem({ name: '30 gallon trash bags' }, 'devon');
  assert.deepEqual(['13 gal trash bags', 'trash bags, 30 gallon', '13 gallon trash bags 50 ct', 'trash bags', '33 gallon trash bags'].map((x) => t.cat.resolve(x).item_id ?? null), [small.id, big.id, small.id, plain.id, null]);
  // The same size again adds up; a recipe's pan keeps its size, and the recipe its own reading.
  const rid = t.kitchen.createRecipe({ title: 'Pie', servings: 4, ingredients: ['9-inch pie plate', '2 boxes 30 gallon trash bags', '2 lb chicken'] }, 'devon');
  const before = JSON.stringify(t.kitchen.getRecipe(rid, 'devon').ingredients);
  t.kitchen.addRecipeToShopping(rid, 8, 'devon'); t.cat.afterAdd('recipe', 'devon');
  assert.deepEqual(rows(), [['13 gallon trash bags', null, null], ['30 gallon trash bags', 6, 'box'], ['9 inch pie plate', null, null], ['chicken', 4, 'lb']]);
  assert.equal(JSON.stringify(t.kitchen.getRecipe(rid, 'devon').ingredients), before);
  await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual(t.names(), ['13 gallon trash bags', '30 gallon trash bags', '9 inch pie plate', 'chicken']);
  await t.calm();
});

test('fuzzy: a misspelling is joined, a size that differs by a letter or a digit is not', () => {
  const { cat } = setup();
  cat.createItem({ name: 'AA batteries' }, 'devon'); cat.createItem({ name: 'size 10 swim diapers' }, 'devon'); const m = cat.createItem({ name: 'worcestershire sauce' }, 'devon');
  for (const x of ['AAA batteries', 'size 11 swim diapers']) assert.equal(cat.resolve(x).state, 'unmatched', x);
  assert.equal(cat.resolve('worcestershir sauce').item_id, m.id);
});

test('a recipe line stored with only its descriptors is read again when added', () => {
  const { kitchen, cat } = setup();
  const rid = kitchen.createRecipe({ title: 'Old', ingredients: ['3 boneless, skinless chicken breasts, cut into pieces'] }, 'devon');
  kitchen.db.prepare("UPDATE kitchen_ingredients SET name = 'boneless', note = 'skinless chicken breasts' WHERE recipe_id = ?").run(rid);
  kitchen.addRecipeToShopping(rid, null, 'devon');
  cat.afterAdd('recipe', 'devon');
  assert.deepEqual(open(kitchen).map((i) => i.name), ['chicken breasts']);
  assert.equal(kitchen.getRecipe(rid, 'devon').ingredients[0].name, 'boneless', 'the recipe itself is not changed');
});

test('an item made from other words gets the plain name; merging carries receipt lines and folds rows', () => {
  const { dir, kitchen, cat } = setup();
  const it = cat.ensureItem('Boneless Skinless Chicken Breasts', 'receipt');
  assert.equal(it.name, 'chicken breasts');
  assert.equal(cat.ensureItem('chicken breast', 'receipt').id, it.id);
  assert.equal(cat.receiptMatcher()({ description: 'boneless skinless chicken breast' }, {}).item_id, it.id);

  new Receipts({ dataDir: dir, matcher: cat.receiptMatcher(), sink: cat.receiptPriceSink() });
  const a = cat.createItem({ name: 'scallions' }, 'devon'); const b = cat.createItem({ name: 'green onions' }, 'devon');
  kitchen.addToShopping([{ name: 'scallions', qty: 1, unit: 'bunch' }, { name: 'green onions', qty: 2, unit: 'bunch' }], 'devon');
  cat.afterAdd('ui', 'devon');
  assert.equal(open(kitchen).length, 2);
  kitchen.db.pragma('foreign_keys = OFF');
  const cols = kitchen.db.prepare('PRAGMA table_info(receipt_lines)').all().filter((c) => c.notnull && c.dflt_value === null && !c.pk);
  const vals = Object.fromEntries(cols.map((c) => [c.name, /INT|REAL/.test(c.type) ? 1 : 'x']));
  const names = [...new Set([...Object.keys(vals), 'item_id'])];
  const line = kitchen.db.prepare(`INSERT INTO receipt_lines (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => (n === 'item_id' ? a.id : vals[n]))).lastInsertRowid;
  kitchen.db.pragma('foreign_keys = ON');
  cat.mergeItems(a.id, b.id, 'devon');
  assert.deepEqual(show(kitchen), [['green onions', 3, 'bunch']]);
  assert.equal(kitchen.db.prepare('SELECT item_id FROM receipt_lines WHERE id = ?').get(line).item_id, b.id);
});

/* ------------------------------------------------------------------ Claude */

const llmFor = (by) => async (lines) => ({ usage: { input_tokens: 1, output_tokens: 1 }, model: 'fake',
  answers: lines.map((l) => ({ index: l.index, item_id: null, new_name: null, category: null, dimension: null, confidence: 0.95, brand: null, reason: '', ...by(l) })) });
const ask = (cat, by) => normalizePending(cat, llmFor(by), { model: 'fake', dailyTokenCap: 10_000 });

test('certain: routine answers only', () => {
  const a = (o) => ({ item_id: 1, confidence: 0.95, brand: null, ...o });
  for (const [t, n] of [['scallions', 'green onions'], ['ap flour', 'all-purpose flour'], ['tp', 'toilet paper'], ['corn starch', 'cornstarch']]) assert.equal(certain(a(), t, n), true, `${t} / ${n}`);
  for (const [t, n] of [['onions', 'green onions'], ['butter', 'unsalted butter'], ['tomatoes', 'canned tomatoes'], ['bone-in chicken breasts', 'chicken breasts'], ['chicken breasts', 'chicken thighs'], ['garbanzo beans', 'canned chickpeas'], ['sugar', 'brown sugar'], ['ginger', 'ground ginger']]) assert.equal(certain(a(), t, n), false, `${t} / ${n}`);
  assert.equal(certain(a({ confidence: 0.89 }), 'scallions', 'green onions'), false);
  assert.equal(certain(a({ brand: 'Old Spice' }), 'old spice shampoo', 'shampoo'), false);
  assert.equal(certain(a({ item_id: null, confidence: 0.8 }), 'japanese barbecue sauce', 'japanese barbecue sauce'), true, 'a new item in the same words');
  assert.equal(certain(a({ item_id: null, confidence: 0.5 }), 'pepper', 'pepper'), false);
});

test('two new rows of the same new thing in one answer become one; a row changed meanwhile is left alone', async () => {
  const { kitchen, cat } = setup();
  kitchen.addToShopping([{ name: 'courgettes', qty: 1, unit: null }, { name: 'zuchini squash', qty: 2, unit: null }, { name: 'widgets', qty: null, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  const w = open(kitchen).find((i) => i.name === 'widgets');
  const out = await ask(cat, (l) => {
    if (l.text === 'widgets') { kitchen.patchItem(w.id, { name: 'gadgets' }, 'vida'); return { new_name: 'gizmos' }; }
    return { new_name: 'zucchini' };
  });
  assert.equal(out.applied, 2);
  assert.deepEqual(show(kitchen).sort(), [['gadgets', null, null], ['zucchini', 3, null]]);
});

test('a wrong match is undone with "keep as typed", and Claude\'s alias goes with it', async () => {
  const { kitchen, cat } = setup();
  const item = cat.createItem({ name: 'green onions' }, 'devon');
  kitchen.addToShopping([{ name: 'organic scallions', qty: 1, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  await ask(cat, () => ({ new_name: 'green onions' }));
  const [row] = open(kitchen);
  assert.deepEqual([row.name, row.note, row.item_id], ['green onions', 'organic', item.id]);
  assert.equal(cat.resolve('scallions').item_id, item.id);
  cat.confirm(row.id, { free: true }, 'devon');
  const r = kitchen.getItem(row.id);
  assert.deepEqual([r.name, r.note, r.item_id, r.match_state], ['organic scallions', null, null, 'free']);
  assert.notEqual(cat.resolve('scallions').item_id, item.id);
});

test('unsure, or nearly the name of something known: shown, not merged', async () => {
  const { kitchen, cat } = setup();
  cat.createItem({ name: 'butter' }, 'devon');
  kitchen.addToShopping([{ name: 'unsalted butter', qty: 1, unit: null }], 'devon');
  cat.afterAdd('ui', 'devon');
  const out = await ask(cat, (l) => ({ item_id: l.candidates.find((c) => c.name === 'butter')?.id ?? null, new_name: 'butter', confidence: 0.99 }));
  assert.deepEqual([out.applied, out.suggested], [0, 1]);
  assert.deepEqual(open(kitchen).map((i) => [i.name, i.match_state]), [['unsalted butter', 'suggested']]);
});

/* ------------------------------------------------------------------- Alexa */

function alexa() {
  const s = setup();
  const items = []; const calls = []; let n = 0; let refuse = false; let lag = null;
  const call = async (_d, service, data) => {
    calls.push([service, data.rename ?? data.status ?? data.item]);
    if (refuse) return { status: 500, body: 'no' };
    if (service === 'add_item') items.unshift({ uid: `u${++n}`, summary: data.item, status: 'needs_action' });
    const i = items.findIndex((x) => x.uid === data.item);
    if (service === 'update_item') Object.assign(items[i], data.rename ? { summary: data.rename } : {}, data.status ? { status: data.status } : {});
    if (service === 'remove_item') for (const u of [].concat(data.item)) items.splice(items.findIndex((x) => x.uid === u), 1);
    return { status: 200, body: [] };
  };
  const mirror = new AlexaMirror(s.kitchen.db, { entity: 'todo.shop', call, list: async () => (lag ?? items).map((i) => ({ ...i })) }, kitchenMirrorList(s.kitchen, s.cat, () => {}));
  return {
    ...s, items, calls, mirror, say: (summary) => items.unshift({ uid: `a${++n}`, summary, status: 'needs_action' }),
    names: () => items.map((i) => i.summary).sort(), refuse: (v) => { refuse = v; },
    /** HA keeps showing the list as it is now, until switched off. */
    lag: (on) => { lag = on ? items.map((i) => ({ ...i })) : null; },
    /** In step: two more syncs ask nothing of Alexa. */
    calm: async () => { await mirror.sync(); calls.length = 0; await mirror.sync(); await mirror.sync(); assert.deepEqual(calls, []); },
  };
}

test('Alexa: what is said there takes the plain name there too, once', async () => {
  const t = alexa();
  t.cat.createItem({ name: 'chicken breasts' }, 'devon');
  t.say('boneless skinless chicken breasts');
  await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual([t.names(), show(t.kitchen)], [['chicken breasts'], [['chicken breasts', null, null]]]);
  await t.calm();
  // Said again in other words: one on each side.
  t.say('chicken breasts, boneless');
  await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual([t.names(), open(t.kitchen).length], [['chicken breasts'], 1]);
  await t.calm();
});

test('Alexa: an old read after our rename is an echo, not a change made there', async () => {
  const t = alexa();
  t.say('pepper'); await t.mirror.sync();
  const [row] = open(t.kitchen);
  t.cat.confirm(row.id, { new_item: { name: 'black pepper' } }, 'devon');
  t.lag(true);
  await t.mirror.sync(); await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual(t.calls.filter((c) => c[0] === 'update_item'), [['update_item', 'black pepper']], 'asked once');
  assert.deepEqual(open(t.kitchen).map((i) => i.name), ['black pepper'], 'not renamed back');
  t.lag(false);
  await t.calm();
  assert.deepEqual(t.names(), ['black pepper']);
  // A real rename there, even to the old word, counts again.
  t.cat.removeAlias(t.cat.resolve('black pepper').item_id, 'pepper');
  t.items[0].summary = 'paprika';
  await t.mirror.sync();
  assert.deepEqual(open(t.kitchen).map((i) => i.name), ['paprika']);
  await t.calm();
});

test('Alexa: a refused rename is tried again and never read back', async () => {
  const t = alexa();
  t.say('pepper'); await t.mirror.sync();
  t.cat.confirm(open(t.kitchen)[0].id, { new_item: { name: 'black pepper' } }, 'devon');
  t.refuse(true); await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual([t.names(), open(t.kitchen).map((i) => i.name)], [['pepper'], ['black pepper']]);
  t.refuse(false); await t.mirror.sync();
  assert.deepEqual(t.names(), ['black pepper']);
  await t.calm();
});

test('Alexa: two linked items that become one leave one on both sides, amounts added', async () => {
  const t = alexa();
  t.cat.createItem({ name: 'scallions' }, 'devon'); t.cat.createItem({ name: 'green onions' }, 'devon');
  t.say('2 scallions'); t.say('3 green onions'); await t.mirror.sync();
  assert.equal(open(t.kitchen).length, 2);
  t.cat.mergeItems(t.cat.resolve('scallions').item_id, t.cat.resolve('green onions').item_id, 'devon');
  await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual([t.names(), show(t.kitchen)], [['green onions'], [['green onions', 5, null]]]);
  await t.calm();
});

test('Alexa: a Casa item renamed before its add shows up there is linked, not doubled', async () => {
  const t = alexa();
  t.kitchen.addToShopping([{ name: 'pepper', qty: null, unit: null }], 'devon'); t.cat.afterAdd('ui', 'devon');
  t.lag(true); await t.mirror.sync();
  t.cat.confirm(open(t.kitchen)[0].id, { new_item: { name: 'black pepper' } }, 'devon');
  await t.mirror.sync();
  t.lag(false); await t.mirror.sync(); await t.mirror.sync();
  assert.deepEqual([t.names(), open(t.kitchen).length], [['black pepper'], 1]);
  await t.calm();
});

test('Alexa: a rename there with an amount sets the amount', async () => {
  const t = alexa();
  t.say('chicken'); await t.mirror.sync();
  t.items[0].summary = '3 lb turkey'; await t.mirror.sync();
  assert.deepEqual(show(t.kitchen), [['turkey', 3, 'lb']]);
  await t.mirror.sync(); await t.calm();
  assert.equal(open(t.kitchen).length, 1);
});

/* ----------------------------------------------------------------- cleanup */

test('Alexa: a rename to a size there, and back to another, keeps the size in the name', async () => {
  const t = alexa(); t.say('trash bags'); await t.mirror.sync();
  for (const [said, name] of [['13-gal trash bags', '13 gallon trash bags'], ['30 gallon trash bags', '30 gallon trash bags']]) {
    t.items[0].summary = said; await t.mirror.sync(); await t.mirror.sync();
    assert.deepEqual(open(t.kitchen).map((i) => [i.name, i.qty, i.unit]), [[name, null, null]], said);
    // Another spelling of the same key is left alone there, as with plurals.
    assert.deepEqual(t.names(), [said]);
    await t.calm();
  }
});

test('cleanup: preview only reads; apply does what it said; a second run does nothing', () => {
  const { dir, kitchen, cat } = setup();
  const db = kitchen.db;
  const costco = cat.createStore({ name: 'Costco' }, 'devon');
  const at = '2026-12-01T00:00:00Z';
  const item = (name) => Number(db.prepare("INSERT INTO kitchen_items (name, name_key, created_by, created_at) VALUES (?, ?, 'devon', ?)").run(name, nameKey(name), at).lastInsertRowid);
  const row = (name, qty, unit, o = {}) => Number(db.prepare('INSERT INTO kitchen_shopping (name, qty, unit, category, added_by, added_at, sources, origin, item_id, match_state, store_id, checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(name, qty, unit, 'Other', 'devon', at, '[]', 'ui', o.item ?? null, o.state ?? (o.item ? 'matched' : 'unmatched'), o.store ?? null, o.checked ? 1 : 0).lastInsertRowid);
  const plain = item('chicken breasts'); const long = item('boneless skinless chicken breasts'); item('minced garlic'); item('butter'); item('unsalted butter');
  cat.addAlias(long, 'chix', 'manual', 'devon');
  cat.addPrice({ item_id: long, store_id: costco.id, price_cents: 900 }, 'devon');
  const a = row('chicken breasts', 1, 'lb', { item: plain });
  row('boneless skinless chicken breasts', 2, 'lb', { item: long });
  const c = row('Chix', 4, 'lb', { item: long, store: costco.id });
  const g = row('garlic cloves', 3, null);
  const free = row('chopped something', null, null, { state: 'free' });
  const done = row('boneless skinless chicken breasts', 9, 'lb', { item: long, checked: true });
  db.pragma('wal_checkpoint(TRUNCATE)');
  const file = join(dir, 'casa.db'); const sum = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  const before = [sum(), JSON.stringify(kitchen.shopping())];
  const plan = tidyPreview(file);
  assert.deepEqual([sum(), JSON.stringify(kitchen.shopping())], before, 'the preview changes nothing');

  const r = tidy(db);
  assert.deepEqual(r, plan, 'apply does exactly what the preview listed');
  assert.deepEqual(r.items, [{ from: 'boneless skinless chicken breasts', to: 'chicken breasts', merged: true }, { from: 'minced garlic', to: 'garlic', merged: false }]);
  assert.deepEqual(r.rows.map((x) => [x.from, x.to, x.store, x.folded]).sort(), [['Chix', 'chicken breasts', 'Costco', false], ['boneless skinless chicken breasts', 'chicken breasts', null, true], ['garlic cloves', 'garlic', null, false]].sort());
  assert.ok(r.left.some((l) => /"butter" and "unsalted butter"|"unsalted butter" and "butter"/.test(l)), 'look-alikes are only listed');
  assert.match(tidyText(plan, false), /^Dry run, nothing was changed/);
  const get = (id) => kitchen.getItem(id);
  assert.deepEqual([get(a).qty, get(c).qty, get(c).store_id, get(g).name, get(g).qty, get(g).unit], [3, 4, costco.id, 'garlic', 3, 'clove']);
  assert.deepEqual([get(free).name, get(done).name, get(done).qty], ['chopped something', 'boneless skinless chicken breasts', 9], 'free text and ticked rows stay');
  assert.deepEqual([cat.resolve('chix').item_id, cat.resolve('boneless skinless chicken breasts').item_id, cat.prices(plain).length], [plain, plain, 1], 'aliases and prices carry over');

  const again = JSON.stringify(kitchen.shopping());
  const second = tidy(db);
  assert.deepEqual([second.items, second.rows, JSON.stringify(kitchen.shopping())], [[], [], again]);
  assert.deepEqual(tidyPreview(file).rows, [], 'also read while the database has an open log file');
});

test('cleanup: an item stored under a key that had lost its size is found under its full name again', () => {
  const { kitchen, cat } = setup();
  kitchen.db.prepare("INSERT INTO kitchen_items (name, name_key, created_by, created_at) VALUES ('large trash bags', 'trash bag', 'devon', '2026-12-01')").run();
  const r = tidy(kitchen.db);
  assert.equal(r.items.length, 1);
  assert.equal(cat.resolve('large trash bags').state, 'exact');
  assert.equal(cat.resolve('trash bags').state, 'unmatched');
  assert.deepEqual(tidy(kitchen.db).items, []);
});
