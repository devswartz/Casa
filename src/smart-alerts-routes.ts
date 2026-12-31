import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { People } from './people.js';
import type { Quiet } from './place-alerts.js';
import { homeOf, normOpt, PLACE_KINDS, SMART_KINDS, SMART_OPTIONS, type SmartAlerts, type SmartPrefKind } from './smart-alerts.js';

/**
 * The caller's OWN smart-alert switches (src/smart-alerts.ts). Same rules as
 * src/place-alerts-routes.ts: the people offered are `people.visibleTo(role)`
 * behind the `people` surface (so Vida, whose role opens Home/Media/Map, sees
 * her own Map settings), a key outside that set is a 404, a place that does
 * not exist is a 404, and quiet hours are the place-alert quiet hours (shown
 * here, set there).
 */
export function registerSmartAlertRoutes(app: FastifyInstance, deps: {
  smart: SmartAlerts;
  people: Pick<People, 'visibleTo' | 'places'>;
  audit: Pick<Audit, 'log'>;
  surfaceAllowed: (role: string) => boolean;
  quietOf: (viewer: string) => Quiet | null;
  devicesFor: (user: string) => number;
  /**
   * "Phone has gone offline" (src/phone-health.ts): DEFAULT ON per viewer per
   * person, so it is answered from there, not from smart_alert_on. Absent
   * (older tests): no `offline` in the view and kind 'offline' is refused.
   */
  offline?: { mayTell(viewer: string): boolean; alertOn(viewer: string, person: string): boolean; setAlert(viewer: string, person: string, on: boolean): void };
}): void {
  const { smart, people, audit } = deps;
  const who = (req: any) => req.principal as Principal;
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });

  const view = (p: Principal) => {
    const persons = people.visibleTo(p.role);
    const keys = new Set(persons.map((c) => c.key));
    const places = people.places();
    const placeIds = new Set(places.map((q) => q.id));
    const opts = smart.opts(p.user);
    return {
      mode: smart.mode,
      devices: deps.devicesFor(p.user),
      me: p.user,
      people: persons.map((c) => ({ key: c.key, name: c.name, self: c.key === p.user, pet: !(c as { ha_person?: string | null }).ha_person })),
      places: places.map((q) => ({ id: q.id, name: q.name })),
      home: homeOf(places)?.id ?? null,
      // A switch for somebody no longer visible, or a deleted place, is kept (it does nothing) but not shown.
      on: smart.prefs(p.user).filter((r) => smart.offers(p.user, r.kind) && keys.has(r.person) && (r.place_id === null || placeIds.has(r.place_id))),
      opts: Object.fromEntries(Object.entries(opts).filter(([k]) => keys.has(k))),
      // A kind this user is never sent (env.phoneAlertsNever) is not in `options`, and the page draws no switch for it.
      options: Object.fromEntries(SMART_KINDS.filter((k) => smart.offers(p.user, k)).map((k) => [k, SMART_OPTIONS[k]])),
      quiet: deps.quietOf(p.user),
      /* person → on, for everybody but yourself (your own phone cannot tell you it is offline). */
      ...(deps.offline?.mayTell(p.user) ? { offline: Object.fromEntries(persons.filter((c) => c.key !== p.user && (c as { ha_person?: string | null }).ha_person).map((c) => [c.key, deps.offline!.alertOn(p.user, c.key)])) } : {}),
    };
  };

  app.get('/api/v1/smart-alerts', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    return view(p);
  });

  app.put<{ Body: { person?: unknown; kind?: unknown; place_id?: unknown; on?: unknown; opt?: unknown } }>('/api/v1/smart-alerts', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const b = req.body ?? {};
    const person = String(b.person ?? '');
    if (!people.visibleTo(p.role).some((c) => c.key === person)) return notFound(reply);
    if (b.kind === 'offline' && deps.offline) {
      if (typeof b.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
      if (!deps.offline.mayTell(p.user)) return reply.code(403).send({ error: 'phone alerts are not sent to this account' });
      deps.offline.setAlert(p.user, person, b.on);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/smart-alerts',
        target: person, params: { kind: 'offline', on: b.on }, decision: 'allow', reason: 'phone offline alert preference',
      });
      return view(p);
    }
    const kind = String(b.kind ?? '') as SmartPrefKind;
    if (!(SMART_KINDS as readonly string[]).includes(kind)) return reply.code(400).send({ error: `kind must be one of ${SMART_KINDS.join(', ')}` });
    if (!smart.offers(p.user, kind)) return reply.code(403).send({ error: 'phone alerts are not sent to this account' });
    if (b.on === undefined && b.opt === undefined) return reply.code(400).send({ error: 'send on (true/false) and/or opt' });
    if (b.on !== undefined && typeof b.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    let place: string | null = null;
    if (PLACE_KINDS.has(kind) && b.on !== undefined) {
      place = String(b.place_id ?? '');
      if (!people.places().some((q) => q.id === place)) return notFound(reply);
    }
    let opt: string | null = null;
    if (b.opt !== undefined) {
      opt = normOpt(kind, b.opt);
      if (opt === null) return reply.code(400).send({ error: `that ${kind} option is not one casa offers` });
    }
    if (opt !== null) smart.setOpt(p.user, person, kind, opt);
    if (typeof b.on === 'boolean') smart.setOn(p.user, person, kind, place, b.on);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/smart-alerts',
      target: place ? `${person}@${place}` : person, params: { kind, on: b.on, opt }, decision: 'allow', reason: 'smart alert preference',
    });
    return view(p);
  });
}
