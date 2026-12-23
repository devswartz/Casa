/*
 * Library readers (docs/library.md "Audio, video, text, archives"): type detection by extension and by sniffing,
 * Range/206 on the file route, archive listing without extracting (zip, tar, tar.gz, a binary build, a broken one),
 * the share page's media allowance, the client helpers (CSV table, text only), and deleting a whole project.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import Fastify from 'fastify';

const { Library, classify } = await import('../dist/library.js');
const { registerLibraryRoutes, parseRange } = await import('../dist/library-routes.js');
const D = await import('../dist/library-derive.js');
const R = await import('../web/assets/library-readers.js');
const V = await import('../web/assets/library-viewer.js');
const { projDelHtml } = await import('../web/assets/library-view.js');

async function app() {
  const data = mkdtempSync(join(tmpdir(), 'libr-'));
  const lib = new Library({ dataDir: data, now: () => 1_800_000_000_000, convert: async (i, o) => writeFileSync(o, 'x'), log: () => {}, freeBytes: async () => 100 * 1024 ** 3 });
  const f = Fastify(); const audit = [];
  f.addHook('preHandler', async (req) => { req.principal = req.headers['x-role'] === 'other' ? { user: 'vida', role: 'member' } : { user: 'devon', role: 'admin' }; });
  registerLibraryRoutes(f, { library: lib, audit: { log: (e) => audit.push(e) }, publicBase: 'https://home.example', assetVersion: async () => 'abc12345', canView: (req) => req.principal?.role === 'admin' });
  await f.ready();
  const up = async (q, payload) => (await f.inject({ method: 'POST', url: `/api/v1/library?${new URLSearchParams(q)}`, headers: { 'content-type': 'application/octet-stream' }, payload })).json();
  return { lib, f, audit, up, data };
}
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVEfmt '), Buffer.alloc(200, 7)]);

test('classify: audio, video, text, archive, office, binary by extension', () => {
  const k = (n) => [classify(n).category, classify(n).view];
  assert.deepEqual(k('a.WAV'), ['audio', 'audio']); assert.deepEqual(k('a.mp3'), ['audio', 'audio']); assert.deepEqual(k('a.m4a'), ['audio', 'audio']);
  assert.deepEqual(k('a.ogg'), ['audio', 'audio']); assert.deepEqual(k('a.flac'), ['audio', 'audio']);
  assert.deepEqual(k('a.mp4'), ['video', 'video']); assert.deepEqual(k('a.MOV'), ['video', 'video']); assert.deepEqual(k('a.webm'), ['video', 'video']);
  for (const n of ['a.txt', 'a.log', 'a.csv', 'a.tsv', 'a.json', 'a.yaml', 'a.ps1', 'a.sh', 'a.py', 'a.js', 'a.ts', 'a.xml', 'a.ini']) assert.deepEqual(k(n), ['text', 'text'], n);
  assert.deepEqual(k('a.zip'), ['archive', 'archive']); assert.deepEqual(k('a.tar'), ['archive', 'archive']);
  assert.deepEqual(k('build.tar.gz'), ['archive', 'archive']); assert.equal(classify('build.tar.gz').ext, '.tgz');
  assert.deepEqual(k('a.7z'), ['archive', 'none'], '7z cannot be listed: download');
  assert.deepEqual(k('a.docx'), ['other', 'office']); assert.deepEqual(k('a.exe'), ['other', 'binary']);
  assert.equal(classify('a.md').view, 'markdown'); assert.equal(classify('a.html').view, 'html');   // unchanged
  assert.equal(classify('a.wav').mime, 'audio/wav'); assert.equal(classify('a.m4a').mime, 'audio/mp4'); assert.equal(classify('a.mov').mime, 'video/quicktime');
});

test('sniff: unknown extensions are typed by their first bytes', () => {
  assert.equal(D.sniff(WAV).view, 'audio');
  assert.equal(D.sniff(Buffer.from('ID3\x04\0\0\0\0\0\0xxxx')).mime, 'audio/mpeg');
  assert.equal(D.sniff(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(20)])).view, 'audio');
  assert.equal(D.sniff(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(20)])).view, 'video');
  assert.equal(D.sniff(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0])).mime, 'video/webm');
  assert.equal(D.sniff(Buffer.from('PK\x03\x04rest')).view, 'archive');
  assert.equal(D.sniff(Buffer.from([0x1f, 0x8b, 8, 0])).view, 'archive');
  assert.equal(D.sniff(Buffer.from('2026-12-01 benchmark ok\nsecond line é\n')).view, 'text');
  assert.equal(D.sniff(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2, 3, 0, 0])), null, 'an ELF is not text');
});

test('a file with no extension is typed by sniffing when saved, and old "none" rows are re-typed', async () => {
  const { up, lib, f } = await app();
  const a = await up({ filename: 'take1', project: 'P', title: 'take1' }, WAV);
  assert.equal(a.rev.view, 'audio'); assert.equal(a.rev.category, 'audio'); assert.equal(a.rev.mime, 'audio/wav');
  const b = await up({ filename: 'notes', project: 'P', title: 'notes' }, 'plain words\nmore\n');
  assert.equal(b.rev.view, 'text');
  // A row saved before these viewers existed: stored as other/none, shown with the type its name earns now.
  const c = await up({ filename: 'old.wav', project: 'P', title: 'old' }, Buffer.concat([WAV, Buffer.from('z')]));
  lib.db.prepare("UPDATE revs SET view = 'none', category = 'other', mime = 'application/octet-stream' WHERE id = ?").run(c.rev.id);
  const item = (await f.inject(`/api/v1/library/${c.item.id}`)).json();
  assert.deepEqual([item.head.view, item.head.category, item.head.mime], ['audio', 'audio', 'audio/wav']);
});

test('parseRange', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), [0, 99]);
  assert.deepEqual(parseRange('bytes=900-', 1000), [900, 999]);
  assert.deepEqual(parseRange('bytes=-100', 1000), [900, 999]);
  assert.deepEqual(parseRange('bytes=990-5000', 1000), [990, 999], 'end is clamped');
  assert.equal(parseRange('bytes=1000-', 1000), 'bad'); assert.equal(parseRange('bytes=5-2', 1000), 'bad'); assert.equal(parseRange('bytes=-0', 1000), 'bad');
  assert.equal(parseRange(undefined, 1000), null); assert.equal(parseRange('items=1-2', 1000), null);
});

test('file route: audio/video are inline with the right type and answer Range with 206', async () => {
  const { up, f } = await app();
  const big = Buffer.concat([WAV, Buffer.alloc(5000, 1)]);
  const j = await up({ filename: 'trial.wav', project: 'Voice', title: 'trial' }, big);
  const url = `/api/v1/library/${j.item.id}/file`;
  const full = await f.inject(url);
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['content-type'], 'audio/wav');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.match(full.headers['content-disposition'], /^inline/);
  assert.equal(full.headers['x-content-type-options'], 'nosniff');
  assert.equal(Number(full.headers['content-length']), big.length);
  const part = await f.inject({ url, headers: { range: 'bytes=100-199' } });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], `bytes 100-199/${big.length}`);
  assert.equal(part.headers['content-length'], '100');
  assert.deepEqual(part.rawPayload, big.subarray(100, 200));
  const tail = await f.inject({ url, headers: { range: 'bytes=5000-' } });
  assert.equal(tail.statusCode, 206); assert.deepEqual(tail.rawPayload, big.subarray(5000));
  const zero = await f.inject({ url, headers: { range: 'bytes=0-1' } });   // Safari's probe
  assert.equal(zero.statusCode, 206); assert.equal(zero.rawPayload.length, 2);
  const bad = await f.inject({ url, headers: { range: `bytes=${big.length + 5}-` } });
  assert.equal(bad.statusCode, 416); assert.equal(bad.headers['content-range'], `bytes */${big.length}`);
  const dl = await f.inject(`${url}?dl=1`);
  assert.equal(dl.headers['content-type'], 'application/octet-stream'); assert.match(dl.headers['content-disposition'], /^attachment/);
  // video
  const v = await up({ filename: 'clip.mp4', project: 'Voice', title: 'clip' }, Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(300)]));
  const vr = await f.inject({ url: `/api/v1/library/${v.item.id}/file`, headers: { range: 'bytes=0-9' } });
  assert.equal(vr.statusCode, 206); assert.equal(vr.headers['content-type'], 'video/mp4');
  // text is a download type: never served inline as a page, but its first bytes can still be ranged for the viewer
  const t = await up({ filename: 'a.log', project: 'Voice', title: 'log' }, 'hello <script>alert(1)</script>\n');
  const tr = await f.inject({ url: `/api/v1/library/${t.item.id}/file`, headers: { range: 'bytes=0-4' } });
  assert.equal(tr.statusCode, 206); assert.equal(tr.headers['content-type'], 'application/octet-stream'); assert.equal(tr.payload, 'hello');
});

test('the open share page may play media, and ranges work on /s/', async () => {
  const { up, f } = await app();
  const j = await up({ filename: 'trial.wav', project: 'Voice', title: 'trial' }, Buffer.concat([WAV, Buffer.alloc(900, 2)]));
  const s = (await f.inject({ method: 'POST', url: `/api/v1/library/${j.item.id}/share`, payload: { days: 1 } })).json();
  const tok = s.token;
  const page = await f.inject(`/s/${tok}`);
  assert.match(page.headers['content-security-policy'], /media-src 'self'/);
  assert.match(page.body, /&#34;view&#34;:&#34;audio&#34;/); assert.match(page.body, /listUrl/);
  const r = await f.inject({ url: `/s/${tok}/file`, headers: { range: 'bytes=0-3' } });
  assert.equal(r.statusCode, 206); assert.equal(r.payload, 'RIFF'); assert.equal(r.headers['content-type'], 'audio/wav');
});

// ---------------------------------------------------------------- archives ---
function fixtures() {
  // Everything lives under one private base, deep enough that a '../../' escape would still land inside it.
  const base = mkdtempSync(join(tmpdir(), 'arch-'));
  const dir = join(base, 'x', 'src'); const out = join(base, 'x', 'out');
  mkdirSync(dir, { recursive: true }); mkdirSync(out);
  writeFileSync(join(dir, 'readme.txt'), 'hello');
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'Game.x86_64'), Buffer.alloc(300000, 5), { mode: 0o755 });
  writeFileSync(join(dir, 'bin', 'libfoo.so'), Buffer.alloc(1000, 5));
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { cwd: dir }); assert.equal(r.status, 0, `${cmd}: ${r.stderr}`); };
  run('python3', ['-I', '-c', `import zipfile,sys;z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED);[z.write(n) for n in ['readme.txt','bin/Game.x86_64','bin/libfoo.so']];z.writestr('../../evil.txt','zip-slip');z.close()`, join(out, 'a.zip')]);
  run('tar', ['-cf', join(out, 'a.tar'), 'readme.txt', 'bin']);
  run('tar', ['-czf', join(out, 'a.tar.gz'), 'readme.txt', 'bin']);
  return { base, out };
}

test('listArchive: zip, tar, tar.gz list names and sizes; a program build is flagged; nothing is extracted', async (t) => {
  const { base, out } = fixtures();
  // Its own temp dir while listing: the system one is shared with every other test and process.
  const scratch = join(base, 'tmp'); mkdirSync(scratch);
  const tree = () => readdirSync(base, { recursive: true }).sort();
  const before = tree();
  const saved = process.env.TMPDIR; process.env.TMPDIR = scratch;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  for (const [n, fmt] of [['a.zip', 'zip'], ['a.tar', 'tar'], ['a.tar.gz', 'tar.gz']]) {
    const l = await D.listArchive(join(out, n));
    assert.equal(l.format, fmt, n);
    const names = l.entries.map((e) => e.name);
    assert.ok(names.includes('readme.txt'), `${n}: ${names}`);
    assert.equal(l.entries.find((e) => e.name === 'readme.txt').size, 5);
    assert.equal(l.entries.find((e) => e.name.endsWith('Game.x86_64')).size, 300000);
    assert.match(l.binary, /binary build/, `${n} is flagged`);
    assert.equal(l.truncated, false);
  }
  const z = await D.listArchive(join(out, 'a.zip'));
  assert.ok(z.entries.some((e) => e.name === '../../evil.txt'), 'a hostile name is only listed, as text');
  assert.deepEqual(tree(), before, 'no files were created by listing');
});

test('listArchive: an archive of plain files is not flagged; a damaged one says so; the list is capped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arch2-')); const src = mkdtempSync(join(tmpdir(), 'arch2-src-'));
  for (let i = 0; i < 2100; i++) writeFileSync(join(src, `f${i}.dxf`), 'x');
  assert.equal(spawnSync('tar', ['-cf', join(dir, 'many.tar'), '-C', src, '.']).status, 0);
  const l = await D.listArchive(join(dir, 'many.tar'));
  assert.equal(l.binary, null); assert.equal(l.entries.length, D.ARCHIVE_LIMITS.listed); assert.ok(l.total >= 2100); assert.equal(l.truncated, true);
  writeFileSync(join(dir, 'bad.zip'), Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(100, 1)]));
  await assert.rejects(D.listArchive(join(dir, 'bad.zip')), /not a readable zip/);
  writeFileSync(join(dir, 'bad.tar'), Buffer.alloc(2048, 65));
  await assert.rejects(D.listArchive(join(dir, 'bad.tar')), /bad header/);
});

test('list route: archives list, other files 404, unreadable is a visible 422, strangers get 404', async () => {
  const { up, f } = await app(); const { out } = fixtures();
  const { readFileSync } = await import('node:fs');
  const a = await up({ filename: 'a.zip', project: 'B', title: 'zip' }, readFileSync(join(out, 'a.zip')));
  const l = await f.inject(`/api/v1/library/${a.item.id}/list`);
  assert.equal(l.statusCode, 200); assert.ok(l.json().entries.length >= 3); assert.match(l.json().binary, /binary build/);
  const t = await up({ filename: 'a.txt', project: 'B', title: 'txt' }, 'x');
  assert.equal((await f.inject(`/api/v1/library/${t.item.id}/list`)).statusCode, 404);
  const bad = await up({ filename: 'broken.zip', project: 'B', title: 'broken' }, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(100, 1)]));
  const br = await f.inject(`/api/v1/library/${bad.item.id}/list`);
  assert.equal(br.statusCode, 422); assert.match(br.json().reason, /could not be listed/);
  assert.equal((await f.inject({ url: `/api/v1/library/${a.item.id}/list`, headers: { 'x-role': 'other' } })).statusCode, 404);
});

// ---------------------------------------------------------------- client ---
test('client: CSV parsing and the table are text only and capped', () => {
  assert.deepEqual(R.parseDelimited('a,b\n"x,1","he said ""hi"""\r\nlast,'), [['a', 'b'], ['x,1', 'he said "hi"'], ['last', '']]);
  assert.deepEqual(R.parseDelimited('a\tb\n1\t2', '\t'), [['a', 'b'], ['1', '2']]);
  assert.equal(R.separatorFor('.tsv', 'a,b'), '\t'); assert.equal(R.separatorFor('.csv', 'a;b;c'), ';'); assert.equal(R.separatorFor('.csv', 'a,b'), ',');
  const html = R.tableHtml([['h<img onerror=x>', 'b'], ['<script>alert(1)</script>', '2']], V.esc);
  assert.ok(!/<script|<img/i.test(html), 'cell text is escaped'); assert.match(html, /&#60;script&#62;/);
  const rows = [['h'], ...Array.from({ length: 900 }, (_, i) => [String(i)])];
  const t = R.tableHtml(rows, V.esc);
  assert.equal((t.match(/<tr>/g) || []).length, R.TEXT_LIMITS.rows);   // header row + rows-1 body rows
  assert.match(t, /Showing 500 of 901 rows/);
});

test('client: filter chips, labels and icons cover the new types; the viewer wires every reader', () => {
  const cats = V.CATS.map(([c]) => c);
  for (const c of ['audio', 'video', 'text', 'archive']) assert.ok(cats.includes(c), c);
  assert.deepEqual([V.TYPE_LABEL.audio, V.TYPE_LABEL.video, V.TYPE_LABEL.text, V.TYPE_LABEL.archive], ['Audio', 'Video', 'Text', 'Archive']);
  for (const c of ['audio', 'video', 'text', 'archive']) assert.ok(V.typeIcon(c) !== V.typeIcon('other'), `${c} has its own icon`);
  const items = [{ head: { category: 'audio', note: '', tags: [], filename: 'a.wav' }, title: 'a', project: 'P' }, { head: { category: 'text', note: '', tags: [], filename: 'b.log' }, title: 'b', project: 'P' }];
  assert.match(V.chipsHtml(items, 'all'), /Audio <i>1<\/i>/); assert.match(V.chipsHtml(items, 'all'), /Text <i>1<\/i>/);
  assert.equal(V.filterItems(items, { cat: 'audio' }).length, 1);
});

test('client: mountViewer renders <audio>/<video> with controls (playsinline for video) and a clear message for programs and Office files', () => {
  const mk = () => { const h = { innerHTML: '', querySelector: () => ({ addEventListener() {} }) }; return h; };
  const o = { ext: '.wav', filename: 'a.wav', size: 2048, file: '/f', download: '/f?dl=1' };
  let h = mk(); V.mountViewer(h, { ...o, view: 'audio', category: 'audio' });
  assert.match(h.innerHTML, /<audio controls preload="metadata" src="\/f">/);
  h = mk(); V.mountViewer(h, { ...o, ext: '.mp4', view: 'video', category: 'video' });
  assert.match(h.innerHTML, /<video controls playsinline preload="metadata" src="\/f">/);
  h = mk(); V.mountViewer(h, { ...o, ext: '.x86_64', view: 'binary', category: 'other' });
  assert.match(h.innerHTML, /binary build\. It cannot be previewed/);
  h = mk(); V.mountViewer(h, { ...o, ext: '.docx', view: 'office', category: 'other' });
  assert.match(h.innerHTML, /DOCX documents are not previewed here yet/);
});

// ------------------------------------------------------------ projects ---
test('delete project: exact name only, typed confirmation, every item/revision/file/share goes, space is freed, audited', async () => {
  const { up, f, lib, audit, data } = await app();
  const a = await up({ filename: 'one.txt', project: 'Voice', title: 'one' }, 'aaaaaaaaaa');
  await up({ filename: 'one.txt', project: 'Voice', title: 'one' }, 'bbbbbbbbbbbbbbbbbbbb');   // revision 2
  const b = await up({ filename: 'two.wav', project: 'Voice', title: 'two' }, WAV);
  const keep = await up({ filename: 'k.txt', project: 'Voice Extra', title: 'keep' }, 'keepme');
  const low = await up({ filename: 'l.txt', project: 'voice', title: 'low' }, 'lowercase');
  const same = await up({ filename: 'shared.txt', project: 'Elsewhere', title: 'dup' }, 'aaaaaaaaaa');   // same bytes as one.txt rev 1: its blob must survive
  await f.inject({ method: 'POST', url: `/api/v1/library/${b.item.id}/share`, payload: { days: 7 } });
  const sum = (await f.inject('/api/v1/library/projects/summary?name=Voice')).json();
  assert.deepEqual([sum.items, sum.revisions, sum.bytes], [2, 3, 10 + 20 + WAV.length]);
  assert.equal((await f.inject('/api/v1/library/projects/summary?name=Voi')).statusCode, 404, 'no prefix match');
  // a wrong or missing confirmation deletes nothing
  for (const url of ['/api/v1/library/projects?name=Voice', '/api/v1/library/projects?name=Voice&confirm=voice', '/api/v1/library/projects?name=Voice&confirm=Voice%20']) {
    const r = await f.inject({ method: 'DELETE', url }); assert.equal(r.statusCode, 400, url); assert.equal(r.json().error, 'confirm_mismatch');
  }
  assert.equal(lib.list().length, 5);
  assert.equal((await f.inject({ method: 'DELETE', url: '/api/v1/library/projects?name=Voice&confirm=Voice', headers: { 'x-role': 'other' } })).statusCode, 404, 'Devon only');
  const bundleTok = null; void bundleTok;
  const shareRow = lib.db.prepare('SELECT COUNT(*) AS n FROM shares').get().n; assert.equal(shareRow, 1);
  const r = await f.inject({ method: 'DELETE', url: '/api/v1/library/projects?name=Voice&confirm=Voice' });
  assert.equal(r.statusCode, 200, r.body);
  const out = r.json();
  assert.deepEqual([out.project, out.items, out.revisions], ['Voice', 2, 3]);
  assert.equal(out.freed_bytes, 20 + WAV.length, 'the shared blob (same bytes in another project) is not freed');
  assert.deepEqual(lib.list().map((i) => i.title).sort(), ['dup', 'keep', 'low']);
  assert.equal(lib.db.prepare('SELECT COUNT(*) AS n FROM shares').get().n, 0, 'share links went with it');
  assert.equal((await f.inject(`/api/v1/library/${a.item.id}`)).statusCode, 404);
  assert.equal(existsSync(lib.blobPath(same.rev.sha256)), true); assert.equal(existsSync(lib.blobPath(b.rev.sha256)), false);
  assert.equal((await f.inject({ method: 'DELETE', url: '/api/v1/library/projects?name=Voice&confirm=Voice' })).statusCode, 404, 'already gone');
  const au = audit.filter((e) => e.method === 'DELETE /api/v1/library/projects');
  assert.equal(au.length, 1); assert.deepEqual([au[0].params.project, au[0].params.items, au[0].params.freed_bytes], ['Voice', 2, out.freed_bytes]); assert.equal(au[0].decision, 'allow');
  void keep; void low; void data;
});

test('client: the delete-project panel stays off until the exact name is typed', () => {
  const d = { name: 'Voice <b>', summary: { items: 3, revisions: 5, bytes: 3 * 1048576 }, typed: '', err: null, busy: false };
  let h = projDelHtml(d);
  assert.match(h, /3 items \(5 versions\)/); assert.match(h, /3\.0 MB/); assert.match(h, /cannot be undone/); assert.match(h, /data-projgo disabled/);
  assert.ok(!h.includes('<b>') || h.includes('<b>Delete the project'), 'the name is escaped'); assert.match(h, /Voice &#60;b&#62;/);
  h = projDelHtml({ ...d, typed: 'voice <b>' }); assert.match(h, /data-projgo disabled/, 'case matters');
  h = projDelHtml({ ...d, typed: 'Voice <b>' }); assert.ok(!/data-projgo disabled/.test(h));
  assert.match(projDelHtml({ ...d, summary: null, err: 'down' }), /down/);
});
