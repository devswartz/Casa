/*
 * casa's image & 3D harness, runner side (src/harness.mjs): op `harness`
 * reaches a FAKE harnessd on 127.0.0.1 with the local token (allow-listed
 * calls only, ids and paths checked), and the harness_* tools talk to a FAKE
 * casa: uploads in parts with a whole-file sha256, downloads checked per part
 * and whole, jobs polled to the end, Library saves reported.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  harnessAllowed, harnessRefusal, harnessCall, relpathOk, putFile, getFile, harnessRun, harnessScript, harnessJob, harnessFile,
  harnessCapabilities, harnessSave, harnessAssets, harnessCancel, shapes, DESCRIPTIONS, HARNESS_TOOLS, CHUNK_BYTES,
} from '../src/harness.mjs';
import { Runner, RUNNER_FEATURES } from '../src/runner.mjs';
import { Team } from '../src/team.mjs';
import { parseConfig } from '../src/config.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const JID = 'hj_20261206_143210_a3f9c1';
const sha = (b) => createHash('sha256').update(b).digest('hex');
async function serve(handler) {
  const seen = [];
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const j = String(req.headers['content-type'] ?? '').startsWith('application/json') && body.length ? JSON.parse(String(body)) : null;
      seen.push({ method: req.method, url: req.url, json: j, auth: req.headers.authorization, host: req.headers.host, origin: req.headers.origin, ctype: req.headers['content-type'], raw: body });
      handler(req, res, j, body);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => srv.close(r)) };
}
const sendJson = (res, code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
const tokenFile = () => { const d = mkdtempSync(join(tmpdir(), 'hxtok-')); const f = join(d, 'daemon.token'); writeFileSync(f, 'tok-123\n'); return f; };

test('harness: only the allow-listed daemon calls, with ids, paths and query keys checked', () => {
  for (const [m, p] of [['GET', '/v1/health'], ['GET', '/v1/capabilities?refresh=1'], ['GET', '/v1/lock'], ['GET', '/v1/jobs?owner=runner:ct105/95711655&state=done&limit=20'],
    ['GET', `/v1/jobs/${JID}`], ['GET', `/v1/jobs/${JID}/files?dir=outputs`], ['GET', `/v1/jobs/${JID}/manifest`], ['GET', `/v1/jobs/${JID}/file?path=outputs/mesh.glb&offset=0&length=8388608`],
    ['POST', '/v1/jobs'], ['POST', `/v1/jobs/${JID}/steps`], ['POST', `/v1/jobs/${JID}/cancel`], ['POST', `/v1/jobs/${JID}/retry`], ['POST', `/v1/jobs/${JID}/library`],
    ['POST', '/v1/uploads'], ['PUT', '/v1/uploads/up_0123456789abcdef?offset=8388608'], ['POST', '/v1/uploads/up_0123456789abcdef/finish'],
    ['POST', '/v1/lock/acquire'], ['POST', '/v1/lock/renew'], ['POST', '/v1/lock/release'],
    ['GET', '/v1/assets?kind=mesh&q=oak'], ['GET', '/v1/assets/as_mesh_oak-leaf_a1b2c3'], ['POST', '/v1/assets'], ['DELETE', '/v1/assets/as_mesh_oak-leaf_a1b2c3']]) {
    assert.ok(harnessAllowed(m, p), `${m} ${p}: ${harnessRefusal(m, p)}`);
  }
  for (const [m, p, re] of [['POST', '/v1/admin/gc', /not an allowed/], ['GET', '/v1/jobs/hj_bad', /not an allowed/], ['DELETE', `/v1/jobs/${JID}`, /not an allowed/],
    ['GET', `/v1/jobs/${JID}/file?path=../../secrets/hf_token`, /relative/], ['GET', `/v1/jobs/${JID}/file?path=C:\\harness\\state\\daemon.token`, /relative/],
    ['GET', `/v1/jobs/${JID}/file?path=outputs/mesh.glb:ads`, /relative/], ['GET', `/v1/jobs/${JID}/file?path=/etc/passwd`, /relative/],
    ['GET', `/v1/jobs/${JID}/files?dir=..`, /relative/], ['GET', `/v1/jobs/${JID}/file?path=a&offset=-1`, /whole number/],
    ['GET', '/v1/health?x=1', /query key x/], ['GET', '/v1/jobs?owner=evil', /owner must be/], ['POST', '/v1/jobs/../admin/gc', /not an allowed/],
    ['GET', 'http://evil/v1/health', /not an allowed/], ['PUT', '/v1/uploads/up_x/../../y', /not an allowed/]]) {
    assert.match(harnessRefusal(m, p) ?? '', re, `${m} ${p}`);
  }
  assert.ok(relpathOk('outputs/mesh.glb') && relpathOk('steps/001-gen/outputs/a b.png'));
  for (const p of ['', '..', 'a/../b', '/x', '\\x', 'C:x', 'a:b', 'a\u0000b']) assert.equal(relpathOk(p), false, p);
});

test('harness op: token as bearer, Host 127.0.0.1:<port>, no Origin; JSON and raw upload parts; refusals never sent; no daemon / no token said plainly', async () => {
  const tf = tokenFile();
  const d = await serve((req, res, j, raw) => {
    if (req.url === '/v1/health') return sendJson(res, 200, { ok: true, api: 1 });
    if (req.url.startsWith('/v1/uploads/')) return sendJson(res, 200, { received: raw.length, sha256: sha(raw) });
    if (req.url === '/v1/jobs') return sendJson(res, 400, { error: 'unknown_workflow', reason: 'no workflow x' });
    sendJson(res, 404, { error: 'not_found', reason: 'no route' });
  });
  try {
    assert.deepEqual(await harnessCall({ method: 'GET', path: '/v1/health' }, { base: d.base, tokenFile: tf }), { status: 200, json: { ok: true, api: 1 } });
    const s = d.seen[0];
    assert.equal(s.auth, 'Bearer tok-123'); assert.equal(s.host, d.base.slice(7)); assert.equal(s.origin, undefined);
    const part = randomBytes(1000);
    const u = await harnessCall({ method: 'PUT', path: '/v1/uploads/up_0123456789abcdef?offset=0', body_b64: part.toString('base64') }, { base: d.base, tokenFile: tf });
    assert.equal(u.json.sha256, sha(part)); assert.equal(d.seen[1].ctype, 'application/octet-stream'); assert.ok(d.seen[1].raw.equals(part));
    assert.deepEqual(await harnessCall({ method: 'POST', path: '/v1/jobs', json: { workflow: 'x' } }, { base: d.base, tokenFile: tf }), { status: 400, json: { error: 'unknown_workflow', reason: 'no workflow x' } });
    assert.deepEqual(d.seen[2].json, { workflow: 'x' });
    const n = d.seen.length;
    await assert.rejects(harnessCall({ method: 'POST', path: '/v1/admin/gc' }, { base: d.base, tokenFile: tf }), /not an allowed harness call/);
    await assert.rejects(harnessCall({ method: 'PUT', path: '/v1/uploads/up_0123456789abcdef?offset=0', body_b64: Buffer.alloc(CHUNK_BYTES + 1).toString('base64') }, { base: d.base, tokenFile: tf }), /at most 8388608 bytes/);
    await assert.rejects(harnessCall({ method: 'GET', path: '/v1/health' }, { base: d.base, tokenFile: join(tmpdir(), 'nope', 'daemon.token') }), /harnessd is not installed or has never started on this machine \(no token at/);
    assert.equal(d.seen.length, n, 'nothing refused reached the daemon');
  } finally { await d.close(); }
  await assert.rejects(harnessCall({ method: 'GET', path: '/v1/health' }, { base: d.base, tokenFile: tf }), /harnessd is not running on this machine \(127\.0\.0\.1:\d+ refused: ECONNREFUSED\); task casa-harness restarts it within 5 minutes/);
});

test('runner: advertises harness1 and answers op harness through its harness function', async () => {
  assert.ok(RUNNER_FEATURES.includes('harness1') && RUNNER_FEATURES.includes('comfy1'));
  const link = Object.assign(new EventEmitter(), { sent: [], send(f) { this.sent.push(f); }, sendDurable(f) { this.sent.push(f); } });
  const config = parseConfig(JSON.stringify({ runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null', projects: [{ name: 'proj', path: '/tmp' }] }));
  const calls = [];
  const r = new Runner({ config, sdk: fakeSdk({ script: [] }), z: fakeZ, link, readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: '/tmp' },
    harness: async (a) => { calls.push(a); return { status: 200, json: { ok: 1 } }; } });
  assert.ok(r.hello().features.includes('harness1'));
  assert.deepEqual(await r.handle('harness', { method: 'GET', path: '/v1/lock', extra: 'x', timeout_ms: 5000 }), { status: 200, json: { ok: 1 } });
  assert.deepEqual(calls, [{ method: 'GET', path: '/v1/lock', json: undefined, body_b64: undefined, timeout_ms: 5000 }]);
});

/** A fake casa for the tools: jobs, uploads, files. */
async function fakeCasa(o = {}) {
  const st = { uploads: new Map(), parts: [], polls: 0, file: o.file ?? randomBytes(3 * 1024 * 1024 + 17) };
  const job = (state) => ({ id: JID, kind: 'workflow', workflow: { id: 'print.prepare', version: '1.2.0' }, state, project: 'Cribbage board', title: 'peg', position: state === 'waiting_gpu' ? 1 : null, holder_ahead: state === 'waiting_gpu' ? 'imagegen job 3f2a' : null,
    steps: [{ n: 1, name: 'repair', engine: 'geometry', op: 'repair', state: state === 'done' ? 'done' : 'running', progress: 0.5, error: null, stdout_tail: 'hello from script' }],
    outputs: state === 'done' ? [{ name: 'mesh', path: 'outputs/mesh.stl', kind: 'mesh/stl', final: true, library: { item_id: '0123456789abcdef', rev: 1, link: 'https://h/#library/0123456789abcdef' } }] : [],
    previews: state === 'done' ? ['previews/contact.png'] : [], error: null, validation_summary: state === 'done' ? { profile: 'fdm', pass: true, failed_checks: [] } : null });
  const c = await serve((req, res, j, raw) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname.replace('/api/v1/harness/agent/', '');
    if (o.refuse) return sendJson(res, 503, { error: 'harness_offline', reason: 'Home PC is asleep or offline: nothing was queued. Ask again with wake: true to wake it.' });
    if (p === 'uploads') { st.uploads.set('up_00000000000000aa', { bytes: j.bytes, got: [] }); return sendJson(res, 201, { upload: 'up_00000000000000aa', chunk_bytes: o.chunk ?? 1024 * 1024 }); }
    if (p.startsWith('uploads/') && req.method === 'PUT') { st.parts.push({ offset: Number(u.searchParams.get('offset')), sid: u.searchParams.get('sid'), n: raw.length }); st.uploads.get('up_00000000000000aa').got.push(raw); return sendJson(res, 200, { received: raw.length }); }
    if (p.endsWith('/finish')) { const all = Buffer.concat(st.uploads.get('up_00000000000000aa').got); st.finished = all; return all.length && sha(all) === j.sha256 ? sendJson(res, 200, { upload: 'up_00000000000000aa', finished: true }) : sendJson(res, 409, { error: 'checksum_mismatch', reason: 'sha256 differs' }); }
    if (p === 'run' || p === 'script') { st.submitted = j; return sendJson(res, 201, job('queued')); }
    if (p === 'job') { st.polls++; return sendJson(res, 200, job(st.polls < 2 ? 'waiting_gpu' : 'done')); }
    if (p === 'cancel') return sendJson(res, 200, { ...job('cancelled'), state: 'cancelled' });
    if (p === 'files') return sendJson(res, 200, [{ path: 'outputs/mesh.stl', bytes: st.file.length, sha256: o.badWhole ? 'f'.repeat(64) : sha(st.file), kind: 'mesh/stl' }, { path: 'previews/contact.png', bytes: st.file.length, sha256: sha(st.file) }]);
    if (p === 'file') {
      const part = st.file.subarray(j.offset, j.offset + j.length);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-sha256': o.badPart ? '0'.repeat(64) : sha(part), 'x-total-bytes': String(st.file.length) });
      return res.end(part);
    }
    if (p === 'save') return sendJson(res, 200, [{ output: 'mesh', item_id: '0123456789abcdef', rev: 2, link: 'https://h/#library/0123456789abcdef' }, { output: 'big', error: 'file over the Library 500 MB cap' }]);
    if (p === 'capabilities') return sendJson(res, 200, { api: 1, online: true, machine: 'Home PC', gpu: { name: 'RTX A2000', vram_free_mb: 11000, vram_total_mb: 12282, lock: { holder: 'imagegen job 3f2a', queue: 1 }, comfyui: { up: true } }, disk: { free_gb: 600 },
      engines: [{ id: 'geometry', version: '1.0.0', installed: true, healthy: true, ops: { repair: {} } }, { id: 'hunyuan3d21', version: '2.1.0', installed: false, ops: { shape: {} } }], workflows: [{ id: 'print.prepare', version: '1.2.0', available: true, summary: 'Repair, scale', engines: ['geometry'] }], models: [] });
    if (p === 'assets') return sendJson(res, 200, [{ id: 'as_mesh_oak_a1b2c3', kind: 'mesh', title: 'Oak', tags: ['leaf'] }]);
    sendJson(res, 404, { error: 'not_found' });
  });
  return { ...c, st };
}
const opts = (c, cwd, args, extra = {}) => ({ base: c.base, auth: 'Bearer casarun1.ct105.x', sid: 'wkr-1111', cwd, args, pollMs: 1, ...extra });

test('harness_file put/get: parts with the sid, whole-file sha256 at finish; download checked per part and whole, atomic', async () => {
  const c = await fakeCasa();
  const dir = mkdtempSync(join(tmpdir(), 'hxfile-'));
  try {
    const src = join(dir, 'in.stl'); writeFileSync(src, c.st.file);
    const put = await harnessFile(opts(c, dir, { action: 'put', local_path: 'in.stl' }));
    assert.match(put.text, /as upload up_00000000000000aa; use it as an input: \{"upload": "up_00000000000000aa"\}/);
    assert.deepEqual(c.st.parts.map((x) => x.offset), [0, 1048576, 2097152, 3145728], '1 MB parts as casa asked');
    assert.ok(c.st.parts.every((x) => x.sid === 'wkr-1111'));
    assert.ok(c.st.finished.equals(c.st.file));
    const got = await harnessFile(opts(c, dir, { action: 'get', job: JID, path: 'outputs/mesh.stl', local_path: 'out/mesh.stl' }));
    assert.match(got.text, new RegExp(`sha256 ${sha(c.st.file)}`));
    assert.ok(readFileSync(join(dir, 'out/mesh.stl')).equals(c.st.file));
    assert.ok(!existsSync(join(dir, 'out/mesh.stl.part')));
    const list = await harnessFile(opts(c, dir, { action: 'list', job: JID }));
    assert.match(list.text, /outputs\/mesh\.stl {2}\d+ bytes {2}mesh\/stl/);
  } finally { await c.close(); }
  for (const [o, re] of [[{ badPart: true }, /arrived damaged at 0 bytes/], [{ badWhole: true }, /checksum does not match the job's/]]) {
    const b = await fakeCasa(o);
    try {
      await assert.rejects(getFile(opts(b, dir, {}), JID, 'outputs/mesh.stl', join(dir, 'bad.stl')), re);
      assert.ok(!existsSync(join(dir, 'bad.stl')) && !existsSync(join(dir, 'bad.stl.part')), 'nothing half-written left behind');
    } finally { await b.close(); }
  }
  await assert.rejects(putFile(opts({ base: 'http://127.0.0.1:1' }, dir, {}), 'missing.stl'), /no such file/);
});

test('harness_run: local inputs uploaded first, submitted with the rest, waits through waiting_gpu to done, copies finals + previews', async () => {
  const c = await fakeCasa();
  const dir = mkdtempSync(join(tmpdir(), 'hxrun-'));
  try {
    writeFileSync(join(dir, 'peg.stl'), c.st.file);
    const r = await harnessRun(opts(c, dir, { workflow: 'print.prepare', version: '1.2.0', params: { units: 'mm' }, inputs: [{ name: 'mesh', path: 'peg.stl' }, { name: 'ref', library_id: 'aaaaaaaaaaaaaaaa' }],
      project: 'Cribbage board', save: 'finals', wake: true, download_dir: 'dl', wait_for_gpu_s: 60 }));
    assert.deepEqual(c.st.submitted, { sid: 'wkr-1111', workflow: 'print.prepare', version: '1.2.0', params: { units: 'mm' }, project: 'Cribbage board', save: 'finals', wake: true, wait_for_gpu_s: 60,
      inputs: { mesh: { upload: 'up_00000000000000aa' }, ref: { library_id: 'aaaaaaaaaaaaaaaa' } } });
    assert.match(r.text, /Job hj_20261206_143210_a3f9c1 \(workflow print\.prepare@1\.2\.0\): done "peg", project Cribbage board\./);
    assert.match(r.text, /output mesh: outputs\/mesh\.stl \(mesh\/stl\), Library item 0123456789abcdef: https:\/\/h\/#library\/0123456789abcdef/);
    assert.match(r.text, /validation \(fdm\): PASS/);
    assert.ok(readFileSync(join(dir, 'dl', JID, 'outputs', 'mesh.stl')).equals(c.st.file));
    assert.ok(existsSync(join(dir, 'dl', JID, 'previews', 'contact.png')));
    const nw = await harnessRun(opts(c, dir, { steps: [{ engine: 'geometry', op: 'repair' }], wait: false }));
    assert.match(nw.text, /queued[\s\S]*not waiting/);
    const sc = await harnessScript(opts(c, dir, { engine: 'blender', code: 'print(1)', outputs: ['gear.glb'] }));
    assert.deepEqual(c.st.submitted, { sid: 'wkr-1111', engine: 'blender', code: 'print(1)', outputs: ['gear.glb'] });
    assert.match(sc.text, /stdout \(tail\):\nhello from script/);
  } finally { await c.close(); }
});

test('the other tools: job (wait), cancel, capabilities table + JSON, save (refusals shown), assets; casa refusals carry the reason', async () => {
  const c = await fakeCasa();
  try {
    const j = await harnessJob(opts(c, '/', { id: JID, wait: true }));
    assert.match(j.text, /: done/);
    assert.match((await harnessCancel(opts(c, '/', { id: JID }))).text, /cancelled/);
    const cap = await harnessCapabilities(opts(c, '/', {}));
    assert.match(cap.text, /Home PC: harness api 1, online; GPU RTX A2000 11000\/12282 MB free, lock held by imagegen job 3f2a, 1 waiting/);
    assert.match(cap.text, /geometry 1\.0\.0: ready; ops repair\n {2}hunyuan3d21 2\.1\.0: not installed/);
    assert.equal(JSON.parse(cap.text.split('\n').at(-1)).machine, 'Home PC');
    const s = await harnessSave(opts(c, '/', { job: JID, outputs: ['mesh', 'big'] }));
    assert.equal(s.text, 'mesh: Library item 0123456789abcdef rev 2: https://h/#library/0123456789abcdef\nbig: NOT saved: file over the Library 500 MB cap');
    assert.match((await harnessAssets(opts(c, '/', { action: 'list' }))).text, /as_mesh_oak_a1b2c3 {2}mesh {2}Oak {2}\[leaf\]/);
  } finally { await c.close(); }
  const off = await fakeCasa({ refuse: true });
  try {
    await assert.rejects(harnessRun(opts(off, '/', { workflow: 'x' })), /Home PC is asleep or offline: nothing was queued\. Ask again with wake: true to wake it\. \(harness_offline, HTTP 503\)/);
  } finally { await off.close(); }
});

test('tool shapes parse with the real zod; descriptions and shapes cover the same tools', () => {
  const sh = shapes(z);
  assert.deepEqual(Object.keys(sh).sort(), Object.keys(DESCRIPTIONS).sort());
  assert.deepEqual(Object.keys(HARNESS_TOOLS).sort(), Object.keys(DESCRIPTIONS).sort());
  const ok = (name, v) => z.object(sh[name]).parse(v);
  ok('harness_run', { workflow: 'print.prepare', inputs: [{ name: 'mesh', path: 'a.stl' }, { name: 'b', job: JID, file: 'outputs/x.glb' }], save: ['mesh'], params: { a: 1 } });
  ok('harness_run', { steps: [{ engine: 'geometry', op: 'repair' }], save: 'none' });
  ok('harness_script', { engine: 'blender', code: 'x', outputs: ['a.glb'] });
  ok('harness_file', { action: 'get', job: JID, path: 'outputs/a.glb', download_to: '/tmp/a.glb' });
  assert.throws(() => ok('harness_file', { action: 'delete' }));
  assert.throws(() => ok('harness_run', { save: 'some' }));
});

test('team: every manager and worker gets the harness_* tools (and a prompt line) when the runner can; errors carry the reason; none otherwise', async () => {
  const calls = [];
  const ops = Object.fromEntries(Object.keys(DESCRIPTIONS).map((k) => [k, async (n, a) => { calls.push([k, n.sid]); if (a.bad) throw new Error('harness_down: harnessd is not running'); return { text: `${k} ok` }; }]));
  const mk = (harnessOps) => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab', harnessOps });
  const team = mk(ops);
  const mgr = { sid: 'mgr00000', role: 'manager', project: 'Casa', cwd: '/p', depth: 0, parent: null, usage: {}, models: {} };
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(mgr.sid, mgr); team.nodes.set(wkr.sid, wkr);
  for (const n of [mgr, wkr]) {
    const x = team.extrasFor(n.sid);
    for (const k of Object.keys(DESCRIPTIONS)) assert.ok(x.allowedTools.includes(`mcp__casa__${k}`), `${n.role} ${k}`);
    assert.match(x.systemAppend, /mcp__casa__harness_\*/);
    const run = x.tools.find((t) => t.name === 'harness_run');
    assert.equal((await run.handler({})).content[0].text, 'harness_run ok');
    const bad = await run.handler({ bad: true });
    assert.equal(bad.isError, true); assert.equal(bad.content[0].text, 'harness run failed: harness_down: harnessd is not running');
  }
  assert.deepEqual(calls.filter(([k]) => k === 'harness_run').map(([, s]) => s), ['mgr00000', 'mgr00000', 'wkr00000', 'wkr00000']);
  const plain = mk(null); plain.nodes.set(wkr.sid, wkr);
  const px = plain.extrasFor(wkr.sid);
  assert.ok(!px.allowedTools.some((t) => t.startsWith('mcp__casa__harness_'))); assert.doesNotMatch(px.systemAppend, /harness/);
});
