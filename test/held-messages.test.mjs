/*
 * Manager reliability, casa's half (TV-box manager, session 19309b3b,
 * 2026-12-02):
 *   - a message sent while the runner is offline, reconnecting or updating is
 *     HELD, shown as "Queued: …", delivered once and in order at the next
 *     hello, and expired only with a visible note (03:05:39: lost in a
 *     one-second gap between a 1006 drop and the reconnect);
 *   - an update refused because a session is mid-turn reads "busy";
 *   - an agent's nudge (agent-c6 via the admin API) is labelled and audited
 *     as that agent and never makes the manager owe Devon's reply.
 * A FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, OfflineError, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { composerHtml, logHtml } from '../web/assets/claude-view.js';

const SECRET = 'q'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup(deps = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-held-')));
  const audits = [];
  const sent = [];
  const push = { sent, configured: () => true, chatDonePref: () => true, devicesFor: () => ['tok1'], send: async (_t, p) => { sent.push(p); return { status: 200, body: '' }; } };
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', ...deps });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = req.headers['x-test-device'] ? { user: 'devon', role: 'admin', device: 'ipad', via: 'device' } : { user: 'devon', role: 'admin', device: null, via: 'oidc' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audits.push(e) }, signingSecret: 's3cret' });
  const close = () => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); };
  closers.push(close);
  const post = (url, payload = {}, headers = {}) => app.inject({ method: 'POST', url, payload, headers });
  return { hub, store, audits, sent, post, url: `ws://127.0.0.1:${wss.address().port}` };
}

/** A runner. `onReq(f)` may return data, an Error (refusal), or undefined for { ok: true }. */
async function fakeRunner(url, { onReq, features = ['team1', 'handoff1', 'accounts1', 'retire1', 'update1'] } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TV box', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome'));
  closers.push(() => ws.terminate());
  const sends = () => got.filter((f) => f.type === 'req' && f.op === 'send');
  const textOf = (f) => f.args.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const frame = (f) => ws.send(JSON.stringify(f));
  return { ws, got, sends, textOf, frame };
}

const notes = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'note').map((x) => x.e);
const users = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'user').map((x) => x.e);
const drop = async (h, r) => { r.ws.close(); await until(() => !h.hub.online('ct105')); };

// ------------------------------------------------- held while offline ---

test('HELD (replay of 03:05:39): sent while the runner is offline, both messages are queued, visible, and delivered ONCE each, in order, at the next hello', async () => {
  const h = await setup();
  const r1 = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'You manage the TV box.', owner: 'devon', manager: true });
  await drop(h, r1);

  const a = await h.hub.send(h.store.get(mgr.id), { text: 'Plugged in', by: 'devon' });
  const b = await h.hub.send(h.store.get(mgr.id), { text: 'and the HDMI too', by: 'devon' });
  assert.deepEqual([a.queued, b.queued], [true, true]);
  assert.deepEqual(users(h, mgr.id).slice(-2).map((u) => u.text), ['Plugged in', 'and the HDMI too'], 'his words are in the chat');
  const q = notes(h, mgr.id).filter((n) => /^Queued: delivers when TV box reconnects/.test(n.text));
  assert.equal(q.length, 2, 'each one says it is queued');

  const r2 = await fakeRunner(h.url);
  await until(() => r2.sends().length === 2);
  assert.deepEqual(r2.sends().map(r2.textOf), ['Plugged in', 'and the HDMI too'], 'in order');
  assert.ok(r2.sends().every((f) => f.args.from === 'devon' && f.args.sid === mgr.id && f.args.cwd === '/srv/proj' && f.args.team?.role === 'manager'), 'the same request as a live send');
  await until(() => notes(h, mgr.id).filter((n) => /^Delivered the message queued at/.test(n.text)).length === 2);
  assert.equal(h.store.queued().length, 0);
  assert.equal(h.store.hasQueued(mgr.id), false);
  r2.ws.close();
});

test('HELD: a reconnect (and a second hello) never delivers a message twice; a later live send goes once', async () => {
  const h = await setup();
  const r1 = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  await drop(h, r1);
  await h.hub.send(h.store.get(row.id), { text: 'one', by: 'devon' });
  const r2 = await fakeRunner(h.url);
  await until(() => r2.sends().length === 1);
  // The link drops and comes back again (Cloudflare's idle cut): nothing is resent.
  await drop(h, r2);
  const r3 = await fakeRunner(h.url);
  // Two passes started together (hello + tick) share one delivery.
  await Promise.all([h.hub.kickQueue('ct105'), h.hub.kickQueue('ct105')]);
  await pause();
  assert.equal(r3.sends().length, 0, 'not delivered again');
  assert.equal((await h.hub.send(h.store.get(row.id), { text: 'two', by: 'devon' })).queued, false);
  await until(() => r3.sends().length === 1);
  await pause();
  assert.deepEqual(r3.sends().map(r3.textOf), ['two']);
  assert.equal([...r2.sends(), ...r3.sends()].length, 2);
  r3.ws.close();
});

test('HELD: a message sent while an older one is still held queues BEHIND it, even with the runner online', async () => {
  const h = await setup();
  let refuse = true;
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'send' && refuse ? new Error('runner_updating: this runner is updating itself; casa will deliver this when it is back') : undefined) });
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  assert.equal((await h.hub.send(h.store.get(row.id), { text: 'first', by: 'devon' })).queued, true, 'runner_updating: held, not refused');
  assert.ok(notes(h, row.id).some((n) => /^Queued: delivers when TV box reconnects \(TV box is updating its runner\)/.test(n.text)));
  assert.ok(!notes(h, row.id).some((n) => /Not delivered/.test(n.text)), 'not shown as a failure');
  refuse = false;
  assert.equal((await h.hub.send(h.store.get(row.id), { text: 'second', by: 'devon' })).queued, true, 'behind the first');
  await until(() => r.sends().length === 3); // the refused try, then both in order
  const texts = r.sends().map(r.textOf);
  assert.deepEqual(texts.slice(-2), ['first', 'second']);
  r.ws.close();
});

test('HELD: an update that ends without a restart (up to date / failed) releases what it held; an older runner\'s "updating itself" counts too', async () => {
  const h = await setup();
  let refuse = true;
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'send' && refuse ? new Error('this runner is updating itself; try again in a minute') : undefined) });
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  assert.equal((await h.hub.send(h.store.get(row.id), { text: 'Plugged in', by: 'devon' })).queued, true);
  refuse = false;
  r.frame({ type: 'update', id: 'u1', at: Date.now(), state: 'done', step: 'current', text: 'Already up to date', from: 'a'.repeat(40), to: 'a'.repeat(40), commits: 0 });
  await until(() => r.sends().length === 2);
  assert.equal(r.textOf(r.sends()[1]), 'Plugged in');
  r.ws.close();
});

test('HELD: past the TTL a held message EXPIRES with an error note in the chat, and is never sent', async () => {
  const h = await setup({ queueTtlMs: 50 });
  const r1 = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  await drop(h, r1);
  await h.hub.send(h.store.get(row.id), { text: 'still there?', by: 'devon' });
  await pause(80);
  assert.equal(h.hub.expireQueue(), 1);
  const n = notes(h, row.id).at(-1);
  assert.equal(n.level, 'error');
  assert.match(n.text, /^Not delivered: TV box was not back within \d+ min, so the message queued at \d\d:\d\d UTC expired\. Send it again/);
  const r2 = await fakeRunner(h.url);
  await pause(100);
  assert.equal(r2.sends().length, 0);
  r2.ws.close();
});

test('HELD: a message with FILES is still refused while offline (files go to the runner first) — visibly, nothing recorded', async () => {
  const h = await setup();
  const r1 = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  await drop(h, r1);
  const before = h.store.events(row.id).length;
  await assert.rejects(() => h.hub.send(h.store.get(row.id), { text: 'see log', files: [{ name: 'a.txt', data: 'eA==' }], by: 'devon' }), (e) => e instanceof OfflineError);
  assert.equal(h.store.events(row.id).length, before);
});

test('HELD: the route answers ok + queued, and the composer stays usable offline for a casa session (attachments off)', async () => {
  const h = await setup();
  const r1 = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  await drop(h, r1);
  const res = await h.post(`/api/v1/claude/sessions/${row.id}/message`, { text: 'Plugged in' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, queued: true });
  const html = composerHtml({ online: false, status: 'idle', queue: true });
  assert.match(html, /placeholder="Offline: queued until it is back…"/);
  assert.doesNotMatch(html, /<textarea[^>]*disabled/);
  assert.match(html, /data-attach disabled/);
  assert.match(composerHtml({ online: false, status: 'idle' }), /<textarea[^>]*disabled/, 'other composers unchanged');
});

// ------------------------------------------------------ update: busy ---

test('BUSY: a runner refusing an update because a session is mid-turn is a 409 runner_busy with its words', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'self_update' ? new Error('busy: 1 session mid-turn on TV box, try again shortly (an update never interrupts a turn, even with Update anyway)') : undefined) });
  const res = await h.post('/api/v1/claude/runners/ct105/update', { force: true });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'runner_busy');
  assert.match(res.json().detail, /^busy: 1 session mid-turn on TV box, try again shortly/);
  assert.equal(h.hub.updates.get('ct105'), undefined, 'no update recorded as started');
  r.ws.close();
});

// --------------------------------------------------- agent messages ---

test('AGENT: a nudge sent as agent-c6 is labelled as agent-c6, audited under that name, sent as from: agent, and owes no reply', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'You manage the TV box.', owner: 'devon', manager: true });
  // Its first message answered (that one push is Devon's), so nothing is owed.
  const id0 = `e-${Math.random()}`;
  r.frame({ type: 'ev', id: id0, sid: mgr.id, ts: Date.now(), e: { k: 'text', text: 'Ready.' } });
  await until(() => h.sent.length === 1);
  const id1 = `e-${Math.random()}`;
  r.frame({ type: 'ev', id: id1, sid: mgr.id, ts: Date.now(), e: { k: 'status', status: 'idle' } });
  await until(() => h.store.get(mgr.id).status === 'idle');
  r.got.length = 0;
  const res = await h.post(`/api/v1/claude/sessions/${mgr.id}/message`, { text: 'Nudge: check the worker', from: 'agent', as: 'agent-c6' });
  assert.equal(res.statusCode, 200, res.body);
  await until(() => r.sends().length === 1);
  assert.equal(r.sends()[0].args.from, 'agent', 'the runner does not gate on it (fromDevon is false)');
  const u = users(h, mgr.id).at(-1);
  assert.equal(u.by, 'agent-c6');
  assert.equal(u.agent, 'agent-c6');
  const a = h.audits.filter((x) => x.target === mgr.id).at(-1);
  assert.equal(a.user, 'agent-c6');
  assert.equal(a.params.signed_in_as, 'devon');
  assert.equal(a.params.from, 'agent');
  // Not owed: the manager's next words are not pushed as "a reply to Devon".
  h.sent.length = 0;
  const id = `e-${Math.random()}`;
  r.frame({ type: 'ev', id, sid: mgr.id, ts: Date.now(), e: { k: 'text', text: 'Checking the worker now.' } });
  await until(() => r.got.some((f) => f.type === 'ack' && f.ids.includes(id)));
  assert.equal(h.sent.length, 0, 'no reply push for an agent nudge');
  // The chat shows who it was from, as one collapsed agent row (not Devon's bubble).
  const html = logHtml(h.store.events(mgr.id));
  assert.match(html, /class="cagent"[^>]*><button[^>]*aria-expanded="false"[^>]*><span class="caic"[^>]*>↔<\/span><b>agent-c6<\/b>/);
  assert.equal((html.match(/class="cuser/g) || []).length, 1, 'only Devon\'s own message is a bubble');
  r.ws.close();
});

test('AGENT: the default is still Devon\'s (owed, pushed, audited as devon); bad names and device credentials are refused', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'You manage the TV box.', owner: 'devon', manager: true });
  const id0 = `e-${Math.random()}`;
  r.frame({ type: 'ev', id: id0, sid: mgr.id, ts: Date.now(), e: { k: 'text', text: 'Ready.' } });
  await until(() => h.sent.length === 1);
  const id1 = `e-${Math.random()}`;
  r.frame({ type: 'ev', id: id1, sid: mgr.id, ts: Date.now(), e: { k: 'status', status: 'idle' } });
  await until(() => h.store.get(mgr.id).status === 'idle');
  const res = await h.post(`/api/v1/claude/sessions/${mgr.id}/message`, { text: 'Plugged in' });
  assert.equal(res.statusCode, 200);
  await until(() => r.sends().length === 1);
  assert.equal(r.sends()[0].args.from, 'devon');
  assert.equal(users(h, mgr.id).at(-1).agent, undefined);
  assert.equal(h.audits.filter((x) => x.target === mgr.id).at(-1).user, 'devon');
  h.sent.length = 0;
  const id = `e-${Math.random()}`;
  r.frame({ type: 'ev', id, sid: mgr.id, ts: Date.now(), e: { k: 'text', text: 'Great, checking.' } });
  await until(() => h.sent.length === 1);
  assert.equal((await h.post(`/api/v1/claude/sessions/${mgr.id}/message`, { text: 'x', as: 'agent c6; rm' })).json().error, 'bad_agent_name');
  assert.equal((await h.post(`/api/v1/claude/sessions/${mgr.id}/message`, { text: 'x', from: 'someone' })).json().error, 'bad_from');
  assert.equal((await h.post(`/api/v1/claude/sessions/${mgr.id}/message`, { text: 'x', from: 'agent' }, { 'x-test-device': '1' })).statusCode, 403);
  r.ws.close();
});
