/*
 * HTTP for the Docs reader (docs/docs-reader.md). All admin-only, via the same
 * surface check the Maintenance link uses; anyone else gets the usual 404.
 *
 *   GET  /api/v1/docs              every readable document + the roots
 *   GET  /api/v1/docs/file?id=     one document as JSON (text, title, mtime)
 *   GET  /api/v1/docs/raw?id=      an image from a doc, with a locked-down CSP
 *   POST /api/v1/docs              publish {title?, text, source?, name?} -> {id, link}
 *
 * Publishing uses the normal session/bearer auth, so an agent calls it the way
 * it calls every other casa API (casa-api.sh); there is no second credential.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import { type Docs, DocsError, LIMITS } from './docs.js';

export interface DocsRouteDeps {
  docs: Docs; audit: Audit;
  canView: (req: FastifyRequest) => boolean;
  publicBase: string;
}

export function registerDocsRoutes(app: FastifyInstance, d: DocsRouteDeps): void {
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!d.canView(req)) return reply.code(404).send({ error: 'not_found' });
    try { return await fn(req, reply); } catch (e) {
      if (e instanceof DocsError) return reply.code(e.status).send({ error: e.code, reason: e.message });
      throw e;
    }
  };
  const idOf = (req: FastifyRequest) => (req.query as { id?: unknown }).id;

  app.get('/api/v1/docs', guard(async () => d.docs.list()));
  app.get('/api/v1/docs/file', guard(async (req) => d.docs.read(idOf(req) as string)));
  app.get('/api/v1/docs/raw', guard(async (req, reply) => {
    const img = await d.docs.readImage(idOf(req) as string);
    // An SVG opened directly must not run script: sandbox + no sources at all.
    return reply.header('content-type', img.type).header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('cache-control', 'private, max-age=300').send(img.data);
  }));
  app.post('/api/v1/docs', { bodyLimit: LIMITS.publishBytes + 16 * 1024 }, guard(async (req, reply) => {
    const p = (req as unknown as { principal?: { user: string; role: string } }).principal;
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const out = await d.docs.publish(b);
    d.audit.log({ user: p?.user ?? 'unknown', role: p?.role ?? 'unknown', source: 'ui', method: 'POST /api/v1/docs',
      params: { id: out.id, source: typeof b.source === 'string' ? b.source.slice(0, 80) : '' }, decision: 'allow' });
    return reply.code(out.created ? 201 : 200).send({ ...out, link: `${d.publicBase || ''}/#docs/${out.id}` });
  }));
}
