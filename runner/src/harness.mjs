/*
 * casa's image & 3D harness (casa docs/image-3d-harness.md §10).
 *
 * 1. Op `harness {method, path, json?, body_b64?, timeout_ms?}` (feature
 *    `harness1`): casa reaches harnessd on THIS machine through the runner's
 *    own link. harnessd listens on 127.0.0.1:8189 only and wants the bearer
 *    token it wrote to CASA_HARNESS_TOKEN_FILE (default
 *    C:\harness\state\daemon.token); the token never leaves this machine.
 *    Only the calls in HARNESS_ROUTES pass; ids and paths are regex-checked
 *    here and re-checked by the daemon. File bytes travel as base64 in chunks
 *    of at most 8 MB each way (CHUNK_BYTES), so nothing is staged on casa's
 *    disk. When the daemon is not answering, the call rejects with the plain
 *    reason (casa turns it into 503 harness_down).
 *
 * 2. Tools mcp__casa__harness_* (every manager and worker, on any runner):
 *    talk to casa's /api/v1/harness/agent/* routes with the runner's bearer,
 *    like save_to_library. Local files are uploaded in parts before a job is
 *    submitted; finals and previews can be copied back (download_dir) so
 *    Claude can look at them.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { call } from './library-save.mjs';

export const HARNESS_URL = 'http://127.0.0.1:8189';
export const TOKEN_FILE = 'C:\\harness\\state\\daemon.token';
/** One link chunk, each way. */
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** Largest file the harness moves (either way). */
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** Largest daemon answer: one 8 MB chunk as base64 plus JSON, or a long job list. */
export const ANSWER_MAX = 16 * 1024 * 1024;

const JID = 'hj_[0-9]{8}_[0-9]{6}_[0-9a-f]{6}';
const UPL = 'up_[0-9a-f]{4,32}';
const AST = 'as_[a-z0-9_-]{3,120}';
/** method + path (query excluded) that casa may reach; query keys allowed per route. */
export const HARNESS_ROUTES = Object.freeze([
  ['GET', /^\/v1\/(health|capabilities|lock)$/, ['refresh']],
  ['GET', /^\/v1\/jobs$/, ['owner', 'state', 'limit']],
  ['GET', new RegExp(`^/v1/jobs/${JID}$`), []],
  ['GET', new RegExp(`^/v1/jobs/${JID}/(files|manifest)$`), ['dir']],
  ['GET', new RegExp(`^/v1/jobs/${JID}/file$`), ['path', 'offset', 'length']],
  ['POST', /^\/v1\/jobs$/, []],
  ['POST', new RegExp(`^/v1/jobs/${JID}/(steps|cancel|retry|finalize|pin|library)$`), []],
  ['POST', /^\/v1\/uploads$/, []],
  ['PUT', new RegExp(`^/v1/uploads/${UPL}$`), ['offset']],
  ['POST', new RegExp(`^/v1/uploads/${UPL}/finish$`), []],
  ['POST', /^\/v1\/lock\/(acquire|renew|release)$/, []],
  ['GET', /^\/v1\/assets$/, ['kind', 'q']],
  ['GET', new RegExp(`^/v1/assets/${AST}$`), []],
  ['POST', /^\/v1\/assets$/, []],
  ['DELETE', new RegExp(`^/v1/assets/${AST}$`), []],
]);

/** A path relative to a job root: no leading slash, no drive letter, no ADS colon, no '..' segment. */
export function relpathOk(p) {
  const s = String(p ?? '');
  if (!s || s.length > 400 || /[\u0000-\u001f]/.test(s)) return false;
  if (s.startsWith('/') || s.startsWith('\\') || s.includes(':')) return false;
  return !s.split(/[\\/]/).some((seg) => seg === '..');
}

/** Is this call allowed? Returns null when it is, else the reason. */
export function harnessRefusal(method, path) {
  const m = String(method ?? '').toUpperCase();
  const raw = String(path ?? '');
  const q = raw.indexOf('?');
  const p = q < 0 ? raw : raw.slice(0, q);
  const route = HARNESS_ROUTES.find(([mm, re]) => mm === m && re.test(p));
  if (!route) return `${m} ${p.slice(0, 80)} is not an allowed harness call`;
  if (q >= 0) {
    const qs = new URLSearchParams(raw.slice(q + 1));
    for (const [k, v] of qs) {
      if (!route[2].includes(k)) return `query key ${k.slice(0, 40)} is not allowed on ${p.slice(0, 80)}`;
      if ((k === 'path' || k === 'dir') && !relpathOk(v)) return `${k} must be relative to the job (no "..", drive letter or ":")`;
      if (['offset', 'length', 'limit'].includes(k) && !/^[0-9]{1,12}$/.test(v)) return `${k} must be a whole number`;
      if (k === 'owner' && !/^(runner:[a-z0-9_-]+\/[0-9a-f]{8}|admin)$/.test(v)) return 'owner must be runner:<runner>/<sid8> or admin';
      if (k === 'state' && !/^[a-z_]{1,20}$/.test(v)) return 'bad state';
      if ((k === 'kind' || k === 'q' || k === 'refresh') && v.length > 200) return `${k} is too long`;
    }
  }
  return null;
}

export const harnessAllowed = (method, path) => harnessRefusal(method, path) === null;

/**
 * One call to the local harnessd. Resolves {status, json}; rejects with a
 * plain reason when the call is not allowed, there is no token, or nothing
 * answers on 127.0.0.1:8189.
 * @param {{method:string, path:string, json?:unknown, body_b64?:string, timeout_ms?:number}} a
 * @param {{base?:string, tokenFile?:string, timeoutMs?:number}} [o]
 */
export async function harnessCall(a, o = {}) {
  const method = String(a?.method ?? 'GET').toUpperCase();
  const path = String(a?.path ?? '');
  const why = harnessRefusal(method, path);
  if (why) throw new Error(`harness: ${why}`);
  const tokenFile = o.tokenFile ?? process.env.CASA_HARNESS_TOKEN_FILE ?? TOKEN_FILE;
  let token;
  try { token = (await readFile(tokenFile, 'utf8')).trim(); } catch (e) {
    throw new Error(e?.code === 'ENOENT'
      ? `harnessd is not installed or has never started on this machine (no token at ${tokenFile}); see scripts/harness/README.md`
      : `harness: cannot read the daemon token ${tokenFile}: ${String(e?.message ?? e).slice(0, 160)}`);
  }
  if (!token) throw new Error(`harness: the daemon token ${tokenFile} is empty (harnessd writes it at first start)`);
  let body = null; let type = null;
  if (method === 'PUT') {
    body = Buffer.from(String(a?.body_b64 ?? ''), 'base64');
    if (!body.length) throw new Error('harness: an upload part is empty');
    if (body.length > CHUNK_BYTES) throw new Error(`harness: an upload part is at most ${CHUNK_BYTES} bytes`);
    type = 'application/octet-stream';
  } else if (method === 'POST') { body = Buffer.from(JSON.stringify(a?.json ?? {})); type = 'application/json'; }
  const base = new URL(o.base ?? process.env.CASA_HARNESS_URL ?? HARNESS_URL);
  const u = new URL(path, base);
  const timeout = Math.min(Math.max(Number(a?.timeout_ms) || o.timeoutMs || 60_000, 1000), 10 * 60_000);
  return new Promise((done, reject) => {
    const req = httpRequest(u, {
      method,
      headers: { host: base.host, authorization: `Bearer ${token}`, ...(body ? { 'content-type': type, 'content-length': body.length } : {}) },
    }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > ANSWER_MAX) { req.destroy(new Error(`harness: answer larger than ${ANSWER_MAX} bytes`)); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { json = { error: 'invalid', reason: `harnessd answered HTTP ${res.statusCode} with no JSON: ${text.slice(0, 300)}` }; }
        done({ status: res.statusCode ?? 0, json });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`harness: harnessd did not answer within ${Math.round(timeout / 1000)} s`)));
    req.on('error', (e) => {
      const code = e?.code;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EADDRNOTAVAIL') {
        reject(new Error(`harnessd is not running on this machine (${base.host} refused: ${code}); task casa-harness restarts it within 5 minutes`));
      } else reject(new Error(String(e?.message ?? e).startsWith('harness') ? String(e.message) : `harness: ${String(e?.message ?? e).slice(0, 200)}`));
    });
    req.end(body ?? undefined);
  });
}

// ------------------------------------------------------------- tools ---
const AGENT = '/api/v1/harness/agent';
/** casa's part size for uploads and downloads (each relayed as 8 MB link chunks). */
export const PART_BYTES = 32 * 1024 * 1024;
export const JOB_WAIT_MS = 20 * 60_000;
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'interrupted', 'idle']);

const sleep = (ms, signal) => new Promise((r, j) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); j(new Error('cancelled')); }, { once: true });
});
const reasonOf = (r) => {
  if (r.status === 404 && (!r.body || (r.body.error === 'not_found' && !r.body.reason))) return 'casa does not offer the harness (it needs updating, or this runner is unknown to it)';
  const b = r.body;
  return typeof b === 'object' && b ? `${b.reason ?? b.error ?? 'refused'} (${b.error ? `${b.error}, ` : ''}HTTP ${r.status})` : `HTTP ${r.status}${b ? `: ${String(b).slice(0, 200)}` : ''}`;
};
const pick = (a, keys) => Object.fromEntries(keys.filter((k) => a[k] !== undefined && a[k] !== null).map((k) => [k, a[k]]));

/** One JSON POST to casa; throws Error(reason) unless the status is one of ok. */
async function post(o, action, json, { ok = [200], timeoutMs = 60_000 } = {}) {
  const doCall = o.call ?? call;
  const r = await doCall(o.base, o.auth, 'POST', `${AGENT}/${action}`, { json: { sid: o.sid, ...json }, signal: o.signal, timeoutMs })
    .catch((e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); });
  if (!ok.includes(r.status)) throw new Error(reasonOf(r));
  return r.body;
}

/** A POST whose answer is raw bytes plus headers. */
function fetchBytes(base, auth, path, json, signal) {
  return new Promise((done, reject) => {
    const u = new URL(path, base);
    const body = JSON.stringify(json);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'POST', signal, headers: { authorization: auth, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode ?? 0, data: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', reject);
    });
    req.setTimeout(10 * 60_000, () => req.destroy(new Error('no answer from casa within 600 s')));
    req.on('error', reject);
    req.end(body);
  });
}

/** Upload one local file to the harness machine; returns {upload, bytes, sha256, name}. */
export async function putFile(o, localPath) {
  const doCall = o.call ?? call;
  const abs = isAbsolute(localPath) ? localPath : resolve(o.cwd, localPath);
  let st;
  try { st = await stat(abs); } catch { throw new Error(`no such file ${abs}`); }
  if (!st.isFile()) throw new Error(`${abs} is not a file`);
  if (!st.size) throw new Error(`${abs} is empty`);
  if (st.size > MAX_FILE_BYTES) throw new Error(`${abs} is ${Math.round(st.size / 1048576)} MB; the harness takes up to 2 GB per file`);
  const name = basename(abs).replace(/[^A-Za-z0-9_.-]/g, '_').slice(-120) || 'input';
  const u = await post(o, 'uploads', { name, bytes: st.size }, { ok: [200, 201] });
  const part = Math.max(1, Math.min(Number(u.chunk_bytes) || PART_BYTES, PART_BYTES));
  const hash = createHash('sha256');
  for (let off = 0; off < st.size; off += part) {
    const end = Math.min(off + part, st.size) - 1;
    const r = await doCall(o.base, o.auth, 'PUT', `${AGENT}/uploads/${u.upload}?offset=${off}&sid=${encodeURIComponent(o.sid)}`, { file: abs, start: off, end, signal: o.signal, timeoutMs: 10 * 60_000, onData: (c) => hash.update(c) })
      .catch((e) => { throw new Error(`upload of ${abs} broke at ${off} bytes: ${String(e?.message ?? e).slice(0, 200)}`); });
    if (r.status !== 200) throw new Error(`upload of ${abs} refused at ${off} bytes: ${reasonOf(r)}`);
  }
  const sha256 = hash.digest('hex');
  const doCall2 = o.call ?? call;
  const f = await doCall2(o.base, o.auth, 'POST', `${AGENT}/uploads/${u.upload}/finish`, { json: { sid: o.sid, sha256 }, signal: o.signal, timeoutMs: 5 * 60_000 })
    .catch((e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); });
  if (f.status !== 200 && f.status !== 201) throw new Error(`upload of ${abs} not accepted: ${reasonOf(f)}`);
  return { upload: u.upload, bytes: st.size, sha256, name };
}

/**
 * Copy one job file to this machine, in parts, checking each part's sha256
 * and the whole file's against the job's file listing. Atomic (.part, rename).
 */
export async function getFile(o, job, rel, target) {
  const files = await post(o, 'files', { id: job, dir: dirname(rel) === '.' ? undefined : dirname(rel).replace(/\\/g, '/') });
  const ref = Array.isArray(files) ? files.find((f) => f.path === rel) : null;
  if (!ref) throw new Error(`job ${job} has no file ${rel}`);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.part`;
  const out = createWriteStream(tmp);
  const whole = createHash('sha256');
  try {
    let off = 0;
    while (off < ref.bytes || (off === 0 && ref.bytes === 0)) {
      const b = await (o.fetchBytes ?? fetchBytes)(o.base, o.auth, `${AGENT}/file`, { sid: o.sid, id: job, path: rel, offset: off, length: Math.min(PART_BYTES, Math.max(1, ref.bytes - off)) }, o.signal);
      if (b.status !== 200) {
        let why = `HTTP ${b.status}`;
        try { const j = JSON.parse(b.data.toString('utf8')); why = `${j.reason ?? j.error} (${j.error ? `${j.error}, ` : ''}HTTP ${b.status})`; } catch { /* raw */ }
        throw new Error(`${rel} at ${off} bytes: ${why}`);
      }
      const got = createHash('sha256').update(b.data).digest('hex');
      if (b.headers['x-sha256'] && got !== b.headers['x-sha256']) throw new Error(`${rel}: a part arrived damaged at ${off} bytes (checksum mismatch); try again`);
      whole.update(b.data);
      if (!out.write(b.data)) await new Promise((r) => out.once('drain', r));
      off += b.data.length;
      if (!b.data.length) break;
    }
    await new Promise((r, j) => { out.end(); out.once('finish', r); out.once('error', j); });
    const sha = whole.digest('hex');
    if (ref.sha256 && sha !== ref.sha256) throw new Error(`${rel}: the copy's checksum does not match the job's (${sha.slice(0, 12)} vs ${ref.sha256.slice(0, 12)}); try again`);
    await rename(tmp, target);
    return { path: target, bytes: off, sha256: sha };
  } catch (e) {
    out.destroy(); await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Local {path} inputs -> {upload}; the rest pass through in casa's input_spec shape. */
async function inputsOf(o, inputs) {
  if (inputs === undefined || inputs === null) return undefined;
  const list = Array.isArray(inputs) ? inputs : Object.entries(inputs).map(([name, v]) => ({ name, ...(typeof v === 'string' ? { path: v } : v) }));
  const out = {};
  for (const i of list) {
    const name = String(i?.name ?? '');
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) throw new Error(`input name "${name.slice(0, 80)}" must be letters, digits, _ . -`);
    if (i.path) out[name] = { upload: (await putFile(o, i.path)).upload };
    else if (i.upload) out[name] = { upload: i.upload };
    else if (i.library_id) out[name] = { library_id: i.library_id, ...(i.rev !== undefined ? { rev: Number(i.rev) } : {}) };
    else if (i.job) out[name] = { job: i.job, path: i.file ?? i.job_path };
    else if (i.asset) out[name] = { asset: i.asset };
    else throw new Error(`input ${name}: give path (a file here), upload, library_id, job + file, or asset`);
  }
  return out;
}

async function waitJob(o, first, waitMs) {
  // Always read it back once: casa adds the summaries and saves finals on a read.
  let j = await post(o, 'job', { id: first.id });
  const until = Date.now() + Math.min(waitMs ?? JOB_WAIT_MS, JOB_WAIT_MS);
  while (!TERMINAL.has(j.state)) {
    if (Date.now() > until) return { job: j, timedOut: true };
    await sleep(o.pollMs ?? 5000, o.signal);
    j = await post(o, 'job', { id: j.id });
  }
  return { job: j, timedOut: false };
}

/** The text an agent sees for a job. */
export function describeJob(j, extra = {}) {
  const lines = [`Job ${j.id} (${j.kind}${j.workflow ? ` ${j.workflow.id}@${j.workflow.version}` : ''}): ${j.state}${j.state_reason ? ` (${j.state_reason})` : ''}${j.title ? ` "${j.title}"` : ''}, project ${j.project}.`];
  if (j.state === 'waiting_gpu' || j.state === 'queued') lines.push(`  waiting: position ${j.position ?? '?'}${j.holder_ahead ? `, behind ${j.holder_ahead}` : ''}`);
  if (j.error) lines.push(`  error: ${j.error.code}: ${j.error.message}`);
  for (const s of j.steps ?? []) {
    lines.push(`  step ${s.n} ${s.name} (${s.engine}/${s.op}): ${s.state}${s.progress !== undefined && s.progress !== null && s.state === 'running' ? ` ${Math.round(s.progress * 100)}%` : ''}${s.error ? `: ${s.error.code}: ${s.error.message}` : ''}`);
  }
  for (const out of j.outputs ?? []) {
    const lib = out.library;
    lines.push(`  output ${out.name}: ${out.path} (${out.kind})${lib?.item_id ? `, Library item ${lib.item_id}${lib.link ? `: ${lib.link}` : ''}` : lib?.error ? `, NOT in the Library: ${lib.error}` : ''}`);
  }
  if (j.validation_summary) lines.push(`  validation (${j.validation_summary.profile ?? '?'}): ${j.validation_summary.pass === true ? 'PASS' : j.validation_summary.pass === false ? `FAIL (${(j.validation_summary.failed_checks ?? []).join(', ')})` : 'n/a'}`);
  if (j.previews?.length) lines.push(`  previews: ${j.previews.join(', ')}`);
  for (const l of extra.lines ?? []) lines.push(l);
  return lines.join('\n');
}

/** Finals + previews to dir. */
async function download(o, j, dir) {
  const target = isAbsolute(dir) ? dir : resolve(o.cwd, dir);
  const lines = [];
  for (const rel of [...(j.outputs ?? []).map((x) => x.path), ...(j.previews ?? [])]) {
    try { const f = await getFile(o, j.id, rel, join(target, j.id, ...rel.split('/'))); lines.push(`  copied ${rel} -> ${f.path}`); } catch (e) { lines.push(`  (${rel} not copied: ${String(e?.message ?? e)})`); }
  }
  return lines;
}

const RUN_KEYS = ['workflow', 'version', 'params', 'steps', 'job', 'open', 'title', 'project', 'save', 'wake', 'wait_for_gpu_s', 'reproduce', 'allow_drift', 'on_oom'];
const SCRIPT_KEYS = ['engine', 'code', 'file', 'args', 'outputs', 'gpu', 'timeout_s', 'job', 'wake', 'save', 'title', 'project'];

async function submitAndReport(o, action, json, a) {
  // casa may spend ~180 s waking the PC and waiting for harnessd before it answers.
  const first = await post(o, action, json, { ok: [200, 201], timeoutMs: 240_000 });
  if (a.wait === false) return { text: describeJob(first, { lines: ['(not waiting: check it with harness_job)'] }), result: first };
  const { job, timedOut } = await waitJob(o, first, o.waitMs);
  const lines = timedOut ? [`  still ${job.state} after ${Math.round(Math.min(o.waitMs ?? JOB_WAIT_MS, JOB_WAIT_MS) / 60_000)} min: it keeps running; check it with harness_job {id: "${job.id}", wait: true}`] : [];
  if (a.download_dir && !timedOut) lines.push(...await download(o, job, a.download_dir));
  return { text: describeJob(job, { lines }), result: job };
}

export async function harnessRun(o) {
  const a = o.args ?? {};
  const json = { ...pick(a, RUN_KEYS) };
  const inputs = await inputsOf(o, a.inputs);
  if (inputs) json.inputs = inputs;
  return submitAndReport(o, 'run', json, a);
}

export async function harnessScript(o) {
  const a = o.args ?? {};
  const json = { ...pick(a, SCRIPT_KEYS) };
  if (a.script_path) {
    if (a.code) throw new Error('give code or script_path, not both');
    const abs = isAbsolute(a.script_path) ? a.script_path : resolve(o.cwd, a.script_path);
    try { json.code = await readFile(abs, 'utf8'); } catch { throw new Error(`no such script ${abs}`); }
  }
  const inputs = await inputsOf(o, a.inputs);
  if (inputs) json.inputs = inputs;
  const r = await submitAndReport(o, 'script', json, a);
  const s = r.result.steps?.[0];
  const tails = [s?.stdout_tail ? `stdout (tail):\n${s.stdout_tail}` : '', s?.stderr_tail ? `stderr (tail):\n${s.stderr_tail}` : ''].filter(Boolean);
  return { text: [r.text, ...tails].join('\n'), result: r.result };
}

export async function harnessJob(o) {
  const a = o.args ?? {};
  if (!a.id) throw new Error('id is required');
  const j = await post(o, 'job', { id: a.id, ...pick(a, ['action']) });
  if (!a.wait) return { text: describeJob(j), result: j };
  const { job, timedOut } = await waitJob(o, j, o.waitMs);
  const lines = timedOut ? [`  still ${job.state}; ask again with wait: true`] : [];
  if (a.download_dir && !timedOut) lines.push(...await download(o, job, a.download_dir));
  return { text: describeJob(job, { lines }), result: job };
}

export async function harnessCancel(o) {
  const a = o.args ?? {};
  if (!a.id) throw new Error('id is required');
  const j = await post(o, 'cancel', { id: a.id });
  return { text: describeJob(j), result: j };
}

export async function harnessCapabilities(o) {
  const a = o.args ?? {};
  const c = await post(o, 'capabilities', pick(a, ['refresh']), { timeoutMs: 90_000 });
  const engines = (c.engines ?? []).filter((e) => !a.engine || e.id === a.engine);
  const g = c.gpu ?? {};
  const lines = [
    `${c.machine}: harness api ${c.api}, ${c.online ? 'online' : 'OFFLINE'}; GPU ${g.name ?? '?'} ${g.vram_free_mb ?? '?'}/${g.vram_total_mb ?? '?'} MB free, lock ${g.lock?.holder ? `held by ${g.lock.holder}` : 'free'}${g.lock?.queue ? `, ${g.lock.queue} waiting` : ''}${g.devon_busy ? ', DEVON IS USING THE GPU' : ''}; ComfyUI ${g.comfyui?.up ? 'up' : 'down'}; disk ${c.disk?.free_gb ?? '?'} GB free.`,
    'Engines:',
    ...engines.map((e) => `  ${e.id} ${e.version}: ${e.installed ? (e.healthy ? 'ready' : `UNHEALTHY (${e.health_error})`) : 'not installed'}; ops ${Object.keys(e.ops ?? {}).join(', ')}`),
    'Workflows:',
    ...(c.workflows ?? []).filter((w) => !a.engine || (w.engines ?? []).includes(a.engine)).map((w) => `  ${w.id}@${w.version}: ${w.available ? '' : `UNAVAILABLE (${(w.missing ?? []).join('; ')}) `}${w.summary ?? ''}`),
    `Models installed: ${(c.models ?? []).filter((m) => m.installed).map((m) => m.id).join(', ') || 'none'}`,
    '',
    JSON.stringify(c),
  ];
  return { text: lines.join('\n'), result: c };
}

export async function harnessFile(o) {
  const a = o.args ?? {};
  const action = a.action ?? (a.local_path && !a.job ? 'put' : 'get');
  if (action === 'put') {
    const p = a.local_path ?? a.path;
    if (!p) throw new Error('put needs local_path (a file on this machine)');
    const u = await putFile(o, p);
    return { text: `Staged ${u.name} (${u.bytes} bytes, sha256 ${u.sha256}) on the harness machine as upload ${u.upload}; use it as an input: {"upload": "${u.upload}"} (valid 15 min, one job).`, result: u };
  }
  if (!a.job) throw new Error(`${action} needs job`);
  if (action === 'list') {
    const files = await post(o, 'files', { id: a.job, ...(a.path ? { dir: a.path } : {}) });
    return { text: files.map((f) => `${f.path}  ${f.bytes} bytes  ${f.kind ?? ''}`).join('\n') || '(no files)', result: files };
  }
  if (action !== 'get') throw new Error('action must be get, put or list');
  if (!a.path) throw new Error('get needs path (relative to the job, e.g. outputs/mesh.glb)');
  const dest = a.local_path ?? a.download_to ?? basename(a.path);
  const f = await getFile(o, a.job, a.path, isAbsolute(dest) ? dest : resolve(o.cwd, dest));
  return { text: `Copied ${a.job}/${a.path} to ${f.path} (${f.bytes} bytes, sha256 ${f.sha256}).`, result: f };
}

export async function harnessSave(o) {
  const a = o.args ?? {};
  if (!a.job) throw new Error('job is required');
  const outputs = Array.isArray(a.outputs) ? a.outputs : a.outputs ? [a.outputs] : [];
  if (!outputs.length) throw new Error('outputs is required: the output names (or job-relative paths) to save');
  const items = await post(o, 'save', { id: a.job, outputs, ...pick(a, ['project', 'title', 'note']) }, { timeoutMs: 10 * 60_000 });
  return { text: items.map((i) => (i.item_id ? `${i.output}: Library item ${i.item_id} rev ${i.rev}: ${i.link}` : `${i.output}: NOT saved: ${i.error}`)).join('\n'), result: items };
}

export async function harnessAssets(o) {
  const a = o.args ?? {};
  const action = a.action ?? 'list';
  const r = await post(o, 'assets', { action, ...pick(a, ['id', 'kind', 'q', 'job', 'path', 'title', 'tags']) }, { ok: [200, 201] });
  if (Array.isArray(r)) return { text: r.map((x) => `${x.id}  ${x.kind}  ${x.title}${x.tags?.length ? `  [${x.tags.join(', ')}]` : ''}`).join('\n') || '(no assets)', result: r };
  return { text: JSON.stringify(r, null, 1), result: r };
}

// ------------------------------------------------------ descriptions ---
export const DESCRIPTIONS = Object.freeze({
  harness_capabilities: 'The image & 3D harness on Devon\'s Home PC: engines (installed/healthy), workflows, models, the GPU lock holder (harness or image generator jobs), disk. Call first to see what can run.',
  harness_run: 'Run a harness job on the Home PC: a registered workflow (e.g. "print.prepare"), an explicit steps list, or reproduce a past job. Local files (inputs [{name, path}]) are uploaded first. Waits up to 20 min (wait false returns at once). Finals are saved to Devon\'s Library unless save "none"; download_dir copies finals and previews here so you can look at them. Fails saying so if the Home PC is asleep (wake true wakes it).',
  harness_script: 'Run your own Python in one harness engine (geometry, blender, ...) on the Home PC, in a job workspace (cwd = the work dir, hx helper available). Declare the files it writes in outputs. Returns exit status, stdout/stderr tails and outputs.',
  harness_job: 'A harness job\'s state, steps, outputs (with Library ids), validation verdict and previews. wait true waits for it to finish (up to 20 min); action retry | finalize | pin.',
  harness_file: 'Move files to/from the harness: put uploads a local file (local_path) and returns an upload ref usable as an input; get copies job + path (e.g. outputs/mesh.glb) to local_path on this machine; list shows a job\'s files. Up to 2 GB, checksummed.',
  harness_cancel: 'Cancel a harness job (idempotent); returns its final state.',
  harness_save: 'Save outputs of a harness job to Devon\'s Library (after reviewing previews). Default project "Image-3D harness" unless you name one.',
  harness_assets: 'The harness asset store on the Home PC (meshes, materials, HDRIs, presets): list | get | add (from a job file) | remove.',
});

export function shapes(z) {
  const input = z.object({
    name: z.string().describe('Input name the workflow/step expects, e.g. "mesh" or "image"'),
    path: z.string().optional().describe('A file on THIS machine (uploaded first)'),
    upload: z.string().optional().describe('An upload ref from harness_file put'),
    library_id: z.string().optional().describe('A Library item id'), rev: z.number().optional(),
    job: z.string().optional().describe('A harness job id (with file)'), file: z.string().optional().describe('Path inside that job, e.g. outputs/mesh.glb'),
    asset: z.string().optional().describe('A harness asset id'),
  });
  const save = z.union([z.enum(['finals', 'none']), z.array(z.string())]).optional().describe('Library saving: "finals" (default), "none", or output names');
  return {
    harness_capabilities: { refresh: z.boolean().optional(), engine: z.string().optional().describe('Only this engine') },
    harness_run: {
      workflow: z.string().optional(), version: z.string().optional(), params: z.record(z.string(), z.any()).optional(),
      steps: z.array(z.record(z.string(), z.any())).optional().describe('Explicit steps: [{name, engine, op, params?, inputs?: {name: "input:x" | "step:a/out"}}]'),
      reproduce: z.string().optional().describe('A past job id to re-run exactly'), allow_drift: z.boolean().optional(),
      inputs: z.array(input).optional(), job: z.string().optional().describe('Append to this open job'), open: z.boolean().optional(),
      project: z.string().optional().describe('Library project (default "Image-3D harness")'), title: z.string().optional(), save,
      wake: z.boolean().optional().describe('Wake the Home PC if asleep (default false: fail saying so)'),
      wait: z.boolean().optional().describe('Wait for the job (default true, up to 20 min)'),
      wait_for_gpu_s: z.number().optional().describe('If Devon is using the GPU, wait up to this long instead of failing (<= 14400)'),
      on_oom: z.enum(['fail', 'low_vram']).optional(),
      download_dir: z.string().optional().describe('Copy finals and previews into this folder here'),
    },
    harness_script: {
      engine: z.string().describe('Engine whose interpreter runs it, e.g. "geometry" or "blender"'),
      code: z.string().optional(), script_path: z.string().optional().describe('Or a .py file on this machine'),
      args: z.record(z.string(), z.any()).optional(), inputs: z.array(input).optional(),
      outputs: z.array(z.string()).optional().describe('Files (relative to the work dir) the script writes'),
      gpu: z.boolean().optional(), timeout_s: z.number().optional().describe('Default 600, max 7200'),
      job: z.string().optional(), project: z.string().optional(), title: z.string().optional(), save, wake: z.boolean().optional(),
      wait: z.boolean().optional(), download_dir: z.string().optional(),
    },
    harness_job: { id: z.string(), wait: z.boolean().optional(), action: z.enum(['retry', 'finalize', 'pin']).optional(), download_dir: z.string().optional() },
    harness_file: {
      action: z.enum(['get', 'put', 'list']), job: z.string().optional(), path: z.string().optional().describe('get: path inside the job; list: a sub-folder'),
      local_path: z.string().optional().describe('put: the file here to upload; get: where to write it here (default: its name in the working directory)'),
      download_to: z.string().optional().describe('get: same as local_path'),
    },
    harness_cancel: { id: z.string() },
    harness_save: { job: z.string(), outputs: z.array(z.string()).describe('Output names (or job-relative paths)'), project: z.string().optional(), title: z.string().optional(), note: z.string().optional() },
    harness_assets: {
      action: z.enum(['list', 'get', 'add', 'remove']), id: z.string().optional(), kind: z.string().optional(), q: z.string().optional(),
      job: z.string().optional(), path: z.string().optional(), title: z.string().optional(), tags: z.array(z.string()).optional(),
    },
  };
}

/** tool name -> client function. */
export const HARNESS_TOOLS = Object.freeze({
  harness_capabilities: harnessCapabilities, harness_run: harnessRun, harness_script: harnessScript, harness_job: harnessJob,
  harness_file: harnessFile, harness_cancel: harnessCancel, harness_save: harnessSave, harness_assets: harnessAssets,
});
