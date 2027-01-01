/*
 * A recipe as a PDF to send (docs/kitchen.md "Sharing a recipe"): what it says, what it must not say, how it
 * breaks over pages, and the route. The PDFs are read back with pdf.js. All recipes here are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import sharp from 'sharp';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';
import { recipePdf, amountText, publicSource, pdfName, printable } from '../dist/kitchen-pdf.js';
import { amount } from '../web/assets/kitchen-view.js';
import { tmpDir } from './tmp.mjs';

const ing = (qty, unit, name, note = null, grp = null, qty_max = null) => ({ raw: 'RAWLINE', qty, qty_max, unit, name, note, grp, shown: { unit, name, note } });
const recipe = (over = {}) => ({ title: 'Jalapeño Crème Pie', servings: 4, yield_text: null, source_url: null, notes: null, prep_min: 20, cook_min: 65, total_min: null,
  ingredients: [ing(1.5, 'cup', 'flour'), ing(2, 'clove', 'garlic', 'minced', null, 3), ing(0.5, 'cup', 'crème fraîche', null, 'Topping')],
  steps: [{ text: 'Heat the oven to 375°F.', grp: null }, { text: 'Bake.', grp: null }], ...over });
const photo = (o = {}) => sharp({ create: { width: 900, height: 600, channels: 3, background: '#c63' } }).withExif({ IFD0: { Artist: 'SECRETNAME' } }).jpeg(o).toBuffer();

/** Pages of the PDF: their text, lines ({ text, y }) and how many pictures each draws. */
async function read(buf) {
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const p = await doc.getPage(n);
    assert.deepEqual(p.view, [0, 0, 612, 792], 'US Letter');
    const items = (await p.getTextContent()).items.filter((i) => i.str.trim());
    for (const i of items) assert.ok(i.transform[4] >= 49 && i.transform[4] + i.width <= 563 && i.transform[5] > 25 && i.transform[5] < 745, `inside the margins: ${i.str}`);
    pages.push({ text: items.map((i) => i.str).join(' ').replace(/\s+/g, ' '), items, links: (await p.getAnnotations()).map((a) => a.url).filter(Boolean), images: (await p.getOperatorList()).fnArray.filter((f) => f === OPS.paintImageXObject).length });
  }
  const meta = (await doc.getMetadata()).info;
  await doc.destroy();
  return { pages, text: pages.map((p) => p.text).join(' '), meta };
}

test('pdf: one page with title, facts, groups, numbered steps, notes and source; special characters survive', async () => {
  const out = await recipePdf(recipe({ notes: 'Keeps 3 days.\n½ works too — ok?', source_url: 'https://me:pw@www.example.com/pie?id=4&utm_source=x&igsh=SHARER' }));
  const { pages, text, meta } = await read(out.pdf);
  assert.equal(pages.length, 1); assert.deepEqual(out.leftOut, []); assert.equal(out.name, 'Jalapeño Crème Pie.pdf');
  for (const s of ['Jalapeño Crème Pie', 'Serves 4', 'Prep 20 min', 'Cook 1 h 5 min', '1 ½ cups flour', '2–3 cloves garlic, minced', 'Topping', '½ cup crème fraîche', '1. Heat the oven to 375°F.', '2. Bake.', 'Keeps 3 days.', '½ works too — ok?', 'From example.com/pie?id=4']) assert.ok(text.includes(s), `${s} in: ${text}`);
  assert.deepEqual(pages[0].links, ['https://www.example.com/pie?id=4']);
  assert.equal(meta.Title, 'Jalapeño Crème Pie');
  assert.ok(!meta.Author && !meta.Creator && !meta.Subject && !meta.Keywords);
});

test('pdf: amounts are the same words as on the page, at any servings', async () => {
  for (const unit of [null, 'piece', 'cup', 'tbsp', 'pinch', 'clove', 'g', 'bunch', 'can']) for (const q of [null, 0.125, 1 / 3, 0.5, 0.98, 1, 1.5, 2.4, 7 / 3, 400]) for (const m of [null, 3.25]) assert.equal(amountText(q, m, unit), amount(q, m, unit), `${q} ${m} ${unit}`);
  const t = (await read((await recipePdf(recipe({ yield_text: '12 slices' }), { servings: 6 })).pdf)).text;
  assert.match(t, /Serves 6/); assert.match(t, /2 ¼ cups flour/); assert.match(t, /3–4 ½ cloves/); assert.doesNotMatch(t, /12 slices/, 'the yield is only true as written');
  const none = (await read((await recipePdf(recipe({ servings: null, yield_text: '12 slices' }), { servings: 6 })).pdf)).text;
  assert.match(none, /Makes 12 slices/); assert.match(none, /1 ½ cups flour/); assert.doesNotMatch(none, /Serves/);
});

test('pdf: photo in, without its metadata; a broken or unreadable one is left out and said', async () => {
  const good = await recipePdf(recipe(), { photo: await photo() });
  assert.deepEqual(good.leftOut, []); assert.equal((await read(good.pdf)).pages[0].images, 1);
  assert.ok(!good.pdf.includes('SECRETNAME'));
  const png = await sharp({ create: { width: 30, height: 900, channels: 4, background: '#0000' } }).png().toBuffer();
  assert.deepEqual((await recipePdf(recipe(), { photo: png })).leftOut, [], 'transparent, very tall');
  for (const bad of [Buffer.from('not a picture'), (await photo()).subarray(0, 60), new Error('ENOENT')]) {
    const out = await recipePdf(recipe(), { photo: bad });
    assert.deepEqual(out.leftOut, ['photo']);
    const r = await read(out.pdf); assert.equal(r.pages[0].images, 0); assert.match(r.text, /Heat the oven/);
  }
  assert.deepEqual((await recipePdf(recipe())).leftOut, [], 'no photo is nothing missing');
});

test('pdf: characters the font lacks: swapped, emoji dropped quietly, others reported', async () => {
  assert.equal(printable('Simmer → serve 🍲 ≤ 5 min\u00a0★'), 'Simmer -> serve <= 5 min');
  assert.equal(printable('cre\u0300me'), 'crème');
  const out = await recipePdf(recipe({ title: '麻婆 Tofu 🌶️' }));
  assert.deepEqual(out.leftOut, ['characters']); assert.equal(out.name, '麻婆 Tofu.pdf'); assert.match((await read(out.pdf)).text, /^Tofu/);
  assert.equal((await read((await recipePdf(recipe({ title: '麻婆', ingredients: [], steps: [] }))).pdf)).pages.length, 1);
});

test('pdf: a long recipe flows on: everything once, no row or step split, headings kept with what follows', async () => {
  const grp = (i) => `Part ${Math.floor(i / 9) + 1}`;
  for (let extra = 0; extra < 12; extra++) { // shifts every break by a line or so
    const r = recipe({ ingredients: Array.from({ length: 50 + extra }, (_, i) => ing(1, 'cup', `thing${i}x`, i % 3 ? null : `chopped very finely and left to stand end${i}x`, grp(i))),
      steps: Array.from({ length: 30 }, (_, i) => ({ text: `start${i}x ${'Stir slowly and wait. '.repeat(4 + (i % 9))}stop${i}x`, grp: grp(i) })) });
    const { pages, text } = await read((await recipePdf(r)).pdf);
    assert.ok(pages.length > 2);
    for (let i = 0; i < 50 + extra; i++) assert.equal(text.split(` thing${i}x`).length, 2, `thing${i}`);
    for (let i = 0; i < 30; i++) assert.ok(pages.some((p) => p.text.includes(`start${i}x`) && p.text.includes(`stop${i}x`)), `step ${i + 1} is whole`);
    for (let i = 0; i < 50; i += 3) assert.ok(pages.some((p) => p.text.includes(`thing${i}x`) && p.text.includes(`end${i}x`)), `ingredient ${i} is whole`);
    pages.forEach((p, n) => {
      assert.ok(p.text.endsWith(`${n + 1} of ${pages.length}`));
      const body = p.items.slice(0, -1);
      assert.doesNotMatch(body.at(-1).str, /^(Part \d+|Steps|Notes|Ingredients)$/, 'no heading left at the foot');
      if (n) assert.ok(p.text.startsWith('Jalapeño Crème Pie'), 'each page says which recipe');
    });
  }
});

test('pdf: a step longer than a page, and a word longer than a line', async () => {
  const words = Array.from({ length: 1500 }, (_, i) => `w${i}x`);
  const { pages, text } = await read((await recipePdf(recipe({ steps: [{ text: words.join(' '), grp: null }], notes: 'A'.repeat(300) }))).pdf);
  assert.ok(pages.length >= 2);
  const got = text.match(/w\d+x/g); assert.deepEqual(got, words, 'nothing lost or repeated');
  assert.equal((text.match(/A{5,}/g) ?? []).join('').length, 300);
  // One ingredient taller than a page must end too.
  assert.ok((await recipePdf(recipe({ ingredients: [ing(1, 'cup', words.join(' ')), ing(1, 'cup', 'flour')] }))).pages >= 2);
});

test('pdf: source links: public ones only; file names safe everywhere', () => {
  for (const u of ['https://home.devswartz.com/x', 'http://192.168.12.151/x', 'http://casa/x', 'http://nas.local/x', 'http://localhost:8080', 'http://[::1]/', 'javascript:alert(1)', 'not a link', '', null]) assert.equal(publicSource(u), null, String(u));
  assert.equal(publicSource('https://youtu.be/abc?si=WHO&t=10'), 'https://youtu.be/abc?t=10');
  assert.equal(pdfName('Chicken Casserole'), 'Chicken Casserole.pdf');
  assert.equal(pdfName('Mac / Cheese: "best" <ever>?'), 'Mac-Cheese-best ever.pdf');
  assert.equal(pdfName('../../etc/passwd'), 'etc-passwd.pdf');
  assert.equal(pdfName('a\r\nb\u202e🍕'), 'a b.pdf'); assert.equal(pdfName('🍕'), 'Recipe.pdf');
  assert.equal(pdfName('x'.repeat(300)).length, 84);
});

test('route: same access as the recipe, servings, names kept out, missing photo file said', async () => {
  const dir = tmpDir('casa-kitchen-pdf-');
  const kitchen = new Kitchen({ dataDir: dir });
  let closed = false;
  const f = Fastify();
  f.addHook('preHandler', async (q) => { q.principal = { user: 'zelda', role: 'member', device: 'test' }; });
  registerKitchenRoutes(f, { kitchen, audit: { log() {} }, surfaceAllowed: () => !closed, llm: () => null });
  await f.ready();
  const get = (u) => f.inject({ url: `/api/v1/kitchen/recipes/${u}` });
  const made = await f.inject({ method: 'POST', url: '/api/v1/kitchen/recipes', payload: { title: 'Crème (best) Pie', servings: 4, tags: ['HOUSETAG'], ingredients: [{ raw: '2 cups flour' }], steps: ['Bake.'] } });
  const id = made.json().recipe.id;
  const r = await get(`${id}/pdf?servings=6`);
  assert.equal(r.statusCode, 200); assert.equal(r.headers['content-type'], 'application/pdf'); assert.equal(r.headers['cache-control'], 'private, no-store');
  assert.equal(r.headers['x-casa-left-out'], '');
  assert.equal(decodeURIComponent(/filename\*=UTF-8''(\S+)$/.exec(r.headers['content-disposition'])[1]), 'Crème (best) Pie.pdf');
  const { text, meta } = await read(r.rawPayload);
  assert.match(text, /3 cups flour/); assert.doesNotMatch(text + JSON.stringify(meta), /zelda|HOUSETAG|casa|kitchen/i);
  for (const s of ['0', '-1', 'x', '', '1e9']) assert.equal((await get(`${id}/pdf?servings=${s}`)).statusCode, 400, s);
  assert.equal((await get('999/pdf')).statusCode, 404); assert.equal((await get('x/pdf')).statusCode, 404);

  const put = await f.inject({ method: 'PUT', url: `/api/v1/kitchen/recipes/${id}/photo`, headers: { 'content-type': 'image/jpeg' }, payload: await photo() });
  const file = join(kitchen.photosDir, put.json().recipe.photo);
  assert.equal((await read((await get(`${id}/pdf`)).rawPayload)).pages[0].images, 1);
  writeFileSync(file, 'broken'); assert.equal((await get(`${id}/pdf`)).headers['x-casa-left-out'], 'photo');
  rmSync(file); const gone = await get(`${id}/pdf`); assert.equal(gone.statusCode, 200); assert.equal(gone.headers['x-casa-left-out'], 'photo');

  closed = true;
  assert.equal((await get(`${id}/pdf`)).statusCode, 404); assert.equal((await get(id)).statusCode, 404);
  await f.close();
});
