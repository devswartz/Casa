/*
 * casa-vault on a runner (casa docs/vault.md): lookups in Devon's vault for
 * casa's team sessions, through casa, and (when casa has a write login)
 * creating items / changing the ones casa-vault created. No vault credential
 * is ever on this machine: casa holds the logins and does all the crypto.
 *
 * Two ways in, both over the runner's own link credential to casa's agent
 * routes (casa src/vault-routes.ts), with the session's sid:
 *
 *   - `scripts/casa-vault` (bash, on PATH in every team session): a worker
 *     prints ONE field to stdout to pipe straight into a file or command.
 *     (A copy of it, LF line endings, in the runner's own bin directory;
 *     installCli.) It talks to the VaultRelay below over 127.0.0.1 with a per-session
 *     token from its environment (CASA_VAULT_URL, CASA_VAULT_TOKEN); the relay
 *     adds the runner's bearer and the sid. The runner's bearer never enters a
 *     session. Address and token are the same after a runner restart: a
 *     command started before it (casa-lock waiting or holding) carries on.
 *   - mcp__casa__vault_search (managers, who have no shell): names, ids,
 *     types, usernames and folders only. Never a value: a tool result lands
 *     in the transcript.
 *
 * The relay holds nothing: no cache, no log of what passes through it.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { call } from './library-save.mjs';
import { relayLock } from './machine-lock.mjs';

export const VAULT_PATH = '/api/v1/vault/agent';
/** The checkout's scripts/casa-vault: the source of the copy installCli() puts on team sessions' PATH. */
export const SCRIPT_SRC = fileURLToPath(new URL('../../scripts/casa-vault', import.meta.url));
/** scripts/casa-lock (src/machine-lock.mjs) uses the same relay, token and directory. */
export const LOCK_SCRIPT_SRC = fileURLToPath(new URL('../../scripts/casa-lock', import.meta.url));
const TIMEOUT_MS = 60_000;

export const VAULT_SEARCH_DESCRIPTION =
  'Search Devon\'s password vault (READ-ONLY, the whole vault, through casa). Returns item ids, names, types, usernames and folders; ' +
  'NEVER a password or other secret value. A worker reads one value with `casa-vault get <id> --field password` in its shell and pipes it ' +
  'straight into the file or command that needs it; secret values never go into chat, reports or tool results.';

export function vaultSearchShape(z) {
  return { query: z.string().describe('Words to find in item names, usernames, URLs or folders (all must match)') };
}

export const VAULT_ADD_DESCRIPTION =
  'Create a login item in Devon\'s vault, through casa, with a password casa GENERATES (you never see it; a worker reads it with ' +
  '`casa-vault get <id> --field password` and pipes it where it is needed). Refused if an item with that name exists. Returns the new item\'s id and name. ' +
  'name, username, uri, notes and folder land in this transcript: never put a secret in them. To store a password that already exists, ' +
  'a worker runs `casa-vault add --name X --password-stdin` in its shell. Changing items: workers, `casa-vault set` (only items casa-vault created).';

export function vaultAddShape(z) {
  return {
    name: z.string().describe('The item\'s name (must not exist yet)'),
    username: z.string().optional().describe('Login username (not secret)'),
    uri: z.string().optional().describe('The site or service URL'),
    notes: z.string().optional().describe('Plain notes; NEVER a secret'),
    folder: z.string().optional().describe('Folder name (created when missing)'),
    length: z.number().int().min(12).max(128).optional().describe('Generated password length (default 24)'),
  };
}

/** mcp__casa__vault_add: create with a generated password. The text names the item; never a value. Throws Error(reason) on failure. */
export async function vaultAdd(o) {
  const a = o.args ?? {};
  const name = String(a.name ?? '').trim();
  if (!name) throw new Error('name is required');
  const json = { name, generate: a.length ? Number(a.length) : true };
  for (const k of ['username', 'uri', 'notes', 'folder']) if (typeof a[k] === 'string' && a[k] !== '') json[k] = a[k];
  const r = await casaVault(o, 'add', json);
  if (r.status !== 200 || !r.body?.id) throw new Error(reasonOf(r));
  return { text: `Created ${r.body.id} "${r.body.name}" in ${r.body.where}${r.body.folder ? `, folder ${r.body.folder}` : ''}; password generated (a worker reads it with: casa-vault get ${r.body.id} --field password).` };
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
 * The 127.0.0.1 relay behind `casa-vault`.
 *   GET  /search?q=       tab-separated lines: id, name, type, username, folder
 *   GET  /get?ref=        the item described WITHOUT values (key: value lines)
 *   GET  /get?ref=&field= exactly that one value, nothing else (no trailing newline)
 *   GET  /status          casa's vault status (no secrets)
 *   POST /add, /set       an x-www-form-urlencoded body (name, username, password,
 *                         generate, uri, notes, folder; set: ref). A key that is
 *                         absent is not sent to casa (set: unchanged). ONE trailing
 *                         newline is dropped from password (so `echo pw |` works).
 *                         The answer names the item (id, name, what changed),
 *                         never a value.
 *   POST /lock/<action>   casa-lock (src/machine-lock.mjs relayLock)
 * Errors: casa's status code and its reason as the body. Every reply is
 * text/plain and `cache-control: no-store`.
 */
export class VaultRelay {
  /**
   * @param {object} o
   * @param {() => {base: string, auth: string}} o.casa   casa's origin and this runner's bearer (read per request: the link may move)
   * @param {(sid: string) => boolean} [o.valid]            may this session still use its token (absent: every token this runner made)
   * @param {string|null} [o.portFile]                      where the port is kept, so a restart listens on the same one (absent: any free port)
   * @param {typeof call} [o.call]                          injected by tests
   * @param {(m: string) => void} [o.log]
   */
  constructor(o) {
    this.o = o;
    this.server = null;
    this.url = null;
  }

  async start() {
    if (this.server) return this.url;
    const srv = createServer((req, res) => { this.handle(req, res).catch((e) => this.send(res, 500, `casa-vault relay error: ${String(e?.message ?? e).slice(0, 200)}`)); });
    srv.headersTimeout = 10_000;
    const listen = (port) => new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => { srv.off('error', reject); resolve(); });
    });
    const { portFile } = this.o;
    const kept = portFile ? await readFile(portFile, 'utf8').then((t) => (/^\d{4,5}\s*$/.test(t) && Number(t) < 65536 ? Number(t) : null), () => null) : null;
    // A new port is below the ranges systems hand to outgoing connections, so it is still free after a restart.
    const ports = [...(kept ? [kept] : []), ...(portFile ? Array.from({ length: 5 }, () => randomInt(20_000, 30_000)) : []), 0];
    for (const port of ports) {
      try { await listen(port); break; } catch (e) {
        if (port === 0) throw e;
        if (port === kept) this.o.log?.(`WARNING casa-vault relay: port ${port} is taken (${e?.code ?? e}); using another one, so casa-vault and casa-lock commands started before this restart cannot reach it`);
      }
    }
    srv.unref?.();
    this.server = srv;
    const { port } = srv.address();
    if (portFile && port !== kept) await writeFile(portFile, `${port}\n`).catch((e) => this.o.log?.(`WARNING casa-vault relay: its port was not saved (${e?.message ?? e}); the next restart will use another one`));
    this.url = `http://127.0.0.1:${port}`;
    this.o.log?.(`casa-vault relay on ${this.url}`);
    return this.url;
  }

  stop() { this.server?.close(); this.server = null; this.url = null; }

  /** `<sid>.<proof>`: made from the runner's own credential, so it is the same after a restart and nothing is stored. */
  tokenFor(sid) { return `${sid}.${createHmac('sha256', String(this.o.casa().auth)).update(`casa-vault ${sid}`).digest('hex').slice(0, 48)}`; }

  /** The session a request's token belongs to, or null: not made by this runner, or the session is over. */
  sidOf(authorization) {
    const m = /^Bearer (([\w-]{1,80})\.[0-9a-f]{48})$/.exec(String(authorization ?? ''));
    if (!m || !timingSafeEqual(Buffer.from(m[1]), Buffer.from(this.tokenFor(m[2])))) return null;
    return !this.o.valid || this.o.valid(m[2]) ? m[2] : null;
  }

  /** The environment a team session needs for `casa-vault`, or {} when the relay is not up. */
  envFor(sid) { return this.url && sid ? { CASA_VAULT_URL: this.url, CASA_VAULT_TOKEN: this.tokenFor(sid) } : {}; }

  send(res, status, text) {
    if (res.headersSent) return res.end();
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  async handle(req, res) {
    const u = new URL(req.url ?? '/', 'http://relay');
    const write = u.pathname === '/add' || u.pathname === '/set';
    const lock = /^\/lock\/(acquire|renew|release|status)$/.exec(u.pathname)?.[1];
    if (lock ? req.method !== 'POST' : req.method !== (write ? 'POST' : 'GET')) return this.send(res, 405, lock ? 'casa-lock: POST only\n' : write ? 'casa-vault add/set: POST only\n' : 'casa-vault lookups: GET only\n');
    const sid = this.sidOf(req.headers.authorization);
    if (!sid) return this.send(res, 401, `${lock ? '' : 'casa-vault: '}this session's ${lock ? '' : 'vault '}token is not valid (the session is over, or this runner did not make it)\n`);
    const { base, auth } = this.o.casa();
    const o = { base, auth, sid, call: this.o.call };
    const fail = (r) => this.send(res, r.status >= 400 ? r.status : 502, `${reasonOf(r)}\n`);
    if (lock) {
      const raw = await readBody(req, WRITE_BODY_MAX);
      if (raw === null) return this.send(res, 413, `the request is larger than ${WRITE_BODY_MAX / 1024} KB\n`);
      // The script was stopped: hang up on casa too, so nothing is given to a caller that is gone.
      const gone = new AbortController();
      res.on('close', () => { if (!res.writableEnded) gone.abort(); });
      const r = await relayLock({ ...o, signal: gone.signal }, lock, new URLSearchParams(raw));
      return this.send(res, r.status, r.text);
    }
    if (write) {
      const raw = await readBody(req, WRITE_BODY_MAX);
      if (raw === null) return this.send(res, 413, `casa-vault: the request is larger than ${WRITE_BODY_MAX / 1024} KB\n`);
      const json = writeFields(new URLSearchParams(raw));
      if (typeof json === 'string') return this.send(res, 400, `${json}\n`);
      const add = u.pathname === '/add';
      const r = await casaVault(o, add ? 'add' : 'set', json);
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') {
        const matches = Array.isArray(r.body?.matches) && r.body.matches.length ? `${r.body.matches.map(hitLine).join('\n')}\n` : '';
        return this.send(res, r.status >= 400 ? r.status : 502, `${reasonOf(r)}\n${matches}`);
      }
      const b = r.body;
      const pw = b.password === 'generated' ? `password: generated (read it with: casa-vault get ${b.id} --field password)` : b.password === 'given' ? 'password: stored' : '';
      return this.send(res, 200, (add
        ? [`id: ${b.id}`, `name: ${b.name}`, b.where ? `in: ${b.where}` : '', b.folder ? `folder: ${b.folder}` : '', pw]
        : [`id: ${b.id}`, `name: ${b.name}`, `changed: ${(b.changed ?? []).join(', ')}`, pw]
      ).filter(Boolean).join('\n') + '\n');
    }
    if (u.pathname === '/status') {
      const r = await casaVault(o, 'status', {});
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') return fail(r);
      const b = r.body;
      return this.send(res, 200, [
        `configured: ${b.configured ? 'yes' : `no (${b.problem})`}`,
        `unlocked: ${b.unlocked ? `yes, ${b.items} items, synced ${new Date(b.synced_at).toISOString()}` : 'no (unlocks on the next lookup)'}`,
        `locks after ${Math.round(b.idle_lock_seconds / 60)} min idle`,
        b.last_error ? `last error: ${b.last_error.reason}` : '',
        b.write ? `writing (add/set): ${b.write.configured ? 'on' : `off (${b.write.problem})`}${b.write.last_error ? `; last error: ${b.write.last_error.reason}` : ''}` : '',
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
    return this.send(res, 404, 'casa-vault relay: unknown path (search, get, status, add, set)\n');
  }
}

const WRITE_BODY_MAX = 64 * 1024;
const WRITE_KEYS = ['ref', 'name', 'username', 'password', 'uri', 'notes', 'folder'];

/** The request body as text, or null past `max` bytes. */
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0; let over = false;
    req.on('data', (c) => { n += c.length; if (n > max) over = true; else chunks.push(c); });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** casa's add/set body from the script's form: only the keys that were given; an error text for a bad one. */
export function writeFields(form) {
  const out = {};
  for (const k of WRITE_KEYS) if (form.has(k)) out[k] = form.get(k);
  if (typeof out.password === 'string') out.password = out.password.replace(/\r?\n$/, '');
  if (form.has('generate')) {
    const g = form.get('generate');
    if (g === '' || g === 'true') out.generate = true;
    else if (/^\d+$/.test(g)) out.generate = Number(g);
    else return 'casa-vault: --generate takes an optional length (a number from 12 to 128)';
  }
  return out;
}

/**
 * Copy scripts/casa-vault (or `src`) into `dir` (alone, so nothing else of scripts/ lands
 * on PATH) with LF line endings: Git for Windows checks text out as CRLF by
 * default, which bash cannot run. Refreshed at every runner start, so an
 * update's new script is what sessions get, also while a command still runs the
 * old one. Returns the directory.
 */
export async function installCli(dir, { src = SCRIPT_SRC, name = 'casa-vault', move = rename } = {}) {
  const text = (await readFile(src, 'utf8')).replace(/\r\n/g, '\n');
  await mkdir(dir, { recursive: true });
  const dest = join(dir, name);
  // Copies set aside by an earlier install; one a command still runs cannot be deleted yet and waits for the next.
  for (const f of await readdir(dir)) if (f.startsWith(`${name}.`) && f.endsWith('.old')) await rm(join(dir, f), { force: true }).catch(() => {});
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, { mode: 0o755 });
    await chmod(tmp, 0o755);
    await move(tmp, dest).catch(async (e) => {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      // Windows does not replace a file a bash is running (casa-lock waiting or holding), but lets it be renamed.
      const old = `${dest}.${process.pid}-${Date.now().toString(36)}.old`;
      await move(dest, old);
      try { await move(tmp, dest); } catch (e2) { await move(old, dest); throw e2; }
      await rm(old, { force: true }).catch(() => {});
    });
  } catch (e) { await rm(tmp, { force: true }).catch(() => {}); throw e; }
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

