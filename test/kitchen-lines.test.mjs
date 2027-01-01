/*
 * A recipe line, the plain item first (docs/kitchen.md "A recipe line on the page"): what moves, what stays,
 * that no word is ever lost, that nothing stored changes, and the page in a real browser (see browser.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { Kitchen, parseIngredientLine, shownLine, lostWords } from '../dist/kitchen.js';
import { amount } from '../web/assets/kitchen-view.js';
import { lineHtml } from '../web/assets/kitchen-pick.js';
import { browserTest, pw } from './browser.mjs';
import { tmpDir } from './tmp.mjs';

/** The line as shown, the item between ** **; also checks that every word of it is still there. */
const show = (raw, over = {}) => {
  const i = { ...parseIngredientLine(raw), ...over }, s = shownLine(i);
  const html = lineHtml(amount(i.qty, i.qty_max, s.unit), s);
  assert.deepEqual(lostWords(raw, html.replace(/<[^>]+>/g, '')), [], raw);
  return html.replace(/<\/?b>/g, '**').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
};

test('recipe lines: the item comes first, its details after it', () => {
  for (const [raw, want] of Object.entries({
    '2 lb boneless, skinless chicken breasts': '2 lb **chicken breasts**, boneless, skinless',
    '3 cloves garlic, minced': '3 cloves **garlic**, minced',
    '1/2 cup finely chopped fresh parsley': '½ cup **parsley**, fresh, finely chopped',
    '2 tbsp all-purpose flour, or more if needed': '2 tbsp **all-purpose flour**, or more if needed',
    '3/4 tsp fresh ground black pepper': '¾ tsp **black pepper**, fresh ground',
    'Freshly chopped parsley, plus more for serving': '**parsley**, freshly chopped, plus more for serving',
    '1/2 cup butter, divided, at room temperature': '½ cup **butter**, divided, at room temperature',
    '1 (14 oz) can diced tomatoes': '1 can **diced tomatoes**, 14 oz',
    '1 cup peanut butter (creamy or crunchy)': '1 cup **peanut butter**, creamy or crunchy',
    '½ cup olive oil for frying, or as needed': '½ cup **olive oil**, for frying, or as needed',
    'Sour cream, for serving (optional)': '**Sour cream**, for serving, optional',
    'Salt, to taste': '**Salt**, to taste',
  })) assert.equal(show(raw), want);
});

test('recipe lines: words that make another product stay in the item, and the recipe keeps its own word', () => {
  for (const s of ['bone-in chicken thighs', 'unsalted butter', 'brown sugar', 'smoked paprika', 'low-sodium soy sauce', 'scallions']) {
    assert.equal(show(`1 cup ${s}`), `1 cup **${s}**`);
  }
});

test('recipe lines: not a sure split is shown as written', () => {
  for (const s of ['salt and pepper', 'dried oregano, 1 tsp each ground paprika & salt', 'chicken thighs, or breasts', 'chicken breast, tofu or prawns (peeled and deveined)']) assert.equal(show(`1 tbsp ${s}`), `1 tbsp ${s}`);
  assert.equal(show('lime wedges, bean sprouts, chili flakes, peanuts'), 'lime wedges, bean sprouts, chili flakes, peanuts');
  assert.equal(show('1 pint part-skim ricotta', { unit: null, name: 'pint part-skim ricotta', note: null }), '1 pint part-skim ricotta', 'a unit an older parser left in the name');
  // Stored by an older parser with only its first words as the name.
  assert.equal(show('1 lb boneless, skinless chicken breasts', { name: 'boneless', note: 'skinless chicken breasts' }), '1 lb **chicken breasts**, boneless, skinless');
});

test('recipe lines: the check for lost words sees one', () => {
  assert.deepEqual(lostWords('2 cups finely chopped fresh parsley', 'cup parsley, fresh, chopped'), ['finely']);
  assert.deepEqual(lostWords('2 cups sifted flour, sifted', 'cups flour, sifted'), ['sifted'], 'said twice, shown once');
  assert.deepEqual(lostWords('1 (14 oz) can tomatoes', 'can tomatoes'), ['14', 'oz']);
  // A stored name that no longer says what the line does: as written.
  assert.equal(show('1 cup toasted walnuts', { name: 'walnuts', note: null }), '1 cup toasted walnuts');
});

test('recipe lines: only the view; what is stored, raw and the amounts are untouched', () => {
  const k = new Kitchen({ dataDir: tmpDir('klines-') });
  const raw = '1/2 cup finely chopped fresh parsley';
  const id = k.createRecipe({ title: 'Tabbouleh', servings: 4, ingredients: [raw], steps: ['Mix.'] }, 'devon');
  const before = k.recipeContent(id);
  const i = k.getRecipe(id, 'devon').ingredients[0];
  assert.equal(i.raw, raw); assert.equal(i.qty, 0.5); assert.equal(i.name, parseIngredientLine(raw).name);
  assert.deepEqual(i.shown, { unit: 'cup', name: 'parsley', note: 'fresh, finely chopped' });
  assert.deepEqual(k.recipeContent(id), before);
});

const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
browserTest('recipe page: the item is bold, its details quieter, long lines wrap inside the card, servings scale', { timeout: 90000 }, async () => {
  const k = new Kitchen({ dataDir: tmpDir('klines-') });
  const id = k.createRecipe({ title: 'Chicken', servings: 4, steps: ['Cook.'], ingredients: ['2 lb boneless, skinless chicken breasts', 'salt & <i>pepper</i>',
    '1/2 cup finely chopped fresh parsley, plus a good deal more for serving at the table and for the leftovers', `1 cup ${'x'.repeat(80)}`] }, 'devon');
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [], kitchen: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === `/api/v1/kitchen/recipes/${id}`) return j({ recipe: k.getRecipe(id, 'devon') });
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(10_000);
    await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
    await page.goto(`http://localhost:${srv.address().port}/#kitchen/r/${id}`);
    const li = page.locator('.king li');
    await li.first().waitFor();
    assert.deepEqual((await li.allTextContents()).slice(0, 3), ['2 lb chicken breasts, boneless, skinless', 'salt & <i>pepper</i>', '½ cup parsley, fresh, finely chopped, plus a good deal more for serving at the table and for the leftovers']);
    const look = await li.first().evaluate((e) => ['.kamt', 'b', 'small'].map((s) => { const c = getComputedStyle(e.querySelector(s)); return { w: Number(c.fontWeight), c: c.color }; }));
    assert.ok(look[1].w >= 600 && look[0].w < 600 && look[2].w < 600, 'only the item is bold');
    assert.notEqual(look[1].c, look[2].c);
    assert.equal(await li.nth(1).locator('b').count(), 0, 'as written: nothing bold');
    const fit = await li.evaluateAll((es) => es.map((e) => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().right <= innerWidth));
    assert.deepEqual(fit, fit.map(() => true));
    await page.locator('[data-serv="1"]').tap();
    await page.locator('.king li:has-text("2 ½ lb chicken breasts, boneless, skinless")').waitFor();
    await page.locator('[data-to-list]').tap();
    assert.match(await page.locator('.kpick li').first().innerHTML(), /2 ½ lb<\/span> <b>chicken breasts<\/b><small>, boneless, skinless<\/small>/, 'the picker shows the same line');
  } finally { await browser.close(); srv.close(); }
});
