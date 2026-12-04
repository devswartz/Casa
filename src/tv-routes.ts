/**
 * TV control routes (/api/v1/tv/*), see src/tv-control.ts and docs/tv-control.md.
 *
 * The gate is Play on TV's: the `media` surface (Devon and Vida, never a guest).
 * Every action is audited (who and what, never a token and never typed text).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { TvControlError, type TvControl, type TvControlCode } from './tv-control.js';

export interface TvRoutesDeps {
  tv: TvControl;
  audit: Audit;
  gate: (req: any, reply: any, surface: string) => Principal | null;
}

const P = '/api/v1/tv';

const STATUS: Record<TvControlCode, number> = {
  not_configured: 503, not_found: 404, bad_request: 400, rate_limited: 429, busy: 409,
  launcher_unreachable: 502, launcher_refused: 502, launcher_busy: 409, launcher_unavailable: 503, launcher_rate_limited: 429, launcher_rejected: 502, endpoint_missing: 501, launcher_error: 502,
  ha_unreachable: 502, ha_error: 502,
};

export function registerTvRoutes(app: FastifyInstance, deps: TvRoutesDeps): void {
  const { tv, audit, gate } = deps;

  const tvGate = (req: any, reply: any): Principal | null => {
    const p = gate(req, reply, 'media');
    if (!p) return null;
    if (p.role === 'guest') { reply.code(403).send({ error: 'forbidden', service: 'tv', reason: 'guests cannot use the TV' }); return null; }
    return p;
  };
  const log = (p: Principal, method: string, target: string, params: Record<string, unknown>, ok: boolean, reason?: string) =>
    audit.log({ user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: ok ? 'allow' : 'deny', ...(reason ? { reason } : {}) });
  const err = (reply: FastifyReply, e: unknown) => {
    if (e instanceof TvControlError) {
      if (e.retryAfterS) reply.header('retry-after', String(Math.ceil(e.retryAfterS)));
      return reply.code(STATUS[e.code] ?? 502).send({ error: e.code, service: 'tv', reason: e.reason });
    }
    throw e;
  };
  /** Run one action: audit allow/deny with the reason, answer with the result or the error. */
  const act = async (req: any, reply: FastifyReply, p: Principal, route: string, target: string, params: Record<string, unknown>, fn: () => Promise<unknown>) => {
    try {
      const r = await fn();
      log(p, `POST ${P}/${route}`, target, params, true);
      return r;
    } catch (e) {
      if (e instanceof TvControlError) log(p, `POST ${P}/${route}`, target, { ...params, error: e.code }, false, e.reason);
      return err(reply, e);
    }
  };

  app.get(`${P}/status`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    return tv.status();
  });

  app.get<{ Params: { id: string } }>(`${P}/games/:id/icon`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    try {
      const icon = await tv.gameIcon(req.params.id);
      return reply.code(200).header('content-type', icon.type).header('cache-control', 'private, max-age=3600')
        .header('x-content-type-options', 'nosniff').send(icon.body);
    } catch (e) { return err(reply, e); }
  });

  app.post<{ Body: { action?: string } }>(`${P}/power`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const action = req.body?.action ?? (req.body as any)?.state;
    if (action !== 'on' && action !== 'off') return reply.code(400).send({ error: 'bad_request', service: 'tv', reason: 'action is on or off' });
    return act(req, reply, p, 'power', `power ${action}`, {}, async () => {
      const { job } = tv.startJob(p.user, action);
      return reply.code(202).send(job);
    });
  });

  app.post<{ Body: { hdmi?: number } }>(`${P}/input`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const hdmi = Number(req.body?.hdmi);
    if (!Number.isInteger(hdmi) || hdmi < 1 || hdmi > 3) return reply.code(400).send({ error: 'bad_request', service: 'tv', reason: 'hdmi is 1, 2 or 3' });
    return act(req, reply, p, 'input', `input hdmi ${hdmi}`, {}, async () => reply.code(202).send(tv.startJob(p.user, 'input', hdmi).job));
  });

  app.get<{ Params: { id: string } }>(`${P}/power/:id`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const j = tv.job(String(req.params.id));
    if (!j) return reply.code(404).send({ error: 'not_found', service: 'tv', reason: 'no such TV power job' });
    return j;
  });

  app.post<{ Body: { tile?: unknown; game?: unknown } }>(`${P}/launch`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const b = req.body ?? {};
    return act(req, reply, p, 'launch', `launch ${String(b.tile ?? b.game ?? '').slice(0, 64)}`, {}, async () => ({ ok: true, ...(await tv.launch(b)) }));
  });

  app.post(`${P}/home`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    return act(req, reply, p, 'home', 'home', {}, async () => ({ ok: true, ...(await tv.home()) }));
  });

  app.post(`${P}/camera`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    return act(req, reply, p, 'camera', 'camera', {}, async () => ({ ok: true, ...(await tv.camera()) }));
  });

  app.post<{ Body: { key?: unknown; repeat?: unknown } }>(`${P}/nav`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const b = req.body ?? {};
    return act(req, reply, p, 'nav', `nav ${String(b.key ?? '').slice(0, 16)}`, { repeat: b.repeat ?? 1 }, async () => {
      const r = await tv.nav(p.user, b.key, b.repeat);
      return { ok: true, key: b.key, ...(r && typeof r === 'object' ? r : {}) };
    });
  });

  app.post<{ Body: { text?: unknown } }>(`${P}/text`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const t = req.body?.text;
    // What was typed can be a password: only its length is recorded.
    return act(req, reply, p, 'text', 'text', { chars: typeof t === 'string' ? t.length : 0 }, async () => ({ ok: true, ...(await tv.text(p.user, t)) }));
  });

  app.post<{ Body: { action?: unknown } }>(`${P}/volume`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    return act(req, reply, p, 'volume', `volume ${String(req.body?.action ?? '').slice(0, 8)}`, {}, async () => tv.volume(p.user, req.body?.action));
  });
}
