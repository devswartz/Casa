/*
 * A manager's words reach Devon (2026-12-02 TV-box incident, session 19309b3b):
 *   - its FIRST text after he writes is pushed to his phone when he is not
 *     looking at that chat; one reply is one push;
 *   - notify_devon is a push and a Needs-you card that stays until he opens
 *     the chat;
 *   - casa marks whose words each runner request carries (`from`), so only
 *     Devon's messages owe a reply;
 *   - a manager whose own turn is over while workers run reads
 *     "Idle · 2 workers running", not "Working".
 * A FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, PUSH_BODY_MAX, authenticateRunner, parseRunners, pushClip, secretHash } from '../dist/claude.js';
import { activityLine, idleCrewLine, projectRowHtml } from '../web/assets/team-view.js';
import { sessionHeadHtml } from '../web/assets/claude-view.js';
import { needHtml } from '../web/assets/needs-view.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const pause = (ms = 40) => new Promise((r) => setTimeout(r, ms));
// Closed even when a test fails part-way, so a failure cannot hang the file.
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-reach-')));
  const sent = [];
  const push = { sent, configured: () => true, chatDonePref: () => true, devicesFor: () => ['tok1'], send: async (_t, p) => { sent.push(p); return { status: 200, body: '' }; } };
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => { const f = JSON.parse(String(b)); got.push(f); if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: { ok: true } })); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  let n = 0;
  const frame = async (f) => { const id = `f-${++n}`; ws.send(JSON.stringify({ id, ...f })); await until(() => got.some((x) => x.type === 'ack' && x.ids.includes(id))); };
  const ev = (sid, e) => frame({ type: 'ev', sid, ts: Date.now(), e });
  const mgr = await hub.start({ runner: 'ct105', project: 'proj', text: 'You manage the TV box project.', owner: 'devon', manager: true });
  const close = () => { ws.close(); for (const c of wss.clients) c.terminate(); wss.close(); };
  closers.push(close);
  return { hub, store, sent, got, ev, frame, mgr, close };
}
const phone = (hub, focus, visible = true) => {
  const handlers = {};
  const ws = { readyState: 1, send: () => {}, on: (k, f) => { handlers[k] = f; } };
  hub.attachPhone(ws, { user: 'devon', role: 'admin' });
  handlers.message(JSON.stringify({ type: 'focus', sid: focus, visible }));
  return ws;
};
const reqs = (h, op) => h.got.filter((f) => f.type === 'req' && f.op === op).map((f) => f.args);

test('replay 02:08: Devon writes mid-turn; text before the model read him is not his reply; the first text after is pushed, ONCE; the turn\'s "finished" push is not sent too', async () => {
  const h = await setup();
  // The start was his: the manager's first words answer it.
  await h.ev(h.mgr.id, { k: 'status', status: 'running' });
  await h.ev(h.mgr.id, { k: 'text', text: 'On it. Starting a worker on the TV box.' });
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].aps.alert.title, h.mgr.title);
  assert.equal(h.sent[0].aps.alert.body, 'On it. Starting a worker on the TV box.');
  assert.equal(h.sent[0].casa_url, `casa://claude/${h.mgr.id}`);
  await h.ev(h.mgr.id, { k: 'tool', id: 't1', name: 'mcp__casa__start_worker', input: {} });
  await h.ev(h.mgr.id, { k: 'result', id: 't1', text: '{}' });
  await h.ev(h.mgr.id, { k: 'text', text: 'Started. I will tell you when it reports.' });
  await h.ev(h.mgr.id, { k: 'turn', subtype: 'success', usage: {} });
  await pause();
  assert.equal(h.sent.length, 1, 'one reply, one push: neither the second line nor "Claude finished"');

  // 02:08: Devon writes while a turn runs.
  await h.ev(h.mgr.id, { k: 'status', status: 'running' });
  await h.hub.send(h.store.get(h.mgr.id), { text: 'Is the TV box back?', by: 'devon' });
  assert.equal(reqs(h, 'send').at(-1).from, 'devon');
  await h.ev(h.mgr.id, { k: 'text', text: 'Merging the worker now.' }); // written before it read him
  await pause();
  assert.equal(h.sent.length, 1, 'not his reply: the model had not read him yet');
  await h.ev(h.mgr.id, { k: 'result', id: 't2', text: '{}' }); // his message is attached here
  const long = `Not yet: the worker says the box is unreachable. ${'Please check that it is powered on and on the network. '.repeat(5)}`;
  await h.ev(h.mgr.id, { k: 'text', text: long });
  await until(() => h.sent.length === 2);
  assert.equal(h.sent[1].aps.alert.body, pushClip(long));
  assert.ok(h.sent[1].aps.alert.body.length <= PUSH_BODY_MAX && h.sent[1].aps.alert.body.endsWith('…'));
  await h.ev(h.mgr.id, { k: 'text', text: 'More detail.' });
  await h.ev(h.mgr.id, { k: 'turn', subtype: 'success', usage: {} });
  await pause();
  assert.equal(h.sent.length, 2);
  h.close();
});

test('no reply push while Devon is looking at that chat; a worker\'s text never pushes; an idle manager\'s reply is armed at once', async () => {
  const h = await setup();
  const ws = phone(h.hub, h.mgr.id);
  await h.ev(h.mgr.id, { k: 'text', text: 'On it.' });
  await pause();
  assert.equal(h.sent.length, 0, 'he is watching: the chat already shows it');
  await h.ev(h.mgr.id, { k: 'turn', subtype: 'success', usage: {} });
  ws.readyState = 3; // he leaves
  await h.ev(h.mgr.id, { k: 'status', status: 'idle' });
  await h.hub.send(h.store.get(h.mgr.id), { text: 'And now?', by: 'devon' });
  await h.ev(h.mgr.id, { k: 'text', text: 'Box is back up.' });
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].aps.alert.body, 'Box is back up.');
  // A worker: its text and its notify never reach him.
  await h.frame({ type: 'spawn', sid: W1, parent: h.mgr.id, root: h.mgr.id, depth: 1, role: 'worker', project: 'proj', cwd: '/wt/1', title: 'w', task: 't', model: 'haiku', scope: ['a'], ts: Date.now() });
  await h.ev(W1, { k: 'text', text: 'worker words' });
  await h.ev(W1, { k: 'notify', text: 'a worker cannot notify', urgent: true });
  await pause();
  assert.equal(h.sent.length, 1);
  assert.equal(h.hub.overview().needs.filter((n) => n.kind === 'notify').length, 0);
  h.close();
});

test('casa marks whose words each request carries: Devon\'s start and messages, casa\'s /compact', async () => {
  const h = await setup();
  assert.equal(reqs(h, 'start')[0].from, 'devon');
  await h.ev(h.mgr.id, { k: 'status', status: 'idle' });
  await h.hub.compact(h.store.get(h.mgr.id), 'devon');
  assert.equal(reqs(h, 'send').at(-1).content, '/compact');
  assert.equal(reqs(h, 'send').at(-1).from, 'casa');
  h.close();
});

test('notify_devon: a push and a Needs-you card that stays (no staleness) until Devon opens the chat', async () => {
  const h = await setup();
  await h.ev(h.mgr.id, { k: 'text', text: 'hi' }); // answers the start (one push)
  await until(() => h.sent.length === 1);
  await h.ev(h.mgr.id, { k: 'notify', text: 'Please power-cycle the TV box (the plug behind the TV), then tell me.', urgent: true });
  await until(() => h.sent.length === 2);
  assert.equal(h.sent[1].aps.alert.title, `Urgent: ${h.mgr.title}`);
  assert.equal(h.sent[1].aps.alert.body, 'Please power-cycle the TV box (the plug behind the TV), then tell me.');
  let needs = h.hub.overview().needs.filter((n) => n.kind === 'notify');
  assert.equal(needs.length, 1);
  assert.equal(needs[0].sid, h.mgr.id);
  assert.equal(needs[0].urgent, true);
  assert.match(needs[0].headline, /power-cycle the TV box/);
  assert.equal(h.hub.overview().needs[0].kind, 'notify', 'it sorts with the things he must act on');
  assert.match(needHtml(needs[0]), /Urgent ·[\s\S]*data-act="open"/);
  // Later activity does not clear it; only opening the chat does.
  await h.ev(h.mgr.id, { k: 'turn', subtype: 'success', usage: {} });
  assert.equal(h.hub.overview().needs.filter((n) => n.kind === 'notify').length, 1);
  phone(h.hub, h.mgr.id);
  needs = h.hub.overview().needs.filter((n) => n.kind === 'notify');
  assert.equal(needs.length, 0, 'gone once he opened the chat');
  // A non-urgent one while he is looking: no push, and no card (he has seen it).
  await h.ev(h.mgr.id, { k: 'notify', text: 'FYI: deploy done.' });
  await pause();
  assert.equal(h.sent.length, 2);
  assert.equal(h.hub.overview().needs.filter((n) => n.kind === 'notify').length, 0);
  h.close();
});

test('status: a manager idle while its workers run reads "Idle · 2 workers running", never "Working"; busy, it reads Working', () => {
  const m = { id: 'm1', title: 'TV box', project: 'tv', role: 'manager', status: 'idle', pending: 0, runner: 'ct105' };
  const w = (id, state) => ({ id, parent_id: 'm1', root_id: 'm1', title: `W ${id}`, team_state: state, last_activity: Date.now() });
  const crew = [w('a', 'working'), w('b', 'working'), w('c', 'done')];
  assert.equal(idleCrewLine(m, crew), 'Idle · 2 workers running');
  assert.equal(idleCrewLine(m, [w('a', 'working')]), 'Idle · 1 worker running');
  assert.deepEqual(activityLine(m, crew), ['Idle · 2 workers running', 'run']);
  const row = projectRowHtml({ manager: m, members: crew }, { when: '3m' });
  assert.match(row, /Idle · 2 workers running/);
  assert.doesNotMatch(row, />Working</, 'the badge does not claim the manager is working');
  assert.equal(idleCrewLine({ ...m, status: 'running' }, crew), null);
  assert.match(projectRowHtml({ manager: { ...m, status: 'running' }, members: crew }), />Working</);
  assert.equal(idleCrewLine({ ...m, role: null }, crew), null, 'a plain chat has no crew');
  const ov = { runners: [], sessions: [m, ...crew] };
  assert.match(sessionHeadHtml(m, ov, true), /Idle · 2 workers running/);
  assert.match(sessionHeadHtml({ ...m, status: 'running' }, ov, true), /Working/);
  assert.doesNotMatch(sessionHeadHtml({ ...m, status: 'running' }, ov, true), /Idle ·/);
});
