import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { People } from './people.js';
import { Wrapped, WrappedRefusal } from './wrapped.js';

/**
 * Casa Wrapped (src/wrapped.ts). Same gates as the rest of the Map: the
 * `people` surface, then `visibleTo(role)`.
 *
 *   GET /api/v1/wrapped?scope=me|together[&year=2026[&month=3]]
 *
 *  - `me` (default): the caller's OWN stats. There is no key in the request:
 *    nobody can ask for somebody else's page.
 *  - `together`: the two people on the map who have a phone (not the collar).
 *    The caller must be one of them and must be allowed to see both; a
 *    person who hid their stats makes it a 403 with the reason.
 *  - Thin history is `200 {ok:false, reason}`, not an error: the page shows it.
 */
export function registerWrappedRoutes(app: FastifyInstance, deps: {
  wrapped: Wrapped;
  people: Pick<People, 'visibleTo' | 'list'>;
  surfaceAllowed: (role: string) => boolean;
}): void {
  const { wrapped, people } = deps;
  const who = (req: any) => req.principal as Principal;

  app.get<{ Querystring: { scope?: string; year?: string; month?: string } }>('/api/v1/wrapped', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return reply.code(404).send({ error: 'not_found' });
    const scope = req.query.scope ?? 'me';
    if (scope !== 'me' && scope !== 'together') return reply.code(400).send({ error: 'scope must be me or together' });
    const visible = people.visibleTo(p.role).map((c) => c.key);
    const mine = people.list().find((c) => c.key === p.user && !!c.ha_person)?.key ?? null;
    if (!mine) return reply.code(400).send({ error: 'You are not on the map, so there is no Wrapped for you' });
    try {
      if (scope === 'me') return await wrapped.forPerson(mine, p.role, req.query.year, req.query.month);
      const pair = people.list().filter((c) => !!c.ha_person);
      if (pair.length !== 2 || !pair.some((c) => c.key === mine) || !pair.every((c) => visible.includes(c.key))) {
        return reply.code(403).send({ error: 'Together is for the two of you, and needs you to see each other on the map' });
      }
      return await wrapped.together(pair[0]!.key, pair[1]!.key, p.role, req.query.year, req.query.month);
    } catch (err) {
      if (err instanceof WrappedRefusal) return reply.code(err.status).send({ error: err.message });
      app.log.error(`wrapped failed: ${(err as Error).message}`);
      return reply.code(500).send({ error: `Could not work out Wrapped: ${(err as Error).message}` });
    }
  });
}
