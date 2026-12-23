/*
 * Machine locks over HTTP (src/machine-lock.ts, docs/ops/machine-lock.md).
 *
 * AGENTS, authenticated like casa-vault (src/vault-routes.ts): the runner's
 * bearer plus `sid` = a casa team session of that runner. Who holds a lock is
 * casa's own record of that session, never what the caller says.
 *   POST /api/v1/locks/agent/acquire {sid, locks, reason, machine?, ttl_s?, wait_s?}
 *        -> {state:'held', already, hold} | {state:'waiting', position, blocked_by, ...}  (ask again)
 *   POST /api/v1/locks/agent/renew   {sid, machine?, ttl_s?} -> {hold}
 *   POST /api/v1/locks/agent/release {sid, machine?}         -> {machine, name, released, left_line}
 *   POST /api/v1/locks/agent/status  {sid, machine?}         -> {problem, machines:[{holds, waiting}]}
 * `machine` defaults to the session's own.
 *
 * DEVON (admin; anyone else 404):
 *   GET  /api/v1/locks
 *   POST /api/v1/locks/release {machine, sid}
 *
 * Errors: {error, reason}, see LockError's codes in the design note.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import type { AgentSession } from './library-agent.js';
import { LockError, type MachineLocks, type Who } from './machine-lock.js';

export const LOCKS_AGENT = '/api/v1/locks/agent';
export const LOCK_ACTIONS = ['acquire', 'renew', 'release', 'status'] as const;
const PATHS = new Set<string>(LOCK_ACTIONS.map((a) => `${LOCKS_AGENT}/${a}`));

/** For the session preHandler: these exact routes carry the runner's bearer instead of a cookie. */
export function isAgentLockPath(method: string, url: string): boolean {
  return method === 'POST' && PATHS.has(url.split('?')[0]!);
}

export interface LockRouteDeps {
  locks: MachineLocks;
  audit: Pick<Audit, 'log'>;
  canView: (req: FastifyRequest) => boolean;
  runnerFor: (authorization: string | undefined) => string | null;
  session: (sid: string) => AgentSession | null;
}

const bodyOf = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

export function registerLockRoutes(app: FastifyInstance, d: LockRouteDeps): void {
  const { locks } = d;
  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof LockError) return reply.code(e.status).send({ error: e.code, reason: e.message, ...e.extra });
    throw e;
  };

  const agent = (action: (typeof LOCK_ACTIONS)[number], fn: (who: Who, b: Record<string, unknown>, reply: FastifyReply) => Promise<unknown>) =>
    app.post(`${LOCKS_AGENT}/${action}`, async (req, reply) => {
      const runner = d.runnerFor(req.headers.authorization);
      if (!runner) return reply.code(404).send({ error: 'not_found' });
      reply.header('cache-control', 'no-store');
      const b = bodyOf(req);
      const sid = typeof b.sid === 'string' ? b.sid : '';
      const s = sid ? d.session(sid) : null;
      if (!s || s.runner !== runner || !s.role) {
        d.audit.log({ user: `runner:${runner}/${sid.slice(0, 8)}`, role: 'runner', source: 'system', method: `locks.${action}`, params: { sid: sid.slice(0, 8) }, decision: 'deny', reason: !s || s.runner !== runner ? 'not a session of this runner' : 'not a team session' });
        return reply.code(403).send({ error: 'not_allowed', reason: 'only managers and workers started by casa on this runner may use machine locks' });
      }
      try { return await fn({ sid, runner, role: s.role, project: s.project, title: s.title ?? null }, b, reply); } catch (e) { return send(reply, e); }
    });

  agent('acquire', async (who, b, reply) => {
    // The caller hung up: it is no longer asking, so nothing may be given to it.
    const gone = new AbortController();
    const onClose = () => { if (!reply.raw.writableEnded) gone.abort(); };
    reply.raw.on('close', onClose);
    try { return await locks.acquire(who, b, gone.signal); } finally { reply.raw.off('close', onClose); }
  });
  agent('renew', async (who, b) => ({ hold: locks.renew(who, b) }));
  agent('release', async (who, b) => locks.release(who, b));
  agent('status', async (who, b) => locks.status(b.machine ? locks.machine(b.machine, who.runner) : undefined));

  const admin = (fn: (p: { user: string; role: string }, req: FastifyRequest) => unknown) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!d.canView(req)) return reply.code(404).send({ error: 'not_found' });
    const p = (req as unknown as { principal: { user: string; role: string } }).principal;
    try { return await fn(p, req); } catch (e) { return send(reply, e); }
  };
  app.get('/api/v1/locks', admin(() => locks.status()));
  app.post('/api/v1/locks/release', admin((p, req) => {
    const b = bodyOf(req);
    const e = locks.free(b.machine, b.sid, p.user);
    d.audit.log({ user: p.user, role: p.role, source: 'ui', method: 'locks.free', target: e.machine, params: { sid: e.sid.slice(0, 8), project: e.project, locks: e.locks }, decision: 'allow' });
    return { freed: e };
  }));
}
