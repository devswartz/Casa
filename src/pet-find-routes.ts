import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { People } from './people.js';
import { FIND_THINGS, type FindThing, type PetFind } from './pet-find.js';

/**
 * Find Miley: GET status, POST a switch. Same gates as the Map: the `people`
 * surface, then `visibleTo(role)` (Miley is admin-only), and only the one pet
 * the server is configured for (anything else is a 404). A failure is an HTTP
 * 4xx/5xx with `error` set to the sentence to show: "Couldn't start live mode: …".
 * Not configured is 503 `error: "Not configured: …"`, never a silent 200.
 */
export function registerPetFindRoutes(app: FastifyInstance, deps: {
  find: PetFind;
  people: Pick<People, 'visibleTo'>;
  audit: Pick<Audit, 'log'>;
  surfaceAllowed: (role: string) => boolean;
}): void {
  const { find, people, audit } = deps;
  const who = (req: any) => req.principal as Principal;
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });
  const gate = (req: any, reply: any, key: string): Principal | null => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role) || key !== find.pet || !people.visibleTo(p.role).some((c) => c.key === key)) { notFound(reply); return null; }
    return p;
  };

  app.get<{ Params: { key: string } }>('/api/v1/pets/:key/find', async (req, reply) => {
    if (!gate(req, reply, req.params.key)) return;
    return find.status();
  });

  app.post<{ Params: { key: string }; Body: { thing?: unknown; on?: unknown; minutes?: unknown } }>('/api/v1/pets/:key/find', async (req, reply) => {
    const p = gate(req, reply, req.params.key);
    if (!p) return;
    const b = req.body ?? {};
    const thing = String(b.thing ?? '') as FindThing;
    if (!FIND_THINGS.includes(thing)) return reply.code(400).send({ error: `thing must be one of ${FIND_THINGS.join(', ')}` });
    if (typeof b.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    if (b.minutes !== undefined && typeof b.minutes !== 'number') return reply.code(400).send({ error: 'minutes must be a number' });
    const r = b.on ? await find.turnOn(thing, b.minutes as number | undefined) : await find.turnOff(thing);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'POST /api/v1/pets/find', target: req.params.key,
      params: { thing, on: b.on, minutes: b.minutes }, decision: r.ok ? 'allow' : 'deny', reason: r.ok ? `find ${thing} ${b.on ? 'on' : 'off'}` : r.error,
    });
    if (!r.ok) return reply.code(r.http).send({ error: r.error, status: r.status });
    return r.status;
  });
}
