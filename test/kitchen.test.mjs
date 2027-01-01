// Kitchen (docs/kitchen.md): ingredient parsing, units, merging, scaling,
// JSON-LD reading, the import paths (with a fake Claude and a fake fetch) and
// the routes through Fastify inject.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import sharp from 'sharp';
import { tmpDir } from './tmp.mjs';
import {
  Kitchen, KitchenError, parseIngredientLine, normalizeUnit, convert, nameKey, scaleIngredients, formatQty,
  mergeQty, mergeIntoList, categoryFor, extractJsonLdRecipe, isoMinutes, parseYield, htmlToText, decodeEntities,
  mondayOf, addDays, cleanRecipe,
} from '../dist/kitchen.js';
import { draftFromModel, importFromUrl, importFromPhoto, rotateStoredPhoto, storePhoto, checkUrl, RECIPE_SCHEMA } from '../dist/kitchen-import.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';
import { fmtQty, amount, textToLines, linesToText, factorFor, mondayOf as webMonday } from '../web/assets/kitchen-view.js';

/* ------------------------------------------------------------ parsing */

test('parseIngredientLine: numbers, fractions, units, notes', () => {
  const p = (s) => { const r = parseIngredientLine(s); return [r.qty, r.qty_max, r.unit, r.name, r.note]; };
  assert.deepEqual(p('2 cups flour'), [2, null, 'cup', 'flour', null]);
  assert.deepEqual(p('1 1/2 cups sugar, divided'), [1.5, null, 'cup', 'sugar', 'divided']);
  assert.deepEqual(p('½ tsp salt'), [0.5, null, 'tsp', 'salt', null]);
  assert.deepEqual(p('1½ tbsp olive oil'), [1.5, null, 'tbsp', 'olive oil', null]);
  assert.deepEqual(p('2-3 cloves garlic, minced'), [2, 3, 'clove', 'garlic', 'minced']);
  assert.deepEqual(p('1 T butter'), [1, null, 'tbsp', 'butter', null]);
  assert.deepEqual(p('1 t vanilla'), [1, null, 'tsp', 'vanilla', null]);
  assert.deepEqual(p('500 g chicken thighs'), [500, null, 'g', 'chicken thighs', null]);
  assert.deepEqual(p('1 (14 oz) can diced tomatoes'), [1, null, 'can', 'diced tomatoes', '14 oz']);
  assert.deepEqual(p('8 fl oz cream'), [8, null, 'fl oz', 'cream', null]);
  const salt = parseIngredientLine('salt and pepper to taste');
  assert.equal(salt.qty, null); assert.equal(salt.name, 'salt and pepper'); assert.equal(salt.note, 'to taste');
  const eggs = parseIngredientLine('3 eggs');
  assert.deepEqual([eggs.qty, eggs.unit, eggs.name], [3, null, 'eggs']);
  // Never throws, an unparseable line is all name; raw is kept.
  const odd = parseIngredientLine('  a handful of love ');
  assert.equal(odd.raw, 'a handful of love');
  assert.ok(odd.name.length > 0);
  assert.equal(parseIngredientLine('').name, '');
});

test('parseIngredientLine: leading-dot amounts, nested asides, commas in names', () => {
  const p = (s) => { const r = parseIngredientLine(s); return [r.qty, r.qty_max, r.unit, r.name, r.note]; };
  // ".5" is half.
  assert.deepEqual(p('.5 cup milk'), [0.5, null, 'cup', 'milk', null]);
  assert.deepEqual(p('.75 tsp salt'), [0.75, null, 'tsp', 'salt', null]);
  assert.deepEqual(p('1-1.5 cups stock'), [1, 1.5, 'cup', 'stock', null]);
  // Nested parentheses stay one aside, never split into the name.
  assert.deepEqual(p('1 can (14 oz (400 g)) tomatoes'), [1, null, 'can', 'tomatoes', '14 oz (400 g)']);
  assert.deepEqual(p('2 cups flour (all-purpose (plain) flour), sifted'), [2, null, 'cup', 'flour', 'all-purpose (plain) flour, sifted']);
  assert.deepEqual(p('1 cup cheese (cheddar (sharp) or jack)'), [1, null, 'cup', 'cheese', 'cheddar (sharp) or jack']);
  assert.deepEqual(p('2 cups (about 1 (8 oz) block) cream cheese'), [2, null, 'cup', 'cream cheese', 'about 1 (8 oz) block']);
  // An unclosed "(" is left as text, never dropped.
  assert.equal(parseIngredientLine('1 cup rice (long grain').name, 'rice (long grain');
  // Commas: the name ends at the first comma, unless what is before it only describes the thing.
  assert.deepEqual(p('3 bell peppers, seeds removed'), [3, null, null, 'bell peppers', 'seeds removed']);
  assert.deepEqual(p('2 peppers, seeds and ribs removed, diced'), [2, null, null, 'peppers', 'seeds and ribs removed, diced']);
  assert.deepEqual(p('1 cup red peppers (seeds, ribs removed), chopped'), [1, null, 'cup', 'red peppers', 'seeds, ribs removed, chopped']);
  assert.deepEqual(p('2 large, ripe tomatoes'), [2, null, null, 'large ripe tomatoes', null]);
  assert.deepEqual(p('1 lb boneless, skinless chicken breasts, cubed'), [1, null, 'lb', 'boneless skinless chicken breasts', 'cubed']);
  assert.deepEqual(p('4 tbsp cold, unsalted butter, cubed'), [4, null, 'tbsp', 'cold unsalted butter', 'cubed']);
  assert.equal(nameKey(parseIngredientLine('2 large, ripe tomatoes').name), nameKey('ripe tomato'), 'merges on the shopping list');
});

test('units: normalise and convert within a family only', () => {
  assert.equal(normalizeUnit('Tablespoons'), 'tbsp');
  assert.equal(normalizeUnit('cups'), 'cup');
  assert.equal(normalizeUnit('lbs'), 'lb');
  assert.equal(normalizeUnit('frobs'), null);
  assert.equal(convert(3, 'tsp', 'tbsp'), 1);
  assert.equal(Math.round(convert(1, 'lb', 'g')), 454);
  assert.equal(convert(2, 'cup', 'g'), null, 'volume and weight do not mix');
  assert.equal(convert(2, null, null), 2);
  assert.equal(convert(2, 'can', 'can'), 2);
  assert.equal(convert(2, 'can', null), null);
});

test('nameKey: plural, case and filler words fold together', () => {
  assert.equal(nameKey('Large Eggs'), nameKey('egg'));
  assert.equal(nameKey('Tomatoes'), nameKey('tomato'));
  assert.equal(nameKey('fresh basil'), nameKey('basil'));
  assert.notEqual(nameKey('red onion'), nameKey('onion'));
});

test('scaling and formatQty', () => {
  const s = scaleIngredients([{ qty: 1.5, qty_max: null }, { qty: null, qty_max: null }, { qty: 2, qty_max: 3 }], 2);
  assert.deepEqual(s.map((x) => [x.qty, x.qty_max]), [[3, null], [null, null], [4, 6]]);
  assert.deepEqual(scaleIngredients([{ qty: 1, qty_max: null }], 0)[0].qty, 1, 'a bad factor is a no-op');
  assert.equal(formatQty(1.5), '1 1/2');
  assert.equal(formatQty(1 / 3), '1/3');
  assert.equal(formatQty(0.666), '2/3');
  assert.equal(formatQty(2), '2');
  assert.equal(formatQty(2.99), '3');
  assert.equal(formatQty(2.4), '2.4');
  assert.equal(formatQty(null), '');
});

/* ------------------------------------------------------------ merging */

test('mergeQty / mergeIntoList: same name + compatible unit merges; others stay apart', () => {
  assert.deepEqual(mergeQty({ name: 'flour', qty: 1, unit: 'cup' }, { name: 'flour', qty: 8, unit: 'tbsp' }), { qty: 1.5, unit: 'cup' });
  assert.equal(mergeQty({ name: 'flour', qty: 1, unit: 'cup' }, { name: 'flour', qty: 100, unit: 'g' }), null);
  assert.deepEqual(mergeQty({ name: 'salt', qty: null, unit: null }, { name: 'salt', qty: 1, unit: 'tsp' }), { qty: 1, unit: 'tsp' });

  const existing = [
    { id: 1, name: 'Eggs', qty: 6, unit: null },
    { id: 2, name: 'flour', qty: 2, unit: 'cup' },
    { id: 3, name: 'milk', qty: 1, unit: 'cup', checked: true },
  ];
  const r = mergeIntoList(existing, [
    { name: 'large eggs', qty: 3, unit: null },
    { name: 'flour', qty: 200, unit: 'g' },
    { name: 'milk', qty: 1, unit: 'cup' },
    { name: 'onion', qty: 1, unit: null },
    { name: 'onions', qty: 2, unit: null },
  ]);
  assert.deepEqual(r.updates.get(1), { qty: 9, unit: null });
  assert.ok(!r.updates.has(2), 'grams do not fold into cups');
  assert.ok(!r.updates.has(3), 'a checked item never takes a merge');
  assert.deepEqual(r.inserts.map((i) => [i.name, i.qty, i.unit]), [['flour', 200, 'g'], ['milk', 1, 'cup'], ['onion', 3, null]]);
});

test('categoryFor: aisles', () => {
  assert.equal(categoryFor('bell pepper'), 'Produce');
  assert.equal(categoryFor('black pepper'), 'Spices');
  assert.equal(categoryFor('chicken thighs'), 'Meat & fish');
  assert.equal(categoryFor('cheddar cheese'), 'Dairy & eggs');
  assert.equal(categoryFor('large eggs'), 'Dairy & eggs');
  assert.equal(categoryFor('frozen peas'), 'Frozen');
  assert.equal(categoryFor('spaghetti'), 'Pantry');
  assert.equal(categoryFor('flux capacitor'), 'Other');
});

/* ---------------------------------------------------------- JSON-LD */

const ld = (obj) => `<html><head><script type="application/ld+json">${JSON.stringify(obj)}</script></head><body>x</body></html>`;

test('extractJsonLdRecipe: @graph, HowToSection, image forms, times and yield', () => {
  const html = ld({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', name: 'page' },
      {
        '@type': ['Recipe', 'NewsArticle'], name: 'Pasta &amp; Peas', description: '<p>Quick</p>',
        recipeYield: ['4', '4 servings'], prepTime: 'PT10M', cookTime: 'PT1H5M',
        image: [{ '@type': 'ImageObject', url: 'https://img.example/p.jpg' }],
        keywords: 'Dinner, pasta, Quick', recipeCategory: 'Main',
        recipeIngredient: ['200 g spaghetti', '1 cup peas', '2 tbsp butter'],
        recipeInstructions: [
          { '@type': 'HowToSection', name: 'Pasta', itemListElement: [{ '@type': 'HowToStep', text: 'Boil water.' }, { '@type': 'HowToStep', text: 'Cook pasta.' }] },
          { '@type': 'HowToSection', name: 'Finish', itemListElement: [{ '@type': 'HowToStep', text: 'Add peas &amp; butter.' }] },
        ],
      },
    ],
  });
  const d = extractJsonLdRecipe(html, 'https://food.example/pasta');
  assert.equal(d.title, 'Pasta & Peas');
  assert.equal(d.description, 'Quick');
  assert.equal(d.servings, 4);
  assert.equal(d.prep_min, 10);
  assert.equal(d.cook_min, 65);
  assert.equal(d.total_min, 75);
  assert.equal(d.image_url, 'https://img.example/p.jpg');
  assert.ok(d.tags.includes('dinner') && d.tags.includes('pasta'));
  assert.deepEqual(d.ingredients.map((i) => [i.qty, i.unit, i.name]), [[200, 'g', 'spaghetti'], [1, 'cup', 'peas'], [2, 'tbsp', 'butter']]);
  assert.deepEqual(d.steps.map((s) => [s.grp, s.text]), [['Pasta', 'Boil water.'], ['Pasta', 'Cook pasta.'], ['Finish', 'Add peas & butter.']]);
  assert.equal(d.source_type, 'url');
  assert.equal(d.source_url, 'https://food.example/pasta');
});

test('extractJsonLdRecipe: string instructions, mainEntity, none', () => {
  const a = extractJsonLdRecipe(ld({ '@type': 'Recipe', name: 'Toast', recipeIngredient: ['1 slice bread'], recipeInstructions: 'Toast it.\nButter it.', image: 'https://i/t.jpg' }));
  assert.deepEqual(a.steps.map((s) => s.text), ['Toast it.', 'Butter it.']);
  assert.equal(a.image_url, 'https://i/t.jpg');
  const b = extractJsonLdRecipe(ld({ '@type': 'WebPage', mainEntity: { '@type': 'Recipe', name: 'Tea', recipeIngredient: ['1 tea bag'] } }));
  assert.equal(b.title, 'Tea');
  assert.equal(extractJsonLdRecipe(ld({ '@type': 'Article', name: 'not food' })), null);
  assert.equal(extractJsonLdRecipe('<script type="application/ld+json">{broken</script>'), null);
  assert.equal(extractJsonLdRecipe('<html>nothing</html>'), null);
});

test('isoMinutes, parseYield, htmlToText, decodeEntities', () => {
  assert.equal(isoMinutes('PT1H30M'), 90);
  assert.equal(isoMinutes('P0DT0H45M'), 45);
  assert.equal(isoMinutes('soon'), null);
  assert.deepEqual(parseYield('6 servings'), { servings: 6, text: '6 servings' });
  assert.equal(parseYield(['1 loaf']).servings, 1);
  assert.equal(parseYield(null).servings, null);
  const t = htmlToText('<html><head><style>x{}</style><script>bad()</script></head><body><h1>Soup</h1><p>Heat &amp; stir</p><nav>menu</nav></body></html>');
  assert.match(t, /Soup/); assert.match(t, /Heat & stir/); assert.doesNotMatch(t, /bad\(\)/);
  assert.equal(decodeEntities('&frac12; &#8217; &quot;'), '½ ’ "');
});

test('dates: monday of a week, add days', () => {
  assert.equal(mondayOf('2026-12-16'), '2026-12-14');
  assert.equal(mondayOf('2026-12-20'), '2026-12-14');
  assert.equal(mondayOf('2026-12-14'), '2026-12-14');
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
});

test('cleanRecipe: validates title and shapes ingredients from raw lines', () => {
  assert.throws(() => cleanRecipe({ title: '  ' }), (e) => e instanceof KitchenError && e.status === 400);
  const c = cleanRecipe({ title: 'X', servings: '4', tags: ['Dinner', 'dinner', ' quick '], ingredients: [{ raw: '2 cups rice', grp: 'Base' }, '1 tsp salt'], steps: ['Cook.', { text: 'Eat.' }] });
  assert.equal(c.servings, 4);
  assert.deepEqual(c.tags, ['dinner', 'quick']);
  assert.deepEqual(c.ingredients.map((i) => [i.qty, i.unit, i.name, i.grp ?? null]), [[2, 'cup', 'rice', 'Base'], [1, 'tsp', 'salt', null]]);
  assert.deepEqual(c.steps.map((s) => s.text), ['Cook.', 'Eat.']);
});

/* ----------------------------------------------------------- import */

const page = (html, { status = 200, type = 'text/html; charset=utf-8' } = {}) =>
  async () => new Response(html, { status, headers: { 'content-type': type } });
const recipeModel = { is_recipe: true, reason: '', title: 'Stew', description: null, servings: 4, yield_text: null, prep_min: 15, cook_min: 120, total_min: null, tags: ['Dinner'], ingredients: [{ text: '2 lb beef', group: null }, { text: '3 carrots', group: null }], steps: [{ text: 'Brown the beef.', group: null }], notes: null };
const longText = `<html><body><article>${'A long story about stew. '.repeat(30)}</article><meta property="og:image" content="/stew.jpg"></body></html>`;

test('import: JSON-LD first, Claude never asked', async () => {
  let asked = 0;
  const html = ld({ '@type': 'Recipe', name: 'Toast', recipeIngredient: ['1 slice bread'], recipeInstructions: 'Toast it.' });
  const r = await importFromUrl('https://x.example/toast', { llm: async () => { asked++; return recipeModel; }, fetch: page(html) });
  assert.equal(r.via, 'json-ld'); assert.equal(r.draft.title, 'Toast'); assert.equal(asked, 0);
});

test('import: Claude fallback reads the page text; og:image becomes the photo', async () => {
  let input = null;
  const r = await importFromUrl('https://x.example/stew', { llm: async (i) => { input = i; return recipeModel; }, fetch: page(longText) });
  assert.equal(r.via, 'claude');
  assert.equal(input.kind, 'text'); assert.match(input.text, /long story/);
  assert.equal(r.draft.title, 'Stew');
  assert.deepEqual(r.draft.ingredients.map((i) => [i.qty, i.unit, i.name]), [[2, 'lb', 'beef'], [3, null, 'carrots']]);
  assert.equal(r.draft.image_url, 'https://x.example/stew.jpg');
  assert.equal(r.warnings.length, 1);
});

test('import: fails visibly with the reason', async () => {
  const st = (p) => p.then(() => 'ok', (e) => [e.status, e.message]);
  const [s1, m1] = await st(importFromUrl('https://x.example/stew', { llm: null, fetch: page(longText) }));
  assert.equal(s1, 503); assert.match(m1, /ANTHROPIC_API_KEY/);
  const [s2, m2] = await st(importFromUrl('https://x.example/', { llm: null, fetch: async () => { throw Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } }); } }));
  assert.equal(s2, 502); assert.match(m2, /could not be found/);
  const [s3, m3] = await st(importFromUrl('https://x.example/', { llm: null, fetch: page('no', { status: 403 }) }));
  assert.equal(s3, 502); assert.match(m3, /403.*blocks/);
  const [s4, m4] = await st(importFromUrl('https://x.example/', { llm: async () => ({ ...recipeModel, is_recipe: false, reason: 'It is a news article.' }), fetch: page(longText) }));
  assert.equal(s4, 422); assert.match(m4, /No recipe found on that page: It is a news article/);
  const [s5] = await st(importFromUrl('https://x.example/', { llm: async () => recipeModel, fetch: page('<p>hi</p>') }));
  assert.equal(s5, 422, 'a near-empty page is not sent to Claude');
  const [s6] = await st(importFromUrl('ftp://x', { llm: null }));
  assert.equal(s6, 400);
  const [s7, m7] = await st(importFromUrl('https://x.example/a.pdf', { llm: null, fetch: page('%PDF', { type: 'application/pdf' }) }));
  assert.equal(s7, 422); assert.match(m7, /application\/pdf/);
  const [s8, m8] = await st(importFromUrl('https://x.example/', { llm: async () => { throw new KitchenError(502, 'Claude is overloaded right now; try again in a minute.'); }, fetch: page(longText) }));
  assert.equal(s8, 502); assert.match(m8, /overloaded/);
  assert.throws(() => checkUrl('not a url'), /web address/);
});

test('draftFromModel: needs a title and ingredients', () => {
  assert.throws(() => draftFromModel({ ...recipeModel, ingredients: [] }, { source_url: null, source_type: 'photo' }), /in that photo: no ingredients/);
  assert.throws(() => draftFromModel(null, { source_url: null, source_type: 'url' }), /No recipe found on that page/);
  const d = draftFromModel({ ...recipeModel, ingredients: [{ text: '1 cup stock', group: 'Sauce' }] }, { source_url: null, source_type: 'photo' });
  assert.equal(d.ingredients[0].grp, 'Sauce');
  assert.deepEqual(d.tags, ['dinner']);
  // The structured-output schema asks for every field it reads.
  for (const k of ['is_recipe', 'reason', 'title', 'ingredients', 'steps']) assert.ok(RECIPE_SCHEMA.required.includes(k), k);
});

const jpeg = () => sharp({ create: { width: 40, height: 30, channels: 3, background: '#c84' } }).jpeg().toBuffer();

test('import from a photo: vision input is a JPEG; no key is a 503; junk is a 400', async () => {
  let input = null;
  const r = await importFromPhoto(await jpeg(), { llm: async (i) => { input = i; return recipeModel; } });
  assert.equal(r.via, 'claude-vision'); assert.equal(input.kind, 'image'); assert.equal(input.media_type, 'image/jpeg');
  assert.equal(r.draft.source_type, 'photo');
  await assert.rejects(importFromPhoto(await jpeg(), { llm: null }), (e) => e.status === 503);
  await assert.rejects(importFromPhoto(Buffer.from('not an image'), { llm: async () => recipeModel }), (e) => e.status === 400);
});

/* ----------------------------------------------------------- routes */

async function app({ llm = null, fetch: fetchImpl, closed = false } = {}) {
  const dir = tmpDir('casa-kitchen-');
  const kitchen = new Kitchen({ dataDir: dir });
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => {
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  registerKitchenRoutes(f, { kitchen, audit: { log: (e) => audit.push(e) }, surfaceAllowed: () => !closed, llm: () => llm, fetch: fetchImpl });
  await f.ready();
  const call = async (method, url, body, who) => {
    const r = await f.inject({ method, url, payload: body, headers: who ? { 'x-who': who } : {} });
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : r.rawPayload, headers: r.headers };
  };
  return { f, kitchen, audit, call, dir };
}
const K = '/api/v1/kitchen';
const pancakes = { title: 'Pancakes', servings: 4, tags: ['Breakfast'], ingredients: [{ raw: '2 cups flour' }, { raw: '2 large eggs' }, { raw: '1 1/2 cups milk' }, { raw: 'salt to taste' }], steps: ['Mix.', 'Fry.'] };

test('routes: recipe CRUD, search, added-by, delete keeps the plan', async () => {
  const { call, audit } = await app();
  const c = await call('POST', `${K}/recipes`, pancakes, 'vida');
  assert.equal(c.status, 201);
  const r = c.body.recipe;
  assert.equal(r.created_by, 'vida');
  assert.deepEqual(r.ingredients.map((i) => [i.qty, i.unit, i.name]), [[2, 'cup', 'flour'], [2, null, 'large eggs'], [1.5, 'cup', 'milk'], [null, null, 'salt']]);
  assert.deepEqual(r.steps.map((s) => s.text), ['Mix.', 'Fry.']);
  await call('POST', `${K}/recipes`, { title: 'Omelette', ingredients: ['3 eggs'], tags: ['breakfast', 'eggs'] });
  assert.equal((await call('GET', `${K}/recipes`)).body.recipes.length, 2);
  assert.deepEqual((await call('GET', `${K}/recipes?q=flour`)).body.recipes.map((x) => x.title), ['Pancakes'], 'search reaches ingredients');
  assert.deepEqual((await call('GET', `${K}/recipes?tag=eggs`)).body.recipes.map((x) => x.title), ['Omelette']);
  assert.deepEqual((await call('GET', `${K}/recipes`)).body.tags.sort(), ['breakfast', 'eggs']);

  const u = await call('PUT', `${K}/recipes/${r.id}`, { ...pancakes, title: 'Fluffy pancakes', ingredients: [{ raw: '3 cups flour', grp: 'Dry' }] }, 'devon');
  assert.equal(u.status, 200);
  assert.equal(u.body.recipe.title, 'Fluffy pancakes');
  assert.equal(u.body.recipe.updated_by, 'devon');
  assert.equal(u.body.recipe.created_by, 'vida');
  assert.deepEqual(u.body.recipe.ingredients.map((i) => [i.qty, i.grp]), [[3, 'Dry']]);
  assert.equal((await call('POST', `${K}/recipes`, { title: '' })).status, 400);
  assert.equal((await call('PUT', `${K}/recipes/999`, pancakes)).status, 404);

  await call('POST', `${K}/plan`, { date: '2026-12-16', recipe_id: r.id });
  assert.equal((await call('DELETE', `${K}/recipes/${r.id}`)).status, 200);
  assert.equal((await call('GET', `${K}/recipes/${r.id}`)).status, 404);
  const w = (await call('GET', `${K}/plan?week=2026-12-14`)).body;
  assert.deepEqual(w.entries.map((e) => [e.recipe_id, e.title]), [[null, 'Fluffy pancakes']], 'the plan keeps the name');
  assert.ok(audit.some((a) => a.method === 'DELETE /api/v1/kitchen/recipes/:id' && a.user === 'devon'));
});

test('routes: delete a recipe that has everything hanging off it, either person', async () => {
  const { call, kitchen } = await app();
  const id = (await call('POST', `${K}/recipes`, pancakes, 'devon')).body.recipe.id;
  for (const who of ['devon', 'vida']) assert.equal((await call('PUT', `${K}/recipes/${id}/favourite`, { on: true }, who)).status, 200);
  await call('POST', `${K}/plan`, { date: '2026-12-16', recipe_id: id });
  await call('POST', `${K}/shopping/from-recipe`, { recipe_id: id, ingredients: [{ index: 0, raw: '2 cups flour' }] });
  kitchen.markCrouton('pancakes', id);
  const photo = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#c00' } }).jpeg().toBuffer();
  kitchen.setPhoto(id, await storePhoto(kitchen.photosDir, id, photo), 'devon');
  const file = join(kitchen.photosDir, kitchen.getRecipe(id, 'devon').photo);
  assert.ok(existsSync(file));

  assert.equal((await call('DELETE', `${K}/recipes/${id}`, undefined, 'vida')).status, 200, 'a recipe Devon added');
  for (const t of ['kitchen_ingredients', 'kitchen_steps', 'kitchen_favourites', 'kitchen_crouton_seen']) {
    assert.equal(kitchen.db.prepare(`SELECT count(*) n FROM ${t} WHERE recipe_id = ?`).get(id).n, 0, t);
  }
  assert.deepEqual(kitchen.db.pragma('foreign_key_check'), []);
  assert.ok(!existsSync(file), 'the photo goes too');
  assert.equal((await call('GET', `${K}/shopping`)).body.items.length, 1, 'what was put on the list stays');
  assert.equal((await call('DELETE', `${K}/recipes/${id}`)).status, 404);
});

test('routes: favourites are per person', async () => {
  const { call } = await app();
  const id = (await call('POST', `${K}/recipes`, pancakes)).body.recipe.id;
  assert.deepEqual((await call('PUT', `${K}/recipes/${id}/favourite`, { on: true }, 'vida')).body, { fav: true });
  assert.equal((await call('GET', `${K}/recipes/${id}`, undefined, 'vida')).body.recipe.fav, true);
  assert.equal((await call('GET', `${K}/recipes/${id}`, undefined, 'devon')).body.recipe.fav, false);
  assert.equal((await call('GET', `${K}/recipes?fav=1`, undefined, 'devon')).body.recipes.length, 0);
  assert.equal((await call('GET', `${K}/recipes?fav=1`, undefined, 'vida')).body.recipes.length, 1);
  assert.equal((await call('PUT', `${K}/recipes/${id}/favourite`, { on: 'yes' })).status, 400);
  assert.equal((await call('PUT', `${K}/recipes/999/favourite`, { on: true })).status, 404);
});

test('routes: shopping add (several lines), merge, check, edit, clear', async () => {
  const { call } = await app();
  let l = (await call('POST', `${K}/shopping`, { text: '2 cups milk\n3 eggs\n\nbananas' }, 'vida')).body;
  assert.equal(l.added, 3);
  assert.deepEqual(l.items.map((i) => [i.name, i.qty, i.unit, i.category, i.added_by]).sort(), [
    ['bananas', null, null, 'Produce', 'vida'], ['eggs', 3, null, 'Dairy & eggs', 'vida'], ['milk', 2, 'cup', 'Dairy & eggs', 'vida']]);
  assert.ok(l.categories.includes('Produce'));
  l = (await call('POST', `${K}/shopping`, { text: '1 cup milk' })).body;
  assert.equal(l.merged, 1);
  assert.equal(l.items.find((i) => i.name === 'milk').qty, 3);
  const milk = l.items.find((i) => i.name === 'milk');
  l = (await call('PATCH', `${K}/shopping/${milk.id}`, { checked: true })).body;
  assert.equal(l.items.find((i) => i.id === milk.id).checked, true);
  l = (await call('POST', `${K}/shopping`, { text: '1 cup milk' })).body;
  assert.equal(l.added, 1, 'a ticked-off item does not take more');
  const eggs = l.items.find((i) => i.name === 'eggs');
  l = (await call('PATCH', `${K}/shopping/${eggs.id}`, { name: 'free-range eggs', qty: 12, category: 'Dairy & eggs' })).body;
  assert.equal(l.items.find((i) => i.id === eggs.id).qty, 12);
  assert.equal((await call('PATCH', `${K}/shopping/${eggs.id}`, { category: 'Nope' })).status, 400);
  assert.equal((await call('POST', `${K}/shopping`, { text: '  ' })).status, 400);
  l = (await call('POST', `${K}/shopping/clear-checked`)).body;
  assert.equal(l.removed, 1);
  assert.equal(l.items.length, 3);
  l = (await call('DELETE', `${K}/shopping/${eggs.id}`)).body;
  assert.equal(l.items.length, 2);
  assert.equal((await call('DELETE', `${K}/shopping/${eggs.id}`)).status, 404);
});

test('routes: add a recipe to the list, scaled, merging with what is there', async () => {
  const { call } = await app();
  const id = (await call('POST', `${K}/recipes`, pancakes)).body.recipe.id;
  await call('POST', `${K}/shopping`, { text: '1 cup flour' });
  const all = (await call('GET', `${K}/recipes/${id}`)).body.recipe.ingredients.map(({ raw }, index) => ({ index, raw }));
  const l = (await call('POST', `${K}/shopping/from-recipe`, { recipe_id: id, servings: 8, ingredients: all })).body;
  assert.equal(l.merged, 1);
  const flour = l.items.find((i) => i.name === 'flour');
  assert.equal(flour.qty, 5, '1 cup + 2 cups × 2');
  assert.deepEqual(flour.sources.map((s) => s.title), ['Pancakes']);
  assert.equal(l.items.find((i) => i.name === 'milk').qty, 3);
  assert.equal(l.items.find((i) => /eggs/.test(i.name)).qty, 4);
  assert.equal((await call('POST', `${K}/shopping/from-recipe`, { recipe_id: 999, ingredients: all })).status, 404);
  assert.equal((await call('POST', `${K}/shopping/from-recipe`, { recipe_id: id, servings: -1 })).status, 400);
});

test('routes: only the picked ingredients go to the list; no pick, a bad pick or an edited recipe adds nothing', async () => {
  const { call, kitchen, audit } = await app();
  const id = (await call('POST', `${K}/recipes`, pancakes)).body.recipe.id;
  const add = (ingredients) => call('POST', `${K}/shopping/from-recipe`, { recipe_id: id, servings: 8, ingredients });
  for (const bad of [undefined, null, [], 'all', [0], [{ index: 0 }], [{ index: -1, raw: '2 cups flour' }], [{ index: 0.5, raw: '2 cups flour' }]]) {
    const r = await add(bad);
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.ok(r.body.error);
  }
  for (const stale of [[{ index: 0, raw: '9 cups flour' }], [{ index: 40, raw: 'x' }], [{ index: 2, raw: '1 1/2 cups milk' }, { index: 0, raw: 'gone' }]]) {
    const r = await add(stale);
    assert.equal(r.status, 409); assert.match(r.body.error, /edited since you opened it, so nothing was added/);
  }
  assert.equal(kitchen.shopping().length, 0, 'nothing slipped in');
  const milk = [{ index: 2, raw: '1 1/2 cups milk' }];
  let r = await add([...milk, ...milk]);
  assert.deepEqual([r.status, r.body.added, r.body.merged], [200, 1, 0]);
  assert.deepEqual(r.body.items.map((i) => [i.name, i.qty, i.sources[0].title]), [['milk', 3, 'Pancakes']], 'scaled; the same line twice counts once');
  r = await add(milk);
  assert.deepEqual([r.body.added, r.body.merged, r.body.items.length, r.body.items[0].qty], [0, 1, 1, 6], 'merges as before');
  assert.match(JSON.stringify(audit.at(-1)), /1 1\/2 cups milk/);
});

test('routes: week plan and the week to the list', async () => {
  const { call } = await app();
  const id = (await call('POST', `${K}/recipes`, pancakes)).body.recipe.id;
  assert.equal((await call('POST', `${K}/plan/to-shopping`, { week: '2026-12-14' })).status, 409, 'nothing planned is a reason, not an empty success');
  const a = await call('POST', `${K}/plan`, { date: '2026-12-15', slot: 'breakfast', recipe_id: id, servings: 2 });
  assert.equal(a.status, 201);
  await call('POST', `${K}/plan`, { date: '2026-12-17', recipe_id: id });
  await call('POST', `${K}/plan`, { date: '2026-12-18', text: 'Eating out' });
  await call('POST', `${K}/plan`, { date: '2026-12-21', recipe_id: id }); // next week
  assert.equal((await call('POST', `${K}/plan`, { date: '2026-12-18' })).status, 400);
  assert.equal((await call('POST', `${K}/plan`, { date: '18/12', text: 'x' })).status, 400);
  assert.equal((await call('POST', `${K}/plan`, { date: '2026-12-18', slot: 'brunch', text: 'x' })).status, 400);
  assert.equal((await call('POST', `${K}/plan`, { date: '2026-12-18', recipe_id: 999 })).status, 404);
  const w = (await call('GET', `${K}/plan?week=2026-12-16`)).body;
  assert.equal(w.week, '2026-12-14');
  assert.equal(w.days.length, 7);
  assert.deepEqual(w.entries.map((e) => [e.date, e.slot, e.title]), [['2026-12-15', 'breakfast', 'Pancakes'], ['2026-12-17', 'dinner', 'Pancakes'], ['2026-12-18', 'dinner', 'Eating out']]);
  const l = (await call('POST', `${K}/plan/to-shopping`, { week: '2026-12-14' })).body;
  assert.equal(l.recipes, 2);
  // Half a batch (2 of 4 servings) plus a whole one: 1 + 2 cups of flour.
  assert.equal(l.items.find((i) => i.name === 'flour').qty, 3);
  assert.equal((await call('DELETE', `${K}/plan/${a.body.id}`)).status, 200);
  assert.equal((await call('DELETE', `${K}/plan/${a.body.id}`)).status, 404);
  assert.equal((await call('GET', `${K}/plan?week=nope`)).status, 400);
});

test('photos: every EXIF orientation is applied once and the tag is dropped', async () => {
  const dir = tmpDir();
  for (let o = 1; o <= 8; o++) {
    const src = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#c84' } }).jpeg().withMetadata({ orientation: o }).toBuffer();
    assert.equal((await sharp(src).metadata()).orientation, o);
    const file = await storePhoto(dir, 7, src);
    const m = await sharp(join(dir, file)).metadata();
    assert.equal(m.orientation === undefined || m.orientation === 1, true, `orientation ${o} dropped`);
    assert.deepEqual([m.width, m.height], o >= 5 ? [30, 40] : [40, 30], `orientation ${o}`);
  }
});

test('photos: rotating keeps the original file', async () => {
  const dir = tmpDir();
  const file = await storePhoto(dir, 3, await jpeg());
  const next = await rotateStoredPhoto(dir, 3, file, 270);
  assert.notEqual(next, file);
  assert.ok(existsSync(join(dir, 'originals', file)));
  const m = await sharp(join(dir, next)).metadata();
  assert.deepEqual([m.width, m.height], [30, 40]);
  await assert.rejects(rotateStoredPhoto(dir, 3, file, 45), /90, 180 or 270/);
});

test('routes: rotate a sideways photo keeps the original', async () => {
  const { call, f } = await app({ llm: async () => recipeModel, fetch: page(longText) });
  const id = (await call('POST', `${K}/recipes`, pancakes)).body.recipe.id;
  assert.equal((await call('POST', `${K}/recipes/${id}/photo/rotate`, { deg: 90 })).status, 404);
  const up = await f.inject({ method: 'PUT', url: `${K}/recipes/${id}/photo`, payload: await jpeg(), headers: { 'content-type': 'image/jpeg' } });
  const before = up.json().recipe.photo;
  assert.equal((await call('POST', `${K}/recipes/${id}/photo/rotate`, { deg: 45 })).status, 400);
  const r = await call('POST', `${K}/recipes/${id}/photo/rotate`, { deg: 90 });
  assert.equal(r.status, 200);
  const after = r.body.recipe.photo;
  assert.notEqual(after, before);
  const img = await call('GET', `${K}/photos/${after}`);
  const m = await sharp(img.body).metadata();
  assert.deepEqual([m.width, m.height], [30, 40]);
  assert.equal((await call('GET', `${K}/photos/${before}`)).status, 404);
});

test('routes: photo upload, serve, delete; import routes', async () => {
  let asked = 0;
  const { call, f } = await app({ llm: async () => { asked++; return recipeModel; }, fetch: page(longText) });
  const id = (await call('POST', `${K}/recipes`, pancakes)).body.recipe.id;
  const up = await f.inject({ method: 'PUT', url: `${K}/recipes/${id}/photo`, payload: await jpeg(), headers: { 'content-type': 'image/jpeg' } });
  assert.equal(up.statusCode, 200);
  const photo = up.json().recipe.photo;
  assert.match(photo, /^\d+-[0-9a-f]+\.jpg$/);
  const got = await call('GET', `${K}/photos/${photo}`);
  assert.equal(got.status, 200); assert.equal(got.headers['content-type'], 'image/jpeg');
  assert.equal((await call('GET', `${K}/photos/..%2Fcasa.db`)).status, 404);
  const bad = await f.inject({ method: 'PUT', url: `${K}/recipes/${id}/photo`, payload: Buffer.from('nope'), headers: { 'content-type': 'image/png' } });
  assert.equal(bad.statusCode, 400);
  assert.equal((await call('DELETE', `${K}/recipes/${id}/photo`)).body.recipe.photo, null);

  const imp = await call('POST', `${K}/import/url`, { url: 'https://x.example/stew' });
  assert.equal(imp.status, 200); assert.equal(imp.body.via, 'claude'); assert.equal(imp.body.draft.title, 'Stew');
  const ph = await f.inject({ method: 'POST', url: `${K}/import/photo`, payload: await jpeg(), headers: { 'content-type': 'image/jpeg' } });
  assert.equal(ph.statusCode, 200); assert.equal(ph.json().via, 'claude-vision');
  assert.equal(asked, 2);
  assert.equal((await call('POST', `${K}/import/url`, { url: 'mailto:x' })).body.error, 'That is not a web address (http or https).');
});

test('routes: no Claude key → import explains instead of failing silently', async () => {
  const { call, f } = await app({ llm: null, fetch: page(longText) });
  const r = await call('POST', `${K}/import/url`, { url: 'https://x.example/stew' });
  assert.equal(r.status, 503); assert.match(r.body.error, /ANTHROPIC_API_KEY/);
  const ph = await f.inject({ method: 'POST', url: `${K}/import/photo`, payload: await jpeg(), headers: { 'content-type': 'image/jpeg' } });
  assert.equal(ph.statusCode, 503);
});

test('routes: a closed surface is a 404 everywhere', async () => {
  const { call } = await app({ closed: true });
  for (const [m, u] of [['GET', '/recipes'], ['POST', '/recipes'], ['GET', '/shopping'], ['GET', '/plan'], ['POST', '/import/url']]) {
    const r = await call(m, K + u, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 404, `${m} ${u}`);
    assert.deepEqual(r.body, { error: 'not_found' });
  }
});

/* ------------------------------------------------------------- web */

test('web: quantities, units, editor lines, week start', () => {
  assert.equal(fmtQty(1.5), '1 ½');
  assert.equal(fmtQty(0.25), '¼');
  assert.equal(fmtQty(3), '3');
  assert.equal(fmtQty(null), '');
  assert.equal(amount(2, null, 'cup'), '2 cups');
  assert.equal(amount(1, null, 'cup'), '1 cup');
  assert.equal(amount(2, null, 'tbsp'), '2 tbsp');
  assert.equal(amount(3, null, 'piece'), '3');
  assert.equal(amount(2, 3, 'clove'), '2–3 cloves');
  assert.equal(amount(2, null, 'pinch'), '2 pinches');
  assert.equal(amount(null, null, null), '');
  assert.equal(factorFor(4, 8), 2);
  assert.equal(factorFor(null, 8), 1);
  const lines = textToLines('For the sauce:\n2 cups stock\n\n1 tbsp butter\nTopping:\ncheese', 'raw');
  assert.deepEqual(lines, [{ raw: '2 cups stock', grp: 'For the sauce' }, { raw: '1 tbsp butter', grp: 'For the sauce' }, { raw: 'cheese', grp: 'Topping' }]);
  assert.equal(linesToText(lines, 'raw'), 'For the sauce:\n2 cups stock\n1 tbsp butter\nTopping:\ncheese');
  assert.deepEqual(textToLines('Note: stir well', 'text'), [{ text: 'Note: stir well', grp: null }], 'a colon mid-line is not a heading');
  assert.equal(webMonday('2026-12-20'), '2026-12-14');
});

test('web: wiring (tab, view, stylesheet, cache version)', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(app, /import\('\.\/kitchen-view\.js\?v=149'\)/);
  assert.match(app, /\['kitchen', 'Kitchen', 'restaurant'\]/, 'Kitchen is a primary tab');
  assert.match(app, /\['lab', 'Lab', 'monitoring', 'metrics'/, 'Lab lives under More');
  assert.match(app, /S\.me\.kitchen === true/);
  assert.match(html, /<section id="view-kitchen" class="view panelui">/);
  assert.match(html, /kitchen\.css\?v=149/);
  assert.doesNotMatch(html, /\?v=9[234]\b/);
  const kv = readFileSync(new URL('../web/assets/kitchen-view.js', import.meta.url), 'utf8');
  assert.match(kv, /kitchen-lightbox\.js\?v=149/);
  assert.match(kv, /kitchen-pick\.js\?v=149/);
  assert.match(kv, /class="khero" data-zoom/);
  assert.match(html, /<div id="sbar"/); assert.match(app, /^installStatusBar\(\);$/m);
  assert.match(readFileSync(new URL('../web/assets/kitchen.css', import.meta.url), 'utf8'), /\.klight\{[^}]*touch-action:none/);
});

test('web: All view shows an item on several store lists once (groupOpen), each entry stays its own', async () => {
  const { groupOpen } = await import('../web/assets/kitchen-view.js');
  const rows = [
    { id: 1, name: 'Milk', item_id: 7, store_id: 1, store_name: 'Walmart' },
    { id: 2, name: 'eggs', item_id: null, store_id: null },
    { id: 3, name: 'milk', item_id: 7, store_id: 2, store_name: 'Costco' },
    { id: 4, name: 'Eggs!', item_id: null, store_id: 2 },
    { id: 5, name: 'bread', item_id: null, store_id: null },
  ];
  const g = groupOpen(rows);
  assert.deepEqual(g.map((x) => x.map((r) => r.id)), [[1, 3], [2, 4], [5]], 'merged by item, else by name; order kept; no entry lost');
  assert.equal(g.flat().length, rows.length);
  const kv = readFileSync(new URL('../web/assets/kitchen-view.js', import.meta.url), 'utf8');
  assert.match(kv, /S\.store \? open\.map\(\(i\) => \[i\]\) : groupOpen\(open\)/, 'a store tab never merges');
  assert.match(kv, /class="kcheck" data-check="\$\{o\.id\}"/, 'each store chip ticks its own entry');
});

test('web: a bracket that only respells the name is not shown; a real alias or clarification is', async () => {
  const { isSpellingVariant, shownItem } = await import('../web/assets/kitchen-view.js');
  for (const [a, b] of [['Perogies', 'pierogi'], ['pierogi', 'Perogies'], ['yogurt', 'yoghurt'], ['chili', 'chilli'], ['Doughnuts', 'doughnut'], ['all-purpose flour', 'all purpose flour'], ['eggs', 'egg'], ['tomatoes', 'tomato'], ['jalapeño', 'jalapeno']]) {
    assert.equal(isSpellingVariant(a, b), true, `${a} / ${b}`);
  }
  for (const [a, b] of [['scallions', 'green onions'], ['coriander', 'cilantro'], ['ketchup', 'catsup'], ['milk', 'silk'], ['pasta', 'paste'], ['butter', 'unsalted'], ['butter', 'unsalted butter'], ['milk', '1 gal'], ['milk 2', 'milk 1'], ['rice', 'ice'], ['chickpeas', 'garbanzo'], ['sausage', 'pierogi'], ['flour', '']]) {
    assert.equal(isSpellingVariant(a, b), false, `${a} / ${b}`);
  }
  assert.equal(shownItem({ name: 'Perogies (pierogi)' }).name, 'Perogies');
  assert.equal(shownItem({ name: 'Scallions (green onions)' }).name, 'Scallions (green onions)');
  assert.equal(shownItem({ name: 'Perogies (pierogi) (frozen)' }).name, 'Perogies (frozen)');
  // The same words parsed into the note, or coming from the catalogue item.
  assert.equal(shownItem({ name: 'chicken breasts' }).name, 'Chicken breasts');
  assert.deepEqual(shownItem({ name: 'Perogies', note: 'pierogi', item_name: 'pierogi' }), { name: 'Perogies', note: null, itemName: null });
  assert.deepEqual(shownItem({ name: 'Scallions', note: 'sliced', item_name: 'green onion' }), { name: 'Scallions', note: 'sliced', itemName: 'green onion' });
});
