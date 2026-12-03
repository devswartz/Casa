import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { People } from './people.js';
import type { DriveSummaries } from './drive-summary.js';
import type { Quiet } from './place-alerts.js';

/**
 * The caller's OWN drive-summary switches (src/drive-summary.ts), one per
 * person they may already see on the Map. Same shape and the same rules as
 * src/place-alerts-routes.ts: the people offered are `people.visibleTo(role)`
 * behind the `people` surface, a key outside that set is a 404, and quiet
 * hours are the place-alert quiet hours (shown here, set there).
 */
export function registerDriveSummaryRoutes(app: FastifyInstance, deps: {
  drives: DriveSummaries;
  people: People;
  audit: Audit;
  surfaceAllowed: (role: string) => boolean;
  quietOf: (viewer: string) => Quiet | null;
}): void {
  const { drives, people, audit } = deps;
  const who = (req: any) => req.principal as Principal;
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });

  const view = (p: Principal) => {
    const on = new Set(drives.prefs(p.user));
    return {
      mode: drives.mode,
      people: people.visibleTo(p.role).map((c) => ({ key: c.key, name: c.name, self: c.key === p.user, on: on.has(c.key) })),
      quiet: deps.quietOf(p.user),
    };
  };

  app.get('/api/v1/drive-summaries', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    return view(p);
  });

  app.put<{ Body: { person?: unknown; on?: unknown } }>('/api/v1/drive-summaries', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const person = String(req.body?.person ?? '');
    if (!people.visibleTo(p.role).some((c) => c.key === person)) return notFound(reply);
    if (typeof req.body?.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    drives.setPref(p.user, person, req.body.on);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/drive-summaries',
      target: person, params: { on: req.body.on }, decision: 'allow', reason: 'drive summary preference',
    });
    return view(p);
  });
}
