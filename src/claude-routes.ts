/**
 * HTTP routes for the Claude page. Admin-only (`claude` surface), audited, and
 * absent — 404 for everything — unless this process has runners configured and
 * is not the fixture-mode demo. See src/claude.ts for the design.
 */
import type { FastifyInstance } from 'fastify';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Policy } from './policy.js';
import { canSurface } from './policy.js';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { verify } from './sign.js';
import { validateSettings, type Weight } from './usage.js';
import {
  MODES, ManagerExistsError, OfflineError, WorkerReadOnlyError, teamView, teamUsage,
  type ClaudeHub, type FileIn, type ImageIn, type Mode, type SessionRow,
} from './claude.js';

const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Phone photos and file uploads ride in JSON as base64. */
const BODY_LIMIT = 64 * 1024 * 1024;

/** How a stored file is served. Anything that can run script is sandboxed. */
export function fileHeaders(mime: string, name: string): Record<string, string> {
  const safe = name.replace(/[^\w.\- ()]+/g, '_');
  const h: Record<string, string> = {
    'content-type': mime,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=600',
    // An opaque origin for every file: an HTML page Claude made, or an SVG,
    // can run its own script but can never read casa's cookie or call its API.
    'content-security-policy': "sandbox allow-scripts allow-popups; default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; img-src * data: blob:",
  };
  const inline = /^(image\/(png|jpeg|gif|webp|svg\+xml)|text\/(html|plain|markdown|csv)|application\/(pdf|json))$/.test(mime);
  h['content-disposition'] = `${inline ? 'inline' : 'attachment'}; filename="${safe}"`;
  return h;
}

/**
 * A terminal session's history, copied into casa's log when it is taken over.
 * Only what is drawn — prompts, replies, tool calls and results, notes — and
 * stored without ingest(): nothing in it may change the session's status,
 * mode, usage or pending approvals, or push. File references are dropped,
 * since those ids belong to no file casa holds.
 */
export const HISTORY_KINDS: ReadonlySet<string> = new Set(['user', 'text', 'thinking', 'tool', 'result', 'note']);
export function importHistory(hub: Pick<ClaudeHub, 'store'>, sid: string, events: unknown[], ts: number): number {
  let n = 0;
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as Record<string, unknown>;
    if (!HISTORY_KINDS.has(String(e.k))) continue;
    const { images: _i, files: _f, ...rest } = e;
    hub.store.append(sid, null, ts, e.k === 'result' ? { ...rest, files: [] } : rest);
    n += 1;
  }
  return n;
}

export function registerClaudeRoutes(app: FastifyInstance, deps: {
  hub: ClaudeHub | null; policy: Policy; audit: Audit; signingSecret: string;
}): void {
  const { hub, policy, audit } = deps;

  const gate = (req: any, reply: any): Principal | null => {
    if (!hub) { notFound(reply); return null; }
    const p = req.principal as Principal;
    const d = canSurface(policy, p.role, 'claude');
    if (!d.allow) {
      audit.log({ user: p.user, role: p.role, device: p.device, source: 'ui', method: `${req.method} ${req.url.split('?')[0]}`, target: 'claude', decision: 'deny', reason: d.reason });
      notFound(reply);
      return null;
    }
    return p;
  };

  const log = (p: Principal, req: any, target: string, params?: unknown) => audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui',
    method: `${req.method} ${req.routeOptions?.url ?? req.url.split('?')[0]}`, target, params, decision: 'allow',
  });

  /** Runner-side failures are the user's business: shown, not swallowed. */
  const fail = (reply: any, err: unknown) => {
    if (err instanceof OfflineError) return reply.code(409).send({ error: 'runner_offline', detail: err.message });
    if (err instanceof WorkerReadOnlyError) return reply.code(403).send({ error: 'worker_read_only', detail: err.message });
    if (err instanceof ManagerExistsError) return reply.code(409).send({ error: 'manager_exists', detail: err.message, id: err.existing.id });
    return reply.code(502).send({ error: 'runner_error', detail: (err as Error).message });
  };

  const session = (req: any, reply: any): SessionRow | null => {
    const id = String(req.params.id ?? '');
    const row = UUID.test(id) ? hub!.store.get(id) : null;
    if (!row) { notFound(reply); return null; }
    return row;
  };

  /**
   * Worker sessions are read-only for Devon (Stop aside): they take input only
   * from their manager. Every route that types into, answers for, or steers a
   * session goes through this.
   */
  const writable = (req: any, reply: any): SessionRow | null => {
    const row = session(req, reply);
    if (!row) return null;
    if (row.parent_id) { reply.code(403).send({ error: 'worker_read_only', detail: 'worker sessions answer only to their manager' }); return null; }
    return row;
  };

  app.get('/api/v1/claude', async (req, reply) => {
    if (!gate(req, reply)) return;
    return hub!.overview();
  });

  app.post<{ Body: { runner?: string; project?: string; text?: string; images?: ImageIn[]; files?: FileIn[]; model?: string; mode?: Mode; manager?: boolean } }>(
    '/api/v1/claude/sessions', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const b = req.body ?? {};
      const text = String(b.text ?? '').trim();
      if (!text && !(b.images ?? []).length) return reply.code(400).send({ error: 'empty_prompt' });
      if (b.mode && !(MODES as readonly string[]).includes(b.mode)) return reply.code(400).send({ error: 'bad_mode' });
      const bad = hub!.validateAttachments(b.images, b.files);
      if (bad) return reply.code(400).send({ error: 'bad_attachment', detail: bad });
      log(p, req, `${b.runner}/${b.project}`, { mode: b.mode ?? 'default', model: b.model ?? null, images: (b.images ?? []).length, files: (b.files ?? []).length, manager: b.manager === true });
      try {
        return await hub!.start({ runner: String(b.runner ?? ''), project: String(b.project ?? ''), text, images: b.images, files: b.files, model: b.model ?? null, mode: b.mode, owner: p.user, manager: b.manager === true });
      } catch (err) { return fail(reply, err); }
    });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/v1/claude/sessions/:id', async (req, reply) => {
    if (!gate(req, reply)) return;
    const row = session(req, reply);
    if (!row) return;
    const after = Math.max(0, Number(req.query.after) || 0);
    return {
      session: row,
      online: hub!.online(row.runner),
      events: hub!.store.events(row.id, after).map((x) => ({ ...x, e: hub!.decorate(x.e) })),
      pending: hub!.store.pending(row.id),
      ...(row.role === 'manager' || row.parent_id ? { team: teamView(hub!, row) } : {}),
    };
  });

  /** The team panel: the whole tree around a session, with each member's meter digest. */
  app.get<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/team', async (req, reply) => {
    if (!gate(req, reply)) return;
    const row = session(req, reply);
    if (!row) return;
    if (row.role !== 'manager' && !row.parent_id) return reply.code(400).send({ error: 'not_in_a_team' });
    return teamView(hub!, row);
  });

  /** Devon's one control over a worker: Stop (it, and its sub-workers). Its manager is told. */
  app.post<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/stop', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = session(req, reply);
    if (!row) return;
    if (!row.parent_id) return reply.code(400).send({ error: 'not_a_worker' });
    log(p, req, row.id);
    try { return { ok: true, result: await hub!.stopWorker(row) }; } catch (err) { return fail(reply, err); }
  });

  /** A manager's "ask before deploy" toggle. */
  app.post<{ Params: { id: string }; Body: { ask_deploy?: boolean } }>('/api/v1/claude/sessions/:id/team', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    if (row.role !== 'manager') return reply.code(400).send({ error: 'not_a_manager' });
    if (typeof req.body?.ask_deploy !== 'boolean') return reply.code(400).send({ error: 'ask_deploy_required' });
    log(p, req, row.id, { ask_deploy: req.body.ask_deploy });
    try { return await hub!.setTeam(row, { ask_deploy: req.body.ask_deploy }); } catch (err) { return fail(reply, err); }
  });

  /** Per-project team defaults: manager mode by default, ask before deploy, and the three model tiers. */
  app.get<{ Params: { runner: string; project: string } }>('/api/v1/claude/projects/:runner/:project', async (req, reply) => {
    if (!gate(req, reply)) return;
    return hub!.store.projectSettings(req.params.runner, req.params.project);
  });

  app.put<{ Params: { runner: string; project: string }; Body: { manager_default?: boolean; ask_deploy?: boolean; models?: Record<string, unknown> } }>(
    '/api/v1/claude/projects/:runner/:project', async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const { runner, project } = req.params;
      const known = hub!.runnerList().find((r) => r.id === runner)?.projects.some((x) => x.name === project);
      if (!known) return notFound(reply);
      const b = req.body ?? {};
      const patch: Record<string, unknown> = {};
      if (typeof b.manager_default === 'boolean') patch.manager_default = b.manager_default;
      if (typeof b.ask_deploy === 'boolean') patch.ask_deploy = b.ask_deploy;
      if (b.models && typeof b.models === 'object') {
        const m: Record<string, string> = {};
        for (const k of ['light', 'standard', 'heavy']) {
          const v = (b.models as Record<string, unknown>)[k];
          if (v === undefined) continue;
          if (typeof v !== 'string' || !/^[\w.:\[\]-]{2,80}$/.test(v)) return reply.code(400).send({ error: 'bad_model', detail: `${k}: ${String(v).slice(0, 40)}` });
          m[k] = v;
        }
        patch.models = m;
      }
      log(p, req, `${runner}/${project}`, patch);
      const out = hub!.store.setProjectSettings(runner, project, patch, p.user);
      hub!.broadcastOverview();
      return out;
    });

  app.post<{ Params: { id: string }; Body: { text?: string; images?: ImageIn[]; files?: FileIn[]; compact_first?: boolean } }>(
    '/api/v1/claude/sessions/:id/message', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const row = writable(req, reply);
      if (!row) return;
      const b = req.body ?? {};
      const text = String(b.text ?? '').trim();
      if (!text && !(b.images ?? []).length) return reply.code(400).send({ error: 'empty_prompt' });
      const bad = hub!.validateAttachments(b.images, b.files);
      if (bad) return reply.code(400).send({ error: 'bad_attachment', detail: bad });
      log(p, req, row.id, { images: (b.images ?? []).length, files: (b.files ?? []).length, compact_first: !!b.compact_first });
      try {
        // Resume-after-idle: "Compact first" queues /compact ahead of the
        // message; the session's streaming input runs them in order.
        if (b.compact_first === true) await hub!.compact(row, p.user);
        await hub!.send(hub!.store.get(row.id)!, { text, images: b.images, files: b.files, by: p.user });
        return { ok: true };
      } catch (err) { return fail(reply, err); }
    });

  app.post<{ Params: { id: string }; Body: { rid?: string; behavior?: string; message?: string; answers?: Record<string, string>; then_mode?: string } }>(
    '/api/v1/claude/sessions/:id/answer', async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const row = writable(req, reply);
      if (!row) return;
      const b = req.body ?? {};
      if (b.behavior !== 'allow' && b.behavior !== 'deny') return reply.code(400).send({ error: 'bad_behavior' });
      log(p, req, row.id, { rid: b.rid, behavior: b.behavior });
      try {
        await hub!.answer(row, String(b.rid ?? ''), {
          behavior: b.behavior, message: b.message ? String(b.message).slice(0, 2000) : undefined,
          answers: b.answers && typeof b.answers === 'object' ? b.answers : undefined,
          then_mode: b.then_mode && (MODES as readonly string[]).includes(b.then_mode) ? b.then_mode : undefined,
        });
        return { ok: true };
      } catch (err) { return fail(reply, err); }
    });

  const control = (path: string, op: string, args: (b: any, row: SessionRow) => Record<string, unknown> | string) =>
    app.post<{ Params: { id: string }; Body: any }>(`/api/v1/claude/sessions/:id/${path}`, async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const row = writable(req, reply);
      if (!row) return;
      const a = args(req.body ?? {}, row);
      if (typeof a === 'string') return reply.code(400).send({ error: a });
      log(p, req, row.id, a);
      try { return await hub!.request(row.runner, op, { sid: row.id, ...a }); } catch (err) { return fail(reply, err); }
    });

  control('interrupt', 'interrupt', () => ({}));
  control('close', 'close', () => ({}));
  control('model', 'model', (b) => ({ model: b.model ? String(b.model).slice(0, 80) : null }));

  // Mode is recorded even while the process is closed: it applies at resume.
  app.post<{ Params: { id: string }; Body: { mode?: string } }>('/api/v1/claude/sessions/:id/mode', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    const mode = String(req.body?.mode ?? '');
    if (!(MODES as readonly string[]).includes(mode)) return reply.code(400).send({ error: 'bad_mode' });
    log(p, req, row.id, { mode });
    // Devon chose it: a later change of the default never overrides it.
    hub!.store.update(row.id, { mode_pinned: 1 });
    try {
      const r = hub!.online(row.runner) ? await hub!.request<{ live: boolean; mode: Mode }>(row.runner, 'mode', { sid: row.id, mode }) : { live: false, mode };
      if (!r.live) hub!.ingest(row, null, Date.now(), { k: 'mode', mode });
      return r;
    } catch (err) { return fail(reply, err); }
  });

  app.post<{ Params: { id: string }; Body: { title?: string } }>('/api/v1/claude/sessions/:id/rename', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    const title = String(req.body?.title ?? '').trim().slice(0, 120);
    if (!title) return reply.code(400).send({ error: 'empty_title' });
    log(p, req, row.id, { title });
    hub!.store.update(row.id, { title });
    hub!.broadcastOverview();
    // Best effort: casa's index is the authority on the title.
    if (hub!.online(row.runner)) hub!.request(row.runner, 'rename', { sid: row.id, cwd: row.cwd, title }).catch(() => {});
    return { ok: true, title };
  });

  app.post<{ Params: { id: string }; Body: { archived?: boolean } }>('/api/v1/claude/sessions/:id/archive', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = session(req, reply);
    if (!row) return;
    log(p, req, row.id, { archived: req.body?.archived !== false });
    hub!.store.update(row.id, { archived: req.body?.archived === false ? 0 : 1 });
    hub!.broadcastOverview();
    return { ok: true };
  });

  // ------------------------------------------------- compact / fresh start ---
  // The only two usage features that cause a model call, and only because
  // Devon tapped them, inside his own session on his own subscription.
  app.post<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/compact', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    log(p, req, row.id);
    try { await hub!.compact(row, p.user); return { ok: true }; } catch (err) { return fail(reply, err); }
  });

  app.post<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/fresh', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    log(p, req, row.id);
    try { return { ok: true, ...(await hub!.fresh(row, p.user)) }; } catch (err) { return fail(reply, err); }
  });

  // ----------------------------------------------------------------- usage ---
  /** The Usage view. Read-only arithmetic over stored rows; no model is asked. */
  app.get<{ Querystring: { days?: string } }>('/api/v1/claude/usage', async (req, reply) => {
    if (!gate(req, reply)) return;
    const days = Number(req.query.days) || 7;
    return { ...hub!.use.overview({ days }), teams: teamUsage(hub!, days) };
  });

  /** One session's live meter. Works for any session id the scanner has seen, casa's or not. */
  app.get<{ Params: { id: string } }>('/api/v1/claude/usage/session/:id', async (req, reply) => {
    if (!gate(req, reply)) return;
    if (!UUID.test(req.params.id)) return notFound(reply);
    const row = hub!.store.get(req.params.id);
    return {
      ...hub!.use.meter(req.params.id),
      // A worker's meter is for reading: Compact and Fresh start are its manager's.
      controllable: !!row && !row.parent_id,
      handoffs: hub!.useStore.handoffsOf(req.params.id),
    };
  });

  app.get('/api/v1/claude/usage/settings', async (req, reply) => {
    if (!gate(req, reply)) return;
    return { settings: hub!.useStore.settings(), weights: hub!.useStore.weights() };
  });

  /** Thresholds and CAP, stored server-side so every device sees the same ones. Audited. */
  app.put<{ Body: { settings?: Record<string, unknown>; weights?: Weight[] } }>('/api/v1/claude/usage/settings', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const b = req.body ?? {};
    const { ok, problems } = validateSettings(b.settings ?? {});
    const weights: Weight[] = [];
    for (const w of Array.isArray(b.weights) ? b.weights : []) {
      const nums = ['input', 'output', 'cache_read', 'write_5m', 'write_1h'].map((k) => Number((w as any)?.[k]));
      if (typeof w?.model !== 'string' || !/^[\w.:-]{2,80}$/.test(w.model) || nums.some((x) => !Number.isFinite(x) || x < 0 || x > 1000)) { problems.push(`bad weight row ${String((w as any)?.model).slice(0, 40)}`); continue; }
      weights.push({ model: w.model, input: nums[0]!, output: nums[1]!, cache_read: nums[2]!, write_5m: nums[3]!, write_1h: nums[4]! });
    }
    if (problems.length) return reply.code(400).send({ error: 'bad_settings', detail: problems.join('; ') });
    log(p, req, 'usage-settings', { settings: ok, weights: weights.map((w) => w.model) });
    hub!.useStore.setSettings(ok, p.user);
    for (const w of weights) hub!.useStore.setWeight(w);
    return { settings: hub!.useStore.settings(), weights: hub!.useStore.weights() };
  });

  // ------------------------------------------- sessions casa did not start ---
  app.get<{ Querystring: { runner?: string } }>('/api/v1/claude/external', async (req, reply) => {
    if (!gate(req, reply)) return;
    const runner = String(req.query.runner ?? '');
    try { return { runner, sessions: await hub!.request(runner, 'external_list', { owned: hub!.store.ids() }, 20_000) }; } catch (err) { return fail(reply, err); }
  });

  app.get<{ Params: { runner: string; id: string }; Querystring: { cwd?: string } }>('/api/v1/claude/external/:runner/:id', async (req, reply) => {
    if (!gate(req, reply)) return;
    if (!UUID.test(req.params.id)) return notFound(reply);
    try {
      return await hub!.request(req.params.runner, 'external_read', { id: req.params.id, cwd: req.query.cwd || undefined }, 30_000);
    } catch (err) { return fail(reply, err); }
  });

  /**
   * Adopt a transcript into casa's index so it can be resumed from the phone.
   * Needs `confirm: true` from an explicit tap, and the RUNNER re-checks that
   * the session is not live elsewhere — now, and again at the first send.
   */
  app.post<{ Params: { runner: string; id: string }; Body: { confirm?: boolean; cwd?: string; title?: string } }>(
    '/api/v1/claude/external/:runner/:id/takeover', async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const { runner, id } = req.params;
      if (!UUID.test(id)) return notFound(reply);
      if (req.body?.confirm !== true) return reply.code(400).send({ error: 'confirm_required' });
      if (hub!.store.get(id)) return reply.code(409).send({ error: 'already_in_casa' });
      const entry = hub!.entries.find((e) => e.id === runner);
      const hello = hub!.runnerList().find((r) => r.id === runner);
      if (!entry || !hello) return notFound(reply);
      const cwd = String(req.body?.cwd ?? '');
      const project = hello.projects.find((x) => cwd === x.path || cwd.startsWith(x.path.endsWith('/') ? x.path : `${x.path}/`));
      if (!project) return reply.code(400).send({ error: 'not_in_a_project', detail: `${cwd} is not inside any of ${runner}'s projects` });
      log(p, req, id, { runner, cwd });
      try { await hub!.request(runner, 'takeover_check', { id }); } catch (err) { return fail(reply, err); }
      // The history comes along, so the conversation reads as one. Best effort:
      // without it the session still resumes, and the note says where it lives.
      const hist = await hub!.request<{ events?: unknown[] }>(runner, 'external_read', { id, cwd }, 30_000).catch(() => null);
      const now = Date.now();
      hub!.store.create({
        id, runner, account: entry.account, machine: hello.machine ?? runner, project: project.name, cwd,
        title: String(req.body?.title ?? 'Taken over').slice(0, 120), status: 'done', mode: hub!.defaultModeFor(runner), model: null, owner: p.user,
        created_at: now, last_activity: now, fault: null, detail: null, tokens_in: 0, tokens_out: 0,
        origin: 'takeover', api_key_source: null, archived: 0,
      });
      const kept = importHistory(hub!, id, hist?.events ?? [], now);
      hub!.ingest(hub!.store.get(id)!, null, now, { k: 'note', text: kept
        ? `Continued here from a terminal on ${hello.machine ?? runner}.`
        : `Taken over from ${hello.machine ?? runner}. Earlier history lives in the transcript; send a message to resume.` });
      hub!.broadcastOverview();
      return hub!.store.get(id);
    });

  // ------------------------------------------------------------- files ---
  /**
   * The signed-URL pattern, like every other <img>/<iframe> asset in casa: the
   * signature is minted only by routes that already passed the admin gate.
   */
  app.get<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>('/api/v1/s/cfile/:id', async (req, reply) => {
    if (!hub) return notFound(reply);
    const id = req.params.id;
    if (!UUID.test(id)) return notFound(reply);
    if (!verify(deps.signingSecret, `/api/v1/s/cfile/${id}`, Number(req.query.exp), String(req.query.sig ?? ''))) {
      return reply.code(403).send({ error: 'bad_signature' });
    }
    const f = hub.store.file(id);
    const path = join(hub.store.filesDir, id);
    if (!f || !existsSync(path)) return notFound(reply);
    reply.headers(fileHeaders(f.mime, f.name));
    return reply.send(createReadStream(path));
  });
}
