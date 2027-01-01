// Add recipe from one file (src/kitchen-file.ts) and the page's rules for it. Fakes only: no Claude, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { importFromFile, fileKind, FILE_MAX } from '../dist/kitchen-file.js';
import { recipePdf } from '../dist/kitchen-pdf.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';
import { boxInput } from '../web/assets/kitchen-view.js';
import { apiHeaders } from '../web/assets/api-headers.js';
import { stripAt } from '../web/assets/statusbar.js';

const model = { is_recipe: true, reason: '', title: 'Stew', description: null, servings: 4, yield_text: null, prep_min: null, cook_min: null, total_min: null, tags: [],
  ingredients: [{ text: '2 lb beef', group: null }], steps: [{ text: 'Simmer.', group: null }], notes: null };
const notRecipe = { ...model, is_recipe: false, reason: 'It is a bill.', ingredients: [], steps: [] };
const fail = (p) => p.then(() => { throw new Error('expected a failure'); }, (e) => e);
const fake = (...answers) => { const seen = []; const llm = async (i) => { seen.push(i); return answers[Math.min(seen.length, answers.length) - 1]; }; return { llm, seen }; };
const jpeg = () => sharp({ create: { width: 300, height: 400, channels: 3, background: '#fff' } })
  .composite([{ input: { create: { width: 100, height: 100, channels: 3, background: '#a33' } }, left: 40, top: 40 }]).jpeg().toBuffer();

/** A PDF with one page per picture (null: an empty page); `trailer` adds to the trailer. */
function pdf(pictures, trailer = '') {
  const objs = [Buffer.from('<</Type/Catalog/Pages 2 0 R>>')];
  const kids = pictures.map((_, i) => `${3 + i * 3} 0 R`);
  objs.push(Buffer.from(`<</Type/Pages/Count ${pictures.length}/Kids[${kids.join(' ')}]>>`));
  pictures.forEach((p, i) => {
    const n = 3 + i * 3, draw = p ? 'q 300 0 0 400 0 0 cm /I Do Q' : '';
    objs.push(Buffer.from(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Contents ${n + 1} 0 R/Resources<<${p ? `/XObject<</I ${n + 2} 0 R>>` : ''}>>>>`));
    objs.push(Buffer.from(`<</Length ${draw.length}>>stream\n${draw}\nendstream`));
    objs.push(p ? Buffer.concat([Buffer.from(`<</Type/XObject/Subtype/Image/Width 300/Height 400/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${p.length}>>stream\n`), p, Buffer.from('\nendstream')]) : Buffer.from('null'));
  });
  let at = 9; const parts = [Buffer.from('%PDF-1.4\n')], offs = [];
  objs.forEach((o, i) => { const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]); offs.push(at); at += b.length; parts.push(b); });
  parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objs.length + 1}/Root 1 0 R${trailer}>>\nstartxref\n${at}\n%%EOF`));
  return Buffer.concat(parts);
}
const recipe = { id: 1, title: 'Weeknight Chilli', servings: 4, prep_min: 10, cook_min: 30, total_min: 40, yield_text: null, description: null, notes: null, source_url: null, photo: null, tags: [],
  ingredients: [['1 1/2 lb ground beef', 1.5, 'lb', 'ground beef'], ['2 cup stock', 2, 'cup', 'stock']].map(([raw, qty, unit, name]) => ({ raw, qty, qty_max: null, unit, name, note: null, grp: null, shown: { unit, name, note: null } })),
  steps: ['Brown the beef in a wide pan until no pink is left, then drain off most of the fat.', 'Add the stock and simmer for half an hour, stirring now and then so that nothing sticks to the pan.'].map((text) => ({ text, grp: null })) };

test('a casa recipe PDF is read as text, with and without its photo', async () => {
  for (const photo of [undefined, await jpeg()]) {
    const { llm, seen } = fake(model);
    const r = await importFromFile((await recipePdf(recipe, { servings: 4, photo })).pdf, { llm });
    assert.equal(r.kind, 'pdf'); assert.equal(seen.length, 1); assert.equal(seen[0].kind, 'text');
    assert.match(seen[0].text, /ground beef/); assert.match(seen[0].text, /simmer for half an hour/);
    assert.match(r.warnings[0], /^Read by Claude from the PDF: check the quantities/);
  }
});

test('a scanned PDF goes to Claude as one picture per page, blank pages left out, with the typed words', async () => {
  const { llm, seen } = fake(model), p = await jpeg();
  const r = await importFromFile(pdf([p, null, p]), { llm, text: 'Gran’s card', url: 'https://x.example/stew' });
  assert.equal(seen[0].kind, 'image'); assert.equal(seen[0].more.length, 1); assert.equal(seen[0].note, 'Gran’s card');
  const m = await sharp(Buffer.from(seen[0].data, 'base64')).metadata();
  assert.equal(m.format, 'jpeg'); assert.equal(m.height, 1568);
  assert.equal(r.draft.source_url, 'https://x.example/stew');
  assert.match(r.warnings[0], /from the PDF and your text/);
});

test('PDF text that holds no recipe: its pages are looked at; still none is a plain 422', async () => {
  const doc = (await recipePdf(recipe, { servings: 4 })).pdf;
  const a = fake(notRecipe, model);
  assert.equal((await importFromFile(doc, { llm: a.llm })).draft.title, 'Stew');
  assert.deepEqual(a.seen.map((s) => s.kind), ['text', 'image']);
  const e = await fail(importFromFile(doc, { llm: fake(notRecipe).llm }));
  assert.equal(e.status, 422); assert.match(e.message, /No recipe found in that PDF/);
});

test('PDFs that cannot be read say why, and Claude is not asked', async () => {
  const p = await jpeg(), { llm, seen } = fake(model);
  const why = async (buf) => { const e = await fail(importFromFile(buf, { llm })); assert.equal(e.status, 422, e.message); return e.message; };
  assert.match(await why(pdf([null])), /looks blank/);
  assert.match(await why(Buffer.from('%PDF-1.4\nnot really')), /damaged/);
  const x = '<' + 'ab'.repeat(32) + '>';
  assert.match(await why(pdf([p], `/ID[<00><00>]/Encrypt<</Filter/Standard/V 1/R 2/P -4/O${x}/U${x}>>`)), /locked with a password/);
  assert.match(await why(pdf(Array(9).fill(p))), /9 scanned pages; casa reads up to 8/);
  assert.equal(seen.length, 0);
});

test('a text file is read as text; typed words go in front; the link is the source', async () => {
  const { llm, seen } = fake(model), body = 'Stew\n2 lb beef\n3 carrots\nBrown the beef and simmer it for two hours.';
  const r = await importFromFile(Buffer.from(body), { llm, text: 'Double the carrots', url: 'https://x.example/stew' });
  assert.equal(r.kind, 'text'); assert.match(seen[0].text, /^Double the carrots\s+Stew\n2 lb beef/);
  assert.equal(r.draft.source_url, 'https://x.example/stew');
  assert.match(r.warnings[0], /from the text file and your text/);
  await importFromFile(Buffer.from('\ufeff' + body, 'utf16le'), { llm });
  assert.match(seen[1].text, /3 carrots/);
});

test('a photo goes to vision; other files, empty and oversized ones are refused plainly', async () => {
  const { llm, seen } = fake(model);
  const r = await importFromFile(await jpeg(), { llm, text: 'for 6 people' });
  assert.equal(r.via, 'claude-vision'); assert.equal(seen[0].note, 'for 6 people'); assert.match(r.warnings[0], /from the photo and your text/);
  const why = (b) => { try { fileKind(b); } catch (e) { return [e.status, e.message]; } return null; };
  assert.match(why(Buffer.from('PK\x03\x04word/document.xml', 'latin1')).join(), /^415,.*Word, Pages or zip/);
  assert.match(why(Buffer.from('{\\rtf1 hello')).join(), /^415,.*rich text/);
  assert.match(why(Buffer.from([0, 1, 2, 3, 0, 9])).join(), /^415,casa cannot read that kind of file/);
  assert.match(why(Buffer.alloc(0)).join(), /^400,.*empty/);
  assert.equal((await fail(importFromFile(Buffer.concat([await jpeg(), Buffer.alloc(FILE_MAX)]), { llm }))).status, 413);
  assert.match((await fail(importFromFile(Buffer.from('\xff\xd8\xffbroken', 'latin1'), { llm }))).message, /could not be opened/);
  const none = await fail(importFromFile(await jpeg(), { llm: null }));
  assert.equal(none.status, 503); assert.match(none.message, /ANTHROPIC_API_KEY/);
});

test('page rules: what the box holds, FormData headers, the strip under the clock', () => {
  const u = 'https://x.example/stew', long = '2 lb beef, 3 carrots. Brown the beef and simmer it for two hours.';
  assert.deepEqual(boxInput(` ${u} `), { link: u, text: '' });
  assert.deepEqual(boxInput(`Look at this: ${u}`), { link: u, text: '' });
  assert.deepEqual(boxInput(`${u}\n\n${long}`), { link: u, text: long });
  assert.deepEqual(boxInput(`${long}\nFrom ${u}`), { link: null, text: `${long}\nFrom ${u}` });
  assert.deepEqual(boxInput(''), { link: null, text: '' });
  const ct = (body) => apiHeaders('POST', { body }).get('content-type');
  assert.equal(ct(new FormData()), null, 'the browser writes the boundary');
  assert.equal(ct('{}'), 'application/json');
  assert.deepEqual([stripAt(0, 0), stripAt(-60, 0), stripAt(80, 0), stripAt(0, 210.4)], [{ on: false, dy: 0 }, { on: false, dy: 0 }, { on: true, dy: 0 }, { on: true, dy: 210 }]);
});

test('route: POST /import/file takes the form (file, text, url), reports duplicates, refuses plainly', async () => {
  const { llm, seen } = fake(model), logged = [];
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: 'someone', role: 'admin', device: 'test' }; });
  registerKitchenRoutes(f, { kitchen: new Kitchen({ dataDir: tmpDir('casa-kitchen-file-') }), audit: { log: (e) => logged.push(e) }, surfaceAllowed: () => true, llm: () => llm });
  await f.ready();
  const send = async (fields) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v instanceof Buffer ? new Blob([v]) : v, ...(v instanceof Buffer ? ['x.bin'] : []));
    const q = new Response(form);
    const r = await f.inject({ method: 'POST', url: '/api/v1/kitchen/import/file', payload: Buffer.from(await q.arrayBuffer()), headers: { 'content-type': q.headers.get('content-type') } });
    return { status: r.statusCode, body: r.json() };
  };
  await f.inject({ method: 'POST', url: '/api/v1/kitchen/recipes', payload: { title: 'Stew', ingredients: ['1 lb beef'] } });
  const ok = await send({ file: await jpeg(), text: 'for 6', url: 'https://x.example/stew' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.via, 'claude-vision'); assert.equal(seen[0].note, 'for 6');
  assert.equal(ok.body.draft.source_url, 'https://x.example/stew'); assert.equal(ok.body.duplicates.length, 1); assert.equal('kind' in ok.body, false);
  assert.match(JSON.stringify(logged), /import\/file/);
  const none = await send({ text: 'x' }); assert.equal(none.status, 400); assert.match(none.body.error, /Choose a photo or file/);
  const word = await send({ file: Buffer.from('PK\x03\x04', 'latin1') }); assert.equal(word.status, 415); assert.match(word.body.error, /Word/);
  const big = await send({ file: Buffer.alloc(FILE_MAX + 4 * 1024 * 1024) }); assert.equal(big.status, 413); assert.match(big.body.error, /too large \(over 20 MB\)/);
  await f.close();
});
