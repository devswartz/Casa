/*
 * HTTP for the Library (docs/library.md).
 *
 * Admin only (same surface gate as Maintenance and Docs; anyone else gets 404):
 *   GET    /api/v1/library                     every item, newest first (head revision), and `usage` (bytes held vs the caps)
 *   GET    /api/v1/library/:id                 one item: revisions, share links
 *   POST   /api/v1/library?filename=&project=&title=&note=&tags=&replaces=&saved_by=
 *                                              body = the raw file (application/octet-stream)
 *   DELETE /api/v1/library/:id[?rev=]          the item, or one revision
 *   GET    /api/v1/library/:id/html[?rev=]       an HTML page, served sandboxed (CSP sandbox, no network)
 *   GET    /api/v1/library/:id/file[?rev=&dl=1]  the original
 *   GET    /api/v1/library/:id/view[?rev=]     the converted mesh (GLB) or drawing (SVG)
 *   GET    /api/v1/library/:id/thumb[?rev=]    the grid thumbnail (WebP; made on first request if missing; 404 = show the type icon)
 *   POST   /api/v1/library/:id/reconvert[?rev=]
 *   POST   /api/v1/library/:id/share {rev?, days?}   a new open link
 *   POST   /api/v1/library/bundle {items:[id | {id, rev?}], days?}   ONE open link to several files
 *   GET    /api/v1/library/bundles             every bundle link with its files
 *   DELETE /api/v1/library/shares/:token       revoke it (a single-item link or a bundle)
 *
 * PUBLIC (no session, by design — Devon's decision): an open share link.
 *   GET /s/:token            a standalone viewer page (no Casa chrome, nothing else reachable)
 *   GET /s/:token/html        a shared HTML page, sandboxed (CSP sandbox, no network)
 *   GET /s/:token/file[?dl=1] the shared revision's file
 *   GET /s/:token/view       its converted mesh / drawing
 *   GET /s/:token/thumb      its thumbnail (the page's poster and link-preview image)
 * A BUNDLE token (several files) answers the same /s/:token with a list page, and only these, by position in the bundle:
 *   GET /s/:token/b/:n/file[?dl=1]   file n of the bundle   GET /s/:token/b/:n/thumb   GET /s/:token/zip   all of them, streamed
 * These live outside /api/, so the session hook never sees them; they read
 * ONLY the share row and the one revision it pins. Every miss (unknown,
 * revoked, expired, malformed) is the same 404, and the whole path is rate
 * limited per client address.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import { Library, LibraryError, LIMITS, type Bundle, type Rev } from './library.js';
import { zipLength, zipMaxBytes, zipNames, zipStream, type ZipEntry } from './library-zip.js';

export interface LibraryRouteDeps {
  library: Library; audit: Audit;
  canView: (req: FastifyRequest) => boolean;
  publicBase: string;
  /** The `?v=` this build's assets carry (static.ts assetVersion), for the share page. */
  assetVersion: () => Promise<string | null>;
  now?: () => number;
}

/** Shown inline only when a browser renders it without running anything of ours. Everything else is an attachment. */
const INLINE_VIEWS = new Set(['image', 'pdf', 'svg']);
/** No script, no plugins, no network, and a sandbox (a unique origin) on top — except PDF, whose viewer refuses a sandbox. */
const FILE_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";
const PDF_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'; frame-ancestors 'self'";

/** A saved HTML page, framed by the viewer (or opened full screen). Scripts may run, but in an opaque origin
 *  (`sandbox` without allow-same-origin): no cookies, no casa API, no storage; and no network at all
 *  (default-src 'none'; only data:/blob: pictures and fonts), so it cannot phone home either. */
const HTML_CSP = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

export function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 150) || 'download';
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

async function sendFile(reply: FastifyReply, path: string, o: { type: string; filename: string; inline: boolean; cache: string; pdf?: boolean }) {
  const st = await stat(path).catch(() => null);
  if (!st || !st.isFile()) return reply.code(404).send({ error: 'not_found', reason: 'the stored file is missing' });
  return reply.header('content-type', o.type).header('content-length', String(st.size))
    .header('content-disposition', contentDisposition(o.inline ? 'inline' : 'attachment', o.filename))
    .header('x-content-type-options', 'nosniff').header('content-security-policy', o.pdf && o.inline ? PDF_CSP : FILE_CSP)
    .header('cross-origin-resource-policy', 'same-origin').header('referrer-policy', 'no-referrer')
    .header('cache-control', o.cache).send(createReadStream(path));
}

function fileReply(lib: Library, reply: FastifyReply, rev: Rev, dl: boolean, cache: string) {
  const inline = !dl && INLINE_VIEWS.has(rev.view);
  return sendFile(reply, lib.blobPath(rev.sha256), { type: inline ? rev.mime : 'application/octet-stream', filename: rev.filename, inline, cache, pdf: rev.view === 'pdf' });
}
async function htmlReply(lib: Library, reply: FastifyReply, rev: Rev, cache: string) {
  if (rev.view !== 'html') return reply.code(404).send({ error: 'not_found', reason: 'this file is not an HTML page' });
  const path = lib.blobPath(rev.sha256);
  const st = await stat(path).catch(() => null);
  if (!st || !st.isFile()) return reply.code(404).send({ error: 'not_found', reason: 'the stored file is missing' });
  return reply.header('content-type', 'text/html; charset=utf-8').header('content-length', String(st.size)).header('content-disposition', contentDisposition('inline', rev.filename))
    .header('x-content-type-options', 'nosniff').header('content-security-policy', HTML_CSP).header('cross-origin-resource-policy', 'same-origin')
    .header('referrer-policy', 'no-referrer').header('cache-control', cache).send(createReadStream(path));
}
function viewReply(lib: Library, reply: FastifyReply, rev: Rev, cache: string) {
  const kind = Library.derivedKind(rev.view);
  if (!kind) return reply.code(404).send({ error: 'not_found', reason: 'this file has no converted view' });
  if (rev.derived?.status !== 'ok') return reply.code(409).send({ error: 'not_converted', reason: rev.derived?.error ?? 'not converted yet' });
  const base = rev.filename.replace(/\.[^.]+$/, '');
  return sendFile(reply, lib.derivedPath(rev.sha256, kind), { type: kind === 'glb' ? 'model/gltf-binary' : 'image/svg+xml', filename: `${base}.${kind}`, inline: true, cache });
}

/** The thumbnail, or a 404 with the reason (the page shows the type's icon instead). */
async function thumbReply(lib: Library, reply: FastifyReply, rev: Rev, cache: string) {
  let path: string;
  try { path = await lib.thumbFile(rev); } catch (e) {
    if (e instanceof LibraryError) return reply.code(404).header('cache-control', 'no-store').send({ error: e.code, reason: e.message });
    throw e;
  }
  return sendFile(reply, path, { type: 'image/webp', filename: `${rev.filename.replace(/\.[^.]+$/, '')}.webp`, inline: true, cache });
}

/** A fixed-window counter per client address. In memory like every damper here: a restart forgets it. */
export function rateLimiter(limit: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, { at: number; n: number }>();
  return (key: string): boolean => {
    const t = now();
    if (hits.size > 5000) for (const [k, v] of hits) if (t - v.at >= windowMs) hits.delete(k);
    const h = hits.get(key);
    if (!h || t - h.at >= windowMs) { hits.set(key, { at: t, n: 1 }); return true; }
    h.n++;
    return h.n <= limit;
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The standalone page behind an open link: title, the viewer, Download. Nothing else. */
export function sharePageHtml(o: { token: string; title: string; rev: Rev; v: string; base?: string }): string {
  const cfg = { token: o.token, title: o.title, filename: o.rev.filename, ext: o.rev.ext, view: o.rev.view, size: o.rev.size,
    derived: o.rev.derived ?? null, file: `/s/${o.token}/file`, viewUrl: `/s/${o.token}/view`, htmlUrl: `/s/${o.token}/html`, download: `/s/${o.token}/file?dl=1`,
    thumb: o.rev.thumb === 'ok' ? `/s/${o.token}/thumb` : null };
  // A link pasted into Messages shows the title and the thumbnail (only this revision's; absolute URL as the protocol wants).
  const og = `<meta property="og:title" content="${esc(o.title)}"><meta property="og:type" content="website">${
    cfg.thumb && o.base ? `<meta property="og:image" content="${esc(`${o.base}${cfg.thumb}`)}">` : ''}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${esc(o.title)}</title>
${og}
<link rel="stylesheet" href="/assets/library.css?v=${esc(o.v)}">
</head><body class="libshare">
<main id="libshare" data-share="${esc(JSON.stringify(cfg))}">
<header><h1>${esc(o.title)}</h1><p>${esc(o.rev.filename)}</p><a class="libbtn" href="${esc(cfg.download)}" download>Download</a></header>
<div class="libview" data-viewer>${cfg.thumb ? `<img class="libposter" src="${esc(cfg.thumb)}" alt="">` : '<p class="libnote">Loading…</p>'}</div>
<noscript><p class="libnote">The preview needs JavaScript; Download still works.</p></noscript>
</main>
<script type="module" src="/assets/library-share.js?v=${esc(o.v)}"></script>
</body></html>`;
}
const TYPE_LABEL: Record<string, string> = { model: '3D', cad: '3D', dxf: 'Drawing', svg: 'Drawing', image: 'Photo', pdf: 'PDF', markdown: 'Markdown', html: 'HTML', none: 'File' };
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB']; let v = n / 1024; let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

/** What a bundle's zip would be: its entries, or why there can be none (too big, a file missing). */
export async function bundleZipPlan(lib: Library, b: Bundle): Promise<{ entries: ZipEntry[]; bytes: number } | { error: string; status: number }> {
  const names = zipNames(b.files.map((f) => f.rev.filename));
  const entries: ZipEntry[] = [];
  for (const [i, f] of b.files.entries()) {
    const path = lib.blobPath(f.rev.sha256);
    const st = await stat(path).catch(() => null);
    if (!st || !st.isFile()) return { error: `${f.rev.filename} is missing on the server, so the zip cannot be made`, status: 500 };
    entries.push({ name: names[i]!, path, size: st.size, mtime: f.rev.saved_at });
  }
  const bytes = zipLength(entries);
  if (bytes > zipMaxBytes()) return { error: `These files add up to ${fmtBytes(bytes)}, over the ${fmtBytes(zipMaxBytes())} limit for one zip. Download them one at a time.`, status: 413 };
  return { entries, bytes };
}

/** The standalone page behind a bundle link: the files (name, type, size) with Open / Download each, and Download all. */
export function bundlePageHtml(o: { token: string; b: Bundle; v: string; base?: string; zip: { ok: boolean; bytes?: number; reason?: string } }): string {
  const n = o.b.files.length;
  const title = n === 1 ? o.b.files[0]!.rev.filename : `${n} files`;
  const total = o.b.files.reduce((a, f) => a + f.rev.size, 0);
  const rows = o.b.files.map((f) => {
    const r = f.rev; const base = `/s/${o.token}/b/${f.n}`;
    const ext = r.ext.replace(/^\./, '').toUpperCase();
    const th = r.thumb === 'ok' ? `<img class="libtimg" src="${esc(`${base}/thumb`)}" alt="" loading="lazy">` : '';
    return `<li class="libbrow"><span class="libth t-${esc(r.category)}"><i class="libph"><em>${esc(ext.slice(0, 5))}</em></i>${th}</span>
<span class="libbname"><b>${esc(r.filename)}</b><s>${esc(TYPE_LABEL[r.view] ?? 'File')}${ext && ext !== (TYPE_LABEL[r.view] ?? '').toUpperCase() ? ` · ${esc(ext)}` : ''} · ${esc(fmtBytes(r.size))}</s></span>
<span class="libbacts">${INLINE_VIEWS.has(r.view) ? `<a class="libbtn" href="${esc(base)}/file" target="_blank" rel="noopener">Open</a>` : ''}<a class="libbtn" href="${esc(base)}/file?dl=1" download>Download</a></span></li>`;
  }).join('\n');
  const zip = o.zip.ok ? `<a class="libbtn primary" href="/s/${esc(o.token)}/zip" download>Download all (zip${o.zip.bytes ? `, ${esc(fmtBytes(o.zip.bytes))}` : ''})</a>`
    : `<p class="liberr">${esc(o.zip.reason || 'The zip is not available.')}</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<meta property="og:title" content="${esc(title)}"><meta property="og:type" content="website">
<link rel="stylesheet" href="/assets/library.css?v=${esc(o.v)}">
</head><body class="libshare">
<main id="libshare" data-bundle="${esc(JSON.stringify({ title, n }))}" class="libbundle">
<header><h1>${esc(title)}</h1><p>${n} ${n === 1 ? 'file' : 'files'} · ${esc(fmtBytes(total))}</p>${zip}</header>
<ul class="libblist">
${rows}
</ul>
</main>
<script type="module" src="/assets/library-share.js?v=${esc(o.v)}"></script>
</body></html>`;
}
const DEAD_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Link not valid</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1016;color:#d4d8df;font:17px/1.5 system-ui,-apple-system,sans-serif;text-align:center;padding:24px;box-sizing:border-box">
<p>This link is not valid.<br>It may have expired or been revoked.</p></body></html>`;
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function registerLibraryRoutes(app: FastifyInstance, d: LibraryRouteDeps): void {
  const lib = d.library;
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!d.canView(req)) return reply.code(404).send({ error: 'not_found' });
    try { return await fn(req, reply); } catch (e) {
      if (e instanceof LibraryError) return reply.code(e.status).send({ error: e.code, reason: e.message, ...e.extra });
      throw e;
    }
  };
  const who = (req: FastifyRequest) => (req as unknown as { principal?: { user: string; role: string } }).principal ?? { user: 'unknown', role: 'unknown' };
  const audit = (req: FastifyRequest, method: string, params: Record<string, unknown>) => {
    const p = who(req);
    d.audit.log({ user: p.user, role: p.role, source: 'ui', method, params, decision: 'allow' });
  };
  const q = (req: FastifyRequest) => req.query as Record<string, string | string[] | undefined>;
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v) as string | undefined;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const linkOf = (token: string) => `${d.publicBase || ''}/s/${token}`;

  app.get('/api/v1/library', guard(async () => ({ items: lib.list(), limits: { upload_bytes: LIMITS.uploadBytes }, usage: await lib.usage() })));
  // Would a file of ?size= bytes be accepted right now? 200 or the 413 with the reason (casa-save asks before it sends).
  app.get('/api/v1/library/check', guard(async (req) => {
    const n = Number(one(q(req).size));
    if (!Number.isSafeInteger(n) || n <= 0) throw new LibraryError(400, 'invalid', 'size must be a number of bytes above zero');
    await lib.precheck(n);
    return { ok: true, usage: await lib.usage() };
  }));
  const bundleOut = (b: Bundle, zipProblem: string | null) => ({
    token: b.token, url: linkOf(b.token), created_at: b.created_at, expires_at: b.expires_at, revoked_at: b.revoked_at, created_by: b.created_by, views: b.views,
    last_view_at: b.last_view_at, zip_problem: zipProblem,
    files: b.files.map((f) => ({ item_id: f.item_id, rev_id: f.rev.id, title: f.title, filename: f.rev.filename, size: f.rev.size, view: f.rev.view })) });
  app.get('/api/v1/library/bundles', guard(async () => ({ bundles: lib.bundles().map((b) => bundleOut(b, null)) })));
  app.get('/api/v1/library/:id', guard(async (req) => {
    const it = lib.detail(idOf(req));
    return { ...it, shares: it.shares.map((s) => ({ ...s, url: linkOf(s.token) })) };
  }));

  // The upload: the raw body is streamed to disk by the store (hashing, storage caps), never buffered.
  app.register(async (sub) => {
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    sub.post('/api/v1/library', { bodyLimit: LIMITS.uploadBytes + 1 }, guard(async (req, reply) => {
      // Refuse early, from the declared size, before a byte is read; the store enforces the same caps again while streaming.
      const len = Number(req.headers['content-length']);
      await lib.precheck(len);
      const body = req.body as NodeJS.ReadableStream | undefined;
      if (!body || typeof (body as { pipe?: unknown }).pipe !== 'function') return reply.code(400).send({ error: 'invalid', reason: 'send the file as the request body' });
      const m = q(req);
      const tags = m.tags === undefined ? undefined : (Array.isArray(m.tags) ? m.tags : [m.tags]).flatMap((t) => String(t).split(','));
      const out = await lib.save(body as never, { filename: one(m.filename), project: one(m.project), title: one(m.title), note: one(m.note), tags, replaces: one(m.replaces), saved_by: one(m.saved_by) }, Number.isFinite(len) ? len : undefined);
      audit(req, 'POST /api/v1/library', { id: out.item.id, rev: out.rev.n, project: out.item.project, sha256: out.rev.sha256.slice(0, 12), saved_by: out.rev.saved_by });
      return reply.code(out.created ? 201 : 200).send({ ...out, link: `${d.publicBase || ''}/#library/${out.item.id}` });
    }));
  });

  app.delete('/api/v1/library/:id', guard(async (req) => {
    const out = await lib.remove(idOf(req), one(q(req).rev));
    audit(req, 'DELETE /api/v1/library', { id: idOf(req), rev: one(q(req).rev) ?? null, deleted: out.deleted });
    return out;
  }));
  app.get('/api/v1/library/:id/file', guard(async (req, reply) => fileReply(lib, reply, lib.pickRev(idOf(req), one(q(req).rev)), one(q(req).dl) === '1', 'private, max-age=300')));
  app.get('/api/v1/library/:id/view', guard(async (req, reply) => viewReply(lib, reply, lib.pickRev(idOf(req), one(q(req).rev)), 'private, max-age=300')));
  app.get('/api/v1/library/:id/html', guard(async (req, reply) => htmlReply(lib, reply, lib.pickRev(idOf(req), one(q(req).rev)), 'private, max-age=300')));
  app.get('/api/v1/library/:id/thumb', guard(async (req, reply) => thumbReply(lib, reply, lib.pickRev(idOf(req), one(q(req).rev)), 'private, max-age=86400')));
  app.post('/api/v1/library/:id/reconvert', guard(async (req) => ({ rev: await lib.reconvert(idOf(req), one(q(req).rev)) })));
  app.post('/api/v1/library/:id/share', guard(async (req, reply) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { rev?: unknown; days?: unknown };
    const s = lib.share(idOf(req), { rev: b.rev, days: b.days, by: who(req).user });
    audit(req, 'POST /api/v1/library/share', { id: s.item_id, rev: s.rev_id, expires_at: s.expires_at });
    return reply.code(201).send({ ...s, url: linkOf(s.token) });
  }));
  app.post('/api/v1/library/bundle', guard(async (req, reply) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { items?: unknown; days?: unknown };
    const made = lib.shareBundle(b.items, { days: b.days, by: who(req).user });
    audit(req, 'POST /api/v1/library/bundle', { files: made.files.map((f) => ({ id: f.item_id, rev: f.rev.id })), expires_at: made.expires_at });
    const plan = await bundleZipPlan(lib, made);
    return reply.code(201).send(bundleOut(made, 'error' in plan ? plan.error : null));
  }));
  app.delete('/api/v1/library/shares/:token', guard(async (req) => {
    const bd = lib.revokeBundle((req.params as { token: string }).token);
    if (bd) { audit(req, 'DELETE /api/v1/library/shares', { bundle: bd.files.map((f) => f.item_id) }); return bundleOut(bd, null); }
    const s = lib.revoke((req.params as { token: string }).token);
    audit(req, 'DELETE /api/v1/library/shares', { id: s.item_id, rev: s.rev_id });
    return { ...s, url: linkOf(s.token) };
  }));

  // ------------------------------------------------------------ public ---
  const perMinute = rateLimiter(120, 60_000, d.now);
  const misses = rateLimiter(20, 10 * 60_000, d.now);
  const ipOf = (req: FastifyRequest) => String(req.headers['cf-connecting-ip'] ?? req.ip ?? '?');
  const pub = (fn: (open: NonNullable<ReturnType<Library['openShare']>>, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>, count = false) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const ip = ipOf(req);
      reply.header('x-robots-tag', 'noindex, nofollow').header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff');
      if (!perMinute(ip)) return reply.code(429).header('retry-after', '60').type('text/plain; charset=utf-8').send('Too many requests. Try again in a minute.');
      const open = lib.openShare((req.params as { token: string }).token, count);
      if (!open) {
        if (!misses(ip)) return reply.code(429).header('retry-after', '600').type('text/plain; charset=utf-8').send('Too many requests.');
        return reply.code(404).header('cache-control', 'no-store').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
          .type('text/html; charset=utf-8').send(DEAD_PAGE);
      }
      return fn(open, req, reply);
    };
  // Bundle links: same token space, same misses, same limits. Files are addressed by position inside THIS bundle only.
  const pubBundle = (fn: (b: Bundle, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>, count = false) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const ip = ipOf(req);
      reply.header('x-robots-tag', 'noindex, nofollow').header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff');
      if (!perMinute(ip)) return reply.code(429).header('retry-after', '60').type('text/plain; charset=utf-8').send('Too many requests. Try again in a minute.');
      const b = lib.openBundle((req.params as { token: string }).token, count);
      if (!b) {
        if (!misses(ip)) return reply.code(429).header('retry-after', '600').type('text/plain; charset=utf-8').send('Too many requests.');
        return reply.code(404).header('cache-control', 'no-store').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'").type('text/html; charset=utf-8').send(DEAD_PAGE);
      }
      return fn(b, req, reply);
    };
  const fileN = (b: Bundle, req: FastifyRequest) => {
    const n = (req.params as { n: string }).n;
    return /^\d{1,3}$/.test(n) ? b.files.find((f) => f.n === Number(n)) : undefined;
  };
  app.get('/s/:token/b/:n/file', pubBundle(async (b, req, reply) => {
    const f = fileN(b, req);
    return f ? fileReply(lib, reply, f.rev, one(q(req).dl) === '1', 'private, no-cache') : reply.code(404).send({ error: 'not_found', reason: 'no such file in this link' });
  }));
  app.get('/s/:token/b/:n/thumb', pubBundle(async (b, req, reply) => {
    const f = fileN(b, req);
    return f ? thumbReply(lib, reply, f.rev, 'private, no-cache') : reply.code(404).send({ error: 'not_found', reason: 'no such file in this link' });
  }));
  app.get('/s/:token/zip', pubBundle(async (b, _req, reply) => {
    const plan = await bundleZipPlan(lib, b);
    if ('error' in plan) return reply.code(plan.status).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(plan.error);
    return reply.header('content-type', 'application/zip').header('content-length', String(plan.bytes))
      .header('content-disposition', contentDisposition('attachment', `Library files (${b.files.length}).zip`))
      .header('cache-control', 'private, no-cache').header('cross-origin-resource-policy', 'same-origin').send(zipStream(plan.entries));
  }));

  app.get('/s/:token', async (req, reply) => {
    // A single-file link renders its viewer; otherwise try a bundle. Same token shape, so one lookup order.
    const tok = (req.params as { token: string }).token;
    if (lib.openShare(tok)) return singlePage(req, reply);
    return bundlePage(req, reply);
  });
  const bundlePage = pubBundle(async (b, _req, reply) => {
    const v = (await d.assetVersion()) ?? '55';
    const plan = await bundleZipPlan(lib, b);
    const zip = 'error' in plan ? { ok: false, reason: plan.error } : { ok: true, bytes: plan.bytes };
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').header('content-security-policy', PAGE_CSP)
      .header('x-frame-options', 'DENY').send(bundlePageHtml({ token: b.token, b, v, base: d.publicBase, zip }));
  }, true);
  const singlePage = pub(async (o, _req, reply) => {
    const v = (await d.assetVersion()) ?? '55';
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').header('content-security-policy', PAGE_CSP)
      .header('x-frame-options', 'DENY').send(sharePageHtml({ token: o.share.token, title: o.title, rev: o.rev, v, base: d.publicBase }));
  }, true);
  app.get('/s/:token/file', pub(async (o, req, reply) => fileReply(lib, reply, o.rev, one(q(req).dl) === '1', 'private, no-cache')));
  app.get('/s/:token/view', pub(async (o, _req, reply) => viewReply(lib, reply, o.rev, 'private, no-cache')));
  app.get('/s/:token/html', pub(async (o, _req, reply) => htmlReply(lib, reply, o.rev, 'private, no-cache')));
  app.get('/s/:token/thumb', pub(async (o, _req, reply) => thumbReply(lib, reply, o.rev, 'private, no-cache')));
}
