// Crouton import (docs/kitchen.md "Crouton import"): the pure parser, the
// zip reader, and the preview / commit routes. Fixtures are small and
// synthetic (test/fixtures/crouton); no real recipes or photos are committed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import Fastify from 'fastify';
import sharp from 'sharp';
import { tmpDir } from './tmp.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';
import { parseCrumb, dedupeKey, extractCrumbs, CrumbError, DomainGate, compareDrafts, recipeAsText, imageKindOf, contentHash, croutonKey, knownRecipes, keepExportFacts, mergeMissing, rebuildOne } from '../dist/kitchen-crouton.js';

const FX = new URL('./fixtures/crouton/', import.meta.url).pathname;
const fx = (n) => readFileSync(join(FX, n));
const fxJson = (n) => JSON.parse(fx(n).toString());

/** A minimal zip writer (deflate or stored) so the reader is tested on bytes it did not write. */
function zip(files, { store = false, badCrc = false } = {}) {
  const parts = [], cd = [];
  let off = 0;
  for (const [name, data] of files) {
    const nm = Buffer.from(name), raw = Buffer.from(data);
    const body = store ? raw : deflateRawSync(raw);
    const crc = (crc32(raw) ^ (badCrc ? 1 : 0)) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(store ? 0 : 8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
    parts.push(lh, nm, body);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8); c.writeUInt16LE(store ? 0 : 8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    cd.push(c, nm);
    off += 30 + nm.length + body.length;
  }
  const dir = Buffer.concat(cd);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, dir, end]);
}
const png = (n = 0) => sharp({ create: { width: 20 + n, height: 12, channels: 3, background: '#c33' } }).png().toBuffer();

test('parseCrumb: maps ingredients, sections, steps, times, source and notes', () => {
  const c = parseCrumb(fxJson('soup.crumb'));
  const r = c.recipe;
  assert.equal(r.title, 'Tomato Soup');
  assert.equal(r.servings, 4);
  assert.deepEqual([r.prep_min, r.cook_min, r.total_min], [10, 30, 40]);
  assert.equal(r.source_url, 'https://www.example.com/tomato-soup/');
  assert.equal(r.source_type, 'url');
  assert.match(r.notes, /Better the next day\./);
  assert.match(r.notes, /Calories: 200 calories/);
  assert.deepEqual(r.ingredients.map((i) => [i.name, i.qty, i.qty_max, i.unit, i.note, i.grp]), [
    ['ripe tomatoes', 2, null, 'lb', 'chopped', 'Soup'],
    ['salt', null, null, null, 'to taste', 'Soup'],
    ['olive oil', 1.5, 2, 'tbsp', null, 'Soup'],
    ['eggs', 2, null, null, null, 'Soup'],
    ['mystery', 3, null, null, null, 'Soup'],
  ]);
  assert.equal(r.ingredients[0].raw, '2 lb ripe tomatoes, chopped');
  assert.deepEqual(r.steps, [{ text: 'Simmer everything for 30 minutes.', grp: 'On the stove' }, { text: 'Blend until smooth.', grp: 'On the stove' }]);
  assert.equal(c.folders, 1);
  assert.equal(c.photo_b64, null);
  assert.ok(c.warnings.some((w) => /WIDGETS/.test(w)));
});

test('parseCrumb: empty and broken recipes fail with a reason; photo prefers images over sourceImage', () => {
  assert.throws(() => parseCrumb(fxJson('empty.crumb')), (e) => e instanceof CrumbError && /empty/.test(e.message));
  assert.throws(() => parseCrumb({ ingredients: [] }), /no name/);
  assert.throws(() => parseCrumb([1]), /not a JSON object/);
  const b64 = 'A'.repeat(200);
  const base = { name: 'X', ingredients: [{ order: 0, ingredient: { name: 'a' } }], steps: [] };
  assert.equal(parseCrumb({ ...base, images: [b64], sourceImage: 'B'.repeat(200) }).photo_b64, b64);
  assert.equal(parseCrumb({ ...base, images: [], sourceImage: 'B'.repeat(200) }).photo_b64, 'B'.repeat(200));
  const noSteps = parseCrumb(base);
  assert.ok(noSteps.warnings.includes('No steps in the export.'));
  // A non-web source is kept in the notes, not lost and not an error.
  const odd = parseCrumb({ ...base, webLink: 'file:///x' });
  assert.equal(odd.recipe.source_url, null);
  assert.match(odd.recipe.notes, /file:\/\/\/x/);
});

test('dedupeKey: case, spacing, www, slash and fragment do not matter; the source does', () => {
  assert.equal(dedupeKey('Tomato  Soup', 'https://www.Example.com/a/#x'), dedupeKey(' tomato soup ', 'http://example.com/a'));
  assert.notEqual(dedupeKey('Tomato Soup', 'https://example.com/a'), dedupeKey('Tomato Soup', 'https://example.com/b'));
  assert.notEqual(dedupeKey('Tomato Soup', null), dedupeKey('Tomato Soup', 'https://example.com/b'));
});

test('extractCrumbs: streams deflated and stored entries, skips junk, checks CRC and limits', async () => {
  const soup = fx('soup.crumb');
  const entries = [['Recipes/Tomato Soup.crumb', soup], ['__MACOSX/Recipes/._x.crumb', 'x'], ['readme.txt', 'hi'], ['../../evil.crumb', fx('toast.crumb')]];
  for (const store of [false, true]) {
    const dir = tmpDir('crouton-x-');
    const zp = join(tmpDir('crouton-z-'), 'a.zip');
    (await import('node:fs')).writeFileSync(zp, zip(entries, { store }));
    const r = await extractCrumbs(zp, dir);
    assert.equal(r.files, 2);
    assert.equal(r.skipped, 2);
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.crumb')).sort(), ['c1.crumb', 'c2.crumb'], 'names inside the zip are never paths');
    assert.deepEqual(readFileSync(join(dir, 'c1.crumb')), soup);
    assert.ok(!existsSync(join(dir, '..', '..', 'evil.crumb')));
  }
  const fs = await import('node:fs');
  const w = (name, buf) => { const p = join(tmpDir('crouton-z-'), name); fs.writeFileSync(p, buf); return p; };
  await assert.rejects(extractCrumbs(w('bad.zip', zip([['a.crumb', soup]], { badCrc: true })), tmpDir('crouton-x-')), /checksum/);
  await assert.rejects(extractCrumbs(w('big.zip', zip([['a.crumb', soup]])), tmpDir('crouton-x-'), 0, { maxEntryBytes: 10, maxTotalBytes: 1e9, maxEntries: 10 }), /larger than/);
  await assert.rejects(extractCrumbs(w('n.zip', Buffer.from('not a zip at all, really not one')), tmpDir('crouton-x-')), /not a zip/);
  await assert.rejects(extractCrumbs(w('cut.zip', zip([['a.crumb', soup]]).subarray(0, 60)), tmpDir('crouton-x-')), CrumbError);
});

/* ------------------------------------------------------------- routes */

async function app({ closed = false, rebuild, fetch: fetchImpl } = {}) {
  const dir = tmpDir('casa-kitchen-');
  const kitchen = new Kitchen({ dataDir: dir });
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => {
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  registerKitchenRoutes(f, { kitchen, audit: { log: (e) => audit.push(e) }, surfaceAllowed: () => !closed, llm: () => null, fetch: fetchImpl, rebuild });
  await f.ready();
  const call = async (method, url, payload, headers = {}) => {
    const r = await f.inject({ method, url, payload, headers });
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : r.rawPayload };
  };
  return { f, kitchen, audit, call, dir };
}
const U = '/api/v1/kitchen/import/crouton';
const OCT = { 'content-type': 'application/octet-stream' };

async function sampleZip() {
  const soup = fxJson('soup.crumb');
  soup.images = [(await png()).toString('base64')];
  return zip([
    ['soup.crumb', JSON.stringify(soup)], ['Toast.crumb', fx('toast.crumb')], ['again/toast-again.crumb', fx('toast-again.crumb')],
    ['empty.crumb', fx('empty.crumb')], ['broken.crumb', fx('broken.crumb')], ['notes.txt', 'x'],
  ]);
}

test('crouton routes: preview counts, import, photo saved, re-import is idempotent', async () => {
  const { kitchen, call, audit } = await app();
  kitchen.createRecipe({ title: 'toast', ingredients: ['2 bread'], steps: ['Toast.'] }, 'devon');   // same title, no source: already in
  const up = await call('POST', U, await sampleZip(), OCT);
  assert.equal(up.status, 200);
  assert.match(up.body.session, /^[a-f0-9]{24}$/);
  assert.equal(up.body.files, 5);
  // soup new; Toast is taken by the hand-made "toast" (same title, no link); TOAST has the same
  // title but other steps, so it is a different recipe: new. empty and broken fail.
  assert.deepEqual(up.body.summary, { recipes: 3, new: 2, existing: 1, duplicate: 0, failed: 2, with_photo: 1, from_photo: 0 });
  assert.deepEqual(up.body.items.map((i) => [i.title, i.status]), [['Tomato Soup', 'new'], ['Toast', 'existing'], ['TOAST', 'new'], ['empty.crumb', 'failed'], ['broken.crumb', 'failed']]);
  assert.equal(kitchen.listRecipes('devon').length, 1, 'preview imports nothing');

  const again = await call('GET', `${U}/${up.body.session}`);
  assert.deepEqual(again.body.summary, up.body.summary);

  const done = await call('POST', `${U}/${up.body.session}/commit`, {}, { 'content-type': 'application/json' });
  assert.equal(done.status, 200);
  assert.equal(done.body.imported, 2);
  assert.equal(done.body.existing, 1);
  assert.deepEqual(done.body.failed.map((x) => x.title).sort(), ['broken.crumb', 'empty.crumb']);
  const list = kitchen.listRecipes('devon');
  assert.equal(list.length, 3);
  const soup = kitchen.getRecipe(done.body.ids[0], 'devon');
  assert.equal(soup.title, 'Tomato Soup');
  assert.equal(soup.created_by, 'devon');
  assert.equal(soup.ingredients.length, 5);
  assert.match(soup.photo, /^\d+-[0-9a-f]+\.jpg$/);
  assert.ok(existsSync(join(kitchen.photosDir, soup.photo)));
  assert.ok(audit.some((a) => a.method.includes('commit')));

  // The same zip again: nothing new, nothing added.
  const up2 = await call('POST', U, await sampleZip(), OCT);
  assert.equal(up2.body.summary.new, 0);
  assert.equal(up2.body.summary.existing, 3);
  const done2 = await call('POST', `${U}/${up2.body.session}/commit`, {}, { 'content-type': 'application/json' });
  assert.equal(done2.body.imported, 0);
  assert.equal(kitchen.listRecipes('devon').length, 3);
});

test('crouton routes: single .crumb files add to one session; duplicates inside an upload are flagged', async () => {
  const { kitchen, call } = await app();
  const a = await call('POST', `${U}?name=toast.crumb`, fx('toast.crumb'), OCT);
  assert.equal(a.body.files, 1);
  // The same recipe again (title case and spacing aside): a duplicate.
  const same = JSON.parse(fx('toast.crumb').toString()); same.name = ' TOAST '; same.uuid = 'EEEE'; same.steps[0].step = 'toast   IT.';
  const b = await call('POST', `${U}?session=${a.body.session}&name=toast-copy.crumb`, Buffer.from(JSON.stringify(same)), OCT);
  assert.equal(b.body.files, 2);
  assert.deepEqual(b.body.summary, { recipes: 2, new: 1, existing: 0, duplicate: 1, failed: 0, with_photo: 0, from_photo: 0 });
  const done = await call('POST', `${U}/${a.body.session}/commit`, {}, { 'content-type': 'application/json' });
  assert.equal(done.body.imported, 1);
  assert.equal(done.body.duplicate, 1);
  assert.equal(kitchen.listRecipes('devon').length, 1);
  assert.equal((await call('GET', `${U}/${a.body.session}`)).status, 404, 'a clean commit clears the staging');
});

test('crouton routes: bad input is a plain error, sessions are validated, closed surface is 404', async () => {
  const { call } = await app();
  assert.equal((await call('POST', U, Buffer.from('PK\u0003\u0004 junk'), OCT)).status, 400);
  const nozip = await call('POST', U, zip([['a.txt', 'hi']]), OCT);
  assert.equal(nozip.status, 400);
  assert.match(nozip.body.error, /no \.crumb/);
  assert.equal((await call('POST', `${U}?session=../etc`, Buffer.from('{}'), OCT)).status, 400);
  assert.equal((await call('GET', `${U}/..%2f..`)).status, 404);
  assert.equal((await call('POST', `${U}/${'a'.repeat(24)}/commit`, {}, { 'content-type': 'application/json' })).status, 404);
  const closed = await app({ closed: true });
  assert.equal((await closed.call('POST', U, Buffer.from('{}'), OCT)).status, 404);
  assert.equal((await closed.call('GET', `${U}/${'a'.repeat(24)}`)).status, 404);
});


/* ------------------------------------------------------------ rebuild */

const ld = (o) => `<html><head><script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Recipe', ...o })}</script></head><body></body></html>`;
const html = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
const model = (o) => ({ is_recipe: true, reason: '', title: 'T', description: null, servings: null, yield_text: null, prep_min: null, cook_min: null, total_min: null, tags: [], notes: null, ...o });
const lines = (...t) => t.map((text) => ({ text, group: null }));
const crumb = (name, extra = {}) => JSON.stringify({
  name, uuid: name, images: [],
  ingredients: [{ order: 0, ingredient: { name: 'flour' }, quantity: { quantityType: 'CUP', amount: 2 } }, { order: 1, ingredient: { name: 'sugr' }, quantity: { quantityType: 'CUP', amount: 1 } }, { order: 2, ingredient: { name: 'eggs' }, quantity: { quantityType: 'ITEM', amount: 2 } }],
  steps: [{ order: 0, isSection: false, step: 'Mix evrything. Bake it.' }],
  ...extra,
});

function fakes({ budget = () => true } = {}) {
  const calls = { fetch: [], llm: [], cleanup: [], classify: 0 };
  const answer = { v: { type: 'recipe_text', confidence: 0.95 } };
  const fetch = async (url) => {
    calls.fetch.push(url);
    if (url.includes('good.example')) return html(ld({ name: 'Tomato Soup Deluxe', recipeIngredient: ['2 lb tomatoes', '1 tbsp olive oil', '1 tsp salt', '1 cup stock'], recipeInstructions: ['Chop.', 'Simmer.', 'Blend.'], prepTime: 'PT10M', cookTime: 'PT30M', recipeYield: '4' }));
    if (url.includes('weird.example')) return html(ld({ name: 'Completely Unrelated Pancakes', recipeIngredient: Array.from({ length: 14 }, (_, i) => `${i + 1} thing`), recipeInstructions: ['Do.'] }));
    if (url.includes('dead.example')) return new Response('no', { status: 404 });
    return new Response('x', { status: 500 });
  };
  const llm = async (input) => { calls.llm.push(input.kind); return model({ title: 'Card Cake', ingredients: lines('1 cup flour', '1 cup sugar', '2 eggs'), steps: lines('Mix.', 'Bake.') }); };
  const cleanup = async (text) => {
    calls.cleanup.push(text);
    return model({ title: 'Plain Cake', ingredients: lines('2 cups flour', '1 cup sugar', '2 eggs'), steps: lines('Mix everything.', 'Bake it.') });
  };
  const classify = async () => { calls.classify++; return answer.v; };
  return { calls, answer, rebuild: { llm, cleanup, classify, budget, gapMs: 0, concurrency: 4 }, fetch };
}
const JSONH = { 'content-type': 'application/json' };
async function waitDone(call, session) {
  for (let i = 0; i < 200; i++) {
    const r = await call('GET', `${U}/${session}/rebuild`);
    if (r.body.progress.queued + r.body.progress.running === 0) return r.body;
    await new Promise((r2) => setTimeout(r2, 10));
  }
  throw new Error('rebuild did not finish');
}

test('compareDrafts + recipeAsText + DomainGate', async () => {
  const orig = parseCrumb(JSON.parse(crumb('Tomato Soup', { duration: 10, cookingDuration: 30 }))).recipe;
  const same = { title: 'Tomato Soup', servings: null, prep_min: 10, cook_min: 30, total_min: 40, ingredients: [1, 2, 3], steps: [1] };
  assert.deepEqual(compareDrafts(orig, same, 'json-ld').flags, []);
  assert.equal(compareDrafts(orig, same, 'json-ld').sane, true);
  const odd = compareDrafts(orig, { ...same, title: 'Pancakes', ingredients: new Array(12).fill(1) }, 'json-ld');
  assert.equal(odd.sane, false);
  assert.ok(odd.flags.some((f) => /ingredients 3 → 12/.test(f)));
  assert.ok(odd.flags.some((f) => /title/.test(f)));
  assert.equal(compareDrafts(orig, { ...same, steps: [] }, 'json-ld').sane, false, 'a rebuild with no steps is not sane');
  assert.equal(compareDrafts(orig, { ...same, ingredients: [1, 2, 3, 4, 5] }, 'claude-cleanup').sane, false, 'a cleanup may not add ingredients');
  assert.match(recipeAsText(orig), /Ingredients:\n- 2 cup flour/);

  let t = 0; const slept = [];
  const g = new DomainGate(3000, () => t, async (ms) => { slept.push(ms); t += ms; });
  const order = [];
  await Promise.all([g.run('a.com', async () => { order.push('a1'); }), g.run('a.com', async () => { order.push('a2'); }), g.run('b.com', async () => { order.push('b1'); })]);
  assert.deepEqual(order, ['a1', 'a2', 'b1'].sort((x, y) => order.indexOf(x) - order.indexOf(y)));
  assert.ok(order.indexOf('a1') < order.indexOf('a2'));
  assert.ok(slept.some((ms) => ms >= 2990), 'the second request to a site waits the gap');
});

test('rebuild: link → JSON-LD, card photo → vision, bare text → cleanup, dead link falls back; nothing replaced until accepted; cached', async () => {
  const f = fakes();
  const { kitchen, call, audit } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const photo = (await png()).toString('base64');
  const z = zip([
    ['a.crumb', crumb('Tomato Soup', { webLink: 'https://good.example/soup' })],
    ['b.crumb', crumb('Cake From A Card', { images: [photo] })],
    ['c.crumb', crumb('Plain Cake')],
    ['d.crumb', crumb('Dead Link Cake', { webLink: 'https://dead.example/x' })],
    ['e.crumb', crumb('Mix Up', { webLink: 'https://weird.example/y' })],
  ]);
  const up = await call('POST', U, z, OCT);
  const S = up.body.session;
  assert.equal(up.body.rebuild_available, true);
  const start = await call('POST', `${U}/${S}/rebuild`, {}, JSONH);
  assert.equal(start.body.queued, 5);
  const prog = await waitDone(call, S);
  assert.deepEqual(prog.progress, { total: 5, done: 5, failed: 0, running: 0, queued: 0 });
  const by = Object.fromEntries(prog.items.map((i, n) => [n, i]));
  assert.deepEqual(prog.items.map((i) => i.via), ['json-ld', 'claude-vision', 'claude-cleanup', 'claude-cleanup', 'json-ld']);
  assert.deepEqual(f.calls.llm, ['image']);
  assert.equal(f.calls.cleanup.length, 2);
  assert.match(f.calls.cleanup[0], /Mix evrything/, 'the cleanup sees the Crouton text');
  assert.deepEqual(prog.items.map((i) => i.sane), [true, true, true, true, false], 'the odd page (14 ingredients, other title) is not sane');
  assert.ok(prog.items[0].flags.some((x) => /ingredients 3 → 4/.test(x)));

  const item = await call('GET', `${U}/${S}/item/c1.crumb`);
  assert.equal(item.body.original.title, 'Tomato Soup');
  assert.equal(item.body.rebuilt.title, 'Tomato Soup Deluxe');
  assert.equal(item.body.rebuilt.ingredients.length, 4);
  assert.equal((await call('GET', `${U}/${S}/item/..%2Fx`)).status, 404);

  assert.equal(kitchen.listRecipes('devon').length, 0, 'rebuilding saves nothing');
  // Default commit imports the ORIGINALS; pick the rebuilt one for the first and "accept sane" for the rest.
  const done = await call('POST', `${U}/${S}/commit`, { choices: { 'c1.crumb': 'rebuilt' }, accept_sane: true }, JSONH);
  assert.equal(done.status, 200);
  assert.equal(done.body.imported, 5);
  assert.equal(done.body.rebuilt, 4, 'four sane ones rebuilt; the odd one stays original');
  const titles = kitchen.listRecipes('devon').map((r) => r.title).sort();
  // The vision and cleanup models answered "Card Cake" and "Plain Cake": the export's titles stay.
  assert.deepEqual(titles, ['Cake From A Card', 'Dead Link Cake', 'Mix Up', 'Plain Cake', 'Tomato Soup Deluxe'].sort());
  const soup = kitchen.getRecipe(done.body.ids[0], 'devon');
  assert.equal(soup.ingredients.length, 4);
  assert.equal(soup.source_url, 'https://good.example/soup');
  assert.ok(audit.some((a) => a.method.includes('rebuild')));

  // Re-uploading the same export is idempotent even though titles changed (the Crouton key is remembered).
  const up2 = await call('POST', U, z, OCT);
  assert.equal(up2.body.summary.new, 0);
  assert.equal(up2.body.summary.existing, 5);

  // Cache: a fresh session for the same files costs no fetch and no model call.
  const f2 = fakes();
  const g = await app({ rebuild: f2.rebuild, fetch: f2.fetch });
  const u3 = await g.call('POST', U, z, OCT);
  await g.call('POST', `${U}/${u3.body.session}/rebuild`, {}, JSONH);
  await waitDone(g.call, u3.body.session);
  const fetched = f2.calls.fetch.length;
  g.kitchen; // same db: ask again with force through the cache
  await g.call('POST', `${U}/${u3.body.session}/rebuild`, { force: true }, JSONH);
  const p2 = await waitDone(g.call, u3.body.session);
  assert.equal(f2.calls.fetch.length, fetched, 'cached: no second fetch');
  assert.ok(p2.items.every((i) => i.cached));
});

test('rebuild: budget exhausted fails LLM steps visibly, JSON-LD still works; no key explains itself; commit waits for a running rebuild', async () => {
  const f = fakes({ budget: () => false });
  const { call } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const z = zip([['a.crumb', crumb('Tomato Soup', { webLink: 'https://good.example/soup' })], ['c.crumb', crumb('Plain Cake')]]);
  const S = (await call('POST', U, z, OCT)).body.session;
  await call('POST', `${U}/${S}/rebuild`, {}, JSONH);
  const prog = await waitDone(call, S);
  assert.deepEqual(prog.items.map((i) => i.state), ['done', 'failed']);
  assert.match(prog.items[1].error, /budget/);
  assert.equal(f.calls.llm.length + f.calls.cleanup.length, 0, 'no model call over budget');
  const bad = await call('POST', `${U}/${S}/commit`, { choices: { 'c2.crumb': 'rebuilt' } }, JSONH);
  assert.equal(bad.body.imported, 1);
  assert.deepEqual(bad.body.failed.map((x) => x.reason), ['There is no rebuilt version of this recipe.']);

  const none = await app({ rebuild: { llm: null, cleanup: null, budget: () => true, gapMs: 0 }, fetch: f.fetch });
  const S2 = (await none.call('POST', U, z, OCT)).body.session;
  await none.call('POST', `${U}/${S2}/rebuild`, {}, JSONH);
  const p3 = await waitDone(none.call, S2);
  assert.match(p3.items[1].error, /ANTHROPIC_API_KEY/);

  const off = await app({});
  const S3 = (await off.call('POST', U, z, OCT)).body.session;
  assert.equal((await off.call('POST', `${U}/${S3}/rebuild`, {}, JSONH)).status, 503);
});


test('imageKindOf: confident answers pass; low confidence or junk is an unsure dish photo', () => {
  assert.deepEqual(imageKindOf({ type: 'recipe_text', confidence: 0.9 }), { type: 'recipe_text', confidence: 0.9, unsure: false, note: 'A photo of the recipe itself.' });
  assert.equal(imageKindOf({ type: 'dish_photo', confidence: 0.99 }).type, 'dish_photo');
  const low = imageKindOf({ type: 'recipe_text', confidence: 0.5 });
  assert.equal(low.type, 'dish_photo'); assert.equal(low.unsure, true); assert.match(low.note, /Not sure/);
  for (const junk of [null, 'x', {}, { type: 'menu', confidence: 1 }, { type: 'recipe_text' }]) {
    const k = imageKindOf(junk);
    assert.equal(k.type, 'dish_photo'); assert.equal(k.unsure, true);
  }
});

test('rebuild: a dish photo is never a text source; unsure counts as a dish photo; recipe-text picture is not the recipe photo; classification cached', async () => {
  const f = fakes();
  const { kitchen, call } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const photo = (await png()).toString('base64');
  const z = zip([['b.crumb', crumb('Cake', { images: [photo] })]]);
  const run = async (answer, force) => {
    f.answer.v = answer;
    const S = (await call('POST', U, z, OCT)).body.session;
    await call('POST', `${U}/${S}/rebuild`, { force }, JSONH);
    const p = await waitDone(call, S);
    return { S, p, item: (await call('GET', `${U}/${S}/item/c1.crumb`)).body };
  };
  const dish = await run({ type: 'dish_photo', confidence: 0.95 }, true);
  assert.equal(dish.p.items[0].via, 'claude-cleanup');
  assert.equal(dish.p.items[0].image.type, 'dish_photo');
  assert.deepEqual(f.calls.llm, [], 'no vision call for a dish photo');
  assert.equal(f.calls.classify, 1);

  const again = await run({ type: 'recipe_text', confidence: 0.95 }, true);
  assert.equal(f.calls.classify, 1, 'classification is cached by the picture');
  assert.equal(again.p.items[0].image.type, 'dish_photo');

  // A different picture (new bytes) is classified afresh: unsure → dish photo, with a note.
  const other = (await png(7)).toString('base64');
  const z2 = zip([['b.crumb', crumb('Cake 2', { images: [other] })]]);
  f.answer.v = { type: 'recipe_text', confidence: 0.4 };
  const S2 = (await call('POST', U, z2, OCT)).body.session;
  await call('POST', `${U}/${S2}/rebuild`, {}, JSONH);
  const p2 = await waitDone(call, S2);
  assert.equal(p2.items[0].image.unsure, true);
  assert.match(p2.items[0].image.note, /dish photo/);
  assert.equal(p2.items[0].via, 'claude-cleanup');

  // Recipe-text picture (a third picture) → vision, and it is not saved as the recipe's photo.
  const third = (await png(11)).toString('base64');
  const z3 = zip([['b.crumb', crumb('Card', { images: [third] })]]);
  f.answer.v = { type: 'recipe_text', confidence: 0.9 };
  const S3 = (await call('POST', U, z3, OCT)).body.session;
  await call('POST', `${U}/${S3}/rebuild`, {}, JSONH);
  const p3 = await waitDone(call, S3);
  assert.equal(p3.items[0].via, 'claude-vision');
  assert.equal(p3.items[0].image.type, 'recipe_text');
  const done = await call('POST', `${U}/${S3}/commit`, { choices: { 'c1.crumb': 'rebuilt' } }, JSONH);
  assert.equal(done.body.imported, 1);
  const r = kitchen.getRecipe(done.body.ids[0], 'devon');
  assert.ok(!r.image_url, 'the recipe-text picture is not the recipe photo');
});

/* ------------------------------------- recipes with no text, read from the photo */

const bare = (name, photo, extra = {}) => JSON.stringify({ name, uuid: name, images: photo ? [photo] : [], ingredients: [], steps: [], ...extra });
const noSteps = (name, photo) => crumb(name, { images: [photo], steps: [] });

test('parseCrumb: no text is allowed when there is a picture; without one it still fails', async () => {
  const photo = (await png()).toString('base64');
  const c = parseCrumb(JSON.parse(bare('Butter Chicken', photo)));
  assert.deepEqual(c.missing, ['ingredients', 'steps']);
  assert.ok(c.warnings.includes('No text in the export; will read from the photo.'));
  assert.equal(c.photo_b64, photo);
  assert.deepEqual(parseCrumb(JSON.parse(noSteps('Half', photo))).missing, ['steps']);
  assert.deepEqual(parseCrumb(JSON.parse(crumb('Whole'))).missing, []);
  assert.throws(() => parseCrumb(JSON.parse(bare('Nothing', null))), /empty.*no picture/);
});

test('crouton: no-text recipe + recipe-text photo is read at import, keeps the photo, stays idempotent', async () => {
  const f = fakes();
  const { kitchen, call } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const photo = (await png(3)).toString('base64');
  const z = zip([['b.crumb', bare('Butter Chicken', photo)], ['w.crumb', crumb('Whole Cake')]]);
  const up = await call('POST', U, z, OCT);
  assert.equal(up.body.summary.failed, 0, 'not refused');
  assert.equal(up.body.summary.from_photo, 1);
  assert.deepEqual(up.body.items.map((i) => i.photo_fill), [['ingredients', 'steps'], []]);
  const done = await call('POST', `${U}/${up.body.session}/commit`, {}, JSONH);
  assert.equal(done.body.imported, 2);
  assert.deepEqual(done.body.failed, []);
  assert.deepEqual(f.calls.llm, ['image']);
  const r = kitchen.listRecipes('devon').find((x) => x.title === 'Butter Chicken');
  const full = kitchen.getRecipe(r.id, 'devon');
  assert.equal(full.title, 'Butter Chicken', 'the export title is kept');
  assert.equal(full.ingredients.length, 3);
  assert.equal(full.steps.length, 2);
  assert.ok(full.photo && existsSync(join(kitchen.photosDir, full.photo)), 'the photo stays as the picture');
  assert.ok(!full.tags.includes('needs recipe'));
  assert.ok(done.body.warnings.some((w) => /read from the photo/.test(w)));
  const again = await call('POST', U, z, OCT);
  assert.equal(again.body.summary.new, 0);
  assert.equal(again.body.summary.existing, 2);
});

test('crouton: a dish photo with no text is imported flagged "needs a recipe", not refused', async () => {
  const f = fakes();
  f.answer.v = { type: 'dish_photo', confidence: 0.97 };
  const { kitchen, call } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const photo = (await png(4)).toString('base64');
  const up = await call('POST', U, zip([['b.crumb', bare('Butter Chicken', photo)]]), OCT);
  const done = await call('POST', `${U}/${up.body.session}/commit`, {}, JSONH);
  assert.equal(done.body.imported, 1);
  assert.deepEqual(f.calls.llm, [], 'no vision call for a dish photo');
  const r = kitchen.getRecipe(done.body.ids[0], 'devon');
  assert.ok(r.tags.includes('needs recipe'));
  assert.match(r.notes, /^Needs a recipe: .*dish/);
  assert.ok(r.photo);
  assert.equal(r.ingredients.length + r.steps.length, 0);
  // Retry on a dish photo says why and stays flagged.
  const retry = await call('POST', `/api/v1/kitchen/recipes/${r.id}/read-photo`, {}, JSONH);
  assert.equal(retry.body.state, 'dish');
  assert.ok(retry.body.recipe.tags.includes('needs recipe'));
});

test('crouton: vision failure keeps a draft with the reason; Retry fills it and clears the flag; no key says so', async () => {
  const f = fakes();
  let fail = true;
  const llm = async (i) => { if (fail) throw new Error('vision is down'); return f.rebuild.llm(i); };
  const { kitchen, call } = await app({ rebuild: { ...f.rebuild, llm }, fetch: f.fetch });
  const photo = (await png(5)).toString('base64');
  const up = await call('POST', U, zip([['b.crumb', bare('Butter Chicken', photo, { notes: 'Mum\'s' })]]), OCT);
  const done = await call('POST', `${U}/${up.body.session}/commit`, {}, JSONH);
  assert.equal(done.body.imported, 1);
  const id = done.body.ids[0];
  let r = kitchen.getRecipe(id, 'devon');
  assert.ok(r.tags.includes('needs recipe'));
  assert.match(r.notes, /^Needs a recipe: .*vision is down/);
  assert.match(r.notes, /Mum's/);
  assert.ok(r.photo);
  fail = false;
  const retry = await call('POST', `/api/v1/kitchen/recipes/${id}/read-photo`, {}, JSONH);
  assert.equal(retry.body.state, 'filled');
  r = kitchen.getRecipe(id, 'devon');
  assert.equal(r.ingredients.length, 3);
  assert.equal(r.steps.length, 2);
  assert.ok(!r.tags.includes('needs recipe'));
  assert.equal(r.notes, "Mum's");
  assert.ok(r.photo, 'the photo is kept');
  assert.equal((await call('POST', `/api/v1/kitchen/recipes/${id}/read-photo`, {}, JSONH)).status, 400, 'nothing missing any more');

  const none = await app({ fetch: f.fetch });
  const u2 = await none.call('POST', U, zip([['b.crumb', bare('Butter Chicken', photo)]]), OCT);
  const d2 = await none.call('POST', `${U}/${u2.body.session}/commit`, {}, JSONH);
  assert.equal(d2.body.imported, 1);
  assert.match(none.kitchen.getRecipe(d2.body.ids[0], 'devon').notes, /not set up/);
});

test('crouton: a recipe with no steps is filled from the photo (only the missing part) and compared like Rebuild', async () => {
  const f = fakes();
  const { kitchen, call } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const photo = (await png(6)).toString('base64');
  const z = zip([['n.crumb', noSteps('Half Recipe', photo)]]);
  const up = await call('POST', U, z, OCT);
  assert.deepEqual(up.body.items[0].photo_fill, ['steps']);
  await call('POST', `${U}/${up.body.session}/rebuild`, {}, JSONH);
  const p = await waitDone(call, up.body.session);
  assert.equal(p.items[0].via, 'claude-vision');
  assert.deepEqual(p.items[0].filled, ['steps']);
  const item = await call('GET', `${U}/${up.body.session}/item/c1.crumb`);
  assert.deepEqual(item.body.filled, ['steps']);
  assert.deepEqual(item.body.original.steps, []);
  assert.equal(item.body.rebuilt.steps.length, 2);
  assert.deepEqual(item.body.rebuilt.ingredients.map((i) => i.name), ['flour', 'sugr', 'eggs'], 'existing text is never overwritten (the fake read says "1 cup flour"...)');
  assert.ok(item.body.rebuilt.ingredients.every((i, n) => i.raw === item.body.original.ingredients[n].raw));
  const done = await call('POST', `${U}/${up.body.session}/commit`, { accept_sane: true }, JSONH);
  assert.equal(done.body.rebuilt, 1);
  const r = kitchen.getRecipe(done.body.ids[0], 'devon');
  assert.equal(r.steps.length, 2);
  assert.deepEqual(r.ingredients.map((i) => i.name), ['flour', 'sugr', 'eggs']);
  assert.ok(r.photo);
  assert.ok(!r.tags.includes('needs recipe'));

  // Picking the original keeps it as exported, flagged (no silent loss).
  const up2 = await call('POST', U, zip([['n.crumb', noSteps('Half Two', photo)]]), OCT);
  const d2 = await call('POST', `${U}/${up2.body.session}/commit`, { choices: { 'c1.crumb': 'original' } }, JSONH);
  const r2 = kitchen.getRecipe(d2.body.ids[0], 'devon');
  assert.equal(r2.steps.length, 0);
  assert.ok(r2.tags.includes('needs recipe'));
});

test('rebuild: a no-text recipe whose picture is a dish fails visibly (nothing invented)', async () => {
  const f = fakes();
  f.answer.v = { type: 'dish_photo', confidence: 0.9 };
  const { call } = await app({ rebuild: f.rebuild, fetch: f.fetch });
  const photo = (await png(8)).toString('base64');
  const up = await call('POST', U, zip([['b.crumb', bare('Dish Only', photo)]]), OCT);
  await call('POST', `${U}/${up.body.session}/rebuild`, {}, JSONH);
  const p = await waitDone(call, up.body.session);
  assert.equal(p.items[0].state, 'failed');
  assert.match(p.items[0].error, /nothing to tidy/);
  assert.deepEqual(f.calls.cleanup, []);
});


/* ----------------------------------------------- same title, no link */

test('croutonKey: no link → title + content; a link → title + link only', () => {
  const a = parseCrumb(JSON.parse(crumb('Pancakes')));
  const b = parseCrumb(JSON.parse(crumb('Pancakes', { steps: [{ order: 0, step: 'Whisk and fry.' }] })));
  const a2 = parseCrumb(JSON.parse(crumb(' PANCAKES ', { uuid: 'other' })));
  assert.notEqual(croutonKey(a), croutonKey(b), 'same title, other steps: two recipes');
  assert.equal(croutonKey(a), croutonKey(a2), 'the same recipe again (case, spacing, uuid aside) is one');
  assert.ok(croutonKey(a).startsWith(dedupeKey('Pancakes', null)));
  const l1 = parseCrumb(JSON.parse(crumb('Pancakes', { webLink: 'https://x.example/p' })));
  const l2 = parseCrumb(JSON.parse(crumb('Pancakes', { webLink: 'https://x.example/p', steps: [{ order: 0, step: 'Other.' }] })));
  assert.equal(croutonKey(l1), croutonKey(l2), 'with a link the content does not matter (the page is the recipe)');
  assert.equal(croutonKey(l1), dedupeKey('Pancakes', 'https://x.example/p'));
  // A stored recipe hashes like the crumb it came from.
  assert.equal(contentHash({ ingredients: a.recipe.ingredients.map((i) => ({ raw: ` ${i.raw.toUpperCase()} ` })), steps: a.recipe.steps }), contentHash(a.recipe));
  // No text: the picture tells them apart.
  assert.notEqual(contentHash({ ingredients: [], steps: [] }, 'AAAA'), contentHash({ ingredients: [], steps: [] }, 'BBBB'));
});

test('knownRecipes: content keys are exact; old title-only recipes are one slot each', () => {
  const k = knownRecipes(
    [{ id: 1, title: 'Toast', source_url: null, hash: 'h1' }, { id: 2, title: 'Soup', source_url: 'https://s.example/', hash: null }, { id: 3, title: 'Toast', source_url: null, hash: 'h3' }, { id: 4, title: 'Toast (rebuilt)', source_url: null, hash: 'h4' }],
    [{ key: 'toast\n#h3', recipe_id: 3 }, { key: 'toast\n', recipe_id: 4 }],
  );
  assert.ok(k.keys.has('toast\n#h3'));
  assert.ok(k.keys.has(dedupeKey('Soup', 'https://s.example/')));
  // id 3 has a content key (no slot); id 4 is an old mark under the export's title; id 1 is by hand.
  assert.deepEqual(k.slots.get('toast\n').map((x) => x.id).sort(), [1, 4]);
  assert.equal(k.slots.get('toast (rebuilt)\n'), undefined, 'a rebuilt recipe counts once, under the export title');
});

const toastCrumb = (step, extra = {}) => crumb('Toast', { steps: [{ order: 0, step }], ...extra });

test('crouton routes: same title, no link, different content → both imported; re-import adds nothing', async () => {
  const { kitchen, call } = await app();
  const z = () => zip([['a.crumb', toastCrumb('Toast it.')], ['b.crumb', toastCrumb('Toast it twice, then butter.')], ['c.crumb', toastCrumb('toast   IT.')]]);
  const up = await call('POST', U, z(), OCT);
  assert.deepEqual(up.body.items.map((i) => i.status), ['new', 'new', 'duplicate']);
  const done = await call('POST', `${U}/${up.body.session}/commit`, {}, JSONH);
  assert.equal(done.body.imported, 2);
  assert.equal(done.body.duplicate, 1);
  assert.deepEqual(kitchen.listRecipes('devon').map((r) => r.title), ['Toast', 'Toast']);
  const up2 = await call('POST', U, z(), OCT);
  assert.deepEqual(up2.body.items.map((i) => i.status), ['existing', 'existing', 'existing']);
  const done2 = await call('POST', `${U}/${up2.body.session}/commit`, {}, JSONH);
  assert.equal(done2.body.imported, 0);
  assert.equal(kitchen.listRecipes('devon').length, 2);
});

test('crouton routes: an import made with the old title-only key stays idempotent and lets the dropped twin in', async () => {
  const { kitchen, call } = await app();
  // As the old code left it: the first "Toast" imported (then rebuilt, so its text differs), marked by title only;
  // the second "Toast" was dropped as "repeated".
  const id = kitchen.createRecipe({ title: 'Toast (tidied)', ingredients: ['2 cups flour'], steps: ['Toast the bread well.'] }, 'devon');
  kitchen.markCrouton(dedupeKey('Toast', null), id);
  const z = () => zip([['a.crumb', toastCrumb('Toast it.')], ['b.crumb', toastCrumb('Toast it twice, then butter.')]]);
  const up = await call('POST', U, z(), OCT);
  assert.deepEqual(up.body.items.map((i) => i.status), ['existing', 'new'], 'the first is the one already in; its twin is new');
  await call('POST', `${U}/${up.body.session}/commit`, {}, JSONH);
  assert.equal(kitchen.listRecipes('devon').length, 2);
  const up2 = await call('POST', U, z(), OCT);
  assert.deepEqual(up2.body.items.map((i) => i.status), ['existing', 'existing']);
  assert.equal(kitchen.listRecipes('devon').length, 2);

  // The same content wins over file order: an old import of the SECOND twin claims the second.
  const b = await app();
  const id2 = b.kitchen.createRecipe(parseCrumb(JSON.parse(toastCrumb('Toast it twice, then butter.'))).recipe, 'devon');
  b.kitchen.markCrouton(dedupeKey('Toast', null), id2);
  const up3 = await b.call('POST', U, z(), OCT);
  assert.deepEqual(up3.body.items.map((i) => i.status), ['new', 'existing']);
});

/* ------------------------------------- rebuild never invents title/time */

test('keepExportFacts / mergeMissing: the export title, times and servings win; a photo fills only what has none', () => {
  const withTimes = parseCrumb(JSON.parse(crumb('Card Cake', { duration: 10, cookingDuration: 30, serves: 4 }))).recipe;
  const bare = parseCrumb(JSON.parse(crumb('Card Cake'))).recipe;
  const read = { ...model({ title: 'Grandma’s Famous Chocolate Cake', servings: 12, prep_min: null, cook_min: 45, total_min: 60 }), ingredients: [], steps: [], source_url: null, source_type: 'photo', image_url: null };
  const k = keepExportFacts(withTimes, read);
  assert.deepEqual([k.title, k.servings, k.prep_min, k.cook_min, k.total_min], ['Card Cake', 4, 10, 30, 40]);
  const f = keepExportFacts(bare, read);
  assert.deepEqual([f.title, f.servings, f.prep_min, f.cook_min, f.total_min], ['Card Cake', 12, null, 45, 60], 'filled only where the export has none');
  // Times are one set: a read cook time never sits beside the export's prep time.
  const prepOnly = parseCrumb(JSON.parse(crumb('Card Cake', { duration: 15 }))).recipe;
  const p = keepExportFacts(prepOnly, read);
  assert.deepEqual([p.prep_min, p.cook_min, p.total_min], [15, null, 15]);
  const m = mergeMissing({ ...withTimes, steps: [] }, { ...read, steps: [{ text: 'Bake.', grp: null }] });
  assert.deepEqual(m.filled, ['steps']);
  assert.deepEqual([m.draft.title, m.draft.cook_min, m.draft.servings], ['Card Cake', 30, 4]);
});

test('rebuildOne: vision and cleanup keep the export title and never add a time it does not have', async () => {
  const photo = (await png()).toString('base64');
  const deps = (llmOut, cleanupOut) => ({
    llm: async () => model(llmOut), cleanup: async () => model(cleanupOut),
    classify: async () => ({ type: 'recipe_text', confidence: 0.95 }), budget: () => true, gate: new DomainGate(0),
  });
  const ing = lines('2 cups flour', '1 cup sugar', '2 eggs'), st = lines('Mix.', 'Bake.');
  // Vision with nothing missing: the photo's lines, the export's title and times.
  const card = parseCrumb(JSON.parse(crumb('Cake From A Card', { images: [photo], duration: 10, cookingDuration: 30 })));
  const v = await rebuildOne(card, deps({ title: 'Invented Title', cook_min: 99, servings: 8, ingredients: ing, steps: st }, {}));
  assert.equal(v.via, 'claude-vision');
  assert.deepEqual([v.draft.title, v.draft.prep_min, v.draft.cook_min, v.draft.total_min, v.draft.servings], ['Cake From A Card', 10, 30, 40, 8]);
  assert.equal(v.draft.ingredients.length, 3);
  assert.deepEqual(compareDrafts(card.recipe, v.draft, v.via).flags.filter((x) => /title|time/.test(x)), []);
  // Cleanup: the export text is the only source, so a time or servings the model adds is dropped.
  const plain = parseCrumb(JSON.parse(crumb('Plain Cake')));
  const c = await rebuildOne(plain, deps({}, { title: 'Plain Vanilla Cake', cook_min: 35, total_min: 50, servings: 6, ingredients: ing, steps: st }));
  assert.equal(c.via, 'claude-cleanup');
  assert.deepEqual([c.draft.title, c.draft.prep_min, c.draft.cook_min, c.draft.total_min, c.draft.servings], ['Plain Cake', null, null, null, null]);
});
