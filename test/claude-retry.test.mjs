// A chat that could not start (its folder was missing) is retried by Devon's next message; a billing fault never is.
// A FAKE RUNNER over a real WebSocket. Synthetic data only.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';

const SECRET = 'q'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const DIR = 'R:\\Drawing Automation\\engine';
const MISSING = { k: 'fault', code: 'preflight_failed', detail: `working directory missing: ${DIR} does not exist, so Claude Code could not start in it (the SDK said: x)` };
const INIT = { k: 'init', model: 'claude-x', mode: 'default', apiKeySource: 'none' };
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-retry-')));
  const sent = [];
  const push = { configured: () => true, devicesFor: () => ['tok1'], send: async (_t, p) => { sent.push(p); return { status: 200, body: '' }; } };
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { hub.attachRunner(ws, authenticateRunner(req.headers.authorization, entries).entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  return { hub, store, sent, url: `ws://127.0.0.1:${wss.address().port}` };
}

/** `onReq(f)` may return an Error (refusal). */
async function fakeRunner(url, onReq) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type !== 'req') return;
    const data = onReq?.(f) ?? { ok: true };
    ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  closers.push(() => ws.terminate());
  let n = 0;
  const ev = (sid, e) => ws.send(JSON.stringify({ type: 'ev', id: `ev-${++n}-${Math.random()}`, sid, ts: Date.now(), e }));
  /** [op, text] of every chat delivery. */
  const deliveries = () => got.filter((f) => f.type === 'req' && (f.op === 'send' || f.op === 'start')).map((f) => [f.op, f.args.content.map((b) => b.text).join('')]);
  return { ws, got, ev, deliveries };
}

/** A manager chat that reports `events`, then the missing folder. */
async function stuck(h, r, events = [INIT], fault = MISSING) {
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'draw it', owner: 'devon', manager: true });
  for (const e of [...events, fault]) r.ev(row.id, e);
  await until(() => h.store.get(row.id).status === 'fault');
  return h.store.get(row.id);
}
const send = (h, id, text, o = {}) => h.hub.send(h.store.get(id), { text, by: 'devon', ...o });

test('folder missing then restored: Devon\'s message resumes the SAME chat, delivered once, with its history', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await stuck(h, r, [INIT, { k: 'text', text: 'drawing' }]);
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].aps.alert.title, 'Claude folder not found');
  assert.match(h.sent[0].aps.alert.body, /R:\\Drawing Automation\\engine was not found/);

  assert.deepEqual(await send(h, row.id, 'drive is back'), { queued: false });
  assert.deepEqual(r.deliveries(), [['start', 'draw it'], ['send', 'drive is back']]);
  const req = r.got.findLast((f) => f.op === 'send');
  assert.equal(req.args.sid, row.id);
  assert.equal(req.args.cwd, '/srv/proj');
  assert.equal(h.store.get(row.id).status, 'starting');
  assert.equal(h.store.get(row.id).fault, null);
  r.ev(row.id, INIT);
  r.ev(row.id, { k: 'status', status: 'idle' });
  await until(() => h.store.get(row.id).status === 'idle');
  const said = h.store.events(row.id).filter((x) => x.e.k === 'user' || x.e.k === 'text').map((x) => x.e.text);
  assert.deepEqual(said, ['draw it', 'drawing', 'drive is back']);
});

test('still missing: it faults again with the same clear text and push, and the next message tries again', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await stuck(h, r);
  await send(h, row.id, 'one');
  r.ev(row.id, MISSING);
  await until(() => h.store.get(row.id).status === 'fault');
  assert.match(h.store.get(row.id).fault, /^preflight_failed: working directory missing: R:/);
  await until(() => h.sent.length === 2);
  assert.equal(h.sent[1].aps.alert.title, 'Claude folder not found');
  await send(h, row.id, 'two');
  assert.deepEqual(r.deliveries(), [['start', 'draw it'], ['send', 'one'], ['send', 'two']]);
});

test('a chat that never got as far as init has nothing to resume: the same id is started, once', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await stuck(h, r, []);
  await send(h, row.id, 'again');
  await send(h, row.id, 'and this');
  assert.deepEqual(r.deliveries(), [['start', 'draw it'], ['start', 'again'], ['send', 'and this']]);
  assert.equal(r.got.findLast((f) => f.op === 'start').args.sid, row.id);
});

test('the runner refuses the retry: the chat stays faulted and the log says the message was not delivered', async () => {
  const h = await setup();
  let refuse = false;
  const r = await fakeRunner(h.url, () => (refuse ? new Error('disk is full') : undefined));
  const row = await stuck(h, r);
  refuse = true;
  await assert.rejects(() => send(h, row.id, 'again'), /disk is full/);
  assert.equal(h.store.get(row.id).status, 'fault');
  assert.equal(h.store.get(row.id).fault, row.fault);
  assert.ok(h.store.events(row.id).some((x) => x.e.k === 'note' && /^Not delivered: disk is full/.test(x.e.text)));
});

test('sent while the machine is offline: held, then delivered once as the retry', async () => {
  const h = await setup();
  const r1 = await fakeRunner(h.url);
  const row = await stuck(h, r1);
  r1.ws.close();
  await until(() => !h.hub.online('ct105'));
  assert.deepEqual(await send(h, row.id, 'later'), { queued: true });
  assert.equal(h.store.get(row.id).status, 'fault');
  const r2 = await fakeRunner(h.url);
  await until(() => h.store.events(row.id).some((x) => x.e.delivered));
  assert.deepEqual(r2.deliveries(), [['send', 'later']]);
  assert.equal(h.store.get(row.id).status, 'starting');
});

test('refused as before: a billing fault, a fault after the gate, an agent\'s nudge, compact', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const billing = await stuck(h, r, [INIT], { k: 'fault', code: 'api_key_in_use', detail: 'x' });
  await assert.rejects(() => send(h, billing.id, 'again'), /stopped by the billing guard; start a new one/);
  await assert.rejects(() => h.hub.compact(h.store.get(billing.id), 'devon'), /billing guard/);
  const mode = await stuck(h, r, [INIT], { k: 'fault', code: 'permission_mode_mismatch', detail: 'x' });
  await assert.rejects(() => send(h, mode.id, 'again'), /could not start this session; start a new one/);
  const folder = await stuck(h, r);
  await assert.rejects(() => send(h, folder.id, 'nudge', { from: 'agent', by: 'agent-c6' }), /was not found/);
  await assert.rejects(() => h.hub.compact(h.store.get(folder.id), 'devon'), /reconnect it, then send your message again/);
  assert.deepEqual(r.deliveries().map((d) => d[0]), ['start', 'start', 'start']);
});

test('a message held from before a billing fault is not delivered into it', async () => {
  const h = await setup();
  const r1 = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon', manager: true });
  r1.ws.close();
  await until(() => !h.hub.online('ct105'));
  await send(h, row.id, 'held');
  h.store.update(row.id, { status: 'fault', fault: 'overage_in_use: x' });
  const r2 = await fakeRunner(h.url);
  await until(() => h.store.events(row.id).some((x) => x.e.k === 'note' && /^Not delivered \(queued message\): .*billing guard/.test(x.e.text)));
  assert.deepEqual(r2.deliveries(), []);
});

test('a missing folder takes no file: nothing is uploaded (it would recreate the folder) or logged; text still retries', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await stuck(h, r);
  const before = h.store.events(row.id).length;
  await assert.rejects(() => send(h, row.id, 'see this', { files: [{ name: 'a.pdf', data: 'aGk=' }] }),
    { message: `${DIR} was not found: reconnect it, send a message without attachments first, then attach the files` });
  assert.equal(r.got.some((f) => f.op === 'upload'), false);
  assert.equal(h.store.events(row.id).length, before);
  assert.equal(h.store.get(row.id).status, 'fault');
  await send(h, row.id, 'back now');
  assert.deepEqual(r.deliveries(), [['start', 'draw it'], ['send', 'back now']]);
});
