import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { PersonLive } from './people.js';
import { actingRole } from './devicecreds.js';
import { clockFmt, glanceItem, glanceOrder } from './glance.js';
import type { LiveActivities } from './live.js';

/**
 * The glance (widgets, Siri) and Live Activities (B1/B3). See src/glance.ts,
 * src/live.ts and docs/ios-bundle.md.
 *
 *   GET    /api/v1/people/glance   the viewer's partner-first glance          session or device
 *   GET    /api/v1/live            my opt-ins, tokens, open episodes          session
 *   PUT    /api/v1/live/optin      {person, on}: Live Activity when they head home   session
 *   POST   /api/v1/live/tokens     {kind:'start', token} | {kind:'update', episode, token}   session or device
 *   POST   /api/v1/live/omw        {to: 'home' | <partner key>}: share my ETA     session or device
 *   DELETE /api/v1/live/omw        stop sharing it                                session or device
 *
 * A device credential acts with its USER's role here (actingRole); it is
 * still refused everything else at the edge (src/devicecreds.ts).
 */
export function registerLiveRoutes(app: FastifyInstance, deps: {
  live: LiveActivities;
  people: { live(): PersonLive[]; visibleTo(role: string): Array<{ key: string }>; list(): Array<{ key: string; name: string }> };
  /** Phone health (src/phone-health.ts): an offline phone's row says so in one plain line. Absent: never. */
  connection?: (key: string) => { offline: boolean; line: string | null } | null;
  audit: Pick<Audit, 'log'>;
  surfaceAllowed: (role: string) => boolean;
  roleOf: (user: string) => string | null;
  tz: string;
  now?: () => number;
}): void {
  const { live, audit } = deps;
  const now = () => (deps.now ?? Date.now)();
  const clock = clockFmt(deps.tz);
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });
  /** The caller and the role they act with, or null (already answered 404). */
  const caller = (req: any, reply: any): { p: Principal; role: string } | null => {
    const p = req.principal as Principal;
    const role = actingRole(p, deps.roleOf);
    if (!role || !deps.surfaceAllowed(role)) { notFound(reply); return null; }
    return { p, role };
  };
  const log = (p: Principal, role: string, method: string, target: string, params: Record<string, unknown>, ok: boolean, reason: string) => audit.log({
    user: p.user, role, device: p.device, source: p.via === 'device' ? 'shortcut' : 'ui', method, target, params,
    decision: ok ? 'allow' : 'deny', reason,
  });

  app.get('/api/v1/people/glance', async (req, reply) => {
    const c = caller(req, reply);
    if (!c) return;
    const t = now();
    const allowed = new Set(deps.people.visibleTo(c.role).map((x) => x.key));
    const items = deps.people.live().filter((x) => allowed.has(x.key)).map((x) => {
      let eta = null;
      try { eta = x.key === c.p.user ? null : live.glanceEta(c.p.user, x.key, t); } catch { eta = null; }
      let conn = null;
      try { conn = deps.connection?.(x.key) ?? null; } catch { conn = null; }
      return glanceItem(x, { isMe: x.key === c.p.user, now: t, clock, eta, offline: conn?.offline ? conn.line : null });
    });
    return { asof_ms: t, tz: deps.tz, people: glanceOrder(items) };
  });

  app.get('/api/v1/live', async (req, reply) => {
    const c = caller(req, reply);
    if (!c) return;
    const visible = new Set(deps.people.visibleTo(c.role).map((x) => x.key));
    const shape = (e: ReturnType<LiveActivities['open']>[number]) => ({
      id: e.id, subject: e.subject, viewer: e.viewer, kind: e.kind, to: e.dest_id, started_ms: e.started_ms,
      delivered: e.start_sent > 0, error: e.start_error, state: e.last_state ? JSON.parse(e.last_state) : null,
    });
    const tokens = live.startTokens(c.p.user).length;
    return {
      optin: live.optins(c.p.user).filter((k) => visible.has(k)),
      start_tokens: tokens,
      can_start: tokens > 0,
      can_start_reason: tokens > 0 ? null : 'No Live Activity token from your phone yet: needs CasaHub 1.0.2 on iOS 17.2 or later, opened once.',
      watching: live.open({ viewer: c.p.user }).filter((e) => visible.has(e.subject)).map(shape),
      sharing: live.open({ subject: c.p.user }).filter((e) => e.kind === 'omw').map(shape),
      partners: live.partnersOf(c.p.user).map((k) => ({ key: k, name: deps.people.list().find((x) => x.key === k)?.name ?? k })),
    };
  });

  app.put<{ Body: { person?: unknown; on?: unknown } }>('/api/v1/live/optin', async (req, reply) => {
    const c = caller(req, reply);
    if (!c) return;
    const person = String(req.body?.person ?? '');
    if (person === c.p.user || !deps.people.visibleTo(c.role).some((x) => x.key === person)) return notFound(reply);
    if (typeof req.body?.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    live.setOptin(c.p.user, person, req.body.on);
    log(c.p, c.role, 'PUT /api/v1/live/optin', person, { on: req.body.on }, true, 'live activity opt-in');
    return { person, on: req.body.on };
  });

  app.post<{ Body: { kind?: unknown; token?: unknown; episode?: unknown } }>('/api/v1/live/tokens', async (req, reply) => {
    const c = caller(req, reply);
    if (!c) return;
    const token = String(req.body?.token ?? '');
    // APNs tokens are hex. Bounded so a junk body cannot fill a table.
    if (!/^[0-9a-fA-F]{32,400}$/.test(token)) return reply.code(400).send({ error: 'token must be hex' });
    if (req.body?.kind === 'start') {
      live.registerStartToken(c.p.user, token.toLowerCase(), c.p.device ?? null);
      return { ok: true, kind: 'start' };
    }
    if (req.body?.kind === 'update') {
      const ep = Number(req.body?.episode);
      if (!Number.isInteger(ep) || ep <= 0) return reply.code(400).send({ error: 'episode must be a positive integer' });
      const r = live.registerUpdateToken(c.p.user, ep, token.toLowerCase());
      if (r === 'not_found') return notFound(reply);
      if (r === 'ended') return reply.code(410).send({ error: 'ended', reason: 'That Live Activity has already ended.' });
      return { ok: true, kind: 'update', episode: ep };
    }
    return reply.code(400).send({ error: "kind must be 'start' or 'update'" });
  });

  app.post<{ Body: { to?: unknown } }>('/api/v1/live/omw', async (req, reply) => {
    const c = caller(req, reply);
    if (!c) return;
    const to = String(req.body?.to ?? 'home');
    const out = await live.omwStart(c.p.user, to);
    log(c.p, c.role, 'POST /api/v1/live/omw', to, out.ok ? { partners: out.partners.map((x) => ({ user: x.user, ok: x.ok })) } : { error: out.error }, out.ok, out.ok ? 'on my way started' : `on my way not started: ${out.error}`);
    if (!out.ok) {
      if (out.status === 404) return notFound(reply);
      return reply.code(out.status).send({ error: out.error, reason: out.reason });
    }
    return out;
  });

  app.delete('/api/v1/live/omw', async (req, reply) => {
    const c = caller(req, reply);
    if (!c) return;
    const n = await live.omwStop(c.p.user);
    log(c.p, c.role, 'DELETE /api/v1/live/omw', c.p.user, { ended: n }, true, 'on my way stopped');
    return { ok: true, ended: n };
  });
}
