/*
 * HTTP for casa's image & 3D harness (src/harness.ts, docs/image-3d-harness.md §10.2).
 *
 * AGENTS on any runner (the runner's own bearer plus `sid` = a casa TEAM
 * session of that runner, exactly like src/imagegen-routes.ts; a bad bearer is
 * a 404, anything else a 403, audited). All POST, JSON, under /api/v1/harness/agent:
 *   capabilities {sid, refresh?}                         -> capabilities + {online, machine}
 *   run          {sid, workflow|steps|reproduce, …}       -> 201 job
 *   script       {sid, engine, code|file, …}              -> 201 job
 *   job          {sid, id, action?}                       -> job + manifest / validation summary, previews
 *   jobs         {sid, state?, limit?}                    -> this runner's jobs
 *   cancel       {sid, id}                                -> job
 *   files        {sid, id, dir?}                          -> [{path, bytes, sha256, kind}]
 *   file         {sid, id, path, offset?, length?<=32MB}  -> raw bytes (x-sha256 of the range, x-total-bytes)
 *   uploads      {sid, name, bytes}                       -> 201 {upload, chunk_bytes}
 *     PUT  uploads/:u?offset=N&sid=…  raw part <= 32 MB   -> {received, sha256}
 *     POST uploads/:u/finish {sid, sha256}                -> the daemon's upload record
 *   save         {sid, id, outputs[], project?, title?, note?} -> Library items
 *   assets       {sid, action: list|get|add|remove, …}
 * The PUT carries `sid` in the query (its body is the raw part); it is
 * checked the same way.
 *
 * DEVON (admin, the Library's surface gate; anyone else 404):
 *   GET /api/v1/harness/status, /jobs, /jobs/:id, /jobs/:id/file?path=   POST /api/v1/harness/cancel/:id
 *
 * Errors: {error, reason}. 503 harness_offline (+ last_state on job reads) /
 * harness_down / wake_failed, 409 runner_needs_update / harness_outdated /
 * checksum_mismatch, 400 invalid (and the daemon's own codes), 403 forbidden,
 * 404 not_found.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import { LibraryError } from './library.js';
import { savedByFor, type AgentSession } from './library-agent.js';
import { Harness, HarnessError, PART_BYTES, relpathOk, type Who } from './harness.js';

export const HARNESS_AGENT = '/api/v1/harness/agent';
export const HARNESS_ACTIONS = ['capabilities', 'run', 'script', 'job', 'jobs', 'cancel', 'files', 'file', 'uploads', 'save', 'assets'] as const;
const AGENT_PATHS = new Set<string>(HARNESS_ACTIONS.map((a) => `${HARNESS_AGENT}/${a}`));
const UPLOAD_PART = /^\/api\/v1\/harness\/agent\/uploads\/up_[0-9a-f]{4,32}$/;
const UPLOAD_FINISH = /^\/api\/v1\/harness\/agent\/uploads\/up_[0-9a-f]{4,32}\/finish$/;
/** A script's code rides in the JSON body. */
export const SUBMIT_BODY_LIMIT = 4 * 1024 * 1024;

/** For the session preHandler: these exact routes carry the runner's bearer instead of a cookie. */
export function isAgentHarnessPath(method: string, url: string): boolean {
  const p = url.split('?')[0]!;
  if (method === 'POST' && (AGENT_PATHS.has(p) || UPLOAD_FINISH.test(p))) return true;
  return method === 'PUT' && UPLOAD_PART.test(p);
}

export interface HarnessRouteDeps {
  harness: Harness; audit: Audit;
  canView: (req: FastifyRequest) => boolean;
  runnerFor: (authorization: string | undefined) => string | null;
  session: (sid: string) => AgentSession | null;
  gpuJobProblem?: (sid: string, runner: string) => string | null;
}

const bodyOf = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

export function registerHarnessRoutes(app: FastifyInstance, d: HarnessRouteDeps): void {
  const h = d.harness;
  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof HarnessError) return reply.code(e.status).send({ error: e.code, reason: e.message, ...e.extra });
    if (e instanceof LibraryError) return reply.code(e.status).send({ error: e.code, reason: e.message });
    throw e;
  };
  const audit = (user: string, role: string, method: string, params: Record<string, unknown>, decision: 'allow' | 'deny' = 'allow', reason?: string) =>
    d.audit.log({ user, role, source: role === 'runner' ? 'system' : 'ui', method, params, decision, ...(reason ? { reason } : {}) });

  // ---- agents -------------------------------------------------------------
  type AgentFn = (who: Who, s: AgentSession, b: Record<string, unknown>, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  const agent = (what: string, fn: AgentFn, sidFrom: 'body' | 'query' = 'body') => async (req: FastifyRequest, reply: FastifyReply) => {
    const runner = d.runnerFor(req.headers.authorization);
    if (!runner) return reply.code(404).send({ error: 'not_found' });
    const b = sidFrom === 'body' ? bodyOf(req) : {};
    const raw = sidFrom === 'body' ? b.sid : (req.query as Record<string, unknown> | undefined)?.sid;
    const sid = typeof raw === 'string' ? raw : '';
    const s = sid ? d.session(sid) : null;
    if (!s || s.runner !== runner || !s.role) {
      audit(`runner:${runner}`, 'runner', `POST ${HARNESS_AGENT}/${what}`, { sid: sid.slice(0, 8) }, 'deny', !s || s.runner !== runner ? 'not a session of this runner' : 'not a team session');
      return reply.code(403).send({ error: 'forbidden', reason: 'only managers and workers started by casa on this runner may use the harness' });
    }
    // owner is runner:<r>/<first 8 hex of the sid> (the daemon's owner pattern).
    const sid8 = sid.replace(/[^0-9a-f]/gi, '').slice(0, 8).toLowerCase().padEnd(8, '0');
    const who: Who = { owner: `runner:${runner}/${sid8}`, saved_by: savedByFor(s, sid), runner };
    try { return await fn(who, s, b, req, reply); } catch (e) { return send(reply, e); }
  };
  const logged = (what: string, fn: AgentFn): AgentFn => async (who, s, b, req, reply) => {
    const r = await fn(who, s, b, req, reply);
    const j = r as { id?: string } | undefined;
    audit(`runner:${who.runner}`, 'runner', `POST ${HARNESS_AGENT}/${what}`, { owner: who.owner, ...(j?.id ? { job: j.id } : {}), ...(typeof b.workflow === 'string' ? { workflow: b.workflow } : {}), ...(typeof b.engine === 'string' ? { engine: b.engine } : {}), wake: b.wake === true });
    return r;
  };

  /** A session holding the machine's gpu or quiet lock would wait for itself (src/machine-lock.ts). */
  const ownLock = (b: Record<string, unknown>) => { const why = d.gpuJobProblem?.(String(b.sid), h.runner); if (why) throw new HarnessError(409, 'own_lock', why); };
  app.post(`${HARNESS_AGENT}/capabilities`, agent('capabilities', async (_w, _s, b) => h.capabilities(b.refresh === true)));
  app.post(`${HARNESS_AGENT}/run`, { bodyLimit: SUBMIT_BODY_LIMIT }, agent('run', logged('run', async (who, _s, b, _r, reply) => { ownLock(b); return reply.code(201).send(await h.run(b, who)); })));
  app.post(`${HARNESS_AGENT}/script`, { bodyLimit: SUBMIT_BODY_LIMIT }, agent('script', logged('script', async (who, _s, b, _r, reply) => { ownLock(b); return reply.code(201).send(await h.script(b, who)); })));
  app.post(`${HARNESS_AGENT}/job`, agent('job', async (who, _s, b) => h.view(b.id, who, b.action)));
  app.post(`${HARNESS_AGENT}/jobs`, agent('jobs', async (who, _s, b) => h.jobs(who, b)));
  app.post(`${HARNESS_AGENT}/cancel`, agent('cancel', logged('cancel', async (who, _s, b) => h.cancel(b.id, who))));
  app.post(`${HARNESS_AGENT}/files`, agent('files', async (who, _s, b) => h.files(b.id, b.dir, who)));
  app.post(`${HARNESS_AGENT}/file`, agent('file', async (who, _s, b, _r, reply) => {
    const f = await h.fileRange(b.id, b.path, b.offset, b.length, who);
    return reply.header('content-type', 'application/octet-stream').header('x-sha256', f.sha256).header('x-total-bytes', String(f.total))
      .header('cache-control', 'no-store').send(f.data);
  }));
  app.post(`${HARNESS_AGENT}/uploads`, agent('uploads', async (who, _s, b, _r, reply) => reply.code(201).send(await h.uploadStart(b, who))));
  app.register(async (sub) => {
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    sub.put(`${HARNESS_AGENT}/uploads/:u`, { bodyLimit: PART_BYTES + 1 }, agent('uploads', async (who, _s, _b, req) => {
      const q = req.query as Record<string, string | undefined>;
      const body = req.body as NodeJS.ReadableStream | undefined;
      if (!body || typeof (body as { pipe?: unknown }).pipe !== 'function') throw new HarnessError(400, 'invalid', 'send the part as the request body');
      return h.uploadPart((req.params as { u: string }).u, Number(q.offset), body, who);
    }, 'query'));
  });
  app.post(`${HARNESS_AGENT}/uploads/:u/finish`, agent('uploads', async (who, _s, b, req) => h.uploadFinish((req.params as { u: string }).u, b.sha256, who)));
  app.post(`${HARNESS_AGENT}/save`, agent('save', logged('save', async (who, _s, b) => h.save(b, who))));
  app.post(`${HARNESS_AGENT}/assets`, agent('assets', async (who, _s, b, _r, reply) => {
    const r = await h.assets(b, who);
    return reply.code(b.action === 'add' ? 201 : 200).send(r);
  }));

  // ---- Devon ---------------------------------------------------------------
  const admin = (fn: (p: { user: string; role: string }, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!d.canView(req)) return reply.code(404).send({ error: 'not_found' });
      const p = (req as unknown as { principal: { user: string; role: string } }).principal;
      try { return await fn(p, req, reply); } catch (e) { return send(reply, e); }
    };
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  app.get('/api/v1/harness/status', admin(async () => h.status()));
  app.get('/api/v1/harness/jobs', admin(async (_p, req) => {
    const q = req.query as Record<string, string | undefined>;
    return { jobs: await h.jobs(null, { state: q.state || undefined, limit: q.limit ? Number(q.limit) : undefined }) };
  }));
  app.get('/api/v1/harness/jobs/:id', admin(async (_p, req) => h.view(id(req), null)));
  app.get('/api/v1/harness/jobs/:id/file', admin(async (_p, req, reply) => {
    const path = (req.query as { path?: string }).path;
    if (!relpathOk(path)) throw new HarnessError(400, 'invalid', 'path must be relative to the job');
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : undefined;
    const ref = (await h.files(id(req), dir, null)).find((f: { path: string }) => f.path === path);
    if (!ref) throw new HarnessError(404, 'not_found', `job ${id(req)} has no file ${path}`);
    const name = path.split('/').pop()!.replace(/[^\w.-]/g, '_');
    return reply.header('content-type', 'application/octet-stream').header('content-length', String(ref.bytes)).header('x-sha256', String(ref.sha256 ?? ''))
      .header('content-disposition', `attachment; filename="${name}"`).header('cache-control', 'no-store').send(h.fileStream(id(req), path, ref.bytes));
  }));
  app.post('/api/v1/harness/cancel/:id', admin(async (p, req) => {
    const j = await h.cancel(id(req), null);
    audit(p.user, p.role, 'POST /api/v1/harness/cancel', { job: j.id });
    return j;
  }));
}
