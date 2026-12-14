/*
 * casa-vault's HTTP side (docs/vault.md): READ-ONLY vault lookups for casa's
 * agents on any runner. The server holds the only vault login (src/vault.ts);
 * no PC ever sees it.
 *
 * Auth exactly like the Library's agent routes (src/library-agent.ts): the
 * runner's own bearer (`casarun1.<runner>.<secret>`, authenticateRunner) plus
 * `sid` = a casa TEAM session (manager, worker, deploy) of THAT runner. A
 * wrong or missing bearer is a plain 404; a session that is not a team
 * session of the calling runner is 403 and an audited denial.
 *
 *   POST /api/v1/vault/agent/status  {sid}                -> configured / unlocked / last error (no secrets)
 *   POST /api/v1/vault/agent/search  {sid, q}             -> {items:[{id,name,type,username,folder}], total, truncated}
 *   POST /api/v1/vault/agent/item    {sid, ref}           -> the item WITHOUT secret values: what fields it has
 *   POST /api/v1/vault/agent/item    {sid, ref, field}    -> {id, name, field, value}: one value, decrypted now
 *
 * POST with a JSON body, never a query string, so neither a search nor an
 * item name lands in an access log. There are no write routes.
 *
 * Every lookup is audited (who: runner + session; which: query, item id and
 * name, field name) and NEVER the value. Rate-limited per session and in
 * total. Every failure answers with {error, reason}: an unreachable or
 * unconfigured vault is an error with the reason, never an empty list.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import type { AgentSession } from './library-agent.js';
import { rateLimiter } from './library-routes.js';
import { VaultError, type Vault } from './vault.js';

export const VAULT_AGENT = '/api/v1/vault/agent';
export const VAULT_ACTIONS = ['status', 'search', 'item'] as const;
const PATHS = new Set<string>(VAULT_ACTIONS.map((a) => `${VAULT_AGENT}/${a}`));
/** Lookups per session per minute, and for the whole server. */
export const RATE = { perSession: 30, total: 120, windowMs: 60_000 };
export const SEARCH_MAX = 50;

/** For the session preHandler: these exact routes carry the runner's bearer instead of a cookie. */
export function isAgentVaultPath(method: string, url: string): boolean {
  return method === 'POST' && PATHS.has(url.split('?')[0]!);
}

export interface VaultRouteDeps {
  vault: Pick<Vault, 'search' | 'info' | 'field' | 'status'>;
  audit: Pick<Audit, 'log'>;
  runnerFor: (authorization: string | undefined) => string | null;
  session: (sid: string) => AgentSession | null;
  now?: () => number;
}

export function registerVaultRoutes(app: FastifyInstance, d: VaultRouteDeps): void {
  const perSession = rateLimiter(RATE.perSession, RATE.windowMs, d.now);
  const total = rateLimiter(RATE.total, RATE.windowMs, d.now);

  const route = (action: (typeof VAULT_ACTIONS)[number], fn: (who: string, b: Record<string, unknown>, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const runner = d.runnerFor(req.headers.authorization);
      if (!runner) return reply.code(404).send({ error: 'not_found' });
      reply.header('cache-control', 'no-store');
      const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const sid = typeof b.sid === 'string' ? b.sid : '';
      const s = sid ? d.session(sid) : null;
      const method = `vault.${action}`;
      const deny = (status: number, error: string, reason: string, why: string, params: Record<string, unknown> = {}) => {
        d.audit.log({ user: `runner:${runner}/${sid.slice(0, 8)}`, role: 'runner', source: 'system', method, params: { sid: sid.slice(0, 8), ...params }, decision: 'deny', reason: why });
        return reply.code(status).send({ error, reason });
      };
      if (!s || s.runner !== runner) return deny(403, 'not_allowed', 'only a casa session on this runner may read the vault', 'not a session of this runner');
      if (!s.role) return deny(403, 'not_allowed', 'only managers and workers started by casa may read the vault', 'not a team session');
      const who = `runner:${runner}/${sid.slice(0, 8)}`;
      if (action !== 'status' && (!perSession(`${runner}/${sid}`) || !total('all'))) {
        return deny(429, 'rate_limited', `too many vault lookups; at most ${RATE.perSession} a minute per session (${RATE.total} in total). Wait a minute.`, 'rate limited');
      }
      try {
        return await fn(`${who} (${s.role} · ${s.project})`, b, reply);
      } catch (e) {
        if (e instanceof VaultError) return reply.code(e.status).send({ error: e.code, reason: e.message, ...((e as { matches?: unknown }).matches ? { matches: (e as { matches?: unknown }).matches } : {}) });
        // Unknown: the reason without a stack. Logged by fastify's own handler would risk nothing secret, but keep it short.
        return reply.code(500).send({ error: 'vault_error', reason: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    };

  const text = (b: Record<string, unknown>, k: string, max: number): string => {
    const v = b[k];
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new VaultError(400, 'invalid', `${k} must be text`);
    if (v.length > max) throw new VaultError(400, 'invalid', `${k} is longer than ${max} characters`);
    return v;
  };
  const log = (user: string, method: string, params: Record<string, unknown>, decision: 'allow' | 'deny', reason?: string, target?: string) =>
    d.audit.log({ user, role: 'runner', source: 'system', method, target: target ?? null, params, decision, ...(reason ? { reason } : {}) });

  app.post(`${VAULT_AGENT}/status`, route('status', async () => d.vault.status()));

  app.post(`${VAULT_AGENT}/search`, route('search', async (who, b) => {
    const q = text(b, 'q', 200).trim();
    try {
      const r = await d.vault.search(q, SEARCH_MAX);
      log(who, 'vault.search', { q, hits: r.total }, 'allow');
      return { items: r.items, total: r.total, truncated: r.total > r.items.length };
    } catch (e) {
      log(who, 'vault.search', { q }, 'deny', e instanceof VaultError ? `${e.code}: ${e.message}` : 'error');
      throw e;
    }
  }));

  app.post(`${VAULT_AGENT}/item`, route('item', async (who, b) => {
    const ref = text(b, 'ref', 300).trim();
    const field = text(b, 'field', 120).trim();
    if (!ref) throw new VaultError(400, 'invalid', 'ref (an item name or id) is required');
    try {
      if (!field) {
        const info = await d.vault.info(ref);
        log(who, 'vault.item', { ref, id: info.id, name: info.name }, 'allow', undefined, info.id);
        return info;
      }
      const r = await d.vault.field(ref, field);
      // The audit names the item and the field. The value never leaves this reply.
      log(who, 'vault.field', { ref, id: r.item.id, name: r.item.name, field: r.field }, 'allow', undefined, r.item.id);
      return { id: r.item.id, name: r.item.name, field: r.field, value: r.value };
    } catch (e) {
      log(who, field ? 'vault.field' : 'vault.item', { ref, ...(field ? { field } : {}) }, 'deny', e instanceof VaultError ? `${e.code}: ${e.message}` : 'error');
      throw e;
    }
  }));
}
