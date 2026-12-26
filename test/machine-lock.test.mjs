/*
 * Machine locks (src/machine-lock.ts, src/machine-lock-routes.ts): who gets
 * what in which order, limits, Devon's Free, the harness GPU lease behind
 * gpu/quiet, the saved file, and the routes. A fake clock and a fake harness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import Fastify from 'fastify';
import { LEASE_TTL_S, MachineLocks, WAITER_GONE_MS, conflicts, parseLocks } from '../dist/machine-lock.js';
import { isAgentLockPath, registerLockRoutes } from '../dist/machine-lock-routes.js';
import { LOCK_SCRIPT_SRC, VaultRelay } from '../runner/src/vault.mjs';
import { listHtml } from '../web/assets/claude-view.js';

const who = (sid, project = sid) => ({ sid: `${sid}-0000000000`, runner: 'homepc', role: 'worker', project, title: null });
const A = who('aaaaaaaa', 'Game Design'); const B = who('bbbbbbbb', 'Stavro'); const C = who('cccccccc', 'Notivelo');
const MACHINES = [{ id: 'homepc', name: 'Home PC' }, { id: 'ct105', name: 'HomeLab' }];

function setup({ gpu = null, pollMs = 40, file } = {}) {
  file ??= join(mkdtempSync(join(tmpdir(), 'casa-locks-')), 'machine-locks.json');
  const clock = { t: 1_800_000_000_000 };
  const audits = []; const logs = []; let changes = 0;
  const l = new MachineLocks({ file, machines: () => MACHINES, gpu, now: () => clock.t, pollMs, audit: (what, e) => audits.push({ what, ...e }), log: (m) => logs.push(m), changed: () => { changes++; } });
  const take = (w, locks, more = {}) => l.acquire(w, { machine: 'homepc', locks, reason: 'a test', ...more });
  /** Ask again and again, as the clients do. */
  const wait = async (w, locks, more = {}) => { for (;;) { const r = await take(w, locks, { wait_s: 600, ...more }); if (r.state === 'held') return r; } };
  return { l, file, clock, audits, logs, take, wait, changes: () => changes };
}
const code = (c, re) => (e) => { assert.equal(e.code, c, e.message); if (re) assert.match(e.message, re); return true; };
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

/** harnessd's lock: one holder, a line, acquire by the holder renews. */
function fakeGpu() {
  const g = { runner: 'homepc', holder: null, line: [], down: null, calls: [], delay: 0,
    async acquire(h, ttl) {
      g.calls.push(['acquire', h, ttl]);
      if (g.delay) await nap(g.delay);
      if (g.down) return { ok: false, reason: g.down };
      if (g.holder === h) return { ok: true, granted: true, ahead: null };
      if (!g.line.includes(h)) g.line.push(h);
      if (!g.holder && g.line[0] === h) { g.holder = g.line.shift(); return { ok: true, granted: true, ahead: null }; }
      return { ok: true, granted: false, ahead: g.holder };
    },
    async release(h) { g.calls.push(['release', h]); if (g.down) throw new Error(g.down); if (g.holder === h) g.holder = null; g.line = g.line.filter((x) => x !== h); } };
  return g;
}

test('names: quiet conflicts with everything, screen and gpu only with themselves; bad names are named', () => {
  assert.equal(conflicts(['screen'], ['gpu']), false);
  assert.equal(conflicts(['screen'], ['screen']), true);
  assert.equal(conflicts(['quiet'], ['gpu']), true);
  assert.equal(conflicts(['screen', 'gpu'], ['gpu']), true);
  assert.deepEqual(parseLocks('gpu, Screen'), ['screen', 'gpu']);
  assert.throws(() => parseLocks('sound'), code('unknown_lock', /"sound"; the locks are screen, gpu, quiet/));
  assert.throws(() => parseLocks([]), code('bad_request'));
});

test('take, refuse with the holder named, release, take', async () => {
  const h = setup();
  const r = await h.take(A, 'screen', { ttl_s: 600 });
  assert.equal(r.state, 'held'); assert.equal(r.already, false);
  assert.equal(r.hold.expires, h.clock.t + 600_000);
  await assert.rejects(h.take(B, 'screen'), code('busy', /screen on Home PC is not free: screen held by Game Design \(aaaaaaaa\) for "a test".*Nothing was taken; give a wait/));
  assert.equal(h.l.status().machines[0].waiting.length, 0, 'no wait: not in line');
  assert.equal((await h.take(B, 'gpu')).state, 'held', 'gpu beside screen');
  await assert.rejects(h.take(C, 'quiet'), code('busy', /Game Design.*Stavro/));
  assert.deepEqual((await h.l.release(A, { machine: 'Home PC' })).released, ['screen']);
  assert.equal((await h.take(C, 'screen')).state, 'held');
  assert.deepEqual(h.audits.map((a) => a.what), ['acquired', 'acquired', 'released', 'acquired']);
  assert.ok(h.changes() > 0);
});

test('locks are per machine; the machine defaults to the session\'s own; an unknown one is refused with the list', async () => {
  const h = setup();
  await h.take(A, 'screen', { machine: undefined });
  assert.equal(h.l.status().machines[0].machine, 'homepc');
  assert.equal((await h.take(B, 'screen', { machine: 'HomeLab' })).hold.machine, 'ct105');
  await assert.rejects(h.take(C, 'screen', { machine: 'laptop' }), code('unknown_machine', /homepc \(Home PC\), ct105 \(HomeLab\)/));
});

test('bad requests: no reason, limits out of range', async () => {
  const h = setup();
  await assert.rejects(h.take(A, 'screen', { reason: ' ' }), code('bad_request', /reason/));
  await assert.rejects(h.take(A, 'screen', { ttl_s: 5 }), code('bad_request', /ttl_s must be 60 to 7200/));
  await assert.rejects(h.take(A, 'screen', { wait_s: 1e9 }), code('bad_request', /wait_s/));
});

test('first come, first served; a waiter for quiet is not overtaken, and one that conflicts with nobody passes', async () => {
  const h = setup();
  await h.take(A, 'screen');
  const order = [];
  const b = h.wait(B, 'quiet').then(() => order.push('B'));
  await nap(10);
  const c = h.wait(C, 'screen').then(() => order.push('C'));
  await nap(10);
  const w = h.l.status().machines[0].waiting;
  assert.deepEqual(w.map((x) => [x.project, x.position]), [['Stavro', 1], ['Notivelo', 2]]);
  assert.match(w[1].blocked_by, /ahead in line: Stavro \(bbbbbbbb\) for quiet/);
  await assert.rejects(h.take(who('dddddddd'), 'gpu'), code('busy', /ahead in line: Stavro/), 'gpu is free, but quiet is waiting');
  await h.l.release(A, {});
  await b;
  await nap(60);
  assert.deepEqual(order, ['B']);
  await h.l.release(B, {});
  await c;
  assert.deepEqual(order, ['B', 'C']);
});

test('screen + gpu in one request: both or neither; asking for more while holding is refused; a held subset renews', async () => {
  const h = setup();
  await h.take(B, 'gpu');
  await assert.rejects(h.take(A, 'screen,gpu'), code('busy'));
  assert.equal((await h.take(A, 'screen')).state, 'held', 'the refused request left nothing behind');
  await assert.rejects(h.take(A, 'gpu', { wait_s: 60 }), code('holds_other', /already hold screen.*screen,gpu/));
  h.clock.t += 60_000;
  const again = await h.take(A, 'screen', { ttl_s: 60 });
  assert.equal(again.already, true);
  assert.equal(again.hold.expires, h.clock.t - 60_000 + 900_000, 'never cut shorter');
});

test('the time limit frees a lock, the next in line gets it, and the old holder is told', async () => {
  const h = setup();
  await h.take(A, 'screen', { ttl_s: 60 });
  h.clock.t += 50_000;
  assert.equal(h.l.renew(A, { ttl_s: 60 }).expires, h.clock.t + 60_000);
  const b = h.wait(B, 'screen');
  await nap(10);
  h.clock.t += 60_001;
  await b;
  assert.throws(() => h.l.renew(A, {}), code('not_held', /your screen reached its time limit .* ago\. Now: screen held by Stavro/));
  await assert.rejects(h.l.release(A, {}), code('not_held'));
  assert.equal(h.l.status().machines[0].holds[0].project, 'Stavro', 'the late release took nothing from B');
  assert.ok(h.audits.some((a) => a.what === 'expired'));
});

test('Devon frees a lock: the holder is told by whom; a second Free says it is gone', async () => {
  const h = setup();
  await h.take(A, 'screen');
  assert.equal(h.l.free('homepc', A.sid, 'devon').project, 'Game Design');
  assert.throws(() => h.l.renew(A, {}), code('not_held', /was freed by devon/));
  assert.throws(() => h.l.free('homepc', A.sid, 'devon'), code('not_held'));
});

test('a waiter that stopped asking leaves the line and is never given a lock', async () => {
  const h = setup();
  await h.take(A, 'screen');
  assert.equal((await h.take(B, 'screen', { wait_s: 600 })).state, 'waiting');
  await h.l.release(A, {});
  await h.l.tick();
  assert.deepEqual(h.l.status().machines[0].holds, [], 'B is not asking now');
  await assert.rejects(h.take(C, 'screen'), code('busy', /ahead in line: Stavro/), 'but keeps its place for a while');
  h.clock.t += WAITER_GONE_MS + 1;
  assert.equal((await h.take(C, 'screen')).state, 'held');
});

test('a waiter keeps its place through a runner restart; a dead one is dropped after the limit, or when its own wait is over', async () => {
  const h = setup();
  await h.take(A, 'screen', { ttl_s: 7200 });
  await h.take(B, 'screen', { wait_s: 3600 });
  const line = () => h.l.status().machines[0].waiting.map((w) => w.project);
  // C asks on all the time; B's runner is away for two minutes.
  for (let i = 0; i < 12; i++) { await h.take(C, 'screen', { wait_s: 3600 }); h.clock.t += 10_000; await h.l.tick(); }
  assert.deepEqual(line(), ['Stavro', 'Notivelo']);
  assert.equal((await h.take(B, 'screen', { wait_s: 3500 })).position, 1, 'back, at the same place');
  for (let i = 0; i < 19; i++) { await h.take(C, 'screen', { wait_s: 3600 }); h.clock.t += 10_000; await h.l.tick(); }
  assert.deepEqual(line(), ['Notivelo'], 'not back: gone');

  const k = setup();
  await k.take(A, 'screen'); await k.take(B, 'screen', { wait_s: 60 });
  k.clock.t += 59_000; await k.l.tick();
  assert.equal(k.l.status().machines[0].waiting.length, 1);
  k.clock.t += 2000; await k.l.tick();
  assert.equal(k.l.status().machines[0].waiting.length, 0);
});

test('a caller that hangs up stays out of the grant; release leaves the line; a different request goes to the back', async () => {
  const h = setup({ pollMs: 2000 });
  await h.take(A, 'screen');
  const ac = new AbortController();
  const p = h.l.acquire(B, { machine: 'homepc', locks: 'screen', reason: 'r', wait_s: 600 }, ac.signal);
  await nap(5); ac.abort();
  assert.equal((await p).state, 'waiting');
  await h.l.release(A, {});
  await h.l.tick();
  assert.equal(h.l.status().machines[0].holds.length, 0);
  assert.deepEqual(await h.l.release(B, {}), { machine: 'homepc', name: 'Home PC', released: [], left_line: true });
  assert.equal(h.l.status().machines.length, 0);

  const k = setup();
  await k.take(A, 'quiet');
  await k.take(B, 'screen', { wait_s: 600 });
  await k.take(C, 'screen', { wait_s: 600 });
  await k.take(B, 'quiet', { wait_s: 600 });
  assert.deepEqual(k.l.status().machines[0].waiting.map((w) => w.project), ['Notivelo', 'Stavro']);
});

test('a wait that ends says so and leaves the line', async () => {
  const h = setup({ pollMs: 5000 });
  await h.take(A, 'screen');
  await assert.rejects(h.take(B, 'screen', { wait_s: 1 }), code('busy', /after waiting.*out of the line/));
  assert.equal(h.l.status().machines[0].waiting.length, 0);
});

test('harness: gpu is given only with harnessd\'s lease, waits behind its job, and gives the lease back', async () => {
  const g = fakeGpu(); g.holder = 'job j1';
  const h = setup({ gpu: g });
  await assert.rejects(h.take(A, 'gpu'), code('busy', /the GPU is busy with job j1/));
  await h.l.tick();
  assert.deepEqual(g.line, [], 'the refused request left harnessd\'s line too');
  const a = h.wait(A, 'gpu');
  await nap(60);
  assert.match(h.l.status().machines[0].waiting[0].blocked_by, /busy with job j1/);
  g.holder = null;
  const r = await a;
  assert.equal(r.hold.warning, null);
  assert.equal(g.holder, 'imagegen:machine-lock Game Design/aaaaaaaa');
  assert.equal(g.calls.at(-1)[2], LEASE_TTL_S);
  await h.l.release(A, {}); await h.l.tick();
  assert.equal(g.holder, null);
});

test('harness: the lease is renewed while held, ended by the time limit, not asked for screen or another machine', async () => {
  const g = fakeGpu(); const h = setup({ gpu: g });
  await h.take(A, 'screen'); await h.take(B, 'gpu', { machine: 'ct105' });
  assert.equal(g.calls.length, 0);
  await h.l.release(A, {});
  await h.take(A, 'quiet', { ttl_s: 60 });
  assert.equal(g.calls.length, 1);
  h.clock.t += 10_000; await h.l.tick(); assert.equal(g.calls.length, 1, 'not every tick');
  h.clock.t += 25_000; await h.l.tick(); assert.equal(g.calls.length, 2);
  h.clock.t += 30_000; await h.l.tick();
  assert.equal(g.holder, null);
  assert.deepEqual(h.l.status().machines.map((m) => m.machine), ['ct105']);
});

test('harness unreachable: given with a visible warning, attached later; a lease lost to a job is shown', async () => {
  const g = fakeGpu(); g.down = 'Home PC is asleep or offline';
  const h = setup({ gpu: g });
  const r = await h.take(A, 'gpu');
  assert.match(r.hold.warning, /could not be asked \(Home PC is asleep/);
  g.down = null; await h.l.tick();
  assert.equal(h.l.status().machines[0].holds[0].warning, null);
  g.holder = 'job j2'; h.clock.t += 31_000; await h.l.tick();
  assert.match(h.l.status().machines[0].holds[0].warning, /busy with job j2/);
});

test('harness: a request withdrawn while harnessd is being asked keeps no lease', async () => {
  const g = fakeGpu(); g.delay = 30; const h = setup({ gpu: g, pollMs: 2000 });
  const p = h.take(A, 'gpu', { wait_s: 600 }); const out = assert.rejects(p, code('withdrawn'));
  await nap(10);
  await h.l.release(A, {});
  await out; await nap(80); await h.l.tick();
  assert.equal(g.holder, null); assert.deepEqual(g.line, []);
  assert.equal(h.l.status().machines.length, 0);
});

test('a session holding gpu or quiet may not queue a harness job there (it would wait for itself)', async () => {
  const h = setup({ gpu: fakeGpu() });
  assert.equal(h.l.gpuJobProblem(A.sid, 'homepc'), null);
  await h.take(A, 'quiet');
  assert.match(h.l.gpuJobProblem(A.sid, 'homepc'), /wait for your own lock/);
  assert.equal(h.l.gpuJobProblem(B.sid, 'homepc'), null);
});

test('a casa restart keeps holders and the line; a hold that ran out meanwhile is expired', async () => {
  const h = setup();
  await h.take(A, 'screen', { ttl_s: 60 }); await h.take(B, 'screen', { wait_s: 600 });
  const k = setup({ file: h.file });
  assert.equal(k.l.status().machines[0].holds[0].project, 'Game Design');
  assert.equal(k.l.status().machines[0].waiting[0].project, 'Stavro');
  k.clock.t += 61_000;
  assert.equal(k.l.status().machines.length, 1, 'only the waiter is left to show');
  assert.throws(() => k.l.renew(A, {}), code('not_held', /time limit/));
});

test('an unreadable file refuses everything with the reason, and works again once it is repaired', async () => {
  for (const bad of ['{nope', '{}', '{"holds":[{"sid":"x"}],"waiters":[],"ended":[]}']) {
    const file = join(mkdtempSync(join(tmpdir(), 'casa-locks-')), 'machine-locks.json');
    writeFileSync(file, bad);
    const h = setup({ file });
    await assert.rejects(h.take(A, 'screen'), code('locks_unavailable', /cannot read its lock file/));
    assert.throws(() => h.l.renew(A, {}), code('locks_unavailable'));
    assert.match(h.l.status().problem, /cannot read/);
    assert.equal(readFileSync(file, 'utf8'), bad, 'left as it was');
    rmSync(file);
    assert.equal((await h.take(A, 'screen')).state, 'held');
    assert.equal(h.l.status().problem, null);
  }
});

test('what cannot be saved is not given', async () => {
  const h = setup();
  await h.take(A, 'screen');
  mkdirSync(`${h.file}.tmp`);   // the write fails
  await assert.rejects(h.take(B, 'gpu'), code('locks_unavailable', /cannot save/));
  await assert.rejects(h.l.release(A, {}), code('locks_unavailable'));
  assert.equal(h.l.status().machines[0].holds.length, 1);
  assert.match(h.l.status().problem, /cannot save/);
  rmSync(`${h.file}.tmp`, { recursive: true });
  await h.l.tick();
  assert.equal(h.l.status().problem, null);
  assert.ok(existsSync(h.file));
});

// --------------------------------------------------------------- routes ---
async function web() {
  const h = setup();
  const app = Fastify(); const audits = [];
  app.addHook('preHandler', async (req) => { if (req.headers.cookie === 'admin') req.principal = { user: 'devon', role: 'admin' }; });
  const sessions = { [A.sid]: { ...A }, [B.sid]: { ...B, title: 'Render' }, chat: { runner: 'homepc', role: null, project: 'x' } };
  registerLockRoutes(app, { locks: h.l, audit: { log: (e) => audits.push(e) }, canView: (r) => r.principal?.role === 'admin', runnerFor: (x) => (x === 'Bearer pc' ? 'homepc' : x === 'Bearer ct' ? 'ct105' : null), session: (s) => sessions[s] ?? null });
  const post = (a, payload, authorization = 'Bearer pc') => app.inject({ method: 'POST', url: `/api/v1/locks/agent/${a}`, payload, headers: { authorization } });
  return { h, app, audits, post };
}

test('routes: exact agent paths; no bearer 404; not a team session of that runner 403, audited', async () => {
  assert.ok(isAgentLockPath('POST', '/api/v1/locks/agent/acquire'));
  assert.ok(!isAgentLockPath('GET', '/api/v1/locks/agent/status'));
  assert.ok(!isAgentLockPath('POST', '/api/v1/locks/release'));
  const { post, audits } = await web();
  assert.equal((await post('status', { sid: A.sid }, 'nope')).statusCode, 404);
  assert.equal((await post('status', { sid: A.sid }, 'Bearer ct')).statusCode, 403);
  assert.equal((await post('acquire', { sid: 'chat', locks: 'screen', reason: 'x' })).statusCode, 403);
  assert.equal(audits.filter((a) => a.decision === 'deny').length, 2);
});

test('routes: the holder is casa\'s own record, whatever the body says; Devon sees and frees; others 404', async () => {
  const { post, app, audits } = await web();
  const r = await post('acquire', { sid: A.sid, locks: ['screen'], reason: 'ui', project: 'Fake', title: 'Fake' });
  assert.equal(r.statusCode, 200); assert.equal(r.json().hold.project, 'Game Design');
  const busy = await post('acquire', { sid: B.sid, locks: 'screen', reason: 'x' });
  assert.equal(busy.statusCode, 409); assert.equal(busy.json().error, 'busy'); assert.match(busy.json().reason, /Game Design/);
  assert.equal((await post('renew', { sid: A.sid })).json().hold.machine, 'homepc');
  assert.equal((await post('status', { sid: B.sid })).json().machines[0].holds.length, 1);
  const headers = { cookie: 'admin' };
  assert.equal((await app.inject({ url: '/api/v1/locks' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/locks/release', payload: { machine: 'homepc', sid: A.sid } })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/v1/locks', headers })).json().machines[0].name, 'Home PC');
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/locks/release', headers, payload: { machine: 'homepc', sid: A.sid } })).statusCode, 200);
  assert.ok(audits.some((a) => a.method === 'locks.free' && a.user === 'devon'));
  assert.match((await post('release', { sid: A.sid })).json().reason, /freed by devon/);
});

test('routes: a caller that hangs up while waiting is not given the lock', async () => {
  const { h, app, post } = await web();
  await post('acquire', { sid: A.sid, locks: 'screen', reason: 'ui' });
  h.l.d.pollMs = 5000;
  await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const ac = new AbortController();
    const p = fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/locks/agent/acquire`, { method: 'POST', signal: ac.signal, headers: { authorization: 'Bearer pc', 'content-type': 'application/json' }, body: JSON.stringify({ sid: B.sid, locks: 'screen', reason: 'x', wait_s: 600 }) });
    await nap(50); ac.abort(); await assert.rejects(p); await nap(50);
    await post('release', { sid: A.sid }); await h.l.tick();
    assert.equal(h.l.status().machines[0].holds.length, 0);
    assert.equal(h.l.status().machines[0].waiting.length, 1);
  } finally { await app.close(); }
});

// ------------------------------------------------- the whole way, for real ---
test('casa-lock through the runner relay to the real server: waits its turn, runs, frees', async () => {
  const { h, app } = await web();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const relay = new VaultRelay({ casa: () => ({ base: `http://127.0.0.1:${app.server.address().port}`, auth: 'Bearer pc' }) });
  await relay.start();
  const dir = mkdtempSync(join(tmpdir(), 'casa-lock-e2e-'));
  const cli = (sid, ...args) => new Promise((r) => execFile('bash', [LOCK_SCRIPT_SRC, ...args], { cwd: dir, timeout: 30_000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, ...relay.envFor(sid) } }, (e, out, err) => r({ status: e ? e.code : 0, out, err })));
  try {
    const a = await cli(A.sid, 'acquire', '--machine', 'homepc', '--lock', 'screen', '--reason', 'ui test');
    assert.equal(a.status, 0, a.err);
    const busy = await cli(B.sid, 'acquire', '--machine', 'homepc', '--lock', 'quiet', '--reason', 'audio', '--wait', '0');
    assert.equal(busy.status, 1, busy.err); assert.match(busy.err, /Game Design/);
    const run = cli(B.sid, 'run', '--machine', 'homepc', '--lock', 'quiet', '--reason', 'audio', '--', 'sh', '-c', 'echo ran; exit 7');
    for (let i = 0; i < 500 && !h.l.status().machines[0].waiting.length; i++) await nap(20);
    assert.equal(h.l.status().machines[0].waiting[0]?.project, 'Stavro');
    assert.equal(h.l.status().machines[0].holds[0].project, 'Game Design');
    assert.equal((await cli(A.sid, 'release', '--machine', 'homepc')).status, 0);
    const r = await run;
    assert.equal(r.status, 7, r.err); assert.match(r.out, /ran/);
    assert.deepEqual(h.l.status().machines, [], 'freed after the command');
  } finally { await relay.stop(); app.server.closeAllConnections(); await app.close(); }
});

test('a runner restart with two commands in line: both carry on, in the same order', async () => {
  const { h, app } = await web();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const dir = mkdtempSync(join(tmpdir(), 'casa-lock-restart-'));
  const up = async () => { const r = new VaultRelay({ casa: () => ({ base: `http://127.0.0.1:${app.server.address().port}`, auth: 'Bearer pc' }), portFile: join(dir, 'relay-port') }); await r.start(); return r; };
  let relay = await up();
  const cli = (sid) => new Promise((r) => execFile('bash', [LOCK_SCRIPT_SRC, 'run', '--machine', 'homepc', '--lock', 'screen', '--reason', 'x', '--', 'sh', '-c', `echo ${sid.slice(0, 1)} >> order`], { cwd: dir, timeout: 30_000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CASA_LOCK_RETRY_S: '0.2', ...relay.envFor(sid) } }, (e, out, err) => r({ status: e ? e.code : 0, err })));
  const inLine = async (n) => { for (let i = 0; i < 500 && h.l.status().machines[0].waiting.length < n; i++) await nap(20); assert.equal(h.l.status().machines[0].waiting.length, n); };
  try {
    await h.take(C, 'screen');
    const b = cli(B.sid); await inLine(1);
    const a = cli(A.sid); await inLine(2);
    const s = relay.server; relay.stop(); s.closeAllConnections();
    for (let i = 0; i < 500 && [...h.l.seen.values()].some((x) => x.open); i++) await nap(20);   // casa saw both hang up
    await h.l.release(C, {});           // free while nobody can ask: given to nobody
    await nap(500); await h.l.tick();
    assert.equal(h.l.status().machines[0].holds.length, 0);
    await inLine(2);
    relay = await up();
    for (const r of await Promise.all([b, a])) assert.equal(r.status, 0, r.err);
    assert.equal(readFileSync(join(dir, 'order'), 'utf8'), 'b\na\n');
    assert.deepEqual(h.l.status().machines, []);
  } finally { relay.stop(); app.server.closeAllConnections(); await app.close(); }
});

// ------------------------------------------------------ the Claude page ---
test('Claude page: held locks take no room; a lock fault is still shown, escaped', async () => {
  const { take, l, clock } = setup();
  await take(A, 'screen');
  const home = (machine_locks) => listHtml({ runners: [], sessions: [], machine_locks }, {}, clock.t);
  assert.equal(home(l.status()), home(undefined));
  assert.match(home({ problem: 'cannot read its <lock> file', machines: [] }), /cwarn[^]*Machine locks: cannot read its &lt;lock&gt; file/);
});
