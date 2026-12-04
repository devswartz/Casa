/*
 * HTTP for the maintenance layer (docs/maintenance-layer.md §2.2, §11).
 *
 *   POST /api/v1/events          per-source bearer (CASA_EVENT_TOKENS), its own
 *                                auth like ha-notify: server.ts skips the normal
 *                                preHandler for exactly this method+path.
 *   GET  /api/v1/maint/overview  admin, read-only (the Lab → Maintenance page)
 *   GET  /api/v1/maint/cases/:id admin, read-only
 *
 * Phase 0/1 is read-only in the UI: no approve/resolve/mute writes yet.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import { LIMITS, type Maint, type MaintEvent, parseEvent, sourceAllowed, sourceForToken } from './maint.js';

export const EVENTS_PATH = '/api/v1/events';

export interface MaintRouteDeps {
  maint: Maint;
  audit: Audit;
  /** source → sha256 hex. A function so tests can vary it. */
  tokens: () => Map<string, string>;
  /** May this principal read the Maintenance page? */
  canView: (req: FastifyRequest) => boolean;
}

export function registerMaintRoutes(app: FastifyInstance, d: MaintRouteDeps): void {
  let lastDenyAudit = 0;
  app.post(EVENTS_PATH, { bodyLimit: LIMITS.bodyBytes }, async (req, reply) => {
    const h = req.headers['authorization'];
    const presented = typeof h === 'string' && /^bearer /i.test(h) ? h.slice(7).trim() : '';
    const tokens = d.tokens();
    if (tokens.size === 0) return reply.code(503).send({ error: 'disabled', reason: 'CASA_EVENT_TOKENS is not set on this server' });
    const tokenSource = sourceForToken(presented, tokens);
    if (!tokenSource) {
      if (Date.now() - lastDenyAudit > 60_000) {
        lastDenyAudit = Date.now();
        d.audit.log({ user: 'event-source', role: 'maint-ingest', source: 'system', method: `POST ${EVENTS_PATH}`, params: null,
          decision: 'deny', reason: presented ? 'bad token' : 'missing bearer token' });
      }
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const b = req.body as unknown;
    const list: unknown[] = b && typeof b === 'object' && !Array.isArray(b) && Array.isArray((b as { events?: unknown }).events)
      ? (b as { events: unknown[] }).events : [b];
    if (list.length === 0 || list.length > LIMITS.batch) return reply.code(400).send({ error: 'invalid', reason: `events must hold 1..${LIMITS.batch} events` });
    const evs: MaintEvent[] = [];
    for (const [i, raw] of list.entries()) {
      const ev = parseEvent(raw, tokenSource);
      if (ev instanceof Error) return reply.code(400).send({ error: 'invalid', reason: list.length > 1 ? `event ${i}: ${ev.message}` : ev.message });
      if (!sourceAllowed(tokenSource, ev.source)) return reply.code(403).send({ error: 'source_mismatch', reason: `this token speaks for ${tokenSource}, not ${ev.source}` });
      evs.push(ev);
    }
    const results = [];
    for (const ev of evs) {
      if (d.maint.rateLimited(tokenSource)) {
        return reply.code(429).send({ error: 'rate_limited', reason: `more than ${LIMITS.ratePerMin} events a minute from ${tokenSource}`, results });
      }
      results.push(await d.maint.ingest(ev, 'http'));
    }
    return { results };
  });

  const gate = (req: FastifyRequest, reply: FastifyReply) => {
    if (d.canView(req)) return true;
    void reply.code(404).send({ error: 'not_found' });
    return false;
  };
  app.get('/api/v1/maint/overview', async (req, reply) => {
    if (!gate(req, reply)) return;
    const q = req.query as { events?: string };
    return d.maint.overview({ events: q.events ? Number(q.events) || 100 : 100 });
  });
  app.get('/api/v1/maint/cases/:id', async (req, reply) => {
    if (!gate(req, reply)) return;
    const id = Number((req.params as { id: string }).id);
    const out = Number.isInteger(id) ? d.maint.caseDetail(id) : null;
    if (!out) return reply.code(404).send({ error: 'not_found' });
    return out;
  });
}
