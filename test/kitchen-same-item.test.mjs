/*
 * The same item under another wording (docs/kitchen.md "The same item in search and in the picker"):
 * recipe search, and what the picker marks as "On your list". Same naming rules as the list, no Claude.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Kitchen } from '../dist/kitchen.js';
import { KitchenCatalog } from '../dist/kitchen-catalog.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';
import { tmpDir } from './tmp.mjs';

async function app() {
  const kitchen = new Kitchen({ dataDir: tmpDir('kitchen-same-') });
  const cat = new KitchenCatalog(kitchen.db);
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  const claude = () => { throw new Error('Claude was asked'); };
  registerKitchenRoutes(f, { kitchen, catalog: cat, audit: { log: () => {} }, surfaceAllowed: () => true, llm: claude, normalize: claude, after: { added: claude, changed: claude } });
  await f.ready();
  const get = async (url) => { const r = await f.inject({ url: `/api/v1/kitchen${url}` }); return { status: r.statusCode, body: r.json() }; };
  const recipe = (title, ...ingredients) => kitchen.createRecipe({ title, ingredients }, 'devon');
  const find = async (q, more = '') => (await get(`/recipes?q=${encodeURIComponent(q)}${more}`)).body.recipes.map((r) => r.title);
  /** What the picker marks: line → its rows on the list. */
  const marks = async (id) => Object.fromEntries((await get(`/recipes/${id}/on-list`)).body.on_list.map((o) => [o.raw, o.rows]));
  return { kitchen, cat, get, recipe, find, marks };
}

test('search: the same item under another wording, never another item', async () => {
  const { recipe, find } = await app();
  recipe('Alfredo', '2 lb boneless, skinless chicken breasts');
  recipe('Soup', '4 cups chicken broth');
  recipe('Fajitas', '2 bell peppers, sliced');
  recipe('Steak', '1 tsp freshly ground black pepper');
  recipe('Rice', '3 cloves garlic, minced');
  assert.deepEqual(await find('chicken breast'), ['Alfredo']);
  assert.deepEqual(await find('boneless skinless chicken breasts'), ['Alfredo']);
  assert.deepEqual(await find('garlic cloves'), ['Rice']);
  assert.deepEqual(await find('chicken broth'), ['Soup']);
  assert.deepEqual(await find('bell pepper'), ['Fajitas']);
  assert.deepEqual(await find('black pepper'), ['Steak']);
  assert.deepEqual(await find('chicken thighs'), []);
});

test('search: an alias of the catalogue counts; without one, two words are two things', async () => {
  const { cat, recipe, find } = await app();
  recipe('Stir fry', '4 scallions, chopped');
  assert.deepEqual(await find('green onions'), []);
  const item = cat.createItem({ name: 'green onions' }, 'devon');
  cat.addAlias(item.id, 'scallions', 'user', 'devon');
  assert.deepEqual(await find('green onions'), ['Stir fry']);
  assert.deepEqual(await find('green onion'), ['Stir fry']);
});

test('search: what the words themselves find is still found, and tag and favourite still narrow', async () => {
  const { kitchen, recipe, find } = await app();
  const a = recipe('Pepper steak', '1 lb beef'); recipe('Fajitas', '2 bell peppers'); recipe('Curry', '2 chicken breasts'); recipe('Soup', '2 cups chicken broth');
  assert.deepEqual(await find('pepper'), ['Fajitas', 'Pepper steak'], 'parts of words and titles');
  assert.deepEqual(await find('chick'), ['Curry', 'Soup']);
  assert.deepEqual(await find('beef steak'), ['Pepper steak'], 'words from title and ingredients together');
  assert.equal((await find('')).length, 4);
  kitchen.setFavourite('devon', a, true);
  assert.deepEqual(await find('pepper', '&fav=1'), ['Pepper steak']);
  assert.deepEqual(await find('chicken breast', '&fav=1'), []);
});

test('on your list: the same item with its amount and store; not what is ticked off, not a near name', async () => {
  const { kitchen, cat, get, recipe, marks } = await app();
  const costco = cat.createStore({ name: 'Costco' }, 'devon');
  const id = recipe('Dinner', '2 boneless, skinless chicken breasts', '1 bell pepper', '1 cup milk', '2 tbsp butter, melted', '1 onion', '9-inch pie plate');
  kitchen.addToShopping([{ name: 'chicken breasts', qty: 2, unit: 'lb' }, { name: 'black pepper', qty: null, unit: null }, { name: 'butter', qty: null, unit: null }, { name: 'onion', qty: 3, unit: null }, { name: '9 inch pie plate', qty: 1, unit: null }], 'devon');
  kitchen.addToShopping([{ name: 'chicken broth', qty: 1, unit: 'cup' }], 'devon');
  const rows = kitchen.shopping(), row = (n) => rows.find((r) => r.name.includes(n));
  cat.setStore(row('breast').id, costco.id, 'devon');
  kitchen.patchItem(row('onion').id, { checked: true }, 'devon');
  const before = JSON.stringify(kitchen.shopping());
  assert.deepEqual(await marks(id), {
    '2 boneless, skinless chicken breasts': [{ qty: 2, unit: 'lb', store: 'Costco' }],
    '2 tbsp butter, melted': [{ qty: null, unit: null, store: null }],
    '9-inch pie plate': [{ qty: 1, unit: null, store: null }],
  });
  assert.equal(JSON.stringify(kitchen.shopping()), before, 'looking changes nothing');
  assert.equal((await get('/recipes/999/on-list')).status, 404);
});

test('on your list: matched by the catalogue item, so an alias on either side counts', async () => {
  const { kitchen, cat, recipe, marks } = await app();
  const id = recipe('Stir fry', '4 scallions', '1 shallot');
  const item = cat.createItem({ name: 'green onions' }, 'devon');
  kitchen.addToShopping([{ name: 'green onions', qty: 1, unit: 'bunch' }], 'devon');
  assert.deepEqual(await marks(id), {});
  cat.addAlias(item.id, 'scallions', 'user', 'devon');
  assert.deepEqual(await marks(id), { '4 scallions': [{ qty: 1, unit: 'bunch', store: null }] });
});

test('no name is no item: two lines without one never match, in search or on the list', async () => {
  const { kitchen, recipe, find, marks } = await app();
  const id = recipe('Odd', '(', '---', '1 egg'); recipe('Plain', '1 onion');
  kitchen.db.prepare("UPDATE kitchen_ingredients SET raw = '...', name = '...' WHERE recipe_id = ? AND position = 0").run(id);
  kitchen.addToShopping([{ name: '***', qty: null, unit: null }], 'devon');
  assert.equal(kitchen.shopping().length, 1);
  for (const q of ['(', '1/2', '***', '!']) assert.deepEqual(await find(q), [], q);
  assert.deepEqual(await marks(id), {});
});
