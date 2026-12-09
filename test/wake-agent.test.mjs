/*
 * wake_pc's casa side (src/wake-agent.ts): POST /api/v1/claude/agent/wake and
 * /wake/status with a runner's bearer + a team sid; machine names; the LAN
 * probe through the waker (op probe, feature probe1); and the failure text
 * that says WHICH failure it was. FAKE RUNNERS over a real WebSocket, as in
 * test/wake.test.mjs; no packet is sent, no host is probed.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, parseWake, secretHash, wakeFailText } from '../dist/claude.js';
import { isAgentWakePath, registerWakeAgentRoutes } from '../dist/wake-agent.js';

const SECRETS = { ct105: 'c'.repeat(48), homepc: 'h'.repeat(48), workpc: 'w'.repeat(48) };
const ENTRIES = `ct105:personal:${secretHash(SECRETS.ct105)},homepc:work:${secretHash(SECRETS.homepc)},workpc:work:${secretHash(SECRETS.workpc)}`;
const WAKE = 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup({ wakeTimeoutMs = 60_000 } = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-wakeagent-')));
  const audits = [];
  const { entries } = parseRunners(ENTRIES);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', wake: parseWake(WAKE, entries.map((e) => e.id)).entries, wakeTimeoutMs });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  const sessions = { MGR00000aa: { runner: 'workpc', role: 'manager', project: 'Cribbage board' }, CHAT0000aa: { runner: 'workpc', role: null, project: 'x' } };
  let comfyUp = true;
  registerWakeAgentRoutes(app, {
    hub, audit: { log: (e) => audits.push(e) },
    runnerFor: (h) => { const a = authenticateRunner(h, entries); return a.ok ? a.entry.id : null; },
    session: (sid) => sessions[sid] ?? null,
    comfy: async (r) => (r === 'homepc' ? comfyUp : null),
  });
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); });
  const post = (path, payload, id = 'workpc') => app.inject({ method: 'POST', url: `/api/v1/claude/agent/wake${path}`, payload, headers: { authorization: `Bearer casarun1.${id}.${SECRETS[id]}` } });
  return { hub, audits, post, app, setComfy: (v) => { comfyUp = v; }, url: `ws://127.0.0.1:${wss.address().port}` };
}

async function runner(url, id, { features = ['accounts1', 'wake1', 'probe1'], onReq } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.${id}.${SECRETS[id]}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      const data = onReq ? onReq(f) : { ok: true };
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: id === 'ct105' ? 'personal' : 'work', machine: { ct105: 'HomeLab', homepc: 'Home PC', workpc: 'Work PC' }[id], platform: 'linux', projects: [{ name: 'home', path: '/h' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  return { ws, got, reqs: (op) => got.filter((f) => f.type === 'req' && f.op === op) };
}
const SENT = { sent: [{ to: '192.168.12.255', port: 9 }, { to: '192.168.12.255', port: 7 }] };

test('only these two exact POST paths skip the cookie check', () => {
  assert.ok(isAgentWakePath('POST', '/api/v1/claude/agent/wake'));
  assert.ok(isAgentWakePath('POST', '/api/v1/claude/agent/wake/status?x=1'));
  assert.ok(!isAgentWakePath('GET', '/api/v1/claude/agent/wake'));
  assert.ok(!isAgentWakePath('POST', '/api/v1/claude/agent/wake/other'));
});

test('auth: no runner bearer 404; a sid of another runner or not a team session 403, audited', async () => {
  const h = await setup();
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/claude/agent/wake', payload: { sid: 'MGR00000aa', machine: 'homepc' } })).statusCode, 404);
  assert.equal((await h.post('', { sid: 'MGR00000aa', machine: 'homepc' }, 'ct105')).statusCode, 403);
  assert.equal((await h.post('', { sid: 'CHAT0000aa', machine: 'homepc' })).statusCode, 403);
  assert.ok(h.audits.some((a) => a.decision === 'deny' && a.reason === 'not a team session'));
  assert.equal((await h.post('', { sid: 'MGR00000aa' })).statusCode, 400);
});

test('wake: by id or machine name, through the Wake path; unknown and unwakeable machines say which ones casa can wake', async () => {
  const h = await setup();
  const waker = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? SENT : { up: false, open: [], refused: [] }) });
  const unknown = await h.post('', { sid: 'MGR00000aa', machine: 'nas' });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().reason, 'casa knows no machine "nas"; machines casa can wake: homepc');
  const nowake = await h.post('', { sid: 'MGR00000aa', machine: 'Work PC' });
  assert.equal(nowake.statusCode, 409);
  assert.match(nowake.json().reason, /workpc has no wake entry/);
  const r = await h.post('', { sid: 'MGR00000aa', machine: 'homepc' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual({ runner: r.json().runner, already: r.json().already_online, state: r.json().wake.state }, { runner: 'homepc', already: false, state: 'waiting' });
  assert.deepEqual(waker.reqs('wake').map((f) => f.args), [{ mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.122' }]);
  assert.ok(h.audits.some((a) => a.method === 'claude.runner_wake' && a.user === 'runner:workpc/MGR00000 (wake_pc)'));
  // status: offline, so the waker probes the LAN.
  const st = await h.post('/status', { sid: 'MGR00000aa', machine: 'homepc' });
  assert.deepEqual({ online: st.json().online, up: st.json().host.up, comfy: st.json().comfy }, { online: false, up: false, comfy: null });
  assert.deepEqual(waker.reqs('probe').map((f) => f.args), [{ ip: '192.168.12.122' }]);
  // It comes up: by its machine name now, with ComfyUI; no probe while online.
  await runner(h.url, 'homepc');
  const up = await h.post('/status', { sid: 'MGR00000aa', machine: 'home pc' });
  assert.deepEqual({ online: up.json().online, host: up.json().host, comfy: up.json().comfy, machine: up.json().machine, wake: up.json().wake.state }, { online: true, host: null, comfy: true, machine: 'Home PC', wake: 'done' });
  assert.equal(waker.reqs('probe').length, 1);
  const again = await h.post('', { sid: 'MGR00000aa', machine: 'homepc' });
  assert.equal(again.json().already_online, true);
  assert.equal(waker.reqs('wake').length, 1);
});

test('status: a waker without probe1 gives host null; a failing probe gives the error', async () => {
  const h = await setup();
  await runner(h.url, 'ct105', { features: ['accounts1', 'wake1'] });
  assert.equal((await h.post('/status', { sid: 'MGR00000aa', machine: 'homepc' })).json().host, null);
  const h2 = await setup();
  await runner(h2.url, 'ct105', { onReq: (f) => (f.op === 'probe' ? new Error('EPERM') : SENT) });
  assert.match((await h2.post('/status', { sid: 'MGR00000aa', machine: 'homepc' })).json().host.error, /ct105 could not probe 192\.168\.12\.122: EPERM/);
});

test('a failed Wake says which failure it was once the LAN probe answers', async () => {
  const h = await setup({ wakeTimeoutMs: 60 });
  await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? SENT : { up: true, open: [3389], refused: [] }) });
  await h.post('', { sid: 'MGR00000aa', machine: 'homepc' });
  const wake = () => h.hub.runnerList().find((r) => r.id === 'homepc').wake;
  await until(() => /IS awake/.test(wake().error ?? ''));
  assert.equal(wake().state, 'failed');
  assert.match(wake().error, /^homepc did not come back within \d+ min, but it IS awake: its OS answers on the LAN \(TCP 3389\)\. Its casa runner is not running \(it starts at sign-in/);
});

test('wakeFailText: awake / nothing answers / could not check', () => {
  assert.match(wakeFailText('homepc', 5, { up: false, open: [], refused: [] }), /nothing answers on the LAN: it is hibernating, shut down or without power .* Press its power button$/);
  assert.match(wakeFailText('homepc', 5, { error: 'x' }), /could not check the LAN: x/);
  assert.equal(wakeFailText('homepc', 5, null), 'homepc did not come back within 5 min. Wake works from sleep; from hibernate or shutdown only once Wake-on-LAN is set up for them');
});
