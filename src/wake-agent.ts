/*
 * wake_pc for agents (runner/src/wakepc.mjs): any manager or worker casa
 * started, on any runner, may wake a machine through the SAME path as the
 * phone's Wake button (ClaudeHub.wakeRunner: the machine's waker runner on
 * the LAN sends the magic packet), and watch it come up.
 *
 * Auth exactly like src/imagegen-routes.ts: the runner's own bearer
 * (`casarun1.<runner>.<secret>`) plus `sid` = a casa TEAM session of that
 * runner; anything else is 404/403.
 *   POST /api/v1/claude/agent/wake        {sid, machine}  -> {runner, machine, already_online, wake}
 *   POST /api/v1/claude/agent/wake/status {sid, machine}  -> {runner, machine, online, last_seen, wake, host, comfy}
 * `host` is the LAN probe (is its OS up?), `comfy` whether ComfyUI answers
 * on the image machine (null elsewhere or while its runner is offline).
 * Errors: {error, reason}: 404 unknown_machine, 409 wake_unavailable, 502 wake_failed.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import type { AgentSession } from './library-agent.js';
import { UnknownMachineError, WakeUnavailableError, type ClaudeHub } from './claude.js';

export const WAKE_AGENT = '/api/v1/claude/agent/wake';
const PATHS = new Set([WAKE_AGENT, `${WAKE_AGENT}/status`]);

/** For the session preHandler: these exact routes carry the runner's bearer instead of a cookie. */
export function isAgentWakePath(method: string, url: string): boolean {
  return method === 'POST' && PATHS.has(url.split('?')[0]!);
}

export interface WakeAgentDeps {
  hub: Pick<ClaudeHub, 'wakeTarget' | 'wakeRunner' | 'wakeStatus' | 'online'>;
  audit: Audit;
  runnerFor: (authorization: string | undefined) => string | null;
  session: (sid: string) => AgentSession | null;
  /** Is ComfyUI up on this runner? null when it is not the image machine. */
  comfy?: (runner: string) => Promise<boolean | null>;
}

export function registerWakeAgentRoutes(app: FastifyInstance, d: WakeAgentDeps): void {
  const route = (what: string, fn: (who: string, machine: string, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const runner = d.runnerFor(req.headers.authorization);
      if (!runner) return reply.code(404).send({ error: 'not_found' });
      const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const sid = typeof b.sid === 'string' ? b.sid : '';
      const s = sid ? d.session(sid) : null;
      const who = `runner:${runner}/${sid.slice(0, 8)}`;
      if (!s || s.runner !== runner || !s.role) {
        d.audit.log({ user: `runner:${runner}`, role: 'runner', source: 'system', method: `POST ${WAKE_AGENT}${what}`, params: { sid: sid.slice(0, 8) }, decision: 'deny', reason: !s || s.runner !== runner ? 'not a session of this runner' : 'not a team session' });
        return reply.code(403).send({ error: 'not_allowed', reason: 'only managers and workers started by casa on this runner may wake machines' });
      }
      const name = typeof b.machine === 'string' ? b.machine.trim() : '';
      if (!name) return reply.code(400).send({ error: 'invalid', reason: 'machine is required (e.g. "homepc")' });
      try {
        return await fn(`${who} (wake_pc)`, d.hub.wakeTarget(name), reply);
      } catch (e) {
        if (e instanceof UnknownMachineError) return reply.code(404).send({ error: 'unknown_machine', reason: e.message });
        if (e instanceof WakeUnavailableError) return reply.code(409).send({ error: 'wake_unavailable', reason: e.message });
        return reply.code(502).send({ error: 'wake_failed', reason: String((e as Error).message).slice(0, 400) });
      }
    };

  app.post(WAKE_AGENT, route('', async (who, runner) => {
    d.audit.log({ user: who, role: 'admin', source: 'system', method: 'claude.runner_wake', target: runner, params: { tool: 'wake_pc' }, decision: 'allow' });
    if (d.hub.online(runner)) return { runner, already_online: true, wake: null };
    const r = await d.hub.wakeRunner(runner, who);
    return { runner, ...r };
  }));

  app.post(`${WAKE_AGENT}/status`, route('/status', async (_who, runner) => {
    const st = await d.hub.wakeStatus(runner);
    const comfy = st.online && d.comfy ? await d.comfy(runner).catch(() => false) : null;
    return { ...st, comfy };
  }));
}
