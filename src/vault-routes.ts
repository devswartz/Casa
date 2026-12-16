/*
 * casa-vault's HTTP side (docs/vault.md): vault lookups, and (when
 * secrets/vault-write.json exists) creating items and changing the ones
 * casa-vault created, for casa's agents on any runner. The server holds the
 * only vault logins (src/vault.ts); no PC ever sees them.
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
 *   POST /api/v1/vault/agent/add     {sid, name, username?, password? | generate?, uri?, notes?, folder?}
 *                                                          -> {id, name, where, folder, password: given|generated|none}
 *   POST /api/v1/vault/agent/set     {sid, ref, name?, username?, password? | generate?, uri?, notes?, folder?}
 *                                                          -> {id, name, changed:[field names]}
 *
 * POST with a JSON body, never a query string, so neither a search nor an
 * item name lands in an access log. add and set go to the WRITER (a separate
 * login and file, so lookups keep working when writing is off); set only
 * touches an item whose id is in casa's own record of what casa-vault created
 * (src/vault-owned.ts). Nothing deletes. No answer ever carries a value that
 * was written, generated passwords included.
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
import { generatePassword, VaultError, type Vault, type VaultWrite } from './vault.js';
import type { VaultOwned } from './vault-owned.js';

export const VAULT_AGENT = '/api/v1/vault/agent';
export const VAULT_ACTIONS = ['status', 'search', 'item', 'add', 'set'] as const;
const PATHS = new Set<string>(VAULT_ACTIONS.map((a) => `${VAULT_AGENT}/${a}`));
/** Lookups per session per minute, and for the whole server. */
export const RATE = { perSession: 30, total: 120, windowMs: 60_000 };
export const SEARCH_MAX = 50;
/** Writes (add, set) per session per minute, and for the whole server; separate from lookups. */
export const WRITE_RATE = { perSession: 10, total: 30, windowMs: 60_000 };

/** For the session preHandler: these exact routes carry the runner's bearer instead of a cookie. */
export function isAgentVaultPath(method: string, url: string): boolean {
  return method === 'POST' && PATHS.has(url.split('?')[0]!);
}

export interface VaultRouteDeps {
  vault: Pick<Vault, 'search' | 'info' | 'field' | 'status'> & Partial<Pick<Vault, 'invalidate'>>;
  /** The writer (secrets/vault-write.json). Absent: add and set answer 503 "writing is off". */
  writer?: Pick<Vault, 'create' | 'update' | 'status'>;
  /** casa's record of the items casa-vault created: set refuses anything else. */
  owned?: Pick<VaultOwned, 'has' | 'add' | 'touch'>;
  audit: Pick<Audit, 'log'>;
  runnerFor: (authorization: string | undefined) => string | null;
  session: (sid: string) => AgentSession | null;
  now?: () => number;
}

type RouteFactory = (action: (typeof VAULT_ACTIONS)[number], fn: (who: string, b: Record<string, unknown>, reply: FastifyReply) => Promise<unknown>) => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function registerVaultRoutes(app: FastifyInstance, d: VaultRouteDeps): void {
  const perSession = rateLimiter(RATE.perSession, RATE.windowMs, d.now);
  const total = rateLimiter(RATE.total, RATE.windowMs, d.now);
  const wPerSession = rateLimiter(WRITE_RATE.perSession, WRITE_RATE.windowMs, d.now);
  const wTotal = rateLimiter(WRITE_RATE.total, WRITE_RATE.windowMs, d.now);

  const route: RouteFactory = (action, fn) =>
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
      const writing = action === 'add' || action === 'set';
      if (writing && (!wPerSession(`${runner}/${sid}`) || !wTotal('all'))) {
        return deny(429, 'rate_limited', `too many vault writes; at most ${WRITE_RATE.perSession} a minute per session (${WRITE_RATE.total} in total). Wait a minute.`, 'rate limited');
      }
      if (!writing && action !== 'status' && (!perSession(`${runner}/${sid}`) || !total('all'))) {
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

  app.post(`${VAULT_AGENT}/status`, route('status', async () => {
    const w = d.writer?.status();
    return { ...d.vault.status(), write: w ? { configured: w.configured, problem: w.problem, last_error: w.last_error } : { configured: false, problem: 'writing is not offered by this casa', last_error: null } };
  }));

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

  registerVaultWriteRoutes(app, d, route);
}

/** The fields add/set read from a body. A key that is absent stays undefined (set: unchanged). Never logged. */
const WRITE_LIMITS: Record<keyof VaultWrite, number> = { name: 200, username: 500, password: 5000, uri: 2000, notes: 10_000, folder: 200 };

function writeBody(b: Record<string, unknown>, mode: 'add' | 'set'): { w: VaultWrite; password: 'given' | 'generated' | 'none' | 'unchanged' } {
  const w: VaultWrite = {};
  for (const [k, max] of Object.entries(WRITE_LIMITS) as [keyof VaultWrite, number][]) {
    const v = b[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw new VaultError(400, 'invalid', `${k} must be text`);
    if (v.length > max) throw new VaultError(400, 'invalid', `${k} is longer than ${max} characters`);
    w[k] = v;
  }
  const gen = b.generate;
  if (gen !== undefined && gen !== null && gen !== false) {
    if (w.password !== undefined) throw new VaultError(400, 'invalid', 'give a password or generate, not both');
    if (gen !== true && !(typeof gen === 'number' && Number.isInteger(gen) && gen >= 12 && gen <= 128)) throw new VaultError(400, 'invalid', 'generate is true or a length from 12 to 128');
    w.password = generatePassword(gen === true ? 24 : gen);
    return { w, password: 'generated' };
  }
  if (w.password === '') throw new VaultError(400, 'invalid', 'the password is empty (nothing came in on stdin, or the file or variable is empty)');
  return { w, password: w.password !== undefined ? 'given' : mode === 'add' ? 'none' : 'unchanged' };
}

export function registerVaultWriteRoutes(app: FastifyInstance, d: VaultRouteDeps, route: RouteFactory): void {
  const log = (user: string, method: string, params: Record<string, unknown>, decision: 'allow' | 'deny', reason?: string, target?: string) =>
    d.audit.log({ user, role: 'runner', source: 'system', method, target: target ?? null, params, decision, ...(reason ? { reason } : {}) });
  const off = () => new VaultError(503, 'write_off', 'writing to the vault is not offered by this casa; see docs/vault.md');
  /** Field NAMES given, for the audit: never values. */
  const given = (w: VaultWrite) => Object.keys(w).filter((k) => w[k as keyof VaultWrite] !== undefined);

  app.post(`${VAULT_AGENT}/add`, route('add', async (who, b) => {
    const { w, password } = writeBody(b, 'add');
    const name = (w.name ?? '').trim();
    try {
      if (!d.writer || !d.owned) throw off();
      if (!name) throw new VaultError(400, 'invalid', 'a name is required');
      const r = await d.writer.create(w, `created by casa-vault for ${who} on ${new Date().toISOString().slice(0, 10)}`);
      try { d.owned.add(r.id, r.name, who); } catch (e) {
        // The item exists but casa could not note it: say so (with its id), so nobody retries into a duplicate.
        log(who, 'vault.add', { id: r.id, name: r.name, fields: given(w) }, 'allow', `created, but not recorded: ${(e as Error).message}`, r.id);
        throw new VaultError(500, 'record_failed', `created ${r.id} ${JSON.stringify(r.name)}, but casa could not record it as casa-vault's, so \`set\` will refuse it: ${(e as Error).message}`);
      }
      d.vault.invalidate?.();
      log(who, 'vault.add', { id: r.id, name: r.name, fields: given(w), password, where: r.where }, 'allow', undefined, r.id);
      return { id: r.id, name: r.name, where: r.where, folder: r.folder, password };
    } catch (e) {
      if (!(e instanceof VaultError && e.code === 'record_failed')) log(who, 'vault.add', { name, fields: given(w) }, 'deny', e instanceof VaultError ? `${e.code}: ${e.message}` : 'error');
      throw e;
    }
  }));

  app.post(`${VAULT_AGENT}/set`, route('set', async (who, b) => {
    const ref = typeof b.ref === 'string' ? b.ref.trim().slice(0, 300) : '';
    const { w, password } = writeBody(b, 'set');
    try {
      if (!d.writer || !d.owned) throw off();
      if (!ref) throw new VaultError(400, 'invalid', 'ref (the item\'s id or name) is required');
      const owned = d.owned;
      const r = await d.writer.update(ref, w, (id) => owned.has(id));
      try { owned.touch(r.id, r.name); } catch { /* the change is made; the record keeps its old name */ }
      d.vault.invalidate?.();
      log(who, 'vault.set', { ref, id: r.id, name: r.name, fields: r.changed, ...(password === 'generated' ? { password } : {}) }, 'allow', undefined, r.id);
      return { id: r.id, name: r.name, changed: r.changed, ...(password === 'generated' ? { password } : {}) };
    } catch (e) {
      log(who, 'vault.set', { ref, fields: given(w) }, 'deny', e instanceof VaultError ? `${e.code}: ${e.message}` : 'error');
      throw e;
    }
  }));
}
