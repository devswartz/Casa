/*
 * casa's image generator (casa docs/image-gen.md).
 *
 * 1. Op `comfy {method, path, json?}` (feature `comfy1`): casa reaches the
 *    ComfyUI on THIS machine through the runner's own link. ComfyUI listens on
 *    127.0.0.1 only and has no authentication of its own, so nothing is ever
 *    opened on the LAN: the authenticated path is casa -> this runner's link
 *    -> 127.0.0.1:8188. Only the few ComfyUI endpoints casa needs are allowed
 *    (COMFY_ROUTES); anything else is refused here. /view answers base64.
 *
 * 2. Tool mcp__casa__generate_image (every manager and worker, on any runner):
 *    asks casa (POST /api/v1/imagegen/agent/jobs, the runner's bearer, like
 *    save_to_library) to run a job on the image machine, waits for it, and
 *    returns the Library id casa saved the image under.
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { call } from './library-save.mjs';

export const COMFY_URL = 'http://127.0.0.1:8188';
/** method + path (query included) that casa may reach. */
export const COMFY_ROUTES = Object.freeze([
  ['GET', /^\/system_stats$/],
  ['GET', /^\/queue$/],
  ['GET', /^\/object_info\/[A-Za-z0-9_]{1,80}$/],
  ['GET', /^\/history\/[0-9a-f-]{36}$/],
  ['GET', /^\/view\?[A-Za-z0-9_.%&=-]{1,600}$/],
  ['POST', /^\/prompt$/],
  ['POST', /^\/upload\/image$/],
  ['POST', /^\/free$/],
]);
/** Largest /view answer (a 2048 x 2048 PNG is well under this). */
export const VIEW_MAX = 48 * 1024 * 1024;

export function comfyAllowed(method, path) {
  const m = String(method ?? '').toUpperCase();
  const p = String(path ?? '');
  return COMFY_ROUTES.some(([mm, re]) => mm === m && re.test(p));
}

/**
 * One call to the local ComfyUI. Resolves {status, json} or, for /view,
 * {status, b64, type, bytes}. Rejects with a plain reason when ComfyUI is not
 * listening ("not running on this machine") or the route is not allowed.
 */
export function comfyCall(a, o = {}) {
  const method = String(a?.method ?? 'GET').toUpperCase();
  const path = String(a?.path ?? '');
  if (!comfyAllowed(method, path)) return Promise.reject(new Error(`comfy: ${method} ${path.slice(0, 80)} is not an allowed ComfyUI call`));
  const base = new URL(o.base ?? process.env.CASA_COMFY_URL ?? COMFY_URL);
  const u = new URL(path, base);
  let body = null; let type = 'application/json';
  if (path === '/upload/image') {
    const up = a?.upload ?? {};
    const name = String(up.filename ?? '');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}\.(png|jpe?g|webp)$/i.test(name)) return Promise.reject(new Error('comfy: upload needs a plain image file name (.png, .jpg, .webp)'));
    const data = Buffer.from(String(up.b64 ?? ''), 'base64');
    if (!data.length) return Promise.reject(new Error('comfy: upload is empty'));
    const boundary = `----casa${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const field = (k, v) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    body = Buffer.concat([
      Buffer.from(field('type', 'input') + field('overwrite', up.overwrite ? 'true' : 'false')
        + `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    type = `multipart/form-data; boundary=${boundary}`;
  } else if (method === 'POST') body = JSON.stringify(a?.json ?? {});
  return new Promise((done, reject) => {
    const req = httpRequest(u, {
      method,
      headers: body ? { 'content-type': type, 'content-length': Buffer.byteLength(body) } : {},
    }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > VIEW_MAX) { req.destroy(new Error(`comfy: answer larger than ${VIEW_MAX} bytes`)); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const type = String(res.headers['content-type'] ?? '');
        if (path.startsWith('/view') && res.statusCode === 200) return done({ status: 200, b64: buf.toString('base64'), type, bytes: buf.length });
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { json = { text: buf.toString('utf8').slice(0, 2000) }; }
        done({ status: res.statusCode ?? 0, json });
      });
      res.on('error', reject);
    });
    req.setTimeout(o.timeoutMs ?? 30_000, () => req.destroy(new Error('comfy: ComfyUI did not answer within 30 s')));
    req.on('error', (e) => {
      const code = e?.code;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EADDRNOTAVAIL') {
        reject(new Error(`ComfyUI is not running on this machine (nothing answering at ${base.host}: ${code}); its task casa-comfyui restarts it within 5 minutes`));
      } else reject(new Error(`comfy: ${String(e?.message ?? e).slice(0, 200)}`));
    });
    req.end(body ?? undefined);
  });
}

// ------------------------------------------------- generate_image tool ---
export const IMAGE_DESCRIPTION =
  'Generate an image with the local AI image generator (ComfyUI + FLUX.1-schnell on Devon\'s Home PC) and save it in Devon\'s Library. ' +
  'Tuned by default for laser engraving: the prompt is wrapped in a black-and-white line-art style and the result is thresholded to pure ' +
  'black and white (style "none" and bw false turn those off). Describe the subject plainly ("a cribbage board border of oak leaves"). ' +
  'Takes ~20-90 s. Returns the Library id and link. If the Home PC is asleep it fails saying so; wake true wakes it first (up to ~5 min; wake_pc says why if it cannot). ' +
  'download_to also copies the PNG to this machine so you can look at it.';

export function imageShape(z) {
  return {
    prompt: z.string().describe('What to draw'),
    project: z.string().optional().describe('Library project to file it under (default: this casa project\'s name), e.g. "Cribbage board"'),
    title: z.string().optional().describe('Library title (default: the start of the prompt)'),
    note: z.string().optional(),
    width: z.number().optional().describe('Pixels, 256-2048, rounded to 16 (default 1024)'),
    height: z.number().optional().describe('Pixels, 256-2048, rounded to 16 (default 1024)'),
    steps: z.number().optional().describe('Sampler steps (default 4, right for FLUX schnell; 1-50)'),
    seed: z.number().optional().describe('Seed for a repeatable image (default random; the one used is returned)'),
    model: z.string().optional().describe('Checkpoint file in ComfyUI (default flux1-schnell-fp8.safetensors)'),
    negative: z.string().optional().describe('Negative prompt (FLUX schnell at cfg 1 largely ignores it)'),
    cfg: z.number().optional().describe('CFG scale (default 1 for FLUX schnell)'),
    style: z.enum(['engraving', 'none']).optional().describe('engraving (default) wraps the prompt in the line-art style; none sends it as is'),
    bw: z.boolean().optional().describe('Threshold to pure black and white (default true)'),
    wake: z.boolean().optional().describe('Wake the Home PC if it is asleep (default false: fail saying it is asleep)'),
    download_to: z.string().optional().describe('Also copy the PNG to this path on this machine'),
  };
}

const sleep = (ms, signal) => new Promise((r, j) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); j(new Error('cancelled')); }, { once: true });
});
const reasonOf = (r) => {
  if (r.status === 404 && (!r.body || (r.body.error === 'not_found' && !r.body.reason))) return 'casa does not offer image generation (it needs updating, or this runner is unknown to it)';
  const b = r.body;
  return typeof b === 'object' && b ? `${b.reason ?? b.error ?? 'refused'} (HTTP ${r.status})` : `HTTP ${r.status}`;
};
export const JOB_WAIT_MS = 20 * 60_000;

/** Poll casa until the job is done or failed. */
async function waitJob(o, first) {
  const doCall = o.call ?? call;
  const net = (e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); };
  const id = first.id;
  const until = Date.now() + (o.waitMs ?? JOB_WAIT_MS);
  let j = first;
  while (j.state !== 'done' && j.state !== 'failed') {
    if (Date.now() > until) throw new Error(`job ${id} not finished after ${Math.round((o.waitMs ?? JOB_WAIT_MS) / 60_000)} min (last state: ${j.state}); it may still finish: check the Library`);
    await sleep(o.pollMs ?? 3000, o.signal);
    const s = await doCall(o.base, o.auth, 'POST', '/api/v1/imagegen/agent/job', { json: { sid: o.sid, id }, signal: o.signal, timeoutMs: 30_000 }).catch(net);
    if (s.status !== 200) throw new Error(`job ${id}: ${reasonOf(s)}`);
    j = s.body;
  }
  if (j.state === 'failed') throw new Error(`job ${id} failed: ${j.error}`);
  return j;
}
const ARG_KEYS = ['prompt', 'project', 'title', 'note', 'width', 'height', 'steps', 'seed', 'model', 'negative', 'cfg', 'style', 'bw', 'wake'];

/**
 * Submit, wait, report. Throws Error(reason) on any failure.
 * @param {{base:string, auth:string, sid:string, cwd:string, args:object, signal?:AbortSignal, call?:Function, pollMs?:number, waitMs?:number, download?:Function}} o
 */
export async function generateImage(o) {
  const a = o.args ?? {};
  const doCall = o.call ?? call;
  if (!String(a.prompt ?? '').trim()) throw new Error('prompt is required');
  const json = { sid: o.sid, ...Object.fromEntries(ARG_KEYS.filter((k) => a[k] !== undefined && a[k] !== null).map((k) => [k, a[k]])) };
  const net = (e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); };
  // casa may spend up to ~100 s waking the PC before it answers.
  const r = await doCall(o.base, o.auth, 'POST', '/api/v1/imagegen/agent/generate', { json, signal: o.signal, timeoutMs: 150_000 }).catch(net);
  if (r.status !== 201 && r.status !== 200) throw new Error(reasonOf(r));
  const j = await waitJob(o, r.body);
  const lines = [
    `Saved to Devon's Library: "${j.title}" (project ${j.project}), item ${j.item_id}: ${j.link}`,
    `seed ${j.params.seed}, ${j.params.width}x${j.params.height}, ${j.params.steps} steps, ${j.params.model}, style ${j.params.style}, ${j.params.bw ? 'black and white' : 'grayscale'}; ${Math.round((j.finished_at - j.created_at) / 1000)} s.`,
  ];
  if (a.download_to && o.download) {
    try { lines.push((await o.download({ id: j.item_id, download_to: a.download_to })).text); } catch (e) { lines.push(`(not copied to ${a.download_to}: ${String(e?.message ?? e)})`); }
  }
  return { text: lines.join('\n'), result: j };
}

// ------------------------------------------------------ comfy_run tool ---
export const RUN_DESCRIPTION =
  'Run ANY ComfyUI workflow (API format: in ComfyUI use "Save (API)") on the image machine (Devon\'s Home PC) and keep its output images in Devon\'s Library. ' +
  'For inpainting, img2img, ControlNet etc.: list input images in inputs ({name, path} from this machine or {name, library_id}); the workflow loads each by that ' +
  'name (a LoadImage node\'s "image": "<name>"). Returns the job, every output image and its Library id. save false keeps them out of the Library; ' +
  'download_dir copies the outputs to this machine. comfy_status lists the checkpoints installed. Fails saying so if the Home PC is asleep (wake true wakes it).';
export function runShape(z) {
  return {
    workflow: z.union([z.record(z.string(), z.any()), z.string()]).optional().describe('The API-format graph (object or JSON text); or give workflow_path'),
    workflow_path: z.string().optional().describe('A workflow JSON file on this machine (API format, or casa\'s {casa, prompt} files in workflows/)'),
    inputs: z.array(z.object({
      name: z.string().describe('The file name the workflow loads, e.g. "ref.png"'),
      path: z.string().optional().describe('An image on this machine'),
      library_id: z.string().optional().describe('Or a Library item id'),
      rev: z.union([z.string(), z.number()]).optional(),
    })).optional(),
    outputs: z.array(z.string()).optional().describe('Only these node ids\' images (default every output image)'),
    project: z.string().optional().describe('Library project (default: this casa project\'s name)'),
    title: z.string().optional(), note: z.string().optional(),
    save: z.boolean().optional().describe('Save outputs to the Library (default true)'),
    wake: z.boolean().optional().describe('Wake the Home PC if asleep (default false)'),
    download_dir: z.string().optional().describe('Also copy every output image into this folder on this machine'),
  };
}
export const STATUS_DESCRIPTION = 'The image machine\'s state: online or asleep, ComfyUI up, the checkpoints installed, jobs running.';

/** A POST whose answer is raw bytes (an output image). */
function fetchBytes(base, auth, path, json, signal) {
  return new Promise((done, reject) => {
    const u = new URL(path, base);
    const body = JSON.stringify(json);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'POST', signal, headers: { authorization: auth, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode ?? 0, data: Buffer.concat(chunks), filename: decodeURIComponent(String(res.headers['x-filename'] ?? '')) }));
      res.on('error', reject);
    });
    req.setTimeout(180_000, () => req.destroy(new Error('no answer from casa within 180 s')));
    req.on('error', reject);
    req.end(body);
  });
}

/** comfy_run: read the workflow and inputs here, run it through casa, wait, report (and copy outputs if asked). */
export async function runWorkflow(o) {
  const a = o.args ?? {};
  const doCall = o.call ?? call;
  const abs = (p) => (isAbsolute(p) ? p : resolve(o.cwd, p));
  let workflow = a.workflow;
  if (a.workflow_path) {
    if (workflow) throw new Error('give workflow or workflow_path, not both');
    try { workflow = JSON.parse(await readFile(abs(a.workflow_path), 'utf8')); } catch (e) { throw new Error(`could not read workflow_path ${abs(a.workflow_path)}: ${String(e?.message ?? e).slice(0, 200)}`); }
  }
  if (!workflow) throw new Error('workflow (or workflow_path) is required');
  const inputs = [];
  for (const i of a.inputs ?? []) {
    if (i?.path) {
      let data;
      try { data = await readFile(abs(i.path)); } catch { throw new Error(`input ${i.name}: no such file ${abs(i.path)}`); }
      inputs.push({ name: i.name, b64: data.toString('base64') });
    } else if (i?.library_id) inputs.push({ name: i.name, library_id: i.library_id, ...(i.rev !== undefined ? { rev: i.rev } : {}) });
    else throw new Error(`input ${i?.name ?? '?'}: give path or library_id`);
  }
  const json = { sid: o.sid, workflow, ...(inputs.length ? { inputs } : {}),
    ...Object.fromEntries(['outputs', 'project', 'title', 'note', 'save', 'wake'].filter((k) => a[k] !== undefined && a[k] !== null).map((k) => [k, a[k]])) };
  const r = await doCall(o.base, o.auth, 'POST', '/api/v1/imagegen/agent/run', { json, signal: o.signal, timeoutMs: 180_000 })
    .catch((e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); });
  if (r.status !== 201 && r.status !== 200) throw new Error(reasonOf(r));
  const j = await waitJob(o, r.body);
  const lines = [`Job ${j.id} done in ${Math.round((j.finished_at - j.created_at) / 1000)} s: ${j.outputs.length} image(s).`];
  for (const [i, out] of j.outputs.entries()) {
    lines.push(`- [${i}] node ${out.node}: ${out.filename}${out.item_id ? `, Library item ${out.item_id}: ${out.link}` : ' (not saved)'}`);
  }
  if (a.download_dir) {
    const dir = abs(a.download_dir);
    await mkdir(dir, { recursive: true });
    for (const [i, out] of j.outputs.entries()) {
      const b = await (o.fetchBytes ?? fetchBytes)(o.base, o.auth, '/api/v1/imagegen/agent/output', { sid: o.sid, id: j.id, index: i }, o.signal);
      if (b.status !== 200) { lines.push(`  (output ${i} not copied: HTTP ${b.status})`); continue; }
      const target = join(dir, basename(out.filename));
      await writeFile(`${target}.part`, b.data); await rename(`${target}.part`, target);
      lines.push(`  copied to ${target}`);
    }
  }
  return { text: lines.join('\n'), result: j };
}

export async function imageStatus(o) {
  const doCall = o.call ?? call;
  const r = await doCall(o.base, o.auth, 'POST', '/api/v1/imagegen/agent/status', { json: { sid: o.sid }, signal: o.signal, timeoutMs: 60_000 })
    .catch((e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); });
  if (r.status !== 200) throw new Error(reasonOf(r));
  const b = r.body;
  return { text: `${b.machine}: ${b.online ? 'online' : 'ASLEEP/OFFLINE'}; ComfyUI ${b.comfy ? 'up' : `DOWN${b.error ? ` (${b.error})` : ''}`}; ${b.active} job(s) running.` +
    (b.models?.length ? `\nCheckpoints: ${b.models.join(', ')}` : ''), result: b };
}
