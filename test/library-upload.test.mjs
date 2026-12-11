/*
 * Library upload from the web UI (web/assets/library-upload.js, wiring in library-view.js).
 * The server door is the agents' one (POST /api/v1/library, tested in library.test.mjs);
 * here: the query it is sent, per-file errors with the server's reason, the
 * "new version" message, progress, and the panel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const U = await import('../web/assets/library-upload.js');

class FakeXhr {
  constructor(status, body) { this.status = status; this.responseText = typeof body === 'string' ? body : JSON.stringify(body); this.headers = {}; this.upload = {}; }
  open(m, url) { this.method = m; this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(file) {
    this.sent = file;
    this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
    queueMicrotask(() => (this.fail ? this.onerror() : this.onload()));
  }
}
const file = (name, size = 10) => ({ name, size, type: '' });

test('titleOf: file name without the extension; dotfiles and no-extension names kept', () => {
  assert.equal(U.titleOf('plan.final.pdf'), 'plan.final');
  assert.equal(U.titleOf('README'), 'README');
  assert.equal(U.titleOf('C:\\x\\a b.step'), 'a b');
  assert.equal(U.titleOf('.env'), '.env');
});

test('uploadQuery: default project Uploads; title, note and tags only when given; saver recorded', () => {
  const q = new URLSearchParams(U.uploadQuery('a.pdf', { project: '  ', title: '', note: 'n', tags: 'x, y  z' }));
  assert.equal(q.get('filename'), 'a.pdf'); assert.equal(q.get('project'), 'Uploads');
  assert.equal(q.get('title'), null); assert.equal(q.get('note'), 'n'); assert.equal(q.get('tags'), 'x,y,z');
  assert.match(q.get('saved_by'), /web upload/);
  assert.equal(new URLSearchParams(U.uploadQuery('a&b=c.pdf', { project: 'P', title: 'T' })).get('filename'), 'a&b=c.pdf', 'special characters survive');
});

test('tooBig: empty and over the one-file cap are refused before sending', () => {
  assert.match(U.tooBig(file('a', 0), {}), /empty/);
  assert.match(U.tooBig(file('a', 600 * 1048576), { file_limit_bytes: 500 * 1048576 }), /up to 500\.0 MB/);
  assert.equal(U.tooBig(file('a', 5), { file_limit_bytes: 500 * 1048576 }), null);
});

test('pastedName: a pasted picture gets its own dated name', () => {
  assert.equal(U.pastedName({ name: 'image.png', type: 'image/png' }, new Date(2026, 11, 11, 9, 5, 7)), 'Pasted 2026-12-11 09-05-07.png');
  assert.match(U.pastedName({ name: '', type: 'image/jpeg' }), /\.jpg$/);
});

test('uploadFile: raw body, X-Casa, progress, and the result; a revision says so', async () => {
  const x = new FakeXhr(200, { created: false, item: { id: 'a'.repeat(16), project: 'Uploads', title: 'Bracket' }, rev: { n: 2 } });
  const seen = [];
  const f = file('bracket.stl');
  const out = await U.uploadFile(f, 'bracket.stl', { project: '' }, { makeXhr: () => x, onProgress: (a, b) => seen.push([a, b]) });
  assert.equal(x.method, 'POST'); assert.match(x.url, /^\/api\/v1\/library\?filename=bracket\.stl&project=Uploads/);
  assert.equal(x.headers['X-Casa'], '1'); assert.equal(x.headers['Content-Type'], 'application/octet-stream');
  assert.equal(x.sent, f, 'the File itself is sent, not read into memory');
  assert.deepEqual(seen, [[5, 10]]);
  assert.equal(U.resultText(out), 'Already in “Uploads”: saved as version 2 of “Bracket”');
  assert.equal(U.resultText({ ...out, created: true }), 'Saved to “Uploads”');
});

test('uploadFile: each failure is the server reason, never silent', async () => {
  const run = (status, body, fail) => { const x = new FakeXhr(status, body); x.fail = fail; return U.uploadFile(file('a.pdf'), 'a.pdf', {}, { makeXhr: () => x }); };
  await assert.rejects(run(413, { error: 'library_full', reason: 'The Library is 4 GB of 4 GB full.' }), /Library is 4 GB of 4 GB full/);
  await assert.rejects(run(413, { error: 'file_too_large', reason: 'This file is 600 MB; the limit is 500 MB.' }), /limit is 500 MB/);
  await assert.rejects(run(400, { error: 'invalid', reason: 'filename is not valid' }), /filename is not valid/);
  await assert.rejects(run(413, 'error code: 413'), /too large/);
  await assert.rejects(run(502, 'error code: 502'), /answered 502/);
  await assert.rejects(run(401, {}), /signed out/);
  await assert.rejects(run(404, {}), /not available/);
  await assert.rejects(run(0, '', true), /No connection/);
});

test('panelHtml: closed is empty; rows show title, progress, error with Retry, done with Open; fatal has no Retry', () => {
  const up = { open: false, project: 'Uploads', note: '', tags: '', files: [] };
  assert.equal(U.panelHtml(up), '');
  up.open = true;
  up.files = [
    { id: 1, name: 'a<b>.pdf', size: 2048, title: 'a', state: 'queued', pct: 0, msg: '' },
    { id: 2, name: 'big.step', size: 9e8, title: 'big', state: 'error', pct: 0, msg: 'Too big', fatal: true },
    { id: 3, name: 'c.png', size: 5, title: 'c', state: 'error', pct: 0, msg: 'The Library is full', fatal: false },
    { id: 4, name: 'd.md', size: 5, title: 'd', state: 'done', pct: 100, msg: 'Saved', link: '#library/abc' },
  ];
  const h = U.panelHtml(up, { projects: ['Garage'] });
  assert.ok(!h.includes('a<b>'), 'names are escaped');
  assert.match(h, /<option value="Garage">/);
  assert.match(h, /data-upretry="3"/); assert.ok(!/data-upretry="2"/.test(h));
  assert.match(h, /href="#library\/abc">Open/);
  assert.match(h, /data-uptitle="1"/);
  assert.match(h, /new version/);
  assert.match(h, /<button[^>]*data-upgo >Upload 2 files|data-upgo[^>]*>Upload 2 files/);
});

test('wiring: Upload button, drop and paste are in the Library view; assets are v=71', () => {
  const v = readFileSync(new URL('../web/assets/library-view.js', import.meta.url), 'utf8');
  for (const s of ['data-upbtn', "'drop'", "'paste'", 'library-upload.js?v=71', 'input.multiple|i.multiple']) assert.ok(new RegExp(s.replace('?', '\\?')).test(v), s);
  assert.ok(!/accept\s*=/.test(v), 'no accept filter, so a phone offers Photos and Files');
});
