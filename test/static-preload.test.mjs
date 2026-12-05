/* Stage 0 of docs/map-engine.md: the app shell lists app.js's whole static
   import graph as modulepreload hints (tag + Link header), text assets are
   served compressed, and this build's `?v=` URLs are immutable. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const S = await import('../dist/static.js');
const WEB = new URL('../web', import.meta.url).pathname;

function fakeReply() {
  const r = { code_: 0, h: {}, body: undefined };
  r.code = (c) => { r.code_ = c; return r; };
  r.header = (k, v) => { r.h[k.toLowerCase()] = v; return r; };
  r.send = (b) => { r.body = b; b?.destroy?.(); return r; };
  return r;
}
async function get(root, url, headers = {}) {
  const r = fakeReply();
  await S.serveStatic({ url, method: 'GET', headers }, r, root);
  return r;
}
function site(files) {
  const root = mkdtempSync(join(tmpdir(), 'casa-preload-'));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  return root;
}
const shell = (entry = '/assets/app.js?v=7') => `<!doctype html><html><head><title>t</title>\n</head><body><script type="module" src="${entry}"></script></body></html>`;

test('staticImports: every static form, multi-line lists, and nothing else', () => {
  const src = [
    "import './side.js?v=1';",
    "import { a, b } from './ab.js?v=1';",
    'import {',
    '  c,',
    '  d,',
    "} from \"./cd.js?v=1\";",
    "import * as ns from '../up.js';",
    "import def, { e } from './de.js';",
    "export { f } from './f.js';",
    "export * from './star.js';",
    "const lazy = () => import('./lazy.js?v=1');   // dynamic: stays lazy",
    ' * prose in a comment: import the thing from somewhere',
    "export const fromage = 'not an import';",
    "export function g() { return 'from'; }",
  ].join('\n');
  assert.deepEqual(S.staticImports(src), ['./side.js?v=1', './ab.js?v=1', './cd.js?v=1', '../up.js', './de.js', './f.js', './star.js']);
});

test('moduleGraph: entry first, each module once, cycles, missing files and other origins skipped, dynamic imports not followed', async () => {
  const root = site({
    'assets/app.js': "import './a.js?v=7';\nimport { b } from './b.js?v=7';\nimport 'https://cdn.example/x.js';\nimport('./lazy.js?v=7');",
    'assets/a.js': "import { b } from './b.js?v=7';\nimport './gone.js?v=7';",
    'assets/b.js': "import './a.js?v=7';\nimport '/assets/sub/c.js?v=7';",
    'assets/sub/c.js': "import '../../../../etc/passwd.js';\nexport const c = 1;",
    'assets/lazy.js': 'export const l = 1;',
  });
  const g = await S.moduleGraph(root, '/assets/app.js?v=7');
  assert.deepEqual(g.urls, ['/assets/app.js?v=7', '/assets/a.js?v=7', '/assets/b.js?v=7', '/assets/sub/c.js?v=7']);
  assert.equal(g.deps.length, 4);
});

test('the shell carries modulepreload tags in <head> and the same list as a Link header, compressed when asked', async () => {
  const root = site({ 'index.html': shell(), 'assets/app.js': "import './a.js?v=7';", 'assets/a.js': 'export {};' });
  const r = await get(root, '/');
  assert.equal(r.code_, 200);
  assert.equal(r.h['cache-control'], 'no-cache', 'the shell is never cached without revalidation');
  const html = r.body.toString();
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<link rel="modulepreload" href="\/assets\/app\.js\?v=7">\n<link rel="modulepreload" href="\/assets\/a\.js\?v=7">/);
  assert.equal(r.h.link, '</assets/app.js?v=7>; rel=modulepreload, </assets/a.js?v=7>; rel=modulepreload');
  // A deep link and /index.html get the same shell.
  assert.equal((await get(root, '/map/history')).body.toString(), html);
  assert.equal((await get(root, '/index.html')).body.toString(), html);
  const br = await get(root, '/', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.h['content-encoding'], 'br');
  assert.equal(br.h.vary, 'accept-encoding');
  assert.equal(brotliDecompressSync(br.body).toString(), html);
  const gz = await get(root, '/', { 'accept-encoding': 'gzip' });
  assert.equal(gz.h['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gz.body).toString(), html);
});

test('the preload list follows the files: an added import shows up on the next shell load', async () => {
  const root = site({ 'index.html': shell(), 'assets/app.js': 'export {};', 'assets/n.js': 'export {};' });
  assert.equal((await get(root, '/')).h.link, '</assets/app.js?v=7>; rel=modulepreload');
  writeFileSync(join(root, 'assets/app.js'), "import './n.js?v=7';");
  const later = new Date(Date.now() + 5000);
  utimesSync(join(root, 'assets/app.js'), later, later);
  assert.match((await get(root, '/')).h.link, /<\/assets\/n\.js\?v=7>; rel=modulepreload/);
});

test('CASA_MODULE_PRELOAD=off serves index.html as written', async () => {
  const root = site({ 'index.html': shell(), 'assets/app.js': 'export {};' });
  process.env.CASA_MODULE_PRELOAD = 'off';
  try {
    const r = await get(root, '/');
    assert.equal(r.body.toString(), shell());
    assert.equal(r.h.link, undefined);
  } finally {
    delete process.env.CASA_MODULE_PRELOAD;
  }
});

test('the real web/: hints cover exactly app.js\'s static graph at its own ?v=, rare views stay lazy', async () => {
  const sh = await S.appShell(WEB);
  const v = /app\.js\?v=([0-9a-f]+)/.exec(readFileSync(join(WEB, 'index.html'), 'utf8'))[1];
  assert.equal(sh.preload[0], `/assets/app.js?v=${v}`);
  assert.ok(sh.preload.length >= 20, `only ${sh.preload.length} modules hinted`);
  for (const u of sh.preload) assert.match(u, new RegExp(`^/assets/[\\w/-]+\\.js\\?v=${v}$`), `${u} would not match the URL the import resolves to`);
  for (const m of ['shell', 'icons', 'parts', 'map-view', 'map-tiles', 'claude-view', 'needs-view']) {
    assert.ok(sh.preload.includes(`/assets/${m}.js?v=${v}`), `${m}.js is not hinted`);
  }
  for (const m of ['docs-view', 'docs-md', 'history-view', 'smart-alerts-view', 'wrapped-view']) {
    assert.ok(!sh.preload.some((u) => u.startsWith(`/assets/${m}.js`)), `${m}.js should load on first use, not at start`);
  }
  // The modules app.js now loads on first use are still stamped, so the
  // Dockerfile's sed gives them this build's ?v= too.
  const app = readFileSync(join(WEB, 'assets/app.js'), 'utf8');
  for (const m of ['docs-view', 'history-view', 'smart-alerts-view', 'wrapped-view']) assert.match(app, new RegExp(`import\\('\\./${m}\\.js\\?v=\\d+'\\)`));
});

test('index.html preloads Leaflet for a #map deep link at the exact URL map-view.js loads', () => {
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  const mv = readFileSync(join(WEB, 'assets/map-view.js'), 'utf8');
  for (const f of ['leaflet.js', 'leaflet.css']) {
    const want = new RegExp(`/assets/vendor/${f.replace('.', '\\.')}\\?v=\\d+`);
    assert.equal(want.exec(html)?.[0], want.exec(mv)?.[0], `${f}: index.html and map-view.js disagree`);
  }
});

test('assets: brotli or gzip by Accept-Encoding, identity otherwise; small files and images left alone', async () => {
  const big = `export const s = ${JSON.stringify('casa '.repeat(2000))};\n`;
  const root = site({ 'assets/big.js': big, 'assets/tiny.js': 'export {};', 'assets/p.png': Buffer.alloc(4096, 1) });
  const br = await get(root, '/assets/big.js?v=7', { 'accept-encoding': 'gzip, br' });
  assert.equal(br.h['content-encoding'], 'br');
  assert.equal(brotliDecompressSync(br.body).toString(), big);
  assert.equal(Number(br.h['content-length']), br.body.length);
  assert.equal(br.h.vary, 'accept-encoding');
  assert.ok(br.h.etag, 'still validated');
  const gz = await get(root, '/assets/big.js?v=7', { 'accept-encoding': 'gzip, br;q=0' });
  assert.equal(gz.h['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gz.body).toString(), big);
  const plain = await get(root, '/assets/big.js?v=7', {});
  assert.equal(plain.h['content-encoding'], undefined);
  assert.equal(typeof plain.body.pipe, 'function', 'identity is streamed as before');
  assert.equal((await get(root, '/assets/tiny.js', { 'accept-encoding': 'br' })).h['content-encoding'], undefined);
  assert.equal((await get(root, '/assets/p.png', { 'accept-encoding': 'br' })).h['content-encoding'], undefined);
  // A 304 is still a 304.
  const again = await get(root, '/assets/big.js?v=7', { 'accept-encoding': 'br', 'if-none-match': br.h.etag });
  assert.equal(again.code_, 304);
});

test('pickEncoding honours q=0 and prefers br', () => {
  assert.equal(S.pickEncoding('gzip, deflate, br'), 'br');
  assert.equal(S.pickEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(S.pickEncoding('identity'), null);
  assert.equal(S.pickEncoding(undefined), null);
});

test('immutable only for THIS build\'s ?v= (web/asset-version); other versions and dev checkouts revalidate', async () => {
  const stamped = site({ 'asset-version': 'abcdef12\n', 'assets/a.js': 'export {};' });
  assert.equal((await get(stamped, '/assets/a.js?v=abcdef12')).h['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal((await get(stamped, '/assets/a.js?v=0badf00d')).h['cache-control'], 'no-cache', 'an old page after a deploy gets new bytes: never for good');
  assert.equal((await get(stamped, '/assets/a.js')).h['cache-control'], 'no-cache');
  assert.equal((await get(stamped, '/assets/a.js?x=abcdef12')).h['cache-control'], 'no-cache');
  const dev = site({ 'assets/a.js': 'export {};' });
  assert.equal((await get(dev, '/assets/a.js?v=59')).h['cache-control'], 'no-cache', 'no asset-version file: nothing is immutable');
  const junk = site({ 'asset-version': 'not a hash', 'assets/a.js': 'export {};' });
  assert.equal((await get(junk, '/assets/a.js?v=not%20a%20hash')).h['cache-control'], 'no-cache');
  assert.equal(S.assetVersion && typeof S.assetVersion, 'function');
});

test('Dockerfile writes web/asset-version from the same hash it stamps, and checks the preload list', () => {
  const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(docker, /echo "\$V" > web\/asset-version/);
  assert.match(docker, /appShell\('web'\)/);
});
