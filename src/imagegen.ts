/*
 * casa's image generator (docs/image-gen.md): ComfyUI + FLUX.1-schnell on one
 * runner machine (CASA_IMAGEGEN_RUNNER, default homepc), usable by ANY casa
 * manager or worker on ANY runner, and by Devon.
 *
 * ComfyUI listens on 127.0.0.1 on that machine and has no authentication, so
 * casa never reaches it over the LAN: every call goes through that machine's
 * casa runner link (runner op `comfy`, feature comfy1, runner/src/comfy.mjs),
 * which allows only the few endpoints used here.
 *
 * A job: validate -> (wake the machine if asked) -> check ComfyUI and the
 * model -> POST /prompt with the workflow (workflows/flux-schnell-engraving.json)
 * -> poll /history -> fetch the PNG -> save it in the Library (Devon-only,
 * the project the caller names) -> free ComfyUI's memory when nothing else is
 * waiting. Jobs live in memory; a casa restart loses them, and an unknown id
 * says so. Nothing is ever queued silently: an asleep machine is an immediate
 * 503 with the reason unless the caller asked to wake it.
 *
 * GPU lease (docs/image-3d-harness.md §3.3): before POST /prompt a job takes
 * a renewable lease `imagegen:<job id>` from the harness daemon (`deps.lease`,
 * src/harness.ts). While the harness holds the GPU the job stays `queued`
 * with `waiting_for` naming the holder, within its usual timeout. If the
 * harness cannot be asked (daemon down or not installed, old runner) the job
 * goes ahead exactly as before and `gpu_lease` and the log say so: a dead
 * daemon has no running engines, and ComfyUI's own queue serialises ComfyUI
 * jobs. The lease is renewed while the job runs and released after /free.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { Library } from './library.js';

export const DEFAULT_RUNNER = 'homepc';
export const WORKFLOW_FILE = new URL('../workflows/flux-schnell-engraving.json', import.meta.url);
/** The job waits in the background (the agent polls it), so it can give a cold boot time: 5 min, like the Wake button. */
export const WAKE_WAIT_MS = 5 * 60_000;
export const JOB_TIMEOUT_MS = 15 * 60_000;
/** How long the machine (or ComfyUI) may be unreachable mid-job before the job fails. */
export const GONE_GRACE_MS = 90_000;
export const MAX_ACTIVE = 8;
export const KEEP_MS = 24 * 3600_000;
export const KEEP_MAX = 200;
export const LEASE_TTL_S = 120;
/** Renew the lease this often while ComfyUI works (well inside its TTL). */
export const LEASE_RENEW_MS = 20_000;
const ACTIVE = new Set(['waking', 'starting', 'uploading', 'queued', 'running', 'saving']);

export type JobState = 'waking' | 'starting' | 'uploading' | 'queued' | 'running' | 'saving' | 'done' | 'failed';
export interface Params {
  prompt: string; negative: string; width: number; height: number; steps: number; seed: number; cfg: number;
  model: string; style: 'engraving' | 'none'; bw: boolean;
}
/** One image the job produced: where it is in ComfyUI and, once saved, in the Library. */
export interface Output {
  node: string; filename: string; subfolder: string; type: string;
  item_id: string | null; rev: number | null; link: string | null; bytes: number | null;
}
export interface Job {
  id: string; kind: 'generate' | 'run'; state: JobState; error: string | null; runner: string; owner: string;
  project: string; title: string; note: string; saved_by: string; save: boolean;
  /** generate only. */
  params: Params | null;
  prompt_id: string | null; position: number | null;
  created_at: number; finished_at: number | null;
  outputs: Output[];
  /** The first saved output (generate: the image). */
  item_id: string | null; rev: number | null; link: string | null;
  /** While queued behind the harness: "waiting for harness job hj_…/step shape". */
  waiting_for: string | null;
  /** "held", or "not used: <reason>" when the harness could not be asked (§3.3); null before the job reaches the GPU. */
  gpu_lease: string | null;
}
/** An input image for a workflow: given as bytes, or read from the Library. */
export interface InputFile { name: string; data: Buffer }
interface Pending { graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>; inputs: InputFile[]; saveNodes: string[] | null }

interface Workflow {
  casa: {
    model: string; defaults: { width: number; height: number; steps: number; cfg: number; threshold: number };
    style: { prefix: string; suffix: string; negative: string };
    inputs: Record<string, [string, string]>;
    outputs: Record<'bw' | 'raw', { save: string; nodes: string[] }>;
  };
  prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
}

export class ImagegenError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** What the image generator needs from the runner hub (src/claude.ts ClaudeHub). */
export interface ImageHub {
  online(runner: string): boolean;
  features(runner: string): string[];
  request<T = unknown>(runner: string, op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  wakeRunner?(runner: string, by: string): Promise<unknown>;
  /** "Home PC" for homepc, for the messages. */
  machine?(runner: string): string | null;
}

/** The harness's GPU lease (src/harness.ts Harness.lease); each call answers null when the harness cannot be asked. */
export interface GpuLease {
  acquire(holder: string, ttl_s: number): Promise<{ granted: boolean; position?: number | null; holder_ahead?: string | null } | null>;
  renew(holder: string, ttl_s: number): Promise<unknown>;
  release(holder: string): Promise<void>;
}

export interface ImagegenDeps {
  hub: ImageHub; library: Library; publicBase: string;
  lease?: GpuLease;
  runner?: string; workflow?: Workflow;
  now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number;
  wakeWaitMs?: number; timeoutMs?: number; goneGraceMs?: number;
  log?: (m: string) => void;
}

export function loadWorkflow(file: URL | string = WORKFLOW_FILE): Workflow {
  const w = JSON.parse(readFileSync(file, 'utf8')) as Workflow;
  if (!w?.casa?.inputs || !w.prompt) throw new Error(`image workflow ${String(file)} has no casa/prompt section`);
  for (const [k, [node, input]] of Object.entries(w.casa.inputs)) {
    if (!w.prompt[node] || !(input in w.prompt[node]!.inputs)) throw new Error(`image workflow: input ${k} points at ${node}.${input}, which is not in the graph`);
  }
  return w;
}

const bad = (m: string) => new ImagegenError(400, 'invalid', m);
const num = (v: unknown, what: string, lo: number, hi: number, dflt: number, int = true): number => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || (int && !Number.isInteger(n)) || n < lo || n > hi) throw bad(`${what} must be ${int ? 'a whole number' : 'a number'} from ${lo} to ${hi}`);
  return n;
};
const text = (v: unknown, what: string, max: number): string => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw bad(`${what} must be text`);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (s.length > max) throw bad(`${what} is ${s.length} characters; at most ${max}`);
  return s;
};
const size = (v: unknown, what: string, dflt: number) => Math.round(num(v, what, 256, 2048, dflt) / 16) * 16;

/** Caller's body -> checked parameters (400 with the reason on anything wrong). */
export function parseParams(b: Record<string, unknown>, w: Workflow, rand: () => number = () => randomBytes(4).readUInt32BE(0)): Params {
  const prompt = text(b.prompt, 'prompt', 4000);
  if (!prompt) throw bad('prompt is required');
  const style = b.style === undefined || b.style === null ? 'engraving' : b.style;
  if (style !== 'engraving' && style !== 'none') throw bad('style must be "engraving" or "none"');
  if (b.bw !== undefined && b.bw !== null && typeof b.bw !== 'boolean') throw bad('bw must be true or false');
  const model = text(b.model, 'model', 200) || w.casa.model;
  if (!/^[\w .()+-]+\.(safetensors|ckpt|sft)$/i.test(model) || model.includes('..')) throw bad('model must be a checkpoint file name in ComfyUI (e.g. flux1-schnell-fp8.safetensors)');
  const d = w.casa.defaults;
  return {
    prompt, negative: text(b.negative, 'negative', 2000), style,
    width: size(b.width, 'width', d.width), height: size(b.height, 'height', d.height),
    steps: num(b.steps, 'steps', 1, 50, d.steps), seed: num(b.seed, 'seed', 0, 2 ** 48, rand()),
    cfg: num(b.cfg, 'cfg', 0, 30, d.cfg, false), model, bw: b.bw !== false,
  };
}

/** The ComfyUI API graph for these parameters. */
export function buildGraph(p: Params, w: Workflow): Record<string, unknown> {
  const g = JSON.parse(JSON.stringify(w.prompt)) as Workflow['prompt'];
  const st = w.casa.style;
  const set = (k: string, v: unknown) => { const [node, input] = w.casa.inputs[k]!; g[node]!.inputs[input] = v; };
  set('model', p.model);
  set('prompt', p.style === 'engraving' ? `${st.prefix}${p.prompt}${st.suffix}` : p.prompt);
  set('negative', [p.style === 'engraving' ? st.negative : '', p.negative].filter(Boolean).join(', '));
  set('width', p.width); set('height', p.height); set('seed', p.seed); set('steps', p.steps); set('cfg', p.cfg);
  set('threshold', w.casa.defaults.threshold);
  for (const n of w.casa.outputs[p.bw ? 'raw' : 'bw'].nodes) delete g[n];
  return g;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'image';
export const MAX_INPUTS = 8;
export const MAX_INPUT_BYTES = 24 * 1024 * 1024;
export const MAX_OUTPUTS = 16;
export const MAX_NODES = 500;
const INPUT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.(png|jpe?g|webp)$/i;
const NODE_ID = /^[A-Za-z0-9_:.-]{1,40}$/;

/** A caller's ComfyUI API-format graph, checked for shape (not content: ComfyUI validates that). */
export function checkGraph(v: unknown): Pending['graph'] {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { throw bad('workflow is not valid JSON'); } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('workflow must be a ComfyUI API-format graph: {"<node id>": {"class_type": ..., "inputs": {...}}, ...} (in ComfyUI: Save (API))');
  const o = v as Record<string, unknown>;
  // A file saved with the UI's plain "Save" has nodes/links, not this format.
  if (Array.isArray(o.nodes) && Array.isArray(o.links)) throw bad('that is a ComfyUI UI workflow; export it with "Save (API)" (API format) instead');
  // Our own workflow files wrap the graph as {casa, prompt}.
  const g = (o.prompt && typeof o.prompt === 'object' && !Array.isArray(o.prompt) && o.casa ? o.prompt : o) as Record<string, any>;
  const ids = Object.keys(g);
  if (!ids.length) throw bad('workflow has no nodes');
  if (ids.length > MAX_NODES) throw bad(`workflow has ${ids.length} nodes; at most ${MAX_NODES}`);
  for (const id of ids) {
    const n = g[id];
    if (!NODE_ID.test(id) || !n || typeof n !== 'object' || typeof n.class_type !== 'string' || !n.inputs || typeof n.inputs !== 'object') {
      throw bad(`workflow node "${id.slice(0, 40)}" is not {class_type, inputs}: use ComfyUI's API format (Save (API))`);
    }
  }
  return JSON.parse(JSON.stringify(g));
}

export class ImageGen {
  readonly runner: string;
  readonly jobs = new Map<string, Job>();
  private readonly pending = new Map<string, Pending>();
  private readonly w: Workflow;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly d: ImagegenDeps) {
    this.runner = d.runner || DEFAULT_RUNNER;
    this.w = d.workflow ?? loadWorkflow();
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private label() { return `${this.d.hub.machine?.(this.runner) ?? this.runner} (${this.runner})`; }

  private comfy<T = any>(method: string, path: string, json?: unknown, timeoutMs = 45_000, extra?: Record<string, unknown>): Promise<T> {
    return this.d.hub.request<T>(this.runner, 'comfy', { method, path, ...(json === undefined ? {} : { json }), ...extra }, timeoutMs);
  }

  /** Is the machine there, is its runner new enough, is ComfyUI up, which checkpoints does it have. */
  async status(): Promise<{ runner: string; machine: string; online: boolean; comfy: boolean; models: string[]; error: string | null; active: number }> {
    const base = { runner: this.runner, machine: this.label(), active: this.active().length };
    if (!this.d.hub.online(this.runner)) return { ...base, online: false, comfy: false, models: [], error: `${this.label()} is asleep or offline` };
    try { return { ...base, online: true, comfy: true, models: await this.models(), error: null }; } catch (e) {
      return { ...base, online: true, comfy: false, models: [], error: (e as Error).message };
    }
  }

  private async models(): Promise<string[]> {
    if (!this.d.hub.features(this.runner).includes('comfy1')) throw new ImagegenError(409, 'runner_needs_update', `${this.label()}'s casa runner predates the image generator; update it first`);
    let r: { status: number; json: any };
    try { r = await this.comfy('GET', '/object_info/CheckpointLoaderSimple'); } catch (e) {
      throw new ImagegenError(503, 'comfyui_down', `ComfyUI on ${this.label()} is not reachable: ${String((e as Error).message).slice(0, 300)}`);
    }
    const list = r?.json?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
    if (r?.status !== 200 || !Array.isArray(list)) throw new ImagegenError(502, 'comfyui_error', `ComfyUI on ${this.label()} answered HTTP ${r?.status} with no checkpoint list`);
    return list.map(String);
  }

  active(): Job[] { return [...this.jobs.values()].filter((j) => ACTIVE.has(j.state)); }

  get(id: string): Job | null { return this.jobs.get(id) ?? null; }

  /** Common checks and the job record; the caller's own checks have passed. */
  private async open(kind: Job['kind'], body: Record<string, unknown>, who: { owner: string; saved_by: string; project: string }, title: string, p: Params | null, pend: Pending): Promise<Job> {
    const project = text(body.project, 'project', 120) || who.project;
    if (!project) throw bad('project is required: the Library project to file the image under');
    const note = text(body.note, 'note', 2000);
    if (body.wake !== undefined && typeof body.wake !== 'boolean') throw bad('wake must be true or false');
    if (body.save !== undefined && typeof body.save !== 'boolean') throw bad('save must be true or false');
    if (this.active().length >= MAX_ACTIVE) throw new ImagegenError(429, 'busy', `${MAX_ACTIVE} image jobs are already running or waiting; try again when one finishes`);
    const online = this.d.hub.online(this.runner);
    if (!online && !(body.wake === true && this.d.hub.wakeRunner)) {
      throw new ImagegenError(503, 'imagegen_offline', `${this.label()} is asleep or offline: nothing was queued. Wake it (casa's Wake button, or ask again with wake: true) and try again.`);
    }
    if (online) { if (p) await this.check(p.model); else await this.models(); }
    this.prune();
    const job: Job = {
      id: randomBytes(8).toString('hex'), kind, state: online ? 'starting' : 'waking', error: null, runner: this.runner, owner: who.owner,
      project, title, note, saved_by: who.saved_by, save: body.save !== false, params: p, prompt_id: null, position: null,
      created_at: this.now(), finished_at: null, outputs: [], item_id: null, rev: null, link: null, waiting_for: null, gpu_lease: null,
    };
    this.jobs.set(job.id, job);
    this.pending.set(job.id, pend);
    void this.run(job).catch((e) => this.fail(job, `casa: ${String((e as Error)?.message ?? e).slice(0, 300)}`)).finally(() => {
      this.pending.delete(job.id);
      if (job.gpu_lease === 'held') void this.d.lease!.release(`imagegen:${job.id}`).catch(() => {});
    });
    return job;
  }

  /**
   * Text to image with the built-in workflow. Throws ImagegenError at once for
   * bad parameters, an asleep machine (unless `wake`), an old runner, ComfyUI
   * down or an unknown model. Otherwise returns the job; it runs on in the background.
   */
  async generate(body: Record<string, unknown>, who: { owner: string; saved_by: string; project: string }): Promise<Job> {
    const p = parseParams(body, this.w);
    const title = text(body.title, 'title', 200) || (p.prompt.length > 60 ? `${p.prompt.slice(0, 59)}…` : p.prompt);
    const save = this.w.casa.outputs[p.bw ? 'bw' : 'raw'].save;
    return this.open('generate', { ...body, save: true }, who, title, p, { graph: buildGraph(p, this.w) as Pending['graph'], inputs: [], saveNodes: [save] });
  }

  /**
   * Any ComfyUI API-format workflow. `inputs` are images the graph loads by
   * name (a LoadImage node's "image": "<name>"): each is uploaded to ComfyUI
   * as casa_<job>_<name> and the graph's references are rewritten to that.
   * `outputs` (node ids) limits which nodes' images are kept; default every
   * output image. `save: false` keeps them in ComfyUI only (fetch them with
   * output()).
   */
  async runWorkflow(body: Record<string, unknown>, inputs: InputFile[], who: { owner: string; saved_by: string; project: string }): Promise<Job> {
    const graph = checkGraph(body.workflow);
    if (inputs.length > MAX_INPUTS) throw bad(`at most ${MAX_INPUTS} input images`);
    const names = new Set<string>();
    for (const f of inputs) {
      if (!INPUT_NAME.test(f.name)) throw bad(`input name "${f.name.slice(0, 80)}" must be a plain file name ending .png, .jpg or .webp`);
      if (names.has(f.name.toLowerCase())) throw bad(`input ${f.name} is given twice`);
      names.add(f.name.toLowerCase());
      if (!f.data.length) throw bad(`input ${f.name} is empty`);
      if (f.data.length > MAX_INPUT_BYTES) throw bad(`input ${f.name} is ${Math.round(f.data.length / 1048576)} MB; at most ${MAX_INPUT_BYTES / 1048576} MB`);
      const used = Object.values(graph).some((n) => Object.values(n.inputs).some((v) => v === f.name));
      if (!used) throw bad(`input ${f.name} is not used by the workflow (no node input is exactly "${f.name}")`);
    }
    let saveNodes: string[] | null = null;
    if (body.outputs !== undefined && body.outputs !== null) {
      if (!Array.isArray(body.outputs) || !body.outputs.length || body.outputs.some((x) => typeof x !== 'string' && typeof x !== 'number')) throw bad('outputs must be a list of node ids');
      saveNodes = body.outputs.map(String);
      for (const n of saveNodes) if (!graph[n]) throw bad(`outputs: the workflow has no node ${n}`);
    }
    const title = text(body.title, 'title', 200) || 'ComfyUI workflow';
    return this.open('run', body, who, title, null, { graph, inputs, saveNodes });
  }

  /** One output image's bytes, straight from ComfyUI (the job's machine must be up). */
  async output(job: Job, index: number): Promise<{ data: Buffer; filename: string }> {
    const o = job.outputs[index];
    if (!o) throw new ImagegenError(404, 'not_found', `job ${job.id} has no output ${index} (it has ${job.outputs.length})`);
    if (!this.d.hub.online(this.runner)) throw new ImagegenError(503, 'imagegen_offline', `${this.label()} is asleep or offline`);
    const v = await this.view(o);
    return { data: v, filename: o.filename };
  }

  private async view(o: Output): Promise<Buffer> {
    const qs = new URLSearchParams({ filename: o.filename, subfolder: o.subfolder, type: o.type });
    const v = await this.comfy<{ status: number; b64?: string }>('GET', `/view?${qs.toString()}`, undefined, 120_000);
    if (v.status !== 200 || !v.b64) throw new ImagegenError(502, 'comfyui_error', `could not fetch ${o.filename} from ComfyUI (HTTP ${v.status})`);
    return Buffer.from(v.b64, 'base64');
  }

  private async check(model: string) {
    const models = await this.models();
    if (!models.includes(model)) throw new ImagegenError(400, 'unknown_model', `ComfyUI on ${this.label()} has no checkpoint ${model}; it has: ${models.join(', ') || 'none'}`);
  }

  private fail(job: Job, why: string) {
    if (!ACTIVE.has(job.state)) return;
    job.state = 'failed'; job.error = why; job.finished_at = this.now();
    this.d.log?.(`imagegen: job ${job.id} failed: ${why}`);
  }

  private async run(job: Job) {
    const pend = this.pending.get(job.id)!;
    if (job.state === 'waking') {
      await this.d.hub.wakeRunner!(this.runner, `${job.owner} (image)`).catch((e) => { throw new ImagegenError(503, 'wake_failed', String((e as Error).message)); });
      const until = this.now() + (this.d.wakeWaitMs ?? WAKE_WAIT_MS);
      while (!this.d.hub.online(this.runner)) {
        if (this.now() > until) return this.fail(job, `${this.label()} did not come online within ${Math.round((this.d.wakeWaitMs ?? WAKE_WAIT_MS) / 1000)} s; nothing was queued. wake_pc says why (asleep/off vs awake with its casa runner not running)`);
        await this.sleep(2000);
      }
      job.state = 'starting';
      // ComfyUI starts at logon with its task; give it a moment after a wake.
      const comfyUntil = this.now() + (this.d.goneGraceMs ?? GONE_GRACE_MS);
      for (;;) {
        try { if (job.params) await this.check(job.params.model); else await this.models(); break; } catch (e) {
          if (e instanceof ImagegenError && e.code === 'comfyui_down' && this.now() < comfyUntil) { await this.sleep(3000); continue; }
          return this.fail(job, (e as Error).message);
        }
      }
    }
    const graph = pend.graph;
    if (pend.inputs.length) {
      job.state = 'uploading';
      for (const f of pend.inputs) {
        const name = `casa_${job.id}_${f.name}`;
        const u = await this.comfy<{ status: number; json: any }>('POST', '/upload/image', undefined, 120_000, { upload: { filename: name, b64: f.data.toString('base64'), overwrite: true } });
        if (u.status !== 200 || !u.json?.name) return this.fail(job, `ComfyUI refused input ${f.name} (HTTP ${u.status}): ${JSON.stringify(u.json ?? {}).slice(0, 200)}`);
        const ref = u.json.subfolder ? `${u.json.subfolder}/${u.json.name}` : String(u.json.name);
        for (const n of Object.values(graph)) for (const [k, v] of Object.entries(n.inputs)) if (v === f.name) n.inputs[k] = ref;
      }
      pend.inputs = [];
    }
    if (!(await this.takeLease(job))) return;
    const r = await this.comfy<{ status: number; json: any }>('POST', '/prompt', { prompt: graph, client_id: `casa-${job.id}` });
    if (r.status !== 200 || !r.json?.prompt_id) {
      const ne = r.json?.node_errors && Object.entries(r.json.node_errors as Record<string, any>).flatMap(([id, n]) => (n.errors ?? []).map((x: any) => `node ${id} ${n.class_type}: ${x.message} ${x.details ?? ''}`.trim()));
      return this.fail(job, `ComfyUI refused the job (HTTP ${r.status}): ${r.json?.error?.message ?? 'no reason'}${ne?.length ? `; ${ne.join('; ')}` : ''}`.slice(0, 900));
    }
    job.prompt_id = String(r.json.prompt_id);
    job.state = 'queued';
    const deadline = job.created_at + (this.d.timeoutMs ?? JOB_TIMEOUT_MS);
    let goneSince: number | null = null; let missing = 0; let renewed = this.now();
    for (;;) {
      await this.sleep(this.d.pollMs ?? 2000);
      if (job.gpu_lease === 'held' && this.now() - renewed >= LEASE_RENEW_MS) {
        renewed = this.now();
        void this.d.lease!.renew(`imagegen:${job.id}`, LEASE_TTL_S).catch(() => {});
      }
      if (this.now() > deadline) return this.fail(job, `not finished within ${Math.round((this.d.timeoutMs ?? JOB_TIMEOUT_MS) / 60_000)} min (ComfyUI may still be working on it on ${this.label()})`);
      let h: { status: number; json: any };
      try { h = await this.comfy('GET', `/history/${job.prompt_id}`); goneSince = null; } catch (e) {
        goneSince ??= this.now();
        if (this.now() - goneSince > (this.d.goneGraceMs ?? GONE_GRACE_MS)) {
          return this.fail(job, this.d.hub.online(this.runner) ? `ComfyUI stopped answering during the job: ${String((e as Error).message).slice(0, 200)}` : `${this.label()} went offline (asleep?) during the job`);
        }
        continue;
      }
      const entry = h.json?.[job.prompt_id];
      if (!entry) {
        const q = await this.comfy<{ status: number; json: any }>('GET', '/queue').catch(() => null);
        const at = (l: unknown) => (Array.isArray(l) ? l.findIndex((x) => Array.isArray(x) && x[1] === job.prompt_id) : -1);
        const run = q ? at(q.json?.queue_running) : -1;
        const pendAt = q ? at(q.json?.queue_pending) : -1;
        if (run >= 0) { job.state = 'running'; job.position = null; missing = 0; }
        else if (pendAt >= 0) { job.state = 'queued'; job.position = pendAt + 1; missing = 0; }
        else if (q && ++missing >= 3) return this.fail(job, 'ComfyUI no longer has the job (it restarted?); nothing was saved');
        continue;
      }
      const st = entry.status ?? {};
      if (st.status_str === 'error') {
        const m = (st.messages ?? []).find((x: any) => Array.isArray(x) && x[0] === 'execution_error')?.[1];
        return this.fail(job, `ComfyUI failed: ${m ? `node ${m.node_id ?? '?'} ${m.node_type ?? ''}: ${m.exception_message ?? ''}`.trim() : 'no reason given'}`.slice(0, 900));
      }
      if (!st.completed && st.status_str !== 'success') continue;
      return this.finish(job, entry.outputs ?? {}, pend.saveNodes);
    }
  }

  /**
   * The harness's GPU lease (§3.3). Waits, visibly queued, while the harness
   * holds the GPU; goes ahead (recorded) when the harness cannot be asked.
   * false = the job failed (timed out waiting).
   */
  private async takeLease(job: Job): Promise<boolean> {
    const lease = this.d.lease;
    if (!lease) return true;
    const holder = `imagegen:${job.id}`;
    const deadline = job.created_at + (this.d.timeoutMs ?? JOB_TIMEOUT_MS);
    for (;;) {
      const v = await lease.acquire(holder, LEASE_TTL_S).catch(() => null);
      if (!v) {
        job.gpu_lease = 'not used: the harness on this machine could not be asked (see the casa log); going ahead as before';
        job.waiting_for = null;
        this.d.log?.(`imagegen: job ${job.id} goes ahead without the harness GPU lease`);
        return true;
      }
      if (v.granted) { job.gpu_lease = 'held'; job.waiting_for = null; return true; }
      const ahead = v.holder_ahead ? (/^job /.test(v.holder_ahead) ? `harness ${v.holder_ahead}` : v.holder_ahead) : 'the harness';
      job.state = 'queued'; job.position = v.position ?? null; job.waiting_for = `waiting for ${ahead}`;
      if (this.now() > deadline) {
        await lease.release(holder).catch(() => {});
        this.fail(job, `not started within ${Math.round((this.d.timeoutMs ?? JOB_TIMEOUT_MS) / 60_000)} min: the GPU stayed with ${ahead}; nothing was sent to ComfyUI`);
        return false;
      }
      await this.sleep(Math.max(this.d.pollMs ?? 3000, 1));
    }
  }

  /** Collect the images, save them to the Library (unless save: false), free the GPU. */
  private async finish(job: Job, outs: Record<string, { images?: { filename?: string; subfolder?: string; type?: string }[] }>, only: string[] | null) {
    const all: Output[] = [];
    for (const [node, o] of Object.entries(outs)) {
      if (only && !only.includes(node)) continue;
      for (const im of o.images ?? []) if (im?.filename) all.push({ node, filename: String(im.filename), subfolder: String(im.subfolder ?? ''), type: String(im.type ?? 'output'), item_id: null, rev: null, link: null, bytes: null });
    }
    // Saved images first; previews ('temp') only when nothing was saved.
    const saved = all.filter((o) => o.type === 'output');
    job.outputs = (saved.length ? saved : all).slice(0, MAX_OUTPUTS);
    if (!job.outputs.length) return this.fail(job, `ComfyUI finished but returned no image${only ? ` from node(s) ${only.join(', ')}` : ' (does the workflow have a SaveImage node?)'}`);
    if (job.save) {
      job.state = 'saving';
      const p = job.params;
      const many = job.outputs.length > 1;
      for (const [i, o] of job.outputs.entries()) {
        const buf = await this.view(o);
        const title = many ? `${job.title} (${i + 1})` : job.title;
        const what = p
          ? `AI image (${p.model}, seed ${p.seed}, ${p.width}x${p.height}, ${p.steps} steps, cfg ${p.cfg}, style ${p.style}${p.bw ? ', black and white' : ''}). Prompt: ${p.prompt}`
          : `ComfyUI workflow output, node ${o.node} (${o.filename}).`;
        const ext = (o.filename.match(/\.(png|jpe?g|webp|gif)$/i)?.[0] ?? '.png').toLowerCase();
        const out = await this.d.library.save(Readable.from([buf]), {
          filename: `${slug(title)}${p ? `-${p.seed}` : `-${i + 1}`}${ext}`, project: job.project, title, note: [job.note, what].filter(Boolean).join('\n').slice(0, 2000),
          tags: ['ai-image', ...(p ? [p.model.replace(/\.[^.]+$/, ''), ...(p.style === 'engraving' ? ['engraving'] : [])] : ['comfyui'])], saved_by: job.saved_by,
        }, buf.length);
        Object.assign(o, { item_id: out.item.id, rev: out.rev.n, link: `${this.d.publicBase || ''}/#library/${out.item.id}`, bytes: buf.length });
      }
      Object.assign(job, { item_id: job.outputs[0]!.item_id, rev: job.outputs[0]!.rev, link: job.outputs[0]!.link });
    }
    job.state = 'done'; job.finished_at = this.now();
    this.d.log?.(`imagegen: job ${job.id} done, ${job.outputs.length} image(s)${job.save ? `, saved as ${job.outputs.map((o) => o.item_id).join(', ')}` : ''} for ${job.saved_by}`);
    // Gentle on Devon's PC: give the GPU back once nothing else is waiting.
    // (With save: false the images stay in ComfyUI's output folder to fetch.)
    if (!this.active().length) await this.comfy('POST', '/free', { unload_models: true, free_memory: true }).catch(() => {});
  }

  private prune() {
    const old = this.now() - KEEP_MS;
    for (const j of this.jobs.values()) if (!ACTIVE.has(j.state) && (j.finished_at ?? 0) < old) this.jobs.delete(j.id);
    const done = [...this.jobs.values()].filter((j) => !ACTIVE.has(j.state));
    while (this.jobs.size > KEEP_MAX && done.length) this.jobs.delete(done.shift()!.id);
  }
}

/** What a caller sees of a job. */
export function jobView(j: Job) {
  const { owner: _o, ...rest } = j;
  return rest;
}
