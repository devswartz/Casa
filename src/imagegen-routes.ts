/*
 * HTTP for casa's image generator (src/imagegen.ts, docs/image-gen.md).
 *
 * AGENTS on any runner (the runner's own bearer, `Authorization: Bearer
 * casarun1.<runner>.<secret>`, plus `sid` = a casa TEAM session of that
 * runner, exactly like src/library-agent.ts; anything else is a 404/403):
 *   POST /api/v1/imagegen/agent/generate {sid, prompt, project?, title?, note?, width?, height?, steps?, seed?, cfg?, model?, negative?, style?, bw?, wake?}
 *   POST /api/v1/imagegen/agent/run      {sid, workflow, inputs?: [{name, b64} | {name, library_id, rev?}], outputs?, project?, title?, note?, save?, wake?}
 *   POST /api/v1/imagegen/agent/job      {sid, id}            -> the job (state, error, outputs with Library ids)
 *   POST /api/v1/imagegen/agent/output   {sid, id, index}     -> that output image's bytes, from ComfyUI
 *   POST /api/v1/imagegen/agent/status   {sid}                -> machine online?, ComfyUI up?, checkpoints
 * A job is visible only to sessions of the runner that started it.
 *
 * DEVON (admin, the Library's surface gate; anyone else 404):
 *   POST /api/v1/imagegen/generate, POST /api/v1/imagegen/run   (same bodies, no sid; project required)
 *   GET  /api/v1/imagegen/status, GET /api/v1/imagegen/jobs, GET /api/v1/imagegen/jobs/:id, GET /api/v1/imagegen/jobs/:id/output/:index
 *
 * Errors: {error, reason}. 503 imagegen_offline (asleep: nothing queued),
 * 503 comfyui_down, 409 runner_needs_update, 400 invalid / unknown_model,
 * 429 busy, 404 unknown job ("casa restarted" is one reason).
 */
import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import { Library, LibraryError } from './library.js';
import { savedByFor, type AgentSession } from './library-agent.js';
import { ImageGen, ImagegenError, MAX_INPUTS, MAX_INPUT_BYTES, jobView, type InputFile, type Job } from './imagegen.js';

export const IMAGEGEN_AGENT = '/api/v1/imagegen/agent';
export const IMAGEGEN_ACTIONS = ['generate', 'run', 'job', 'output', 'status'] as const;
const AGENT_PATHS = new Set<string>(IMAGEGEN_ACTIONS.map((a) => `${IMAGEGEN_AGENT}/${a}`));
/** A run carries its input images as base64: 8 x 24 MB, under Cloudflare's 100 MB. */
export const RUN_BODY_LIMIT = 90 * 1024 * 1024;

/** For the session preHandler: these exact routes carry the runner's bearer instead of a cookie. */
export function isAgentImagegenPath(method: string, url: string): boolean {
  return method === 'POST' && AGENT_PATHS.has(url.split('?')[0]!);
}

export interface ImagegenRouteDeps {
  gen: ImageGen; library: Library; audit: Audit;
  canView: (req: FastifyRequest) => boolean;
  runnerFor: (authorization: string | undefined) => string | null;
  session: (sid: string) => AgentSession | null;
  gpuJobProblem?: (sid: string, runner: string) => string | null;
}

const fail = (status: number, code: string, reason: string) => new ImagegenError(status, code, reason);
const bodyOf = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

export function registerImagegenRoutes(app: FastifyInstance, d: ImagegenRouteDeps): void {
  const { gen, library: lib } = d;
  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof ImagegenError || e instanceof LibraryError) return reply.code(e.status).send({ error: e.code, reason: e.message });
    throw e;
  };
  const audit = (user: string, role: string, method: string, params: Record<string, unknown>, decision: 'allow' | 'deny' = 'allow', reason?: string) =>
    d.audit.log({ user, role, source: role === 'runner' ? 'system' : 'ui', method, params, decision, ...(reason ? { reason } : {}) });

  /** Input images: bytes from the caller, or a Library item's file (by exact id). */
  const inputsOf = async (b: Record<string, unknown>): Promise<InputFile[]> => {
    if (b.inputs === undefined || b.inputs === null) return [];
    if (!Array.isArray(b.inputs)) throw fail(400, 'invalid', 'inputs must be a list of {name, b64} or {name, library_id}');
    if (b.inputs.length > MAX_INPUTS) throw fail(400, 'invalid', `at most ${MAX_INPUTS} input images`);
    const out: InputFile[] = [];
    for (const raw of b.inputs as Record<string, unknown>[]) {
      const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
      if (!name) throw fail(400, 'invalid', 'every input needs a name: the file name the workflow loads (e.g. "ref.png")');
      if (typeof raw.b64 === 'string') { out.push({ name, data: Buffer.from(raw.b64, 'base64') }); continue; }
      const id = typeof raw.library_id === 'string' ? raw.library_id.trim() : '';
      if (!/^[0-9a-f]{16}$/.test(id)) throw fail(400, 'invalid', `input ${name}: give b64 (the image) or library_id (an exact 16-hex Library id)`);
      const det = lib.detail(id);
      const want = raw.rev === undefined || raw.rev === null || raw.rev === '' ? null : String(raw.rev);
      const rev = want === null ? lib.pickRev(id) : det.revs.find((r) => String(r.n) === want || r.id === want);
      if (!rev) throw fail(404, 'not_found', `input ${name}: Library item ${id} has no revision ${want}`);
      if (rev.size > MAX_INPUT_BYTES) throw fail(400, 'invalid', `input ${name}: Library file is ${Math.round(rev.size / 1048576)} MB; at most ${MAX_INPUT_BYTES / 1048576} MB`);
      out.push({ name, data: await readFile(lib.blobPath(rev.sha256)) });
    }
    return out;
  };
  const summary = (b: Record<string, unknown>, j: Job) => ({ job: j.id, kind: j.kind, project: j.project, title: j.title, inputs: Array.isArray(b.inputs) ? b.inputs.length : 0, wake: b.wake === true });

  // ---- agents -------------------------------------------------------------
  const agent = (what: string, fn: (runner: string, s: AgentSession, sid: string, b: Record<string, unknown>, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const runner = d.runnerFor(req.headers.authorization);
      if (!runner) return reply.code(404).send({ error: 'not_found' });
      const b = bodyOf(req);
      const sid = typeof b.sid === 'string' ? b.sid : '';
      const s = sid ? d.session(sid) : null;
      if (!s || s.runner !== runner || !s.role) {
        audit(`runner:${runner}`, 'runner', `POST ${IMAGEGEN_AGENT}/${what}`, { sid: sid.slice(0, 8) }, 'deny', !s || s.runner !== runner ? 'not a session of this runner' : 'not a team session');
        return reply.code(403).send({ error: 'not_allowed', reason: 'only managers and workers started by casa on this runner may use the image generator' });
      }
      try { return await fn(runner, s, sid, b, reply); } catch (e) { return send(reply, e); }
    };
  const agentJob = (runner: string, b: Record<string, unknown>): Job => {
    const j = typeof b.id === 'string' ? gen.get(b.id) : null;
    if (!j || !j.owner.startsWith(`runner:${runner}/`)) throw fail(404, 'not_found', 'no such image job (jobs are kept 24 h, and a casa restart loses them)');
    return j;
  };
  const whoAgent = (runner: string, s: AgentSession, sid: string) => ({ owner: `runner:${runner}/${sid.slice(0, 8)}`, saved_by: savedByFor(s, sid), project: s.project });

  /** A session holding the machine's gpu or quiet lock would wait for itself (src/machine-lock.ts). */
  const ownLock = (sid: string) => { const why = d.gpuJobProblem?.(sid, gen.runner); if (why) throw fail(409, 'own_lock', why); };
  app.post(`${IMAGEGEN_AGENT}/generate`, agent('generate', async (runner, s, sid, b, reply) => {
    ownLock(sid);
    const j = await gen.generate(b, whoAgent(runner, s, sid));
    audit(`runner:${runner}`, 'runner', `POST ${IMAGEGEN_AGENT}/generate`, { sid: sid.slice(0, 8), ...summary(b, j) });
    return reply.code(201).send(jobView(j));
  }));
  app.post(`${IMAGEGEN_AGENT}/run`, { bodyLimit: RUN_BODY_LIMIT }, agent('run', async (runner, s, sid, b, reply) => {
    ownLock(sid);
    const j = await gen.runWorkflow(b, await inputsOf(b), whoAgent(runner, s, sid));
    audit(`runner:${runner}`, 'runner', `POST ${IMAGEGEN_AGENT}/run`, { sid: sid.slice(0, 8), ...summary(b, j) });
    return reply.code(201).send(jobView(j));
  }));
  app.post(`${IMAGEGEN_AGENT}/job`, agent('job', async (runner, _s, _sid, b) => jobView(agentJob(runner, b))));
  app.post(`${IMAGEGEN_AGENT}/output`, agent('output', async (runner, _s, _sid, b, reply) => {
    const o = await gen.output(agentJob(runner, b), Number(b.index ?? 0));
    return reply.header('content-type', 'application/octet-stream').header('x-filename', encodeURIComponent(o.filename)).header('cache-control', 'no-store').send(o.data);
  }));
  app.post(`${IMAGEGEN_AGENT}/status`, agent('status', async () => gen.status()));

  // ---- Devon ---------------------------------------------------------------
  const admin = (fn: (p: { user: string; role: string }, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!d.canView(req)) return reply.code(404).send({ error: 'not_found' });
      const p = (req as unknown as { principal: { user: string; role: string } }).principal;
      try { return await fn(p, req, reply); } catch (e) { return send(reply, e); }
    };
  const whoAdmin = (p: { user: string }) => ({ owner: `user:${p.user}`, saved_by: `${p.user} (image generator)`, project: '' });
  const adminJob = (req: FastifyRequest): Job => {
    const j = gen.get((req.params as { id: string }).id);
    if (!j) throw fail(404, 'not_found', 'no such image job (jobs are kept 24 h, and a casa restart loses them)');
    return j;
  };
  app.post('/api/v1/imagegen/generate', admin(async (p, req, reply) => {
    const b = bodyOf(req);
    const j = await gen.generate(b, whoAdmin(p));
    audit(p.user, p.role, 'POST /api/v1/imagegen/generate', summary(b, j));
    return reply.code(201).send(jobView(j));
  }));
  app.post('/api/v1/imagegen/run', { bodyLimit: RUN_BODY_LIMIT }, admin(async (p, req, reply) => {
    const b = bodyOf(req);
    const j = await gen.runWorkflow(b, await inputsOf(b), whoAdmin(p));
    audit(p.user, p.role, 'POST /api/v1/imagegen/run', summary(b, j));
    return reply.code(201).send(jobView(j));
  }));
  app.get('/api/v1/imagegen/status', admin(async () => gen.status()));
  app.get('/api/v1/imagegen/jobs', admin(async () => ({ jobs: [...gen.jobs.values()].reverse().map(jobView) })));
  app.get('/api/v1/imagegen/jobs/:id', admin(async (_p, req) => jobView(adminJob(req))));
  app.get('/api/v1/imagegen/jobs/:id/output/:index', admin(async (_p, req, reply) => {
    const o = await gen.output(adminJob(req), Number((req.params as { index: string }).index));
    return reply.header('content-type', /\.jpe?g$/i.test(o.filename) ? 'image/jpeg' : /\.webp$/i.test(o.filename) ? 'image/webp' : 'image/png')
      .header('content-disposition', `attachment; filename="${o.filename.replace(/[^\w.-]/g, '_')}"`).header('cache-control', 'no-store').send(o.data);
  }));
}
