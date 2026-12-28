/*
 * Chat history retention (src/claude-retention.ts; Devon, 2026-12-28): casa
 * deletes messages older than 30 days from FINISHED chats, keeps what the app
 * looks up, and never lets a deleted message back in. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { deleteTree } from '../dist/claude-archive.js';
import { PURGE_BATCH, isFinished, purgeEvents, startEventPurge } from '../dist/claude-retention.js';
import { logHtml } from '../web/assets/claude-view.js';

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 40 * DAY;
const SECRET = 'q'.repeat(48);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

function setup(deps = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-retention-')));
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const logs = [];
  // The hub also makes the hand-off tables, as in casa.
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: (m) => logs.push(m), signingSecret: 's3cret', ...deps });
  return { store, hub, entries, logs, db: store.db };
}
/** A session row, by default an archived, closed chat from 40 days ago. */
function session(db, id, over = {}) {
  const r = { id, runner: 'ct105', account: 'personal', machine: 'M', project: 'p', cwd: '/p', title: id, status: 'done', owner: 'devon', created_at: OLD, last_activity: OLD, archived: 1, ...over };
  const k = Object.keys(r);
  db.prepare(`INSERT INTO claude_sessions (${k.join(', ')}) VALUES (${k.map((x) => `@${x}`).join(', ')})`).run(r);
  return id;
}
const worker = (over = {}) => ({ parent_id: 'boss', root_id: 'boss', depth: 1, archived: 0, team_state: 'done', ...over });
const seqs = (db, sid) => db.prepare('SELECT seq FROM claude_events WHERE session_id = ? ORDER BY seq').all(sid).map((r) => r.seq);
const texts = (store, sid, n, ts, tag = sid) => { for (let i = 0; i < n; i++) store.append(sid, `${tag}-${i}`, ts + i, { k: 'text', text: `${tag} ${i}` }); };
const purge = (db, days = 30, o = {}) => purgeEvents(db, days, { now: NOW, pause: async () => {}, ...o });

test('age: only messages past the cutoff go, and the count is right', async () => {
  const { store, db } = setup();
  session(db, 'a');
  texts(store, 'a', 5, NOW - 31 * DAY, 'old');
  texts(store, 'a', 5, NOW - 29 * DAY, 'new');
  assert.deepEqual(await purge(db), { events: 5, sessions: 1 });
  assert.deepEqual(seqs(db, 'a'), [6, 7, 8, 9, 10]);
  assert.deepEqual(await purge(db), { events: 0, sessions: 0 }, 'a second run finds nothing');
  assert.ok(db.prepare("SELECT 1 FROM claude_sessions WHERE id = 'a'").get(), "the session's own row stays");
});

test('kept whatever its age: the last event of every kind, compaction notes, the last message sent; seq never restarts', async () => {
  const { store, db } = setup();
  session(db, 'a');
  const add = (e) => store.append('a', null, OLD, e);
  add({ k: 'commands', list: [{ name: 'x' }] });               // 1 last commands: kept
  add({ k: 'note', text: 'c1', compact: { pre: 9, post: 1 } }); // 2 compaction: kept
  add({ k: 'user', text: 'one' });                             // 3 goes
  add({ k: 'user', text: 'two' });                             // 4 last sent: kept
  add({ k: 'user', text: '/compact', command: true });         // 5 last of kind user: kept
  add({ k: 'note', text: 'plain' });                           // 6 goes
  add({ k: 'note', text: 'last' });                            // 7 last note: kept
  add({ k: 'turn', subtype: 'success' });                      // 8 goes
  add({ k: 'text', text: 'bye' });                             // 9 last text: kept
  add({ k: 'turn', subtype: 'success' });                      // 10 last of all: kept
  const marks = store.usageMarks('a');
  await purge(db);
  assert.deepEqual(seqs(db, 'a'), [1, 2, 4, 5, 7, 9, 10]);
  assert.deepEqual(store.usageMarks('a'), marks, 'the usage meter reads the same');
  assert.equal(store.latestOf('a', 'commands').seq, 1);
  assert.equal(store.append('a', null, NOW, { k: 'text', text: 'again' }), 11);
});

test('finished: exactly the chats that are over', async () => {
  const cases = [
    // [name, row, finished, extra]
    ['archived chat', {}, true],
    ['archived after an error', { status: 'error' }, true],
    ['handed off', { archived: 0, moved_to: 'x' }, true],
    ['rotated manager', { archived: 0, role: 'manager', rotated_to: 'x' }, true],
    ...['done', 'failed', 'stopped', 'merged'].map((s) => [`worker ${s}`, worker({ team_state: s }), true]),
    ...['starting', 'running', 'waiting', 'idle'].map((s) => [`status ${s}`, { status: s }, false]),
    ...['starting', 'running', 'waiting', 'idle'].map((s) => [`done worker, status ${s}`, worker({ status: s }), false]),
    ['an unknown status', { status: 'new-state' }, false],
    ['closed chat still in the list', { archived: 0 }, false],
    ['standing manager', { archived: 0, role: 'manager' }, false],
    ...['error', 'fault', 'lost'].map((s) => [`unarchived ${s}`, { archived: 0, status: s }, false]),
    ...['lost', 'blocked', 'working', 'asking', 'waiting', null].map((s) => [`worker ${s}`, worker({ team_state: s }), false]),
    ['archived worker still asking', worker({ archived: 1, team_state: 'asking' }), false],
    ['waits for its workers', { team_wait: 1 }, false],
    ['will resume by itself', { resume_state: 'scheduled' }, false],
    ['open question', {}, false, (h, id) => h.store.addPending(id, 'r1', { q: 1 }, OLD)],
    ['queued message', {}, false, (h, id) => h.store.enqueue({ session_id: id, runner: 'ct105', ts: OLD, by: 'devon', origin: 'devon', blocks: [] })],
    ['delivered message', {}, true, (h, id) => h.db.prepare("UPDATE claude_queue SET state = 'delivered' WHERE id = ?").run(h.store.enqueue({ session_id: id, runner: 'ct105', ts: OLD, by: 'devon', origin: 'devon', blocks: [] }))],
    ...['old_id', 'new_id', 'writer_id', 'card_id'].map((c) => [`hand off running (${c})`, {}, false, (h, id) => h.db.prepare(`INSERT INTO claude_handoffs (old_id, state, requested_at, after_seq) VALUES ('other', 'running', 1, 0)`).run() && h.db.prepare(`UPDATE claude_handoffs SET ${c} = ?`).run(id)]),
    ['hand off over', {}, true, (h, id) => h.db.prepare("INSERT INTO claude_handoffs (old_id, state, requested_at, after_seq) VALUES (?, 'started', 1, 0)").run(id)],
    ['a worker below still works', {}, false, (h, id) => session(h.db, 'w', worker({ parent_id: id, team_state: 'working' }))],
    ['a worker two levels below still works', {}, false, (h, id) => { session(h.db, 'm', worker({ parent_id: id })); session(h.db, 'w', worker({ parent_id: 'm', team_state: 'asking' })); }],
    ['its whole team is finished', {}, true, (h, id) => session(h.db, 'w', worker({ parent_id: id }))],
  ];
  for (const [name, row, finished, extra] of cases) {
    const h = setup();
    session(h.db, 's', row);
    extra?.(h, 's');
    texts(h.store, 's', 4, OLD);
    assert.equal(isFinished(h.db, 's'), finished, name);
    await purge(h.db);
    assert.equal(seqs(h.db, 's').length, finished ? 1 : 4, name);
    h.db.close();
  }
  assert.equal(isFinished(setup().db, 'nobody'), false);
});

test('small batches, and a chat reopened during the run is left alone from then on', async () => {
  const { store, db } = setup();
  session(db, 'a');
  texts(store, 'a', PURGE_BATCH * 3, OLD);
  let n = 0;
  const r = await purge(db, 30, { pause: async () => { if (++n === 1) store.update('a', { status: 'running' }); } });
  assert.equal(r.events, PURGE_BATCH - 1, 'one batch, less the newest event');
  assert.equal(seqs(db, 'a').length, PURGE_BATCH * 2 + 1);
  store.update('a', { status: 'done' });
  await purge(db);
  assert.deepEqual(seqs(db, 'a'), [PURGE_BATCH * 3]);
});

test('0 keeps everything forever; a negative value deletes nothing and says so as an error', async () => {
  const { store, db } = setup();
  session(db, 'a');
  texts(store, 'a', 5, OLD);
  for (const days of [0, -1, NaN]) {
    assert.deepEqual(await purge(db, days), { events: 0, sessions: 0 });
    const info = []; const error = [];
    startEventPurge(db, days, { info: (m) => info.push(m), error: (m) => error.push(m) }, { firstMs: 1 })();
    assert.equal(info.length, days === 0 ? 1 : 0);
    assert.equal(error.length, days === 0 ? 0 : 1);
  }
  assert.equal(seqs(db, 'a').length, 5);
});

test('the daily run is off the startup path, logs its count, and a failure is logged and tried again', async () => {
  const { store, db } = setup();
  session(db, 'a');
  texts(store, 'a', 5, OLD);
  const info = []; const error = [];
  db.exec("CREATE TRIGGER broken BEFORE DELETE ON claude_events BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  const stop = startEventPurge(db, 30, { info: (m) => info.push(m), error: (m) => error.push(m) }, { firstMs: 5, everyMs: 20 });
  closers.push(stop);
  assert.equal(seqs(db, 'a').length, 5, 'nothing happens at the start itself');
  await until(() => error.length);
  assert.match(error[0], /FAILED.*disk trouble/);
  assert.equal(seqs(db, 'a').length, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM claude_event_purges').get().n, 0, 'the failed batch left no record');
  db.exec('DROP TRIGGER broken');
  await until(() => info.some((m) => /deleted 4 message event\(s\) older than 30 days from 1 finished chat/.test(m)));
  stop();
});

test('a replay from the runner is acked and not stored again; a new event is stored with a new seq', async () => {
  const h = setup();
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, h.entries); if (a.ok) h.hub.attachRunner(ws, a.entry, '127.0.0.1'); else ws.close(); });
  await new Promise((r) => wss.on('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  closers.push(() => { ws.close(); for (const c of wss.clients) c.terminate(); wss.close(); });
  const got = [];
  ws.on('message', (b) => got.push(JSON.parse(String(b))));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'M', projects: [{ name: 'p', path: '/p' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  session(h.db, 'a');
  const send = async (id, ts) => { got.length = 0; ws.send(JSON.stringify({ type: 'ev', id, sid: 'a', ts, e: { k: 'text', text: id } })); await until(() => got.some((f) => JSON.stringify(f).includes(`"${id}"`) && f.type === 'ack')); };
  for (let i = 0; i < 6; i++) await send(`e${i}`, OLD + i);
  assert.deepEqual(seqs(h.db, 'a'), [1, 2, 3, 4, 5, 6]);
  await purge(h.db);
  assert.deepEqual(seqs(h.db, 'a'), [6]);
  for (let i = 0; i < 6; i++) await send(`e${i}`, OLD + i);
  assert.deepEqual(seqs(h.db, 'a'), [6], 'nothing came back');
  assert.equal(h.logs.filter((m) => /not stored again/.test(m)).length, 5);
  await send('e6', OLD + 6);
  assert.deepEqual(seqs(h.db, 'a'), [6, 7], 'one casa never had is still stored, under a new seq');
});

test('opening and "Earlier" over a deleted start: a plain line says so, once, and the paging ends', async () => {
  const h = setup();
  const A = '98115a55-aaaa-4aaa-8aaa-111111111111';
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub: h.hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  closers.push(() => app.close());
  const get = async (q) => { const r = await app.inject({ method: 'GET', url: `/api/v1/claude/sessions/${A}${q}` }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  session(h.db, A);
  texts(h.store, A, 50, OLD, 'old');
  texts(h.store, A, 30, NOW - DAY, 'new');
  await purge(h.db);
  const line = (d) => d.events.filter((x) => x.e.purged);

  const d = await get('?after=0&limit=20');
  assert.deepEqual([d.events.length, d.gap, line(d).length, d.last_seq], [20, true, 0, 80]);
  const e = await get(`?before=${d.events[0].seq}&limit=20`);
  assert.equal(e.gap, false, 'Earlier ends here');
  assert.equal(line(e).length, 1);
  assert.equal(e.events[0].e.text, 'Older messages were deleted after 30 days.');
  assert.deepEqual(e.events.slice(1).map((x) => x.seq), [51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);

  const whole = await get('?after=0');
  assert.equal(whole.events.length, 31, 'a short chat opens with the line at its top');
  assert.equal(whole.events[0].e.purged, true);
  assert.deepEqual((await get('?after=80')).events, [], 'a reader that is current gets nothing');
  assert.equal(new Set(whole.events.map((x) => x.seq)).size, 31);

  const html = logHtml(whole.events);
  assert.ok(html.startsWith('<div class="cline">Older messages were deleted after 30 days.</div>'), 'in the open, not folded into a steps row');
  assert.match(logHtml([{ seq: 1, ts: 1, e: { k: 'note', text: 'plain' } }]), /csteps/, 'other notes still fold');
});

test('a chat whose every message is old still opens; one with nothing deleted has no line', async () => {
  const { store, db } = setup();
  session(db, 'a'); session(db, 'b', { archived: 0 });
  texts(store, 'a', 10, OLD); texts(store, 'b', 10, OLD);
  await purge(db);
  assert.deepEqual(store.page('a').events.map((x) => [x.seq, !!x.e.purged]), [[1, true], [10, false]]);
  assert.equal(store.page('b').events.some((x) => x.e.purged), false);
});

test('deleting a chat removes its purge record too', async () => {
  const { store, db } = setup();
  session(db, 'a');
  texts(store, 'a', 5, OLD);
  await purge(db);
  deleteTree(db, tmpdir(), store.get('a'), 'devon');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM claude_event_purges').get().n, 0);
});
