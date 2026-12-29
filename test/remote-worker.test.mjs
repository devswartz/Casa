/*
 * start_worker {machine} (2026-12-17): a manager on one runner starts a
 * worker on another (heavy jobs on the Home PC). casa wakes the machine with
 * the same wakeRunner/sendMagic as the Wake button, waits, checks it (runner
 * feature, project registered, a usable token) and calls its
 * start_remote_worker; the worker's spawn names a parent on another runner,
 * which casa accepts only after asking for it. remote_worker_op carries
 * message/stop down, remote_team carries the worker's news up (held while the
 * manager's runner is away). Replays are answered, never run twice.
 *
 * FAKE RUNNERS over a real WebSocket and a FAKE direct sender; no packet is
 * ever sent. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, limitsProblem, parseRunners, parseWake, secretHash } from '../dist/claude.js';

const SECRETS = { ct105: 'c'.repeat(48), homepc: 'h'.repeat(48), workpc: 'w'.repeat(48) };
const ENTRIES = `ct105:personal:${secretHash(SECRETS.ct105)},homepc:work:${secretHash(SECRETS.homepc)},workpc:work:${secretHash(SECRETS.workpc)}`;
const WAKE = 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105';
const MACHINE = { ct105: 'HomeLab', homepc: 'Home PC', workpc: 'Work PC' };
const FEAT = ['accounts1', 'wake1', 'probe1', 'team1', 'rworker1'];
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup({ wake = WAKE, remoteWaitMs = 3000, direct = 'ok', remoteStartWaitMs, dir = mkdtempSync(join(tmpdir(), 'casa-rworker-')) } = {}) {
  const store = new ClaudeStore(dir);
  const audits = [];
  const directSent = [];
  const { entries } = parseRunners(ENTRIES);
  const hub = new ClaudeHub(store, entries, {
    push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret',
    wake: wake ? parseWake(wake, entries.map((e) => e.id)).entries : [], wakeTimeoutMs: 60_000,
    wakeDirect: direct ? async (a) => { directSent.push(a); return { sent: [{ to: a.ip, port: 9 }] }; } : null,
    remoteWaitMs, remotePollMs: 10, remoteStartWaitMs,
  });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  const MGR = randomUUID();
  store.create({ id: MGR, runner: 'ct105', account: 'personal', machine: 'HomeLab', project: 'casa', cwd: '/srv/casa', title: 'Casa', status: 'idle', mode: 'default', model: null, owner: 'devon', created_at: 1, last_activity: 1, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0, role: 'manager', root_id: MGR });
  return { hub, store, dir, audits, directSent, MGR, url: `ws://127.0.0.1:${wss.address().port}` };
}

/** A fake runner. `onReq(f, r)` answers casa's requests (an Error refuses). */
async function runner(url, id, { features = FEAT, projects = [{ name: 'casa', path: '/c' }], tokens = null, onReq, hello = {} } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.${id}.${SECRETS[id]}` } });
  const got = [];
  const r = { ws, got, reqs: (op) => got.filter((f) => f.type === 'req' && f.op === op), frames: (t) => got.filter((f) => f.type === t) };
  r.send = (f) => { const fid = f.id ?? randomUUID(); ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  r.acked = (fid) => got.some((f) => f.type === 'ack' && (f.ids ?? [f.id]).includes(fid));
  ws.on('message', async (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      let data;
      try { data = (onReq && await onReq(f, r)) ?? { ok: true }; } catch (e) { data = e; }
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((res) => ws.on('open', res));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: id === 'ct105' ? 'personal' : 'work', machine: MACHINE[id], platform: 'linux', projects, models: [], commands: [], live: [], features, ...hello }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  if (tokens) r.send({ type: 'accounts', mode: 'auto', accounts: tokens });
  closers.push(() => ws.terminate());
  return r;
}

/** homepc's start_remote_worker: spawn the worker under the manager's sid, then answer. */
const starter = (seen = []) => async (f, r) => {
  if (f.op !== 'start_remote_worker') return undefined;
  seen.push(f.args);
  const sid = randomUUID();
  const m = f.args.manager;
  const fid = r.send({ type: 'spawn', sid, parent: m.sid, root: m.root, depth: (m.depth ?? 0) + 1, role: 'worker', project: f.args.project, cwd: '/wt/x', title: 'Render', task: 't', model: 'sonnet', scope: [], ts: Date.now() });
  await until(() => r.acked(fid));
  return { id: sid.slice(0, 8), sid, title: 'Render', machine: 'homepc', cwd: '/wt/x' };
};
const result = async (r, fid) => { await until(() => r.frames('remote_worker_result').some((x) => x.id === fid)); return r.frames('remote_worker_result').find((x) => x.id === fid); };
const ask = (r, MGR, machine = 'homepc', args = { task: 'Render the video', title: 'Render' }) => r.send({ type: 'remote_worker', sid: MGR, machine, args });

test('online target: casa starts the worker there; the spawn under a manager on another runner is accepted; ops and news flow', async () => {
  const h = await setup();
  const seen = [];
  const ct = await runner(h.url, 'ct105');
  const hp = await runner(h.url, 'homepc', { onReq: async (f, r) => (f.op === 'remote_worker_op' ? { done: f.args.op } : starter(seen)(f, r)) });
  const fid = ask(ct, h.MGR, 'Home PC');
  const res = await result(ct, fid);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.machine, 'homepc');
  assert.ok(ct.acked(fid));
  assert.equal(seen[0].project, 'casa');
  assert.equal(seen[0].manager.sid, h.MGR);
  assert.equal(seen[0].manager.runner, 'ct105');
  assert.equal(seen[0].args.task, 'Render the video');
  const row = h.store.get(res.data.sid);
  assert.equal(row.runner, 'homepc');
  assert.equal(row.machine, 'Home PC');
  assert.equal(row.parent_id, h.MGR);
  assert.equal(h.directSent.length, 0, 'an online machine is never woken');
  // a replayed frame is answered again, not run twice
  ct.send({ id: fid, type: 'remote_worker', sid: h.MGR, machine: 'homepc', args: { task: 'Render the video' } });
  await until(() => ct.frames('remote_worker_result').filter((x) => x.id === fid).length === 2);
  assert.equal(hp.reqs('start_remote_worker').length, 1);
  // message down
  const op = ct.send({ type: 'remote_worker_op', sid: h.MGR, worker: res.data.sid, op: 'message', args: { text: 'use h265' } });
  const opr = await result(ct, op);
  assert.deepEqual(opr.data, { done: 'message' });
  assert.equal(hp.reqs('remote_worker_op')[0].args.worker, res.data.sid);
  // news up
  const nf = hp.send({ type: 'remote_team', to_runner: 'ct105', to_sid: h.MGR, items: [{ kind: 'report', sid: res.data.sid, text: 'done', state: 'done' }, { kind: 'said', sid: randomUUID(), text: 'stray' }] });
  await until(() => ct.frames('remote_team').length === 1 && hp.acked(nf));
  const t = ct.frames('remote_team')[0];
  assert.equal(t.to_sid, h.MGR);
  assert.deepEqual(t.items.map((i) => i.text), ['done'], 'an item for a worker that is not this manager\'s is dropped');
});

test('a spawn naming a manager on another runner is refused unless casa asked for it', async () => {
  const h = await setup();
  await runner(h.url, 'ct105');
  const hp = await runner(h.url, 'homepc');
  const sid = randomUUID();
  hp.send({ type: 'spawn', sid, parent: h.MGR, root: h.MGR, depth: 1, role: 'worker', project: 'casa', cwd: '/x', title: 'w', task: 't', model: 'haiku', scope: [], ts: Date.now() });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!h.store.get(sid), 'not grafted onto ct105\'s team');
});

test('asleep target: woken through the shared wake path, waited for, then started', async () => {
  const h = await setup();
  const ct = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? { sent: [{ to: '192.168.12.255', port: 9 }] } : undefined) });
  const fid = ask(ct, h.MGR);
  await until(() => h.directSent.length === 1 && ct.reqs('wake').length === 1);
  assert.equal(h.directSent[0].mac, '08B4D2EC4F28');
  await runner(h.url, 'homepc', { onReq: starter() });
  const res = await result(ct, fid);
  assert.equal(res.ok, true, res.error);
  assert.ok(h.store.events(h.MGR).some((x) => x.e.k === 'note' && /Woke Home PC for a worker/.test(x.e.text)));
  assert.ok(h.audits.some((a) => a.method === 'claude.runner_wake'));
});

test('refusals name the reason: cannot wake, did not come up, old runner, project not registered, no token, not a manager, own machine', async () => {
  // no wake entry
  {
    const h = await setup({ wake: null });
    const ct = await runner(h.url, 'ct105');
    const res = await result(ct, ask(ct, h.MGR));
    assert.equal(res.ok, false);
    assert.match(res.error, /homepc is offline and casa cannot wake it \(no wake entry in CASA_CLAUDE_WAKE\)/);
  }
  // woken but never connects
  {
    const h = await setup({ remoteWaitMs: 150 });
    const ct = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? { sent: [{ to: '192.168.12.255', port: 9 }] } : undefined) });
    const res = await result(ct, ask(ct, h.MGR));
    assert.match(res.error, /homepc did not come up within 0 s of the wake/);
    assert.ok(h.audits.some((a) => a.method === 'claude.remote_worker' && a.decision === 'deny'));
  }
  // every relay failed
  {
    const h = await setup({ direct: null });
    const ct = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? new Error('no route') : undefined) });
    const res = await result(ct, ask(ct, h.MGR));
    assert.equal(res.ok, false);
    assert.match(res.error, /ct105/);
  }
  const h = await setup();
  const ct = await runner(h.url, 'ct105');
  // old runner
  const old = await runner(h.url, 'homepc', { features: ['team1'] });
  assert.match((await result(ct, ask(ct, h.MGR))).error, /predates workers for other machines.*POST \/api\/v1\/claude\/runners\/homepc\/update/);
  old.ws.terminate();
  await until(() => !h.hub.online('homepc'));
  // project missing
  const np = await runner(h.url, 'homepc', { projects: [{ name: 'other', path: '/o' }] });
  const e1 = (await result(ct, ask(ct, h.MGR))).error;
  assert.match(e1, /the project "casa" is not registered on homepc: add it with POST \/api\/v1\/claude\/runners\/homepc\/projects \{"name":"casa","path":/);
  np.ws.terminate();
  await until(() => !h.hub.online('homepc'));
  // no token
  const nt = await runner(h.url, 'homepc', { tokens: [{ name: 'work', token: 'missing', token_state: 'missing', usage: null, checked: false, fault: null }] });
  await new Promise((r) => setTimeout(r, 50));
  assert.match((await result(ct, ask(ct, h.MGR))).error, /homepc has no usable Claude token \(work: missing\): a login there is Devon's step/);
  assert.equal(nt.reqs('start_remote_worker').length, 0);
  // own machine, unknown machine, empty task
  assert.match((await result(ct, ask(ct, h.MGR, 'HomeLab'))).error, /this manager's own machine/);
  assert.match((await result(ct, ask(ct, h.MGR, 'nas'))).error, /no machine "nas": casa's runners are ct105, homepc, workpc/);
  assert.match((await result(ct, ask(ct, h.MGR, 'homepc', { task: ' ' }))).error, /task is required/);
  // a session that is not a manager here
  assert.match((await result(ct, ct.send({ type: 'remote_worker', sid: randomUUID(), machine: 'homepc', args: { task: 'x' } }))).error, /only a manager/);
});

test('remote_team for a manager whose runner is offline is held and delivered at its hello', async () => {
  const h = await setup();
  const hp = await runner(h.url, 'homepc', { onReq: starter() });
  let ct = await runner(h.url, 'ct105');
  const res = await result(ct, ask(ct, h.MGR));
  ct.ws.terminate();
  await until(() => !h.hub.online('ct105'));
  const nf = hp.send({ type: 'remote_team', to_runner: 'ct105', to_sid: h.MGR, items: [{ kind: 'question', sid: res.data.sid, text: 'which codec?', qid: 'q1' }] });
  await until(() => hp.acked(nf));
  ct = await runner(h.url, 'ct105');
  await until(() => ct.frames('remote_team').length === 1);
  assert.equal(ct.frames('remote_team')[0].items[0].qid, 'q1');
});

test('remote_worker_op: only the worker\'s own manager; stop on a sleeping machine says so; message wakes it', async () => {
  const h = await setup();
  const ct = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? { sent: [{ to: '192.168.12.255', port: 9 }] } : undefined) });
  const hp = await runner(h.url, 'homepc', { onReq: starter() });
  const res = await result(ct, ask(ct, h.MGR));
  assert.match((await result(ct, ct.send({ type: 'remote_worker_op', sid: h.MGR, worker: randomUUID(), op: 'stop' }))).error, /not a worker of this manager/);
  assert.match((await result(ct, ct.send({ type: 'remote_worker_op', sid: h.MGR, worker: res.data.sid, op: 'merge' }))).error, /unknown op merge/);
  hp.ws.terminate();
  await until(() => !h.hub.online('homepc'));
  assert.match((await result(ct, ct.send({ type: 'remote_worker_op', sid: h.MGR, worker: res.data.sid, op: 'stop' }))).error, /homepc is offline/);
  assert.equal(h.directSent.length, 0, 'a stop does not wake');
  const mf = ct.send({ type: 'remote_worker_op', sid: h.MGR, worker: res.data.sid, op: 'message', args: { text: 'hi' } });
  await until(() => h.directSent.length === 1);
  const hp2 = await runner(h.url, 'homepc', { onReq: (f) => (f.op === 'remote_worker_op' ? { told: true } : undefined) });
  assert.deepEqual((await result(ct, mf)).data, { told: true });
  assert.equal(hp2.reqs('remote_worker_op').length, 1);
});

test('after hand offs of the manager: news reaches the new session, and its message/stop reach the worker', async () => {
  const h = await setup();
  const ct = await runner(h.url, 'ct105');
  // Like the real runner: it knows the worker by the manager that started it, and refuses any other.
  const hp = await runner(h.url, 'homepc', { onReq: async (f, r) => {
    if (f.op !== 'remote_worker_op') return starter()(f, r);
    if (f.args.manager !== h.MGR) return new Error('no such worker of that manager on this runner');
    return f.args.args.text === 'fail' ? new Error('it is merged; start a new worker instead') : { done: f.args.op };
  } });
  const { sid } = (await result(ct, ask(ct, h.MGR))).data;
  let mgr = h.MGR;
  for (let i = 0; i < 2; i++) { // what src/handoff.ts startManager records
    const next = randomUUID();
    h.store.create({ ...h.store.get(mgr), id: next, root_id: next, rotated_to: null });
    h.store.db.prepare('UPDATE claude_sessions SET parent_id = ? WHERE parent_id = ?').run(next, mgr);
    h.store.db.prepare('UPDATE claude_sessions SET rotated_to = ? WHERE id = ?').run(next, mgr);
    mgr = next;
  }
  const nf = hp.send({ type: 'remote_team', to_runner: 'ct105', to_sid: h.MGR, items: [{ kind: 'report', sid, text: 'done', state: 'done' }] });
  await until(() => hp.acked(nf));
  await until(() => ct.frames('remote_team').length === 1);
  assert.equal(ct.frames('remote_team')[0].to_sid, mgr);
  assert.equal(ct.frames('remote_team')[0].items[0].state, 'done');
  const op = async (from, o, args = {}) => result(ct, ct.send({ type: 'remote_worker_op', sid: from, worker: sid, op: o, args }));
  assert.deepEqual((await op(mgr, 'message', { text: 'hi' })).data, { done: 'message' });
  assert.deepEqual((await op(mgr, 'stop')).data, { done: 'stop' });
  // any other refusal is passed on, not asked again; the old manager has no say any more
  const n = hp.reqs('remote_worker_op').length;
  assert.match((await op(mgr, 'message', { text: 'fail' })).error, /it is merged/);
  assert.equal(hp.reqs('remote_worker_op').length, n + 3);
  assert.match((await op(h.MGR, 'stop')).error, /not a worker of this manager/);
  assert.equal(hp.reqs('remote_worker_op').length, n + 3);
});

const ONCE = [...FEAT, 'rwonce1'];

test('a remote start is waited for longer than the runner\'s worktree add limit', async () => {
  const h = await setup();
  const waits = [];
  const real = h.hub.request.bind(h.hub);
  h.hub.request = (id, op, args, ms) => { if (op === 'start_remote_worker') waits.push([ms, args.request]); return real(id, op, args, ms); };
  const ct = await runner(h.url, 'ct105');
  const hp = await runner(h.url, 'homepc', { onReq: starter(), hello: { worktree_add_ms: 3_600_000 } });
  const fid = ask(ct, h.MGR);
  assert.equal((await result(ct, fid)).ok, true);
  assert.ok(waits[0][0] > 3_890_000 && waits[0][0] <= 3_900_000, String(waits[0][0]));
  assert.equal(waits[0][1], fid, 'the frame id names the request, so the runner can tell a repeat');
  hp.ws.terminate();
  await until(() => !h.hub.online('homepc'));
  await runner(h.url, 'homepc', { onReq: starter() });
  await result(ct, ask(ct, h.MGR));
  assert.ok(waits[1][0] > 2_090_000 && waits[1][0] <= 2_100_000, `a runner that says nothing: 35 min (${waits[1][0]})`);
});

test('the link to the worker\'s machine drops mid-start: casa asks again and the worker is tracked', async () => {
  const h = await setup();
  const ct = await runner(h.url, 'ct105');
  const hp = await runner(h.url, 'homepc', { features: ONCE, onReq: () => new Promise(() => {}) });
  const fid = ask(ct, h.MGR);
  await until(() => hp.reqs('start_remote_worker').length === 1);
  hp.ws.terminate();
  await until(() => !h.hub.online('homepc'));
  const hp2 = await runner(h.url, 'homepc', { features: ONCE, onReq: starter() });
  const res = await result(ct, fid);
  assert.equal(res.ok, true, res.error);
  assert.equal(h.store.get(res.data.sid).parent_id, h.MGR);
  assert.equal(hp2.reqs('start_remote_worker')[0].args.request, fid);
});

test('unknown outcome is said as such; a runner without rwonce1 is never asked twice; a refusal is passed on as it is', async () => {
  {
    const h = await setup({ remoteStartWaitMs: 150 });
    const ct = await runner(h.url, 'ct105');
    const hp = await runner(h.url, 'homepc', { features: ONCE, onReq: () => new Promise(() => {}) });
    const res = await result(ct, ask(ct, h.MGR));
    assert.match(res.error, /did not answer start_remote_worker, so casa does not know whether the worker started on homepc.*returns that worker while it is active, never a second one/);
    assert.equal(hp.reqs('start_remote_worker').length, 1);
  }
  {
    const h = await setup();
    const ct = await runner(h.url, 'ct105');
    const hp = await runner(h.url, 'homepc', { onReq: () => new Promise(() => {}) });
    const fid = ask(ct, h.MGR);
    await until(() => hp.reqs('start_remote_worker').length === 1);
    hp.ws.terminate();
    assert.match((await result(ct, fid)).error, /the link to homepc dropped, so casa does not know.*check homepc before starting it again/);
  }
  {
    const h = await setup();
    const ct = await runner(h.url, 'ct105');
    const hp = await runner(h.url, 'homepc', { features: ONCE, onReq: () => new Error('git worktree add failed: timed out after 1800 s') });
    assert.equal((await result(ct, ask(ct, h.MGR))).error, 'git worktree add failed: timed out after 1800 s');
    assert.equal(hp.reqs('start_remote_worker').length, 1);
  }
});

test('a late spawn is accepted by a casa restarted during the start', async () => {
  const h = await setup();
  const ct = await runner(h.url, 'ct105');
  const hp = await runner(h.url, 'homepc', { onReq: () => new Promise(() => {}) });
  ask(ct, h.MGR);
  await until(() => hp.reqs('start_remote_worker').length === 1);
  const again = await setup({ dir: h.dir });
  const hp2 = await runner(again.url, 'homepc');
  const sid = randomUUID();
  const fid = hp2.send({ type: 'spawn', sid, parent: h.MGR, root: h.MGR, depth: 1, role: 'worker', project: 'casa', cwd: '/x', title: 'w', task: 't', model: 'haiku', scope: [], ts: Date.now() });
  await until(() => hp2.acked(fid));
  assert.equal(again.store.get(sid).parent_id, h.MGR);
});

test('the manager\'s runner is away when the start ends: the frame is not acked, and its replay gets the answer', async () => {
  const h = await setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  const ct = await runner(h.url, 'ct105');
  const hp = await runner(h.url, 'homepc', { onReq: async (f, r) => { await gate; return starter()(f, r); } });
  const fid = ask(ct, h.MGR);
  await until(() => hp.reqs('start_remote_worker').length === 1);
  ct.ws.terminate();
  await until(() => !h.hub.online('ct105'));
  release();
  await until(() => h.audits.some((a) => a.method === 'claude.remote_worker' && a.decision === 'allow'));
  const ct2 = await runner(h.url, 'ct105');
  ct2.send({ id: fid, type: 'remote_worker', sid: h.MGR, machine: 'homepc', args: { task: 'Render the video' } });
  assert.equal((await result(ct2, fid)).ok, true);
  assert.equal(hp.reqs('start_remote_worker').length, 1);
});

test('casa accepts the same budget ranges as the runner', () => {
  assert.equal(limitsProblem({ budgetMinutes: 2880, budgetUnits: 200_000_000 }), null);
  assert.ok(limitsProblem({ budgetMinutes: 2881 }));
  assert.ok(limitsProblem({ budgetUnits: 200_000_001 }));
});
