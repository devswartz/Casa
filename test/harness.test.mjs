/*
 * casa's image & 3D harness surface (src/harness.ts, src/harness-routes.ts,
 * docs/image-3d-harness.md §10) end to end: the REAL runner tools
 * (runner/src/harness.mjs) -> the REAL routes over HTTP -> a fake hub whose
 * `harness` op is the REAL runner op (harnessCall: allow-list, token, Host)
 * -> a FAKE harnessd on 127.0.0.1 that checks its token and Host like the
 * real one.
 *
 * Asserted: auth (bad bearer 404; phone or another runner's session 403,
 * audited; Devon's routes admin only; exact preHandler bypass); asleep is a
 * 503 with nothing queued, wake wakes then submits, no wake is wake_failed;
 * an old runner is 409 runner_needs_update; no daemon / no token is 503
 * harness_down with the runner's reason; an API mismatch is 409
 * harness_outdated; casa stamps owner/saved_by/project; a 40 MB file goes up
 * and back down in 32 MB parts / 8 MB link chunks byte-identical, a damaged
 * chunk fails visibly; foreign jobs are invisible and refused as inputs;
 * Library inputs are streamed to the daemon; finals are saved to the Library
 * once (result written back to the daemon), with casa's saved_by and the
 * default project; over-cap saves are recorded as errors; and imagegen waits
 * behind the harness's GPU lease, or goes ahead (logged) when harnessd is down.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import Fastify from 'fastify';

const { Library, LIMITS } = await import('../dist/library.js');
const { Harness } = await import('../dist/harness.js');
const { registerHarnessRoutes, isAgentHarnessPath } = await import('../dist/harness-routes.js');
const { ImageGen } = await import('../dist/imagegen.js');
const { harnessCall, harnessRun, harnessFile, harnessJob, harnessSave, harnessCapabilities, harnessScript, harnessCancel, harnessAssets } = await import('../runner/src/harness.mjs');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const CHUNK = 8 * 1024 * 1024;
/** Waits on the condition, not on a number of polls: the job does real work (thumbnails, disk), slow on a busy machine. */
const until = async (p, ms = 30_000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for: ${p}`); await new Promise((r) => setTimeout(r, 2)); } };

/** A fake harnessd: the /v1 API casa uses, state in memory, token + Host checked. */
async function fakeDaemon(o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hxd-'));
  const tokenFile = join(dir, 'daemon.token');
  writeFileSync(tokenFile, 'secret-token\n');
  const st = { jobs: new Map(), files: new Map(), uploads: new Map(), lock: null, leases: [], calls: [], api: o.api ?? 1, corrupt: false, n: 0, assets: [] };
  let port = 0;
  const send = (res, code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
  const err = (res, code, e, reason) => send(res, code, { error: e, reason });
  const newJob = (spec) => {
    const id = `hj_20261206_1432${String(10 + st.n).padStart(2, '0')}_${(0xa3f9c0 + st.n++).toString(16)}`;
    const inputs = {};
    for (const [name, s] of Object.entries(spec.inputs ?? {})) {
      if (s.upload) { const u = st.uploads.get(s.upload); if (!u?.finished) return { error: [400, 'invalid', `upload ${s.upload} is not finished`] }; inputs[name] = Buffer.concat(u.parts); st.uploads.delete(s.upload); }
      else if (s.job) { const src = st.jobs.get(s.job); if (!src) return { error: [404, 'not_found', `no job ${s.job}`] }; if (src.owner.split('/')[0] !== spec.owner.split('/')[0]) return { error: [403, 'forbidden', 'another runner'] }; inputs[name] = st.files.get(`${s.job}/${s.path}`); }
      else if (s.library_id) return { error: [400, 'invalid', 'casa resolves library inputs into uploads before submit'] };
    }
    const first = Object.values(inputs)[0] ?? Buffer.from('solid x\nendsolid x\n');
    const files = { 'outputs/mesh.stl': first, 'previews/contact.png': Buffer.from('89504e470d0a1a0a', 'hex'), 'validation/final.json': Buffer.from(JSON.stringify({ profile: 'fdm', pass: false, checks: [{ id: 'watertight', pass: true }, { id: 'min_wall', pass: false }] })) };
    if (o.bigOutput) files['outputs/big.bin'] = Buffer.alloc(64);
    for (const [k, v] of Object.entries(files)) st.files.set(`${id}/${k}`, v);
    const j = { schema: 'harness.job/1', id, kind: spec.kind ?? (spec.workflow ? 'workflow' : 'steps'), state: o.startState ?? 'done', open: !!spec.open, attempt: 1,
      owner: spec.owner, saved_by: spec.saved_by, project: spec.project, title: spec.title, lock_class: 'cpu', position: null, holder_ahead: null,
      ...(spec.workflow ? { workflow: { id: spec.workflow, version: spec.version ?? '1.0.0' } } : {}),
      steps: (spec.steps ?? [{ name: 'repair', engine: 'geometry', op: 'repair' }]).map((s, i) => ({ n: i + 1, name: s.name ?? s.op, engine: s.engine, op: s.op, state: 'done', error: null, outputs: [] })),
      outputs: [{ name: 'mesh', path: 'outputs/mesh.stl', kind: 'mesh/stl', final: true, library: null }, ...(o.bigOutput ? [{ name: 'big', path: 'outputs/big.bin', kind: 'other', final: true, library: null }] : [])],
      validation: 'validation/final.json', previews: ['previews/contact.png'], error: null, created_at: '2026-12-06T14:32:10Z', started_at: null, finished_at: null, parents: [], pinned: false,
      spec: { save: spec.save ?? 'finals', seed: 42, steps: spec.steps } };
    st.jobs.set(id, j);
    st.lastSpec = spec;
    return { job: j };
  };
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      st.calls.push(`${req.method} ${p}`);
      if (req.headers.origin !== undefined) return err(res, 403, 'forbidden', 'Origin refused');
      if (req.headers.host !== `127.0.0.1:${port}`) return err(res, 403, 'forbidden', `Host must be 127.0.0.1:${port}`);
      if (req.headers.authorization !== 'Bearer secret-token') return err(res, 401, 'forbidden', 'wrong token');
      const body = req.method === 'POST' && raw.length ? JSON.parse(String(raw)) : {};
      let m;
      if (p === '/v1/health') return send(res, 200, { ok: true, api: st.api, version: '1.0.0' });
      if (p === '/v1/capabilities') return send(res, 200, { schema: 'harness.capabilities/1', api: st.api, gpu: { name: 'RTX A2000', lock: { holder: st.lock, queue: 0 }, comfyui: { up: true } }, engines: [{ id: 'geometry', version: '1.0.0', installed: true, healthy: true, ops: { repair: {} } }], workflows: [], models: [], disk: { free_gb: 600 } });
      if (p === '/v1/lock') return send(res, 200, { holder: st.lock, queue: 0 });
      if ((m = p.match(/^\/v1\/lock\/(acquire|renew|release)$/))) {
        st.leases.push(`${m[1]} ${body.holder}`);
        if (!/^imagegen:.+/.test(body.holder ?? '')) return err(res, 400, 'invalid', 'holder must be imagegen:<job id>');
        if (m[1] === 'release') { const had = st.lock === body.holder; if (had) st.lock = null; return send(res, 200, { holder: body.holder, released: had }); }
        if (m[1] === 'renew') return st.lock === body.holder ? send(res, 200, { holder: body.holder, granted: true, position: null, holder_ahead: null, expires_in_s: body.ttl_s }) : err(res, 404, 'not_found', 'no lease');
        if (st.lock && st.lock !== body.holder) return send(res, 200, { holder: body.holder, granted: false, position: 0, holder_ahead: st.lock, expires_in_s: null });
        st.lock = body.holder;
        return send(res, 200, { holder: body.holder, granted: true, position: null, holder_ahead: null, expires_in_s: body.ttl_s });
      }
      if (p === '/v1/jobs' && req.method === 'GET') return send(res, 200, [...st.jobs.values()].reverse().filter((j) => !u.searchParams.get('state') || j.state === u.searchParams.get('state')));
      if (p === '/v1/jobs' && req.method === 'POST') {
        if (!/^(runner:[a-z0-9_-]+\/[0-9a-f]{8}|admin)$/.test(body.owner ?? '')) return err(res, 400, 'invalid', 'owner must be runner:<r>/<sid8> or admin');
        if (body.workflow === 'nope') return err(res, 400, 'unknown_workflow', 'no workflow nope; known: print.prepare');
        const r = newJob(body);
        return r.error ? err(res, ...r.error) : send(res, 201, r.job);
      }
      if ((m = p.match(/^\/v1\/jobs\/(hj_[0-9_a-f]+)(?:\/(\w+))?$/))) {
        const j = st.jobs.get(m[1]);
        if (!j) return err(res, 404, 'not_found', `no job ${m[1]}`);
        const a = m[2];
        if (!a) return send(res, 200, j);
        if (a === 'cancel') { j.state = 'cancelled'; return send(res, 200, j); }
        if (a === 'retry' || a === 'finalize' || a === 'pin') { if (a === 'finalize') j.state = 'done'; return send(res, 200, j); }
        if (a === 'manifest') return send(res, 200, { schema: 'harness.manifest/1', job_id: j.id, harness: { commit: 'abc' }, inputs: [], steps: [{ n: 1, name: 'repair', engine: 'geometry', op: 'repair' }], outputs: [] });
        if (a === 'library') { const out = j.outputs.find((x) => x.name === body.output); out.library = body.item_id ? { item_id: body.item_id, rev: body.rev } : { error: body.error }; return send(res, 200, j); }
        if (a === 'files') {
          const pre = `${j.id}/${u.searchParams.get('dir') ? `${u.searchParams.get('dir')}/` : ''}`;
          return send(res, 200, [...st.files].filter(([k]) => k.startsWith(pre)).map(([k, v]) => ({ path: k.slice(j.id.length + 1), bytes: v.length, sha256: sha(v), kind: 'file' })));
        }
        if (a === 'file') {
          const f = st.files.get(`${j.id}/${u.searchParams.get('path')}`);
          if (!f) return err(res, 404, 'not_found', 'no such file');
          const off = Number(u.searchParams.get('offset') ?? 0); const len = Number(u.searchParams.get('length') ?? CHUNK);
          if (len > CHUNK) return err(res, 400, 'invalid', 'length <= 8 MB');
          const part = f.subarray(off, off + len);
          const sent = st.corrupt ? Buffer.from(part).fill(0, 0, 1) : part;
          return send(res, 200, { b64: sent.toString('base64'), sha256: sha(part), offset: off, length: part.length, total_bytes: f.length });
        }
      }
      if (p === '/v1/uploads') { const id = `up_${randomBytes(8).toString('hex')}`; st.uploads.set(id, { name: body.name, bytes: body.bytes, owner: body.owner, parts: [], got: 0 }); return send(res, 201, { upload: id, chunk_bytes: CHUNK }); }
      if ((m = p.match(/^\/v1\/uploads\/(up_[0-9a-f]+)(\/finish)?$/))) {
        const up = st.uploads.get(m[1]);
        if (!up) return err(res, 404, 'not_found', 'no upload');
        if (m[2]) { const all = Buffer.concat(up.parts); if (sha(all) !== body.sha256) return err(res, 409, 'checksum_mismatch', 'the transfer must restart'); up.finished = true; return send(res, 200, { upload: m[1], bytes: all.length, sha256: sha(all), finished: true }); }
        if (raw.length > CHUNK) return err(res, 413, 'too_large', 'part > 8 MB');
        if (Number(u.searchParams.get('offset')) !== up.got) return err(res, 400, 'invalid', 'bad offset');
        up.parts.push(raw); up.got += raw.length; st.maxPart = Math.max(st.maxPart ?? 0, raw.length);
        return send(res, 200, { upload: m[1], received: up.got, sha256: sha(raw) });
      }
      if (p === '/v1/assets' && req.method === 'GET') return send(res, 200, st.assets);
      if (p === '/v1/assets' && req.method === 'POST') { const a = { id: 'as_mesh_peg_a1b2c3', kind: body.kind, title: body.title, tags: body.tags, source: { job: body.from_job, path: body.path }, created_by: body.created_by }; st.assets.push(a); return send(res, 201, a); }
      err(res, 404, 'not_found', `no route ${req.method} ${p}`);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
  return { st, tokenFile, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}

/** A fake hub: `harness` is the REAL runner op against the fake daemon; `comfy` plays a tiny ComfyUI. */
function fakeHub(daemon, o = {}) {
  const h = {
    up: o.online ?? true, feats: o.features ?? ['comfy1', 'harness1'], woke: 0, ops: [],
    online: () => h.up, features: () => (h.up ? h.feats : []), machine: () => 'Home PC',
    wakeRunner: async () => { h.woke++; if (o.wakes !== false) setTimeout(() => { h.up = true; }, 5); return {}; },
    async request(runner, op, a) {
      h.ops.push(op);
      if (!h.up) throw new Error(`runner ${runner} is offline`);
      if (op === 'harness') return harnessCall(a, { base: daemon.base, tokenFile: o.tokenFile ?? daemon.tokenFile });
      if (op === 'comfy') return comfy(h, a);
      throw new Error(`unknown op ${op}`);
    },
  };
  return h;
}
const PID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
function comfy(h, a) {
  const p = a.path;
  h.comfy = h.comfy ?? [];
  h.comfy.push(p);
  if (p === '/object_info/CheckpointLoaderSimple') return { status: 200, json: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [['flux1-schnell-fp8.safetensors']] } } } } };
  if (p === '/prompt') { h.graph = a.json.prompt; return { status: 200, json: { prompt_id: PID } }; }
  if (p === '/queue') return { status: 200, json: { queue_running: [[1, PID]], queue_pending: [] } };
  if (p.startsWith('/history/')) {
    const save = Object.entries(h.graph).filter(([, n]) => n.class_type === 'SaveImage').map(([id]) => id);
    return { status: 200, json: { [PID]: { status: { status_str: 'success', completed: true }, outputs: Object.fromEntries(save.map((id) => [id, { images: [{ filename: `n${id}.png`, subfolder: '', type: 'output' }] }])) } } };
  }
  if (p.startsWith('/view?')) return { status: 200, b64: Buffer.from('89504e47', 'hex').toString('base64') };
  if (p === '/free') return { status: 200, json: {} };
  throw new Error(`unexpected ${p}`);
}

const GOOD = 'Bearer casarun1.ct105.' + 's'.repeat(40);
const OTHER = 'Bearer casarun1.workpc.' + 'w'.repeat(40);
const SID = '95711655-aaaa-bbbb-cccc-1234567890ab';
const SESSIONS = {
  [SID]: { runner: 'ct105', role: 'worker', project: 'Cribbage board', title: 'w' },
  'phone-33': { runner: 'ct105', role: null, project: 'Casa', title: 'phone' },
  '4444aaaa-wpc': { runner: 'workpc', role: 'worker', project: 'PE', title: 'w' },
};
async function server(o = {}) {
  const daemon = await fakeDaemon(o);
  const data = mkdtempSync(join(tmpdir(), 'harness-lib-'));
  const library = new Library({ dataDir: data, freeBytes: async () => 1e12 });
  const hub = fakeHub(daemon, o);
  const logs = [];
  const harness = new Harness({ hub, library, publicBase: 'https://home.example', sleep: () => new Promise((r) => setTimeout(r, 1)), wakeWaitMs: o.wakeWaitMs ?? 2000, watchMs: 5, log: (m) => logs.push(m) });
  const audit = [];
  const f = Fastify();
  f.addHook('preHandler', async (req) => { if (req.headers.cookie === 'admin') req.principal = { user: 'devon', role: 'admin' }; });
  registerHarnessRoutes(f, {
    harness, audit: { log: (e) => audit.push(e) },
    canView: (req) => req.principal?.role === 'admin',
    runnerFor: (h) => (h === GOOD ? 'ct105' : h === OTHER ? 'workpc' : null),
    session: (sid) => SESSIONS[sid] ?? null, gpuJobProblem: o.gpuJobProblem,
  });
  await f.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${f.server.address().port}`;
  const tool = (fn, args, cwd = '/', auth = GOOD, sid = SID) => fn({ base, auth, sid, cwd, args, pollMs: 2 });
  return { daemon, library, hub, harness, logs, audit, f, base, tool, close: async () => { harness.close(); await f.close(); await daemon.close(); } };
}
const post = (s, action, body, auth = GOOD) => s.f.inject({ method: 'POST', url: `/api/v1/harness/agent/${action}`, headers: auth ? { authorization: auth } : {}, payload: body });

test('preHandler bypass: exactly the agent routes (POST, and PUT for upload parts)', () => {
  for (const a of ['capabilities', 'run', 'script', 'job', 'jobs', 'cancel', 'files', 'file', 'uploads', 'save', 'assets']) assert.equal(isAgentHarnessPath('POST', `/api/v1/harness/agent/${a}`), true, a);
  assert.equal(isAgentHarnessPath('PUT', '/api/v1/harness/agent/uploads/up_0123456789abcdef?offset=0&sid=x'), true);
  assert.equal(isAgentHarnessPath('POST', '/api/v1/harness/agent/uploads/up_0123456789abcdef/finish'), true);
  for (const [m, u] of [['GET', '/api/v1/harness/agent/job'], ['POST', '/api/v1/harness/status'], ['POST', '/api/v1/harness/agent/../cancel/x'], ['PUT', '/api/v1/harness/agent/uploads'],
    ['POST', '/api/v1/harness/agent/jobsx'], ['PUT', '/api/v1/harness/agent/uploads/up_x/../y'], ['DELETE', '/api/v1/harness/agent/uploads/up_0123456789abcdef']]) assert.equal(isAgentHarnessPath(m, u), false, `${m} ${u}`);
});

test('auth: bad bearer 404; a phone session or another runner\'s session 403 (audited), nothing reaches the daemon; Devon\'s routes are admin only', async () => {
  const s = await server();
  try {
    assert.equal((await post(s, 'run', { sid: SID, workflow: 'x' }, null)).statusCode, 404);
    assert.equal((await post(s, 'run', { sid: SID, workflow: 'x' }, 'Bearer casarun1.ct105.wrong')).statusCode, 404);
    for (const sid of ['phone-33', '4444aaaa-wpc', 'nobody']) {
      const r = await post(s, 'run', { sid, workflow: 'x' });
      assert.equal(r.statusCode, 403, sid); assert.equal(r.json().error, 'forbidden');
    }
    const put = await s.f.inject({ method: 'PUT', url: '/api/v1/harness/agent/uploads/up_0123456789abcdef?offset=0&sid=phone-33', headers: { authorization: GOOD, 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') });
    assert.equal(put.statusCode, 403);
    assert.ok(s.audit.filter((a) => a.decision === 'deny').length >= 4);
    assert.deepEqual(s.daemon.st.calls, [], 'nothing reached harnessd');
    for (const u of ['/api/v1/harness/status', '/api/v1/harness/jobs']) assert.equal((await s.f.inject({ method: 'GET', url: u })).statusCode, 404, u);
    assert.equal((await s.f.inject({ method: 'POST', url: '/api/v1/harness/cancel/hj_20261206_143210_a3f9c1' })).statusCode, 404);
    const st = await s.f.inject({ method: 'GET', url: '/api/v1/harness/status', headers: { cookie: 'admin' } });
    assert.equal(st.json().up, true); assert.equal(st.json().health.api, 1);
  } finally { await s.close(); }
});

test('asleep: 503 harness_offline with nothing queued; wake wakes, waits for harnessd, submits; never waking is wake_failed', async () => {
  const s = await server({ online: false });
  try {
    const r = await post(s, 'run', { sid: SID, workflow: 'print.prepare' });
    assert.equal(r.statusCode, 503); assert.equal(r.json().error, 'harness_offline'); assert.match(r.json().reason, /Home PC is asleep or offline: nothing was queued/);
    assert.equal(s.hub.woke, 0); assert.deepEqual(s.daemon.st.calls, []);
    const w = await post(s, 'run', { sid: SID, workflow: 'print.prepare', wake: true });
    assert.equal(w.statusCode, 201, w.body); assert.equal(s.hub.woke, 1);
    s.hub.up = false;
    const jr = await post(s, 'job', { sid: SID, id: w.json().id });
    assert.equal(jr.statusCode, 503); assert.equal(jr.json().error, 'harness_offline'); assert.equal(jr.json().last_state, 'done', 'the last state casa saw');
  } finally { await s.close(); }
  const n = await server({ online: false, wakes: false, wakeWaitMs: 20 });
  try {
    const r = await post(n, 'run', { sid: SID, workflow: 'print.prepare', wake: true });
    assert.equal(r.statusCode, 503); assert.equal(r.json().error, 'wake_failed'); assert.match(r.json().reason, /did not come online within 0 s; nothing was queued/);
  } finally { await n.close(); }
});

test('old runner 409 runner_needs_update; no daemon or no token 503 harness_down with the runner\'s reason; API mismatch 409 harness_outdated; daemon refusals pass through', async () => {
  const old = await server({ features: ['comfy1'] });
  try {
    const r = await post(old, 'capabilities', { sid: SID });
    assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'runner_needs_update'); assert.match(r.json().reason, /no feature harness1/);
  } finally { await old.close(); }
  const down = await server();
  await down.daemon.close();
  try {
    const r = await post(down, 'run', { sid: SID, workflow: 'print.prepare' });
    assert.equal(r.statusCode, 503); assert.equal(r.json().error, 'harness_down');
    assert.match(r.json().reason, /harnessd is not running on this machine \(127\.0\.0\.1:\d+ refused: ECONNREFUSED\); task casa-harness restarts it/);
  } finally { down.harness.close(); await down.f.close(); }
  const notok = await server({ tokenFile: join(tmpdir(), 'no-such-dir', 'daemon.token') });
  try {
    const r = await post(notok, 'capabilities', { sid: SID });
    assert.equal(r.statusCode, 503); assert.equal(r.json().error, 'harness_down'); assert.match(r.json().reason, /not installed or has never started/);
  } finally { await notok.close(); }
  const v2 = await server({ api: 2 });
  try {
    const r = await post(v2, 'capabilities', { sid: SID });
    assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'harness_outdated'); assert.match(r.json().reason, /speaks API 2, casa speaks 1/);
  } finally { await v2.close(); }
  const s = await server();
  try {
    const r = await post(s, 'run', { sid: SID, workflow: 'nope' });
    assert.equal(r.statusCode, 400); assert.deepEqual(r.json(), { error: 'unknown_workflow', reason: 'no workflow nope; known: print.prepare' });
    const b = await post(s, 'run', { sid: SID, workflow: 'a', steps: [{ engine: 'geometry', op: 'repair' }] });
    assert.equal(b.statusCode, 400); assert.match(b.json().reason, /exactly one of workflow, steps or reproduce/);
    assert.equal((await post(s, 'run', { sid: SID, workflow: 'a', evil: 1 })).json().reason, 'unknown field(s): evil');
    const c = await post(s, 'capabilities', { sid: SID });
    assert.equal(c.statusCode, 200); assert.equal(c.json().online, true); assert.equal(c.json().machine, 'Home PC');
  } finally { await s.close(); }
});

test('a 40 MB file goes up (32 MB parts, 8 MB link chunks) and comes back byte-identical through the real tools; casa stamps owner, saved_by, project', async () => {
  const s = await server();
  const dir = mkdtempSync(join(tmpdir(), 'hx-e2e-'));
  try {
    const big = randomBytes(40 * 1024 * 1024 + 123);
    writeFileSync(join(dir, 'peg.stl'), big);
    const r = await s.tool(harnessRun, { workflow: 'print.prepare', inputs: [{ name: 'mesh', path: 'peg.stl' }], title: 'cribbage peg', save: 'none', download_dir: 'dl' }, dir);
    assert.ok(s.daemon.st.maxPart <= CHUNK, 'no link chunk over 8 MB');
    const spec = s.daemon.st.lastSpec;
    assert.equal(spec.owner, 'runner:ct105/95711655');
    assert.equal(spec.saved_by, 'worker 95711655 · Cribbage board@ct105');
    assert.equal(spec.project, 'Image-3D harness', 'no project named: the harness default');
    assert.equal(spec.sid, undefined, 'the sid never reaches the daemon');
    const id = r.result.id;
    assert.match(r.text, new RegExp(`Job ${id} \\(workflow print\\.prepare@1\\.0\\.0\\): done "cribbage peg"`));
    assert.match(r.text, /validation \(fdm\): FAIL \(min_wall\)/);
    const back = readFileSync(join(dir, 'dl', id, 'outputs', 'mesh.stl'));
    assert.equal(sha(back), sha(big)); assert.equal(back.length, big.length);
    const got = await s.tool(harnessFile, { action: 'get', job: id, path: 'outputs/mesh.stl', local_path: 'again.stl' }, dir);
    assert.match(got.text, new RegExp(sha(big)));
    assert.equal(s.library.list().length, 0, 'save "none": nothing in the Library');
    // A damaged chunk in transit fails visibly, with nothing written.
    s.daemon.st.corrupt = true;
    await assert.rejects(s.tool(harnessFile, { action: 'get', job: id, path: 'outputs/mesh.stl', local_path: 'bad.stl' }, dir), /arrived damaged.*the transfer must restart \(checksum_mismatch, HTTP 409\)/);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('ownership: another runner neither sees nor uses this runner\'s jobs or uploads; Devon sees everything', async () => {
  const s = await server();
  try {
    const j = (await post(s, 'run', { sid: SID, steps: [{ engine: 'geometry', op: 'repair' }], save: 'none' })).json();
    for (const [a, b] of [['job', { id: j.id }], ['cancel', { id: j.id }], ['files', { id: j.id }], ['file', { id: j.id, path: 'outputs/mesh.stl' }], ['save', { id: j.id, outputs: ['mesh'] }]]) {
      const r = await post(s, a, { sid: '4444aaaa-wpc', ...b }, OTHER);
      assert.equal(r.statusCode, 404, a); assert.equal(r.json().error, 'not_found');
    }
    assert.deepEqual((await post(s, 'jobs', { sid: '4444aaaa-wpc' }, OTHER)).json(), []);
    assert.deepEqual((await post(s, 'jobs', { sid: SID })).json().map((x) => x.id), [j.id]);
    const use = await post(s, 'run', { sid: '4444aaaa-wpc', steps: [{ engine: 'geometry', op: 'repair' }], inputs: { mesh: { job: j.id, path: 'outputs/mesh.stl' } } }, OTHER);
    assert.equal(use.statusCode, 403); assert.match(use.json().reason, /belongs to another runner/);
    const up = (await post(s, 'uploads', { sid: SID, name: 'a.stl', bytes: 3 })).json();
    const steal = await post(s, 'run', { sid: '4444aaaa-wpc', steps: [{ engine: 'geometry', op: 'repair' }], inputs: { mesh: { upload: up.upload } } }, OTHER);
    assert.equal(steal.statusCode, 403); assert.match(steal.json().reason, /staged by another runner/);
    const traversal = await post(s, 'file', { sid: SID, id: j.id, path: '../../state/daemon.token' });
    assert.equal(traversal.statusCode, 400);
    const adm = await s.f.inject({ method: 'GET', url: `/api/v1/harness/jobs/${j.id}`, headers: { cookie: 'admin' } });
    assert.equal(adm.statusCode, 200); assert.equal(adm.json().manifest.harness.commit, 'abc');
    const dl = await s.f.inject({ method: 'GET', url: `/api/v1/harness/jobs/${j.id}/file?path=outputs/mesh.stl`, headers: { cookie: 'admin' } });
    assert.equal(dl.statusCode, 200); assert.equal(dl.rawPayload.toString(), 'solid x\nendsolid x\n');
    const c = await s.f.inject({ method: 'POST', url: `/api/v1/harness/cancel/${j.id}`, headers: { cookie: 'admin' } });
    assert.equal(c.json().state, 'cancelled');
  } finally { await s.close(); }
});

test('Library: finals saved once (result written back to the daemon) with casa\'s saved_by and the caller\'s project; over-cap recorded as an error; harness_save; Library inputs streamed up', async () => {
  const s = await server({ bigOutput: true });
  const cap = LIMITS.uploadBytes;
  LIMITS.uploadBytes = 32;
  try {
    const r = await s.tool(harnessRun, { steps: [{ engine: 'geometry', op: 'repair' }], project: 'Cribbage board', title: 'peg' });
    const id = r.result.id;
    LIMITS.uploadBytes = cap;
    const items = s.library.list();
    assert.equal(items.length, 1, 'one final saved, the over-cap one refused');
    const it = s.library.detail(items[0].id);
    assert.equal(it.project, 'Cribbage board'); assert.equal(it.title, 'peg (mesh)');
    assert.equal(it.revs[0].saved_by, 'worker 95711655 · Cribbage board@ct105');
    assert.match(it.revs[0].note, new RegExp(`harness job ${id} · steps · geometry repair · seed 42 · validated fail · outputs/mesh.stl`));
    const j = s.daemon.st.jobs.get(id);
    assert.deepEqual(j.outputs[0].library, { item_id: it.id, rev: 1 });
    assert.match(j.outputs[1].library.error, /over the Library's .* cap per file; it stays on Home PC/);
    assert.match(r.text, new RegExp(`output mesh: outputs/mesh.stl \\(mesh/stl\\), Library item ${it.id}: https://home.example/#library/${it.id}`));
    assert.match(r.text, /output big: .*NOT in the Library: file is/);
    await post(s, 'job', { sid: SID, id });
    assert.equal(s.library.list().length, 1, 'never saved twice');
    const sv = await s.tool(harnessSave, { job: id, outputs: ['mesh', 'previews/contact.png'] });
    assert.match(sv.text, /^mesh: Library item [0-9a-f]{16} rev 1: https:\/\/home\.example\/#library\/[0-9a-f]{16}\npreviews\/contact\.png: Library item/);
    assert.ok(s.library.list().some((i) => i.project === 'Image-3D harness'), 'harness_save without a project: the harness default');
    // A Library file as an input reaches the daemon as an upload, byte for byte.
    const lib = await s.library.save(Readable.from([Buffer.from('solid lib\nendsolid lib\n')]), { filename: 'lib.stl', project: 'P', title: 'Lib', saved_by: 'devon' });
    const k = await s.tool(harnessRun, { steps: [{ engine: 'geometry', op: 'repair' }], inputs: [{ name: 'mesh', library_id: lib.item.id }], save: 'none' });
    assert.equal(s.daemon.st.files.get(`${k.result.id}/outputs/mesh.stl`).toString(), 'solid lib\nendsolid lib\n');
    // Assets: add from a job, list.
    const a = await s.tool(harnessAssets, { action: 'add', job: id, path: 'outputs/mesh.stl', kind: 'mesh', title: 'Peg' });
    assert.match(a.text, /as_mesh_peg_a1b2c3/); assert.equal(s.daemon.st.assets[0].created_by, 'worker 95711655 · Cribbage board@ct105');
    const sc = await s.tool(harnessScript, { engine: 'blender', code: 'print(1)', outputs: ['gear.glb'], save: 'none', wait: false });
    assert.deepEqual(s.daemon.st.lastSpec.steps, [{ name: 'script', engine: 'blender', op: 'script', code: 'print(1)', outputs: ['gear.glb'] }]);
    assert.equal(s.daemon.st.lastSpec.kind, 'script');
    assert.match((await s.tool(harnessCancel, { id: sc.result.id })).text, /cancelled/);
    assert.match((await s.tool(harnessCapabilities, {})).text, /Home PC: harness api 1, online/);
    assert.match((await s.tool(harnessJob, { id })).text, /validation \(fdm\): FAIL/);
  } finally { LIMITS.uploadBytes = cap; await s.close(); }
});

test('a job left running is saved by casa\'s watcher when it finishes, even if nobody asks', async () => {
  const s = await server({ startState: 'running' });
  try {
    const j = (await post(s, 'run', { sid: SID, steps: [{ engine: 'geometry', op: 'repair' }], project: 'Cribbage board' })).json();
    assert.equal(j.state, 'running');
    s.daemon.st.jobs.get(j.id).state = 'done';
    await until(() => s.daemon.st.jobs.get(j.id).outputs[0].library);
    assert.equal(s.library.list().length, 1);
    assert.ok(s.daemon.st.jobs.get(j.id).outputs[0].library.item_id);
  } finally { await s.close(); }
});

test('imagegen and the GPU lease: waits visibly behind a harness job, then runs and releases; goes ahead (logged) when harnessd is down', async () => {
  const s = await server();
  try {
    const logs = [];
    const gen = new ImageGen({ hub: s.hub, library: s.library, publicBase: 'https://home.example', lease: s.harness.lease, sleep: () => new Promise((r) => setTimeout(r, 2)), pollMs: 1, goneGraceMs: 50, log: (m) => logs.push(m) });
    s.daemon.st.lock = 'job hj_20261206_143210_a3f9c1/step shape';
    const j0 = await gen.generate({ prompt: 'oak', project: 'Cribbage board' }, { owner: 'runner:ct105/x', saved_by: 'w', project: 'Cribbage board' });
    let j = gen.get(j0.id);
    await until(() => j.waiting_for);
    assert.equal(j.state, 'queued'); assert.equal(j.waiting_for, 'waiting for harness job hj_20261206_143210_a3f9c1/step shape');
    assert.ok(!s.hub.comfy?.includes('/prompt'), 'nothing sent to ComfyUI while the harness holds the GPU');
    s.daemon.st.lock = null;
    await until(() => ['done', 'failed'].includes(j.state));
    assert.equal(j.state, 'done', j.error); assert.equal(j.gpu_lease, 'held'); assert.equal(j.waiting_for, null);
    await until(() => !s.daemon.st.lock);
    assert.equal(s.daemon.st.lock, null, 'lease released after the job');
    assert.deepEqual([...new Set(s.daemon.st.leases.map((l) => l.split(' ')[0]))].sort(), ['acquire', 'release']);
    assert.ok(s.hub.comfy.indexOf('/free') < s.hub.comfy.length && s.daemon.st.leases.at(-1) === `release imagegen:${j.id}`);
    // harnessd down: imagegen goes ahead exactly as before, and says so.
    await s.daemon.close();
    const k0 = await gen.generate({ prompt: 'leaf', project: 'Cribbage board' }, { owner: 'runner:ct105/x', saved_by: 'w', project: 'Cribbage board' });
    const k = gen.get(k0.id);
    await until(() => ['done', 'failed'].includes(k.state));
    assert.equal(k.state, 'done', k.error); assert.match(k.gpu_lease, /^not used: the harness on this machine could not be asked/);
    assert.ok(logs.some((m) => m.includes(`job ${k.id} goes ahead without the harness GPU lease`)));
    assert.ok(s.logs.some((m) => /GPU lease acquire for imagegen:[0-9a-f]+ skipped: the harness on Home PC is not answering: harnessd is not running/.test(m)));
  } finally { await s.close(); }
});

test('a session holding the GPU lock itself is refused a job (own_lock) before anything reaches the PC', async () => {
  const asked = [];
  const s = await server({ gpuJobProblem: (sid, runner) => { asked.push([sid, runner]); return 'you hold gpu there'; } });
  try {
    for (const a of ['run', 'script']) {
      const r = await post(s, a, { sid: SID, workflow: 'x', engine: 'x' });
      assert.equal(r.statusCode, 409, a); assert.equal(r.json().error, 'own_lock'); assert.match(r.json().reason, /you hold gpu/);
    }
    assert.deepEqual(asked, [[SID, 'homepc'], [SID, 'homepc']]);
    assert.equal(s.daemon.st.jobs.size, 0);
  } finally { await s.close(); }
});
