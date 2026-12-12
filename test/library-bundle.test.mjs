/*
 * Bundle links (docs/library.md "Bundle links"): ONE open /s/<token> for several Library files.
 * Asserted: store + validation + expiry choices + pinned revisions; admin-only API; the public list page shows
 * only the bundle's files (name, type, size, open/download) and nothing else; each file is reachable only by
 * position through that token; the streamed zip is a valid zip with the exact length; over the cap it fails
 * visibly (413 + the page says so); revoke/expiry/deleted-file behaviour; single-item links unchanged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import Fastify from 'fastify';

// Pure-Node zip check (the build image has no unzip): EOCD -> central directory -> local header -> data; CRC32 + sizes verified.
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (b) => { let c = -1; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function readZip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  assert.ok(e >= 0, 'end-of-central-directory record present');
  const n = buf.readUInt16LE(e + 10), cdSize = buf.readUInt32LE(e + 12); let p = buf.readUInt32LE(e + 16);
  assert.equal(p + cdSize, e, 'central directory ends at the EOCD');
  const out = [];
  for (let i = 0; i < n; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central header signature');
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    assert.equal(buf.readUInt32LE(lo), 0x04034b50, 'local header signature: ' + name);
    assert.equal(buf.toString('utf8', lo + 30, lo + 30 + buf.readUInt16LE(lo + 26)), name, 'local name matches central name');
    const ds = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.subarray(ds, ds + csize);
    assert.ok(method === 0 || method === 8, 'method ' + method);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    assert.equal(data.length, usize, 'size: ' + name);
    assert.equal(crc32(data), crc, 'crc32: ' + name);
    out.push({ name, data });
    p += 46 + nl + xl + cl;
  }
  return out;
}

const { Library } = await import('../dist/library.js');
const { registerLibraryRoutes } = await import('../dist/library-routes.js');
const { zipNames } = await import('../dist/library-zip.js');
const V = await import('../web/assets/library-view.js');

const body = (s) => Readable.from([Buffer.from(s)]);
const STL = 'solid t\nendsolid t\n';

async function app(role = 'admin') {
  const data = mkdtempSync(join(tmpdir(), 'libb-'));
  let t = 1_800_000_000_000;
  const lib = new Library({ dataDir: data, now: () => t, convert: async (_i, o) => writeFileSync(o, 'glTF'), thumbnail: async () => { throw new Error('none'); }, log: () => {}, freeBytes: async () => 1e12 });
  const f = Fastify();
  f.addHook('preHandler', async (req) => { if (role) req.principal = { user: role === 'admin' ? 'devon' : 'vida', role }; });
  registerLibraryRoutes(f, { library: lib, audit: { log: () => {} }, publicBase: 'https://home.example', assetVersion: async () => 'v77', canView: (req) => req.principal?.role === 'admin', now: () => t });
  await f.ready();
  const save = async (filename, content, project = 'P', title) => (await lib.save(body(content), { filename, project, title })).item.id;
  return { f, lib, save, clock: { add: (ms) => { t += ms; } } };
}
const mk = (f, items, days) => f.inject({ method: 'POST', url: '/api/v1/library/bundle', payload: { items, days } });

test('bundle: one token for several files, latest revision pinned at creation, expiry choices, validation', async () => {
  const { f, lib, save } = await app();
  const a = await save('a.pdf', '%PDF-1 a', 'Alpha', 'A');
  const b = await save('b.stl', STL, 'Beta', 'B');
  await lib.save(body('%PDF-1 a v2'), { filename: 'a.pdf', project: 'Alpha', title: 'A' });
  const r = await mk(f, [a, { id: b }], 7);
  assert.equal(r.statusCode, 201, r.body);
  const j = r.json();
  assert.equal(j.url, `https://home.example/s/${j.token}`);
  assert.equal(j.files.length, 2);
  assert.equal(j.expires_at - 1_800_000_000_000, 7 * 86_400_000);
  const pinned = lib.item(a).head.id;
  assert.equal(j.files[0].rev_id, pinned);
  await lib.save(body('%PDF-1 a v3'), { filename: 'a.pdf', project: 'Alpha', title: 'A' });
  assert.equal((await f.inject(`/s/${j.token}/b/0/file`)).body, '%PDF-1 a v2', 'a newer revision is not published through an old link');
  assert.equal((await mk(f, [a])).json().expires_at, null, 'never expires is allowed');
  for (const [bad, want] of [[[], 400], [undefined, 400], [[a, a], 400], [['nope'], 404], [[{ id: a, rev: 'zzz' }], 404], [Array.from({ length: 101 }, () => a), 400]]) {
    assert.equal((await mk(f, bad)).statusCode, want, JSON.stringify(bad)?.slice(0, 40));
  }
  assert.equal((await mk(f, [a], 3)).statusCode, 400, 'expiry must be 1/7/30');
  const listed = (await f.inject('/api/v1/library/bundles')).json().bundles;
  assert.equal(listed.length, 2);
  assert.equal(listed.find((x) => x.token === j.token).files.length, 2);
});

test('bundle: API is admin only (404 otherwise)', async () => {
  const { f, lib, save } = await app('member');
  const a = await save('a.pdf', 'x');
  const tok = lib.shareBundle([a]).token;
  for (const [method, url, payload] of [['POST', '/api/v1/library/bundle', { items: [a] }], ['GET', '/api/v1/library/bundles'], ['DELETE', `/api/v1/library/shares/${tok}`]]) {
    assert.equal((await f.inject({ method, url, payload })).statusCode, 404, `${method} ${url}`);
  }
  assert.ok(lib.openBundle(tok), 'and nothing was revoked');
});

test('public bundle page lists only its files; files reachable only by position through the token; single links unchanged', async () => {
  const { f, lib, save } = await app();
  const a = await save('plan <1>.pdf', '%PDF-1 a', 'Garage', 'Plan');
  const b = await save('bracket.stl', STL, 'Garage', 'Bracket');
  await save('secret.pdf', '%PDF-1 secret', 'Private', 'Secret thing');
  const single = lib.share(b).token;
  const { token } = (await mk(f, [a, b], 30)).json();
  const page = await f.inject(`/s/${token}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(page.body.includes('2 files') && page.body.includes('plan &#60;1&#62;.pdf') && page.body.includes('bracket.stl'));
  assert.ok(page.body.includes(`/s/${token}/b/0/file`) && page.body.includes(`/s/${token}/b/1/file?dl=1`) && page.body.includes(`/s/${token}/zip`));
  assert.match(page.body, /Download all/);
  assert.ok(page.body.includes('PDF') && /\b\d+ B\b/.test(page.body), 'type and size shown');
  for (const leak of ['secret', 'Secret thing', 'Private', a, b, '/api/']) assert.ok(!page.body.includes(leak), `leaks ${leak}`);
  assert.ok(!/<script(?![^>]*src=)/.test(page.body), 'no inline script');
  assert.equal(lib.openBundle(token).views, 1, 'viewing counts');
  const f0 = await f.inject(`/s/${token}/b/0/file`);
  assert.equal(f0.body, '%PDF-1 a'); assert.match(f0.headers['content-disposition'], /^inline/);
  const f1 = await f.inject(`/s/${token}/b/1/file`);
  assert.equal(f1.body, STL); assert.match(f1.headers['content-disposition'], /^attachment/, 'a model is never inline');
  assert.equal(f1.headers['x-content-type-options'], 'nosniff');
  for (const u of [`/s/${token}/b/2/file`, `/s/${token}/b/-1/file`, `/s/${token}/b/x/file`, `/s/${token}/b/0/other`]) assert.equal((await f.inject(u)).statusCode, 404, u);
  // The bundle token does not open single-link routes, and a single token does not open bundle routes.
  for (const u of [`/s/${token}/file`, `/s/${token}/view`, `/s/${single}/b/0/file`, `/s/${single}/zip`]) assert.equal((await f.inject(u)).statusCode, 404, u);
  const sp = await f.inject(`/s/${single}`);
  assert.equal(sp.statusCode, 200); assert.ok(sp.body.includes('data-share='), 'single page unchanged');
  assert.equal((await f.inject(`/s/${single}/file`)).body, STL);
});

test('zip: a valid, exactly-sized archive with every file; duplicate names kept apart', async () => {
  const { f, save } = await app();
  const ids = [await save('same.txt', 'one', 'A', 'x1'), await save('same.txt', 'two two', 'B', 'x2'), await save('ünï.pdf', '%PDF-1 ' + 'z'.repeat(200000), 'C', 'x3')];
  const { token } = (await mk(f, ids, 1)).json();
  const z = await f.inject(`/s/${token}/zip`);
  assert.equal(z.statusCode, 200);
  assert.equal(z.headers['content-type'], 'application/zip');
  assert.match(z.headers['content-disposition'], /^attachment/);
  const buf = z.rawPayload;
  assert.equal(Number(z.headers['content-length']), buf.length, 'content-length is exact');
  const dir = mkdtempSync(join(tmpdir(), 'zip-'));
  const zf = join(dir, 'b.zip'); writeFileSync(zf, buf);
  const py = spawnSync('python3', ['-I', '-c', 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("|".join(n+":"+str(len(z.read(n))) for n in z.namelist()))', zf], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), `same.txt:3|same (2).txt:7|ünï.pdf:${7 + 200000}`);
  const ents = readZip(buf);
  assert.deepEqual(ents.map((x) => `${x.name}:${x.data.length}`), ['same.txt:3', 'same (2).txt:7', `ünï.pdf:${7 + 200000}`]);
  assert.equal(ents[1].data.toString(), 'two two');
  assert.deepEqual(zipNames(['a/b.txt', '.hidden', 'A.txt', 'a.txt']), ['a_b.txt', '_hidden', 'A.txt', 'a (2).txt']);
});

test('zip over the cap fails visibly: 413 with the reason, the page says so and has no Download all; files still open one by one', async () => {
  const { f, save } = await app();
  const a = await save('a.bin', 'x'.repeat(5000)); const b = await save('b.bin', 'y'.repeat(5000), 'P', 'B');
  process.env.CASA_LIBRARY_ZIP_MAX_BYTES = '6000';
  try {
    const r = await mk(f, [a, b], 7);
    assert.equal(r.statusCode, 201);
    assert.match(r.json().zip_problem, /over the .* limit for one zip/);
    const { token } = r.json();
    const z = await f.inject(`/s/${token}/zip`);
    assert.equal(z.statusCode, 413); assert.match(z.body, /over the .* limit/);
    const page = await f.inject(`/s/${token}`);
    assert.match(page.body, /over the .* limit/); assert.ok(!page.body.includes('Download all'));
    assert.equal((await f.inject(`/s/${token}/b/0/file?dl=1`)).statusCode, 200);
  } finally { delete process.env.CASA_LIBRARY_ZIP_MAX_BYTES; }
});

test('revoke, expiry, deleted files: the same plain "not valid" page; revoke works through the share route', async () => {
  const { f, lib, save, clock } = await app();
  const a = await save('a.pdf', '%PDF-1 a'); const b = await save('b.stl', STL, 'P', 'B');
  const t1 = (await mk(f, [a, b], 1)).json().token;
  const t2 = (await mk(f, [a, b])).json().token;
  const t3 = (await mk(f, [a])).json().token;
  clock.add(2 * 86_400_000);
  for (const [u, why] of [[`/s/${t1}`, 'expired'], [`/s/${t1}/zip`, 'expired'], [`/s/${t1}/b/0/file`, 'expired']]) { const r = await f.inject(u); assert.equal(r.statusCode, 404, why); }
  assert.match((await f.inject(`/s/${t1}`)).body, /expired or been revoked/);
  assert.equal((await f.inject({ method: 'DELETE', url: `/api/v1/library/shares/${t2}` })).statusCode, 200);
  assert.equal((await f.inject(`/s/${t2}`)).statusCode, 404);
  assert.equal((await f.inject(`/s/${t2}/b/0/file`)).statusCode, 404);
  // delete one file: it drops out of the bundle; delete the last: the link dies
  const t4 = (await mk(f, [a, b])).json().token;
  await lib.remove(b);
  const page = await f.inject(`/s/${t4}`);
  assert.ok(page.body.includes('1 file') && !page.body.includes('bracket.stl'));
  assert.equal((await f.inject(`/s/${t4}/b/1/file`)).statusCode, 404);
  await lib.remove(a);
  assert.equal((await f.inject(`/s/${t4}`)).statusCode, 404); assert.equal((await f.inject(`/s/${t3}`)).statusCode, 404);
  assert.equal((await f.inject({ method: 'DELETE', url: '/api/v1/library/shares/' + 'q'.repeat(32) })).statusCode, 404);
});

test('UI helpers: select bar, share dialog, shared-links list', () => {
  assert.match(V.selBarHtml(0, 5), /Select files[\s\S]*data-selshare disabled/);
  assert.match(V.selBarHtml(2, 5), /2 selected[\s\S]*Select all[\s\S]*data-selshare>Share link/);
  assert.match(V.selBarHtml(5, 5), /Select none/);
  const d = V.bundleDialogHtml({ n: 3 });
  assert.match(d, /3 files/); assert.match(d, /<option value="7" selected>/); assert.ok(!d.includes('Never'));
  const done = V.bundleDialogHtml({ n: 3, url: 'https://x/s/abc', canShare: true });
  assert.ok(done.includes('data-copylink="https://x/s/abc"') && done.includes('data-sendlink="https://x/s/abc"'));
  assert.ok(!V.bundleDialogHtml({ n: 1, url: 'u', canShare: false }).includes('data-sendlink'), 'no share sheet button where there is none');
  const now = 1_800_000_000_000;
  const html = V.bundlesHtml([{ token: 't1', url: 'https://x/s/t1', created_at: now, expires_at: now + 1e9, revoked_at: null, views: 2, files: [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'D' }] },
    { token: 't2', url: 'u', created_at: now, expires_at: null, revoked_at: now, views: 0, files: [{ title: 'E' }] }], { now });
  assert.ok(html.includes('4 files') && html.includes('+1 more') && html.includes('data-revoke="t1"') && !html.includes('data-revoke="t2"') && html.includes('Revoked'));
  assert.equal(V.bundlesHtml([]), '');
});
