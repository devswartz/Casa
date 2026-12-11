import { createReadStream, promises as fs } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zc, gzip } from 'node:zlib';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Minimal static handler. A single-page app needs exactly this: real files
 * where they exist, index.html for every other path so client-side routes
 * survive a refresh and a deep link from a notification.
 */
export async function serveStatic(req: any, reply: any, root: string): Promise<unknown> {
  const urlPath = decodeURIComponent((req.url as string).split('?')[0] ?? '/');
  const rel = normalize(urlPath).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
  const candidate = resolve(join(root, rel));

  // Never serve outside the web root, whatever the path traversal attempt.
  if (!candidate.startsWith(resolve(root))) {
    return reply.code(403).send({ error: 'forbidden' });
  }

  try {
    const stat = await fs.stat(candidate);
    if (stat.isFile()) {
      if (candidate === resolve(root, 'index.html')) return sendShell(req, reply, root);
      const type = TYPES[extname(candidate)] ?? 'application/octet-stream';
      // Everything here is small and same-origin, and a stale asset after a
      // deploy is a far worse bug than a revalidation round-trip. The one
      // exception is a URL carrying THIS build's `?v=` (see assetVersion): its
      // bytes cannot change without the URL changing, so it is immutable.
      const cache = await isCurrentVersion(req.url as string, root) ? IMMUTABLE : 'no-cache';
      /* `no-cache` means "revalidate", and without a validator a revalidation
         is a full re-download: every Map open re-fetched ~860 KB of
         JavaScript (43 modules, Leaflet included) whenever the service worker
         was not in charge — first visit, an evicted worker, or a web view
         without one. A weak ETag from size and mtime turns each of those into
         a 304 with no body, and keeps the freshness rule exactly as it was. */
      const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
      reply.header('content-type', type).header('cache-control', cache).header('etag', etag)
        .header('last-modified', stat.mtime.toUTCString());
      const inm = req.headers?.['if-none-match'];
      if (COMPRESSIBLE.has(extname(candidate))) reply.header('vary', 'accept-encoding');
      if (typeof inm === 'string' && inm.split(',').some((v: string) => v.trim() === etag)) {
        return reply.code(304).send();
      }
      const enc = COMPRESSIBLE.has(extname(candidate)) && stat.size >= MIN_COMPRESS && stat.size <= MAX_COMPRESS
        ? pickEncoding(req.headers?.['accept-encoding']) : null;
      if (enc) {
        const body = await compressedFile(candidate, stat, enc);
        return reply.code(200).header('content-encoding', enc).header('content-length', String(body.length)).send(body);
      }
      return reply.code(200).send(createReadStream(candidate));
    }
  } catch {
    /* fall through to the SPA entry point */
  }

  /**
   * Clean URLs for real pages: `/privacy` serves `web/privacy.html` when that
   * file exists. Only ever a fallback — it fires after the exact-path lookup
   * above and before the SPA entry point, so it cannot shadow an asset or a
   * client-side route, and it does nothing unless the file is there.
   *
   * Apple requires a publicly reachable support URL and privacy policy URL,
   * and `/privacy` is a better thing to put in an App Store listing than
   * `/privacy.html`.
   */
  if (rel !== '' && !rel.includes('.') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const page = join(root, `${rel}.html`);
      const html = await fs.readFile(page);
      return reply.code(200)
        .header('content-type', TYPES['.html']!)
        .header('cache-control', 'public, max-age=300')
        .send(html);
    } catch {
      /* not a page either — fall through */
    }
  }

  /**
   * An asset request is NOT a client-side route. Falling back to index.html
   * for `/assets/gone.js` hands the browser HTML with a JS content type — a
   * confusing MIME error instead of a plain 404 — and, worse, makes a
   * deploy-verification check for a missing module pass.
   */
  if (rel.startsWith('assets/')) {
    return reply.code(404).send({ error: 'not_found' });
  }

  /**
   * Neither is a POST. A client-side route is something the browser NAVIGATES
   * to, which is only ever GET or HEAD; serving the app shell in reply to a
   * POST means an unmatched write answers 200.
   *
   * Found by measuring the reviewer-demo guard: `POST /auth/demo` on the live
   * instance returned 200 — not because the door existed, but because this
   * fallback answered. No session was issued and no password was read, so it
   * was harmless; it was also indistinguishable from success by status code,
   * which is the whole failure mode this app keeps tripping over. A write to a
   * route that does not exist should say so.
   */
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return reply.code(404).send({ error: 'not_found' });
  }

  return sendShell(req, reply, root);
}

/** The app shell (index.html), with its module preload hints. Never cached
    without revalidation: it is what names this build's `?v=`. */
async function sendShell(req: any, reply: any, root: string): Promise<unknown> {
  let shell: Shell;
  try {
    shell = await appShell(root);
  } catch {
    return reply.code(404).send({ error: 'no web UI is installed' });
  }
  reply.code(200).header('content-type', TYPES['.html']!).header('cache-control', 'no-cache').header('vary', 'accept-encoding');
  if (shell.link) reply.header('link', shell.link);
  const enc = pickEncoding(req.headers?.['accept-encoding']);
  if (enc) {
    const body = enc === 'br' ? shell.br : shell.gz;
    return reply.header('content-encoding', enc).header('content-length', String(body.length)).send(body);
  }
  return reply.send(shell.html);
}

/* ---------------------------------------------------------------------------
 * Module preload (docs/map-engine.md, Stage 0).
 *
 * app.js imports ~45 ES modules, and a browser only discovers a module's
 * imports after that module has arrived: without help, every level of the
 * import graph costs a round trip, and on a phone on LTE that waterfall was
 * most of the time to first paint. So the shell lists the WHOLE static import
 * graph of its entry module up front, as `<link rel="modulepreload">` tags in
 * <head> and the same list as a `Link:` header, and the browser fetches them
 * all at once.
 *
 * The graph is read from the files being served, not from a list kept by
 * hand or generated at build time: in the image those files have already been
 * stamped with the build's `?v=<hash>` (Dockerfile), so the hinted URLs are
 * byte-for-byte the URLs the imports resolve to (a mismatch would download
 * every module twice), and in a dev checkout they say `?v=72` and match just
 * the same. Dynamic `import()` is deliberately NOT followed: a lazily loaded
 * view stays lazy. It is recomputed whenever any file in the graph changes
 * (one stat per module per shell load, nothing per asset).
 * ------------------------------------------------------------------------- */

interface Shell { html: Buffer; br: Buffer; gz: Buffer; link: string; preload: string[]; deps: Array<[string, number]> }
const shells = new Map<string, Promise<Shell>>();

/** Static `import … from '…'`, `export … from '…'` and bare `import '…'`, at
    the start of a line (so prose in comments does not count). */
const STATIC_IMPORT = /^[ \t]*(?:import|export)\b(?:[^'"`;()]*?\bfrom)?[ \t]*['"]([^'"\n]+)['"]/gm;

export function staticImports(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(STATIC_IMPORT)) out.push(m[1]!);
  return out;
}

/** Every module reachable through static imports from `entry` (a root-relative
    URL such as `/assets/app.js?v=72`), entry first, each URL once, exactly as
    the browser will resolve it. Only same-origin `.js` files that exist under
    `root` are followed; anything else is left to the browser. */
export async function moduleGraph(root: string, entry: string): Promise<{ urls: string[]; deps: Array<[string, number]> }> {
  const base = 'http://casa.invalid';
  const urls: string[] = [];
  const deps: Array<[string, number]> = [];
  const seen = new Set<string>();
  const queue = [new URL(entry, base)];
  const top = resolve(root);
  while (queue.length) {
    const u = queue.shift()!;
    const key = u.pathname + u.search;
    if (seen.has(key)) continue;
    seen.add(key);
    if (u.origin !== base || extname(u.pathname) !== '.js') continue;
    const file = resolve(join(top, decodeURIComponent(u.pathname)));
    if (!file.startsWith(top + '/')) continue;
    let src: string, mtime: number;
    try {
      const st = await fs.stat(file);
      if (!st.isFile()) continue;
      src = await fs.readFile(file, 'utf8');
      mtime = st.mtimeMs;
    } catch {
      continue;
    }
    urls.push(key);
    deps.push([file, mtime]);
    for (const spec of staticImports(src)) {
      if (!/^(\.{1,2}\/|\/)/.test(spec)) continue;   // bare specifiers and other origins: not ours
      queue.push(new URL(spec, u));
    }
  }
  return { urls, deps };
}

const ENTRY = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/i;
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

async function buildShell(root: string): Promise<Shell> {
  const index = join(root, 'index.html');
  const st = await fs.stat(index);
  let html = await fs.readFile(index, 'utf8');
  const deps: Array<[string, number]> = [[index, st.mtimeMs]];
  let preload: string[] = [];
  const entry = ENTRY.exec(html)?.[1];
  // CASA_MODULE_PRELOAD=off serves index.html exactly as written (a switch to
  // rule this out quickly if a browser ever misbehaves with it).
  if (entry && entry.startsWith('/') && process.env.CASA_MODULE_PRELOAD !== 'off') {
    const g = await moduleGraph(root, entry);
    preload = g.urls;
    deps.push(...g.deps);
  }
  if (preload.length && html.includes('</head>')) {
    const tags = preload.map((u) => `<link rel="modulepreload" href="${escAttr(u)}">`).join('\n');
    html = html.replace('</head>', `<!-- The whole static import graph of ${escAttr(entry!)}, so it downloads in parallel (src/static.ts). -->\n${tags}\n</head>`);
  }
  const buf = Buffer.from(html);
  const [br, gz] = await Promise.all([brotli(buf, 11), gzipAsync(buf, { level: 9 })]);
  return { html: buf, br, gz, link: preload.map((u) => `<${encodeURI(u)}>; rel=modulepreload`).join(', '), preload, deps };
}

/** The shell for `root`, rebuilt when index.html or any module in the graph changed. */
export async function appShell(root: string): Promise<Shell> {
  const cached = shells.get(root);
  if (cached) {
    try {
      const s = await cached;
      const stale = await Promise.all(s.deps.map(async ([f, m]) => {
        try { return (await fs.stat(f)).mtimeMs !== m; } catch { return true; }
      }));
      if (!stale.some(Boolean)) return s;
    } catch { /* a failed build is retried */ }
  }
  const next = buildShell(root);
  shells.set(root, next);
  next.catch(() => { if (shells.get(root) === next) shells.delete(root); });
  return next;
}

/* ---------------------------------------------------------------------------
 * Compression. Fastify here has no compression plugin; Cloudflare compresses
 * on its way to the browser, but a phone on the LAN, the iOS shell pointed at
 * the box, and the tunnel hop itself all moved ~900 KB of raw JavaScript per
 * cold start. Text assets are compressed once per file version and kept in
 * memory (the whole web/ tree is ~1.5 MB raw, ~400 KB compressed): first a
 * fast brotli so no request waits on the slow setting, then quality 11 in the
 * background for every request after that.
 * ------------------------------------------------------------------------- */

const COMPRESSIBLE = new Set(['.js', '.mjs', '.css', '.html', '.json', '.svg', '.webmanifest']);
const MIN_COMPRESS = 1024;
const MAX_COMPRESS = 8 * 1024 * 1024;
const packed = new Map<string, { sig: string; body: Promise<Buffer> }>();

function brotli(buf: Buffer, quality: number): Promise<Buffer> {
  return brotliAsync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: quality, [zc.BROTLI_PARAM_SIZE_HINT]: buf.length } });
}

/** `br` if the client takes it, else `gzip`, else null (identity). */
export function pickEncoding(header: unknown): 'br' | 'gzip' | null {
  if (typeof header !== 'string') return null;
  const ok = (name: string) => header.split(',').some((part) => {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    if (token !== name) return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
  return ok('br') ? 'br' : ok('gzip') ? 'gzip' : null;
}

async function compressedFile(file: string, stat: { size: number; mtimeMs: number }, enc: 'br' | 'gzip'): Promise<Buffer> {
  const key = `${enc}:${file}`;
  const sig = `${stat.size}-${stat.mtimeMs}`;
  const hit = packed.get(key);
  if (hit && hit.sig === sig) return hit.body;
  const raw = fs.readFile(file);
  const body = raw.then((b) => (enc === 'br' ? brotli(b, 5) : gzipAsync(b, { level: 9 })));
  const entry = { sig, body };
  packed.set(key, entry);
  body.catch(() => { if (packed.get(key) === entry) packed.delete(key); });
  if (enc === 'br') {
    // Upgrade to the best setting off the request path; same bytes once decoded.
    void raw.then((b) => brotli(b, 11)).then((best) => {
      if (packed.get(key) === entry) packed.set(key, { sig, body: Promise.resolve(best) });
    }).catch(() => {});
  }
  return body;
}

/* ---------------------------------------------------------------------------
 * Immutable caching for this build's URLs. The image build stamps every asset
 * URL with one content hash and writes that hash to `asset-version` in the web
 * root (Dockerfile). A request whose `?v=` is that hash names bytes that can
 * never change behind that URL, so it may be cached for a year without
 * revalidation. Any other `?v=` (an old page after a deploy) and every dev
 * checkout (no `asset-version` file, URLs say `?v=72` while files change) keep
 * `no-cache`, exactly as before.
 * ------------------------------------------------------------------------- */

const IMMUTABLE = 'public, max-age=31536000, immutable';
const versions = new Map<string, { at: number; v: Promise<string | null> }>();

export async function assetVersion(root: string): Promise<string | null> {
  const hit = versions.get(root);
  if (hit && Date.now() - hit.at < 10_000) return hit.v;
  const v = fs.readFile(join(root, 'asset-version'), 'utf8')
    .then((t) => (/^[0-9a-f]{6,64}$/.test(t.trim()) ? t.trim() : null), () => null);
  versions.set(root, { at: Date.now(), v });
  return v;
}

async function isCurrentVersion(url: string, root: string): Promise<boolean> {
  const q = url.indexOf('?');
  if (q < 0) return false;
  const v = new URLSearchParams(url.slice(q + 1)).get('v');
  if (!v) return false;
  return v === await assetVersion(root);
}
