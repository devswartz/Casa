/*
 * casa's image generator (src/imagegen.ts, src/imagegen-routes.ts,
 * docs/image-gen.md) against a FAKE runner hub whose `comfy` op plays
 * ComfyUI, and the REAL runner client (runner/src/comfy.mjs) over HTTP.
 *
 * Asserted: the workflow file is sound and the graph is filled from the
 * parameters; bad parameters are refused before anything is sent; an asleep
 * machine is a 503 with nothing queued, or is woken when asked; ComfyUI down,
 * an old runner and an unknown model are said plainly; a job goes queued ->
 * running -> saved in the Library with the caller's project and casa's
 * saved_by; ComfyUI errors and a lost job fail visibly; arbitrary workflows
 * upload their inputs (from bytes or the Library) and rewrite references;
 * auth is the runner bearer + a team session of that runner, Devon's routes
 * are admin only, and the preHandler bypass is exact.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import Fastify from 'fastify';

const { Library } = await import('../dist/library.js');
const { ImageGen, loadWorkflow, parseParams, buildGraph, checkGraph } = await import('../dist/imagegen.js');
const { registerImagegenRoutes, isAgentImagegenPath } = await import('../dist/imagegen-routes.js');
const { generateImage, runWorkflow } = await import('../runner/src/comfy.mjs');

const W = loadWorkflow();
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
const PID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

/** A fake hub: `comfy` answers like ComfyUI; o shapes it. */
function fakeHub(o = {}) {
  const calls = [];
  const h = {
    calls, up: o.online ?? true, feats: o.features ?? ['comfy1'], polls: 0, woke: 0, uploads: [],
    online: () => h.up, features: () => (h.up ? h.feats : []), machine: () => 'Home PC',
    wakeRunner: async () => { h.woke++; if (o.wakes !== false) setTimeout(() => { h.up = true; }, 5); return {}; },
    async request(runner, op, a) {
      calls.push({ runner, op, ...a });
      if (!h.up) throw new Error(`runner ${runner} is offline`);
      if (o.comfyDown) throw new Error('ComfyUI is not running on this machine (nothing answering at 127.0.0.1:8188: ECONNREFUSED)');
      const p = a.path;
      if (p === '/object_info/CheckpointLoaderSimple') return { status: 200, json: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [['flux1-schnell-fp8.safetensors', 'sdxl.safetensors']] } } } } };
      if (p === '/upload/image') { h.uploads.push(a.upload); return { status: 200, json: { name: a.upload.filename, subfolder: '', type: 'input' } }; }
      if (p === '/prompt') {
        if (o.refuse) return { status: 400, json: { error: { message: 'Prompt outputs failed validation' }, node_errors: { 4: { class_type: 'EmptySD3LatentImage', errors: [{ message: 'Value too big', details: 'width' }] } } } };
        h.graph = a.json.prompt; return { status: 200, json: { prompt_id: PID, number: 1 } };
      }
      if (p === '/queue') {
        if (o.lost) return { status: 200, json: { queue_running: [], queue_pending: [] } };
        return { status: 200, json: { queue_running: h.polls > 1 ? [[1, PID]] : [], queue_pending: h.polls <= 1 ? [[1, PID]] : [] } };
      }
      if (p.startsWith('/history/')) {
        h.polls++;
        if (o.lost || h.polls < 3) return { status: 200, json: {} };
        if (o.execError) return { status: 200, json: { [PID]: { status: { status_str: 'error', completed: false, messages: [['execution_error', { node_id: '5', node_type: 'KSampler', exception_message: 'CUDA out of memory' }]] }, outputs: {} } } };
        const saveNodes = Object.entries(h.graph).filter(([, n]) => n.class_type === 'SaveImage').map(([id]) => id);
        return { status: 200, json: { [PID]: { status: { status_str: 'success', completed: true }, outputs: Object.fromEntries(saveNodes.map((id) => [id, { images: [{ filename: `casa/n${id}_00001_.png`.split('/')[1], subfolder: 'casa', type: 'output' }] }])) } } };
      }
      if (p.startsWith('/view?')) return { status: 200, b64: PNG.toString('base64'), type: 'image/png', bytes: PNG.length };
      if (p === '/free') { h.freed = true; return { status: 200, json: {} }; }
      throw new Error(`unexpected ${p}`);
    },
  };
  return h;
}
function make(o = {}) {
  const data = mkdtempSync(join(tmpdir(), 'imagegen-'));
  const library = new Library({ dataDir: data, freeBytes: async () => 1e12 });
  const hub = fakeHub(o);
  const gen = new ImageGen({ hub, library, publicBase: 'https://home.example', sleep: () => new Promise((r) => setTimeout(r, 1)), pollMs: 1, goneGraceMs: 50, wakeWaitMs: o.wakeWaitMs ?? 2000 });
  return { gen, hub, library, data };
}
const who = { owner: 'runner:ct105/wkr', saved_by: 'worker wkr00000 · Cribbage board@ct105', project: 'Cribbage board' };
// A deadline, not a number of polls: the job does real work (thumbnails, disk), slow on a busy machine.
const settle = async (gen, id, ms = 30_000) => { for (const t = Date.now(); Date.now() - t < ms;) { const j = gen.get(id); if (j.state === 'done' || j.state === 'failed') return j; await new Promise((r) => setTimeout(r, 2)); } throw new Error('job never finished'); };

test('the workflow file: every input points into the graph; parameters fill it; bw keeps the threshold chain, raw drops it', () => {
  const p = parseParams({ prompt: 'oak leaf border', width: 1000, height: 513, seed: 42 }, W);
  assert.deepEqual({ w: p.width, h: p.height, steps: p.steps, cfg: p.cfg, model: p.model, style: p.style, bw: p.bw, seed: p.seed }, { w: 1008, h: 512, steps: 4, cfg: 1, model: 'flux1-schnell-fp8.safetensors', style: 'engraving', bw: true, seed: 42 });
  const g = buildGraph(p, W);
  assert.match(g[2].inputs.text, /^black and white laser engraving artwork.*oak leaf border, no gray shading/);
  assert.equal(g[4].inputs.width, 1008); assert.equal(g[5].inputs.seed, 42); assert.equal(g[1].inputs.ckpt_name, 'flux1-schnell-fp8.safetensors');
  assert.ok(g[11] && g[9] && !g[7], 'bw: the thresholded save only');
  const raw = buildGraph(parseParams({ prompt: 'x', bw: false, style: 'none', negative: 'blurry' }, W), W);
  assert.ok(raw[7] && !raw[11] && !raw[9]);
  assert.equal(raw[2].inputs.text, 'x'); assert.equal(raw[3].inputs.text, 'blurry');
  assert.ok(typeof parseParams({ prompt: 'x' }, W).seed === 'number');
});

test('bad parameters are refused with the reason', () => {
  for (const [b, re] of [[{}, /prompt is required/], [{ prompt: 'x', width: 100 }, /width must be/], [{ prompt: 'x', steps: 0 }, /steps must be/], [{ prompt: 'x', style: 'pop' }, /style must be/],
    [{ prompt: 'x', model: '../../evil.safetensors' }, /model must be/], [{ prompt: 'x', bw: 'yes' }, /bw must be/], [{ prompt: 'x'.repeat(4001) }, /at most 4000/], [{ prompt: 'x', seed: -1 }, /seed must be/]]) {
    assert.throws(() => parseParams(b, W), re, JSON.stringify(b).slice(0, 60));
  }
  assert.throws(() => checkGraph({ nodes: [], links: [] }), /Save \(API\)/);
  assert.throws(() => checkGraph({ 1: { inputs: {} } }), /not \{class_type, inputs\}/);
  assert.throws(() => checkGraph('nope'), /not valid JSON/);
  assert.deepEqual(Object.keys(checkGraph(JSON.stringify({ casa: {}, prompt: { 7: { class_type: 'X', inputs: {} } } }))), ['7'], 'casa workflow files are accepted');
});

test('generate: queued -> running -> saved in the Library (caller\'s project, casa\'s saved_by), GPU freed', async () => {
  const { gen, hub, library } = make();
  const j0 = await gen.generate({ prompt: 'a cribbage board border of oak leaves', seed: 7, project: 'Cribbage board', title: 'Oak border' }, who);
  assert.ok(['starting', 'queued'].includes(j0.state), j0.state);
  const j = await settle(gen, j0.id);
  assert.equal(j.state, 'done', j.error);
  assert.equal(j.outputs.length, 1); assert.equal(j.outputs[0].node, '11');
  assert.match(j.link, /^https:\/\/home\.example\/#library\/[0-9a-f]{16}$/);
  const it = library.detail(j.item_id);
  assert.equal(it.project, 'Cribbage board'); assert.equal(it.title, 'Oak border');
  assert.equal(it.revs[0].saved_by, who.saved_by); assert.equal(it.revs[0].filename, 'oak-border-7.png'); assert.equal(it.revs[0].size, PNG.length);
  assert.match(it.revs[0].note, /seed 7, 1024x1024, 4 steps.*Prompt: a cribbage board border of oak leaves/);
  assert.ok(it.head.tags.includes('engraving'));
  assert.ok(hub.freed, 'ComfyUI asked to free the GPU when nothing else waits');
  assert.ok(hub.calls.some((c) => c.op === 'comfy' && c.path === '/queue'));
});

test('asleep: 503 and nothing sent unless wake; with wake it wakes, waits, runs; a machine that never wakes fails visibly', async () => {
  const a = make({ online: false });
  await assert.rejects(a.gen.generate({ prompt: 'x' }, who), (e) => e.status === 503 && e.code === 'imagegen_offline' && /Home PC \(homepc\) is asleep or offline: nothing was queued/.test(e.message));
  assert.equal(a.hub.calls.length, 0); assert.equal(a.gen.jobs.size, 0);
  const j0 = await a.gen.generate({ prompt: 'x', wake: true }, who);
  assert.equal(j0.state, 'waking'); assert.equal(a.hub.woke, 1);
  assert.equal((await settle(a.gen, j0.id)).state, 'done');
  const b = make({ online: false, wakes: false, wakeWaitMs: 20 });
  const j1 = await b.gen.generate({ prompt: 'x', wake: true }, who);
  const f = await settle(b.gen, j1.id);
  assert.equal(f.state, 'failed'); assert.match(f.error, /did not come online within 0 s; nothing was queued/);
});

test('ComfyUI down, an old runner, an unknown model, a refused graph, an execution error and a lost job are all said plainly', async () => {
  await assert.rejects(make({ comfyDown: true }).gen.generate({ prompt: 'x' }, who), (e) => e.code === 'comfyui_down' && /ComfyUI on Home PC \(homepc\) is not reachable: ComfyUI is not running/.test(e.message));
  await assert.rejects(make({ features: ['wake1'] }).gen.generate({ prompt: 'x' }, who), (e) => e.status === 409 && e.code === 'runner_needs_update');
  await assert.rejects(make().gen.generate({ prompt: 'x', model: 'flux1-dev-fp8.safetensors' }, who), (e) => e.code === 'unknown_model' && /it has: flux1-schnell-fp8.safetensors, sdxl.safetensors/.test(e.message));
  for (const [o, re] of [[{ refuse: true }, /refused the job \(HTTP 400\): Prompt outputs failed validation; node 4 EmptySD3LatentImage: Value too big width/],
    [{ execError: true }, /ComfyUI failed: node 5 KSampler: CUDA out of memory/], [{ lost: true }, /no longer has the job/]]) {
    const m = make(o);
    const j = await settle(m.gen, (await m.gen.generate({ prompt: 'x' }, who)).id);
    assert.equal(j.state, 'failed'); assert.match(j.error, re);
    assert.equal(m.library.list().length, 0, 'nothing saved');
  }
});

test('run: any workflow; inputs are uploaded as casa_<job>_<name> and references rewritten; every output saved; save:false keeps them out', async () => {
  const m = make();
  const wf = { 1: { class_type: 'LoadImage', inputs: { image: 'ref.png' } }, 2: { class_type: 'LoadImage', inputs: { image: 'mask.png' } },
    3: { class_type: 'SaveImage', inputs: { images: ['1', 0] } }, 4: { class_type: 'SaveImage', inputs: { images: ['2', 0] } } };
  const j = await settle(m.gen, (await m.gen.runWorkflow({ workflow: wf, title: 'Inpaint test' }, [{ name: 'ref.png', data: PNG }, { name: 'mask.png', data: PNG }], who)).id);
  assert.equal(j.state, 'done', j.error);
  assert.deepEqual(m.hub.uploads.map((u) => u.filename), [`casa_${j.id}_ref.png`, `casa_${j.id}_mask.png`]);
  assert.equal(m.hub.graph[1].inputs.image, `casa_${j.id}_ref.png`);
  assert.equal(j.outputs.length, 2);
  assert.deepEqual(m.library.list().map((i) => i.title).sort(), ['Inpaint test (1)', 'Inpaint test (2)']);
  const n = make();
  const k = await settle(n.gen, (await n.gen.runWorkflow({ workflow: wf, outputs: ['4'], save: false }, [{ name: 'ref.png', data: PNG }, { name: 'mask.png', data: PNG }], who)).id);
  assert.equal(k.outputs.length, 1); assert.equal(k.outputs[0].node, '4'); assert.equal(k.outputs[0].item_id, null);
  assert.equal(n.library.list().length, 0);
  assert.ok((await n.gen.output(k, 0)).data.equals(PNG));
  await assert.rejects(n.gen.runWorkflow({ workflow: wf }, [{ name: 'other.png', data: PNG }], who), /not used by the workflow/);
  await assert.rejects(n.gen.runWorkflow({ workflow: wf, outputs: ['99'] }, [], who), /has no node 99/);
  await assert.rejects(n.gen.runWorkflow({ workflow: wf }, [{ name: '../x.png', data: PNG }], who), /plain file name/);
});

// ---- HTTP: auth, the real runner client ------------------------------------
const GOOD = 'Bearer casarun1.ct105.' + 's'.repeat(40);
const OTHER = 'Bearer casarun1.workpc.' + 'w'.repeat(40);
const SESSIONS = {
  'wkr-1111': { runner: 'ct105', role: 'worker', project: 'Cribbage board', title: 'w' },
  'phone-33': { runner: 'ct105', role: null, project: 'Casa', title: 'phone' },
  'wpc-4444': { runner: 'workpc', role: 'worker', project: 'PE', title: 'w' },
};
async function server(o = {}) {
  const m = make(o);
  const audit = [];
  const f = Fastify();
  f.addHook('preHandler', async (req) => { if (req.headers.cookie === 'admin') req.principal = { user: 'devon', role: 'admin' }; });
  registerImagegenRoutes(f, {
    gen: m.gen, library: m.library, audit: { log: (e) => audit.push(e) },
    canView: (req) => req.principal?.role === 'admin',
    runnerFor: (h) => (h === GOOD ? 'ct105' : h === OTHER ? 'workpc' : null),
    session: (sid) => SESSIONS[sid] ?? null, gpuJobProblem: o.gpuJobProblem,
  });
  await f.listen({ port: 0, host: '127.0.0.1' });
  return { ...m, f, audit, base: `http://127.0.0.1:${f.server.address().port}` };
}

test('preHandler bypass: exactly the agent routes, POST only', () => {
  for (const a of ['generate', 'run', 'job', 'output', 'status']) assert.equal(isAgentImagegenPath('POST', `/api/v1/imagegen/agent/${a}`), true, a);
  for (const [mm, u] of [['GET', '/api/v1/imagegen/agent/job'], ['POST', '/api/v1/imagegen/generate'], ['POST', '/api/v1/imagegen/agent/../generate'], ['POST', '/api/v1/imagegen/agent/jobx']]) assert.equal(isAgentImagegenPath(mm, u), false, u);
});

test('auth: a bad bearer is 404, a phone session or another runner\'s session is 403 (audited), Devon\'s routes are admin only', async () => {
  const s = await server();
  try {
    const post = (path, body, auth) => s.f.inject({ method: 'POST', url: path, headers: auth ? { authorization: auth } : {}, payload: body });
    assert.equal((await post('/api/v1/imagegen/agent/generate', { sid: 'wkr-1111', prompt: 'x' })).statusCode, 404);
    assert.equal((await post('/api/v1/imagegen/agent/generate', { sid: 'phone-33', prompt: 'x' }, GOOD)).statusCode, 403);
    assert.equal((await post('/api/v1/imagegen/agent/generate', { sid: 'wpc-4444', prompt: 'x' }, GOOD)).statusCode, 403);
    assert.ok(s.audit.filter((a) => a.decision === 'deny').length >= 2);
    assert.equal(s.hub.calls.length, 0, 'nothing reached ComfyUI');
    assert.equal((await s.f.inject({ method: 'GET', url: '/api/v1/imagegen/status' })).statusCode, 404);
    const st = await s.f.inject({ method: 'GET', url: '/api/v1/imagegen/status', headers: { cookie: 'admin' } });
    assert.equal(st.json().online, true); assert.deepEqual(st.json().models, ['flux1-schnell-fp8.safetensors', 'sdxl.safetensors']);
    const r = await s.f.inject({ method: 'POST', url: '/api/v1/imagegen/generate', headers: { cookie: 'admin' }, payload: { prompt: 'x' } });
    assert.equal(r.statusCode, 400); assert.match(r.json().reason, /project is required/);
    const ok = await s.f.inject({ method: 'POST', url: '/api/v1/imagegen/generate', headers: { cookie: 'admin' }, payload: { prompt: 'x', project: 'Cribbage board' } });
    assert.equal(ok.statusCode, 201);
    const j = await settle(s.gen, ok.json().id);
    assert.equal(s.library.detail(j.item_id).revs[0].saved_by, 'devon (image generator)');
    const out = await s.f.inject({ method: 'GET', url: `/api/v1/imagegen/jobs/${j.id}/output/0`, headers: { cookie: 'admin' } });
    assert.equal(out.headers['content-type'], 'image/png'); assert.ok(out.rawPayload.equals(PNG));
    // Another runner's session cannot see this runner's job.
    const own = await post('/api/v1/imagegen/agent/job', { sid: 'wpc-4444', id: j.id }, OTHER);
    assert.equal(own.statusCode, 404);
  } finally { await s.f.close(); }
});

test('the REAL runner client end to end: generate_image and comfy_run (input from the Library) save to the Library and return ids', async () => {
  const s = await server();
  try {
    const r = await generateImage({ base: s.base, auth: GOOD, sid: 'wkr-1111', cwd: '/', pollMs: 5, args: { prompt: 'oak leaves', seed: 3, width: 512, height: 512 } });
    const id = r.result.item_id;
    assert.match(r.text, new RegExp(`item ${id}: https://home\\.example/#library/${id}`));
    assert.match(r.text, /seed 3, 512x512, 4 steps/);
    assert.equal(s.library.detail(id).project, 'Cribbage board', 'the session\'s project by default');
    const ref = await s.library.save(Readable.from([PNG]), { filename: 'ref.png', project: 'Cribbage board', title: 'Ref', saved_by: 'devon' });
    const dir = mkdtempSync(join(tmpdir(), 'imgrun-'));
    writeFileSync(join(dir, 'wf.json'), JSON.stringify({ 1: { class_type: 'LoadImage', inputs: { image: 'ref.png' } }, 2: { class_type: 'SaveImage', inputs: { images: ['1', 0] } } }));
    const w = await runWorkflow({ base: s.base, auth: GOOD, sid: 'wkr-1111', cwd: dir, pollMs: 5,
      args: { workflow_path: 'wf.json', inputs: [{ name: 'ref.png', library_id: ref.item.id }], title: 'Run', download_dir: 'out' } });
    assert.match(w.text, /1 image\(s\)/); assert.match(w.text, /Library item [0-9a-f]{16}/); assert.match(w.text, /copied to .*out/);
    assert.ok(s.hub.uploads.at(-1).b64 === PNG.toString('base64'), 'the Library file was uploaded to ComfyUI');
    s.hub.up = false;
    await assert.rejects(generateImage({ base: s.base, auth: GOOD, sid: 'wkr-1111', cwd: '/', pollMs: 5, args: { prompt: 'x' } }), /asleep or offline: nothing was queued.*\(HTTP 503\)/);
  } finally { await s.f.close(); }
});

test('scripts/casa-image: posts the prompt and options, polls, prints the Library id and link; a refusal exits non-zero with the reason', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'casaimage-'));
  const api = join(dir, 'api.sh');
  writeFileSync(api, `#!/bin/bash
case "$1 $2" in
"POST /api/v1/imagegen/generate") printf '%s' "$3" > "${dir}/body"; case "$3" in *asleep*) echo '{"error":"imagegen_offline","reason":"Home PC (homepc) is asleep or offline: nothing was queued"}';; *) echo '{"id":"abc","state":"starting"}';; esac;;
"GET /api/v1/imagegen/jobs/abc") echo '{"id":"abc","state":"done","item_id":"0123456789abcdef","link":"https://h/#library/0123456789abcdef","params":{"seed":7}}';;
esac
`, { mode: 0o755 });
  const out = execFileSync('bash', ['scripts/casa-image', 'oak leaves', '--project', 'Cribbage board', '--seed', '7', '--width', '768', '--gray', '--wake'], { env: { ...process.env, CASA_API: api }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(out, '0123456789abcdef\nhttps://h/#library/0123456789abcdef\n');
  assert.deepEqual(JSON.parse((await import('node:fs')).readFileSync(join(dir, 'body'), 'utf8')), { prompt: 'oak leaves', project: 'Cribbage board', seed: 7, width: 768, bw: false, wake: true });
  const bad = spawnSync('bash', ['scripts/casa-image', 'asleep', '--project', 'P'], { env: { ...process.env, CASA_API: api }, encoding: 'utf8' });
  assert.equal(bad.status, 1); assert.match(bad.stderr, /refused: Home PC \(homepc\) is asleep or offline: nothing was queued \(imagegen_offline\)/);
});

test('a session holding the GPU lock itself is refused an image job (own_lock); Devon is not', async () => {
  const s = await server({ gpuJobProblem: () => 'you hold gpu there' });
  try {
    for (const a of ['generate', 'run']) {
      const r = await s.f.inject({ method: 'POST', url: `/api/v1/imagegen/agent/${a}`, headers: { authorization: GOOD }, payload: { sid: 'wkr-1111', prompt: 'x' } });
      assert.equal(r.statusCode, 409, a); assert.equal(r.json().error, 'own_lock');
    }
    assert.equal(s.hub.calls.length, 0);
    const d = await s.f.inject({ method: 'POST', url: '/api/v1/imagegen/generate', headers: { cookie: 'admin' }, payload: { prompt: 'x', project: 'P' } });
    assert.equal(d.statusCode, 201); await settle(s.gen, d.json().id);
  } finally { await s.f.close(); }
});
