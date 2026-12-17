/*
 * Wake button: CASA_CLAUDE_WAKE parsing, POST /api/v1/claude/runners/:runner/wake
 * (sent -> online -> done, timeout, waker offline or too old, already online),
 * the audit trail, and the UI pieces (Machines card, Home rows, New session).
 *
 * Driven by FAKE RUNNERS over a real WebSocket: the waker's `wake` op is
 * answered by a script, no packet is ever sent. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, FEATURES, authenticateRunner, parseRunners, parseWake, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { machineCardHtml, machinesSectionHtml } from '../web/assets/machines-view.js';
import { asleep, homeVerdict, listHtml, newHtml, newRunners, wakeButtonHtml, wakeLabel, wakeResultHtml } from '../web/assets/claude-view.js';

const SECRETS = { ct105: 'c'.repeat(48), homepc: 'h'.repeat(48) };
const ENTRIES = `ct105:personal:${secretHash(SECRETS.ct105)},homepc:work:${secretHash(SECRETS.homepc)}`;
const WAKE = 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup({ wakeTimeoutMs = 60_000, wake = WAKE } = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-wake-')));
  const audits = [];
  const { entries } = parseRunners(ENTRIES);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', wake: parseWake(wake, entries.map((e) => e.id)).entries, wakeTimeoutMs });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audits.push(e) }, signingSecret: 's3cret' });
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); });
  return { hub, audits, post: (url) => app.inject({ method: 'POST', url, payload: {} }), url: `ws://127.0.0.1:${wss.address().port}` };
}

async function runner(url, id, { features = ['accounts1', 'wake1'], onReq } = {}) {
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: id === 'ct105' ? 'personal' : 'work', machine: id === 'ct105' ? 'HomeLab' : 'Home PC', platform: 'linux', projects: [{ name: 'home', path: '/h' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  return { ws, got, wakeReqs: () => got.filter((f) => f.type === 'req' && f.op === 'wake') };
}
const SENT = { mac: '08:b4:d2:ec:4f:28', bytes: 102, sent: [{ to: '192.168.12.255', port: 9 }, { to: '192.168.12.255', port: 7 }] };
const okWaker = (f) => (f.op === 'wake' ? SENT : { ok: true });
const wakeOf = (hub, id) => hub.runnerList().find((r) => r.id === id).wake;

test('parseWake: the five fields, strictly; bad entries are reported and skipped', () => {
  const ids = ['ct105', 'homepc'];
  assert.deepEqual(parseWake(WAKE, ids), { entries: [{ runner: 'homepc', mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.179', waker: 'ct105', relays: ['ct105'] }], problems: [] });
  assert.equal(parseWake('homepc:08b4d2ec4f28:192.168.12.255:192.168.12.179:ct105').entries[0].mac, '08B4D2EC4F28');
  assert.deepEqual(parseWake('', ids), { entries: [], problems: [] });
  const bad = [
    'homepc:08B4D2EC4F28:192.168.12.255:ct105', 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105:x', 'homepc:08:B4:D2:EC:4F:28:192.168.12.255:192.168.12.179:ct105',
    'homepc:08B4D2EC4F2:192.168.12.255:192.168.12.179:ct105', 'homepc:08B4D2EC4F2Z:192.168.12.255:192.168.12.179:ct105',
    'homepc:08B4D2EC4F28:192.168.12.256:192.168.12.179:ct105', 'homepc:08B4D2EC4F28:192.168.12.255:host.lan:ct105',
    'Home PC:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105', 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:nope',
    'nope:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105', 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:homepc', 'homepc::192.168.12.255:192.168.12.179:ct105',
  ];
  for (const b of bad) { const r = parseWake(b, ids); assert.equal(r.entries.length, 0, b); assert.equal(r.problems.length, 1, b); }
  const mixed = parseWake(`${WAKE},junk,${WAKE}`, ids);
  assert.equal(mixed.entries.length, 1);
  assert.equal(mixed.problems.length, 2);
  assert.match(mixed.problems[1], /duplicate/);
});

test('route: sent, then the machine says hello: done, audited, and it was told the mac and addresses only', async () => {
  const h = await setup();
  const waker = await runner(h.url, 'ct105', { onReq: okWaker });
  assert.ok(FEATURES.length > 0);
  assert.equal(wakeOf(h.hub, 'homepc').state, null);
  assert.deepEqual({ waker: wakeOf(h.hub, 'homepc').waker, ready: wakeOf(h.hub, 'homepc').ready }, { waker: 'ct105', ready: true });
  const r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 202);
  assert.equal(r.json().already_online, false);
  assert.deepEqual(waker.wakeReqs().map((f) => f.args), [{ mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.179' }]);
  assert.equal(wakeOf(h.hub, 'homepc').state, 'waiting');
  assert.equal(wakeOf(h.hub, 'homepc').sent, 2);
  await runner(h.url, 'homepc');
  const w = wakeOf(h.hub, 'homepc');
  assert.equal(w.state, 'done');
  assert.ok(w.ended >= w.started);
  assert.ok(h.audits.some((a) => a.method.endsWith('/wake') && a.target === 'homepc' && a.decision === 'allow'), 'the request');
  assert.ok(h.audits.some((a) => a.method === 'claude.runner_wake' && a.decision === 'allow'), 'the outcome');
  // Online now: another tap sends nothing.
  const again = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().already_online, true);
  assert.equal(waker.wakeReqs().length, 1);
});

test('route: a machine that never comes back fails after the timeout, saying wake works only from sleep', async () => {
  const h = await setup({ wakeTimeoutMs: 80 });
  await runner(h.url, 'ct105', { onReq: okWaker });
  assert.equal((await h.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202);
  await until(() => wakeOf(h.hub, 'homepc').state === 'failed');
  assert.match(wakeOf(h.hub, 'homepc').error, /did not come back within \d+ min\. Wake works from sleep; from hibernate or shutdown only once Wake-on-LAN is set up/);
  assert.ok(h.audits.some((a) => a.method === 'claude.runner_wake' && a.decision === 'deny'));
  // A late hello does not rewrite a failed wake.
  await runner(h.url, 'homepc');
  assert.equal(wakeOf(h.hub, 'homepc').state, 'failed');
});

test('route: waker offline or without wake1, no wake entry, unknown runner, a second tap, a waker error', async () => {
  const h = await setup();
  let r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'wake_unavailable');
  assert.match(r.json().detail, /nothing was sent; tried .*ct105: offline/);
  const old = await runner(h.url, 'ct105', { features: ['accounts1'], onReq: okWaker });
  r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 409);
  assert.match(r.json().detail, /predates wake/);
  assert.equal(old.wakeReqs().length, 0);
  assert.equal(wakeOf(h.hub, 'homepc').ready, false);
  assert.equal(wakeOf(h.hub, 'homepc').state, null, 'nothing was tracked');
  old.ws.close();
  await until(() => !h.hub.online('ct105'));
  const bad = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? new Error('wake: the MAC must be 12 hex digits') : { ok: true }) });
  r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 409, 'every relay failed: nothing was sent, each named');
  assert.match(r.json().detail, /nothing was sent; tried .*ct105: wake: the MAC must be 12 hex/);
  assert.equal(wakeOf(h.hub, 'homepc').state, null);
  bad.ws.close();
  await until(() => !h.hub.online('ct105'));
  const good = await runner(h.url, 'ct105', { onReq: okWaker });
  assert.equal((await h.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202);
  assert.equal((await h.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202, 'a second tap is the same wake');
  assert.equal(good.wakeReqs().length, 1, 'one packet, not two');
  assert.equal((await h.post('/api/v1/claude/runners/nobody/wake')).statusCode, 404);
  const none = await setup({ wake: '' });
  await runner(none.url, 'ct105', { onReq: okWaker });
  r = await none.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 409);
  assert.match(r.json().detail, /no wake entry/);
  assert.equal(none.hub.runnerList().find((x) => x.id === 'homepc').wake, null);
});

// -------------------------------------------------------------------- UI ---
const NOW = 1_800_000_000_000;
const sleeper = (wake = {}, over = {}) => ({ id: 'homepc', account: 'work', online: false, machine: 'Home PC', last_seen: NOW - 3_600_000, projects: [{ name: 'home', path: 'C:\\Claude' }], features: ['team1'], accounts: [], models: [],
  wake: { waker: 'ct105', ready: true, state: null, by: null, started: null, ended: null, error: null, sent: 0, ...wake }, ...over });
const lab = { id: 'ct105', account: 'personal', online: true, machine: 'HomeLab', projects: [{ name: 'casa', path: '/c' }], features: ['team1'], accounts: [], models: [], wake: null };
const ov = (...runners) => ({ runners, sessions: [], rejected: [], projects: [], needs: [] });

test('UI: an offline machine with a wake entry is Asleep with a Wake button; one without stays Offline', () => {
  assert.ok(asleep(sleeper()));
  assert.ok(!asleep({ ...sleeper(), online: true }));
  assert.ok(!asleep({ ...sleeper(), wake: null }));
  const card = machineCardHtml(sleeper(), ov(lab, sleeper()), {}, NOW);
  assert.match(card, /Asleep · last seen/);
  assert.match(card, /data-wake="homepc"[^>]*>Wake</);
  assert.doesNotMatch(card, /Offline/);
  const plain = machineCardHtml(sleeper({}, { wake: null }), ov(lab), {}, NOW);
  assert.match(plain, /Offline/);
  assert.doesNotMatch(plain, /data-wake/);
  assert.doesNotMatch(machineCardHtml({ ...sleeper(), online: true }, ov(lab), {}, NOW), /data-wake/);
});

test('UI: the button counts up while waking, then shows the result; a failure reads in full and offers Wake again', () => {
  const waking = sleeper({ state: 'waiting', started: NOW - 12_400 });
  assert.equal(wakeLabel(waking, NOW), 'Waking… 12 s');
  assert.match(wakeButtonHtml(waking), /disabled[^>]*>Waking… \d+ s</);
  const done = sleeper({ state: 'done', started: NOW - 20_000, ended: NOW - 6_000 });
  assert.match(wakeResultHtml(done, NOW), /Woke in 14 s/);
  const failed = sleeper({ state: 'failed', started: NOW - 200_000, ended: NOW, error: 'homepc did not come back within 3 min. Wake works only from sleep, not hibernate or shutdown' });
  assert.match(wakeResultHtml(failed, NOW), /Wake works only from sleep/);
  assert.match(wakeButtonHtml(failed), />Wake again</);
  assert.equal(wakeResultHtml(waking, NOW), '');
  const noWaker = machineCardHtml(sleeper({ ready: false }), ov(sleeper({ ready: false })), {}, NOW);
  assert.match(noWaker, /disabled/);
  assert.match(noWaker, /ct105 sends the wake packet and is offline/);
});

test('UI: Machines shows a CASA_CLAUDE_WAKE problem instead of hiding it', () => {
  const html = machinesSectionHtml({ ...ov(lab), wake_problems: ['bad wake runner id Home PC'] }, {}, NOW);
  assert.match(html, /CASA_CLAUDE_WAKE: bad wake runner id Home PC/);
  assert.doesNotMatch(machinesSectionHtml(ov(lab), {}, NOW), /CASA_CLAUDE_WAKE/);
});

test('UI: Home says asleep, in the verdict, the Projects rows and the In terminals rows', () => {
  const o = ov(lab, sleeper());
  assert.deepEqual(homeVerdict(o), ['off', 'Home PC asleep']);
  assert.deepEqual(homeVerdict(ov(lab, sleeper({}, { wake: null }))), ['off', 'Home PC offline']);
  o.sessions = [{ id: 's1', runner: 'homepc', title: 'Fix it', project: 'home', status: 'idle', role: 'manager', last_activity: NOW - 5000, created_at: NOW - 9000, seen_at: NOW }];
  const ext = { homepc: { sessions: [{ id: 'x1', title: 'Terminal chat', cwd: 'C:\\Claude', last: NOW - 3_600_000 }] } };
  const html = listHtml(o, ext, NOW);
  assert.match(html, /class="pln"[^>]*>.*Home PC · asleep/s);
  assert.match(html, /Terminal chat<\/b><s>[^<]*asleep/);
  assert.doesNotMatch(listHtml(ov(lab, sleeper({}, { wake: null })), ext, NOW), /asleep/);
});

test('UI: New session offers the sleeping machine; starting there wakes it (no button to press first); an online machine is unchanged', () => {
  const o = ov(lab, sleeper());
  assert.deepEqual(newRunners(o).map((r) => r.id), ['ct105', 'homepc']);
  const form = { runner: 'homepc' };
  const html = newHtml(o, form);
  assert.match(html, /data-asleep="homepc"/);
  assert.match(html, /Home PC is asleep\. Starting wakes it; the chat begins when it is back/);
  assert.doesNotMatch(html, /data-wake=/, 'no Wake-first button: the start wakes it');
  assert.match(html, /<option value="homepc" selected>Home PC \(asleep\)<\/option>/);
  assert.match(newHtml(o, { runner: 'ct105' }), /data-asleep=""/);
  assert.doesNotMatch(newHtml(o, { runner: 'ct105' }), /data-wake=/);
  // Only a sleeper (nothing online) still opens the page, and can start there.
  assert.match(newHtml(ov(sleeper()), {}), /Starting wakes it/);
  assert.match(newHtml(ov({ ...sleeper({}, { wake: null }) }), {}), /No runner is online/);
});

test('sendWakePacket (the TV box): the default waker sends it with the box address; offline / too old / no waker are plain refusals', async () => {
  const { hub, url } = await setup();
  const box = { mac: '6c:4b:90:b0:a3:57', broadcast: '192.168.12.255', ip: '192.168.12.112' };
  await assert.rejects(hub.sendWakePacket(box), /nothing was sent; tried .*ct105: offline/);
  const ct = await runner(url, 'ct105', { onReq: okWaker });
  assert.deepEqual(await hub.sendWakePacket(box), { by: 'ct105', sent: 2 }, 'the waker of the first CASA_CLAUDE_WAKE entry');
  assert.deepEqual(ct.wakeReqs().at(-1).args, box, 'the box address goes with it, for the directed packet');
  await assert.rejects(hub.sendWakePacket(box, 'homepc'), /nothing was sent; tried .*homepc: offline/);
  const none = await setup({ wake: '' });
  await assert.rejects(none.hub.sendWakePacket(box), /no runner on the LAN is set to send them/);
  const old = await setup();
  await runner(old.url, 'ct105', { features: ['accounts1'] });
  await assert.rejects(old.hub.sendWakePacket(box), /predates wake/);
});
