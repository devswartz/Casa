import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { People } from './people.js';
import type { PlaceAlerts } from './place-alerts.js';
import { hhmm } from './place-alerts.js';

/**
 * The settings API for arrival/departure pushes (src/place-alerts.ts).
 *
 * Everything is the CALLER's own: their preferences, their quiet hours, a test
 * push to their own phone. The people offered are exactly those the caller's
 * role may already see on the Map (`people.visibleTo(role)` behind the
 * `people` surface), so this cannot reveal anybody new; a key outside that set
 * is a 404, the same answer as a key that does not exist.
 */
export function registerPlaceAlertRoutes(app: FastifyInstance, deps: {
  alerts: PlaceAlerts;
  people: People;
  audit: Audit;
  surfaceAllowed: (role: string) => boolean;
  devicesFor: (user: string) => number;
}): void {
  const { alerts, people, audit } = deps;
  const who = (req: any) => req.principal as Principal;
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });
  const open = (p: Principal) => deps.surfaceAllowed(p.role);
  const visible = (p: Principal) => people.visibleTo(p.role);

  const view = (p: Principal) => {
    const persons = visible(p);
    const keys = new Set(persons.map((c) => c.key));
    const placeIds = new Set(people.places().map((q) => q.id));
    return {
      mode: alerts.mode,
      devices: deps.devicesFor(p.user),
      me: p.user,
      people: persons.map((c) => ({ key: c.key, name: c.name, self: c.key === p.user })),
      places: people.places().map((q) => ({ id: q.id, name: q.name })),
      // A preference for somebody no longer visible, or a deleted place, is
      // kept (it does nothing) but not shown.
      prefs: alerts.prefs(p.user).filter((r) => keys.has(r.person) && placeIds.has(r.place_id))
        .map((r) => ({ person: r.person, place_id: r.place_id, arrive: r.arrive, leave: r.leave })),
      quiet: alerts.quiet(p.user),
      status: alerts.viewerStatus(p.user),
    };
  };

  app.get('/api/v1/place-alerts', async (req, reply) => {
    const p = who(req);
    if (!open(p)) return notFound(reply);
    return view(p);
  });

  app.put<{ Body: { person?: unknown; place_id?: unknown; arrive?: unknown; leave?: unknown } }>('/api/v1/place-alerts/prefs', async (req, reply) => {
    const p = who(req);
    if (!open(p)) return notFound(reply);
    const b = req.body ?? {};
    const person = String(b.person ?? '');
    const place = String(b.place_id ?? '');
    if (!visible(p).some((c) => c.key === person)) return notFound(reply);
    if (!people.places().some((q) => q.id === place)) return notFound(reply);
    if (typeof b.arrive !== 'boolean' || typeof b.leave !== 'boolean') return reply.code(400).send({ error: 'arrive and leave must be true or false' });
    alerts.setPref(p.user, person, place, b.arrive, b.leave);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/place-alerts/prefs',
      target: `${person}@${place}`, params: { arrive: b.arrive, leave: b.leave }, decision: 'allow', reason: 'place alert preference',
    });
    return view(p);
  });

  app.put<{ Body: { start?: unknown; end?: unknown } }>('/api/v1/place-alerts/quiet', async (req, reply) => {
    const p = who(req);
    if (!open(p)) return notFound(reply);
    const b = req.body ?? {};
    if (b.start === null && b.end === null) alerts.setQuiet(p.user, null);
    else if (hhmm(b.start) !== null && hhmm(b.end) !== null && b.start !== b.end) alerts.setQuiet(p.user, { start: String(b.start), end: String(b.end) });
    else return reply.code(400).send({ error: 'start and end must be HH:MM (24 h) and differ, or both null to turn quiet hours off' });
    return view(p);
  });

  /** One labelled test push to the caller's OWN devices, never anybody else's. */
  app.post('/api/v1/place-alerts/test', async (req, reply) => {
    const p = who(req);
    if (!open(p)) return notFound(reply);
    const r = await alerts.test(p.user);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'POST /api/v1/place-alerts/test',
      target: p.user, decision: 'allow', reason: r.failed ? `test push FAILED: ${r.errors.join('; ')}`.slice(0, 200) : r.dry_run ? 'dry run' : 'test push sent',
    });
    return { ...r, ...view(p) };
  });
}
