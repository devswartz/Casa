/*
 * casa-vault on a runner (casa docs/vault.md): READ-ONLY lookups in Devon's
 * vault for casa's team sessions, through casa. No vault credential is ever
 * on this machine: casa holds the only login and does the decryption.
 *
 * Two ways in, both over the runner's own link credential to casa's agent
 * routes (casa src/vault-routes.ts), with the session's sid:
 *
 *   - `scripts/casa-vault` (bash, on PATH in every team session): a worker
 *     prints ONE field to stdout to pipe straight into a file or command.
 *     (A copy of it, LF line endings, in the runner's own bin directory;
 *     installCli.) It talks to the VaultRelay below over 127.0.0.1 with a per-session
 *     random token from its environment (CASA_VAULT_URL, CASA_VAULT_TOKEN);
 *     the relay adds the runner's bearer and the sid. The runner's bearer
 *     never enters a session.
 *   - mcp__casa__vault_search (managers, who have no shell): names, ids,
 *     types, usernames and folders only. Never a value: a tool result lands
 *     in the transcript.
 *
 * The relay holds nothing: no cache, no log of what passes through it.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { call } from './library-save.mjs';

export const VAULT_PATH = '/api/v1/vault/agent';
/** The checkout's scripts/casa-vault: the source of the copy installCli() puts on team sessions' PATH. */
export const SCRIPT_SRC = fileURLToPath(new URL('../../scripts/casa-vault', import.meta.url));
const TIMEOUT_MS = 60_000;

export const VAULT_SEARCH_DESCRIPTION =
  'Search Devon\'s password vault (READ-ONLY, the whole vault, through casa). Returns item ids, names, types, usernames and folders; ' +
  'NEVER a password or other secret value. A worker reads one value with `casa-vault get <id> --field password` in its shell and pipes it ' +
  'straight into the file or command that needs it; secret values never go into chat, reports or tool results.';

export function vaultSearchShape(z) {
  return { query: z.string().describe('Words to find in item names, usernames, URLs or folders (all must match)') };
}

const reasonOf = (r) => {
  if (r.status === 404 && (!r.body || (r.body.error === 'not_found' && !r.body.reason))) return 'casa does not offer vault lookups (it needs updating, or this runner is unknown to it)';
  const b = r.body;
  return typeof b === 'object' && b ? `${b.reason ?? b.error ?? 'refused'} (HTTP ${r.status})` : `HTTP ${r.status}${b ? `: ${String(b).slice(0, 200)}` : ''}`;
};

/** One call to casa's vault route. Resolves {status, body}; a transport failure becomes a 502 with the reason. */
async function casaVault(o, action, json) {
  const doCall = o.call ?? call;
  try {
    return await doCall(o.base, o.auth, 'POST', `${VAULT_PATH}/${action}`, { json: { sid: o.sid, ...json }, timeoutMs: TIMEOUT_MS, signal: o.signal });
  } catch (e) {
    return { status: 502, body: { error: 'unreachable', reason: `could not reach casa: ${String(e?.message ?? e).slice(0, 200)}` } };
  }
}

const hitLine = (h) => [h.id, h.name, h.type, h.username ?? '', h.folder ?? ''].join('\t');
const searchText = (b) => `${b.items.map(hitLine).join('\n')}${b.items.length ? '\n' : ''}${b.truncated ? `# ${b.items.length} of ${b.total} shown; narrow the search\n` : ''}`;

/** mcp__casa__vault_search: the text the manager sees. Throws Error(reason) on any failure (never an empty list). */
export async function vaultSearch(o) {
  const q = String(o.args?.query ?? '').trim();
  if (!q) throw new Error('query is required');
  const r = await casaVault(o, 'search', { q });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.items)) throw new Error(reasonOf(r));
  if (!r.body.items.length) return { text: `No vault item matches "${q}".` };
  return { text: `id\tname\ttype\tusername\tfolder\n${searchText(r.body)}` };
}

/**
 * The 127.0.0.1 relay behind `casa-vault`. GET only:
 *   /search?q=            tab-separated lines: id, name, type, username, folder
 *   /get?ref=             the item described WITHOUT values (key: value lines)
 *   /get?ref=&field=      exactly that one value, nothing else (no trailing newline)
 *   /status               casa's vault status (no secrets)
 * Errors: casa's status code and its reason as the body. Every reply is
 * text/plain and `cache-control: no-store`.
 */
export class VaultRelay {
  /**
   * @param {object} o
   * @param {() => {base: string, auth: string}} o.casa   casa's origin and this runner's bearer (read per request: the link may move)
   * @param {typeof call} [o.call]                          injected by tests
   * @param {(m: string) => void} [o.log]
   */
  constructor(o) {
    this.o = o;
    /** token -> sid, and sid -> token. */
    this.tokens = new Map();
    this.bySid = new Map();
    this.server = null;
    this.url = null;
  }

  async start() {
    if (this.server) return this.url;
    const srv = createServer((req, res) => { this.handle(req, res).catch((e) => this.send(res, 500, `casa-vault relay error: ${String(e?.message ?? e).slice(0, 200)}`)); });
    srv.headersTimeout = 10_000;
    await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
    srv.unref?.();
    this.server = srv;
    this.url = `http://127.0.0.1:${srv.address().port}`;
    this.o.log?.(`casa-vault relay on ${this.url}`);
    return this.url;
  }

  stop() { this.server?.close(); this.server = null; this.url = null; this.tokens.clear(); this.bySid.clear(); }

  /** The environment a team session needs for `casa-vault`, or {} when the relay is not up. One token per sid until revoked. */
  envFor(sid) {
    if (!this.url || !sid) return {};
    let t = this.bySid.get(sid);
    if (!t) { t = randomBytes(24).toString('hex'); this.bySid.set(sid, t); this.tokens.set(t, sid); }
    return { CASA_VAULT_URL: this.url, CASA_VAULT_TOKEN: t };
  }

  /** The session ended: its token stops working. */
  revoke(sid) {
    const t = this.bySid.get(sid);
    if (t) { this.tokens.delete(t); this.bySid.delete(sid); }
  }

  send(res, status, text) {
    if (res.headersSent) return res.end();
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  async handle(req, res) {
    const u = new URL(req.url ?? '/', 'http://relay');
    if (req.method !== 'GET') return this.send(res, 405, 'casa-vault is read-only: GET only\n');
    const m = /^Bearer ([0-9a-f]{48})$/.exec(String(req.headers.authorization ?? ''));
    const sid = m ? this.tokens.get(m[1]) : undefined;
    if (!sid) return this.send(res, 401, 'casa-vault: this session\'s vault token is not valid (the session ended, or the runner restarted since it started)\n');
    const { base, auth } = this.o.casa();
    const o = { base, auth, sid, call: this.o.call };
    const fail = (r) => this.send(res, r.status >= 400 ? r.status : 502, `${reasonOf(r)}\n`);
    if (u.pathname === '/status') {
      const r = await casaVault(o, 'status', {});
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') return fail(r);
      const b = r.body;
      return this.send(res, 200, [
        `configured: ${b.configured ? 'yes' : `no (${b.problem})`}`,
        `unlocked: ${b.unlocked ? `yes, ${b.items} items, synced ${new Date(b.synced_at).toISOString()}` : 'no (unlocks on the next lookup)'}`,
        `locks after ${Math.round(b.idle_lock_seconds / 60)} min idle`,
        b.last_error ? `last error: ${b.last_error.reason}` : '',
      ].filter(Boolean).join('\n') + '\n');
    }
    if (u.pathname === '/search') {
      const q = u.searchParams.get('q') ?? '';
      const r = await casaVault(o, 'search', { q });
      if (r.status !== 200 || !r.body || !Array.isArray(r.body.items)) return fail(r);
      if (!r.body.items.length) return this.send(res, 404, `no vault item matches "${q}"\n`);
      return this.send(res, 200, searchText(r.body));
    }
    if (u.pathname === '/get') {
      const ref = u.searchParams.get('ref') ?? '';
      const field = u.searchParams.get('field') ?? '';
      const r = await casaVault(o, 'item', { ref, ...(field ? { field } : {}) });
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') {
        // Ambiguous or not found: the candidates (ids and names only), so the next call can name the id.
        const matches = Array.isArray(r.body?.matches) && r.body.matches.length ? `${r.body.matches.map(hitLine).join('\n')}\n` : '';
        return this.send(res, r.status >= 400 ? r.status : 502, `${reasonOf(r)}\n${matches}`);
      }
      const b = r.body;
      if (field) {
        if (typeof b.value !== 'string') return this.send(res, 502, 'casa sent no value\n');
        return this.send(res, 200, b.value);
      }
      return this.send(res, 200, [
        `id: ${b.id}`, `name: ${b.name}`, `type: ${b.type}`,
        b.username ? `username: ${b.username}` : '', b.folder ? `folder: ${b.folder}` : '',
        ...(b.uris ?? []).map((x) => `uri: ${x}`),
        b.organization ? 'shared: yes (organisation item)' : '',
        `fields: ${(b.fields ?? []).join(', ') || 'none'}`,
      ].filter(Boolean).join('\n') + '\n');
    }
    return this.send(res, 404, 'casa-vault relay: unknown path (search, get, status)\n');
  }
}

/**
 * Copy scripts/casa-vault into `dir` (alone, so nothing else of scripts/ lands
 * on PATH) with LF line endings: Git for Windows checks text out as CRLF by
 * default, which bash cannot run. Refreshed at every runner start, so an
 * update's new script is what sessions get. Returns the directory.
 */
export async function installCli(dir, { src = SCRIPT_SRC } = {}) {
  const text = (await readFile(src, 'utf8')).replace(/\r\n/g, '\n');
  await mkdir(dir, { recursive: true });
  const dest = join(dir, 'casa-vault');
  const tmp = `${dest}.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode: 0o755 });
  await chmod(tmp, 0o755);
  await rename(tmp, dest);
  return dir;
}

/** The env additions for one team session: the relay's address and token, and casa-vault's directory first on PATH. */
export function sessionVaultEnv(env, extra, { platform = process.platform, binDir } = {}) {
  if (!extra.CASA_VAULT_URL) return env;
  if (!binDir) return { ...env, ...extra };
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const sep = platform === 'win32' ? ';' : ':';
  return { ...env, ...extra, [key]: env[key] ? `${binDir}${sep}${env[key]}` : binDir };
}

