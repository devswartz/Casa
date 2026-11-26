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
      return reply.code(200).header('content-type', type).header('cache-control', cache).send(createReadStream(candidate));
    }
  } catch {
    /* fall through to the SPA entry point */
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

  try {
    const html = await fs.readFile(join(root, 'index.html'));
    return reply.code(200).header('content-type', TYPES['.html']!).header('cache-control', 'no-cache').send(html);
  } catch {
    return reply.code(404).send({ error: 'no web UI is installed' });
  }
}
