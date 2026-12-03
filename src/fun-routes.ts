import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { People } from './people.js';
import type { Quiet } from './place-alerts.js';
import { hhmm } from './place-alerts.js';
import { STATUS_PRESETS } from './fun-text.js';
import { normStatus, STATUS_FOR, WEEKDAYS, type Fun, type PersonFun, type StatusFor, type ViewerFun } from './fun.js';

/**
 * The Map's fun set (src/fun.ts): the Fun screen's settings, statuses and
 * the week in review. Same gates as the rest of the Map: the `people`
 * surface, then `visibleTo(role)` — a key outside it is a 404.
 *
 * PERMISSIONS
 *  - A status is set by the person themself, nobody else (403). It is
 *    cleared by the person or an admin.
 *  - "About me" switches (auto status, streaks, hide stats, home-by time)
 *    are the caller's own person only: there is no key in the request.
 *  - "For me" switches (recap push, celebrations) are the caller's own.
 */
export function registerFunRoutes(app: FastifyInstance, deps: {
  fun: Fun;
  people: Pick<People, 'visibleTo' | 'list'>;
  audit: Pick<Audit, 'log'>;
  surfaceAllowed: (role: string) => boolean;
  quietOf: (viewer: string) => Quiet | null;
  devicesFor: (user: string) => number;
}): void {
  const { fun, people, audit } = deps;
  const who = (req: any) => req.principal as Principal;
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });
  const mine = (p: Principal) => people.list().find((c) => c.key === p.user)?.key ?? null;
  const log = (p: Principal, method: string, target: string, params: Record<string, unknown>, reason: string) => audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: 'allow', reason,
  });

  const view = (p: Principal) => {
    const me = mine(p);
    return {
      mode: fun.mode,
      devices: deps.devicesFor(p.user),
      me,
      status: me ? fun.statusOf(me) : null,
      person: me ? fun.personPrefs(me) : null,
      viewer: fun.viewerPrefs(p.user),
      presets: STATUS_PRESETS,
      status_for: STATUS_FOR,
      weekdays: WEEKDAYS,
      quiet: deps.quietOf(p.user),
    };
  };

  app.get('/api/v1/fun', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    return view(p);
  });

  app.put<{ Body: { person?: Record<string, unknown>; viewer?: Record<string, unknown> } }>('/api/v1/fun', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const b = req.body ?? {};
    const bool = (v: unknown, k: string): boolean | string => (typeof v === 'boolean' ? v : `${k} must be true or false`);
    const personPatch: Partial<PersonFun> = {};
    const viewerPatch: Partial<ViewerFun> = {};
    if (b.person !== undefined) {
      if (!mine(p)) return reply.code(400).send({ error: 'you are not on the map, so there is nothing about you to set' });
      for (const [k, v] of Object.entries(b.person ?? {})) {
        if (k === 'auto_drive' || k === 'streaks' || k === 'hide_stats') { const r = bool(v, k); if (typeof r === 'string') return reply.code(400).send({ error: r }); personPatch[k] = r; }
        else if (k === 'home_by') { if (hhmm(v) === null) return reply.code(400).send({ error: 'home_by must be HH:MM' }); personPatch.home_by = v as string; }
        else return reply.code(400).send({ error: `unknown setting ${k}` });
      }
    }
    for (const [k, v] of Object.entries(b.viewer ?? {})) {
      if (k === 'recap_push' || k === 'celebrate' || k === 'celebrate_push') { const r = bool(v, k); if (typeof r === 'string') return reply.code(400).send({ error: r }); viewerPatch[k] = r; }
      else if (k === 'recap_day') { if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 6) return reply.code(400).send({ error: 'recap_day must be 0 (Sunday) to 6' }); viewerPatch.recap_day = v as number; }
      else if (k === 'recap_time') { if (hhmm(v) === null) return reply.code(400).send({ error: 'recap_time must be HH:MM' }); viewerPatch.recap_time = v as string; }
      else return reply.code(400).send({ error: `unknown setting ${k}` });
    }
    if (!Object.keys(personPatch).length && !Object.keys(viewerPatch).length) return reply.code(400).send({ error: 'nothing to change' });
    const me = mine(p);
    if (me && Object.keys(personPatch).length) fun.setPersonPrefs(me, personPatch);
    if (Object.keys(viewerPatch).length) fun.setViewerPrefs(p.user, viewerPatch);
    log(p, 'PUT /api/v1/fun', me ?? p.user, { person: personPatch, viewer: viewerPatch }, 'fun settings');
    return view(p);
  });

  app.put<{ Params: { key: string }; Body: { emoji?: unknown; text?: unknown; for?: unknown } }>('/api/v1/people/:key/status', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const key = req.params.key;
    if (!people.visibleTo(p.role).some((c) => c.key === key)) return notFound(reply);
    if (key !== p.user) return reply.code(403).send({ error: 'forbidden', reason: 'only that person can set their status' });
    const b = req.body ?? {};
    const s = normStatus(b.emoji, b.text);
    if (typeof s === 'string') return reply.code(400).send({ error: s });
    const choice = String(b.for ?? 'today') as StatusFor;
    if (!(STATUS_FOR as readonly string[]).includes(choice)) return reply.code(400).send({ error: `for must be one of ${STATUS_FOR.join(', ')}` });
    const saved = fun.setStatus(key, s, choice, p.user);
    log(p, 'PUT /api/v1/people/:key/status', key, { for: choice }, 'map status');
    return { key, status: saved };
  });

  app.delete<{ Params: { key: string } }>('/api/v1/people/:key/status', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const key = req.params.key;
    if (!people.visibleTo(p.role).some((c) => c.key === key)) return notFound(reply);
    if (key !== p.user && p.role !== 'admin') return reply.code(403).send({ error: 'forbidden', reason: 'only that person or an admin can clear their status' });
    const had = fun.clearStatus(key);
    log(p, 'DELETE /api/v1/people/:key/status', key, { had }, 'map status cleared');
    return { key, status: null };
  });

  app.get('/api/v1/fun/recap', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    return fun.recap(people.visibleTo(p.role).map((c) => c.key));
  });
}
