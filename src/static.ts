import { createReadStream, promises as fs } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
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
      const type = TYPES[extname(candidate)] ?? 'application/octet-stream';
      // Everything here is small and same-origin, and a stale asset after a
      // deploy is a far worse bug than a revalidation round-trip.
      const cache = 'no-cache';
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
      if (typeof inm === 'string' && inm.split(',').some((v: string) => v.trim() === etag)) {
        return reply.code(304).send();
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

  try {
    const html = await fs.readFile(join(root, 'index.html'));
    return reply.code(200).header('content-type', TYPES['.html']!).header('cache-control', 'no-cache').send(html);
  } catch {
    return reply.code(404).send({ error: 'no web UI is installed' });
  }
}
