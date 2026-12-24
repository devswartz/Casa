/*
 * Compact exactly when it is needed: the meter behind "Compact first?" knows a
 * compaction that nothing followed yet and leaves out the fixed base of every
 * request, and two rapid "compact first" messages send one /compact.
 * The runner's half (single flight, the idle compaction): runner/test/context.test.mjs.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { DEFAULT_SETTINGS, contextNow, resumeWarnFor } from '../dist/usage.js';

const SECRET = 'c'.repeat(48);
const MIN = 60_000;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

test('context now: base from the first response, a compaction counts at once, the base is learned again after it', () => {
  assert.deepEqual(contextNow([], []), { ctx: null, conversation: null });
  const main = [{ ts: 10, ctx: 110_000 }, { ts: 20, ctx: 250_000 }];
  assert.deepEqual(contextNow(main, []), { ctx: 250_000, conversation: 140_000 });
  assert.deepEqual(contextNow(main, [{ ts: 30, post: 5_000 }]), { ctx: 115_000, conversation: 5_000 }, 'nothing answered since the compaction');
  assert.deepEqual(contextNow([...main, { ts: 40, ctx: 0 }, { ts: 41, ctx: 118_000 }, { ts: 50, ctx: 120_000 }], [{ ts: 30, post: 5_000 }]), { ctx: 120_000, conversation: 7_000 });
});

test('"Compact first?": judged on the conversation, and off once a message has gone in', () => {
  const now = 100 * 60 * MIN;
  const m = { ctx: 118_000, conversation: 6_000, ctx_at: now - 90 * MIN, last_ts: now - 90 * MIN };
  assert.equal(resumeWarnFor(m, DEFAULT_SETTINGS, now).on, false, 'over 100K only because of the base');
  assert.equal(resumeWarnFor({ ...m, ctx: 250_000, conversation: 140_000 }, DEFAULT_SETTINGS, now).on, true);
  assert.equal(resumeWarnFor({ ...m, ctx: 250_000, conversation: 140_000, sent_ts: now - MIN }, DEFAULT_SETTINGS, now).on, false);
});

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-compact-')));
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (a.ok) hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: null, via: 'oidc' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's' });
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const sends = [];
  const h = { hub, store, sends, skip: null, got: [] };
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    h.got.push(f);
    if (f.type !== 'req') return;
    if (f.op === 'send') sends.push(typeof f.args.content === 'string' ? f.args.content : f.args.content.map((x) => x.text).join(''));
    const data = f.op === 'send' && f.args.content === '/compact' && h.skip ? { resumed: false, skipped: h.skip } : { resumed: false };
    ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'T', projects: [{ name: 'proj', path: '/srv/proj' }], live: [] }));
  await until(() => h.got.some((f) => f.type === 'welcome'));
  closers.push(() => { ws.terminate(); wss.close(); app.close(); });
  h.post = (path, payload = {}) => app.inject({ method: 'POST', url: `/api/v1/claude/sessions/${h.sid}/${path}`, payload });
  h.logged = () => store.events(h.sid).filter((x) => x.e.k === 'user' && x.e.text === '/compact').length;
  // A conversation of 140K on a 110K base, last answered 90 min ago.
  const s = await hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  h.sid = s.id;
  const at = Date.now() - 90 * MIN;
  store.db.prepare('UPDATE claude_events SET ts = ? WHERE session_id = ?').run(at - 2 * MIN, s.id);
  const row = (id, ts, ctx) => ({ id, sid: s.id, ts, model: 'claude-opus-5-5', in: 0, out: 1, cr: 0, cw: ctx, w1h: ctx, w5m: 0, tools: [], cwd: '/srv/proj', ent: 'cli' });
  h.answered = (id, ts, ctx) => hub.useStore.ingestScan('ct105', 'personal', { rows: [row(id, ts, ctx)] });
  h.answered('r1', at - MIN, 110_000);
  h.answered('r2', at, 250_000);
  h.compacted = (ts) => store.append(s.id, null, ts, { k: 'note', text: 'Conversation compacted: 140K -> 5K tokens', compact: { trigger: 'manual', pre: 140_000, post: 5_000 } });
  return h;
}

test('RESUME AFTER A COMPACTION: the idle compaction is seen, so "Compact first" is neither offered nor done again', async () => {
  const h = await setup();
  assert.equal(h.hub.use.meter(h.sid).resume.on, true);
  h.compacted(Date.now() - 40 * MIN);                      // the runner's idle compaction, no answer since
  const m = h.hub.use.meter(h.sid);
  assert.deepEqual([m.ctx, m.conversation, m.resume.on], [115_000, 5_000, false]);
  assert.equal(h.hub.use.brief([h.sid])[h.sid].ctx, 115_000);
  const r = await h.post('message', { text: 'back again', compact_first: true });   // a page with the old meter
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(h.sends, ['back again']);
  assert.equal(h.logged(), 0);
});

test('TWO RAPID MESSAGES, both "Compact first": one /compact, then both messages', async () => {
  const h = await setup();
  assert.equal((await h.post('message', { text: 'one', compact_first: true })).statusCode, 200);
  assert.equal((await h.post('message', { text: 'two', compact_first: true })).statusCode, 200);
  assert.deepEqual(h.sends, ['/compact', 'one', 'two']);
  assert.equal(h.logged(), 1);
});

test('a /compact the runner did not send is not in the log; the Compact button says why', async () => {
  const h = await setup();
  h.skip = 'a compaction is already queued or running';
  const r = await h.post('compact');
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().detail, h.skip);
  assert.equal(h.logged(), 0);
  h.skip = null;
  assert.equal((await h.post('compact')).statusCode, 200);
  assert.equal(h.logged(), 1);
});
