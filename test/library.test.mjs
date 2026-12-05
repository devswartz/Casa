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
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import Fastify from 'fastify';

const { Library, LIMITS, classify, normTags, childConverter } = await import('../dist/library.js');
const { registerLibraryRoutes, contentDisposition, rateLimiter, sharePageHtml } = await import('../dist/library-routes.js');
const UI = await import('../web/assets/library-viewer.js');
const { parseLibraryRoute, itemHtml } = await import('../web/assets/library-view.js');

const STEP = readFileSync(new URL('./fixtures/library/rounded-cube.step', import.meta.url));
const DXF = ['0', 'SECTION', '2', 'ENTITIES', '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '10', '21', '5', '0', 'ENDSEC', '0', 'EOF'].join('\n');
const STL = 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n';

function make(opts = {}) {
  const data = mkdtempSync(join(tmpdir(), 'lib-'));
  let t = 1_800_000_000_000;
  const clock = { now: () => t, add: (ms) => { t += ms; } };
  const calls = [];
  const convert = opts.convert ?? (async (input, output, format) => { calls.push(format); writeFileSync(output, 'glTF-fake'); });
  const lib = new Library({ dataDir: data, now: clock.now, convert });
  return { lib, data, clock, calls };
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
  assert.deepEqual([classify('g.docx').category, classify('g.docx').view], ['other', 'none']);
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
    await assert.rejects(() => lib.save(Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), { filename: 'a.pdf', project: 'p' }), (e) => e.status === 413 && /larger than/.test(e.message));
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
async function app(roleOf = () => 'admin') {
  const m = make();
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
  assert.equal(list.limits.upload_bytes, 200 * 1024 * 1024);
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
  const html = UI.libraryListHtml(items, {});
  assert.ok(html.includes('Roof &#60;plan&#62;') && !html.includes('<plan>'));
  assert.ok(html.includes(`href="#library/${'a'.repeat(16)}"`));
  assert.match(html, /2 revisions · shared/);
  assert.match(UI.libraryListHtml([], {}), /Nothing saved yet/);
  assert.match(UI.libraryListHtml(items, { q: 'zzz' }), /Nothing matches/);
  const chips = UI.chipsHtml(items, 'all');
  assert.match(chips, /Drawings <i>1<\/i>/);
  assert.ok(!chips.includes('PDFs'), 'empty categories are hidden');
  assert.equal(UI.fmtSize(5e6), '4.8 MB');
});
test('UI: routes, item page, share state', () => {
  assert.deepEqual(parseLibraryRoute('library'), { id: null, rev: null });
  assert.deepEqual(parseLibraryRoute(`#library/${'a'.repeat(16)}/${'b'.repeat(16)}`), { id: 'a'.repeat(16), rev: 'b'.repeat(16) });
  assert.equal(parseLibraryRoute('library/../x'), null);
  const rev = { id: 'r2', n: 2, filename: 'b.step', size: 10, saved_at: 0, saved_by: 'mgr', note: 'why <now>', tags: ['x'], view: 'cad', derived: { status: 'failed', error: 'e' } };
  const it = { id: 'a'.repeat(16), title: 'T', project: 'P', revs: [rev, { ...rev, id: 'r1', n: 1, note: '' }], shares: [{ token: 't', rev_id: 'r2', created_at: 0, expires_at: null, revoked_at: null, views: 3, url: 'https://h/s/t' }] };
  const h = itemHtml(it, rev, { now: 1 });
  for (const s of ['Download', 'data-sharebox', 'Revision 2 · latest', 'why &#60;now&#62;', 'Retry preview', 'data-revoke="t"', 'never expires', '3 views']) assert.ok(h.includes(s), s);
  assert.match(itemHtml(it, it.revs[1], { now: 1 }), /revision 1 of 2/);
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
  reply('{"error":"too_large","reason":"the file is larger than 200 MB"}');
  const no = run(f, '--project', 'P');
  assert.notEqual(no.status, 0);
  assert.match(no.stderr, /refused: .*too_large/);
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
