/*
 * Saving to the Library from an agent on ANY runner (docs/library.md "Saving
 * from an agent"): the runner's mcp__casa__save_to_library tool
 * (runner/src/library-save.mjs) reads the file on its own machine and sends
 * it here in parts.
 *
 * Auth is the runner's own credential, the one its link already uses
 * (`Authorization: Bearer casarun1.<runner>.<secret>`, checked by
 * authenticateRunner in src/claude.ts against the SHA-256 casa holds). No new
 * credential, no session cookie. On top of that the named session must be a
 * casa TEAM session (manager, worker, deploy) that belongs to that runner: a
 * phone session or anything else is refused. `saved_by` is composed HERE from
 * casa's own row (role, short id, project, runner), never taken from the
 * caller. Viewing stays admin-only (library-routes.ts); nothing here reads.
 *
 *   POST   /api/v1/library/agent/uploads            {sid, filename, size, project?, title?, note?, tags?, replaces?, share_days?}
 *                                                   -> 201 {upload, part_bytes, limit_bytes}
 *   PUT    /api/v1/library/agent/uploads/:id?offset=N   raw part (<= part_bytes), in order
 *                                                   -> {received}
 *   POST   /api/v1/library/agent/uploads/:id/finish  {sha256}
 *                                                   -> 201/200 {item_id, rev_id, rev, title, project, created, link, preview, share?}
 *   DELETE /api/v1/library/agent/uploads/:id         drop an unfinished upload
 *
 * Why parts: the runner reaches casa through Cloudflare, whose request body
 * limit (100 MB) is below the Library's per-file cap. Each part streams to a
 * temp file (never buffered whole); the finished file streams into
 * Library.save, which applies every Library cap again. An unfinished upload
 * expires after UPLOAD_IDLE_MS.
 */
import { createHash, randomBytes, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import { Library, LibraryError, LIMITS, EXPIRY_DAYS, normTags } from './library.js';

export const AGENT_PREFIX = '/api/v1/library/agent/uploads';
/** One part: well under Cloudflare's 100 MB request limit. */
export const PART_BYTES = 32 * 1024 * 1024;
export const UPLOAD_IDLE_MS = 15 * 60_000;
export const MAX_OPEN_PER_RUNNER = 4;
const ID_RE = /^[0-9a-f]{32}$/;
const PATH_RE = /^\/api\/v1\/library\/agent\/uploads(?:\/[0-9a-f]{32}(?:\/finish)?)?$/;

/** For the session preHandler: these exact routes carry their own credential (the runner's bearer). */
export function isAgentLibraryPath(method: string, url: string): boolean {
  const p = url.split('?')[0]!;
  if (!PATH_RE.test(p)) return false;
  if (p === AGENT_PREFIX) return method === 'POST';
  if (p.endsWith('/finish')) return method === 'POST';
  return method === 'PUT' || method === 'DELETE';
}

/** What casa knows about the calling session. */
export interface AgentSession { runner: string; role: string | null; project: string; title?: string | null }

export interface LibraryAgentDeps {
  library: Library; audit: Audit; publicBase: string;
  /** The runner id for a valid runner bearer, else null (src/claude.ts authenticateRunner). */
  runnerFor: (authorization: string | undefined) => string | null;
  /** casa's row for a session id, or null. */
  session: (sid: string) => AgentSession | null;
  now?: () => number;
}

interface Upload {
  id: string; runner: string; sid: string; size: number; received: number; hash: Hash; tmp: string;
  busy: boolean; broken: string | null; last: number;
  meta: { filename: string; project: string; title?: string; note?: string; tags?: string[]; replaces?: string; saved_by: string; share_days: number | null };
}

const fail = (status: number, code: string, reason: string) => new LibraryError(status, code, reason);
const mb = (n: number) => `${Math.round((n / 1048576) * 10) / 10} MB`;

/** "worker 95711655 · Casa@ct105", clipped to the Library's saved_by limit. */
export function savedByFor(s: AgentSession, sid: string): string {
  const head = `${s.role ?? 'session'} ${sid.slice(0, 8)} · `;
  const tail = `@${s.runner}`;
  const room = Math.max(0, LIMITS.savedBy - head.length - tail.length);
  const project = s.project.length > room ? `${s.project.slice(0, Math.max(0, room - 1))}…` : s.project;
  return `${head}${project}${tail}`.slice(0, LIMITS.savedBy);
}

export function registerLibraryAgentRoutes(app: FastifyInstance, d: LibraryAgentDeps): () => void {
  const lib = d.library;
  const now = d.now ?? Date.now;
  const uploads = new Map<string, Upload>();

  const drop = async (u: Upload) => { uploads.delete(u.id); await unlink(u.tmp).catch(() => {}); };
  const sweep = () => { for (const u of uploads.values()) if (!u.busy && now() - u.last > UPLOAD_IDLE_MS) void drop(u); };
  const timer = setInterval(sweep, 60_000);
  timer.unref?.();

  const audit = (runner: string, method: string, params: Record<string, unknown>, decision: 'allow' | 'deny' = 'allow', reason?: string) =>
    d.audit.log({ user: `runner:${runner}`, role: 'runner', source: 'system', method, params, decision, ...(reason ? { reason } : {}) });

  /** Runner auth for every route: a wrong or missing bearer is a plain 404, like every refusal here. */
  const route = (fn: (runner: string, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    const runner = d.runnerFor(req.headers.authorization);
    if (!runner) return reply.code(404).send({ error: 'not_found' });
    sweep();
    try { return await fn(runner, req, reply); } catch (e) {
      if (e instanceof LibraryError) return reply.code(e.status).send({ error: e.code, reason: e.message, ...((e as { extra?: object }).extra ?? {}) });
      throw e;
    }
  };
  const mine = (runner: string, req: FastifyRequest): Upload => {
    const id = (req.params as { id: string }).id;
    const u = ID_RE.test(id) ? uploads.get(id) : undefined;
    if (!u || u.runner !== runner) throw fail(404, 'no_upload', 'no such upload (it may have expired after 15 minutes idle); start again');
    return u;
  };

  app.post(AGENT_PREFIX, route(async (runner, req, reply) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const sid = typeof b.sid === 'string' ? b.sid : '';
    const s = sid ? d.session(sid) : null;
    if (!s || s.runner !== runner) {
      audit(runner, 'POST /api/v1/library/agent', { sid: sid.slice(0, 8) }, 'deny', 'not a session of this runner');
      throw fail(403, 'not_allowed', 'only a casa session on this runner may save to the Library');
    }
    if (!s.role) {
      audit(runner, 'POST /api/v1/library/agent', { sid: sid.slice(0, 8) }, 'deny', 'not a team session');
      throw fail(403, 'not_allowed', 'only managers and workers started by casa may save to the Library');
    }
    const size = Number(b.size);
    if (!Number.isSafeInteger(size) || size < 0) throw fail(400, 'invalid', 'size must be the file\'s size in bytes');
    if (size === 0) throw fail(400, 'invalid', 'the file is empty');
    if (size > LIMITS.uploadBytes) throw fail(413, 'too_large', `the file is ${mb(size)}; the Library takes up to ${mb(LIMITS.uploadBytes)} per file`);
    // The storage caps (total / free disk), where this build has them.
    const pre = (lib as unknown as { precheck?: (n: number) => Promise<void> }).precheck;
    if (pre) await pre.call(lib, size);
    let share: number | null = null;
    if (b.share_days !== undefined && b.share_days !== null) {
      share = Number(b.share_days);
      if (!(EXPIRY_DAYS as readonly number[]).includes(share)) throw fail(400, 'invalid', `share_days must be one of ${EXPIRY_DAYS.join(', ')}`);
    }
    const text = (k: string): string | undefined => {
      const v = b[k];
      if (v === undefined || v === null || v === '') return undefined;
      if (typeof v !== 'string') throw fail(400, 'invalid', `${k} must be text`);
      return v;
    };
    const filename = text('filename');
    if (!filename) throw fail(400, 'invalid', 'filename is required');
    const project = text('project') ?? s.project;
    const tags = b.tags === undefined || b.tags === null ? undefined : normTags(b.tags);
    const replaces = text('replaces');
    if (replaces && !lib.item(replaces)) throw fail(404, 'not_found', `no item ${replaces} to replace`);
    if ([...uploads.values()].filter((u) => u.runner === runner).length >= MAX_OPEN_PER_RUNNER) {
      throw fail(429, 'busy', `this runner already has ${MAX_OPEN_PER_RUNNER} uploads in progress; finish or wait for those first`);
    }
    const id = randomBytes(16).toString('hex');
    const u: Upload = {
      id, runner, sid, size, received: 0, hash: createHash('sha256'), tmp: join(lib.dir, 'tmp', `agent-${id}.part`), busy: false, broken: null, last: now(),
      meta: { filename, project, title: text('title'), note: text('note'), tags, replaces, saved_by: savedByFor(s, sid), share_days: share },
    };
    // Validate the metadata now (lengths, characters), so a bad title fails before a byte is sent.
    validateMeta(u.meta);
    uploads.set(id, u);
    return reply.code(201).send({ upload: id, part_bytes: PART_BYTES, limit_bytes: LIMITS.uploadBytes });
  }));

  app.register(async (sub) => {
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    sub.put(`${AGENT_PREFIX}/:id`, { bodyLimit: PART_BYTES + 1 }, route(async (runner, req) => {
      const u = mine(runner, req);
      if (u.broken) throw fail(409, 'broken', `this upload failed earlier (${u.broken}); start again`);
      if (u.busy) throw fail(409, 'busy', 'a part of this upload is already being received');
      const offset = Number((req.query as { offset?: string }).offset);
      if (offset !== u.received) throw fail(409, 'bad_offset', `expected the part at offset ${u.received}, got ${String((req.query as { offset?: string }).offset)}`);
      const body = req.body as NodeJS.ReadableStream | undefined;
      if (!body || typeof (body as { pipe?: unknown }).pipe !== 'function') throw fail(400, 'invalid', 'send the part as the request body');
      u.busy = true;
      try {
        await new Promise<void>((resolve, reject) => {
          const out = createWriteStream(u.tmp, { flags: u.received ? 'a' : 'w', mode: 0o640 });
          let n = 0;
          const bad = (e: Error) => { body.unpipe?.(out); out.destroy(); (body as { resume?: () => void }).resume?.(); reject(e); };
          body.on('data', (c: Buffer) => {
            n += c.length;
            if (n > PART_BYTES || u.received + n > u.size) return bad(fail(413, 'too_large', `more bytes than the ${u.size} declared`));
            u.hash.update(c);
          });
          // A runner that drops mid-part may give no 'error', only a 'close' before 'end'.
          let ended = false;
          body.on('end', () => { ended = true; });
          body.on('close', () => { if (!ended) bad(new Error('the connection closed mid-part')); });
          body.on('error', bad); out.on('error', bad);
          out.on('finish', () => { u.received += n; resolve(); });
          body.pipe(out);
        });
      } catch (e) {
        // The hash has seen part of a part: this upload cannot continue.
        u.broken = String((e as Error)?.message ?? e).slice(0, 200);
        throw e instanceof LibraryError ? e : fail(400, 'upload_failed', `the part was not received whole: ${u.broken}`);
      } finally { u.busy = false; u.last = now(); }
      return { received: u.received };
    }));
  });

  app.post(`${AGENT_PREFIX}/:id/finish`, route(async (runner, req, reply) => {
    const u = mine(runner, req);
    if (u.broken) { await drop(u); throw fail(409, 'broken', `this upload failed earlier (${u.broken}); start again`); }
    if (u.busy) throw fail(409, 'busy', 'a part is still being received');
    if (u.received !== u.size) throw fail(409, 'incomplete', `received ${u.received} of ${u.size} bytes`);
    const want = String(((req.body ?? {}) as { sha256?: unknown }).sha256 ?? '');
    const got = u.hash.digest('hex');
    u.busy = true;
    try {
      if (want !== got) throw fail(409, 'changed', 'the bytes received do not match the file\'s checksum (did it change while uploading?); start again');
      const m = u.meta;
      const out = await lib.save(createReadStream(u.tmp), { filename: m.filename, project: m.project, title: m.title, note: m.note, tags: m.tags, replaces: m.replaces, saved_by: m.saved_by });
      const link = `${d.publicBase || ''}/#library/${out.item.id}`;
      let share: { url: string; expires_at: number | null } | null = null;
      if (m.share_days) {
        const s = lib.share(out.item.id, { rev: out.rev.id, days: m.share_days, by: m.saved_by });
        share = { url: `${d.publicBase || ''}/s/${s.token}`, expires_at: s.expires_at };
      }
      audit(runner, 'POST /api/v1/library/agent', { id: out.item.id, rev: out.rev.n, project: out.item.project, sha256: out.rev.sha256.slice(0, 12), saved_by: out.rev.saved_by, shared: m.share_days ?? null });
      return reply.code(out.created ? 201 : 200).send({
        item_id: out.item.id, rev_id: out.rev.id, rev: out.rev.n, title: out.item.title, project: out.item.project, created: out.created,
        size: out.rev.size, saved_by: out.rev.saved_by, link, preview: out.rev.derived ?? null, share,
      });
    } finally { await drop(u); }
  }));

  app.delete(`${AGENT_PREFIX}/:id`, route(async (runner, req) => {
    const u = mine(runner, req);
    if (u.busy) throw fail(409, 'busy', 'a part is still being received');
    await drop(u);
    return { dropped: true };
  }));

  return () => { clearInterval(timer); for (const u of uploads.values()) void drop(u); };
}

/** The same limits Library.save applies, checked before any bytes move. */
function validateMeta(m: Upload['meta']): void {
  const check = (v: string | undefined, max: number, what: string) => {
    if (v !== undefined && v.trim().length > max) throw fail(400, 'invalid', `${what} is longer than ${max} characters`);
  };
  check(m.filename, LIMITS.filename, 'filename');
  check(m.project, LIMITS.project, 'project');
  if (!m.project.trim()) throw fail(400, 'invalid', 'project is required');
  check(m.title, LIMITS.title, 'title');
  check(m.note, LIMITS.note, 'note');
  check(m.replaces, 40, 'replaces');
}
