/*
 * Wake on message (2026-12-02: Home PC slept mid-chat; casa queued Devon's
 * message and nothing happened until Wake was pressed by hand). A send, or a
 * new chat, for an offline machine with a CASA_CLAUDE_WAKE entry is queued
 * AND wakes it through the button's path (one packet, audited as
 * `devon (auto)`); the held message delivers on hello. A wake that fails says
 * so in the chat. A machine with no wake entry queues exactly as before.
 *
 * FAKE RUNNERS over a real WebSocket; no packet is ever sent. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, OfflineError, authenticateRunner, parseRunners, parseWake, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';

const SECRETS = { ct105: 'c'.repeat(48), homepc: 'h'.repeat(48) };
const ENTRIES = `ct105:personal:${secretHash(SECRETS.ct105)},homepc:work:${secretHash(SECRETS.homepc)}`;
const WAKE = 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup({ wakeTimeoutMs = 60_000, wake = WAKE } = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-autowake-')));
  const audits = [];
  const { entries } = parseRunners(ENTRIES);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', wake: parseWake(wake, entries.map((e) => e.id)).entries, wakeTimeoutMs });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audits.push(e) }, signingSecret: 's3cret' });
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); });
  return { hub, store, audits, post: (url, payload = {}) => app.inject({ method: 'POST', url, payload }), url: `ws://127.0.0.1:${wss.address().port}` };
}

async function runner(url, id, { features = ['accounts1', 'wake1', 'team1'], onReq, live = [] } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.${id}.${SECRETS[id]}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      const data = (onReq && onReq(f)) ?? { ok: true };
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: id === 'ct105' ? 'personal' : 'work', machine: id === 'ct105' ? 'HomeLab' : 'Home PC', platform: 'linux', projects: [{ name: 'home', path: '/h' }], models: [], commands: [], live, features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  closers.push(() => ws.terminate());
  const reqs = (op) => got.filter((f) => f.type === 'req' && f.op === op);
  return { ws, got, reqs };
}
const SENT = { mac: '08:b4:d2:ec:4f:28', bytes: 102, sent: [{ to: '192.168.12.255', port: 9 }] };
const okWaker = (f) => (f.op === 'wake' ? SENT : undefined);
const notes = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'note').map((x) => x.e);
const wakeOf = (h) => h.hub.runnerList().find((r) => r.id === 'homepc').wake;
const textOf = (f) => f.args.content.filter((b) => b.type === 'text').map((b) => b.text).join('');

/** A session on Home PC, then Home PC goes to sleep. */
async function sleptSession(h) {
  const pc = await runner(h.url, 'homepc');
  const row = await h.hub.start({ runner: 'homepc', project: 'home', text: 'hello', owner: 'devon' });
  pc.ws.close();
  await until(() => !h.hub.online('homepc'));
  return row;
}

test('AUTO WAKE: an offline send to a wakeable machine queues, wakes it ONCE (two messages, one packet), is audited as devon (auto), and delivers on hello', async () => {
  const h = await setup();
  const waker = await runner(h.url, 'ct105', { onReq: okWaker });
  const row = await sleptSession(h);
  const a = await h.hub.send(h.store.get(row.id), { text: 'still there?', by: 'devon' });
  const b = await h.hub.send(h.store.get(row.id), { text: 'and this', by: 'devon' });
  assert.deepEqual([a.queued, b.queued], [true, true]);
  await until(() => wakeOf(h).state === 'waiting');
  await pause();
  assert.equal(waker.reqs('wake').length, 1, 'one packet for both messages');
  assert.deepEqual(waker.reqs('wake')[0].args, { mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.179' });
  assert.equal(wakeOf(h).by, 'devon (auto)');
  const q = notes(h, row.id).filter((n) => /^Queued: waking Home PC…/.test(n.text));
  assert.equal(q.length, 2, 'each message says the machine is being woken');
  assert.ok(h.audits.some((x) => x.method === 'claude.runner_wake' && x.user === 'devon (auto)' && x.params.auto === true && x.target === 'homepc'));

  const pc = await runner(h.url, 'homepc');
  await until(() => pc.reqs('send').length === 2);
  assert.deepEqual(pc.reqs('send').map(textOf), ['still there?', 'and this']);
  assert.equal(wakeOf(h).state, 'done');
  assert.ok(h.audits.some((x) => x.method === 'claude.runner_wake' && x.user === 'devon (auto)' && x.decision === 'allow' && /online after/.test(x.reason)));
  await until(() => h.store.queued().length === 0);
  // Online again: a send goes straight through and wakes nothing.
  await h.hub.send(h.store.get(row.id), { text: 'live', by: 'devon' });
  await pause();
  assert.equal(waker.reqs('wake').length, 1);
});

test('AUTO WAKE: a machine with no wake entry just queues, as before; no wake is attempted', async () => {
  const h = await setup({ wake: '' });
  const waker = await runner(h.url, 'ct105', { onReq: okWaker });
  const row = await sleptSession(h);
  assert.equal((await h.hub.send(h.store.get(row.id), { text: 'x', by: 'devon' })).queued, true);
  await pause();
  assert.equal(waker.reqs('wake').length, 0);
  assert.ok(notes(h, row.id).some((n) => /^Queued: delivers when Home PC reconnects \(Home PC is offline\)/.test(n.text)));
  assert.ok(!notes(h, row.id).some((n) => /waking/.test(n.text)));
  assert.ok(!h.audits.some((x) => x.method === 'claude.runner_wake'));
});

test('AUTO WAKE: the waker offline means the old note, not a promise of waking', async () => {
  const h = await setup();
  const row = await sleptSession(h);
  await h.hub.send(h.store.get(row.id), { text: 'x', by: 'devon' });
  assert.ok(notes(h, row.id).some((n) => /^Queued: delivers when Home PC reconnects/.test(n.text)));
  assert.equal(wakeOf(h).state, null);
});

test('AUTO WAKE: a machine that does not come back is said plainly in the chat; the message stays queued', async () => {
  const h = await setup({ wakeTimeoutMs: 80 });
  await runner(h.url, 'ct105', { onReq: okWaker });
  const row = await sleptSession(h);
  await h.hub.send(h.store.get(row.id), { text: 'x', by: 'devon' });
  await until(() => wakeOf(h).state === 'failed');
  await until(() => notes(h, row.id).some((n) => n.level === 'error' && /^Home PC didn't wake: homepc did not come back within \d+ min\b.*The message stays queued/.test(n.text)));
  assert.equal(h.store.queued('homepc').length, 1, 'still held');
  assert.ok(h.audits.some((x) => x.method === 'claude.runner_wake' && x.user === 'devon (auto)' && x.decision === 'deny'));
});

test('AUTO WAKE: a waker that errors leaves a note saying why', async () => {
  const h = await setup();
  await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? new Error('wake: no route to the LAN') : undefined) });
  const row = await sleptSession(h);
  await h.hub.send(h.store.get(row.id), { text: 'x', by: 'devon' });
  await until(() => notes(h, row.id).some((n) => n.level === 'error' && /^Could not wake Home PC: could not wake homepc: nothing was sent; tried casa itself: off \(CASA_CLAUDE_WAKE_DIRECT=0\); ct105: wake: no route to the LAN\. The message stays queued/.test(n.text)));
  assert.equal(h.store.queued('homepc').length, 1);
});

test('AUTO WAKE: a new chat on a sleeping machine is created, wakes it, and STARTS at hello (not marked lost); a follow-up queues behind it', async () => {
  const h = await setup();
  const waker = await runner(h.url, 'ct105', { onReq: okWaker });
  const pc0 = await runner(h.url, 'homepc');
  pc0.ws.close();
  await until(() => !h.hub.online('homepc'));
  const r = await h.post('/api/v1/claude/sessions', { runner: 'homepc', project: 'home', text: 'fix the build', mode: 'default', manager: true });
  assert.equal(r.statusCode, 200, r.body);
  const sid = r.json().id;
  assert.equal(r.json().status, 'starting');
  assert.equal(r.json().machine, 'Home PC');
  assert.equal(r.json().account, 'work');
  await until(() => waker.reqs('wake').length === 1);
  assert.ok(notes(h, sid).some((n) => /^Queued: waking Home PC… The chat starts when Home PC is back\./.test(n.text)));
  await h.hub.send(h.store.get(sid), { text: 'and the tests', by: 'devon' });
  assert.equal(waker.reqs('wake').length, 1, 'still one packet');

  const pc = await runner(h.url, 'homepc');
  await until(() => pc.reqs('start').length === 1 && pc.reqs('send').length === 1);
  const st = pc.reqs('start')[0];
  assert.equal(st.args.sid, sid);
  assert.equal(textOf(st), 'fix the build');
  assert.equal(st.args.project, 'home');
  assert.equal(st.args.mode, 'default');
  assert.equal(st.args.from, 'devon');
  assert.equal(st.args.team?.role, 'manager');
  assert.equal(textOf(pc.reqs('send')[0]), 'and the tests');
  assert.ok(pc.got.indexOf(st) < pc.got.indexOf(pc.reqs('send')[0]), 'the start goes first');
  assert.notEqual(h.store.get(sid).status, 'lost', 'the hello did not reconcile it away');
  assert.equal(h.store.events(sid).filter((x) => x.e.k === 'user').length, 2);
});

test('AUTO WAKE: a new chat still needs the machine online with files, with no wake entry, or never seen since casa started', async () => {
  const h = await setup();
  await runner(h.url, 'ct105', { onReq: okWaker });
  await assert.rejects(h.hub.start({ runner: 'homepc', project: 'home', text: 'x', owner: 'devon' }), OfflineError, 'no hello since casa started: projects unknown');
  const pc = await runner(h.url, 'homepc');
  pc.ws.close();
  await until(() => !h.hub.online('homepc'));
  await assert.rejects(h.hub.start({ runner: 'homepc', project: 'home', text: 'x', owner: 'devon', files: [{ name: 'a.txt', data: 'eA==' }] }), OfflineError);
  await assert.rejects(h.hub.start({ runner: 'homepc', project: 'nope', text: 'x', owner: 'devon' }), /no project nope/);
  const none = await setup({ wake: '' });
  const p2 = await runner(none.url, 'homepc');
  p2.ws.close();
  await until(() => !none.hub.online('homepc'));
  const r = await none.post('/api/v1/claude/sessions', { runner: 'homepc', project: 'home', text: 'x' });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'runner_offline');
});

test('AUTO WAKE: a new chat while the runner socket is still closing counts as offline: held and woken, or refused', async () => {
  // server-side close(): CLOSING at once, the 'close' event (which drops the connection) only later
  const closing = (h) => { h.hub.runners.get('homepc').ws.close(); assert.equal(h.hub.online('homepc'), false); };
  const chat = (h) => h.hub.start({ runner: 'homepc', project: 'home', text: 'x', owner: 'devon' });
  const h = await setup();
  const waker = await runner(h.url, 'ct105', { onReq: okWaker });
  await runner(h.url, 'homepc');
  closing(h);
  const row = await chat(h);
  assert.equal(row.status, 'starting');
  assert.equal(h.store.queued('homepc').length, 1);
  await until(() => waker.reqs('wake').length === 1);

  const none = await setup({ wake: '' });
  await runner(none.url, 'homepc');
  closing(none);
  await assert.rejects(chat(none), OfflineError);
});

test('AUTO WAKE: a held start that expires ends the chat as an error, visibly', async () => {
  const h = await setup();
  await runner(h.url, 'ct105', { onReq: okWaker });
  const pc = await runner(h.url, 'homepc');
  pc.ws.close();
  await until(() => !h.hub.online('homepc'));
  const row = await h.hub.start({ runner: 'homepc', project: 'home', text: 'x', owner: 'devon' });
  assert.equal(h.hub.expireQueue(Date.now() + 31 * 60_000), 1);
  assert.equal(h.store.get(row.id).status, 'error');
  assert.ok(notes(h, row.id).some((n) => /^Not delivered: Home PC was not back/.test(n.text)));
});
