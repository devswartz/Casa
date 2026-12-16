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
import { parseCrumb, dedupeKey, extractCrumbs, CrumbError } from '../dist/kitchen-crouton.js';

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
const png = () => sharp({ create: { width: 20, height: 12, channels: 3, background: '#c33' } }).png().toBuffer();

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

async function app({ closed = false } = {}) {
  const dir = tmpDir('casa-kitchen-');
  const kitchen = new Kitchen({ dataDir: dir });
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => {
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  registerKitchenRoutes(f, { kitchen, audit: { log: (e) => audit.push(e) }, surfaceAllowed: () => !closed, llm: () => null, alexa: null });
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
  // soup new; Toast and again-toast = existing + a second copy of the same key; empty and broken fail.
  assert.deepEqual(up.body.summary, { recipes: 3, new: 1, existing: 2, duplicate: 0, failed: 2, with_photo: 1 });
  assert.deepEqual(up.body.items.map((i) => [i.title, i.status]), [['Tomato Soup', 'new'], ['Toast', 'existing'], ['TOAST', 'existing'], ['empty.crumb', 'failed'], ['broken.crumb', 'failed']]);
  assert.equal(kitchen.listRecipes('devon').length, 1, 'preview imports nothing');

  const again = await call('GET', `${U}/${up.body.session}`);
  assert.deepEqual(again.body.summary, up.body.summary);

  const done = await call('POST', `${U}/${up.body.session}/commit`, {}, { 'content-type': 'application/json' });
  assert.equal(done.status, 200);
  assert.equal(done.body.imported, 1);
  assert.equal(done.body.existing, 2);
  assert.deepEqual(done.body.failed.map((x) => x.title).sort(), ['broken.crumb', 'empty.crumb']);
  const list = kitchen.listRecipes('devon');
  assert.equal(list.length, 2);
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
  assert.equal(kitchen.listRecipes('devon').length, 2);
});

test('crouton routes: single .crumb files add to one session; duplicates inside an upload are flagged', async () => {
  const { kitchen, call } = await app();
  const a = await call('POST', `${U}?name=toast.crumb`, fx('toast.crumb'), OCT);
  assert.equal(a.body.files, 1);
  const b = await call('POST', `${U}?session=${a.body.session}&name=toast-again.crumb`, fx('toast-again.crumb'), OCT);
  assert.equal(b.body.files, 2);
  assert.deepEqual(b.body.summary, { recipes: 2, new: 1, existing: 0, duplicate: 1, failed: 0, with_photo: 0 });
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
