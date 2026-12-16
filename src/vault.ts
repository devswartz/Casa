/*
 * casa-vault: access to Devon's Vaultwarden for casa's agents: read, plus create
 * and update only the items casa-vault created (never delete)
 * (docs/vault.md). The server holds the only login; no PC ever does.
 *
 * This file is the vault client: it speaks Vaultwarden's (Bitwarden's) HTTP
 * API directly, with node:crypto, because the casa image has no `bw` CLI.
 *
 *   unlock  prelogin (KDF parameters) -> master key (PBKDF2-SHA256 or
 *           Argon2id, salted with the e-mail) -> token (API key
 *           `client_credentials`, or the password grant) -> /api/sync ->
 *           the account key (AES-256-CBC + HMAC, the master key stretched
 *           with HKDF-Expand) -> the RSA private key -> organisation keys.
 *   read    names, usernames and URIs are decrypted into an in-memory index
 *           for search; a secret field is decrypted only when asked for.
 *   lock    after `idleMs` without a lookup every key, token and cipher is
 *           dropped (Buffers zeroed). The next lookup unlocks again.
 *
 * Read-only unless constructed with `writable: true`: a reader's only
 * requests are prelogin, token and GET /api/sync. casa makes TWO instances
 * (src/server.ts): the reader (secrets/vault.json, never writable) and, only
 * when secrets/vault-write.json exists, the writer, whose create() and
 * update() encrypt on this server (the item is encrypted with the
 * organisation's or the account's key, exactly like a Bitwarden client) and
 * POST/PUT it. The writer never deletes and the routes only let it update
 * items casa-vault itself created (src/vault-routes.ts, VaultOwned).
 *
 * Every failure is a VaultError with the reason (unreachable, refused login,
 * wrong master password, not configured); never an empty answer. No secret
 * value, password or token ever appears in an error message.
 */
import { argon2, createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, pbkdf2, privateDecrypt, constants, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(pbkdf2);
const argon2Async = promisify(argon2);

export class VaultError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** What the server needs, from /secrets/vault.json (or CASA_VAULT_CONFIG_FILE). */
export interface VaultConfig {
  server: string;
  email: string;
  /** The master password: needed to DECRYPT, whatever the login method. */
  password: string;
  /** A personal API key (Account settings -> Security -> Keys): avoids two-step login and new-device prompts. */
  client_id?: string;
  client_secret?: string;
  /**
   * Writer only (secrets/vault-write.json): where new items go. An organisation
   * collection's id, or "personal" (the login's own vault, which nobody else
   * sees). Absent: the one collection this login may edit; none or several is
   * an error that lists them.
   */
  collection_id?: string;
}

/** Parse the config file's text. A missing or malformed file is `null` with the reason. */
export function parseVaultConfig(raw: string | null, where: string): { config: VaultConfig | null; problem: string | null } {
  if (raw === null) return { config: null, problem: `the vault is not configured on this server (no ${where}); see docs/vault.md` };
  let j: Record<string, unknown>;
  try { j = JSON.parse(raw) as Record<string, unknown>; } catch { return { config: null, problem: `${where} is not valid JSON; see docs/vault.md` }; }
  const s = (k: string) => (typeof j[k] === 'string' ? (j[k] as string).trim() : '');
  const missing = ['server', 'email', 'password'].filter((k) => !s(k));
  if (missing.length) return { config: null, problem: `${where} lacks ${missing.join(', ')}; see docs/vault.md` };
  const cid = s('client_id'); const csec = s('client_secret');
  if (!!cid !== !!csec) return { config: null, problem: `${where} has only one of client_id / client_secret; give both or neither` };
  // The password is used exactly as written (a master password may start or end with a space).
  const password = j.password as string;
  const col = s('collection_id');
  return { config: { server: s('server').replace(/\/+$/, ''), email: s('email'), password, ...(cid ? { client_id: cid, client_secret: csec } : {}), ...(col ? { collection_id: col } : {}) }, problem: null };
}

// ------------------------------------------------------------------ crypto ---

/** A symmetric key: 32 bytes to encrypt, 32 to authenticate. */
interface SymKey { enc: Buffer; mac: Buffer | null }

const keyOf = (b: Buffer): SymKey => {
  if (b.length === 64) return { enc: b.subarray(0, 32), mac: b.subarray(32, 64) };
  if (b.length === 32) return { enc: b, mac: null };
  throw new VaultError(502, 'bad_key', `a vault key has an unexpected length (${b.length} bytes)`);
};

/** HKDF-Expand (RFC 5869) with SHA-256, one block: Bitwarden stretches the master key this way, without the extract step. */
export function hkdfExpand32(prk: Buffer, info: string): Buffer {
  return createHmac('sha256', prk).update(Buffer.concat([Buffer.from(info, 'utf8'), Buffer.from([1])])).digest();
}
export function stretch(masterKey: Buffer): SymKey {
  return { enc: hkdfExpand32(masterKey, 'enc'), mac: hkdfExpand32(masterKey, 'mac') };
}

export interface Kdf { kdf: number; iterations: number; memory?: number | null; parallelism?: number | null }

/** The master key: PBKDF2-SHA256 (kdf 0) or Argon2id (kdf 1), salted with the lower-cased e-mail. */
export async function masterKey(password: string, email: string, k: Kdf): Promise<Buffer> {
  const salt = email.trim().toLowerCase();
  if (k.kdf === 0) {
    if (!(k.iterations >= 1)) throw new VaultError(502, 'bad_kdf', 'the vault reported no PBKDF2 iteration count');
    return pbkdf2Async(Buffer.from(password, 'utf8'), Buffer.from(salt, 'utf8'), k.iterations, 32, 'sha256');
  }
  if (k.kdf === 1) {
    const memory = Number(k.memory ?? 64) * 1024;
    const parallelism = Number(k.parallelism ?? 4);
    return argon2Async('argon2id', {
      message: Buffer.from(password, 'utf8'), nonce: createHash('sha256').update(salt).digest(),
      parallelism, tagLength: 32, memory, passes: k.iterations,
    });
  }
  throw new VaultError(502, 'bad_kdf', `the account uses an unknown KDF (${k.kdf})`);
}

/** What the password grant sends instead of the password: PBKDF2(masterKey, password, 1). */
export async function masterPasswordHash(mk: Buffer, password: string): Promise<string> {
  return (await pbkdf2Async(mk, Buffer.from(password, 'utf8'), 1, 32, 'sha256')).toString('base64');
}

/** Decrypt a symmetric EncString ("2.iv|data|mac", or legacy "0.iv|data"). */
export function decryptSym(enc: string, key: SymKey): Buffer {
  const dot = enc.indexOf('.');
  const type = dot > 0 ? Number(enc.slice(0, dot)) : 0;
  const parts = (dot > 0 ? enc.slice(dot + 1) : enc).split('|');
  if (type !== 2 && type !== 0) throw new VaultError(502, 'bad_cipher', `unsupported encryption type ${type}`);
  const iv = Buffer.from(parts[0] ?? '', 'base64'); const data = Buffer.from(parts[1] ?? '', 'base64');
  if (type === 2) {
    if (!key.mac) throw new VaultError(502, 'bad_cipher', 'a key without a MAC half cannot open authenticated data');
    const mac = Buffer.from(parts[2] ?? '', 'base64');
    const want = createHmac('sha256', key.mac).update(iv).update(data).digest();
    if (mac.length !== want.length || !timingSafeEqual(mac, want)) throw new VaultError(502, 'bad_mac', 'MAC check failed');
  }
  const d = createDecipheriv('aes-256-cbc', key.enc, iv);
  return Buffer.concat([d.update(data), d.final()]);
}

/** Encrypt into a type-2 EncString ("2.iv|data|mac"), as Bitwarden clients do: AES-256-CBC, then HMAC-SHA256 over iv + data. */
export function encryptSym(plain: string | Buffer, key: SymKey): string {
  if (!key.mac) throw new VaultError(502, 'bad_key', 'a key without a MAC half cannot be used to write');
  const iv = randomBytes(16);
  const c = createCipheriv('aes-256-cbc', key.enc, iv);
  const data = Buffer.concat([c.update(typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain), c.final()]);
  const mac = createHmac('sha256', key.mac).update(iv).update(data).digest();
  return `2.${iv.toString('base64')}|${data.toString('base64')}|${mac.toString('base64')}`;
}

/** A random password: letters, digits and a few symbols that survive shells and URLs. */
export function generatePassword(length = 24): string {
  const n = Math.max(12, Math.min(128, Math.floor(length) || 24));
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.~!@#%^*+=';
  let out = '';
  for (let i = 0; i < n; i++) out += A[randomInt(A.length)];
  return out;
}

/** Decrypt an asymmetric EncString ("4.data" RSA-OAEP-SHA1, "3.data" RSA-OAEP-SHA256) with the account's private key (DER, PKCS#8). */
export function decryptRsa(enc: string, privateDer: Buffer): Buffer {
  const dot = enc.indexOf('.');
  const type = Number(enc.slice(0, dot));
  const data = Buffer.from((enc.slice(dot + 1).split('|')[0]) ?? '', 'base64');
  const hash = type === 3 || type === 5 ? 'sha256' : type === 4 || type === 6 ? 'sha1' : null;
  if (!hash) throw new VaultError(502, 'bad_cipher', `unsupported key-wrapping type ${type}`);
  const key = createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
  return privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: hash }, data);
}

// -------------------------------------------------------------------- TOTP ---

function base32(s: string): Buffer {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let val = 0; const out: number[] = [];
  for (const c of clean) {
    const i = A.indexOf(c);
    if (i < 0) throw new VaultError(422, 'bad_totp', 'the item\'s TOTP secret is not valid base32');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

/** The current code for a stored TOTP (a bare base32 secret or an otpauth:// URI), like `bw get totp`. */
export function totpNow(stored: string, nowMs: number): string {
  let secret = stored.trim(); let digits = 6; let period = 30; let algo = 'sha1';
  if (/^steam:\/\//i.test(secret)) throw new VaultError(422, 'bad_totp', 'Steam Guard codes are not supported');
  if (/^otpauth:\/\//i.test(secret)) {
    const u = new URL(secret);
    secret = u.searchParams.get('secret') ?? '';
    digits = Number(u.searchParams.get('digits') ?? 6) || 6;
    period = Number(u.searchParams.get('period') ?? 30) || 30;
    algo = (u.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    if (!['sha1', 'sha256', 'sha512'].includes(algo)) throw new VaultError(422, 'bad_totp', `unsupported TOTP algorithm ${algo}`);
  }
  const key = base32(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / period)));
  const h = createHmac(algo, key).update(counter).digest();
  const off = h[h.length - 1]! & 0x0f;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

// -------------------------------------------------------------------- data ---

/** Lower-case the first letter of every key, recursively: Vaultwarden answers in camelCase or (older) PascalCase. */
export function camel(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(camel);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k.charAt(0).toLowerCase() + k.slice(1)] = camel(x);
    return o;
  }
  return v;
}

/**
 * A readable reason from a vault error body, never "[object Object]". Shapes seen:
 * Bitwarden/Vaultwarden {message, errorModel:{message}, validationErrors:{field:[msg]}}
 * (with error / error_description often ""), OAuth {error, error_description}, and
 * Rocket's catcher {error:{code, reason, description}} (a request it could not parse;
 * Vaultwarden then logs the field). Only the vault's own words are used: the request
 * (which carries encrypted values) is never echoed. `text` is the raw reply when it
 * was not JSON. At most 300 characters.
 */
export function upstreamMessage(b: Record<string, unknown> | null, text = ''): string {
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
  const parts: string[] = [];
  const add = (v: unknown) => { const t = str(v); if (t && !parts.includes(t)) parts.push(t); };
  if (b && typeof b === 'object') {
    add(b.error_description);
    add(b.message);
    const em = b.errorModel as Record<string, unknown> | undefined;
    if (em && typeof em === 'object') add(em.message);
    const ve = b.validationErrors as Record<string, unknown> | undefined;
    if (ve && typeof ve === 'object') {
      for (const [k, v] of Object.entries(ve)) {
        for (const m of Array.isArray(v) ? v : [v]) { const t = str(m); if (t) add(k ? `${k}: ${t}` : t); }
      }
    }
    if (b.error && typeof b.error === 'object') {
      const e = b.error as Record<string, unknown>;
      const head = [str(e.code), str(e.reason)].filter(Boolean).join(' ');
      add([head, str(e.description)].filter(Boolean).join(': '));
    } else add(b.error);
  } else add(text.slice(0, 120));
  const out = parts.join('; ');
  return out.length > 300 ? `${out.slice(0, 297)}...` : out;
}

export const TYPE_NAMES: Record<number, string> = { 1: 'login', 2: 'note', 3: 'card', 4: 'identity', 5: 'ssh_key' };

/** A raw cipher from /api/sync (camelCased). Only the fields this file reads. */
interface RawCipher {
  id: string; type: number; name?: string | null; notes?: string | null; key?: string | null;
  organizationId?: string | null; folderId?: string | null; deletedDate?: string | null; revisionDate?: string | null;
  login?: { username?: string | null; password?: string | null; totp?: string | null; uris?: { uri?: string | null; match?: number | null }[] | null; [k: string]: unknown } | null;
  favorite?: boolean; reprompt?: number | null;
  passwordHistory?: { password: string; lastUsedDate: string }[] | null;
  card?: Record<string, string | null> | null;
  identity?: Record<string, string | null> | null;
  sshKey?: { privateKey?: string | null; publicKey?: string | null; keyFingerprint?: string | null } | null;
  fields?: { name?: string | null; value?: string | null; type?: number; linkedId?: number | null }[] | null;
}

/** One search hit. Never a secret: id, name, type, username, folder. */
export interface VaultHit { id: string; name: string; type: string; username: string | null; folder: string | null }

/** An item's description without any secret value: what it HAS, so the caller can ask for one field. */
export interface VaultItemInfo extends VaultHit {
  uris: string[]; organization: boolean; revision_date: string | null;
  /** The field names `get --field` accepts for this item (built-in ones that are set, then custom field names). */
  fields: string[];
}

interface Indexed { raw: RawCipher; hit: VaultHit; uris: string[]; key: SymKey }

/** Built-in field names, by item type, to the raw path that holds them. */
const BUILTIN: Record<string, (c: RawCipher) => string | null | undefined> = {
  username: (c) => c.login?.username,
  password: (c) => c.login?.password,
  totp: (c) => c.login?.totp,
  notes: (c) => c.notes,
  cardholder: (c) => c.card?.cardholderName,
  brand: (c) => c.card?.brand,
  number: (c) => c.card?.number,
  exp_month: (c) => c.card?.expMonth,
  exp_year: (c) => c.card?.expYear,
  code: (c) => c.card?.code,
  private_key: (c) => c.sshKey?.privateKey,
  public_key: (c) => c.sshKey?.publicKey,
  fingerprint: (c) => c.sshKey?.keyFingerprint,
};
/** Linked custom fields point at a built-in one (Bitwarden's LinkedId values for logins and cards). */
const LINKED: Record<number, string> = { 100: 'username', 101: 'password', 300: 'cardholder', 301: 'exp_month', 302: 'exp_year', 303: 'code', 304: 'brand', 305: 'number' };

export interface VaultOptions {
  /** Re-read on every unlock, so a fixed file needs no restart. */
  readConfig: () => { config: VaultConfig | null; problem: string | null };
  fetch?: typeof fetch;
  now?: () => number;
  /** Lock (drop every key) after this long without a lookup. */
  idleMs?: number;
  /** Re-sync when the copy in memory is older than this. */
  syncMaxAgeMs?: number;
  timeoutMs?: number;
  log?: (m: string) => void;
  /** Only the writer instance: allows create() and update(). The reader never is. */
  writable?: boolean;
}

/** A collection this login belongs to (names decrypted). */
export interface VaultCollection { id: string; organizationId: string; name: string; readOnly: boolean }

interface Unlocked {
  cfg: VaultConfig; mk: Buffer; userKey: SymKey; orgKeys: Map<string, SymKey>;
  token: string; tokenExpires: number;
  syncedAt: number; items: Map<string, Indexed>;
  folders: Map<string, string>; collections: VaultCollection[];
  /** The login's own user id (sync profile.id): Vaultwarden >= 1.34 wants it as `encryptedFor` on every cipher write. */
  userId: string;
}

/** What add/set may write. Absent = unchanged (set) / empty (add). Values are plain text; they are encrypted here. */
export interface VaultWrite {
  name?: string; username?: string; password?: string; uri?: string; notes?: string; folder?: string;
}
/** The marker every item casa-vault creates carries (a text custom field), so a human can see where it came from. */
export const MARKER_FIELD = 'casa-vault';

const DEVICE_TYPE = 25; // Linux CLI

/** A stable device id per account, so Vaultwarden sees one device, not a new one per unlock. */
function deviceId(email: string): string {
  const h = createHash('sha256').update(`casa-vault:${email.toLowerCase()}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const wipe = (k: SymKey | null | undefined) => { if (k) { k.enc.fill(0); k.mac?.fill(0); } };

export class Vault {
  private st: Unlocked | null = null;
  private pending: Promise<Unlocked> | null = null;
  private last = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastError: { at: number; reason: string } | null = null;
  readonly idleMs: number; readonly syncMaxAgeMs: number;
  private f: typeof fetch; private now: () => number;

  constructor(private o: VaultOptions) {
    this.idleMs = o.idleMs ?? 10 * 60_000;
    this.syncMaxAgeMs = o.syncMaxAgeMs ?? 60_000;
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
  }

  /** For the status route and tests: never a secret. */
  status(): { configured: boolean; problem: string | null; unlocked: boolean; items: number | null; synced_at: number | null; idle_lock_seconds: number; last_error: { at: number; reason: string } | null } {
    const c = this.o.readConfig();
    return { configured: !!c.config, problem: c.problem, unlocked: !!this.st, items: this.st ? this.st.items.size : null, synced_at: this.st?.syncedAt ?? null, idle_lock_seconds: Math.round(this.idleMs / 1000), last_error: this.lastError };
  }

  /** Drop every key and the decrypted index. */
  lock(): void {
    const s = this.st;
    this.st = null;
    if (!s) return;
    s.mk.fill(0); wipe(s.userKey);
    for (const k of s.orgKeys.values()) wipe(k);
    for (const i of s.items.values()) wipe(i.key);
    s.items.clear(); s.orgKeys.clear(); s.token = '';
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.o.log?.('vault: locked');
  }

  close(): void { this.lock(); }

  private armIdle(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { if (this.st && this.now() - this.last >= this.idleMs) this.lock(); }, Math.min(30_000, Math.max(1000, Math.floor(this.idleMs / 4))));
    this.timer.unref?.();
  }

  private async req(url: string, init: RequestInit, what: string): Promise<unknown> {
    let r: Response;
    try {
      r = await this.f(url, { ...init, signal: AbortSignal.timeout(this.o.timeoutMs ?? 20_000) });
    } catch (e) {
      const m = (e as Error)?.name === 'TimeoutError' ? `no answer within ${Math.round((this.o.timeoutMs ?? 20_000) / 1000)} s` : String((e as Error)?.message ?? e);
      throw new VaultError(502, 'unreachable', `the vault (${new URL(url).host}) is unreachable during ${what}: ${m}`);
    }
    const text = await r.text().catch(() => '');
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!r.ok) {
      // Bitwarden's error shapes: {error, error_description}, {message}, {ErrorModel:{Message}}. Never echo the request.
      const b = camel(body) as Record<string, unknown> | null;
      const msg = upstreamMessage(b, body === null ? text : '');
      if (what === 'login' && (b?.twoFactorProviders || b?.twoFactorProviders2)) {
        throw new VaultError(502, 'two_factor', 'the vault asks for two-step login; give the server an API key (client_id/client_secret, docs/vault.md) instead of the password grant');
      }
      if (what === 'login' && /new device|device verification/i.test(`${msg} ${String(b?.error ?? '')}`)) {
        throw new VaultError(502, 'new_device', 'the vault wants to verify a new device (it e-mails a code), which the server cannot answer; give the server an API key (client_id/client_secret, docs/vault.md) instead of the password grant');
      }
      throw new VaultError(502, what === 'login' ? 'login_refused' : 'vault_error', `the vault answered ${r.status} during ${what}${msg ? `: ${msg}` : ''}`);
    }
    if (body === null) throw new VaultError(502, 'vault_error', `the vault sent an unreadable reply during ${what}`);
    return camel(body);
  }

  private async login(cfg: VaultConfig, mk: Buffer | null): Promise<{ token: string; expires: number; mk: Buffer }> {
    const base = cfg.server;
    let pre: Record<string, unknown>;
    try {
      pre = await this.req(`${base}/identity/accounts/prelogin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: cfg.email }) }, 'prelogin') as Record<string, unknown>;
    } catch (e) {
      if (!(e instanceof VaultError) || e.code !== 'vault_error') throw e;
      pre = await this.req(`${base}/api/accounts/prelogin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: cfg.email }) }, 'prelogin') as Record<string, unknown>;
    }
    const key = mk ?? await masterKey(cfg.password, cfg.email, { kdf: Number(pre.kdf ?? 0), iterations: Number(pre.kdfIterations), memory: pre.kdfMemory as number | null, parallelism: pre.kdfParallelism as number | null });
    // Bitwarden clients: the password grant asks for 'api offline_access'; the API-key grant for 'api' only. Vaultwarden refuses the other combination with 400 "Scope (api) not supported".
    const form = new URLSearchParams({ scope: cfg.client_id ? 'api' : 'api offline_access', deviceType: String(DEVICE_TYPE), deviceIdentifier: deviceId(cfg.email), deviceName: 'casa-vault' });
    if (cfg.client_id) {
      form.set('grant_type', 'client_credentials'); form.set('client_id', cfg.client_id); form.set('client_secret', cfg.client_secret ?? '');
    } else {
      form.set('grant_type', 'password'); form.set('client_id', 'web'); form.set('username', cfg.email);
      form.set('password', await masterPasswordHash(key, cfg.password));
    }
    const t = await this.req(`${base}/identity/connect/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'device-type': String(DEVICE_TYPE), 'auth-email': Buffer.from(cfg.email).toString('base64url') }, body: form.toString() }, 'login') as Record<string, unknown>;
    const token = typeof t.access_token === 'string' ? t.access_token : '';
    if (!token) throw new VaultError(502, 'login_refused', 'the vault accepted the login but sent no access token');
    return { token, expires: this.now() + Math.max(60, Number(t.expires_in ?? 3600) - 60) * 1000, mk: key };
  }

  private async sync(s: Pick<Unlocked, 'token' | 'cfg'>): Promise<Record<string, unknown>> {
    return await this.req(`${s.cfg.server}/api/sync?excludeDomains=true`, { headers: { authorization: `Bearer ${s.token}`, accept: 'application/json' } }, 'sync') as Record<string, unknown>;
  }

  /** Build the unlocked state from a sync reply: keys, then the index. */
  private build(cfg: VaultConfig, mk: Buffer, token: string, tokenExpires: number, data: Record<string, unknown>, prev: Unlocked | null): Unlocked {
    const profile = (data.profile ?? {}) as { id?: string; key?: string; privateKey?: string; organizations?: { id: string; key?: string }[] };
    let userKey = prev?.userKey ?? null;
    if (!userKey) {
      if (!profile.key) throw new VaultError(502, 'vault_error', 'the vault sent no account key');
      try { userKey = keyOf(decryptSym(profile.key, stretch(mk))); } catch (e) {
        if (e instanceof VaultError && e.code === 'bad_mac') throw new VaultError(502, 'unlock_failed', 'the vault could not be unlocked: the master password in the server\'s vault config is wrong');
        throw e;
      }
    }
    const orgKeys = new Map<string, SymKey>();
    const orgs = profile.organizations ?? [];
    if (orgs.some((o) => o.key)) {
      if (!profile.privateKey) throw new VaultError(502, 'vault_error', 'the account belongs to organisations but the vault sent no private key');
      const der = decryptSym(profile.privateKey, userKey);
      for (const o of orgs) if (o.key) orgKeys.set(o.id, keyOf(decryptRsa(o.key, der)));
      der.fill(0);
    }
    if (prev) {
      // The old copy's per-item and organisation keys go; the account key is reused.
      const shared = new Set<SymKey>([prev.userKey, ...prev.orgKeys.values()]);
      for (const i of prev.items.values()) if (!shared.has(i.key)) wipe(i.key);
      for (const k of prev.orgKeys.values()) wipe(k);
    }
    const str = (enc: string | null | undefined, k: SymKey) => (enc ? decryptSym(enc, k).toString('utf8') : null);
    const folders = new Map<string, string>();
    for (const f of (data.folders ?? []) as { id: string; name?: string }[]) {
      try { const n = str(f.name, userKey); if (n) folders.set(f.id, n); } catch { /* an unreadable folder name is just not shown */ }
    }
    const items = new Map<string, Indexed>();
    let bad = 0;
    for (const c of (data.ciphers ?? []) as RawCipher[]) {
      if (c.deletedDate) continue;
      try {
        const outer = c.organizationId ? orgKeys.get(c.organizationId) : userKey;
        if (!outer) { bad++; continue; }
        const key = c.key ? keyOf(decryptSym(c.key, outer)) : outer;
        const name = str(c.name, key) ?? '';
        const username = c.type === 1 ? str(c.login?.username, key) : null;
        const uris = c.type === 1 ? (c.login?.uris ?? []).map((u) => str(u.uri, key)).filter((u): u is string => !!u) : [];
        items.set(c.id, { raw: c, key, uris, hit: { id: c.id, name, type: TYPE_NAMES[c.type] ?? String(c.type), username, folder: c.folderId ? folders.get(c.folderId) ?? null : null } });
      } catch { bad++; }
    }
    if (bad) this.o.log?.(`vault: ${bad} item(s) could not be decrypted and are left out`);
    const collections: VaultCollection[] = [];
    for (const c of (data.collections ?? []) as { id: string; organizationId: string; name?: string; readOnly?: boolean }[]) {
      const k = orgKeys.get(c.organizationId);
      let name = '';
      try { name = k && c.name ? decryptSym(c.name, k).toString('utf8') : ''; } catch { /* unreadable name: id only */ }
      collections.push({ id: c.id, organizationId: c.organizationId, name, readOnly: !!c.readOnly });
    }
    return { cfg, mk, userKey, orgKeys, token, tokenExpires, syncedAt: this.now(), items, folders, collections, userId: typeof profile.id === 'string' ? profile.id : '' };
  }

  /** Unlocked and fresh (synced within syncMaxAgeMs), or a VaultError with the reason. */
  private async ready(): Promise<Unlocked> {
    // Idle past the limit: locked now, even if the timer has not fired yet.
    if (this.st && !this.pending && this.now() - this.last >= this.idleMs) this.lock();
    this.last = this.now();
    const s = this.st;
    if (s && this.now() - s.syncedAt < this.syncMaxAgeMs) return s;
    if (!this.pending) {
      this.pending = (async () => {
        try {
          const out = s ? await this.refresh(s) : await this.unlock();
          this.st = out; this.lastError = null; this.armIdle();
          return out;
        } catch (e) {
          const err = e instanceof VaultError ? e : new VaultError(502, 'vault_error', `vault failure: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
          this.lastError = { at: this.now(), reason: err.message };
          // A failed refresh does not keep serving the old copy: fail visibly.
          if (s) this.lock();
          throw err;
        } finally { this.pending = null; }
      })();
    }
    return this.pending;
  }

  private async unlock(): Promise<Unlocked> {
    const { config, problem } = this.o.readConfig();
    if (!config) throw new VaultError(503, 'not_configured', problem ?? 'the vault is not configured on this server; see docs/vault.md');
    const l = await this.login(config, null);
    const data = await this.sync({ cfg: config, token: l.token });
    try { return this.build(config, l.mk, l.token, l.expires, data, null); } catch (e) { l.mk.fill(0); throw e; }
  }

  private async refresh(s: Unlocked): Promise<Unlocked> {
    let token = s.token; let expires = s.tokenExpires;
    if (this.now() >= expires) { const l = await this.login(s.cfg, s.mk); token = l.token; expires = l.expires; }
    let data: Record<string, unknown>;
    try { data = await this.sync({ cfg: s.cfg, token }); } catch (e) {
      if (!(e instanceof VaultError) || !/ 401 /.test(e.message)) throw e;
      const l = await this.login(s.cfg, s.mk); token = l.token; expires = l.expires;
      data = await this.sync({ cfg: s.cfg, token });
    }
    return this.build(s.cfg, s.mk, token, expires, data, s);
  }

  /** Items whose name, username, URI or folder contains every word of `q` (case-insensitive), names first. */
  async search(q: string, limit = 50): Promise<{ items: VaultHit[]; total: number }> {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) throw new VaultError(400, 'invalid', 'give something to search for');
    const s = await this.ready();
    const hits: { h: VaultHit; rank: number }[] = [];
    for (const i of s.items.values()) {
      const name = i.hit.name.toLowerCase();
      const hay = [name, i.hit.username ?? '', i.hit.folder ?? '', ...i.uris].join('\n').toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      hits.push({ h: i.hit, rank: name === q.toLowerCase().trim() ? 0 : words.every((w) => name.includes(w)) ? 1 : 2 });
    }
    hits.sort((a, b) => a.rank - b.rank || a.h.name.localeCompare(b.h.name));
    return { items: hits.slice(0, limit).map((x) => x.h), total: hits.length };
  }

  /** One item by exact id, or by exact name (case-insensitive) when that name is unique. */
  private find(s: Unlocked, ref: string): Indexed {
    const r = ref.trim();
    if (!r) throw new VaultError(400, 'invalid', 'give an item name or id');
    const byId = s.items.get(r) ?? s.items.get(r.toLowerCase());
    if (byId) return byId;
    const named = [...s.items.values()].filter((i) => i.hit.name.toLowerCase() === r.toLowerCase());
    if (named.length === 1) return named[0]!;
    const list = (xs: Indexed[]) => xs.slice(0, 10).map((i) => `${i.hit.id} ${JSON.stringify(i.hit.name)}${i.hit.username ? ` (${i.hit.username})` : ''}`).join('; ');
    if (named.length > 1) throw Object.assign(new VaultError(409, 'ambiguous', `${named.length} items are named ${JSON.stringify(r)}; use the id: ${list(named)}`), { matches: named.slice(0, 10).map((i) => i.hit) });
    const near = [...s.items.values()].filter((i) => i.hit.name.toLowerCase().includes(r.toLowerCase()));
    throw Object.assign(new VaultError(404, 'not_found', `no item named or with id ${JSON.stringify(r)}${near.length ? `; did you mean: ${list(near)}` : ''}`), { matches: near.slice(0, 10).map((i) => i.hit) });
  }

  private fieldNames(i: Indexed): string[] {
    const c = i.raw; const out: string[] = [];
    for (const [k, get] of Object.entries(BUILTIN)) if (get(c)) out.push(k);
    if (i.uris.length) out.push('uri', 'uris');
    for (const f of c.fields ?? []) {
      try { const n = f.name ? decryptSym(f.name, i.key).toString('utf8') : ''; if (n) out.push(n); } catch { /* unreadable name: skipped */ }
    }
    return out;
  }

  /** The item's description: no secret values. */
  async info(ref: string): Promise<VaultItemInfo> {
    const s = await this.ready();
    const i = this.find(s, ref);
    return { ...i.hit, uris: i.uris, organization: !!i.raw.organizationId, revision_date: i.raw.revisionDate ?? null, fields: this.fieldNames(i) };
  }

  /** One field's value, decrypted now. `totp` is the CURRENT code; `uri` the first URI, `uris` all of them (one per line). */
  async field(ref: string, field: string): Promise<{ item: VaultHit; field: string; value: string }> {
    const s = await this.ready();
    const i = this.find(s, ref);
    const f = field.trim();
    if (!f) throw new VaultError(400, 'invalid', 'give a field name');
    const dec = (enc: string | null | undefined) => (enc ? decryptSym(enc, i.key).toString('utf8') : null);
    const fl = f.toLowerCase().replace(/-/g, '_');
    let value: string | null = null; let found = false;
    if (fl === 'name') { value = i.hit.name; found = true; }
    else if (fl === 'uri' || fl === 'url') { value = i.uris[0] ?? null; found = true; }
    else if (fl === 'uris' || fl === 'urls') { value = i.uris.length ? i.uris.join('\n') : null; found = true; }
    else if (fl === 'totp') { const t = dec(i.raw.login?.totp); value = t ? totpNow(t, this.now()) : null; found = true; }
    else if (fl === 'note') { value = dec(i.raw.notes); found = true; }
    else if (BUILTIN[fl]) { value = dec(BUILTIN[fl]!(i.raw)); found = true; }
    if (!found) {
      // A custom field: exact name first, then a unique case-insensitive match.
      const custom = (i.raw.fields ?? []).map((x) => ({ x, name: dec(x.name) ?? '' }));
      let m = custom.filter((c) => c.name === f);
      if (!m.length) m = custom.filter((c) => c.name.toLowerCase() === f.toLowerCase());
      if (m.length > 1) throw new VaultError(409, 'ambiguous', `${m.length} custom fields on ${JSON.stringify(i.hit.name)} are named ${JSON.stringify(f)}`);
      const c = m[0];
      if (!c) throw new VaultError(404, 'no_field', `${JSON.stringify(i.hit.name)} has no field ${JSON.stringify(f)}; it has: ${this.fieldNames(i).join(', ') || 'none'}`);
      if (c.x.type === 3 && c.x.linkedId != null) { const to = LINKED[c.x.linkedId]; value = to && BUILTIN[to] ? dec(BUILTIN[to]!(i.raw)) : null; }
      else value = dec(c.x.value);
      found = true;
    }
    if (value === null || value === '') throw new VaultError(404, 'empty_field', `${JSON.stringify(i.hit.name)} has no ${f} set; it has: ${this.fieldNames(i).join(', ') || 'none'}`);
    return { item: i.hit, field: f, value };
  }

  // ------------------------------------------------------------- writing ---
  // Only the writer instance (writable: true, secrets/vault-write.json). The
  // values are encrypted HERE, with the target's key, like a Bitwarden client;
  // nothing plain ever goes to Vaultwarden. Nothing here deletes.

  /** Forget the copy's age: the next call re-syncs (so a lookup right after a write sees it). */
  invalidate(): void { if (this.st) this.st.syncedAt = this.now() - this.syncMaxAgeMs - 1; }

  private assertWritable(): void {
    if (!this.o.writable) throw new VaultError(403, 'read_only', 'this vault login is read-only; writing uses secrets/vault-write.json (docs/vault.md)');
  }

  /** Unlocked and synced just now: a write decides on the vault's current state, never a minute-old copy. */
  private async fresh(): Promise<Unlocked> { this.invalidate(); return this.ready(); }

  /** One authenticated JSON request that writes; logs in again once on a 401. */
  private async write(s: Unlocked, method: 'POST' | 'PUT', path: string, body: unknown, what: string): Promise<Record<string, unknown>> {
    const send = (token: string) => this.req(`${s.cfg.server}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }, what) as Promise<Record<string, unknown>>;
    if (this.now() >= s.tokenExpires) { const l = await this.login(s.cfg, s.mk); s.token = l.token; s.tokenExpires = l.expires; }
    try { return await send(s.token); } catch (e) {
      if (!(e instanceof VaultError) || !/ 401 /.test(e.message)) throw e;
      const l = await this.login(s.cfg, s.mk); s.token = l.token; s.tokenExpires = l.expires;
      return await send(s.token);
    }
  }

  /**
   * The user id a written cipher is "encrypted for". Vaultwarden (>= 1.34, web
   * 2025.6) refuses a cipher without it (422 "missing field encryptedFor") and
   * one naming another user ("Invalid user cipher"); Bitwarden clients send the
   * active user's id for org items too.
   */
  private encryptedFor(s: Unlocked): string {
    if (!s.userId) throw new VaultError(502, 'vault_error', 'the vault\'s sync sent no profile id, which a write must name (encryptedFor)');
    return s.userId;
  }

  /** Where a new item goes: the configured collection, the one editable collection, or "personal". Otherwise an error listing the choices. */
  private target(s: Unlocked): { organizationId: string | null; collectionId: string | null; key: SymKey; where: string } {
    const want = s.cfg.collection_id;
    if (want === 'personal') return { organizationId: null, collectionId: null, key: s.userKey, where: 'the casa-vault login\'s personal vault' };
    const list = (xs: VaultCollection[]) => xs.map((c) => `${c.id} ${JSON.stringify(c.name)}${c.readOnly ? ' (view only)' : ''}`).join('; ') || 'none';
    let c: VaultCollection | undefined;
    if (want) {
      c = s.collections.find((x) => x.id === want);
      if (!c) throw new VaultError(503, 'bad_collection', `collection_id ${want} in the write config is not a collection this login belongs to; it has: ${list(s.collections)}`);
      if (c.readOnly) throw new VaultError(503, 'bad_collection', `this login may only view collection ${JSON.stringify(c.name)} (${c.id}); give it "Can edit" there (docs/vault.md)`);
    } else {
      const editable = s.collections.filter((x) => !x.readOnly);
      if (editable.length !== 1) {
        throw new VaultError(503, 'no_collection', editable.length
          ? `this login may edit ${editable.length} collections; set collection_id in the write config to one of: ${list(editable)}`
          : `this login may not edit any collection (it has: ${list(s.collections)}); give it "Can edit" on one, or set collection_id to "personal" (docs/vault.md)`);
      }
      c = editable[0]!;
    }
    const key = s.orgKeys.get(c.organizationId);
    if (!key) throw new VaultError(502, 'bad_key', `no key for the organisation of collection ${c.id}`);
    return { organizationId: c.organizationId, collectionId: c.id, key, where: `collection ${JSON.stringify(c.name || c.id)}` };
  }

  /** A folder's id by name (case-insensitive), created when missing. Folders belong to the login, not the organisation. */
  private async folderId(s: Unlocked, name: string): Promise<string> {
    const n = name.trim();
    for (const [id, fname] of s.folders) if (fname.toLowerCase() === n.toLowerCase()) return id;
    const r = await this.write(s, 'POST', '/api/folders', { name: encryptSym(n, s.userKey) }, 'folder create');
    const id = typeof r.id === 'string' ? r.id : '';
    if (!id) throw new VaultError(502, 'vault_error', 'the vault created the folder but sent no id');
    s.folders.set(id, n);
    return id;
  }

  /** No second item with this name: a name must stay usable with `casa-vault get <name>`, and a human item is never shadowed. */
  private noDuplicate(s: Unlocked, name: string, except?: string): void {
    const same = [...s.items.values()].filter((i) => i.hit.id !== except && i.hit.name.toLowerCase() === name.toLowerCase());
    if (same.length) {
      throw Object.assign(new VaultError(409, 'exists', `an item named ${JSON.stringify(name)} already exists (${same.slice(0, 5).map((i) => i.hit.id).join(', ')}); choose another name, or \`casa-vault set <id>\` if casa-vault created it`), { matches: same.slice(0, 10).map((i) => i.hit) });
    }
  }

  /** Create a login item. `marker` is the text of its casa-vault field (who and when; never a secret). */
  async create(w: VaultWrite, marker: string): Promise<{ id: string; name: string; where: string; folder: string | null }> {
    this.assertWritable();
    const name = (w.name ?? '').trim();
    if (!name) throw new VaultError(400, 'invalid', 'a name is required');
    const s = await this.fresh();
    this.noDuplicate(s, name);
    const t = this.target(s);
    const e = (v: string | undefined) => (v ? encryptSym(v, t.key) : null);
    const folderId = w.folder?.trim() ? await this.folderId(s, w.folder) : null;
    const cipher = {
      type: 1, organizationId: t.organizationId, folderId, encryptedFor: this.encryptedFor(s), name: e(name), notes: e(w.notes), favorite: false, reprompt: 0,
      login: { username: e(w.username), password: e(w.password), totp: null, uris: w.uri ? [{ uri: e(w.uri), match: null }] : [], passwordRevisionDate: null },
      fields: [{ type: 0, name: e(MARKER_FIELD), value: e(marker), linkedId: null }],
    };
    const r = t.organizationId
      ? await this.write(s, 'POST', '/api/ciphers/create', { cipher, collectionIds: [t.collectionId] }, 'create')
      : await this.write(s, 'POST', '/api/ciphers', cipher, 'create');
    const id = typeof r.id === 'string' ? r.id : '';
    if (!id) throw new VaultError(502, 'vault_error', 'the vault accepted the item but sent no id');
    this.invalidate();
    return { id, name, where: t.where, folder: w.folder?.trim() || null };
  }

  /**
   * Change some fields of a login item that `owned(id)` says casa-vault
   * created; anything else is refused before a byte is sent. Fields not given
   * stay exactly as they are (their encrypted form is sent back unchanged).
   * A replaced password goes into the item's password history, as clients do.
   */
  async update(ref: string, w: VaultWrite, owned: (id: string) => boolean): Promise<{ id: string; name: string; changed: string[] }> {
    this.assertWritable();
    const s = await this.fresh();
    const i = this.find(s, ref);
    if (!owned(i.hit.id)) throw new VaultError(403, 'not_owned', `${JSON.stringify(i.hit.name)} (${i.hit.id}) was not created by casa-vault; casa-vault changes only items it created`);
    const c = i.raw;
    if (c.type !== 1) throw new VaultError(409, 'invalid', `${JSON.stringify(i.hit.name)} is not a login item`);
    const e = (v: string) => (v ? encryptSym(v, i.key) : null);
    const iso = new Date(this.now()).toISOString();
    const changed: string[] = [];
    let name = c.name ?? null; let newName = i.hit.name;
    if (w.name !== undefined) {
      newName = w.name.trim();
      if (!newName) throw new VaultError(400, 'invalid', 'a name cannot be empty');
      this.noDuplicate(s, newName, i.hit.id);
      name = e(newName); changed.push('name');
    }
    const login: Record<string, unknown> = { ...(c.login ?? {}) };
    let history = [...(c.passwordHistory ?? [])];
    if (w.username !== undefined) { login.username = e(w.username); changed.push('username'); }
    if (w.password !== undefined) {
      if (c.login?.password) history = [{ password: c.login.password, lastUsedDate: iso }, ...history].slice(0, 5);
      login.password = e(w.password); login.passwordRevisionDate = iso; changed.push('password');
    }
    if (w.uri !== undefined) { login.uris = w.uri ? [{ uri: e(w.uri), match: null }] : []; changed.push('uri'); }
    let notes = c.notes ?? null;
    if (w.notes !== undefined) { notes = e(w.notes); changed.push('notes'); }
    let folderId = c.folderId ?? null;
    if (w.folder !== undefined) { folderId = w.folder.trim() ? await this.folderId(s, w.folder) : null; changed.push('folder'); }
    if (!changed.length) throw new VaultError(400, 'invalid', 'nothing to change: give at least one of name, username, password, uri, notes, folder');
    const body = {
      type: c.type, organizationId: c.organizationId ?? null, folderId, encryptedFor: this.encryptedFor(s), name, notes, favorite: c.favorite ?? false, reprompt: c.reprompt ?? 0,
      key: c.key ?? null, login, fields: c.fields ?? [], passwordHistory: history, lastKnownRevisionDate: c.revisionDate ?? null,
    };
    await this.write(s, 'PUT', `/api/ciphers/${encodeURIComponent(i.hit.id)}`, body, 'update');
    this.invalidate();
    return { id: i.hit.id, name: newName, changed };
  }
}
