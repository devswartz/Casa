/*
 * A chat must open on its LATEST turns, however long the session, and the
 * page's socket must be able to tell a live link from a half-open one.
 *
 * Devon, 2026-12-02: "sometimes the chat does not update and shows very old
 * messages; sending a message makes it refresh". GET /sessions/:id read
 * `ORDER BY seq LIMIT 2000` from the OLD end: a manager past 2000 events
 * (19309b3b had 2314) opened on events 1..2000. A send's event then arrived
 * with a seq that jumped, and the page's gap re-read fetched the next page.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, EVENT_PAGE, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { stopTree } from '../dist/claude-archive.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-stale-')));
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (a.ok) hub.attachRunner(ws, a.entry, '127.0.0.1'); else ws.close(); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b)); got.push(f);
    if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: { ok: true } }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  const close = () => { ws.close(); for (const c of wss.clients) c.terminate(); wss.close(); app.close(); };
  closers.push(close);
  const row = await hub.start({ runner: 'ct105', project: 'proj', text: 'first prompt', owner: 'devon' });
  const get = async (q = '') => (await app.inject({ method: 'GET', url: `/api/v1/claude/sessions/${row.id}${q}` })).json();
  return { hub, store, row, get, close };
}

/** Fill a session to `n` events: the user prompt start() wrote, then text, with a commands list early on. */
function fill(store, sid, n) {
  let i = store.lastSeq(sid);
  if (i < 2) { store.append(sid, null, Date.now(), { k: 'commands', list: [{ name: 'compact', description: 'Compact', hint: '' }] }); i++; }
  for (; i < n; i++) store.append(sid, null, Date.now(), { k: 'text', text: `line ${i + 1}` });
}

test('a long session opens on its NEWEST page, says older events were left out, and keeps its slash commands', async () => {
  const h = await setup();
  const n = EVENT_PAGE + 314;
  fill(h.store, h.row.id, n);
  const d = await h.get('?after=0');
  assert.equal(d.events.length, EVENT_PAGE);
  assert.equal(d.events.at(-1).seq, n, 'the latest event is in the first read');
  assert.equal(d.events[0].seq, n - EVENT_PAGE + 1);
  assert.equal(d.events.at(-1).e.text, `line ${n}`);
  assert.equal(d.gap, true, 'older events exist: the page knows it holds a window, not the whole log');
  assert.equal(d.last_seq, n);
  assert.deepEqual(d.commands.map((c) => c.name), ['compact'], 'the commands event fell outside the page; its list still comes');
  h.close();
});

test('a short session: everything, no gap; a resume after a few events reads just those', async () => {
  const h = await setup();
  fill(h.store, h.row.id, 40);
  const d = await h.get();
  assert.equal(d.events.length, 40);
  assert.equal(d.gap, false);
  assert.equal(d.commands, undefined, 'no extra list when the page holds it');
  const r = await h.get('?after=37');
  assert.deepEqual(r.events.map((x) => x.seq), [38, 39, 40]);
  assert.equal(r.gap, false);
  assert.equal(r.last_seq, 40);
  h.close();
});

test('a page asleep across more than a page of events gets the newest page and gap=true (it replaces, never appends a hole)', async () => {
  const h = await setup();
  fill(h.store, h.row.id, 50);
  fill(h.store, h.row.id, 50 + EVENT_PAGE + 10);
  const d = await h.get('?after=50');
  assert.equal(d.gap, true);
  assert.equal(d.events.at(-1).seq, 50 + EVENT_PAGE + 10);
  assert.equal(d.events.length, EVENT_PAGE);
  h.close();
});

test('"Earlier": before=N reads the page that ends just before N', async () => {
  const h = await setup();
  fill(h.store, h.row.id, EVENT_PAGE + 100);
  const d = await h.get(`?before=101`);
  assert.deepEqual([d.events[0].seq, d.events.at(-1).seq, d.events.length, d.gap], [1, 100, 100, false]);
  const pg = h.store.page(h.row.id, { before: 51, limit: 20 });
  assert.deepEqual([pg.events[0].seq, pg.events.at(-1).seq, pg.gap], [31, 50, true]);
  h.close();
});

test('`limit` narrows a read to its newest N (the page opens on a few hundred events, not 2000); never above EVENT_PAGE', async () => {
  const h = await setup();
  const n = EVENT_PAGE + 314;
  fill(h.store, h.row.id, n);
  const d = await h.get('?after=0&limit=300');
  assert.deepEqual([d.events.length, d.events[0].seq, d.events.at(-1).seq, d.gap, d.last_seq], [300, n - 299, n, true, n]);
  assert.deepEqual(d.commands.map((c) => c.name), ['compact'], 'the commands list still comes when the small page leaves it out');
  const r = await h.get(`?after=${n - 5}&limit=300`);
  assert.deepEqual([r.events.length, r.gap], [5, false], 'a catch-up of a few events: just those');
  const e = await h.get(`?before=${n - 299}&limit=500`);
  assert.deepEqual([e.events.length, e.events.at(-1).seq, e.gap], [500, n - 300, true]);
  assert.equal((await h.get('?limit=999999')).events.length, EVENT_PAGE, 'clamped to EVENT_PAGE');
  assert.equal((await h.get('?limit=abc')).events.length, EVENT_PAGE, 'nonsense: the default page');
  assert.equal((await h.get('?limit=0')).events.length, EVENT_PAGE, '0: the default page');
  h.close();
});

test('archiving a long manager marks its NEWEST seq (the capped read marked an old one, so every later event read as a wake)', async () => {
  const h = await setup();
  fill(h.store, h.row.id, EVENT_PAGE + 50);
  const r = await stopTree(h.hub, h.row, { workers: [], live: false });
  assert.equal(r.mark, EVENT_PAGE + 50);
  h.close();
});

test('the page\'s liveness probe: a ping on the phone socket is answered with a pong carrying its id', () => {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-stale-')));
  const hub = new ClaudeHub(store, [], { push: null, audit: null, log: () => {}, signingSecret: '' });
  const out = []; const handlers = {};
  const ws = { readyState: 1, send: (s) => out.push(JSON.parse(s)), on: (ev, fn) => { handlers[ev] = fn; } };
  hub.attachPhone(ws, { user: 'devon', role: 'admin' });
  handlers.message(Buffer.from(JSON.stringify({ type: 'ping', id: 7 })));
  const pong = out.find((f) => f.type === 'pong');
  assert.ok(pong, 'answered');
  assert.equal(pong.id, 7);
});
