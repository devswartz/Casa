/*
 * The Docs reader (src/docs.ts, src/docs-routes.ts, web/assets/docs-md.js,
 * scripts/casa-doc; docs/docs-reader.md).
 *
 * Asserted: the path resolver refuses traversal, dotfiles, other extensions,
 * symlinks out of a root, oversized files and unknown roots (all as 404); the
 * listing; admin-only routes (404 for anyone else); publish validates and is
 * idempotent by name; images are served with a sandbox CSP; the renderer's
 * tables, code, task lists, images (relative paths resolved), links, outline,
 * and that raw HTML and hostile URLs cannot become script.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import Fastify from 'fastify';

const { Docs, parseRoots, titleOf, LIMITS } = await import('../dist/docs.js');
const { registerDocsRoutes } = await import('../dist/docs-routes.js');
const { renderDoc, classifyUrl, sanitizeHtml, slugify, resolveRel } = await import('../web/assets/docs-md.js');
const { parseDocsRoute, docsListHtml, outlineHtml } = await import('../web/assets/docs-view.js').catch(() => ({}));

function make() {
  const dir = mkdtempSync(join(tmpdir(), 'docs-'));
  const repo = join(dir, 'repo'); const data = join(dir, 'data'); const extra = join(dir, 'handoffs'); const secret = join(dir, 'secret');
  for (const d of [repo, join(repo, 'img'), join(repo, 'sub'), join(repo, '.git'), extra, secret, data]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repo, 'a.md'), '# Alpha doc\n\ntext');
  writeFileSync(join(repo, 'sub/b.markdown'), 'no heading here');
  writeFileSync(join(repo, 'note.txt'), 'plain');
  writeFileSync(join(repo, 'img/p.png'), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(repo, 'code.js'), 'x');
  writeFileSync(join(repo, '.hidden.md'), '# hidden');
  writeFileSync(join(repo, '.git/c.md'), '# git');
  writeFileSync(join(secret, 's.md'), '# secret');
  symlinkSync(join(secret, 's.md'), join(repo, 'link.md'));
  symlinkSync(secret, join(repo, 'linkdir'));
  writeFileSync(join(extra, 'h.md'), '# Handoff one');
  const docs = new Docs({ repoDir: repo, dataDir: data, extra: [{ key: 'handoffs', label: 'handoffs', dir: extra }, { key: 'repo', label: 'evil', dir: secret }] });
  return { dir, repo, data, docs, secret };
}

test('resolver: reads allowed files, refuses everything else with the same 404', async () => {
  const { docs, repo } = make();
  assert.equal((await docs.read('repo/a.md')).title, 'Alpha doc');
  assert.equal((await docs.read('repo/sub/b.markdown')).title, 'b');
  assert.equal((await docs.read('handoffs/h.md')).text, '# Handoff one');
  assert.equal((await docs.readImage('repo/img/p.png')).type, 'image/png');
  const refuse = async (id, why) => assert.rejects(() => docs.read(id), (e) => e.status === 404 && e.code === 'not_found', `${why}: ${id}`);
  await refuse('repo/../secret/s.md', 'traversal');
  await refuse('repo/sub/../a.md', 'dot-dot even when it lands inside');
  await refuse('repo//a.md', 'empty segment');
  await refuse('repo/./a.md', 'dot segment');
  await refuse('repo/%2e%2e/a.md', 'encoded dots are not decoded, so no such file');
  await refuse('repo/a.md\0.png', 'NUL');
  await refuse('repo\\a.md', 'backslash');
  await refuse('/etc/passwd', 'absolute');
  await refuse('repo/.hidden.md', 'dotfile');
  await refuse('repo/.git/c.md', 'dot directory');
  await refuse('repo/code.js', 'extension');
  await refuse('repo/link.md', 'symlink out of the root');
  await refuse('repo/linkdir/s.md', 'symlinked directory out of the root');
  await refuse('nope/a.md', 'unknown root');
  await refuse('repo', 'no path');
  await refuse('repo/missing.md', 'missing');
  await refuse('repo/sub', 'directory');
  await refuse(undefined, 'undefined'); await refuse(42, 'number'); await refuse('x'.repeat(500), 'long');
  // an image is not a text doc and a text doc is not an image
  await assert.rejects(() => docs.read('repo/img/p.png'), (e) => e.status === 404);
  await assert.rejects(() => docs.readImage('repo/a.md'), (e) => e.status === 404);
  // the duplicate "repo" root from config is ignored: the first one wins
  assert.equal(docs.roots.filter((r) => r.key === 'repo').length, 1);
  // size limit
  writeFileSync(join(repo, 'big.md'), 'x'.repeat(LIMITS.textBytes + 1));
  await assert.rejects(() => docs.read('repo/big.md'), (e) => e.status === 413);
});

test('listing: text docs only, no hidden/symlinked, titles, newest first; a missing root is reported', async () => {
  const { docs } = make();
  const l = await docs.list();
  const ids = l.docs.map((d) => d.id).sort();
  assert.deepEqual(ids, ['handoffs/h.md', 'repo/a.md', 'repo/note.txt', 'repo/sub/b.markdown']);
  assert.equal(l.docs.find((d) => d.id === 'repo/a.md').title, 'Alpha doc');
  assert.equal(l.truncated, false);
  const gone = new Docs({ repoDir: '/nonexistent/x', dataDir: mkdtempSync(join(tmpdir(), 'd-')) });
  const g = await gone.list();
  assert.deepEqual(g.docs, []);
  assert.equal(g.roots.find((r) => r.key === 'repo').ok, false);       // fails visibly, not as an empty list
  assert.equal(g.roots.find((r) => r.key === 'published').ok, true);   // not created yet is fine
});

test('parseRoots: key=/abs, bad entries are reported', () => {
  const r = parseRoots('handoffs=/home/agent/handoffs; proj=/x/y\nBad Key=/z;rel=relative/path;noequals');
  assert.deepEqual(r.roots.map((x) => [x.key, x.dir]), [['handoffs', '/home/agent/handoffs'], ['proj', '/x/y']]);
  assert.equal(r.problems.length, 3);
  assert.deepEqual(parseRoots(undefined), { roots: [], problems: [] });
});

test('titleOf: first h1/h2, markup stripped, else the file name', () => {
  assert.equal(titleOf('intro\n\n## **Bold** `title` ##\n', 'x.md'), 'Bold title');
  assert.equal(titleOf('no heading', 'my-notes_v2.md'), 'my notes v2');
});

async function app({ allow = true } = {}) {
  const m = make();
  const a = Fastify();
  const audits = [];
  registerDocsRoutes(a, { docs: m.docs, audit: { log: (e) => audits.push(e) }, canView: () => allow, publicBase: 'https://home.example' });
  return { ...m, a, audits };
}

test('routes: admin-only. Anyone else gets 404 on every route, including publish', async () => {
  const { a, data } = await app({ allow: false });
  for (const [method, url, payload] of [['GET', '/api/v1/docs'], ['GET', '/api/v1/docs/file?id=repo/a.md'], ['GET', '/api/v1/docs/raw?id=repo/img/p.png'], ['POST', '/api/v1/docs', { text: 'x' }]]) {
    const r = await a.inject({ method, url, payload });
    assert.equal(r.statusCode, 404, url);
  }
  assert.equal(existsSync(join(data, 'docs')), false, 'nothing was written');
});

test('routes: list, file, raw image with a sandbox CSP, errors with a reason', async () => {
  const { a } = await app();
  const l = (await a.inject('/api/v1/docs')).json();
  assert.ok(l.docs.some((d) => d.id === 'repo/a.md'));
  const f = (await a.inject('/api/v1/docs/file?id=repo%2Fa.md')).json();
  assert.equal(f.title, 'Alpha doc'); assert.match(f.text, /text/);
  const i = await a.inject('/api/v1/docs/raw?id=repo%2Fimg%2Fp.png');
  assert.equal(i.statusCode, 200);
  assert.equal(i.headers['content-type'], 'image/png');
  assert.match(i.headers['content-security-policy'], /sandbox/);
  assert.equal(i.headers['x-content-type-options'], 'nosniff');
  assert.equal((await a.inject('/api/v1/docs/file?id=repo%2F..%2Fsecret%2Fs.md')).statusCode, 404);
  assert.equal((await a.inject('/api/v1/docs/file')).statusCode, 404);
  assert.equal((await a.inject('/api/v1/docs/raw?id=repo%2Fa.md')).statusCode, 404);
});

test('publish: stores text + metadata, returns id and link, lists it, is audited; same name replaces', async () => {
  const { a, audits, data } = await app();
  const r = await a.inject({ method: 'POST', url: '/api/v1/docs', payload: { title: 'Map handoff', text: '# Hello\n\nworld', source: 'manager 3e17', name: 'map-handoff' } });
  assert.equal(r.statusCode, 201);
  const b = r.json();
  assert.equal(b.id, 'published/map-handoff.md');
  assert.equal(b.link, 'https://home.example/#docs/published/map-handoff.md');
  assert.equal(readFileSync(join(data, 'docs/map-handoff.md'), 'utf8'), '# Hello\n\nworld');
  const f = (await a.inject('/api/v1/docs/file?id=published%2Fmap-handoff.md')).json();
  assert.equal(f.title, 'Map handoff'); assert.equal(f.source, 'manager 3e17'); assert.ok(f.published_at > 0);
  const l = (await a.inject('/api/v1/docs')).json();
  assert.equal(l.docs.filter((d) => d.root === 'published').length, 1, 'the .json sidecar is not a document');
  assert.equal(l.docs[0].id, 'published/map-handoff.md', 'newest first');
  const r2 = await a.inject({ method: 'POST', url: '/api/v1/docs', payload: { title: 'Map handoff v2', text: 'second', name: 'map-handoff.md' } });
  assert.equal(r2.statusCode, 200);
  assert.equal((await a.inject('/api/v1/docs/file?id=published%2Fmap-handoff.md')).json().text, 'second');
  assert.equal(audits.length, 2);
  assert.equal(audits[0].method, 'POST /api/v1/docs');
  assert.ok(!JSON.stringify(audits).includes('world'), 'the text is not copied into the audit log');
});

test('publish: without a name the id comes from time, title and content; bad input is a 400/413', async () => {
  const { a } = await app();
  const post = (payload) => a.inject({ method: 'POST', url: '/api/v1/docs', payload });
  const one = (await post({ title: 'My Great Doc!', text: 'a' })).json();
  assert.match(one.id, /^published\/\d{8}-\d{4}-my-great-doc-[0-9a-f]{6}\.md$/);
  const two = (await post({ title: 'My Great Doc!', text: 'b' })).json();
  assert.notEqual(one.id, two.id);
  assert.equal((await a.inject('/api/v1/docs/file?id=' + encodeURIComponent(one.id))).json().title, 'My Great Doc!');
  assert.equal((await post({ text: '# From heading\nx' })).statusCode, 201);
  assert.equal((await post({ text: '' })).statusCode, 400);
  assert.equal((await post({})).statusCode, 400);
  assert.equal((await post({ text: 'x', title: 't'.repeat(201) })).statusCode, 400);
  for (const name of ['../x', 'a/b', '.hidden', 'a b', 'a..b', 'x'.repeat(90)]) assert.equal((await post({ text: 'x', name })).statusCode, 400, name);
  assert.equal((await post({ text: 'x'.repeat(LIMITS.publishBytes + 1) })).statusCode, 413);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/docs', headers: { 'content-type': 'application/json' }, payload: '[1]' })).statusCode, 400);
});

// ------------------------------------------------------------------ renderer
const R = (t, id = 'repo/d/x.md') => renderDoc(t, { id });

test('render: tables are wrapped for horizontal scroll, with alignment and escaped pipes', () => {
  const { html } = R('| a | b | c |\n|:--|:-:|--:|\n| 1 | `x\\|y` | **3** |\n| only |\n');
  assert.match(html, /<div class="dtbl"><table><thead>/);
  assert.match(html, /<th style="text-align:left">a<\/th><th style="text-align:center">b<\/th><th style="text-align:right">c<\/th>/);
  assert.match(html, /<td style="text-align:center"><code>x\|y<\/code><\/td><td style="text-align:right"><b>3<\/b><\/td>/);
  assert.equal((html.match(/<tr>/g) || []).length, 3);
  assert.equal((html.match(/<td /g) || []).length, 6, 'short rows are padded');
});

test('render: fenced code is escaped verbatim (markdown inside is not parsed), with a language class', () => {
  const { html } = R('```ts\nconst a = "<b>" & **x**;\n\n# not a heading\n```\n\n~~~\ntilde\n~~~\n');
  assert.match(html, /<pre class="code"><code class="lang-ts">const a = &quot;&lt;b&gt;&quot; &amp; \*\*x\*\*;\n\n# not a heading<\/code><\/pre>/);
  assert.match(html, /<code>tilde<\/code>/);
  assert.doesNotMatch(html, /<h1/);
});

test('render: task lists, nested lists, ordered start, blockquote, hr, emphasis, strike, autolink', () => {
  const { html } = R('- [x] done\n- [ ] todo\n  - nested\n\n3. three\n4. four\n\n> quote *em*\n\n---\n\n~~gone~~ and https://example.com/a?b=1, <https://x.y>\n');
  assert.match(html, /<li class="task"><input type="checkbox" disabled checked> done<\/li>/);
  assert.match(html, /<li class="task"><input type="checkbox" disabled> todo\n?<ul><li>nested<\/li><\/ul>/);
  assert.match(html, /<ol start="3"><li>three<\/li><li>four<\/li><\/ol>/);
  assert.match(html, /<blockquote><p>quote <i>em<\/i><\/p><\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.match(html, /<s>gone<\/s>/);
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=1" target="_blank" rel="noopener noreferrer">https:\/\/example.com\/a\?b=1<\/a>,/);
});

test('render: images and links resolve against the doc; leaving the root is a dead link, not a URL', () => {
  const { html } = R('![arch](img/a%20b.png "T") [other](../o.md#sec) [code](../src/x.ts) [up](../../../etc/passwd) [ext](https://e.com) [anch](#top)', 'repo/d/x.md');
  assert.match(html, /<img src="\/api\/v1\/docs\/raw\?id=repo%2Fd%2Fimg%2Fa%20b\.png" alt="arch" title="T" loading="lazy">/);
  assert.match(html, /<a href="#docs\/repo\/o\.md" data-frag="sec">other<\/a>/);
  assert.match(html, /<span class="dead"[^>]*>code<\/span>/);
  assert.match(html, /<span class="dead"[^>]*>up<\/span>/);
  assert.match(html, /<a href="https:\/\/e\.com" target="_blank" rel="noopener noreferrer">ext<\/a>/);
  assert.match(html, /<a href="#docs-anchor" data-anchor="top">anch<\/a>/);
  assert.equal(resolveRel('repo/a.md', '../x.md'), null);
  assert.equal(resolveRel('repo/a/b.md', '../x.md'), 'repo/x.md');
  assert.equal(resolveRel('repo/a/b.md', '/x/y.md'), 'repo/x/y.md');
});

test('render: raw HTML is allowlisted — scripts, handlers, javascript:/data: URLs and iframes never survive', () => {
  const evil = [
    '<script>alert(1)</script>', '<SCRIPT SRC=//x.y/a.js></SCRIPT>', '<img src=x onerror=alert(1)>', '<img src="javascript:alert(1)">',
    '<a href="javascript:alert(1)">x</a>', '<a href="  JaVa\tScRiPt:alert(1)">x</a>', '<a href="java&#x09;script:alert(1)">x</a>', '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<iframe src="https://evil"></iframe>', '<svg onload=alert(1)><circle/></svg>', '<style>body{display:none}</style>', '<div onclick="x()" style="x">y</div>',
    '[x](javascript:alert(1))', '[x](  javascript:alert(1))', '![x](javascript:alert(1))', '![x](data:image/svg+xml;base64,AAAA)', '[x](vbscript:x)', '<form action=x><input></form>',
    '<object data=x></object>', '<math><mi xlink:href="javascript:alert(1)">x</mi></math>', '<a href="//evil.com">x</a>', '<!-- <script>alert(1)</script> -->',
  ];
  for (const e of evil) {
    for (const wrap of [(s) => s, (s) => `text ${s} text`, (s) => `| a |\n|---|\n| ${s} |`, (s) => `- ${s}`, (s) => `> ${s}`]) {
      const { html } = R(wrap(e));
      assert.doesNotMatch(html, /<script|<iframe|<style|<svg|<form|<object|<math|\son\w+\s*=|javascript:|vbscript:|data:|href="\/\//i, `${e}\n→ ${html}`);
    }
  }
  const ok = sanitizeHtml('<details open><summary>S</summary><p align="center">Hi <b>there</b> <a href="https://e.com" onclick="x">l</a><br><img src="https://e.com/i.png" width="100" height="x"></p></details>', { id: 'repo/a.md' });
  assert.match(ok, /<details open><summary>S<\/summary><p align="center">Hi <b>there<\/b> <a href="https:\/\/e.com" target="_blank" rel="noopener noreferrer">l<\/a><br><img src="https:\/\/e.com\/i.png" width="100" loading="lazy"><\/p><\/details>/);
});

test('render: classifyUrl scheme allowlist', () => {
  for (const u of ['javascript:x', 'JAVASCRIPT:x', ' \tjavascript:x', 'data:text/html,x', 'file:///etc/passwd', 'vbscript:x', '//host/p', 'blob:x', '']) assert.equal(classifyUrl(u, { id: 'repo/a.md' }).kind, 'dead', u);
  assert.equal(classifyUrl('mailto:a@b.c', {}).kind, 'external');
  assert.equal(classifyUrl('mailto:a@b.c', {}, true).kind, 'dead', 'an image cannot be a mailto');
  assert.equal(classifyUrl('p.png', { id: 'repo/a.md' }, true).kind, 'image');
  assert.equal(classifyUrl('p.png?x=1#y', { id: 'repo/a.md' }).kind, 'image');
  assert.equal(classifyUrl('%E0%A4%A', { id: 'repo/a.md' }).kind, 'dead', 'a malformed escape does not throw');
});

test('render: outline — ids are GitHub slugs, duplicates get -1, setext and closing hashes work, code is not a heading', () => {
  const r = R('# Title\n\n## Part *one*\n\nSetext\n---\n\n## Part one\n\n### 1.2 Where (it) comes from ##\n\n```\n# not\n```\n');
  assert.deepEqual(r.outline.map((o) => [o.level, o.id]), [[1, 'title'], [2, 'part-one'], [2, 'setext'], [2, 'part-one-1'], [3, '12-where-it-comes-from']]);
  assert.equal(r.outline[1].text, 'Part one');
  assert.match(r.html, /<h2 id="part-one">/);
  assert.equal(slugify('Hello, World! 2'), 'hello-world-2');
  assert.match(outlineHtml?.(r.outline) ?? '', /data-jump="part-one-1"/);
});

test('render: reference links, front matter, comments, and line breaks', () => {
  const r = R('---\ntitle: x\n---\n# H\n\nSee [the doc][d] and [d].\n\n<!-- hidden\nmulti -->\nline one  \nline two\n\n[d]: other.md "Title"\n');
  assert.doesNotMatch(r.html, /title: x|hidden/);
  assert.equal((r.html.match(/<a href="#docs\/repo\/d\/other\.md"/g) || []).length, 2);
  assert.match(r.html, /line one<br>\nline two/);
});

test('render: the real repo docs render, with an outline, and fast', async () => {
  for (const f of ['map-review.md', 'maintenance-layer.md']) {
    const t = readFileSync(new URL(`../docs/${f}`, import.meta.url), 'utf8');
    const t0 = Date.now();
    const r = renderDoc(t, { id: `repo/${f}` });
    assert.ok(Date.now() - t0 < 1500, `${f} took too long`);
    assert.ok(r.outline.length > 10, f);
    assert.doesNotMatch(r.html, /<script|\son\w+=/i);
  }
});

test('view helpers: route parsing keeps case and the fragment; the list groups, filters and falls back visibly', () => {
  assert.deepEqual(parseDocsRoute('docs'), null);
  assert.deepEqual(parseDocsRoute('#docs/repo/Map-Review.md#Sec'), { id: 'repo/Map-Review.md', frag: 'Sec' });
  assert.deepEqual(parseDocsRoute('docs/published/a%20b.md'), { id: 'published/a b.md', frag: '' });
  const data = { docs: [{ id: 'repo/a.md', root: 'repo', path: 'a.md', title: 'Alpha <b>', mtime: Date.now(), size: 2048 }, { id: 'published/h.md', root: 'published', path: 'h.md', title: 'Handoff', source: 'mgr', mtime: 0, published_at: Date.now(), size: 10 }],
    roots: [{ key: 'repo', label: 'Casa docs', ok: true }, { key: 'published', label: 'Published', ok: true }, { key: 'gone', label: 'Gone', ok: false }], truncated: false };
  const all = docsListHtml(data, { recent: [{ id: 'repo/a.md' }] });
  assert.match(all, /Recent/); assert.match(all, /Casa docs/); assert.match(all, /from mgr/);
  assert.match(all, /Gone is not readable/); assert.match(all, /Alpha &lt;b&gt;/);
  assert.match(docsListHtml(data, { q: 'handoff' }), /Handoff/);
  assert.doesNotMatch(docsListHtml(data, { q: 'handoff' }), /Alpha/);
  assert.match(docsListHtml(data, { q: 'zzz' }), /No document matches/);
});

test('scripts/casa-doc: sends text/title/name/source, prints the link, fails loudly otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cd-'));
  const fake = join(dir, 'api.sh');
  writeFileSync(fake, `#!/bin/bash\necho "$1 $2" > ${dir}/call\nprintf '%s' "$3" > ${dir}/body\nif [ -f ${dir}/fail ]; then echo '{"error":"too_large"}'; else echo '{"id":"published/x.md","link":"https://h/#docs/published/x.md"}'; fi\n`);
  chmodSync(fake, 0o755);
  const md = join(dir, 'n.md'); writeFileSync(md, '# Hi "quoted"\nü');
  const run = (...a) => spawnSync(join(process.cwd(), 'scripts/casa-doc'), a, { env: { ...process.env, CASA_API: fake }, encoding: 'utf8' });
  const ok = run(md, 'My title', '--name', 'n1', '--source', 'worker x');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'https://h/#docs/published/x.md');
  assert.equal(readFileSync(join(dir, 'call'), 'utf8').trim(), 'POST /api/v1/docs');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'body'), 'utf8')), { text: '# Hi "quoted"\nü', source: 'worker x', title: 'My title', name: 'n1' });
  assert.equal(run('/nonexistent.md').status, 2);
  const bin = join(dir, 'x.bin'); writeFileSync(bin, 'x');
  assert.equal(run(bin).status, 2);
  assert.equal(run().status, 2);
  writeFileSync(join(dir, 'fail'), '');
  const bad = run(md);
  assert.notEqual(bad.status, 0); assert.equal(bad.stdout, ''); assert.match(bad.stderr, /too_large/);
});
