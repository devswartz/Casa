/*
 * casa's image generator, runner side (src/comfy.mjs): op `comfy` reaches a
 * FAKE ComfyUI on 127.0.0.1 (allowed routes only), and the generate_image
 * tool submits to and polls a FAKE casa.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { comfyAllowed, comfyCall, generateImage, runWorkflow, imageStatus } from '../src/comfy.mjs';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, RUNNER_FEATURES } from '../src/runner.mjs';
import { Team } from '../src/team.mjs';
import { parseConfig } from '../src/config.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
async function serve(handler) {
  const seen = [];
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const j = req.headers['content-type'] === 'application/json' ? JSON.parse(String(body)) : null;
      seen.push({ method: req.method, url: req.url, json: j, auth: req.headers.authorization, ctype: req.headers['content-type'], raw: body });
      handler(req, res, j);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => srv.close(r)) };
}
const sendJson = (res, code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };

test('comfy: only the allowed ComfyUI routes', () => {
  for (const [m, p] of [['GET', '/system_stats'], ['GET', '/queue'], ['GET', '/object_info/CheckpointLoaderSimple'], ['POST', '/prompt'], ['POST', '/free'],
    ['GET', '/history/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'], ['GET', '/view?filename=casa%2Fbw_00001_.png&subfolder=casa&type=output']]) assert.ok(comfyAllowed(m, p), `${m} ${p}`);
  for (const [m, p] of [['GET', '/prompt'], ['POST', '/upload/mask'], ['GET', '/history'], ['GET', '/view?filename=../../x'.replace('/', ' ')], ['DELETE', '/queue'],
    ['GET', '/object_info/../x'], ['POST', '/interrupt'], ['GET', '/api/userdata'], ['GET', 'http://evil/system_stats']]) assert.ok(!comfyAllowed(m, p), `${m} ${p}`);
});

test('comfy: JSON calls, /view as base64, refused route never sent, a stopped ComfyUI is said plainly', async () => {
  const c = await serve((req, res, j) => {
    if (req.url === '/prompt') return sendJson(res, 200, { prompt_id: 'p1', got: j });
    if (req.url === '/upload/image') return sendJson(res, 200, { name: 'casa_j1_ref.png', subfolder: '', type: 'input' });
    if (req.url.startsWith('/view')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
    sendJson(res, 200, { system: { os: 'nt' } });
  });
  try {
    assert.deepEqual(await comfyCall({ method: 'GET', path: '/system_stats' }, { base: c.base }), { status: 200, json: { system: { os: 'nt' } } });
    const p = await comfyCall({ method: 'POST', path: '/prompt', json: { prompt: { 1: {} } } }, { base: c.base });
    assert.equal(p.json.prompt_id, 'p1');
    assert.deepEqual(p.json.got, { prompt: { 1: {} } });
    const v = await comfyCall({ method: 'GET', path: '/view?filename=a.png&type=output' }, { base: c.base });
    assert.equal(v.type, 'image/png'); assert.equal(v.bytes, PNG.length); assert.ok(Buffer.from(v.b64, 'base64').equals(PNG));
    await assert.rejects(comfyCall({ method: 'POST', path: '/upload/mask' }, { base: c.base }), /not an allowed ComfyUI call/);
    await assert.rejects(comfyCall({ method: 'POST', path: '/upload/image', upload: { filename: '../x.png', b64: 'AA==' } }, { base: c.base }), /plain image file name/);
    assert.equal(c.seen.length, 3);
    const up = await comfyCall({ method: 'POST', path: '/upload/image', upload: { filename: 'casa_j1_ref.png', b64: PNG.toString('base64'), overwrite: true } }, { base: c.base });
    assert.deepEqual(up.json, { name: 'casa_j1_ref.png', subfolder: '', type: 'input' });
    assert.match(c.seen[3].ctype, /^multipart\/form-data; boundary=/);
    assert.ok(c.seen[3].raw.includes(PNG), 'the image bytes are in the form');
    assert.match(c.seen[3].raw.toString('latin1'), /name="image"; filename="casa_j1_ref.png"/);
    assert.match(c.seen[3].raw.toString('latin1'), /name="overwrite"\r\n\r\ntrue/);
  } finally { await c.close(); }
  await assert.rejects(comfyCall({ method: 'GET', path: '/system_stats' }, { base: c.base }), /ComfyUI is not running on this machine/);
});

test('runner: advertises comfy1 and answers op comfy through its comfy function', async () => {
  assert.ok(RUNNER_FEATURES.includes('comfy1'));
  const link = Object.assign(new EventEmitter(), { sent: [], send(f) { this.sent.push(f); }, sendDurable(f) { this.sent.push(f); } });
  const config = parseConfig(JSON.stringify({ runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null', projects: [{ name: 'proj', path: '/tmp' }] }));
  const calls = [];
  const r = new Runner({ config, sdk: fakeSdk({ script: [] }), z: fakeZ, link, readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: '/tmp' },
    comfy: async (a) => { calls.push(a); return { status: 200, json: { ok: 1 } }; } });
  assert.ok(r.hello().features.includes('comfy1'));
  assert.deepEqual(await r.handle('comfy', { method: 'GET', path: '/queue', extra: 'x' }), { status: 200, json: { ok: 1 } });
  assert.deepEqual(calls, [{ method: 'GET', path: '/queue', json: undefined, upload: undefined }]);
});

test('generate_image: submits with the session, polls to done, returns the Library id; download_to copies it', async () => {
  let polls = 0;
  const done = { id: 'j1', state: 'done', item_id: 'abcdef0123456789', link: 'https://home.example/#library/abcdef0123456789', title: 'Oak', project: 'Cribbage board',
    created_at: 1000, finished_at: 31000, params: { seed: 7, width: 1024, height: 512, steps: 4, model: 'flux1-schnell-fp8.safetensors', style: 'engraving', bw: true } };
  const c = await serve((req, res, j) => {
    if (req.url === '/api/v1/imagegen/agent/generate') return sendJson(res, 201, { id: 'j1', state: 'queued' });
    if (req.url === '/api/v1/imagegen/agent/job') { polls++; return sendJson(res, 200, polls < 2 ? { id: 'j1', state: 'running' } : done); }
    sendJson(res, 500, {});
  });
  try {
    const dl = [];
    const r = await generateImage({ base: c.base, auth: 'Bearer casarun1.x.y', sid: 'S1', cwd: '/w', pollMs: 5,
      args: { prompt: 'oak leaves', project: 'Cribbage board', width: 1024, height: 512, seed: 7, bogus: 1, download_to: 'oak.png' },
      download: async (g) => { dl.push(g); return { text: 'copied to /w/oak.png' }; } });
    assert.deepEqual(c.seen[0].json, { sid: 'S1', prompt: 'oak leaves', project: 'Cribbage board', width: 1024, height: 512, seed: 7 });
    assert.equal(c.seen[0].auth, 'Bearer casarun1.x.y');
    assert.deepEqual(c.seen[1].json, { sid: 'S1', id: 'j1' });
    assert.match(r.text, /item abcdef0123456789: https:\/\/home\.example\/#library\/abcdef0123456789/);
    assert.match(r.text, /seed 7, 1024x512, 4 steps/);
    assert.match(r.text, /copied to \/w\/oak\.png/);
    assert.deepEqual(dl, [{ id: 'abcdef0123456789', download_to: 'oak.png' }]);
  } finally { await c.close(); }
});

test('generate_image fails visibly: asleep (casa\'s reason), a failed job, an old casa, no prompt', async () => {
  let mode = 'asleep';
  const c = await serve((req, res) => {
    if (mode === 'old') return sendJson(res, 404, { error: 'not_found' });
    if (mode === 'asleep') return sendJson(res, 503, { error: 'imagegen_offline', reason: 'Home PC (homepc) is asleep or offline: nothing was queued' });
    if (req.url.endsWith('/generate')) return sendJson(res, 201, { id: 'j2', state: 'queued' });
    sendJson(res, 200, { id: 'j2', state: 'failed', error: 'ComfyUI: out of memory' });
  });
  const o = { base: c.base, auth: 'a', sid: 'S', cwd: '/', pollMs: 5 };
  try {
    await assert.rejects(generateImage({ ...o, args: { prompt: 'x' } }), /asleep or offline: nothing was queued \(HTTP 503\)/);
    mode = 'fail';
    await assert.rejects(generateImage({ ...o, args: { prompt: 'x' } }), /job j2 failed: ComfyUI: out of memory/);
    mode = 'old';
    await assert.rejects(generateImage({ ...o, args: { prompt: 'x' } }), /casa does not offer image generation/);
    const before = c.seen.length;
    await assert.rejects(generateImage({ ...o, args: { prompt: '  ' } }), /prompt is required/);
    assert.equal(c.seen.length, before);
  } finally { await c.close(); }
});

test('team: every manager and worker gets generate_image (and a prompt line) when the runner can; errors carry the reason; none otherwise', async () => {
  const mk = (gen) => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab', generateImage: gen });
  const calls = [];
  const team = mk(async (n, a) => { calls.push(n.sid); if (a.prompt === 'bad') throw new Error('asleep'); return { text: 'Saved: #library/i1' }; });
  const mgr = { sid: 'mgr00000', role: 'manager', project: 'Casa', cwd: '/p', depth: 0, parent: null, usage: {}, models: {} };
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(mgr.sid, mgr); team.nodes.set(wkr.sid, wkr);
  for (const n of [mgr, wkr]) {
    const x = team.extrasFor(n.sid);
    assert.ok(x.allowedTools.includes('mcp__casa__generate_image'), n.role);
    assert.match(x.systemAppend, /mcp__casa__generate_image/);
    const tool = x.tools.find((t) => t.name === 'generate_image');
    assert.equal((await tool.handler({ prompt: 'ok' })).content[0].text, 'Saved: #library/i1');
    const bad = await tool.handler({ prompt: 'bad' });
    assert.equal(bad.isError, true); assert.equal(bad.content[0].text, 'No image: asleep');
  }
  assert.deepEqual(calls, ['mgr00000', 'mgr00000', 'wkr00000', 'wkr00000']);
  const plain = mk(null); plain.nodes.set(wkr.sid, wkr);
  assert.ok(!plain.extrasFor(wkr.sid).allowedTools.includes('mcp__casa__generate_image'));
});

test('comfy_run: workflow from a file, inputs from disk and the Library, polls, copies outputs; status says asleep plainly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'comfyrun-'));
  writeFileSync(join(dir, 'wf.json'), JSON.stringify({ 1: { class_type: 'LoadImage', inputs: { image: 'ref.png' } }, 9: { class_type: 'SaveImage', inputs: { images: ['1', 0] } } }));
  writeFileSync(join(dir, 'ref.png'), PNG);
  let polls = 0;
  const done = { id: 'j9', state: 'done', created_at: 0, finished_at: 12000, outputs: [
    { node: '9', filename: 'out_00001_.png', item_id: '0123456789abcdef', link: 'https://h/#library/0123456789abcdef' },
    { node: '9', filename: 'out_00002_.png', item_id: null, link: null }] };
  const c = await serve((req, res) => {
    if (req.url.endsWith('/run')) return sendJson(res, 201, { id: 'j9', state: 'uploading' });
    if (req.url.endsWith('/job')) { polls++; return sendJson(res, 200, polls < 2 ? { id: 'j9', state: 'running' } : done); }
    if (req.url.endsWith('/output')) { res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-filename': 'x' }); return res.end(PNG); }
    if (req.url.endsWith('/status')) return sendJson(res, 200, { machine: 'Home PC (homepc)', online: false, comfy: false, models: [], error: 'asleep', active: 0 });
    sendJson(res, 500, {});
  });
  try {
    const out = join(dir, 'out');
    const r = await runWorkflow({ base: c.base, auth: 'A', sid: 'S', cwd: dir, pollMs: 5,
      args: { workflow_path: 'wf.json', inputs: [{ name: 'ref.png', path: 'ref.png' }, { name: 'mask.png', library_id: 'fedcba9876543210', rev: 2 }], project: 'Cribbage board', save: true, download_dir: 'out' } });
    const sent = c.seen[0].json;
    assert.equal(sent.sid, 'S'); assert.equal(sent.project, 'Cribbage board'); assert.equal(sent.save, true);
    assert.equal(sent.workflow[1].inputs.image, 'ref.png');
    assert.deepEqual(sent.inputs, [{ name: 'ref.png', b64: PNG.toString('base64') }, { name: 'mask.png', library_id: 'fedcba9876543210', rev: 2 }]);
    assert.match(r.text, /Job j9 done in 12 s: 2 image\(s\)/);
    assert.match(r.text, /\[0\] node 9: out_00001_.png, Library item 0123456789abcdef/);
    assert.match(r.text, /\[1\] node 9: out_00002_.png \(not saved\)/);
    assert.ok(readFileSync(join(out, 'out_00002_.png')).equals(PNG));
    assert.deepEqual(c.seen.filter((x) => x.url.endsWith('/output')).map((x) => x.json.index), [0, 1]);
    const st = await imageStatus({ base: c.base, auth: 'A', sid: 'S' });
    assert.match(st.text, /^Home PC \(homepc\): ASLEEP\/OFFLINE; ComfyUI DOWN \(asleep\)/);
    await assert.rejects(runWorkflow({ base: c.base, auth: 'A', sid: 'S', cwd: dir, args: { workflow: {}, workflow_path: 'wf.json' } }), /not both/);
    await assert.rejects(runWorkflow({ base: c.base, auth: 'A', sid: 'S', cwd: dir, args: { workflow: { 1: {} }, inputs: [{ name: 'a.png', path: 'nope.png' }] } }), /no such file/);
    await assert.rejects(runWorkflow({ base: c.base, auth: 'A', sid: 'S', cwd: dir, args: {} }), /workflow \(or workflow_path\) is required/);
  } finally { await c.close(); }
});

test('team: comfy_run and comfy_status on every manager and worker when the runner can', async () => {
  const team = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab',
    imageOps: { run: async () => ({ text: 'ran' }), status: async () => { throw new Error('casa down'); } } });
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(wkr.sid, wkr);
  const x = team.extrasFor(wkr.sid);
  assert.ok(x.allowedTools.includes('mcp__casa__comfy_run') && x.allowedTools.includes('mcp__casa__comfy_status'));
  assert.equal((await x.tools.find((t) => t.name === 'comfy_run').handler({})).content[0].text, 'ran');
  assert.equal((await x.tools.find((t) => t.name === 'comfy_status').handler({})).content[0].text, 'No status: casa down');
});
