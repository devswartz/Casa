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
import type { Push } from './push.js';
import { HandoffError, type Source, type Target } from './handoff.js';
import { otherAccount } from './account-view.js';
import { isFable,
  AGENT_NAME, agentLimitsProblem, DrainingError, EVENT_PAGE, emptyPrompt, limitsProblem, LiveSessionsError, MODES, PAUSE_DEFAULT_MIN, PAUSE_MAX_MIN, ManagerExistsError, OfflineError, ProjectAddError, ReadOnlyError, RunnerBusyError, UpdateUnavailableError, WakeUnavailableError, WorkerReadOnlyError, teamView, teamUsage,
  type ClaudeHub, type FileIn, type ImageIn, type Mode, type SessionRow,
} from './claude.js';
import { hideAgentsPref, leadProblem, normaliseHideAgents, setHideAgentsPref, setProjectLead } from './claude-groups.js';
import { archivePlan, oldFinishedWorkers, canRetire, deleteTree, treeOf, deletedIds, hiddenProjects, setArchived, setProjectHidden, stopTree, watchForWake } from './claude-archive.js';
import { FILE_GONE } from './claude-file-retention.js';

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
  hub: ClaudeHub | null; policy: Policy; audit: Audit; signingSecret: string; push?: Push | null;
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
    if (err instanceof ReadOnlyError) return reply.code(409).send({ error: 'read_only', detail: err.message });
    if (err instanceof LiveSessionsError) return reply.code(409).send({ error: 'sessions_live', detail: err.message, live: err.live });
    if (err instanceof WakeUnavailableError) return reply.code(409).send({ error: 'wake_unavailable', detail: err.message });
    if (err instanceof UpdateUnavailableError) return reply.code(409).send({ error: 'update_unavailable', detail: err.message });
    if (err instanceof ProjectAddError) return reply.code(409).send({ error: err.code, detail: err.message });
    if (err instanceof RunnerBusyError) return reply.code(409).send({ error: 'runner_busy', detail: err.message });
    if (err instanceof DrainingError) return reply.code(409).send({ error: 'runner_draining', detail: err.message });
    if (err instanceof HandoffError) return reply.code(err.code === 'not_found' ? 404 : 409).send({ error: `handoff_${err.code}`, detail: err.message });
    // 422, not 502: Cloudflare (home.devswartz.com) replaces the body of any
    // origin 502 with "error code: 502", so the reason would never reach the page.
    return reply.code(422).send({ error: 'runner_error', detail: (err as Error).message });
  };

  /**
   * Hidden rows archived with no body have no title or cwd, so the Archived list
   * shows bare ids. Ask the machine that holds the transcript, once per call,
   * best-effort: an offline runner or an unknown id leaves the row as it was.
   */
  const backfillHidden = async (only?: string) => {
    const rows = hub!.handoff.store.untitled(only);
    const byRunner = new Map<string, { id: string; cwd?: string }[]>();
    for (const r of rows) byRunner.set(r.runner, [...(byRunner.get(r.runner) ?? []), { id: r.tid, ...(r.cwd ? { cwd: r.cwd } : {}) }]);
    await Promise.all([...byRunner].map(async ([runner, items]) => {
      try {
        const res = await hub!.request<{ items?: { id: string; title?: string; cwd?: string | null }[] }>(runner, 'external_info', { items: items.slice(0, 100) }, 8_000);
        for (const it of res?.items ?? []) if (it?.id && it.title) hub!.handoff.store.fillHidden(runner, it.id, String(it.title).slice(0, 120), it.cwd ? String(it.cwd).slice(0, 1000) : null);
      } catch { /* offline, or a runner that predates external_info */ }
    }));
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

  /**
   * `from: 'agent'` and/or `as: '<agent name>'`: the caller declares itself an
   * agent (casa-api.sh signs in as Devon, so its credentials cannot say so).
   * Returns the agent's name, null for Devon's own, or false once it has
   * replied with the refusal. A device credential cannot use it.
   */
  const agentOf = (p: Principal, b: { from?: string; as?: string }, reply: any): string | null | false => {
    if (b.from !== undefined && b.from !== 'agent' && b.from !== 'devon') { reply.code(400).send({ error: 'bad_from', detail: "from must be 'devon' or 'agent'" }); return false; }
    if (b.from !== 'agent' && b.as === undefined) return null;
    if (b.from === 'devon') { reply.code(400).send({ error: 'bad_from', detail: "'as' names an agent; it cannot be combined with from: 'devon'" }); return false; }
    const name = String(b.as ?? 'agent');
    if (!AGENT_NAME.test(name)) { reply.code(400).send({ error: 'bad_agent_name', detail: 'as: letters, digits and dashes, at most 41' }); return false; }
    if (p.via === 'device') { reply.code(403).send({ error: 'agent_send_refused', detail: 'a device credential cannot send as an agent' }); return false; }
    return name;
  };
  /** Audited under the agent's name, with the signed-in user beside it. */
  const logAgent = (p: Principal, req: any, name: string, target: string, params: Record<string, unknown>) => audit.log({
    user: name, role: p.role, device: p.device, source: 'ui', method: `${req.method} ${req.routeOptions?.url ?? req.url.split('?')[0]}`, target,
    params: { from: 'agent', signed_in_as: p.user, ...params }, decision: 'allow' });

  // "Also notify when a chat finishes": the only push preference (default off).
  app.get('/api/v1/claude/push-prefs', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    return { chat_done: deps.push?.chatDonePref(p.user) ?? false };
  });
  app.put<{ Body: { chat_done?: unknown } }>('/api/v1/claude/push-prefs', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    if (!deps.push) return reply.code(503).send({ error: 'push_unavailable' });
    if (typeof req.body?.chat_done !== 'boolean') return reply.code(400).send({ error: 'bad_chat_done', detail: 'chat_done must be true or false' });
    deps.push.setChatDonePref(p.user, req.body.chat_done);
    return { chat_done: req.body.chat_done };
  });

  // "Hide agents that report to a manager", per user (src/claude-groups.ts). null = never chosen (the page defaults to on).
  app.get('/api/v1/claude/view-prefs', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    return { hide_agents: hideAgentsPref(hub!.store.db, p.user) };
  });
  app.put<{ Body: { hide_agents?: unknown } }>('/api/v1/claude/view-prefs', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const v = normaliseHideAgents(req.body?.hide_agents);
    if (!v) return reply.code(400).send({ error: 'bad_hide_agents', detail: 'hide_agents: {on: boolean, scope?: "all"|"selected", projects?: string[]}' });
    setHideAgentsPref(hub!.store.db, p.user, v);
    return { hide_agents: v };
  });

  app.get('/api/v1/claude', async (req, reply) => {
    if (!gate(req, reply)) return;
    return hub!.overview();
  });

  /**
   * A new session. `from: 'agent', as: '<name>'` (agentOf) makes it that
   * agent's JOB, not one of Devon's projects: kept out of the Projects list,
   * no pushes, a Needs-you card only for a pending ask or notify_devon, and
   * archived by itself once finished (SessionRow.spawned_by, sweepAgentJobs).
   */
  app.post<{ Body: { runner?: string; project?: string; text?: string; images?: ImageIn[]; files?: FileIn[]; model?: string; mode?: Mode; manager?: boolean; from?: string; as?: string } }>(
    '/api/v1/claude/sessions', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const b = req.body ?? {};
      const text = String(b.text ?? '').trim();
      if (emptyPrompt(b)) return reply.code(400).send({ error: 'empty_prompt', detail: 'type a message or attach an image or file' });
      if (b.mode && !(MODES as readonly string[]).includes(b.mode)) return reply.code(400).send({ error: 'bad_mode' });
      const bad = hub!.validateAttachments(b.images, b.files);
      if (bad) return reply.code(400).send({ error: 'bad_attachment', detail: bad });
      const agent = agentOf(p, b, reply);
      if (agent === false) return;
      // Fable for a new manager is Devon's own pick (the New session form), never an agent's.
      if (agent && b.manager === true && isFable(b.model)) return reply.code(403).send({ error: 'needs_devon', detail: 'only Devon can start a manager on Fable: leave model out' });
      const params = { mode: b.mode ?? 'default', model: b.model ?? null, images: (b.images ?? []).length, files: (b.files ?? []).length, manager: b.manager === true };
      if (agent) logAgent(p, req, agent, `${b.runner}/${b.project}`, params); else log(p, req, `${b.runner}/${b.project}`, params);
      try {
        return await hub!.start({ runner: String(b.runner ?? ''), project: String(b.project ?? ''), text, images: b.images, files: b.files, model: b.model ?? null, mode: b.mode, owner: p.user, manager: b.manager === true, ...(agent ? { spawnedBy: agent } : {}) });
      } catch (err) { return fail(reply, err); }
    });

  /*
   * A session and its newest events after `after` (ClaudeStore.page). `gap`:
   * older events in that range were left out, so the page replaces its log
   * with this one rather than append (and offers "Earlier"); `last_seq` is
   * the newest seq stored, for the page to check it is current. `before`
   * reads the page of history ending just before that seq ("Earlier").
   * `limit` asks for a smaller page (at most EVENT_PAGE): the chat opens on
   * its newest few hundred events, so switching chats is not a multi-MB read.
   */
  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string; limit?: string } }>('/api/v1/claude/sessions/:id', async (req, reply) => {
    if (!gate(req, reply)) return;
    const row = session(req, reply);
    if (!row) return;
    const after = Math.max(0, Number(req.query.after) || 0);
    const before = Math.max(0, Number(req.query.before) || 0);
    const limit = Math.min(EVENT_PAGE, Math.max(1, Math.floor(Number(req.query.limit)) || EVENT_PAGE));
    const pg = hub!.store.page(row.id, { after, before, limit });
    // The slash-command list is an event; one left out by the gap still applies.
    const cmds = pg.gap && !pg.events.some((x) => x.e.k === 'commands') ? hub!.store.latestOf(row.id, 'commands') : null;
    return {
      session: row,
      online: hub!.online(row.runner),
      events: pg.events.map((x) => ({ ...x, e: hub!.decorate(x.e) })),
      gap: pg.gap,
      last_seq: pg.last,
      ...(cmds ? { commands: (cmds.e as { list?: unknown }).list ?? [] } : {}),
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

  /** Devon's Resume on a LOST worker (runner feature lost1): its own session resumes, or a fresh one on its branch if that cannot open. Its manager is told. */
  app.post<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/resume-lost', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = session(req, reply);
    if (!row) return;
    if (!row.parent_id) return reply.code(400).send({ error: 'not_a_worker' });
    log(p, req, row.id);
    try { return { ok: true, result: await hub!.resumeLost(row) }; } catch (err) { return fail(reply, err); }
  });

  /**
   * "List lost workers" on one machine (runner op lost_workers, feature
   * lost1): every worker the runner holds as lost, newest first, with
   * last_active, age_ms, reason, notified and auto_resume. `?project=` narrows
   * it. POST (body `{project?, sweep: true}`) first runs the runner's sweep:
   * each direct manager is told ONCE, in one [team] message, about workers
   * nobody told it about; lost over 24 h are "needs your decision", newer
   * ones follow the usual auto-resume rules. 200 {runner, swept, lost}; 404
   * unknown runner; 409 runner_offline, runner_needs_update.
   */
  const lostWorkers = async (req: any, reply: any) => {
    const p = gate(req, reply);
    if (!p) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const agent = req.method === 'POST' ? agentOf(p, { from: body.from as string | undefined, as: body.as as string | undefined }, reply) : null;
    if (agent === false) return;
    const runner = String(req.params.runner);
    if (!hub!.entries.some((e) => e.id === runner)) return notFound(reply);
    const project = String((req.query?.project ?? body.project ?? '') || '').trim() || null;
    const sweep = req.method === 'POST' && body.sweep !== false;
    if (sweep) { if (agent) logAgent(p, req, agent, runner, { lost_sweep: project ?? 'all' }); else log(p, req, runner, { lost_sweep: project ?? 'all' }); }
    try { return await hub!.lostWorkers(runner, { project, sweep }); } catch (err) { return fail(reply, err); }
  };
  app.get('/api/v1/claude/runners/:runner/lost-workers', lostWorkers);
  app.post('/api/v1/claude/runners/:runner/lost-workers', lostWorkers);

  /** Devon's "Don't resume": turn off a session's auto-resume after a usage limit (runner feature resume1). Any session, worker included. */
  app.post<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/autoresume/cancel', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = session(req, reply);
    if (!row) return;
    log(p, req, row.id);
    try { return { ok: true, ...(await hub!.cancelResume(row)) }; } catch (err) { return fail(reply, err); }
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

  /** Which account NEW workers on a machine run on: 'auto' (routed by room left in each week, use-it-or-lose-it near a reset) or one account (runner/src/accounts.mjs). */
  app.post<{ Params: { runner: string }; Body: { mode?: string } }>('/api/v1/claude/runners/:runner/worker-account', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const mode = req.body?.mode;
    if (typeof mode !== 'string' || !/^[a-z0-9][a-z0-9-]{0,30}$/.test(mode)) return reply.code(400).send({ error: 'mode_required' });
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    log(p, req, req.params.runner, { worker_account: mode });
    try { return await hub!.setWorkerAccount(req.params.runner, mode); } catch (err) { return fail(reply, err); }
  });

  /**
   * New project on a machine, live (runner op add_project, feature projects1):
   * the runner checks the folder (exists, under its user's home or a
   * configured root), writes it into its config file with comments intact and
   * advertises it with no restart. 404 unknown runner; 409 runner_offline,
   * runner_needs_update, project_exists; 422 runner_error with the runner's
   * reason (no such folder, outside the allowed roots, ...). Agents may call
   * it with `from: 'agent', as: '<name>'` (audited under that name).
   */
  app.post<{ Params: { runner: string }; Body: { name?: unknown; path?: unknown; from?: string; as?: string } }>('/api/v1/claude/runners/:runner/projects', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const agent = agentOf(p, req.body ?? {}, reply);
    if (agent === false) return;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const path = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    if (!name || name.length > 60) return reply.code(400).send({ error: 'name_required', detail: 'a name of 1 to 60 characters' });
    if (!path || path.length > 1000) return reply.code(400).send({ error: 'path_required', detail: 'the folder\'s absolute path on that machine' });
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    if (agent) logAgent(p, req, agent, req.params.runner, { add_project: name, path });
    else log(p, req, req.params.runner, { add_project: name, path });
    try { return await hub!.addProject(req.params.runner, name, path); } catch (err) { return fail(reply, err); }
  });

  /**
   * Folder picker for New project: the sub-folders of `?path=` (default: the
   * user's home) on a machine, from its runner (op list_dirs, feature browse1).
   * Same gate as adding a project; the runner confines it to the user's home
   * (or a configured root) and returns directory names only. 404 unknown
   * runner; 409 runner_offline, runner_needs_update; 422 runner_error with the
   * runner's reason (not a folder, outside the allowed roots, ...).
   */
  app.get<{ Params: { runner: string }; Querystring: { path?: string } }>('/api/v1/claude/runners/:runner/dirs', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const path = typeof req.query?.path === 'string' ? req.query.path.trim() : '';
    if (path.length > 1000) return reply.code(400).send({ error: 'path_required', detail: 'a folder path of up to 1000 characters' });
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    log(p, req, req.params.runner, { browse: path || '(home)' });
    try { return await hub!.listDirs(req.params.runner, path); } catch (err) { return fail(reply, err); }
  });

  /**
   * New folder in the folder picker: creates `name` (one level, trimmed)
   * inside `parent` on a machine, via its runner (op make_dir, feature
   * mkdir1). Same gate and audit as adding a project; the runner applies the
   * browsing rule to `parent` (home or a projectRoot, symlinks resolved),
   * checks the name for every OS, and refuses anything that already exists:
   * nothing is ever overwritten or deleted. Answers like GET …/dirs for the
   * new folder, plus `created`. 400 parent_required / name_invalid; 404
   * unknown runner; 409 runner_offline, runner_needs_update; 422 runner_error
   * with the runner's reason (exists, reserved name, outside the roots, ...).
   */
  app.post<{ Params: { runner: string }; Body: { parent?: unknown; name?: unknown; from?: string; as?: string } }>('/api/v1/claude/runners/:runner/dirs', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const agent = agentOf(p, req.body ?? {}, reply);
    if (agent === false) return;
    const parent = typeof req.body?.parent === 'string' ? req.body.parent.trim() : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!parent || parent.length > 1000) return reply.code(400).send({ error: 'parent_required', detail: 'the absolute path of the folder to create it in' });
    // The runner is the judge of names; these are refused before it is asked.
    if (!name || name.length > 100 || name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name)) {
      return reply.code(400).send({ error: 'name_invalid', detail: 'a folder name of 1 to 100 characters, one level (no / or \\), not . or ..' });
    }
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    if (agent) logAgent(p, req, agent, req.params.runner, { make_dir: name, parent });
    else log(p, req, req.params.runner, { make_dir: name, parent });
    try { return await hub!.makeDir(req.params.runner, parent, name); } catch (err) { return fail(reply, err); }
  });

  /**
   * Update a machine's runner to origin/main (runner/src/update.mjs). Answers
   * 202 as soon as the runner has started; progress and the result ride the
   * overview (`runners[].update`). 409 sessions_live lists what is running
   * there, and `force: true` is Devon's "Update anyway". Audited here, and
   * again with the outcome (claude.runner_update).
   */
  app.post<{ Params: { runner: string }; Body: { force?: boolean } }>('/api/v1/claude/runners/:runner/update', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    const force = req.body?.force === true;
    log(p, req, req.params.runner, { update: true, force });
    try { return reply.code(202).send(await hub!.updateRunner(req.params.runner, { force, by: p.user })); } catch (err) { return fail(reply, err); }
  });

  /**
   * Pause then update (op pause, feature pause1): the default "Update when
   * idle". Every session mid-turn on that machine is told to commit, note its
   * state and end its turn at a safe point; nothing is refused. The runner
   * updates at the first moment no session is mid-turn, or after `minutes`
   * (default 10, 1-120) at the latest, stopping what still runs at a safe
   * point and resuming it after the restart. `on: false` cancels. A runner
   * without pause1 gets the strict drain instead (`fallback: "drain"`).
   * 200 {runner, pause, update, drain?, fallback?}. In the runner's memory
   * only. Audited here and with the outcome (claude.runner_pause).
   */
  app.post<{ Params: { runner: string }; Body: { on?: unknown; update?: unknown; minutes?: unknown; from?: string; as?: string } }>('/api/v1/claude/runners/:runner/pause', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const b = req.body ?? {};
    const agent = agentOf(p, b, reply);
    if (agent === false) return;
    if (b.on !== undefined && typeof b.on !== 'boolean') return reply.code(400).send({ error: 'bad_on', detail: 'on: true or false' });
    if (b.update !== undefined && b.update !== true) return reply.code(400).send({ error: 'bad_update', detail: 'a pause is always for an update (update: true); use /drain to hold new sessions without one' });
    if (b.minutes !== undefined && b.minutes !== null && (typeof b.minutes !== 'number' || !Number.isFinite(b.minutes) || b.minutes < 1 || b.minutes > PAUSE_MAX_MIN)) {
      return reply.code(400).send({ error: 'bad_minutes', detail: `minutes: a number from 1 to ${PAUSE_MAX_MIN}` });
    }
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    const on = b.on !== false;
    const minutes = typeof b.minutes === 'number' ? b.minutes : PAUSE_DEFAULT_MIN;
    if (agent) logAgent(p, req, agent, req.params.runner, { pause: on, minutes });
    else log(p, req, req.params.runner, { pause: on, minutes });
    try { return await hub!.pauseRunner(req.params.runner, { on, minutes, by: agent ?? p.user }); } catch (err) { return fail(reply, err); }
  });

  /**
   * Drain a machine's runner (op drain, feature drain1): `on` (default true)
   * refuses new sessions and workers there while messages into existing
   * sessions go on; `update: true` makes the runner update itself (force:
   * idle sessions closed, resumable) at the first moment no session is
   * mid-turn. `on: false` cancels. 200 {runner, drain, update} (update: the
   * record when nothing was mid-turn and it started at once). The state rides
   * the overview (`runners[].drain`). In the runner's memory only: a restart
   * clears it. Audited here and with the outcome (claude.runner_drain).
   */
  app.post<{ Params: { runner: string }; Body: { on?: unknown; update?: unknown; from?: string; as?: string } }>('/api/v1/claude/runners/:runner/drain', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const b = req.body ?? {};
    const agent = agentOf(p, b, reply);
    if (agent === false) return;
    if (b.on !== undefined && typeof b.on !== 'boolean') return reply.code(400).send({ error: 'bad_on', detail: 'on: true or false' });
    if (b.update !== undefined && typeof b.update !== 'boolean') return reply.code(400).send({ error: 'bad_update', detail: 'update: true or false' });
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    const on = b.on !== false;
    const update = on && b.update === true;
    if (agent) logAgent(p, req, agent, req.params.runner, { drain: on, update });
    else log(p, req, req.params.runner, { drain: on, update });
    try { return await hub!.drainRunner(req.params.runner, { on, update, by: agent ?? p.user }); } catch (err) { return fail(reply, err); }
  });

  /**
   * A project's team limits on one machine, set LIVE (runner op
   * project_limits, feature limits1): body `{maxWorkers?, selfMax?, maxDepth?,
   * budgetMinutes?, budgetUnits?, approved?: null}`, each a number in range or null to drop
   * the live value (back to the runner's config). The runner keeps them in
   * its own live-limits file (never config.jsonc), applies them at the next
   * start_worker and after restarts. POST or PATCH. 200 {runner, project,
   * limits: {config, live, effective}, project_limits}; 400 bad_limits; 404
   * unknown runner or project; 403 needs_devon (an agent raising maxWorkers
   * or selfMax above 10: only Devon does that); 409 runner_offline, runner_needs_update; 422
   * runner_error with the runner's reason.
   */
  const setLimits = async (req: any, reply: any) => {
    const p = gate(req, reply);
    if (!p) return;
    const { from, as, ...limits } = (req.body ?? {}) as Record<string, unknown>;
    const agent = agentOf(p, { from: from as string | undefined, as: as as string | undefined }, reply);
    if (agent === false) return;
    if (!limits || typeof limits !== 'object' || Array.isArray(req.body)) return reply.code(400).send({ error: 'bad_limits', detail: 'an object, e.g. {"maxWorkers": 8}' });
    const bad = limitsProblem(limits);
    if (bad) return reply.code(400).send({ error: 'bad_limits', detail: bad });
    // Tiered cap: above the standard (10) only Devon raises it, never an agent through this route.
    const agentBad = agent ? agentLimitsProblem(limits) : null;
    if (agentBad) return reply.code(403).send({ error: 'needs_devon', detail: agentBad });
    const { runner, project } = req.params as { runner: string; project: string };
    if (!hub!.entries.some((e) => e.id === runner)) return notFound(reply);
    const known = hub!.runnerList().find((r) => r.id === runner)?.projects.some((x) => x.name === project);
    if (!known) return notFound(reply);
    if (agent) logAgent(p, req, agent, `${runner}/${project}`, { limits });
    else log(p, req, `${runner}/${project}`, { limits });
    try { return await hub!.setProjectLimits(runner, project, limits as Record<string, number | null>); } catch (err) { return fail(reply, err); }
  };
  app.post('/api/v1/claude/runners/:runner/projects/:project/limits', setLimits);
  app.patch('/api/v1/claude/runners/:runner/projects/:project/limits', setLimits);

  /**
   * Wake a sleeping machine (Wake-on-LAN, sent by its waker runner on the LAN;
   * CASA_CLAUDE_WAKE). 202 once the packet is sent: the machine coming online
   * is tracked in the overview (`runners[].wake`). 200 already_online when
   * there is nothing to wake. Audited here and again with the outcome.
   */
  app.post<{ Params: { runner: string } }>('/api/v1/claude/runners/:runner/wake', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    if (!hub!.entries.some((e) => e.id === req.params.runner)) return notFound(reply);
    log(p, req, req.params.runner, { wake: true });
    try {
      const r = await hub!.wakeRunner(req.params.runner, p.user);
      return reply.code(r.already_online ? 200 : 202).send(r);
    } catch (err) { return fail(reply, err); }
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

  /**
   * A chat message. `from: 'agent'` and/or `as: '<agent name>'` mark it as an
   * AGENT's (agent-c6's nudges through casa-api.sh): labelled with that name
   * in the chat, audited under it (with the signed-in user beside it), and
   * it does not make a manager owe a reply. It cannot be told apart from the
   * phone by its credentials — casa-api.sh signs in as Devon through the IdP
   * — so the caller declares it; the label only ever lowers a message's
   * weight. A device credential cannot use it. Default: Devon's.
   */
  app.post<{ Params: { id: string }; Body: { text?: string; images?: ImageIn[]; files?: FileIn[]; compact_first?: boolean; from?: string; as?: string } }>(
    '/api/v1/claude/sessions/:id/message', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const row = writable(req, reply);
      if (!row) return;
      const b = req.body ?? {};
      const text = String(b.text ?? '').trim();
      if (emptyPrompt(b)) return reply.code(400).send({ error: 'empty_prompt', detail: 'type a message or attach an image or file' });
      const bad = hub!.validateAttachments(b.images, b.files);
      if (bad) return reply.code(400).send({ error: 'bad_attachment', detail: bad });
      const who = agentOf(p, b, reply);
      if (who === false) return;
      const agent = who !== null;
      const name = who ?? p.user;
      const params = { images: (b.images ?? []).length, files: (b.files ?? []).length, compact_first: !!b.compact_first };
      if (agent) logAgent(p, req, name, row.id, params); else log(p, req, row.id, params);
      try {
        // Resume-after-idle: "Compact first" queues /compact ahead of the
        // message; the session's streaming input runs them in order. The page
        // asked from the meter it had: only if it is still true now (another
        // message, or a compaction, may have come in between).
        if (b.compact_first === true) {
          const m = hub!.use.meter(row.id);
          if (m.ok && m.resume.on) await hub!.compact(row, name);
        }
        const r = await hub!.send(hub!.store.get(row.id)!, { text, images: b.images, files: b.files, by: name, from: agent ? 'agent' : 'devon' });
        // His page's meter still says "idle": without this, his next message would ask "Compact first?" again.
        if (b.compact_first === true) hub!.pushMeters(new Set([row.id]));
        return { ok: true, queued: r.queued };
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

  const control = (path: string, op: string, args: (b: any, row: SessionRow) => Record<string, unknown> | string, done?: (row: SessionRow, a: any, res: any) => void) =>
    app.post<{ Params: { id: string }; Body: any }>(`/api/v1/claude/sessions/:id/${path}`, async (req, reply) => {
      const p = gate(req, reply);
      if (!p) return;
      const row = writable(req, reply);
      if (!row) return;
      const a = args(req.body ?? {}, row);
      if (typeof a === 'string') return reply.code(400).send({ error: a });
      log(p, req, row.id, a);
      try {
        const res = await hub!.request<any>(row.runner, op, { sid: row.id, ...a });
        done?.(row, a, res);
        return res;
      } catch (err) { return fail(reply, err); }
    });

  control('interrupt', 'interrupt', () => ({}));
  control('close', 'close', () => ({}));
  control('model', 'model', (b) => ({ model: b.model ? String(b.model).slice(0, 80) : null }),
    // A live session says so itself (its `model` event); a closed one is asked for this model when it resumes.
    (row, a, res) => { if (res?.live === false) { hub!.store.update(row.id, { model: a.model, model_choice: a.model }); hub!.broadcastOverview(); } });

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
    // title_custom: a title set by hand is never replaced by the project's name (managers, home cards).
    hub!.store.update(row.id, { title, title_custom: 1 });
    hub!.broadcastOverview();
    // Best effort: casa's index is the authority on the title.
    if (hub!.online(row.runner)) hub!.request(row.runner, 'rename', { sid: row.id, cwd: row.cwd, title }).catch(() => {});
    return { ok: true, title };
  });

  // --------------------------------------------- archive / delete (src/claude-archive.ts) ---
  /** A top session (or manager tree), for archive and delete. A worker goes with its manager. */
  const topSession = (req: any, reply: any): SessionRow | null => {
    const row = session(req, reply);
    if (!row) return null;
    if (row.parent_id) { reply.code(400).send({ error: 'archive_the_manager', detail: 'a worker is archived and deleted with its manager' }); return null; }
    return row;
  };

  /** What Archive would do: the confirmation's numbers (members, workers still working, open process). */
  app.get<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/archive', async (req, reply) => {
    if (!gate(req, reply)) return;
    const row = topSession(req, reply);
    if (!row) return;
    return { ...archivePlan(hub!.store.db, row), online: hub!.online(row.runner), archived: !!row.archived };
  });

  /**
   * Archive (or bring back) a session and, for a manager, its whole tree.
   * Anything still running is stopped first; if that cannot happen (runner
   * offline, a stop refused) nothing is archived unless `force` says to
   * archive without stopping.
   */
  app.post<{ Params: { id: string }; Body: { archived?: boolean; force?: boolean } }>('/api/v1/claude/sessions/:id/archive', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = topSession(req, reply);
    if (!row) return;
    const on = req.body?.archived !== false;
    const plan = archivePlan(hub!.store.db, row);
    if (!on) {
      log(p, req, row.id, { archived: false, ids: plan.ids.length });
      setArchived(hub!.store.db, plan.ids, false);
      // A retired manager (stop_manager) loses the mark. Best effort: if the
      // runner is offline or refuses, Devon's next message to it clears the
      // mark anyway (the runner's addManager), and this note says so.
      let unretired = false;
      if (canRetire(hub!, row)) {
        try { await hub!.request(row.runner, 'unretire', { sid: row.id }); unretired = true; } catch (err) {
          hub!.ingest(hub!.store.get(row.id) ?? row, null, Date.now(), { k: 'note', level: 'warn', text: `Unarchived, but the runner did not clear its retired mark (${(err as Error).message}); worker reports will not wake this manager until you send it a message.` });
        }
      }
      hub!.broadcastOverview();
      return { ok: true, archived: false, ids: plan.ids.length, unretired };
    }
    if (hub!.handoff.busy(row.id)) return reply.code(409).send({ error: 'read_only', detail: 'a hand off is running on this session; wait for it to finish' });
    const needsStop = plan.live || plan.workers.length > 0;
    // A manager on a runner with retire1 is retired even when nothing runs, so no late report can wake it.
    const retire = canRetire(hub!, row);
    let r = { stopped: 0, closed: false, mark: 0, retired: false };
    if (needsStop && !hub!.online(row.runner)) {
      if (req.body?.force !== true) {
        return reply.code(409).send({ error: 'runner_offline', detail: `runner ${row.runner} is offline, so ${plan.workers.length ? `${plan.workers.length} working worker${plan.workers.length === 1 ? '' : 's'} and ` : ''}this session cannot be stopped from here`, plan });
      }
    } else if (needsStop || retire) {
      try { r = await stopTree(hub!, row, plan); } catch (err) { return fail(reply, err); }
    }
    log(p, req, row.id, { archived: true, ids: plan.ids.length, stopped: r.stopped, closed: r.closed, retired: r.retired, force: req.body?.force === true });
    setArchived(hub!.store.db, plan.ids, true);
    hub!.broadcastOverview();
    // Nothing archived wakes up by itself after a usage limit resets.
    void hub!.cancelArchivedResumes(row.runner);
    // An older runner wakes the manager to report its stopped workers; catch that (see watchForWake).
    if (r.stopped && !r.retired) void watchForWake(hub!, row, r.mark);
    return { ok: true, archived: true, ids: plan.ids.length, stopped: r.stopped, closed: r.closed, retired: r.retired, forced: needsStop && !r.closed && !r.stopped && !r.retired };
  });

  /**
   * Bulk "archive old": every finished worker / sub-manager (team_state done,
   * failed, stopped, merged; never lost, never live, never a manager with a
   * live team, never a top manager or phone chat) quiet for `days` days.
   * Hide-only: sets the archived flag (reversible from Archive); no worktree,
   * branch or transcript is touched, nothing is stopped or deleted.
   * `dry_run` returns the counts and changes nothing. Admin; audited.
   */
  app.post<{ Body: { days?: number; dry_run?: boolean; from?: string; as?: string } }>('/api/v1/claude/archive-old', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    if (p.role !== 'admin') return reply.code(403).send({ error: 'admin_only', detail: 'archiving in bulk is an admin action' });
    const agent = agentOf(p, req.body ?? {}, reply);
    if (agent === false) return;
    const days = Number(req.body?.days ?? 5);
    if (!Number.isFinite(days) || days < 1 || days > 3650) return reply.code(400).send({ error: 'bad_days', detail: 'days: a number from 1 to 3650' });
    const dry = req.body?.dry_run === true;
    const rows = oldFinishedWorkers(hub!.store.db, days);
    const by: Record<string, { runner: string; project: string | null; count: number }> = {};
    for (const r of rows) { const k = `${r.runner}/${r.project ?? ''}`; (by[k] ??= { runner: r.runner, project: r.project ?? null, count: 0 }).count += 1; }
    const groups = Object.values(by).sort((a, b) => b.count - a.count);
    const runners: Record<string, number> = {};
    for (const g of groups) runners[g.runner] = (runners[g.runner] ?? 0) + g.count;
    const params = { days, dry_run: dry, count: rows.length };
    if (agent) logAgent(p, req, agent, 'archive-old', params); else log(p, req, 'archive-old', params);
    if (dry) return { ok: true, dry_run: true, days, count: rows.length, runners, projects: groups };
    const ids = rows.map((r) => r.id);
    setArchived(hub!.store.db, ids, true);
    if (ids.length) { hub!.broadcastOverview(); void hub!.cancelArchivedResumes(); }
    return { ok: true, dry_run: false, days, count: ids.length, runners, projects: groups, ids };
  });

  /**
   * Delete: only an ARCHIVED session or tree. Removes casa's own records of it;
   * transcripts on the machines are never touched, and turn/rate-limit usage
   * history stays (unlinked). See src/claude-archive.ts for the table list.
   */
  app.delete<{ Params: { id: string } }>('/api/v1/claude/sessions/:id', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = topSession(req, reply);
    if (!row) return;
    if (!row.archived) return reply.code(409).send({ error: 'not_archived', detail: 'archive it first; delete is only offered from Archived' });
    if (hub!.handoff.busy(row.id)) return reply.code(409).send({ error: 'read_only', detail: 'a hand off is running on this session' });
    const r = deleteTree(hub!.store.db, hub!.store.filesDir, row, p.user);
    log(p, req, row.id, { deleted: r.ids.length, events: r.events, turns_unlinked: r.turns_unlinked });
    hub!.broadcastOverview();
    return { ok: true, ...r };
  });

  /** Hide a project from casa's lists (or bring it back). The runner's config still decides what exists. */
  app.post<{ Params: { runner: string; project: string }; Body: { hidden?: boolean } }>('/api/v1/claude/projects/:runner/:project/hide', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const { runner, project } = req.params;
    if (!hub!.entries.some((e) => e.id === runner) || !project || project.length > 200) return notFound(reply);
    const hidden = req.body?.hidden !== false;
    log(p, req, `${runner}/${project}`, { hidden });
    setProjectHidden(hub!.store.db, runner, project, hidden, p.user);
    hub!.broadcastOverview();
    return { ok: true, hidden };
  });

  /**
   * A project's lead: another project on the same runner whose manager this
   * project's manager works for ("Suite Files" -> "Suite"). `{lead: null}`
   * clears it. With "Hide agents" on, the manager folds into the lead's row.
   */
  app.put<{ Params: { runner: string; project: string }; Body: { lead?: unknown; from?: string; as?: string } }>('/api/v1/claude/projects/:runner/:project/lead', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const { runner, project } = req.params;
    if (!hub!.entries.some((e) => e.id === runner) || !project || project.length > 200) return notFound(reply);
    const raw = req.body?.lead;
    if (raw !== null && (typeof raw !== 'string' || !raw.trim() || raw.length > 200)) return reply.code(400).send({ error: 'bad_lead', detail: 'lead: a project name on the same runner, or null' });
    const lead = raw === null ? null : String(raw).trim();
    const bad = leadProblem(hub!.store.db, runner, project, lead);
    if (bad) return reply.code(400).send({ error: 'bad_lead', detail: bad });
    const agent = agentOf(p, req.body ?? {}, reply);
    if (agent === false) return;
    if (agent) logAgent(p, req, agent, `${runner}/${project}`, { lead }); else log(p, req, `${runner}/${project}`, { lead });
    setProjectLead(hub!.store.db, runner, project, lead, agent ?? p.user);
    hub!.broadcastOverview();
    return { ok: true, runner, project, lead };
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
    try {
      const skipped = await hub!.compact(row, p.user);
      return skipped ? reply.code(409).send({ error: 'not_needed', detail: skipped }) : { ok: true };
    } catch (err) { return fail(reply, err); }
  });

  /** The usage phase's Fresh start: Hand off to the same project. Kept for older pages. */
  app.post<{ Params: { id: string } }>('/api/v1/claude/sessions/:id/fresh', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    log(p, req, row.id);
    try { return { ok: true, ...(await hub!.fresh(row, p.user)) }; } catch (err) { return fail(reply, err); }
  });

  // -------------------------------------------------------------- hand off ---
  /** A target from a request body: a machine (runner) and a project on it, optionally a model. */
  const targetOf = (b: any, dflt: { runner: string; project: string }): Target | string => {
    const t = b?.target ?? {};
    const runner = String(t.runner ?? dflt.runner);
    const project = String(t.project ?? dflt.project);
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(runner) || !project || project.length > 120) return 'bad_target';
    const model = t.model ? String(t.model).slice(0, 80) : null;
    if (model && !/^[\w.:\[\]-]{2,80}$/.test(model)) return 'bad_model';
    return { runner, project, model };
  };

  /**
   * Hand off a casa session. Every step's turn runs in THIS session on its
   * own subscription, because Devon tapped it. The progress card is in its log.
   */
  app.post<{ Params: { id: string }; Body: { target?: Target; commit_push?: boolean } }>('/api/v1/claude/sessions/:id/handoff', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const row = writable(req, reply);
    if (!row) return;
    const t = targetOf(req.body, row);
    if (typeof t === 'string') return reply.code(400).send({ error: t });
    log(p, req, row.id, { target: t, commit_push: req.body?.commit_push === true });
    try { return { ok: true, ...(await hub!.handoff.begin({ kind: 'casa', id: row.id }, t, { by: p.user, commitPush: req.body?.commit_push === true })) }; } catch (err) { return fail(reply, err); }
  });

  /**
   * Hand off a terminal session that is not running: a short throwaway
   * session (light model, no tools) writes the handoff from its transcript.
   */
  app.post<{ Params: { runner: string; id: string }; Body: { cwd?: string; title?: string; target?: Target } }>('/api/v1/claude/external/:runner/:id/handoff', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const { runner, id } = req.params;
    if (!UUID.test(id)) return notFound(reply);
    const cwd = String(req.body?.cwd ?? '');
    if (!cwd) return reply.code(400).send({ error: 'cwd_required' });
    const rr = hub!.runnerList().find((r) => r.id === runner);
    if (!rr) return notFound(reply);
    const proj = rr.projects.filter((x) => cwd === x.path || cwd.startsWith(x.path.endsWith('/') ? x.path : `${x.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
    const t = targetOf(req.body, { runner, project: proj?.name ?? '' });
    if (typeof t === 'string') return reply.code(400).send({ error: t });
    log(p, req, id, { runner, cwd, target: t });
    const src: Source = { kind: 'terminal', runner, id, cwd, title: req.body?.title ? String(req.body.title).slice(0, 120) : null };
    try { return { ok: true, ...(await hub!.handoff.begin(src, t, { by: p.user })) }; } catch (err) { return fail(reply, err); }
  });

  /**
   * Before the sheet commits to another machine or account: what exists only
   * on the old machine (uncommitted files, unpushed commits, no upstream).
   */
  app.post<{ Body: { source?: { kind?: string; id?: string; runner?: string; cwd?: string }; target?: Target } }>('/api/v1/claude/handoff/check', async (req, reply) => {
    if (!gate(req, reply)) return;
    const s = req.body?.source ?? {};
    let runner: string; let cwd: string;
    if (s.kind === 'casa') {
      const row = UUID.test(String(s.id)) ? hub!.store.get(String(s.id)) : null;
      if (!row) return notFound(reply);
      runner = row.runner; cwd = row.cwd;
    } else {
      runner = String(s.runner ?? ''); cwd = String(s.cwd ?? '');
      if (!hub!.runnerList().some((r) => r.id === runner) || !cwd) return reply.code(400).send({ error: 'bad_source' });
    }
    const target = String(req.body?.target?.runner ?? runner);
    const list = hub!.runnerList();
    const src = list.find((r) => r.id === runner);
    const dst = list.find((r) => r.id === target);
    if (!dst) return reply.code(400).send({ error: 'bad_target' });
    const cross = target !== runner;
    if (!cross) return { cross: false, other_account: false, warnings: [], git: null };
    if (!hub!.online(runner)) return { cross, other_account: otherAccount(src, dst), warnings: [`${src?.machine ?? runner} is offline: casa cannot check what exists only there`], git: null };
    const r = await hub!.handoff.localOnly(runner, cwd, src?.machine ?? runner);
    return { cross, other_account: otherAccount(src, dst), ...r };
  });

  /** One handoff: its document, provenance and where it is stored. The document view reads this. */
  app.get<{ Params: { hid: string } }>('/api/v1/claude/handoffs/:hid', async (req, reply) => {
    if (!gate(req, reply)) return;
    const h = hub!.handoff.store.get(Number(req.params.hid));
    if (!h || h.kind !== 'handoff') return notFound(reply);
    const parse = (x: string | null) => { try { return x ? JSON.parse(x) : null; } catch { return null; } };
    return {
      id: h.id, state: h.state, detail: h.detail, requested_at: h.requested_at, by: h.by,
      source: { kind: h.src_kind, id: h.old_id, runner: h.src_runner, title: h.src_title, in_casa: !!hub!.store.get(h.old_id) },
      target: parse(h.target), new_id: h.new_id, writer_id: h.writer_id, steps: parse(h.steps), warnings: parse(h.warnings) ?? [],
      doc: h.doc, doc_path: h.doc_path,
    };
  });

  /** The Archived filter: casa's archived sessions and the terminal sessions casa has hidden. */
  app.get('/api/v1/claude/archived', async (req, reply) => {
    if (!gate(req, reply)) return;
    await backfillHidden();
    const title = (id: string | null) => (id ? hub!.store.get(id)?.title ?? null : null);
    return {
      sessions: hub!.store.archivedList().map((s) => ({ ...s, moved_title: title(s.moved_to), members: treeOf(hub!.store.db, s).length - 1 })),
      terminal: hub!.handoff.store.hidden().map((h) => ({ ...h, moved_title: title(h.moved_to) })),
      projects: hiddenProjects(hub!.store.db),
    };
  });

  /**
   * Archive (or bring back) a terminal session: a casa-side flag keyed by
   * runner + transcript id. The transcript file is never moved or deleted.
   */
  app.post<{ Params: { runner: string; id: string }; Body: { archived?: boolean; cwd?: string; title?: string } }>('/api/v1/claude/external/:runner/:id/archive', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const { runner, id } = req.params;
    if (!UUID.test(id) || !hub!.entries.some((e) => e.id === runner)) return notFound(reply);
    const on = req.body?.archived !== false;
    // A row with no title is unreadable in the Archived list: refuse it here.
    if (on && !String(req.body?.title ?? '').trim()) return reply.code(400).send({ error: 'title_required', detail: 'archive a terminal session with its title (and cwd), so the Archived list can name it' });
    log(p, req, id, { runner, archived: on });
    if (on) hub!.handoff.store.hide({ runner, tid: id, by: p.user, title: String(req.body!.title).trim().slice(0, 120), cwd: req.body?.cwd ? String(req.body.cwd).slice(0, 1000) : null });
    else hub!.handoff.store.unhide(runner, id);
    hub!.broadcastOverview();
    return { ok: true, archived: on };
  });

  /** Archive many terminal sessions in one call: `items` carry the id, title and cwd the list row showed. */
  app.post<{ Params: { runner: string }; Body: { items?: { id?: string; title?: string; cwd?: string }[] } }>('/api/v1/claude/external/:runner/archive-many', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const { runner } = req.params;
    if (!hub!.entries.some((e) => e.id === runner)) return notFound(reply);
    const items = Array.isArray(req.body?.items) ? req.body!.items!.slice(0, 500) : [];
    if (!items.length) return reply.code(400).send({ error: 'items_required' });
    const ok: string[] = [];
    const rejected: string[] = [];
    for (const it of items) {
      const id = String(it?.id ?? '');
      const title = String(it?.title ?? '').trim();
      if (!UUID.test(id) || !title) { rejected.push(id.slice(0, 8)); continue; }
      hub!.handoff.store.hide({ runner, tid: id, by: p.user, title: title.slice(0, 120), cwd: it?.cwd ? String(it.cwd).slice(0, 1000) : null });
      ok.push(id);
    }
    log(p, req, `${runner}/archive-many`, { runner, archived: ok.length, rejected: rejected.length });
    hub!.broadcastOverview();
    return { ok: true, archived: ok.length, rejected, ids: ok };
  });

  /**
   * "Archive everything older than…" for one machine. Mirrors a clean-up Devon
   * did in the Claude app (casa cannot read that flag). Live sessions and those
   * written after `before` stay; `headless` limits it to scripts and probes;
   * `dry` only counts.
   */
  app.post<{ Params: { runner: string }; Body: { before?: number | string; headless?: boolean; dry?: boolean } }>('/api/v1/claude/external/:runner/archive-before', async (req, reply) => {
    const p = gate(req, reply);
    if (!p) return;
    const { runner } = req.params;
    if (!hub!.entries.some((e) => e.id === runner)) return notFound(reply);
    const raw = req.body?.before;
    const before = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    if (!Number.isFinite(before) || before <= 0 || before > Date.now() + 86_400_000) return reply.code(400).send({ error: 'bad_before', detail: '`before` must be a time (ms or ISO) no later than now' });
    try {
      const hiddenIds = hub!.handoff.store.hidden(runner).map((h) => h.tid);
      const hidden = new Set(hiddenIds);
      const picked: any[] = [];
      let skippedLive = 0;
      for (let offset = 0; offset < 5000; offset += 500) {
        const r = await hub!.request<any>(runner, 'external_list', { owned: [...hub!.store.ids(), ...deletedIds(hub!.store.db)], hidden: hiddenIds, page: true, offset, limit: 500 }, 30_000);
        if (Array.isArray(r)) return reply.code(502).send({ error: 'runner_too_old', detail: 'this runner cannot page its sessions; update it first' });
        for (const x of r.sessions ?? []) {
          if (!x?.id || hidden.has(x.id) || !UUID.test(x.id) || typeof x.last !== 'number' || x.last >= before) continue;
          if (x.live) { skippedLive++; continue; }
          if (req.body?.headless && x.headless !== true) continue;
          picked.push(x);
        }
        if (!r.older) break;
      }
      const dry = req.body?.dry === true;
      log(p, req, `${runner}/archive-before`, { runner, before: new Date(before).toISOString(), headless: !!req.body?.headless, dry, count: picked.length });
      if (!dry) {
        for (const x of picked) hub!.handoff.store.hide({ runner, tid: x.id, by: p.user, title: String(x.title ?? '(untitled)').slice(0, 120), cwd: x.cwd ? String(x.cwd).slice(0, 1000) : null });
        if (picked.length) hub!.broadcastOverview();
      }
      return { ok: true, dry, archived: dry ? 0 : picked.length, would_archive: picked.length, skipped_live: skippedLive };
    } catch (err) { return fail(reply, err); }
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
  /**
   * A machine's terminal sessions, newest first, a page at a time (`offset`,
   * `limit`; `older` says whether more exist). Archived ones leave the list and
   * take no place on a page (the Archived filter shows them). A runner older
   * than the paging returns one array; it is filtered here the same way.
   */
  app.get<{ Querystring: { runner?: string; offset?: string; limit?: string } }>('/api/v1/claude/external', async (req, reply) => {
    if (!gate(req, reply)) return;
    const runner = String(req.query.runner ?? '');
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));
    try {
      if (offset === 0 && hub!.handoff.store.untitled(runner).length) void backfillHidden(runner);
      const hiddenIds = hub!.handoff.store.hidden(runner).map((h) => h.tid);
      const hidden = new Set(hiddenIds);
      const r = await hub!.request<any>(runner, 'external_list', { owned: [...hub!.store.ids(), ...deletedIds(hub!.store.db)], hidden: hiddenIds, page: true, offset, limit }, 20_000);
      const page = Array.isArray(r) ? { sessions: r, total: r.length, offset: 0, older: false } : r;
      return { runner, sessions: (page.sessions ?? []).filter((x: any) => !hidden.has(x?.id)), total: page.total ?? null, offset: page.offset ?? offset, older: !!page.older, archived: hidden.size };
    } catch (err) { return fail(reply, err); }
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
      const hid = hub!.handoff.store.isHidden(runner, id);
      if (hid?.moved_to) return reply.code(409).send({ error: 'moved', detail: 'that session was handed off; continue in the new one', id: hid.moved_to });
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
        id, runner, account: hub!.initialAccount(runner), machine: hello.machine ?? runner, project: project.name, cwd,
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
    if (f?.removed_at != null) return reply.code(410).send({ error: 'removed', detail: FILE_GONE(f.removed_days) });
    const path = join(hub.store.filesDir, id);
    if (!f || !existsSync(path)) return notFound(reply);
    reply.headers(fileHeaders(f.mime, f.name));
    return reply.send(createReadStream(path));
  });
}
