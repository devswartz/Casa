import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Principal } from '../auth.js';
import type { Audit } from '../audit.js';
import { TollError } from './engine.js';
import { PlaceIndex, censusAddress, type Hit } from './places.js';
import { TollService } from './service.js';
import { TollStore, cleanPrefs, cleanSpot } from './store.js';

/** The Toll route API (docs/toll-route.md). A closed surface is a 404; saved things belong to the person signed in. */
export function registerTollRoutes(app: FastifyInstance, deps: {
  service: TollService; store: TollStore; index: PlaceIndex; audit: Audit;
  surfaceAllowed: (role: string) => boolean;
  /** The household's own named places this role may see. */
  places: (role: string) => { name: string; lat: number; lon: number }[];
  fetch?: typeof fetch;
}): void {
  const { service, store, index, audit } = deps;
  const guard = <T>(fn: (req: FastifyRequest & { body: any; params: any }, reply: FastifyReply, p: Principal) => Promise<T> | T) => async (req: FastifyRequest, reply: FastifyReply) => {
    const p = (req as any).principal as Principal; if (!p || !deps.surfaceAllowed(p.role)) return reply.code(404).send({ error: 'not_found' });
    try { return await fn(req as any, reply, p); } catch (e) { if (e instanceof TollError) return reply.code(e.status).send({ error: e.message }); throw e; }
  };
  // Never the places themselves: the log says that something was saved, not where somebody goes.
  const log = (p: Principal, method: string, target: string): void => { audit.log({ user: p.user, role: p.role, device: p.device, source: 'ui', method, target, decision: 'allow', reason: 'tolls' }); };
  const base = '/api/v1/tolls';

  app.get(base, guard((_q, _r, p) => ({ ...service.state(), prefs: store.prefs(p.user), saved: store.list(p.user) })));
  app.put(`${base}/prefs`, guard((req, _r, p) => ({ prefs: store.setPrefs(p.user, req.body) })));
  app.post(`${base}/search`, guard((req, _r, p) => {
    const q = String(req.body?.q ?? '').slice(0, 200).trim(); if (q.length < 2) return { hits: [] };
    const s = service.state(); if (!s.ready) throw new TollError(503, s.reason!);
    const n = req.body?.near; const near = Array.isArray(n) && n.length === 2 && n.every((x: unknown) => typeof x === 'number' && Number.isFinite(x)) ? n as [number, number] : undefined;
    const own: Hit[] = deps.places(p.role).filter((x) => x.name.toLowerCase().includes(q.toLowerCase())).slice(0, 3).map((x) => ({ name: x.name, detail: 'Your place', lat: x.lat, lon: x.lon, kind: 'own' }));
    return { hits: [...own, ...index.search(q, near)] };
  }));
  app.post(`${base}/address`, guard(async (req) => {
    const q = String(req.body?.q ?? '').slice(0, 200).trim(); if (q.length < 6) throw new TollError(400, 'Type the whole address: number, street and town.');
    try { return { hits: await censusAddress(q, deps.fetch) }; } catch (e) { throw new TollError(502, `The address service did not help: ${String((e as Error)?.message ?? e)}.`); }
  }));
  app.post(`${base}/routes`, guard(async (req, _r, p) => {
    const b = req.body ?? {}, from = cleanSpot(b.from, 'start'), to = cleanSpot(b.to, 'destination'); const day = String(b.day ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw new TollError(400, 'Choose the day of the trip.');
    return { ...(await service.ask({ from: [from.lat, from.lon], to: [to.lat, to.lon], day, prefs: cleanPrefs(b.prefs, store.prefs(p.user)) })), day };
  }));
  app.post(`${base}/saved`, guard((req, _r, p) => { const saved = store.add(p.user, req.body ?? {}); log(p, 'POST tolls/saved', `toll-route:${saved.id}`); return { saved }; }));
  app.delete(`${base}/saved/:id`, guard((req, reply, p) => { const id = Number(req.params.id); if (!Number.isInteger(id) || !store.remove(p.user, id)) return reply.code(404).send({ error: 'not_found' }); log(p, 'DELETE tolls/saved', `toll-route:${id}`); return { ok: true }; }));
}
