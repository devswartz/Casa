/*
 * casa's side of the image & 3D harness (docs/image-3d-harness.md §1, §9, §10).
 *
 * harnessd runs on one runner machine (CASA_HARNESS_RUNNER, default homepc)
 * on 127.0.0.1:8189 with a local token. casa never reaches it over the LAN:
 * every call goes through that machine's runner link (op `harness`, feature
 * harness1, runner/src/harness.mjs), which allows only the daemon's /v1 calls
 * listed there.
 *
 * casa keeps NO job state: job records (owner, project, saved_by, Library
 * results) live in harnessd. casa stamps ownership on submit, checks it on
 * every call by reading the record, relays files in 8 MB link chunks (never
 * staged on CT117's disk), and saves finals to the Library when it sees a job
 * done (on any read, and from a light in-memory watcher started on submit),
 * writing each result back to the daemon (POST /v1/jobs/<id>/library) so it
 * is never saved twice. The only memory here is a cache: capabilities (60 s),
 * the last state seen per job (for harness_offline), and which runner staged
 * which upload.
 *
 * Also the GPU lease for casa's image generator (§3.3, src/imagegen.ts):
 * `lease.acquire/renew/release`. Each answers null when the harness cannot be
 * asked (asleep, old runner, daemon down or absent), and says why in the log:
 * imagegen then goes ahead exactly as before.
 */
import type { GpuLease } from './machine-lock.js';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { LIMITS, type Library } from './library.js';
import type { ImageHub } from './imagegen.js';

export const DEFAULT_RUNNER = 'homepc';
/** The daemon API version this casa speaks (capabilities.api, health.api). */
export const HARNESS_API = 1;
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** casa's part size for agent uploads/downloads; each part is relayed as <= 8 MB link chunks. */
export const PART_BYTES = 32 * 1024 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** This wait happens inside the agent's HTTP request, so it stays short; wake_pc (no request held open) waits 5 min. */
export const WAKE_WAIT_MS = 90_000;
export const CAPS_TTL_MS = 60_000;
export const DEFAULT_PROJECT = 'Image-3D harness';
export const JOB_RE = /^hj_[0-9]{8}_[0-9]{6}_[0-9a-f]{6}$/;
export const UPLOAD_RE = /^up_[0-9a-f]{4,32}$/;
export const ASSET_RE = /^as_[a-z0-9_-]{3,120}$/;
const NAME_RE = /^[A-Za-z0-9_.-]{1,120}$/;
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'interrupted']);

export class HarnessError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

/** Who is asking, as casa stamps it on the daemon's records. */
export interface Who { owner: string; saved_by: string; runner: string | null }

export interface HarnessDeps {
  hub: ImageHub; library: Library; publicBase: string;
  runner?: string;
  now?: () => number; sleep?: (ms: number) => Promise<void>;
  wakeWaitMs?: number; watchMs?: number;
  log?: (m: string) => void;
}

export interface LeaseView { holder: string; granted: boolean; position: number | null; holder_ahead: string | null; expires_in_s?: number | null }

const bad = (m: string) => new HarnessError(400, 'invalid', m);
export const relpathOk = (p: unknown): p is string => {
  if (typeof p !== 'string' || !p || p.length > 400 || /[\u0000-\u001f]/.test(p)) return false;
  if (p.startsWith('/') || p.startsWith('\\') || p.includes(':')) return false;
  return !p.split(/[\\/]/).some((s) => s === '..');
};
const str = (v: unknown, what: string, max: number): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw bad(`${what} must be text`);
  if (v.length > max) throw bad(`${what} is ${v.length} characters; at most ${max}`);
  return v;
};
const bool = (v: unknown, what: string): boolean | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw bad(`${what} must be true or false`);
  return v;
};
const int = (v: unknown, what: string, lo: number, hi: number): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw bad(`${what} must be a whole number from ${lo} to ${hi}`);
  return v;
};
const obj = (v: unknown, what: string): Record<string, unknown> | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw bad(`${what} must be an object`);
  return v as Record<string, unknown>;
};
const jobId = (v: unknown, what = 'id'): string => {
  if (typeof v !== 'string' || !JOB_RE.test(v)) throw bad(`${what} must be a harness job id (hj_yyyymmdd_hhmmss_xxxxxx)`);
  return v;
};
const saveOf = (v: unknown): unknown => {
  if (v === undefined || v === null) return undefined;
  if (v === 'finals' || v === 'none') return v;
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string' && x.length <= 200)) return v;
  throw bad('save must be "finals", "none" or a list of output names');
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'output';
const mb = (n: number) => `${Math.round((n / 1048576) * 10) / 10} MB`;

export class Harness {
  readonly runner: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private caps: { at: number; value: Record<string, unknown> } | null = null;
  /** The last state casa saw per job (a cache for harness_offline, bounded). */
  private readonly lastState = new Map<string, string>();
  /** Uploads staged through casa: id -> runner (an upload is for one runner's jobs only). */
  private readonly uploads = new Map<string, { runner: string | null; at: number }>();
  /** Library saves in flight per job, so two readers never save twice. */
  private readonly saving = new Map<string, Promise<void>>();
  private readonly watching = new Set<string>();
  private closed = false;

  constructor(private readonly d: HarnessDeps) {
    this.runner = d.runner || DEFAULT_RUNNER;
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Stop the background watchers (casa shutting down; tests). */
  close(): void { this.closed = true; }

  label(): string { return this.d.hub.machine?.(this.runner) ?? this.runner; }

  // ------------------------------------------------------------ link ---
  /** Is the machine there and new enough? Throws the visible error. */
  private ready(): void {
    if (!this.d.hub.online(this.runner)) throw new HarnessError(503, 'harness_offline', `${this.label()} is asleep or offline: nothing was queued. Ask again with wake: true to wake it.`);
    if (!this.d.hub.features(this.runner).includes('harness1')) throw new HarnessError(409, 'runner_needs_update', `${this.label()}'s casa runner predates the harness (no feature harness1); update it first (Claude page -> Runners -> Update)`);
  }

  /**
   * One daemon call through the link. Resolves the daemon's JSON for 2xx;
   * throws HarnessError with the daemon's own {error, reason} otherwise, or
   * harness_down / harness_offline when nothing answered.
   */
  async call<T = any>(method: string, path: string, json?: unknown, extra: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    this.ready();
    let r: { status: number; json: any };
    try {
      r = await this.d.hub.request(this.runner, 'harness', { method, path, ...(json === undefined ? {} : { json }), timeout_ms: Math.max(1000, timeoutMs - 5000), ...extra }, timeoutMs);
    } catch (e) {
      const why = String((e as Error)?.message ?? e).slice(0, 400);
      if (!this.d.hub.online(this.runner)) throw new HarnessError(503, 'harness_offline', `${this.label()} went offline (asleep?) during the call: ${why}`);
      throw new HarnessError(503, 'harness_down', `the harness on ${this.label()} is not answering: ${why}`);
    }
    if (r && r.status >= 200 && r.status < 300) return r.json as T;
    const b = r?.json ?? {};
    if (r?.status === 401) throw new HarnessError(503, 'harness_down', `harnessd on ${this.label()} refused the runner's token (${b.reason ?? 'HTTP 401'}); restart the casa-harness task`);
    throw new HarnessError(r?.status || 502, typeof b.error === 'string' ? b.error : 'invalid', typeof b.reason === 'string' ? b.reason : `harnessd answered HTTP ${r?.status}`);
  }

  /** Online (waking it first if asked) and the daemon answering with the API casa speaks. */
  private async up(wake: boolean, by: string): Promise<void> {
    if (!this.d.hub.online(this.runner)) {
      if (!wake || !this.d.hub.wakeRunner) this.ready();
      await this.d.hub.wakeRunner!(this.runner, `${by} (harness)`).catch((e) => { throw new HarnessError(503, 'wake_failed', `could not wake ${this.label()}: ${String((e as Error).message)}`); });
      const wait = this.d.wakeWaitMs ?? WAKE_WAIT_MS;
      let until = this.now() + wait;
      while (!this.d.hub.online(this.runner)) {
        if (this.now() > until) throw new HarnessError(503, 'wake_failed', `${this.label()} did not come online within ${Math.round(wait / 1000)} s; nothing was queued. Wake it first with wake_pc (it waits up to 5 min and says why if it cannot)`);
        await this.sleep(2000);
      }
      // harnessd starts at logon with its task: give it the same again.
      until = this.now() + wait;
      for (;;) {
        try { await this.health(); break; } catch (e) {
          if (e instanceof HarnessError && e.code === 'harness_down' && this.now() < until) { await this.sleep(3000); continue; }
          throw e;
        }
      }
      return;
    }
    await this.health();
  }

  async health(): Promise<Record<string, unknown>> {
    const h = await this.call<Record<string, unknown>>('GET', '/v1/health', undefined, {}, 30_000);
    this.checkApi(h?.api);
    return h;
  }

  private checkApi(api: unknown) {
    if (api !== undefined && api !== HARNESS_API) throw new HarnessError(409, 'harness_outdated', `harnessd on ${this.label()} speaks API ${String(api)}, casa speaks ${HARNESS_API}; update the runner (its checkout carries the daemon) or casa`);
  }

  // ---------------------------------------------------- capabilities ---
  async capabilities(refresh = false): Promise<Record<string, unknown>> {
    if (!refresh && this.caps && this.now() - this.caps.at < CAPS_TTL_MS && this.d.hub.online(this.runner)) return this.caps.value;
    const c = await this.call<Record<string, unknown>>('GET', `/v1/capabilities${refresh ? '?refresh=1' : ''}`, undefined, {}, 90_000);
    this.checkApi(c?.api);
    const value = { ...c, online: true, machine: this.label() };
    this.caps = { at: this.now(), value };
    return value;
  }

  /** For Devon's status: never throws; says what is wrong. */
  async status(): Promise<Record<string, unknown>> {
    const base = { runner: this.runner, machine: this.label() };
    if (!this.d.hub.online(this.runner)) return { ...base, online: false, up: false, error: `${this.label()} is asleep or offline` };
    try {
      const [h, lock] = [await this.health(), await this.call('GET', '/v1/lock')];
      return { ...base, online: true, up: true, health: h, lock, error: null };
    } catch (e) { return { ...base, online: true, up: false, error: (e as Error).message }; }
  }

  // ------------------------------------------------------------ jobs ---
  private seen(j: any): any {
    if (j?.id && typeof j.state === 'string') {
      this.lastState.set(j.id, j.state);
      if (this.lastState.size > 500) this.lastState.delete(this.lastState.keys().next().value!);
    }
    return j;
  }

  /** A job the caller may see (owner prefix runner:<r>/, or anything for Devon). Unknown and foreign are the same 404. */
  async job(id: unknown, who: Who | null): Promise<any> {
    const jid = jobId(id);
    let j: any;
    try { j = await this.call('GET', `/v1/jobs/${jid}`); } catch (e) {
      if (e instanceof HarnessError && e.code === 'harness_offline' || (e instanceof HarnessError && e.code === 'harness_down' && !this.d.hub.online(this.runner))) {
        throw new HarnessError(503, 'harness_offline', e.message, { last_state: this.lastState.get(jid) ?? null });
      }
      throw e;
    }
    if (who?.runner && !String(j?.owner ?? '').startsWith(`runner:${who.runner}/`)) throw new HarnessError(404, 'not_found', `no harness job ${jid} for this runner`);
    return this.seen(j);
  }

  /** The job plus casa's summaries (manifest, validation, previews), saving finals first if it is done. */
  async view(id: unknown, who: Who | null, action?: unknown): Promise<any> {
    let j = await this.job(id, who);
    if (action !== undefined && action !== null) {
      if (!['retry', 'finalize', 'pin'].includes(String(action))) throw bad('action must be retry, finalize or pin');
      j = this.seen(await this.call('POST', `/v1/jobs/${j.id}/${String(action)}`, {}));
      if (action !== 'pin') this.watch(j.id);
    }
    j = await this.autosave(j);
    return this.summarise(j);
  }

  private async summarise(j: any): Promise<any> {
    const outputs = Array.isArray(j.outputs) ? j.outputs.map((o: any) => (o?.library?.item_id ? { ...o, library: { ...o.library, link: `${this.d.publicBase || ''}/#library/${o.library.item_id}` } } : o)) : [];
    const out = { ...j, outputs, previews: Array.isArray(j.previews) ? j.previews : [], manifest: null as unknown, validation_summary: null as unknown };
    if (TERMINAL.has(j.state) || j.state === 'idle') {
      const m = await this.call<any>('GET', `/v1/jobs/${j.id}/manifest`).catch(() => null);
      if (m) out.manifest = { harness: m.harness ?? null, workflow: m.workflow ?? null, inputs: (m.inputs ?? []).map((i: any) => ({ name: i.name, sha256: i.sha256, bytes: i.bytes })),
        steps: (m.steps ?? []).map((s: any) => ({ n: s.n, name: s.name, engine: s.engine, op: s.op, seconds: s.seconds ?? s.metrics?.seconds ?? null, versions: s.versions ?? null })),
        outputs: (m.outputs ?? []).map((o: any) => ({ name: o.name, sha256: o.sha256 })) };
      if (typeof j.validation === 'string' && relpathOk(j.validation)) {
        const v = await this.readSmall(j.id, j.validation).catch(() => null);
        if (v) out.validation_summary = { profile: v.profile ?? null, pass: v.pass ?? null, failed_checks: (v.checks ?? []).filter((c: any) => c && c.pass === false).map((c: any) => String(c.id ?? c.name ?? '?')) };
      }
    }
    return out;
  }

  private async readSmall(id: string, rel: string): Promise<any> {
    const c = await this.call<any>('GET', `/v1/jobs/${id}/file?path=${encodeURIComponent(rel)}&offset=0&length=${1024 * 1024}`);
    return JSON.parse(Buffer.from(String(c.b64 ?? ''), 'base64').toString('utf8'));
  }

  /** The jobs this runner's sessions own (Devon: all). */
  async jobs(who: Who | null, b: Record<string, unknown>): Promise<any[]> {
    const state = str(b.state, 'state', 20);
    if (state && !/^[a-z_]+$/.test(state)) throw bad('state is not a job state');
    const limit = int(b.limit, 'limit', 1, 200) ?? 50;
    const qs = new URLSearchParams({ limit: '200', ...(state ? { state } : {}) });
    const all = await this.call<any[]>('GET', `/v1/jobs?${qs.toString()}`);
    const mine = (Array.isArray(all) ? all : []).filter((j) => !who?.runner || String(j?.owner ?? '').startsWith(`runner:${who.runner}/`));
    return mine.slice(0, limit).map((j) => this.seen(j));
  }

  async cancel(id: unknown, who: Who | null): Promise<any> {
    const j = await this.job(id, who);
    return this.seen(await this.call('POST', `/v1/jobs/${j.id}/cancel`, {}));
  }

  /** Inputs from the caller -> what the daemon takes ({upload} | {job, path} | {asset}); Library files are streamed up first. */
  private async inputs(v: unknown, who: Who): Promise<Record<string, unknown> | undefined> {
    const o = obj(v, 'inputs');
    if (!o) return undefined;
    const names = Object.keys(o);
    if (names.length > 32) throw bad('at most 32 inputs');
    const out: Record<string, unknown> = {};
    for (const name of names) {
      if (!NAME_RE.test(name)) throw bad(`input name "${name.slice(0, 60)}" must be letters, digits, _ . -`);
      const s = obj(o[name], `input ${name}`) ?? {};
      const keys = Object.keys(s).sort().join(',');
      if (keys === 'upload') {
        const u = String(s.upload);
        const known = this.uploads.get(u);
        if (!UPLOAD_RE.test(u) || !known) throw new HarnessError(404, 'not_found', `input ${name}: no upload ${u.slice(0, 40)} staged through casa (uploads expire after 15 min idle; a casa restart forgets them): stage it again`);
        if (known.runner !== who.runner) throw new HarnessError(403, 'forbidden', `input ${name}: upload ${u} was staged by another runner`);
        out[name] = { upload: u };
      } else if (keys === 'library_id' || keys === 'library_id,rev') {
        out[name] = { upload: await this.libraryUpload(name, s, who) };
      } else if (keys === 'job,path') {
        const jid = jobId(s.job, `input ${name}: job`);
        if (!relpathOk(s.path)) throw bad(`input ${name}: path must be relative to the job (no "..", drive letter or ":")`);
        const src = await this.call<any>('GET', `/v1/jobs/${jid}`).catch((e) => { if (e instanceof HarnessError && e.status === 404) throw new HarnessError(404, 'not_found', `input ${name}: no harness job ${jid}`); throw e; });
        if (who.runner && !String(src?.owner ?? '').startsWith(`runner:${who.runner}/`) && src?.owner !== 'admin') throw new HarnessError(403, 'forbidden', `input ${name}: job ${jid} belongs to another runner`);
        out[name] = { job: jid, path: s.path };
      } else if (keys === 'asset') {
        if (typeof s.asset !== 'string' || !ASSET_RE.test(s.asset)) throw bad(`input ${name}: asset must be an asset id (as_…)`);
        out[name] = { asset: s.asset };
      } else throw bad(`input ${name}: give {upload}, {library_id, rev?}, {job, path} or {asset}`);
    }
    return out;
  }

  /** A Library file -> a daemon upload, streamed from the blob in 8 MB chunks (nothing new on CT117's disk). */
  private async libraryUpload(name: string, s: Record<string, unknown>, who: Who): Promise<string> {
    const id = String(s.library_id ?? '');
    if (!/^[0-9a-f]{16}$/.test(id)) throw bad(`input ${name}: library_id must be an exact 16-hex Library id`);
    const lib = this.d.library;
    const det = lib.detail(id);
    const want = s.rev === undefined || s.rev === null ? null : String(s.rev);
    const rev = want === null ? lib.pickRev(id) : det.revs.find((r) => String(r.n) === want);
    if (!rev) throw new HarnessError(404, 'not_found', `input ${name}: Library item ${id} has no revision ${want}`);
    const fname = (rev.filename || `${name}.bin`).replace(/[^A-Za-z0-9_.-]/g, '_').slice(-120);
    const u = await this.call<{ upload: string }>('POST', '/v1/uploads', { name: fname, bytes: rev.size, owner: who.owner });
    const fh = await open(lib.blobPath(rev.sha256), 'r');
    const hash = createHash('sha256');
    try {
      const buf = Buffer.alloc(CHUNK_BYTES);
      for (let off = 0; off < rev.size;) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK_BYTES, rev.size - off), off);
        if (!bytesRead) throw new HarnessError(500, 'invalid', `Library file for ${id} is shorter than recorded`);
        const part = buf.subarray(0, bytesRead);
        hash.update(part);
        await this.putChunk(u.upload, off, part);
        off += bytesRead;
      }
    } finally { await fh.close(); }
    await this.call('POST', `/v1/uploads/${u.upload}/finish`, { sha256: hash.digest('hex') });
    return u.upload;
  }

  private async putChunk(upload: string, offset: number, part: Buffer): Promise<void> {
    const r = await this.call<{ received?: number; sha256?: string }>('PUT', `/v1/uploads/${upload}?offset=${offset}`, undefined, { body_b64: part.toString('base64') }, 120_000);
    const want = createHash('sha256').update(part).digest('hex');
    if (r?.sha256 && r.sha256 !== want) throw new HarnessError(409, 'checksum_mismatch', `upload ${upload}: the chunk at ${offset} arrived damaged on ${this.label()}; the transfer must restart`);
  }

  /** run (workflow | steps | reproduce, or append to an open job). */
  async run(b: Record<string, unknown>, who: Who, project?: string): Promise<any> {
    const allowed = new Set(['sid', 'workflow', 'version', 'params', 'steps', 'inputs', 'job', 'open', 'title', 'project', 'save', 'wake', 'wait_for_gpu_s', 'reproduce', 'allow_drift', 'on_oom']);
    const extra = Object.keys(b).filter((k) => !allowed.has(k));
    if (extra.length) throw bad(`unknown field(s): ${extra.join(', ')}`);
    const modes = ['workflow', 'steps', 'reproduce'].filter((k) => b[k] !== undefined && b[k] !== null);
    if (b.job === undefined && modes.length !== 1) throw bad('give exactly one of workflow, steps or reproduce');
    if (b.steps !== undefined && (!Array.isArray(b.steps) || !b.steps.length || b.steps.length > 64)) throw bad('steps must be a list of 1 to 64 steps');
    const spec: Record<string, unknown> = {
      workflow: str(b.workflow, 'workflow', 120), version: str(b.version, 'version', 40), params: obj(b.params, 'params'), steps: b.steps,
      job: b.job === undefined || b.job === null ? undefined : jobId(b.job, 'job'), open: bool(b.open, 'open'), title: str(b.title, 'title', 200),
      save: saveOf(b.save), wait_for_gpu_s: int(b.wait_for_gpu_s, 'wait_for_gpu_s', 0, 14400),
      reproduce: b.reproduce === undefined || b.reproduce === null ? undefined : jobId(b.reproduce, 'reproduce'), allow_drift: bool(b.allow_drift, 'allow_drift'),
      on_oom: b.on_oom === undefined || b.on_oom === null ? undefined : (['fail', 'low_vram'].includes(String(b.on_oom)) ? b.on_oom : (() => { throw bad('on_oom must be fail or low_vram'); })()),
    };
    return this.submit(spec, b, who, project);
  }

  /** script: one script step in one engine. */
  async script(b: Record<string, unknown>, who: Who, project?: string): Promise<any> {
    const allowed = new Set(['sid', 'engine', 'code', 'file', 'args', 'inputs', 'outputs', 'gpu', 'timeout_s', 'job', 'wake', 'save', 'title', 'project']);
    const extra = Object.keys(b).filter((k) => !allowed.has(k));
    if (extra.length) throw bad(`unknown field(s): ${extra.join(', ')}`);
    const engine = str(b.engine, 'engine', 60);
    if (!engine || !/^[a-z][a-z0-9_]*(\/[a-z0-9_]+)?$/.test(engine)) throw bad('engine is required (an engine id, e.g. "geometry" or "blender")');
    const code = str(b.code, 'code', 1024 * 1024);
    const file = b.file === undefined || b.file === null ? undefined : (relpathOk(b.file) ? b.file : (() => { throw bad('file must be relative to the job'); })());
    if (!!code === !!file) throw bad('give exactly one of code or file');
    const outputs = b.outputs === undefined || b.outputs === null ? undefined : (Array.isArray(b.outputs) && b.outputs.every(relpathOk) ? b.outputs : (() => { throw bad('outputs must be a list of paths relative to the work dir'); })());
    const inputs = obj(b.inputs, 'inputs');
    const step: Record<string, unknown> = {
      name: 'script', engine, op: 'script', ...(code ? { code } : { file }), args: obj(b.args, 'args'), outputs, gpu: bool(b.gpu, 'gpu'),
      timeout_s: int(b.timeout_s, 'timeout_s', 1, 7200), inputs: inputs ? Object.fromEntries(Object.keys(inputs).map((n) => [n, `input:${n}`])) : undefined,
    };
    const spec: Record<string, unknown> = {
      kind: b.job ? undefined : 'script', steps: [Object.fromEntries(Object.entries(step).filter(([, v]) => v !== undefined))],
      job: b.job === undefined || b.job === null ? undefined : jobId(b.job, 'job'), title: str(b.title, 'title', 200) ?? 'script', save: saveOf(b.save),
    };
    return this.submit(spec, b, who, project);
  }

  private async submit(spec: Record<string, unknown>, b: Record<string, unknown>, who: Who, project?: string): Promise<any> {
    const wake = bool(b.wake, 'wake') === true;
    const proj = str(b.project, 'project', LIMITS.project) ?? project ?? DEFAULT_PROJECT;
    await this.up(wake, who.saved_by);
    if (spec.job) await this.job(spec.job, who.runner ? who : null);
    const inputs = await this.inputs(b.inputs, who);
    const body = Object.fromEntries(Object.entries({ owner: who.owner, saved_by: who.saved_by, project: proj, ...spec, inputs }).filter(([, v]) => v !== undefined));
    let j: any;
    if (spec.job) {
      const { owner: _o, saved_by: _s, project: _p, job: _j, kind: _k, ...rest } = body;
      j = await this.call('POST', `/v1/jobs/${spec.job}/steps`, rest, {}, 120_000);
    } else j = await this.call('POST', '/v1/jobs', body, {}, 120_000);
    for (const v of Object.values(inputs ?? {})) { const u = (v as { upload?: string }).upload; if (u) this.uploads.delete(u); }
    this.seen(j);
    this.watch(j.id);
    this.d.log?.(`harness: job ${j.id} submitted for ${who.saved_by} (project ${proj})`);
    return j;
  }

  // --------------------------------------------------------- uploads ---
  async uploadStart(b: Record<string, unknown>, who: Who): Promise<{ upload: string; chunk_bytes: number }> {
    const name = str(b.name, 'name', 200);
    if (!name || !NAME_RE.test(name)) throw bad('name must be a plain file name (letters, digits, _ . -)');
    const bytes = b.bytes;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1) throw bad('bytes must be the file size in bytes');
    if (bytes > MAX_FILE_BYTES) throw new HarnessError(413, 'too_large', `the file is ${mb(bytes)}; the harness takes up to 2 GB per file`);
    this.sweepUploads();
    if ([...this.uploads.values()].filter((u) => u.runner === who.runner).length >= 4) throw new HarnessError(429, 'busy', 'this runner already has 4 harness uploads open; finish those first');
    const u = await this.call<{ upload: string }>('POST', '/v1/uploads', { name, bytes, owner: who.owner });
    if (!UPLOAD_RE.test(String(u?.upload))) throw new HarnessError(502, 'invalid', `harnessd answered an upload id casa does not accept: ${String(u?.upload).slice(0, 40)}`);
    this.uploads.set(u.upload, { runner: who.runner, at: this.now() });
    return { upload: u.upload, chunk_bytes: PART_BYTES };
  }

  private sweepUploads() { for (const [k, v] of this.uploads) if (this.now() - v.at > 15 * 60_000) this.uploads.delete(k); }

  private myUpload(id: string, who: Who) {
    const u = UPLOAD_RE.test(id) ? this.uploads.get(id) : undefined;
    if (!u || u.runner !== who.runner) throw new HarnessError(404, 'not_found', 'no such upload (it may have expired after 15 minutes idle); start again');
    u.at = this.now();
    return u;
  }

  /** One caller part (<= 32 MB, streamed): relayed as <= 8 MB link chunks, each checksummed. */
  async uploadPart(id: string, offset: number, body: NodeJS.ReadableStream, who: Who): Promise<{ received: number; sha256: string }> {
    this.myUpload(id, who);
    if (!Number.isSafeInteger(offset) || offset < 0) throw bad('offset must be a whole number of bytes');
    const hash = createHash('sha256');
    let pending: Buffer[] = []; let pendingLen = 0; let off = offset; let total = 0;
    const flush = async (all: boolean) => {
      while (pendingLen >= CHUNK_BYTES || (all && pendingLen > 0)) {
        const buf = Buffer.concat(pending, pendingLen);
        const part = buf.subarray(0, Math.min(CHUNK_BYTES, buf.length));
        const rest = buf.subarray(part.length);
        pending = rest.length ? [rest] : []; pendingLen = rest.length;
        await this.putChunk(id, off, part);
        off += part.length;
      }
    };
    for await (const c of body as AsyncIterable<Buffer>) {
      total += c.length;
      if (total > PART_BYTES) throw new HarnessError(413, 'too_large', `a part is at most ${PART_BYTES} bytes`);
      hash.update(c);
      pending.push(c); pendingLen += c.length;
      if (pendingLen >= CHUNK_BYTES) await flush(false);
    }
    await flush(true);
    if (!total) throw bad('send the part as the request body');
    return { received: off, sha256: hash.digest('hex') };
  }

  async uploadFinish(id: string, sha256: unknown, who: Who): Promise<unknown> {
    this.myUpload(id, who);
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw bad('sha256 must be 64 lowercase hex characters');
    return this.call('POST', `/v1/uploads/${id}/finish`, { sha256 }, {}, 300_000);
  }

  // ----------------------------------------------------------- files ---
  async files(id: unknown, dir: unknown, who: Who | null): Promise<any[]> {
    const j = await this.job(id, who);
    if (dir !== undefined && dir !== null && dir !== '' && !relpathOk(dir)) throw bad('dir must be relative to the job');
    return this.call('GET', `/v1/jobs/${j.id}/files${dir ? `?dir=${encodeURIComponent(String(dir))}` : ''}`);
  }

  /**
   * A byte range of a job file (<= 32 MB), fetched as <= 8 MB link chunks,
   * each checked against the daemon's sha256. Held in memory only, so the
   * answer can carry the range's sha256 up front.
   */
  async fileRange(id: unknown, path: unknown, offset: unknown, length: unknown, who: Who | null): Promise<{ data: Buffer; sha256: string; total: number; path: string }> {
    const j = await this.job(id, who);
    if (!relpathOk(path)) throw bad('path must be relative to the job (no "..", drive letter or ":")');
    const start = int(offset, 'offset', 0, MAX_FILE_BYTES) ?? 0;
    const len = int(length, 'length', 1, PART_BYTES) ?? PART_BYTES;
    const parts: Buffer[] = []; let got = 0; let total = 0;
    for (;;) {
      const c = await this.chunk(j.id, path, start + got, Math.min(CHUNK_BYTES, len - got));
      total = c.total;
      parts.push(c.data); got += c.data.length;
      if (!c.data.length || got >= len || start + got >= total) break;
    }
    const data = Buffer.concat(parts, got);
    return { data, sha256: createHash('sha256').update(data).digest('hex'), total, path };
  }

  private async chunk(id: string, path: string, offset: number, length: number): Promise<{ data: Buffer; total: number }> {
    const c = await this.call<any>('GET', `/v1/jobs/${id}/file?path=${encodeURIComponent(path)}&offset=${offset}&length=${Math.max(1, length)}`, undefined, {}, 120_000);
    const data = Buffer.from(String(c?.b64 ?? ''), 'base64');
    if (typeof c?.sha256 === 'string' && createHash('sha256').update(data).digest('hex') !== c.sha256) {
      throw new HarnessError(409, 'checksum_mismatch', `${path} at ${offset}: a chunk arrived damaged from ${this.label()}; the transfer must restart`);
    }
    return { data, total: Number(c?.total_bytes ?? 0) };
  }

  /** A whole job file as a stream of 8 MB chunks (Devon's download; nothing buffered beyond one chunk). */
  fileStream(id: string, path: string, total: number): Readable {
    let off = 0;
    const self = this;
    return Readable.from((async function* () {
      while (off < total) {
        const c = await self.chunk(id, path, off, Math.min(CHUNK_BYTES, total - off));
        if (!c.data.length) throw new HarnessError(502, 'invalid', `${path} ended early at ${off} of ${total} bytes`);
        off += c.data.length;
        yield c.data;
      }
    })());
  }

  // --------------------------------------------------------- Library ---
  /** Background: once a submitted job finishes, save its finals (in-memory; on restart the next read does it). */
  private watch(id: string) {
    if (this.closed || this.watching.has(id)) return;
    this.watching.add(id);
    const every = this.d.watchMs ?? 15_000;
    void (async () => {
      try {
        const until = this.now() + 24 * 3600_000;
        while (!this.closed && this.now() < until) {
          await this.sleep(every);
          if (this.closed) break;
          if (!this.d.hub.online(this.runner)) continue;
          const j = await this.call<any>('GET', `/v1/jobs/${id}`).catch(() => null);
          if (!j) continue;
          this.seen(j);
          if (TERMINAL.has(j.state) || j.state === 'idle') { if (j.state === 'done') await this.autosave(j); break; }
        }
      } catch (e) { this.d.log?.(`harness: watching ${id}: ${(e as Error).message}`); } finally { this.watching.delete(id); }
    })();
  }

  /** Save what the job's save policy names and the daemon has no Library result for yet. Returns the fresh record. */
  private async autosave(j: any): Promise<any> {
    if (j?.state !== 'done') return j;
    const policy = j.spec?.save ?? 'finals';
    if (policy === 'none') return j;
    const want = (j.outputs ?? []).filter((o: any) => !o.library && (policy === 'finals' ? o.final : Array.isArray(policy) && policy.includes(o.name)));
    if (!want.length) return j;
    let p = this.saving.get(j.id);
    if (!p) {
      p = (async () => { await this.saveOutputs(j, want.map((o: any) => o.name), { project: j.project, saved_by: j.saved_by }); })()
        .catch((e) => { this.d.log?.(`harness: saving ${j.id} to the Library: ${(e as Error).message}`); })
        .finally(() => this.saving.delete(j.id));
      this.saving.set(j.id, p);
    }
    await p;
    return this.seen(await this.call('GET', `/v1/jobs/${j.id}`).catch(() => j));
  }

  /** The caller's harness_save: outputs by name (or job-relative path). */
  async save(b: Record<string, unknown>, who: Who, project?: string): Promise<any[]> {
    const j = await this.job(b.id, who.runner ? who : null);
    if (!Array.isArray(b.outputs) || !b.outputs.length || b.outputs.length > 32 || b.outputs.some((x) => typeof x !== 'string')) throw bad('outputs must be a list of output names or job-relative paths');
    return this.saveOutputs(j, b.outputs as string[], {
      project: str(b.project, 'project', LIMITS.project) ?? project ?? DEFAULT_PROJECT, saved_by: who.saved_by,
      title: str(b.title, 'title', LIMITS.title), note: str(b.note, 'note', 2000),
    });
  }

  private async saveOutputs(j: any, names: string[], o: { project: string; saved_by: string; title?: string; note?: string }): Promise<any[]> {
    const results: any[] = [];
    const listing = await this.call<any[]>('GET', `/v1/jobs/${j.id}/files`);
    const many = names.length > 1;
    const vs = j.validation_summary ?? (typeof j.validation === 'string' && relpathOk(j.validation) ? await this.readSmall(j.id, j.validation).catch(() => null) : null);
    for (const name of names) {
      const out = (j.outputs ?? []).find((x: any) => x.name === name);
      const path = out?.path ?? (relpathOk(name) ? name : null);
      const ref = path ? (listing ?? []).find((f) => f.path === path) : null;
      if (!ref) { results.push({ output: name, error: `job ${j.id} has no output or file ${name}` }); continue; }
      let r: any;
      try {
        const cap = LIMITS.uploadBytes;
        if (ref.bytes > cap) throw new Error(`file is ${mb(ref.bytes)}, over the Library's ${mb(cap)} cap per file; it stays on ${this.label()}`);
        const base = o.title ?? j.title ?? j.workflow?.id ?? 'harness output';
        const title = (many ? `${base} (${out?.name ?? path})` : base).slice(0, LIMITS.title);
        const ext = (path!.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? '').toLowerCase();
        const steps = (j.steps ?? []).filter((s: any) => s.engine).map((s: any) => `${s.engine} ${s.op}`).join(', ');
        const verdict = vs?.pass === true ? 'pass' : vs?.pass === false ? 'fail' : 'n/a';
        const note = [o.note, `harness job ${j.id} · ${j.workflow ? `${j.workflow.id}@${j.workflow.version}` : j.kind} · ${steps || '-'} · seed ${j.spec?.seed ?? '?'} · validated ${verdict} · ${path}`].filter(Boolean).join('\n').slice(0, LIMITS.note);
        const hash = createHash('sha256');
        const src = this.fileStream(j.id, path!, ref.bytes);
        src.on('data', (c: Buffer) => hash.update(c));
        const saved = await this.d.library.save(src, {
          filename: `${slug(title)}${ext}`, project: o.project, title, note, tags: ['harness', ...(out?.kind ? [String(out.kind).split('/')[0]!.replace(/[^a-z0-9._+-]/gi, '')].filter(Boolean) : [])], saved_by: o.saved_by,
        }, ref.bytes);
        const sha = hash.digest('hex');
        if (ref.sha256 && sha !== ref.sha256) throw new Error(`the copy's checksum does not match the job's (${sha.slice(0, 12)} vs ${String(ref.sha256).slice(0, 12)})`);
        r = { output: name, item_id: saved.item.id, rev: saved.rev.n, link: `${this.d.publicBase || ''}/#library/${saved.item.id}` };
      } catch (e) {
        r = { output: name, error: String((e as Error)?.message ?? e).slice(0, 300) };
      }
      results.push(r);
      if (out) {
        await this.call('POST', `/v1/jobs/${j.id}/library`, r.item_id ? { output: out.name, item_id: r.item_id, rev: r.rev } : { output: out.name, error: r.error })
          .catch((e) => this.d.log?.(`harness: could not record the Library result of ${j.id}/${name}: ${(e as Error).message}`));
      }
      this.d.log?.(`harness: ${j.id}/${name} -> ${r.item_id ? `Library ${r.item_id}` : `not saved: ${r.error}`}`);
    }
    return results;
  }

  // ---------------------------------------------------------- assets ---
  async assets(b: Record<string, unknown>, who: Who): Promise<unknown> {
    const action = b.action;
    if (action === 'list') {
      const qs = new URLSearchParams();
      const kind = str(b.kind, 'kind', 40); const q = str(b.q, 'q', 200);
      if (kind) qs.set('kind', kind); if (q) qs.set('q', q);
      return this.call('GET', `/v1/assets${qs.size ? `?${qs.toString()}` : ''}`);
    }
    if (action === 'get' || action === 'remove') {
      if (typeof b.id !== 'string' || !ASSET_RE.test(b.id)) throw bad('id must be an asset id (as_…)');
      return this.call(action === 'get' ? 'GET' : 'DELETE', `/v1/assets/${b.id}`);
    }
    if (action === 'add') {
      const j = await this.job(b.job, who.runner ? who : null);
      if (!relpathOk(b.path)) throw bad('path must be relative to the job');
      const kind = str(b.kind, 'kind', 40); const title = str(b.title, 'title', 200);
      if (!kind || !title) throw bad('add needs job, path, kind and title');
      if (b.tags !== undefined && (!Array.isArray(b.tags) || b.tags.some((t) => typeof t !== 'string'))) throw bad('tags must be a list of text');
      return this.call('POST', '/v1/assets', { from_job: j.id, path: b.path, kind, title, tags: b.tags ?? [], created_by: who.saved_by });
    }
    throw bad('action must be list, get, add or remove');
  }

  // ------------------------------------------------------- GPU lease ---
  /** For src/imagegen.ts (§3.3). null = the harness cannot be asked; the reason is logged and imagegen goes ahead. */
  readonly lease = {
    acquire: (holder: string, ttl_s: number): Promise<LeaseView | null> => this.leaseCall('acquire', { holder, ttl_s }),
    renew: (holder: string, ttl_s: number): Promise<LeaseView | null> => this.leaseCall('renew', { holder, ttl_s }),
    release: async (holder: string): Promise<void> => { await this.leaseCall('release', { holder }); },
  };

  /** For src/machine-lock.ts: the same lease, but a failure carries its reason, since the holder is shown it. */
  gpuLease(): GpuLease {
    return {
      runner: this.runner,
      acquire: async (holder, ttl_s) => {
        try {
          const v = await this.call<LeaseView>('POST', '/v1/lock/acquire', { holder, ttl_s }, {}, 20_000);
          return { ok: true, granted: v.granted === true, ahead: v.holder_ahead ?? null };
        } catch (e) { return { ok: false, reason: (e as Error).message }; }
      },
      release: async (holder) => { await this.call('POST', '/v1/lock/release', { holder }, {}, 20_000); },
    };
  }

  private async leaseCall(what: string, body: Record<string, unknown>): Promise<LeaseView | null> {
    try {
      return await this.call<LeaseView>('POST', `/v1/lock/${what}`, body, {}, 20_000);
    } catch (e) {
      this.d.log?.(`imagegen: GPU lease ${what} for ${String(body.holder)} skipped: ${(e as Error).message}`);
      return null;
    }
  }
}
