/*
 * The Library (src/library.ts, src/library-routes.ts, src/library-convert.ts,
 * web/assets/library-*.js, scripts/casa-save; docs/library.md).
 *
 * Asserted: storage by content hash; revisions stack by project+title or
 * `replaces`; validation and the size cap; delete + blob GC; share tokens,
 * expiry and revoke; admin-only API (404 for anyone else); the public /s/
 * route shows ONE revision and nothing else, with safe headers and a rate
 * limit; STEP -> GLB conversion of a real fixture (and a visible failure);
 * DXF -> SVG; the UI helpers; casa-save; the vendored 3D bundle.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import Fastify from 'fastify';

const { Library, LIMITS, classify, normTags, childConverter, thumbSource } = await import('../dist/library.js');
const { parseStl, parseObj, parseGlb, meshesToGlb, rasterize } = await import('../dist/library-convert.js');
const { registerLibraryRoutes, contentDisposition, rateLimiter, sharePageHtml } = await import('../dist/library-routes.js');
const UI = await import('../web/assets/library-viewer.js');
const { parseLibraryRoute, itemHtml, usageHtml } = await import('../web/assets/library-view.js');

const STEP = readFileSync(new URL('./fixtures/library/rounded-cube.step', import.meta.url));
const DXF = ['0', 'SECTION', '2', 'ENTITIES', '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '10', '21', '5', '0', 'ENDSEC', '0', 'EOF'].join('\n');
const STL = 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n';

function make(opts = {}) {
  const data = mkdtempSync(join(tmpdir(), 'lib-'));
  let t = 1_800_000_000_000;
  const clock = { now: () => t, add: (ms) => { t += ms; } };
  const calls = [];
  const convert = opts.convert ?? (async (input, output, format) => { calls.push(format); writeFileSync(output, 'glTF-fake'); });
  const free = { n: 100 * 1024 ** 3 };   // a roomy disk unless a test says otherwise
  const logs = [];
  const lib = new Library({ dataDir: data, now: clock.now, convert, thumbnail: opts.thumbnail, log: (m) => logs.push(m), caps: opts.caps, freeBytes: async () => free.n });
  return { lib, data, clock, calls, free, logs };
}
const body = (s) => Readable.from([Buffer.from(s)]);

test('classify: categories and viewers by extension', () => {
  assert.deepEqual([classify('a.STEP').category, classify('a.STEP').view, classify('a.STEP').convert], ['cad', 'cad', 'step']);
  assert.equal(classify('b.stl').view, 'model');
  assert.equal(classify('c.dxf').view, 'dxf');
  assert.equal(classify('c.dxf').category, 'drawing');
  assert.equal(classify('d.svg').view, 'svg');
  assert.equal(classify('e.jpeg').category, 'image');
  assert.equal(classify('f.pdf').view, 'pdf');
  assert.deepEqual([classify('g.docx').category, classify('g.docx').view], ['other', 'office']);
  assert.equal(classify('noext').category, 'other');
});

test('tags: normalised, validated, capped', () => {
  assert.deepEqual(normTags(['#3D Print', 'shelf', 'shelf', '']), ['3d-print', 'shelf']);
  assert.deepEqual(normTags('a,b'), ['a', 'b']);
  assert.throws(() => normTags(['<x>']), /not valid/);
  assert.throws(() => normTags(Array.from({ length: 21 }, (_, i) => `t${i}`)), /at most/);
});

test('save: stored once by content hash, metadata recorded', async () => {
  const { lib } = make();
  const r = await lib.save(body(STL), { filename: 'part.stl', project: 'Garage', title: 'Bracket', note: 'why: v1', tags: ['print'], saved_by: 'manager x' });
  assert.equal(r.created, true);
  assert.equal(r.rev.n, 1);
  assert.equal(r.rev.size, STL.length);
  assert.equal(r.rev.sha256, createHash('sha256').update(STL).digest('hex'));
  assert.equal(readFileSync(lib.blobPath(r.rev.sha256), 'utf8'), STL);
  assert.deepEqual([r.rev.category, r.rev.view, r.rev.saved_by, r.rev.note], ['cad', 'model', 'manager x', 'why: v1']);
  assert.deepEqual(r.item.head.tags, ['print']);
  const again = await lib.save(body(STL), { filename: 'copy.stl', project: 'Other', title: 'Same bytes' });
  assert.equal(again.rev.sha256, r.rev.sha256, 'same bytes, same blob');
  assert.equal(lib.list().length, 2);
});

test('revisions: same project+title (any case) or replaces stacks; tags carry over; history kept', async () => {
  const { lib, clock } = make();
  const a = await lib.save(body('one'), { filename: 'a.pdf', project: 'Shed', title: 'Plan', tags: ['roof'], note: 'first' });
  clock.add(1000);
  const b = await lib.save(body('two'), { filename: 'a2.pdf', project: 'shed', title: 'PLAN', note: 'second' });
  assert.equal(b.created, false);
  assert.equal(b.item.id, a.item.id);
  assert.equal(b.rev.n, 2);
  assert.deepEqual(b.rev.tags, ['roof'], 'tags inherited when none given');
  const c = await lib.save(body('three'), { filename: 'x.pdf', project: 'Anything', title: 'Renamed', replaces: a.item.id });
  assert.equal(c.item.id, a.item.id);
  assert.equal(c.rev.n, 3);
  assert.equal(c.item.title, 'Renamed');
  const d = lib.detail(a.item.id);
  assert.deepEqual(d.revs.map((r) => r.n), [3, 2, 1]);
  assert.deepEqual(d.revs.map((r) => r.note), ['', 'second', 'first']);
  const other = await lib.save(body('four'), { filename: 'y.pdf', project: 'Shed', title: 'Different' });
  assert.equal(other.created, true);
  await assert.rejects(() => lib.save(body('x'), { filename: 'z.pdf', project: 'P', replaces: 'feedfeedfeedfeed' }), (e) => e.status === 404);
});

test('save: validation and the size cap, with nothing left behind', async () => {
  const { lib, data } = make();
  await assert.rejects(() => lib.save(body('x'), { filename: 'a.pdf' }), (e) => e.status === 400 && /project/.test(e.message));
  await assert.rejects(() => lib.save(body('x'), { project: 'p' }), (e) => e.status === 400 && /filename/.test(e.message));
  await assert.rejects(() => lib.save(body(''), { filename: 'a.pdf', project: 'p' }), (e) => e.status === 400 && /empty/.test(e.message));
  await assert.rejects(() => lib.save(body('x'), { filename: 'a.pdf', project: 'p', title: 'x'.repeat(201) }), (e) => e.status === 400);
  const keep = LIMITS.uploadBytes;
  LIMITS.uploadBytes = 10;
  try {
    await assert.rejects(() => lib.save(Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), { filename: 'a.pdf', project: 'p' }), (e) => e.status === 413 && /limit for one file/.test(e.message));
  } finally { LIMITS.uploadBytes = keep; }
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(join(data, 'library/tmp')), [], 'no partial upload left');
  assert.equal(lib.list().length, 0);
  const odd = await lib.save(body('x'), { filename: '../../etc/passwd.pdf', project: 'p' });
  assert.ok(!odd.rev.filename.includes('/'), 'a path in the filename is flattened');
});

test('delete: a revision, then the item; unreferenced files are removed, shared bytes kept', async () => {
  const { lib } = make();
  const a = await lib.save(body('v1'), { filename: 'a.png', project: 'P', title: 'T' });
  const b = await lib.save(body('v2'), { filename: 'a.png', project: 'P', title: 'T' });
  const keep = await lib.save(body('v1'), { filename: 'k.png', project: 'Q', title: 'Keep' });
  const s = lib.share(a.item.id, { rev: a.rev.id });
  assert.deepEqual(await lib.remove(a.item.id, b.rev.id), { deleted: 'revision' });
  assert.equal(existsSync(lib.blobPath(b.rev.sha256)), false);
  assert.equal(lib.item(a.item.id).head.n, 1);
  assert.deepEqual(await lib.remove(a.item.id), { deleted: 'item' });
  assert.equal(lib.item(a.item.id), null);
  assert.equal(existsSync(lib.blobPath(keep.rev.sha256)), true, 'still used by another item');
  assert.equal(lib.openShare(s.token), null, 'a deleted item\'s link is dead');
  await assert.rejects(() => lib.remove(a.item.id), (e) => e.status === 404);
});

test('share: unguessable token, pinned revision, expiry and revoke', async () => {
  const { lib, clock } = make();
  const a = await lib.save(body('v1'), { filename: 'a.pdf', project: 'P', title: 'T' });
  const forever = lib.share(a.item.id);
  assert.match(forever.token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(forever.expires_at, null);
  const week = lib.share(a.item.id, { days: 7 });
  assert.equal(week.expires_at, clock.now() + 7 * 86_400_000);
  assert.throws(() => lib.share(a.item.id, { days: 3 }), (e) => e.status === 400);
  assert.notEqual(forever.token, week.token);
  await lib.save(body('v2'), { filename: 'a.pdf', project: 'P', title: 'T' });
  assert.equal(lib.openShare(forever.token).rev.n, 1, 'a link keeps showing the revision it was made for');
  assert.equal(lib.item(a.item.id).shared, 2);
  clock.add(7 * 86_400_000);
  assert.equal(lib.openShare(week.token), null, 'expired');
  assert.ok(lib.openShare(forever.token));
  lib.revoke(forever.token);
  assert.equal(lib.openShare(forever.token), null, 'revoked');
  assert.equal(lib.item(a.item.id).shared, 0);
  assert.equal(lib.openShare('x'), null);
  assert.equal(lib.openShare(`${forever.token}/../x`), null);
  assert.throws(() => lib.revoke('nope'), (e) => e.status === 404);
  lib.openShare(lib.share(a.item.id).token, true);
  assert.equal(lib.detail(a.item.id).shares[0].views, 1, 'page views are counted');
});

test('conversion: real STEP fixture -> GLB in a child process; failures are recorded and visible', async () => {
  const { lib } = make({ convert: childConverter });
  const ok = await lib.save(Readable.from([STEP]), { filename: 'rounded-cube.step', project: 'P', title: 'Cube' });
  assert.equal(ok.rev.derived.status, 'ok', JSON.stringify(ok.rev.derived));
  const glb = readFileSync(lib.derivedPath(ok.rev.sha256, 'glb'));
  assert.equal(glb.toString('latin1', 0, 4), 'glTF');
  assert.equal(glb.readUInt32LE(8), glb.length);
  const json = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  assert.ok(json.meshes.length >= 1 && json.accessors[0].count > 8);
  const bad = await lib.save(body('ISO-10303-21;\nnot really\n'), { filename: 'broken.stp', project: 'P', title: 'Broken' });
  assert.equal(bad.rev.derived.status, 'failed');
  assert.match(bad.rev.derived.error, /could not read|no solid/i);
  assert.equal(existsSync(lib.derivedPath(bad.rev.sha256, 'glb')), false);
});

test('conversion: cached by content, retried on demand; DXF becomes a safe SVG', async () => {
  let fail = true;
  const { lib, calls } = make({ convert: async (i, o, f) => { calls.push(f); if (fail) throw new Error('boom'); writeFileSync(o, 'glTF'); } });
  const a = await lib.save(body('solid'), { filename: 'a.igs', project: 'P', title: 'A' });
  assert.deepEqual([a.rev.derived.status, a.rev.derived.error, calls], ['failed', 'boom', ['iges']]);
  await lib.save(body('solid'), { filename: 'a.igs', project: 'P', title: 'A' });
  assert.equal(calls.length, 1, 'same bytes: not converted twice');
  fail = false;
  assert.equal((await lib.reconvert(a.item.id)).derived.status, 'ok');
  const d = await lib.save(body(DXF), { filename: 'plan.dxf', project: 'P', title: 'Plan' });
  assert.equal(d.rev.derived.status, 'ok');
  assert.match(readFileSync(lib.derivedPath(d.rev.sha256, 'svg'), 'utf8'), /^<svg[^>]+xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  const e = await lib.save(body('0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n'), { filename: 'empty.dxf', project: 'P', title: 'Empty' });
  assert.equal(e.rev.derived.status, 'failed');
  assert.match(e.rev.derived.error, /no drawable/);
});

// ------------------------------------------------------------- routes ---
async function app(roleOf = () => 'admin', opts = {}) {
  const m = make(opts);
  const f = Fastify();
  const audit = []; const now = { t: 0 };
  f.addHook('preHandler', async (req) => { const r = roleOf(req); if (r) req.principal = { user: r === 'admin' ? 'devon' : 'vida', role: r }; });
  registerLibraryRoutes(f, { library: m.lib, audit: { log: (e) => audit.push(e) }, publicBase: 'https://home.example', assetVersion: async () => 'abc12345',
    canView: (req) => req.principal?.role === 'admin' });
  await f.ready();
  const up = (q, payload) => f.inject({ method: 'POST', url: `/api/v1/library?${new URLSearchParams(q)}`, headers: { 'content-type': 'application/octet-stream' }, payload });
  return { ...m, f, audit, up, now };
}

test('routes: upload, list, item, file headers; audited', async () => {
  const { f, up, audit } = await app();
  const r = await up({ filename: 'bracket.stl', project: 'Garage', title: 'Bracket', note: 'n', tags: 'a,b' }, STL);
  assert.equal(r.statusCode, 201, r.body);
  const j = r.json();
  assert.equal(j.link, `https://home.example/#library/${j.item.id}`);
  assert.deepEqual(j.rev.tags, ['a', 'b']);
  assert.equal((await up({ filename: 'bracket.stl', project: 'Garage', title: 'Bracket' }, STL + ' ')).statusCode, 200, 'a revision is 200');
  assert.equal(audit.filter((a) => a.method === 'POST /api/v1/library').length, 2);
  assert.ok(!JSON.stringify(audit).includes('solid t'), 'file bytes are never audited');
  const list = (await f.inject('/api/v1/library')).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].revisions, 2);
  assert.equal(list.limits.upload_bytes, 500 * 1024 * 1024);
  assert.ok(list.usage.used_bytes > 0 && list.usage.limit_bytes > 0, 'usage is in the list');
  const item = (await f.inject(`/api/v1/library/${j.item.id}`)).json();
  assert.equal(item.revs.length, 2);
  const file = await f.inject(`/api/v1/library/${j.item.id}/file?rev=${j.rev.id}`);
  assert.equal(file.body, STL);
  assert.match(file.headers['content-disposition'], /^attachment; filename="bracket.stl"/, 'a model is never inline');
  assert.equal(file.headers['content-type'], 'application/octet-stream');
  assert.equal(file.headers['x-content-type-options'], 'nosniff');
  assert.match(file.headers['content-security-policy'], /sandbox/);
  const svg = (await up({ filename: 'x.svg', project: 'P' }, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).json();
  const sv = await f.inject(`/api/v1/library/${svg.item.id}/file`);
  assert.equal(sv.headers['content-type'], 'image/svg+xml');
  assert.match(sv.headers['content-security-policy'], /default-src 'none'.*sandbox/, 'an SVG opened directly cannot run script');
  assert.match((await f.inject(`/api/v1/library/${svg.item.id}/file?dl=1`)).headers['content-disposition'], /^attachment/);
  assert.equal((await f.inject(`/api/v1/library/${j.item.id}/view`)).statusCode, 404, 'an STL has no converted view');
  assert.equal((await up({ project: 'P' }, 'x')).statusCode, 400);
  const big = await f.inject({ method: 'POST', url: '/api/v1/library?filename=a.pdf&project=p', headers: { 'content-type': 'application/octet-stream', 'content-length': String(LIMITS.uploadBytes + 5) }, payload: 'x' }).catch((e) => e);
  assert.ok(big.statusCode === 413 || big instanceof Error, 'declared oversize refused');
});

test('routes: admin only — 404 for a member and for no session on every API route', async () => {
  for (const role of ['member', null]) {
    const { f, up, lib } = await app(() => role);
    const seeded = await lib.save(body('x'), { filename: 'a.pdf', project: 'P', title: 'T' });
    const id = seeded.item.id;
    const tok = lib.share(id).token;
    for (const [method, url] of [['GET', '/api/v1/library'], ['GET', `/api/v1/library/${id}`], ['GET', `/api/v1/library/${id}/file`], ['GET', `/api/v1/library/${id}/view`],
      ['DELETE', `/api/v1/library/${id}`], ['POST', `/api/v1/library/${id}/share`], ['DELETE', `/api/v1/library/shares/${tok}`], ['POST', `/api/v1/library/${id}/reconvert`]]) {
      assert.equal((await f.inject({ method, url })).statusCode, 404, `${role} ${method} ${url}`);
    }
    assert.equal((await up({ filename: 'a.pdf', project: 'p' }, 'x')).statusCode, 404);
    assert.equal(lib.list().length, 1);
  }
});

test('public /s/<token>: one revision, nothing else, safe headers; dead after revoke', async () => {
  const { f, up } = await app();
  const a = (await up({ filename: 'secret-plan.pdf', project: 'Private', title: 'Other thing', note: 'private note' }, '%PDF-1 other')).json();
  const b = (await up({ filename: 'bracket.stl', project: 'Garage', title: 'Bracket <b>', note: 'private why' }, STL)).json();
  const s = await f.inject({ method: 'POST', url: `/api/v1/library/${b.item.id}/share`, payload: { days: 7 } });
  assert.equal(s.statusCode, 201);
  const { token, url } = s.json();
  assert.equal(url, `https://home.example/s/${token}`);
  const page = await f.inject(`/s/${token}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['x-robots-tag'], /noindex/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(page.body.includes('Bracket &#60;b&#62;'), 'title escaped');
  assert.ok(page.body.includes('/assets/library-share.js?v=abc12345'));
  for (const leak of ['Other thing', 'secret-plan', 'Private', 'private why', 'private note', '/api/', a.item.id, b.item.id]) assert.ok(!page.body.includes(leak), `page leaks ${leak}`);
  assert.ok(!/<script>(?!<\/script>)/.test(page.body) && !/<script(?![^>]*src=)/.test(page.body), 'no inline script');
  const file = await f.inject(`/s/${token}/file?rev=${a.rev.id}`);
  assert.equal(file.body, STL, 'a ?rev= cannot reach another revision or item');
  assert.equal(file.headers['cache-control'], 'private, no-cache');
  assert.match((await f.inject(`/s/${token}/file?dl=1`)).headers['content-disposition'], /^attachment/);
  for (const u of [`/s/${token}x`, `/s/${token.slice(1)}`, '/s/', `/s/${token}/other`]) {
    const r = await f.inject(u);
    assert.ok(r.statusCode === 404, `${u} -> ${r.statusCode}`);
    assert.ok(!r.body.includes('Bracket'));
  }
  await f.inject({ method: 'DELETE', url: `/api/v1/library/shares/${token}` });
  const dead = await f.inject(`/s/${token}`);
  assert.equal(dead.statusCode, 404);
  assert.match(dead.body, /expired or been revoked/);
  assert.equal((await f.inject(`/s/${token}/file`)).statusCode, 404);
});

test('public /s/: a converted model is served from /view; probing is rate limited', async () => {
  const { f, up } = await app();
  const st = (await up({ filename: 'cube.step', project: 'P', title: 'Cube' }, 'pretend step')).json();
  const { token } = (await f.inject({ method: 'POST', url: `/api/v1/library/${st.item.id}/share`, payload: {} })).json();
  const v = await f.inject(`/s/${token}/view`);
  assert.equal(v.statusCode, 200);
  assert.equal(v.headers['content-type'], 'model/gltf-binary');
  assert.match(v.headers['content-disposition'], /^inline; filename="cube.glb"/);
  let last;
  for (let i = 0; i < 21; i++) last = await f.inject(`/s/${'A'.repeat(32)}`);
  assert.equal(last.statusCode, 429, 'more than 20 misses from one address');
  assert.equal((await f.inject(`/s/${token}`)).statusCode, 200, 'misses do not lock out a valid link... until the per-minute cap');
  const lim = rateLimiter(2, 1000, () => 0);
  assert.deepEqual([lim('a'), lim('a'), lim('a'), lim('b')], [true, true, false, true]);
});

test('content-disposition: quotes and non-ASCII cannot break the header', () => {
  assert.equal(contentDisposition('attachment', 'a"b\\c.pdf'), `attachment; filename="a_b_c.pdf"; filename*=UTF-8''a%22b%5Cc.pdf`);
  assert.match(contentDisposition('inline', 'Ünïcødé (1).step'), /filename="_n_c_d_ \(1\).step"; filename\*=UTF-8''%C3%9Cn%C3%AFc%C3%B8d%C3%A9%20%281%29.step/);
  const page = sharePageHtml({ token: 't'.repeat(32), title: '"><script>x</script>', rev: { filename: 'a.pdf', ext: '.pdf', view: 'pdf', size: 1 }, v: '1' });
  assert.ok(!page.includes('<script>x'));
});

// ------------------------------------------------------------------ UI ---
const items = [
  { id: 'a'.repeat(16), project: 'Garage', title: 'Wall bracket', updated_at: 3, revisions: 2, shared: 1, head: { category: 'cad', view: 'cad', filename: 'b.step', size: 2048, note: 'stronger wall', tags: ['3dprint'] } },
  { id: 'b'.repeat(16), project: 'Shed', title: 'Roof <plan>', updated_at: 2, revisions: 1, shared: 0, head: { category: 'drawing', view: 'dxf', filename: 'r.dxf', size: 10, note: '', tags: [] } },
  { id: 'c'.repeat(16), project: 'Garage', title: 'Photo', updated_at: 1, revisions: 1, shared: 0, head: { category: 'image', view: 'image', filename: 'p.jpg', size: 5e6, note: 'paint colour', tags: ['paint'] } },
];
test('UI: filter by chip and search (title, note, #tag, project), grouped by project', () => {
  assert.deepEqual(UI.filterItems(items, { cat: 'cad' }).map((i) => i.title), ['Wall bracket']);
  assert.deepEqual(UI.filterItems(items, { q: 'colour' }).map((i) => i.title), ['Photo']);
  assert.deepEqual(UI.filterItems(items, { q: '#3dprint' }).map((i) => i.title), ['Wall bracket']);
  assert.deepEqual(UI.filterItems(items, { q: 'garage wall' }).map((i) => i.title), ['Wall bracket']);
  assert.deepEqual(UI.groupByProject(items).map(([p, l]) => [p, l.length]), [['Garage', 2], ['Shed', 1]]);
  const html = UI.itemGridHtml(items, 10);
  assert.ok(html.includes('Roof &#60;plan&#62;') && !html.includes('<plan>'));
  assert.ok(html.includes(`href="#library/${'a'.repeat(16)}"`));
  assert.match(html, /2 versions/);
  assert.ok(html.indexOf('Wall bracket') < html.indexOf('Roof') && html.indexOf('Roof') < html.indexOf('Photo'), 'newest first');
  assert.match(UI.projectGridHtml([]), /Nothing saved yet/);
  assert.match(UI.itemGridHtml([]), /Nothing matches/);
  assert.equal(UI.chipsUseful(items), false, 'three items: no chips');
  const chips = UI.chipsHtml(items, 'all');
  assert.match(chips, /Drawings <i>1<\/i>/);
  assert.ok(!chips.includes('PDFs'), 'empty categories are hidden');
  assert.equal(UI.fmtSize(5e6), '4.8 MB');
});
test('UI: routes, item page, share state', () => {
  assert.deepEqual(parseLibraryRoute('library'), { id: null, rev: null });
  assert.deepEqual(parseLibraryRoute('library/p/garage%20shelf'), { id: null, rev: null, project: 'garage shelf' });
  assert.equal(parseLibraryRoute('library/p/%E0%A4%A'), null);
  assert.deepEqual(parseLibraryRoute(`#library/${'a'.repeat(16)}/${'b'.repeat(16)}`), { id: 'a'.repeat(16), rev: 'b'.repeat(16) });
  assert.equal(parseLibraryRoute('library/../x'), null);
  const rev = { id: 'r2', n: 2, filename: 'b.step', size: 10, saved_at: 0, saved_by: 'mgr', note: 'why <now>', tags: ['x'], view: 'cad', derived: { status: 'failed', error: 'e' } };
  const it = { id: 'a'.repeat(16), title: 'T', project: 'P', revs: [rev, { ...rev, id: 'r1', n: 1, note: '' }], shares: [{ token: 't', rev_id: 'r2', created_at: 0, expires_at: null, revoked_at: null, views: 3, url: 'https://h/s/t' }] };
  const h = itemHtml(it, rev, { now: 1 });
  for (const s of ['Download', 'data-sharebox', 'Version 2 · latest', 'why &#60;now&#62;', 'Retry preview', 'data-revoke="t"', 'never expires', '3 views', '‹ P']) assert.ok(h.includes(s), s);
  assert.match(itemHtml(it, it.revs[1], { now: 1 }), /version 1 of 2/);
  const single = itemHtml({ ...it, revs: [rev] }, rev, { now: 1 });
  assert.ok(!single.includes('Versions') && single.includes('data-delitem') && !single.includes('data-delrev'), 'one version: no versions list');
  assert.equal(UI.shareState({ revoked_at: null, expires_at: 5 }, 6), 'expired');
  assert.equal(UI.shareState({ revoked_at: 1, expires_at: null }, 0), 'revoked');
  assert.equal(UI.shareState({ revoked_at: null, expires_at: null }, 0), 'live');
});

test('vendored 3D bundle: local, exports every name the viewer uses, pinned import', () => {
  const viewer = readFileSync(new URL('../web/assets/library-viewer.js', import.meta.url), 'utf8');
  const bundle = readFileSync(new URL('../web/assets/vendor/three-viewer.js', import.meta.url), 'utf8');
  assert.match(viewer, /import\('\.\/vendor\/three-viewer\.js\?v=[0-9a-f]+'\)/);
  assert.ok(!/https?:\/\//.test(viewer.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')), 'no CDN');
  const used = new Set([...viewer.matchAll(/\bT\.([A-Z][A-Za-z0-9]+)/g)].map((m) => m[1]));
  const exported = new Set([...bundle.matchAll(/\bas ([A-Za-z0-9]+)/g)].map((m) => m[1]));
  for (const n of used) assert.ok(exported.has(n), `three-viewer.js does not export ${n}`);
  assert.ok(used.size >= 15);
});

test('scripts/casa-save: streams the file with its metadata, prints the link, fails loudly otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-save-'));
  const f = join(dir, 'my part.step'); writeFileSync(f, 'ISO-10303-21;');
  const log = join(dir, 'log');
  const fake = join(dir, 'up.sh');
  const reply = (r) => { writeFileSync(fake, `#!/bin/bash\nprintf '%s\\n%s\\n' "$1" "$(cat "$2")" > ${log}\ncat <<'J'\n${r}\nJ\n`); chmodSync(fake, 0o755); };
  const run = (...a) => spawnSync(join(process.cwd(), 'scripts/casa-save'), a, { env: { ...process.env, CASA_SAVE_UPLOAD: fake, CASA_API: '/bin/false' }, encoding: 'utf8' });
  reply(JSON.stringify({ item: { id: 'i1', title: 'Wall bracket' }, rev: { id: 'r1', n: 2, derived: { status: 'failed', error: 'bad' } }, link: 'https://h/#library/i1' }));
  const ok = run(f, '--project', 'Garage & co', '--title', 'Wall bracket', '--note', "v2: it's 4 mm", '--tag', '3dprint', '--tag', 'shelf', '--by', 'manager x');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'https://h/#library/i1');
  assert.match(ok.stderr, /revision 2 of "Wall bracket"; the PREVIEW FAILED: bad/);
  const [path, sent] = readFileSync(log, 'utf8').split('\n');
  const q = new URL(`http://x${path}`).searchParams;
  assert.equal(new URL(`http://x${path}`).pathname, '/api/v1/library');
  assert.deepEqual([q.get('filename'), q.get('project'), q.get('title'), q.get('note'), q.getAll('tags'), q.get('saved_by')],
    ['my part.step', 'Garage & co', 'Wall bracket', "v2: it's 4 mm", ['3dprint', 'shelf'], 'manager x']);
  assert.ok(!path.includes("'"), 'the path is safe inside single quotes');
  assert.equal(sent, 'ISO-10303-21;');
  reply('{"error":"library_full","reason":"The Library is 3.9 GB of 4 GB full; this file (300 MB) would not fit."}');
  const no = run(f, '--project', 'P');
  assert.notEqual(no.status, 0);
  assert.match(no.stderr, /refused: The Library is 3\.9 GB of 4 GB full; this file \(300 MB\) would not fit/, 'the server reason is printed');
  assert.equal(no.stdout, '');
  assert.notEqual(run(f).status, 0, '--project is required');
  assert.notEqual(run(join(dir, 'missing'), '--project', 'P').status, 0);
  reply(JSON.stringify({ item: { id: 'i1', title: 'T' }, rev: { id: 'r1', n: 1 }, link: 'L' }));
  const sh = run(f, '--project', 'P', '--share', '7');
  assert.notEqual(sh.status, 0, 'a failed share call is an error, not silence');
  assert.match(sh.stderr, /share link failed/);
});

test('Dockerfile and docs: casa-save is in the build stage; docs/library.md and CLAUDE.md point at it', () => {
  const df = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(df, /COPY [^\n]*scripts\/casa-save/);
  assert.ok(existsSync(new URL('../docs/library.md', import.meta.url)));
});

// ------------------------------------------------------- storage caps ---
const KB = 1024;
const chunks = (n, size = 100) => Readable.from((function* () { for (let i = 0; i < n; i++) yield Buffer.alloc(size, i + 1); })());
const partials = async (data) => (await import('node:fs')).readdirSync(join(data, 'library/tmp'));
const caps = (o) => ({ totalBytes: 1000, fileBytes: 400, minFreeBytes: 0, ...o });

test('caps: per-file cap refuses with the reason, early from Content-Length and again while streaming', async () => {
  const { lib, data } = make({ caps: caps({ fileBytes: 400 }) });
  await assert.rejects(() => lib.save(chunks(1, 401), { filename: 'a.bin', project: 'p' }), (e) => e.status === 413 && e.code === 'file_too_large' && /over the 400 B limit for one file/.test(e.message));
  // a declared size over the cap is refused before anything is read; a client that lies (below) is stopped part-way
  let pulled = 0;
  const liar = Readable.from((function* () { for (let i = 0; i < 1000; i++) { pulled++; yield Buffer.alloc(100, 1); } })());
  await assert.rejects(() => lib.save(liar, { filename: 'a.bin', project: 'p' }, 500), (e) => e.status === 413 && e.code === 'file_too_large');
  assert.equal(pulled, 0, 'the declared size is checked before anything is read');
  const liar2 = Readable.from((function* () { for (let i = 0; i < 1000; i++) yield Buffer.alloc(100, 1); })());
  await assert.rejects(() => lib.save(liar2, { filename: 'a.bin', project: 'p' }), (e) => e.status === 413 && e.extra.limit === 'file' && e.extra.size_bytes <= 500);
  assert.deepEqual(await partials(data), [], 'partial files cleaned up');
  assert.equal(lib.list().length, 0);
});

test('caps: total cap counts unique blobs; the reason says which cap, usage and limit', async () => {
  const { lib, data } = make({ caps: caps() });
  await lib.save(chunks(1, 400), { filename: 'a.bin', project: 'p', title: 'A' });
  await lib.save(Readable.from([Buffer.alloc(300, 9)]), { filename: 'b.bin', project: 'p', title: 'B' });
  assert.equal((await lib.usage()).used_bytes, 700);
  await assert.rejects(() => lib.save(Readable.from([Buffer.alloc(301, 5)]), { filename: 'c.bin', project: 'p', title: 'C' }), (e) =>
    e.status === 413 && e.code === 'library_full' && e.extra.limit === 'total' && e.extra.used_bytes === 700 && e.extra.limit_bytes === 1000
    && /The Library is 700 B of 1000 B full; this file .*would not fit/.test(e.message));
  assert.equal((await lib.usage()).used_bytes, 700, 'a refused save adds nothing');
  assert.deepEqual(await partials(data), []);
  // exactly filling it is fine
  await lib.save(Readable.from([Buffer.alloc(300, 5)]), { filename: 'c.bin', project: 'p', title: 'C' });
  assert.equal((await lib.usage()).used_bytes, 1000);
});

test('caps: the total is enforced while streaming too, and early from the declared size', async () => {
  const { lib, data } = make({ caps: caps({ totalBytes: 500, fileBytes: 500 }) });
  await lib.save(Readable.from([Buffer.alloc(300, 1)]), { filename: 'a.bin', project: 'p' });
  await assert.rejects(() => lib.precheck(201), (e) => e.status === 413 && e.code === 'library_full');
  await lib.precheck(200);
  let pulled = 0;
  const s = Readable.from((function* () { for (let i = 0; i < 1000; i++) { pulled++; yield Buffer.alloc(50, 2); } })());
  await assert.rejects(() => lib.save(s, { filename: 'b.bin', project: 'p' }), (e) => e.status === 413 && e.code === 'library_full' && /stopped after/.test(e.message));
  assert.deepEqual(await partials(data), []);
  assert.equal((await lib.usage()).used_bytes, 300);
});

test('caps: two saves at once cannot both squeeze under the total', async () => {
  const { lib } = make({ caps: caps({ totalBytes: 500, fileBytes: 500 }) });
  const one = (b) => lib.save(Readable.from([Buffer.alloc(300, b)]), { filename: `${b}.bin`, project: 'p', title: `t${b}` });
  const r = await Promise.allSettled([one(1), one(2)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.ok((await lib.usage()).used_bytes <= 500);
});

test('caps: free-disk floor refuses a save that would leave too little free, early and exactly', async () => {
  const { lib, free, data } = make({ caps: caps({ totalBytes: 1e9, fileBytes: 1e9, minFreeBytes: 1000 }) });
  free.n = 1500;
  await assert.rejects(() => lib.precheck(501), (e) => e.status === 413 && e.code === 'disk_low' && e.extra.limit === 'disk' && /would leave 999 B free on the disk; at least 1000 B must stay free/.test(e.message));
  await assert.rejects(() => lib.save(Readable.from([Buffer.alloc(501, 1)]), { filename: 'a.bin', project: 'p' }), (e) => e.code === 'disk_low');
  assert.deepEqual(await partials(data), []);
  await lib.save(Readable.from([Buffer.alloc(500, 1)]), { filename: 'a.bin', project: 'p' });
  assert.equal((await lib.usage()).free_bytes, 1500);
});

test('caps: free-disk floor also stops a stream when the disk fills while it runs', async () => {
  const { lib, free, data } = make({ caps: caps({ totalBytes: 1e9, fileBytes: 1e9, minFreeBytes: 1000 }) });
  free.n = 1e9;
  const mb = Buffer.alloc(8 * 1024 * 1024, 3);
  let n = 0;
  const s = Readable.from((async function* () { for (let i = 0; i < 20; i++) { n++; if (i === 1) free.n = 500; yield mb; await new Promise((r) => setTimeout(r, 5)); } })());
  await assert.rejects(() => lib.save(s, { filename: 'a.bin', project: 'p' }), (e) => e.code === 'disk_low' && /disk is down to 500 B free/.test(e.message));
  assert.deepEqual(await partials(data), []);
});

test('caps: the same file saved again (dedup) and new revisions of it are counted once', async () => {
  const { lib } = make({ caps: caps() });
  const b = () => Readable.from([Buffer.alloc(400, 7)]);
  await lib.save(b(), { filename: 'a.bin', project: 'p', title: 'A' });
  await lib.save(b(), { filename: 'a.bin', project: 'p', title: 'A' });          // a second revision, same bytes
  await lib.save(b(), { filename: 'copy.bin', project: 'q', title: 'Copy' });    // another item, same bytes
  assert.equal((await lib.usage()).used_bytes, 400, 'one blob, counted once');
  await lib.save(Readable.from([Buffer.alloc(300, 8)]), { filename: 'b.bin', project: 'p', title: 'B' });
  assert.equal((await lib.usage()).used_bytes, 700);
  // a new revision with new bytes does count
  await lib.save(Readable.from([Buffer.alloc(200, 9)]), { filename: 'a.bin', project: 'p', title: 'A' });
  assert.equal((await lib.usage()).used_bytes, 900);
  await assert.rejects(() => lib.save(Readable.from([Buffer.alloc(101, 4)]), { filename: 'a.bin', project: 'p', title: 'A' }), (e) => e.code === 'library_full');
});

test('caps: converted files count toward the total; one that does not fit is dropped and the preview says why', async () => {
  const { lib, calls } = make({ caps: caps({ totalBytes: 600 }), convert: async (i, o) => writeFileSync(o, Buffer.alloc(250, 1)) });
  const a = await lib.save(Readable.from([Buffer.alloc(200, 1)]), { filename: 'a.step', project: 'p', title: 'A' });
  assert.equal(a.rev.derived.status, 'ok');
  assert.equal((await lib.usage()).used_bytes, 450, 'original + converted');
  const b = await lib.save(Readable.from([Buffer.alloc(100, 2)]), { filename: 'b.step', project: 'p', title: 'B' });
  assert.equal(b.rev.derived.status, 'failed');
  assert.match(b.rev.derived.error, /no preview: it would take the Library over its 600 B limit/);
  assert.equal(existsSync(lib.derivedPath(b.rev.sha256, 'glb')), false);
  assert.equal(existsSync(lib.blobPath(b.rev.sha256)), true, 'the original is still saved and downloadable');
  assert.equal((await lib.usage()).used_bytes, 550);
  assert.equal(calls.length, 0);
});

test('caps: deleting a revision or an item frees its bytes (shared bytes only when no revision uses them)', async () => {
  const { lib } = make({ caps: caps(), convert: async (i, o) => writeFileSync(o, Buffer.alloc(50, 1)) });
  const a = await lib.save(Readable.from([Buffer.alloc(300, 1)]), { filename: 'a.step', project: 'p', title: 'A' });
  const a2 = await lib.save(Readable.from([Buffer.alloc(200, 2)]), { filename: 'a.step', project: 'p', title: 'A' });
  assert.equal((await lib.usage()).used_bytes, 300 + 50 + 200 + 50);
  await lib.remove(a.item.id, a.rev.id);
  assert.equal((await lib.usage()).used_bytes, 250, 'the revision, its blob and its converted file are gone');
  const c = await lib.save(Readable.from([Buffer.alloc(100, 3)]), { filename: 'c.bin', project: 'q', title: 'C' });
  await lib.save(Readable.from([Buffer.alloc(100, 3)]), { filename: 'c2.bin', project: 'q', title: 'C2' });
  assert.equal((await lib.usage()).used_bytes, 350);
  await lib.remove(c.item.id);
  assert.equal((await lib.usage()).used_bytes, 350, 'another item still uses those bytes');
  await lib.remove(a2.item.id);
  assert.equal((await lib.usage()).used_bytes, 100);
  // and a save refused for being full now fits
  await lib.save(Readable.from([Buffer.alloc(400, 4)]), { filename: 'd.bin', project: 'q', title: 'D' });
});

test('caps: env settings are read, and a bad value is an error, not a silent default', async () => {
  const { capsFromEnv, fmtBytes } = await import('../dist/library.js');
  const keep = { ...process.env };
  try {
    delete process.env.CASA_LIBRARY_MAX_BYTES; delete process.env.CASA_LIBRARY_MAX_FILE_BYTES; delete process.env.CASA_LIBRARY_MIN_FREE_BYTES;
    assert.deepEqual(capsFromEnv(), { totalBytes: 4 * 1024 ** 3, fileBytes: 500 * 1024 ** 2, minFreeBytes: 3 * 1024 ** 3 });
    process.env.CASA_LIBRARY_MAX_BYTES = '1000'; process.env.CASA_LIBRARY_MAX_FILE_BYTES = '10'; process.env.CASA_LIBRARY_MIN_FREE_BYTES = '0';
    assert.deepEqual(capsFromEnv(), { totalBytes: 1000, fileBytes: 10, minFreeBytes: 0 });
    process.env.CASA_LIBRARY_MAX_BYTES = '4GB';
    assert.throws(() => capsFromEnv(), /CASA_LIBRARY_MAX_BYTES="4GB" is not a whole number of bytes/);
  } finally { for (const k of ['CASA_LIBRARY_MAX_BYTES', 'CASA_LIBRARY_MAX_FILE_BYTES', 'CASA_LIBRARY_MIN_FREE_BYTES']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
  assert.deepEqual([fmtBytes(1.2 * 1024 ** 3), fmtBytes(612 * 1024 ** 2), fmtBytes(4 * 1024 ** 3)], ['1.2 GB', '612 MB', '4 GB']);
});

test('routes: a refused upload is a 413 with the human reason and numbers; /check and the list report usage', async () => {
  const { f, up, lib, data } = await app();
  lib.caps.totalBytes = 1000;
  const keep = LIMITS.uploadBytes; LIMITS.uploadBytes = 400;
  try {
    const ok = await up({ filename: 'a.bin', project: 'P', title: 'A' }, Buffer.alloc(300, 1));
    assert.equal(ok.statusCode, 201, ok.body);
    const list = (await f.inject('/api/v1/library')).json();
    assert.deepEqual([list.usage.used_bytes, list.usage.limit_bytes, list.usage.file_limit_bytes], [300, 1000, 400]);
    assert.ok(list.usage.free_bytes > 0 && 'min_free_bytes' in list.usage);
    const big = await up({ filename: 'b.bin', project: 'P', title: 'B' }, Buffer.alloc(500, 2));   // Content-Length is 500
    assert.equal(big.statusCode, 413);
    assert.match(big.json().reason, /this file is 500 B, over the 400 B limit for one file/i);
    assert.equal(big.json().error, 'file_too_large');
    lib.caps.totalBytes = 500;
    const full = await up({ filename: 'c.bin', project: 'P', title: 'C' }, Buffer.alloc(300, 3));
    assert.equal(full.statusCode, 413);
    assert.equal(full.json().error, 'library_full');
    assert.match(full.json().reason, /The Library is 300 B of 500 B full; this file \(300 B\) would not fit/);
    assert.deepEqual([full.json().used_bytes, full.json().limit_bytes], [300, 500]);
    assert.equal((await f.inject('/api/v1/library/check?size=200')).json().ok, true);
    const chk = await f.inject('/api/v1/library/check?size=201');
    assert.equal(chk.statusCode, 413); assert.match(chk.json().reason, /full/);
    assert.equal((await f.inject('/api/v1/library/check?size=abc')).statusCode, 400);
    assert.equal((await f.inject('/api/v1/library')).json().items.length, 1, 'refused saves left nothing');
    assert.deepEqual(await partials(data), []);
  } finally { LIMITS.uploadBytes = keep; }
});

test('routes: /check is admin-only like the rest', async () => {
  const { f } = await app(() => 'member');
  assert.equal((await f.inject('/api/v1/library/check?size=1')).statusCode, 404);
});

test('UI: usage reads "1.2 GB of 4 GB used", warns from 80%, and says when full or when the disk is short', () => {
  const G = 1024 ** 3;
  const u = (used, o = {}) => usageHtml({ used_bytes: used, limit_bytes: 4 * G, free_bytes: 50 * G, min_free_bytes: 3 * G, ...o });
  assert.match(u(1.2 * G), /<b>1\.2 GB<\/b> of 4 GB used/);
  assert.ok(!/libwarn/.test(u(1.2 * G)), 'no warning when there is room');
  assert.ok(!/libwarn/.test(u(3.1 * G)));
  assert.match(u(3.3 * G), /libuse warn[\s\S]*almost full/);
  assert.match(u(4 * G), /libuse full[\s\S]*The Library is full\. New saves are refused/);
  assert.match(u(1 * G, { free_bytes: 1 * G }), /libuse full[\s\S]*disk is almost full/);
  assert.equal(usageHtml(undefined), '');
});

test('docs: library.md and .env.example describe the storage cap', () => {
  const doc = readFileSync(new URL('../docs/library.md', import.meta.url), 'utf8');
  const env = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  for (const k of ['CASA_LIBRARY_MAX_BYTES', 'CASA_LIBRARY_MAX_FILE_BYTES', 'CASA_LIBRARY_MIN_FREE_BYTES']) { assert.ok(doc.includes(k), k); assert.ok(env.includes(k), k); }
});

test('scripts/casa-save: asks the server whether it fits first and prints its reason; nothing is uploaded when refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-save-'));
  const f = join(dir, 'big.step'); writeFileSync(f, 'ISO-10303-21;');
  const up = join(dir, 'up.sh'); writeFileSync(up, `#!/bin/bash\ntouch ${dir}/uploaded\necho '{}'\n`); chmodSync(up, 0o755);
  const api = join(dir, 'api.sh'); writeFileSync(api, `#!/bin/bash\necho "$1 $2" > ${dir}/apicall\ncat <<'J'\n{"error":"disk_low","reason":"Saving this file (13 B) would leave 1 GB free on the disk; at least 3 GB must stay free."}\nJ\n`); chmodSync(api, 0o755);
  const r = spawnSync(join(process.cwd(), 'scripts/casa-save'), [f, '--project', 'P'], { env: { ...process.env, CASA_SAVE_UPLOAD: up, CASA_SAVE_PREFLIGHT: '1', CASA_API: api }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused: Saving this file \(13 B\) would leave 1 GB free on the disk; at least 3 GB must stay free\./);
  assert.equal(readFileSync(join(dir, 'apicall'), 'utf8').trim(), 'GET /api/v1/library/check?size=13');
  assert.equal(existsSync(join(dir, 'uploaded')), false, 'refused before sending the file');
  assert.equal(r.stdout, '');
});

// ---------------------------------------------------------- thumbnails ---
/** A one-page PDF (a blue box and a line of text), built by hand so the test needs no tool. */
function tinyPdf(text = 'Quote') {
  const stream = `0.2 0.4 0.8 rg 50 600 300 120 re f 0 0 0 rg BT /F1 36 Tf 60 500 Td (${text}) Tj ET`;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const sharp = (await import('sharp')).default;
const PNG = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#3a7bd5' } }).png().toBuffer();
const isWebp = (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP';

test('thumbnails: which types get one, and from what', () => {
  assert.deepEqual(thumbSource('image', '.png'), { kind: 'image', from: 'blob', zUp: false });
  assert.deepEqual(thumbSource('dxf', '.dxf'), { kind: 'svg', from: 'derived', zUp: false });
  assert.deepEqual(thumbSource('cad', '.step'), { kind: 'glb', from: 'derived', zUp: true });
  assert.equal(thumbSource('model', '.stl').kind, 'stl');
  assert.equal(thumbSource('model', '.3mf'), null);
  assert.equal(thumbSource('none', '.docx'), null);
});

test('thumbnails: the 3D readers and the rasteriser (STL binary+ASCII, OBJ, GLB with transforms)', () => {
  assert.equal(parseStl(Buffer.from(STL)).pos.length, 9);
  const bin = Buffer.alloc(84 + 50); bin.writeUInt32LE(1, 80); [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, k) => bin.writeFloatLE(v, 84 + 12 + k * 4));
  assert.deepEqual([...parseStl(bin).pos], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.equal(parseObj('v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n').pos.length, 18, 'a quad is two triangles');
  const glb = meshesToGlb([{ attributes: { position: { array: [0, 0, 0, 1, 0, 0, 0, 1, 0] } }, index: { array: [0, 1, 2] }, color: [1, 0, 0] }]);
  const soup = parseGlb(glb);
  assert.deepEqual([...soup.col], [1, 0, 0]);
  const px = rasterize(soup, { zUp: false, w: 64, h: 48 });
  let lit = 0; for (let i = 3; i < px.length; i += 4) if (px[i] === 255) lit++;
  assert.ok(lit > 200 && lit < 64 * 48, `some but not all pixels drawn (${lit})`);
  assert.throws(() => parseStl(Buffer.from('solid nothing')), /no triangles/);
  assert.throws(() => parseGlb(Buffer.from('nope')), /not a GLB/);
});

test('thumbnails: real ones for image, PDF, STL, DXF and STEP at save time; counted in usage; served as WebP', async () => {
  const { lib, logs } = make({ convert: childConverter });
  const saved = {};
  for (const [name, buf] of [['photo.png', PNG], ['quote.pdf', tinyPdf()], ['part.stl', Buffer.from(STL)], ['plan.dxf', Buffer.from(DXF)], ['cube.step', STEP]]) {
    saved[name] = await lib.save(Readable.from([buf]), { filename: name, project: 'P' });
    assert.equal(saved[name].rev.thumb, 'ok', `${name}: ${logs.join(' | ')}`);
    const f = await lib.thumbFile(saved[name].rev);
    const b = readFileSync(f);
    assert.ok(isWebp(b), `${name} thumbnail is a WebP`);
    const meta = await sharp(b).metadata();
    assert.ok(meta.width <= 640 && meta.height <= 640, `${name} at most 640 px (${meta.width}x${meta.height})`);
  }
  assert.deepEqual(logs, []);
  assert.equal((await sharp(readFileSync(await lib.thumbFile(saved['part.stl'].rev))).metadata()).hasAlpha, true, '3D thumbnails are transparent');
  const thumbBytes = Object.values(saved).reduce((n, s) => n + statSync(lib.thumbPath(s.rev.sha256, s.rev.view)).size, 0);
  const blobBytes = Object.values(saved).reduce((n, s) => n + s.rev.size, 0);
  const glb = statSync(lib.derivedPath(saved['cube.step'].rev.sha256, 'glb')).size + statSync(lib.derivedPath(saved['plan.dxf'].rev.sha256, 'svg')).size;
  assert.equal((await lib.usage()).used_bytes, blobBytes + glb + thumbBytes, 'thumbnails count in the storage cap');
  // Deleting the item removes its thumbnail too.
  const p = lib.thumbPath(saved['photo.png'].rev.sha256, 'image');
  await lib.remove(saved['photo.png'].item.id);
  assert.equal(existsSync(p), false);
});

test('thumbnails: a failure is recorded, logged and answered with a 404 (the grid shows the type icon); office files have none', async () => {
  const { f, up, logs } = await app();
  const bad = (await up({ filename: 'broken.png', project: 'P' }, 'not a png')).json();
  assert.equal(bad.rev.thumb, 'failed');
  assert.equal(logs.length, 1); assert.match(logs[0], /thumbnail failed for [0-9a-f]{12} \(image \.png\)/);
  const r = await f.inject(`/api/v1/library/${bad.item.id}/thumb`);
  assert.equal(r.statusCode, 404); assert.equal(r.json().error, 'no_thumbnail'); assert.ok(r.json().reason);
  const doc = (await up({ filename: 'parts.docx', project: 'P' }, 'PK fake')).json();
  assert.equal(doc.rev.thumb, undefined);
  assert.equal((await f.inject(`/api/v1/library/${doc.item.id}/thumb`)).statusCode, 404);
  assert.equal(logs.length, 1, 'no thumbnail for a type that never has one is not a failure');
  const ok = (await up({ filename: 'p.png', project: 'P' }, PNG)).json();
  const t = await f.inject(`/api/v1/library/${ok.item.id}/thumb?rev=${ok.rev.id}`);
  assert.equal(t.statusCode, 200); assert.equal(t.headers['content-type'], 'image/webp'); assert.ok(isWebp(t.rawPayload));
  assert.match(t.headers['cache-control'], /^private/); assert.equal(t.headers['x-content-type-options'], 'nosniff');
  const list = (await f.inject('/api/v1/library')).json();
  const by = Object.fromEntries(list.items.map((i) => [i.id, i.head.thumb]));
  assert.deepEqual([by[ok.item.id], by[doc.item.id], by[bad.item.id]], ['ok', undefined, 'failed']);
});

test('thumbnails: made lazily for items saved before thumbnails existed, a few at a time', async () => {
  let live = 0, peak = 0; const made = [];
  const thumbnail = async (i, o, kind) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 15)); made.push(kind); writeFileSync(o, 'RIFF....WEBP'); live--; };
  const { lib, data } = make({ thumbnail });
  const revs = [];
  for (let i = 0; i < 6; i++) revs.push((await lib.save(body(`png ${i}`), { filename: `p${i}.png`, project: 'P' })).rev);
  assert.equal(peak, 1, 'saves are one at a time here');
  // Forget them all, as an old store would be.
  const db = new (await import('better-sqlite3')).default(join(data, 'library', 'library.db'));
  db.prepare("DELETE FROM derived WHERE kind LIKE 'thumb-%'").run(); db.close();
  made.length = 0;
  assert.equal(lib.getRev(revs[0].id).thumb, 'pending');
  const files = await Promise.all(revs.map((r) => lib.thumbFile(lib.getRev(r.id))));
  assert.equal(made.length, 6); assert.ok(peak <= LIMITS.thumbJobs, `at most ${LIMITS.thumbJobs} at once (saw ${peak})`);
  assert.ok(files.every((p) => existsSync(p)));
  await lib.thumbFile(lib.getRev(revs[0].id));
  assert.equal(made.length, 6, 'cached: not made twice');
});

test('thumbnails: one that would break the storage cap is dropped and logged', async () => {
  const { lib, logs } = make({ caps: { totalBytes: 600, fileBytes: 600, minFreeBytes: 0 }, thumbnail: async (i, o) => writeFileSync(o, Buffer.alloc(500, 1)) });
  const r = await lib.save(body('x'.repeat(200)), { filename: 'a.png', project: 'P' });
  assert.equal(r.rev.thumb, 'failed');
  assert.match(logs[0], /over its 600 B limit/);
  assert.equal((await lib.usage()).used_bytes, 200);
});

test('public /s/<token>/thumb: only the shared revision, never another item; dead after revoke', async () => {
  const { f, up } = await app();
  const secret = (await up({ filename: 'secret.png', project: 'Private' }, await sharp(PNG).tint('#ff0000').png().toBuffer())).json();
  const a1 = (await up({ filename: 'a.png', project: 'P', title: 'A' }, PNG)).json();
  const { token } = (await f.inject({ method: 'POST', url: `/api/v1/library/${a1.item.id}/share`, payload: {} })).json();
  const a2 = (await up({ filename: 'a.png', project: 'P', title: 'A' }, await sharp(PNG).resize(300).png().toBuffer())).json();
  assert.equal(a2.rev.n, 2);
  const t = await f.inject(`/s/${token}/thumb?rev=${a2.rev.id}&id=${secret.item.id}`);
  assert.equal(t.statusCode, 200); assert.equal(t.headers['content-type'], 'image/webp');
  assert.equal((await sharp(t.rawPayload).metadata()).width, 640, 'the pinned revision 1 (1200 px wide), not revision 2 (300 px) and not another item');
  assert.equal(t.headers['cache-control'], 'private, no-cache');
  const page = (await f.inject(`/s/${token}`)).body;
  assert.match(page, new RegExp(`<img class="libposter" src="/s/${token}/thumb"`));
  assert.match(page, new RegExp(`<meta property="og:image" content="https://home.example/s/${token}/thumb">`));
  assert.ok(!page.includes(secret.item.id) && !page.includes(a2.rev.id));
  await f.inject({ method: 'DELETE', url: `/api/v1/library/shares/${token}` });
  assert.equal((await f.inject(`/s/${token}/thumb`)).statusCode, 404);
});

test('UI: project cards (cover from the newest pictures, count, last update in words) and thumbnails that never show broken', () => {
  const now = Date.UTC(2026, 11, 5, 12);
  const it = (id, project, t, view, cat, thumb) => ({ id: id.repeat(16), project, title: `T${id}`, updated_at: t, revisions: 1, shared: 0,
    head: { id: `r${id}`.padEnd(16, '0'), category: cat, view, ext: view === 'none' ? '.docx' : '.x', filename: 'f', size: 1, note: '', tags: [], thumb } });
  const list = [it('a', 'Shed', now - 86_400_000, 'image', 'image', 'ok'), it('b', 'Shed', now - 3 * 86_400_000, 'pdf', 'pdf', 'failed'),
    it('c', 'Garage', now - 1000, 'none', 'other', undefined), it('d', 'Shed', now - 9 * 86_400_000, 'cad', 'cad', 'pending')];
  const ps = UI.projectsOf(list);
  assert.deepEqual(ps.map((p) => [p.name, p.items.length]), [['Garage', 1], ['Shed', 3]]);
  const card = UI.projectCardHtml(ps[1], now);
  assert.match(card, /href="#library\/p\/Shed"/);
  assert.match(card, /3 items<\/s><s>Updated yesterday/);
  assert.match(card, /libcover c2/, 'two of the three have a picture (failed ones do not count)');
  assert.ok(card.includes(`/api/v1/library/${'a'.repeat(16)}/thumb?rev=ra`) && card.includes(`/api/v1/library/${'d'.repeat(16)}/thumb`));
  assert.ok(!card.includes(`/api/v1/library/${'b'.repeat(16)}/thumb`));
  const office = UI.itemCardHtml(list[2], now);
  assert.ok(!office.includes('<img'), 'no thumbnail: just the icon');
  assert.match(office, /libph.*<em>DOCX<\/em>/s);
  assert.match(UI.thumbHtml(list[0].head, '/x'), /<i class="libph">.*<\/i><img class="libtimg"/s, 'the icon sits under the picture');
  assert.equal(UI.ago(now - 1000, now), 'just now');
  assert.equal(UI.ago(now - 3 * 86_400_000, now), '3 days ago');
  assert.equal(UI.ago(now - 15 * 86_400_000, now), '2 weeks ago');
  assert.match(UI.ago(Date.UTC(2025, 2, 4), now), /^on .*2025/);
  assert.match(UI.skeletonHtml(3), /libskel/);
});

test('Library card (shown under More, not Lab): a count and a strip of the newest pictures; a failed load says so', async () => {
  const { labOverviewHtml, labLinksHtml, labLibraryCardHtml } = await import('../web/assets/lab-view.js');
  const lib = { items: [{ id: 'a'.repeat(16), project: 'P', updated_at: Date.now(), head: { id: 'r1', view: 'image', ext: '.png', thumb: 'ok' } },
    { id: 'b'.repeat(16), project: 'Q', updated_at: Date.now() - 1, head: { id: 'r2', view: 'none', ext: '.docx' } }] };
  const html = labLibraryCardHtml(lib);
  assert.match(html, /class="pcard wide labcard-lib" href="#library"/);
  assert.match(html, /2<u>items<\/u>/); assert.match(html, /2 projects · updated today/);
  assert.ok(html.includes(`/api/v1/library/${'a'.repeat(16)}/thumb?rev=r1`)); assert.match(html, /<em>DOCX<\/em>/);
  assert.match(labLibraryCardHtml({ err: 'HTTP 500' }), /Could not load: HTTP 500/);
  assert.match(labLibraryCardHtml(undefined), /Loading/);
  const lab = labOverviewHtml([], 0, [], [{ key: 'maintenance', label: 'Maintenance' }, { key: 'docs', label: 'Docs' }]) + labLinksHtml([{ key: 'maintenance', label: 'Maintenance' }]);
  assert.ok(!lab.includes('labcard-lib') && !lab.includes('#library'), 'Lab no longer has a Library entry');
});
test('More: the Library entry is wired in app.js behind /me.library, and #library still routes', async () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /S\.me\.library === true \? `<div class="pgrid">\$\{labLibraryCardHtml/);
  assert.match(app, /UNDER_MORE = new Set\(\[[^\]]*'library'/);
  assert.match(app, /panel === 'library'\) LIBRARY\.show/);
});

test('delete the LAST item of a project: the project is gone from the list, files and thumbs are cleaned; a new save recreates it', async () => {
  const { f, up, lib } = await app();
  const a = (await up({ filename: 'a.pdf', project: 'Casa', title: 'Only' }, '%PDF-1 only')).json();
  const keep = (await up({ filename: 'k.pdf', project: 'Other', title: 'Keep' }, '%PDF-1 keep')).json();
  const names = () => UI.projectsOf(lib.list()).map((p) => p.name);
  assert.deepEqual(names().sort(), ['Casa', 'Other']);
  const r = await f.inject({ method: 'DELETE', url: `/api/v1/library/${a.item.id}` });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { deleted: 'item' });
  const list = (await f.inject('/api/v1/library')).json();
  assert.deepEqual(UI.projectsOf(list.items).map((p) => p.name), ['Other'], 'the empty project is not listed');
  assert.ok(!JSON.stringify(list).includes('"Casa"'), 'no persisted project record');
  assert.equal(lib.db.prepare("SELECT COUNT(*) AS n FROM items WHERE project = 'Casa'").get().n, 0);
  assert.equal(lib.db.prepare('SELECT COUNT(*) AS n FROM derived WHERE sha256 = ?').get(a.rev.sha256).n, 0);
  assert.equal(existsSync(lib.blobPath(a.rev.sha256)), false, 'blob removed');
  assert.equal((await f.inject(`/api/v1/library/${a.item.id}`)).statusCode, 404);
  assert.equal((await f.inject({ method: 'DELETE', url: `/api/v1/library/${a.item.id}` })).statusCode, 404, 'a second delete is a visible 404');
  const again = (await up({ filename: 'b.pdf', project: 'Casa', title: 'New' }, '%PDF-1 new')).json();
  assert.ok(again.created);
  assert.deepEqual(UI.projectsOf((await f.inject('/api/v1/library')).json().items).map((p) => p.name).sort(), ['Casa', 'Other']);
  assert.ok(keep.item.id);
});

test('delete UI: no window.confirm (CasaHub suppresses it); inline confirm and a visible failure', () => {
  const v = readFileSync(new URL('../web/assets/library-view.js', import.meta.url), 'utf8');
  assert.ok(!/\bconfirm\(/.test(v), 'window.confirm returns false in the iOS web view, so Delete silently did nothing');
  assert.match(v, /data-delgo/);
  assert.match(v, /Could not delete: /);
  assert.match(v, /left \? projectHref\(proj\)\.slice\(1\) : 'library'/, 'the last item returns to the projects grid');
});

test('double-tap: pointer events, 300 ms window, small movement; a drag or a slow second tap is not one', () => {
  const fl = {}; let t = 0; let n = 0;
  const el = { addEventListener: (k, fn) => { fl[k] = fn; } };
  UI.attachDoubleTap(el, () => { n++; }, { now: () => t });
  const tap = (x = 10, y = 10, id = {}) => { fl.pointerdown({ clientX: x, clientY: y, ...id }); t += 40; fl.pointerup({ clientX: x, clientY: y, ...id }); };
  tap(); t += 150; tap(14, 12); assert.equal(n, 1, 'two quick taps');
  t += 1000; tap(); t += 450; tap(); assert.equal(n, 1, 'too slow');
  t += 1000; tap(); t += 100; tap(200, 200); assert.equal(n, 1, 'far apart');
  t += 1000; fl.pointerdown({ clientX: 0, clientY: 0 }); t += 50; fl.pointerup({ clientX: 80, clientY: 0 }); t += 100; tap(); assert.equal(n, 1, 'a drag first is not a tap');
  t += 1000; tap(); t += 100; tap(); assert.equal(n, 2);
  t += 100; fl.dblclick(); assert.equal(n, 2, 'the dblclick that follows is not a second reset');
  t += 2000; fl.dblclick(); assert.equal(n, 3, 'a mouse dblclick alone resets');
  const v = readFileSync(new URL('../web/assets/library-viewer.js', import.meta.url), 'utf8');
  assert.match(v, /attachDoubleTap\(canvas,/, 'the 3D view resets on double-tap too');
});

// ---- Markdown and HTML viewers

test('classify: .md/.markdown and .html/.htm get their own viewers', () => {
  for (const n of ['a.md', 'B.MARKDOWN']) assert.equal(classify(n).view, 'markdown');
  for (const n of ['a.html', 'b.HTM']) assert.equal(classify(n).view, 'html');
  assert.equal(classify('a.txt').view, 'text');
});

test('routes: an HTML page is served sandboxed with no network; a non-HTML file has no /html', async () => {
  const { f, up } = await app();
  const page = '<!doctype html><script>fetch("/api/v1/library")</script><h1>hi</h1>';
  const h = (await up({ filename: 'report.html', project: 'P', title: 'Report' }, page)).json();
  assert.equal(h.rev.view, 'html');
  const r = await f.inject(`/api/v1/library/${h.item.id}/html?rev=${h.rev.id}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, page);
  assert.match(r.headers['content-type'], /^text\/html/);
  const csp = r.headers['content-security-policy'];
  assert.match(csp, /^sandbox allow-scripts /);
  assert.ok(!/allow-same-origin/.test(csp), 'no same-origin: no cookies, no casa API');
  for (const d of ["default-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) assert.ok(csp.includes(d), d);
  assert.ok(!/connect-src|https?:/.test(csp), 'no network');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.ok(!r.headers['x-frame-options'], 'the viewer frames it');
  assert.match((await f.inject(`/api/v1/library/${h.item.id}/file`)).headers['content-disposition'], /^attachment/, '/file never serves it as a page');
  const md = (await up({ filename: 'n.md', project: 'P', title: 'Notes' }, '# hi')).json();
  assert.equal(md.rev.view, 'markdown');
  assert.equal((await f.inject(`/api/v1/library/${md.item.id}/html`)).statusCode, 404, 'only HTML has /html');
  const { token } = (await f.inject({ method: 'POST', url: `/api/v1/library/${h.item.id}/share`, payload: {} })).json();
  const s = await f.inject(`/s/${token}/html`);
  assert.equal(s.statusCode, 200);
  assert.match(s.headers['content-security-policy'], /^sandbox allow-scripts /);
  const sp = await f.inject(`/s/${token}`);
  assert.match(sp.body, /&#34;htmlUrl&#34;:&#34;\/s\/[^&]+\/html&#34;/);
  assert.equal((await f.inject(`/s/${'A'.repeat(32)}/html`)).statusCode, 404);
});

test('routes: /html is admin only', async () => {
  let role = 'admin';
  const { f, up } = await app(() => role);
  const h = (await up({ filename: 'a.html', project: 'P' }, '<p>x</p>')).json();
  assert.equal((await f.inject(`/api/v1/library/${h.item.id}/html`)).statusCode, 200);
  for (role of ['member', null]) assert.equal((await f.inject(`/api/v1/library/${h.item.id}/html`)).statusCode, 404);
});

test('markdownToHtml: GFM through marked, then through the sanitiser with a strict config', async () => {
  const { marked } = await import('../web/assets/vendor/marked.esm.js');
  let cfg = null; const hooks = [];
  const purify = { addHook: (n, fn) => hooks.push([n, fn]), removeHook: () => hooks.pop(), sanitize: (h, c) => { cfg = c; return h; } };
  const html = UI.markdownToHtml('# T\n\n- [x] done\n- [ ] todo\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nlet x = 1;\n```\n\n> q\n\n[l](https://e.com) `c` ![i](https://e.com/i.png)', marked, purify);
  for (const s of ['<h1', 'type="checkbox"', '<table>', '<pre><code class="language-js">', '<blockquote>', '<a href="https://e.com">', '<code>c</code>', '<img']) assert.ok(html.includes(s), s);
  for (const t of ['style', 'form', 'iframe', 'object', 'embed', 'link', 'base']) assert.ok(cfg.FORBID_TAGS.includes(t), `forbids ${t}`);
  assert.ok(cfg.FORBID_ATTR.includes('style'));
  assert.equal(hooks.length, 0, 'the hook is removed again');
});

test('markdown/html viewers: vendored locally, no CDN, big files are capped with a notice', () => {
  const viewer = readFileSync(new URL('../web/assets/library-viewer.js', import.meta.url), 'utf8');
  assert.match(viewer, /import\('\.\/vendor\/marked\.esm\.js\?v=[0-9a-f]+'\)/);
  assert.match(viewer, /import\('\.\/vendor\/purify\.es\.mjs\?v=[0-9a-f]+'\)/);
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(viewer.replace(/\/\/ .*|\/\*[\s\S]*?\*\//g, '').replace(/`[^`]*e\.com[^`]*`/g, '')), 'no CDN');
  assert.match(viewer, /sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"/);
  assert.ok(!/sandbox="[^"]*allow-same-origin/.test(viewer), 'the iframe never gets allow-same-origin');
  assert.ok(UI.DOC_LIMITS.markdown > 0 && UI.DOC_LIMITS.html > UI.DOC_LIMITS.markdown);
  assert.ok(existsSync(new URL('../web/assets/vendor/marked.LICENSE.txt', import.meta.url)));
  assert.equal(UI.TYPE_LABEL.markdown, 'Markdown');
});
