/*
 * Manager/worker teams — casa's half: the schema migration, `spawn` frames,
 * the index of a team, worker sessions being read-only and silent (no phone
 * approvals, no pushes), the batch push, per-project defaults and the routes.
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ClaudeHub, ClaudeStore, ManagerExistsError, WorkerReadOnlyError, authenticateRunner, parseRunners, secretHash,
  teamSummary, teamUsage, teamView,
} from '../dist/claude.js';
import { needsView } from '../dist/claude-needs.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)},other:personal:${secretHash('o'.repeat(48))}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const W2 = '22222222-aaaa-4aaa-8aaa-222222222222';
const SUBW = '33333333-aaaa-4aaa-8aaa-333333333333';
const NEXT = '44444444-aaaa-4aaa-8aaa-444444444444';

function fakePush() {
  const sent = [];
  return { sent, configured: () => true, chatDonePref: () => true, devicesFor: () => ['tok1'], send: async (_t, p) => { sent.push(p); return { status: 200, body: '' }; } };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-team-'));
  const store = new ClaudeStore(dir);
  const push = fakePush();
  const logs = [];
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: (m) => logs.push(m), signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  return { dir, hub, store, push, logs, url: `ws://127.0.0.1:${wss.address().port}`, close: () => wss.close() };
}

async function fakeRunner(url, { id = 'ct105', secret = SECRET, features = ['team1'], onReq } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.${id}.${secret}` } });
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }, { name: 'other', path: '/srv/other' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  let n = 0;
  const send = (f) => { const fid = `f-${++n}-${Math.random()}`; ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  const ev = (sid, e) => send({ type: 'ev', sid, ts: Date.now(), e });
  const acked = (fid) => until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid)));
  return { ws, got, send, ev, acked };
}

const spawn = (r, sid, o = {}) => r.send({ type: 'spawn', sid, parent: o.parent, root: o.root ?? o.parent, depth: o.depth ?? 1, role: o.role ?? 'worker', project: 'proj', cwd: `/wt/${sid.slice(0, 8)}`, title: o.title ?? `task ${sid.slice(0, 4)}`, task: 'do it', model: o.model ?? 'haiku', model_reason: o.reason ?? 'cheap and mechanical', scope: o.scope ?? ['src'], branch: `casa/${sid.slice(0, 8)}-x`, worktree: `/wt/${sid.slice(0, 8)}`, budget: { minutes: 90, units: 4e6 }, ts: Date.now(), ...(o.extra ?? {}) });

async function withManager() {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  return { ...h, r, mgr };
}

// ------------------------------------------------------------ schema ---

test('migration: an existing claude_sessions table gains the team columns in place; old rows keep their data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-mig-'));
  const db = new Database(join(dir, 'casa.db'));
  db.exec(`CREATE TABLE claude_sessions (id TEXT PRIMARY KEY, runner TEXT NOT NULL, account TEXT NOT NULL, machine TEXT NOT NULL,
    project TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'default', model TEXT,
    owner TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity INTEGER NOT NULL, fault TEXT, detail TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'casa',
    api_key_source TEXT, archived INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'session', name TEXT, description TEXT)`);
  db.prepare(`INSERT INTO claude_sessions (id, runner, account, machine, project, cwd, title, status, owner, created_at, last_activity)
    VALUES ('old', 'ct105', 'personal', 'M', 'p', '/p', 'Old one', 'done', 'devon', 1, 2)`).run();
  db.close();
  const store = new ClaudeStore(dir);
  const row = store.get('old');
  assert.equal(row.title, 'Old one');
  assert.deepEqual([row.role, row.parent_id, row.depth, row.ask_deploy, row.team_wait], [null, null, 0, 0, 0]);
  new ClaudeStore(dir); // idempotent: a second open adds nothing and does not throw
  assert.deepEqual(store.projectSettings('ct105', 'p').models, { light: 'haiku', standard: 'sonnet', heavy: 'opus' });
});

test('migration: a row from before model_choice gets the alias its resolved id came from; other models stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-mig-'));
  const first = new ClaudeStore(dir);
  const row = { runner: 'ct105', account: 'personal', machine: 'M', project: 'p', cwd: '/p', title: 't', status: 'done', mode: 'default', owner: 'devon',
    created_at: 1, last_activity: 2, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0 };
  const was = ['claude-opus-5-5', 'claude-sonnet-5-5[1m]', 'claude-haiku-4-5-20251001', 'opus', 'other-1', null];
  was.forEach((model, i) => first.create({ ...row, id: `s${i}`, model }));
  first.db.exec('ALTER TABLE claude_sessions DROP COLUMN model_choice');
  first.db.close();
  const choices = (s) => was.map((_, i) => s.get(`s${i}`).model_choice);
  const store = new ClaudeStore(dir);
  assert.deepEqual(choices(store), ['opus', 'sonnet[1m]', 'haiku', 'opus', 'other-1', null]);
  assert.deepEqual(was.map((_, i) => store.get(`s${i}`).model), was, 'what it ran on is kept');
  store.update('s0', { model_choice: 'claude-opus-5-5' });
  store.db.close();
  assert.equal(new ClaudeStore(dir).get('s0').model_choice, 'claude-opus-5-5', 'only once: a later deliberate pin stays');
});

test('rotation: the successor\'s row takes the choice; a model picked on a closed session is kept for its resume', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerClaudeRoutes } = await import('../dist/claude-routes.js');
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'model' ? { live: false } : undefined) });
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  h.hub.ingest(h.store.get(mgr.id), null, Date.now(), { k: 'init', model: 'claude-opus-5-5', mode: mgr.mode });
  await r.acked(r.send({ type: 'spawn', sid: NEXT, parent: null, root: NEXT, depth: 0, role: 'manager', rotate_of: mgr.id, project: 'proj', cwd: '/srv/proj', ts: Date.now() }));
  assert.deepEqual([h.store.get(NEXT).model, h.store.get(NEXT).model_choice], ['opus', 'opus']);
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub: h.hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/claude/sessions/${NEXT}/model`, payload: { model: 'sonnet' } })).statusCode, 200);
  assert.equal(h.store.get(NEXT).model_choice, 'sonnet');
  await app.close(); r.ws.close(); h.close();
});

test('casa advertises team1 in its welcome', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  assert.deepEqual(r.got.find((f) => f.type === 'welcome').features, ['scan1', 'team1', 'handoff1', 'accounts1', 'update1', 'xproj1', 'projects1', 'browse1', 'resume1', 'mkdir1', 'drain1', 'limits1', 'pause1', 'disk1', 'rworker1']);
  r.ws.close(); h.close();
});

// ----------------------------------------------------- starting a manager ---

test('a manager starts with the team argument, from the project defaults; ONE per project; old runners refused', async () => {
  const h = await setup();
  h.store.setProjectSettings('ct105', 'proj', { ask_deploy: true, models: { light: 'claude-haiku-x' } }, 'devon');
  const r = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  assert.deepEqual([mgr.role, mgr.root_id, mgr.parent_id, mgr.ask_deploy, mgr.team_state], ['manager', mgr.id, null, 1, 'working']);
  const start = r.got.find((f) => f.op === 'start');
  assert.deepEqual(start.args.team, { role: 'manager', ask_deploy: true, models: { light: 'claude-haiku-x', standard: 'sonnet', heavy: 'opus' } });

  await assert.rejects(() => h.hub.start({ runner: 'ct105', project: 'proj', text: 'again', owner: 'devon', manager: true }), (e) => e instanceof ManagerExistsError && e.existing.id === mgr.id);
  // Another project, or a plain session in the same one, is fine.
  await h.hub.start({ runner: 'ct105', project: 'other', text: 'lead', owner: 'devon', manager: true });
  const plain = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'quick fix', owner: 'devon' });
  assert.equal(plain.role, null);
  assert.equal(r.got.filter((f) => f.op === 'start').at(-1).args.team, undefined);
  // Archived managers free the slot.
  h.store.update(mgr.id, { archived: 1 });
  assert.equal(h.store.activeManager('ct105', 'proj'), null);
  r.ws.close();

  const old = await fakeRunner(h.url, { features: [] });
  await assert.rejects(() => h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true }), /too old for manager mode/);
  old.ws.close(); h.close();
});

test('every message, compact and fresh to a manager carries its team argument', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  await hub.send(store.get(mgr.id), { text: 'go on', by: 'devon' });
  await hub.compact(store.get(mgr.id), 'devon');
  const sends = r.got.filter((f) => f.op === 'send');
  assert.equal(sends.length, 2);
  for (const s of sends) assert.equal(s.args.team.role, 'manager');
  // And its project: the runner starts workers in that project's folder when the session runs in an ancestor of it.
  for (const s of sends) assert.equal(s.args.project, store.get(mgr.id).project);
  // Fresh start is the Hand off procedure now; a runner without handoff1 is refused by name, nothing sent.
  store.update(mgr.id, { status: 'idle' });
  await assert.rejects(() => hub.fresh(store.get(mgr.id), 'devon'), /too old for Hand off/);
  assert.equal(r.got.filter((f) => f.op === 'send').length, 2);
  r.ws.close(); close();
});

// ------------------------------------------------------------ spawns ---

test('spawn: a worker row linked to its manager, owned by the manager\'s owner; replay is idempotent', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  const fid = spawn(r, W1, { parent: mgr.id, scope: ['src/a', 'docs'] });
  await r.acked(fid);
  const w = store.get(W1);
  assert.deepEqual([w.role, w.parent_id, w.root_id, w.depth, w.owner, w.mode, w.team_state, w.model, w.model_reason],
    ['worker', mgr.id, mgr.id, 1, 'devon', 'bypassPermissions', 'working', 'haiku', 'cheap and mechanical']);
  assert.deepEqual(JSON.parse(w.scope), ['src/a', 'docs']);
  assert.equal(w.branch, `casa/${W1.slice(0, 8)}-x`);
  const again = r.send({ type: 'spawn', sid: W1, parent: mgr.id, root: mgr.id, title: 'changed?' });
  await r.acked(again);
  assert.equal(store.get(W1).title, w.title, 'a replayed spawn changes nothing');
  assert.deepEqual(hub.store.team(mgr.id).map((x) => x.id), [W1]);
  r.ws.close(); close();
});

test('spawn: refused when the parent is not this runner\'s, not a manager, or the root does not match', async () => {
  const { store, r, mgr, logs, close, url } = await withManager();
  const plain = store.get(mgr.id);
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  await r.acked(spawn(r, W2, { parent: W1 }));
  assert.equal(store.get(W2), null, 'a plain worker cannot have workers');
  assert.match(logs.join('\n'), /the parent is not a manager/);
  await r.acked(spawn(r, SUBW, { parent: mgr.id, root: W1 }));
  assert.equal(store.get(SUBW), null);
  // Another runner cannot graft a worker onto ct105's manager.
  const other = await fakeRunner(url, { id: 'other', secret: 'o'.repeat(48) });
  await other.acked(spawn(other, W2, { parent: plain.id }));
  assert.equal(store.get(W2), null);
  assert.match(logs.join('\n'), /is not one of other's/);
  other.ws.close(); r.ws.close(); close();
});

// ------------------------------------------- silence and read-only workers ---

test('a WORKER never reaches the phone: no pending approval, no push, not answerable, not writable', async () => {
  const { hub, store, push, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  // Even if a worker's ask arrived (the runner never sends one), it is not made answerable.
  await r.acked(r.ev(W1, { k: 'ask', rid: 'rid-w', tool: 'Bash', input: { command: 'rm -rf x' } }));
  assert.equal(store.get(W1).pending, 0);
  assert.deepEqual(store.pendingRids(W1), []);
  // Its question to the manager: counted, shown, never pushed.
  await r.acked(r.ev(W1, { k: 'wask', qid: 'q1', tool: 'AskUserQuestion', text: 'Which colour?' }));
  assert.equal(store.get(W1).team_wait, 1);
  assert.deepEqual(needsView(store.db), [], 'a worker waiting on its manager raises nothing for Devon');
  assert.equal(push.sent.length, 0);
  assert.deepEqual(teamSummary(store.team(mgr.id)), { working: 0, waiting: 1, done: 0, stopped: 0, failed: 0, lost: 0 });
  await r.acked(r.ev(W1, { k: 'wanswer', qid: 'q1', text: 'Blue', by: 'manager' }));
  assert.equal(store.get(W1).team_wait, 0);
  // It errors, finishes, faults: nothing is pushed.
  await r.acked(r.ev(W1, { k: 'status', status: 'error', detail: 'x' }));
  await r.acked(r.ev(W1, { k: 'turn', subtype: 'success', usage: { output: 3 } }));
  await r.acked(r.ev(W1, { k: 'fault', code: 'api_key_in_use', detail: 'planted' }));
  await new Promise((x) => setTimeout(x, 30));
  assert.equal(push.sent.length, 0, 'nothing from a worker reaches Devon');

  await assert.rejects(() => hub.send(store.get(W1), { text: 'hi', by: 'devon' }), WorkerReadOnlyError);
  await assert.rejects(() => hub.answer(store.get(W1), 'rid-w', { behavior: 'allow' }), WorkerReadOnlyError);
  await assert.rejects(() => hub.compact(store.get(W1), 'devon'), /answer only to their manager/);
  await assert.rejects(() => hub.fresh(store.get(W1), 'devon'), /answer only to their manager/);
  assert.equal(r.got.some((f) => f.type === 'req' && f.args?.sid === W1), false, 'nothing was sent to the runner for it');
  r.ws.close(); close();
});

test('pushes: a manager mid-batch is quiet; the batch end pushes once; its own question always pushes', async () => {
  const { store, push, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  await r.acked(spawn(r, W2, { parent: mgr.id }));
  await r.acked(r.ev(W1, { k: 'team', state: 'done', report: { status: 'done', summary: 'ok' } }));
  await r.acked(r.ev(mgr.id, { k: 'turn', subtype: 'success', usage: {} }));
  await new Promise((x) => setTimeout(x, 30));
  assert.equal(push.sent.length, 0, 'W2 still working: not a batch end');
  await r.acked(r.ev(mgr.id, { k: 'ask', rid: 'm1', tool: 'AskUserQuestion', input: { questions: [] } }));
  await until(() => push.sent.length === 1);
  assert.equal(push.sent[0].aps.alert.title, 'Claude is waiting for you');
  await r.acked(r.ev(mgr.id, { k: 'answered', rid: 'm1', behavior: 'allow' }));
  await r.acked(r.ev(W2, { k: 'team', state: 'merged' }));
  await r.acked(r.ev(mgr.id, { k: 'turn', subtype: 'success', usage: {} }));
  await until(() => push.sent.length === 2);
  assert.equal(push.sent[1].aps.alert.title, 'Your team finished');
  assert.deepEqual(teamSummary(store.team(mgr.id)), { working: 0, waiting: 0, done: 2, stopped: 0, failed: 0, lost: 0 });
  assert.equal(JSON.parse(store.get(W1).report).summary, 'ok');
  r.ws.close(); close();
});

// --------------------------------------------------- controls and views ---

test('Stop on a worker goes to the runner; the deploy toggle is stored and sent to a live manager', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  await hub.stopWorker(store.get(W1));
  assert.deepEqual(r.got.find((f) => f.op === 'stop_worker').args, { sid: W1 });
  await assert.rejects(() => hub.stopWorker(store.get(mgr.id)), /not a worker/);
  assert.deepEqual(await hub.setTeam(store.get(mgr.id), { ask_deploy: true }), { ask_deploy: true, live: true });
  assert.equal(store.get(mgr.id).ask_deploy, 1);
  assert.deepEqual(r.got.find((f) => f.op === 'team_settings').args, { sid: mgr.id, ask_deploy: true });
  assert.match(store.events(mgr.id).at(-1).e.text, /Ask before deploy: on/);
  await assert.rejects(() => hub.setTeam(store.get(W1), { ask_deploy: true }), /not a top manager/);
  r.ws.close(); close();
});

test('rotation: the new manager takes over the team, both sessions are linked, the old one leaves the slot', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id, role: 'manager' }));
  await r.acked(spawn(r, SUBW, { parent: W1, root: mgr.id, depth: 2 }));
  await r.acked(r.send({ type: 'spawn', sid: NEXT, parent: null, root: NEXT, depth: 0, role: 'manager', rotate_of: mgr.id, project: 'proj', cwd: '/srv/proj', ts: Date.now() }));
  const n = store.get(NEXT);
  assert.deepEqual([n.role, n.root_id, n.parent_id, n.owner], ['manager', NEXT, null, 'devon']);
  assert.equal(store.get(mgr.id).rotated_to, NEXT);
  assert.equal(store.get(W1).parent_id, NEXT);
  assert.equal(store.get(SUBW).parent_id, W1, 'grandchildren keep their own manager');
  assert.equal(store.get(SUBW).root_id, NEXT);
  assert.equal(store.activeManager('ct105', 'proj').id, NEXT);
  assert.equal(store.events(mgr.id).at(-1).e.link, NEXT);
  assert.equal(store.events(NEXT).at(-1).e.link, mgr.id);
  assert.deepEqual(hub.useStore.handoffsOf(mgr.id).to, [NEXT]);
  r.ws.close(); close();
});

test('teamView: the tree with model, reason, scope, branch, report and a meter digest; teamUsage compares models', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id, model: 'haiku', reason: 'search' }));
  await r.acked(spawn(r, W2, { parent: mgr.id, model: 'opus', reason: 'hard design' }));
  const now = Date.now();
  const row = (sid, id, ts, input, read) => ({ id, sid, ts, model: 'claude-opus-5-5', in: input, out: 100, cr: read, cw: 1000, w1h: 1000 });
  hub.useStore.ingestScan('ct105', 'personal', { id: 'x', v: 1, rows: [row(W1, 'a1', now - 1000, 10, 50_000), row(W2, 'b1', now - 2 * 3600_000, 10, 120_000)], sessions: [] });
  await r.acked(r.ev(W1, { k: 'team', state: 'done', report: { status: 'done', summary: 'found it' } }));
  const v = teamView(hub, store.get(W2), now);
  assert.equal(v.root.id, mgr.id, 'any member\'s view is the whole team');
  assert.equal(v.root.ask_deploy, false);
  assert.equal(v.members.length, 2);
  const a = v.members.find((m) => m.id === W1);
  const b = v.members.find((m) => m.id === W2);
  assert.deepEqual([a.model, a.model_reason, a.scope, a.state, a.report.summary, a.cache], ['haiku', 'search', ['src'], 'done', 'found it', 'warm']);
  assert.equal(b.cache, 'cold');
  assert.ok(a.ctx > 50_000 && b.ctx > 120_000);
  assert.ok(v.totals.weighted > 0);
  assert.deepEqual(v.summary, { working: 1, waiting: 0, done: 1, stopped: 0, failed: 0, lost: 0 });
  const u = teamUsage(hub, 7, now);
  assert.deepEqual(u.map((g) => g.model).sort(), ['haiku', 'opus']);
  assert.deepEqual(u.find((g) => g.model === 'haiku').reasons, ['search']);
  assert.equal(u.find((g) => g.model === 'haiku').done, 1);
  r.ws.close(); close();
});

// ------------------------------------------------------------ routes ---

test('routes: workers are read-only (Stop aside), the deploy toggle, project defaults, manager_exists', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerClaudeRoutes } = await import('../dist/claude-routes.js');
  const { hub, store, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  const post = (url, payload = {}) => app.inject({ method: 'POST', url, payload });

  for (const [path, body] of [['message', { text: 'hi' }], ['answer', { rid: 'x', behavior: 'allow' }], ['mode', { mode: 'default' }], ['model', { model: 'opus' }],
    ['interrupt', {}], ['close', {}], ['compact', {}], ['fresh', {}], ['rename', { title: 'x' }], ['team', { ask_deploy: true }]]) {
    const res = await post(`/api/v1/claude/sessions/${W1}/${path}`, body);
    assert.equal(res.statusCode, 403, `${path} on a worker`);
    assert.equal(res.json().error, 'worker_read_only');
  }
  assert.equal(r.got.filter((f) => f.type === 'req' && f.args?.sid === W1).length, 0);
  const stop = await post(`/api/v1/claude/sessions/${W1}/stop`);
  assert.equal(stop.statusCode, 200);
  assert.equal((await post(`/api/v1/claude/sessions/${mgr.id}/stop`)).statusCode, 400);

  const view = (await app.inject({ method: 'GET', url: `/api/v1/claude/sessions/${W1}` })).json();
  assert.equal(view.team.root.id, mgr.id, 'the worker view carries its team');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/claude/sessions/${mgr.id}/team` })).json().members[0].id, W1);

  assert.equal((await post(`/api/v1/claude/sessions/${mgr.id}/team`, {})).statusCode, 400);
  assert.equal((await post(`/api/v1/claude/sessions/${mgr.id}/team`, { ask_deploy: true })).json().ask_deploy, true);

  const put = (url, payload) => app.inject({ method: 'PUT', url, payload });
  assert.equal((await put('/api/v1/claude/projects/ct105/nope', { manager_default: true })).statusCode, 404);
  assert.equal((await put('/api/v1/claude/projects/ct105/proj', { models: { light: 'rm -rf' } })).statusCode, 400);
  const saved = (await put('/api/v1/claude/projects/ct105/proj', { manager_default: true, models: { heavy: 'claude-opus-5-5[1m]' } })).json();
  assert.deepEqual([saved.manager_default, saved.models.heavy, saved.models.light, saved.updated_by], [true, 'claude-opus-5-5[1m]', 'haiku', 'devon']);
  assert.equal(hub.overview().projects[0].manager_default, true);

  const dup = await post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: 'again', manager: true });
  assert.equal(dup.statusCode, 409);
  assert.deepEqual([dup.json().error, dup.json().id], ['manager_exists', mgr.id]);
  const usage = (await app.inject({ method: 'GET', url: '/api/v1/claude/usage' })).json();
  assert.ok(Array.isArray(usage.teams));
  r.ws.close(); await app.close(); close();
});

test('a manager is titled by its project, not its first prompt; a rename sticks; plain sessions and workers keep theirs', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  assert.equal(store.get(mgr.id).title, 'proj');
  assert.equal(store.list().find((s) => s.id === mgr.id).title, 'proj');
  const plain = await hub.start({ runner: 'ct105', project: 'proj', text: 'fix the bug\nmore', owner: 'devon' }).catch(() => null);
  if (plain) assert.equal(store.get(plain.id).title, 'fix the bug');
  await r.acked(spawn(r, W1, { parent: mgr.id, title: 'Do a thing' }));
  assert.equal(store.get(W1).title, 'Do a thing');
  store.update(mgr.id, { title: 'My name', title_custom: 1 });
  assert.equal(store.get(mgr.id).title, 'My name');
  r.ws.close(); close();
});

test('push for a manager names the project, not the seed prompt', async () => {
  const { push, r, mgr, close } = await withManager();
  await r.acked(r.ev(mgr.id, { k: 'ask', rid: 'm9', tool: 'AskUserQuestion', input: { questions: [] } }));
  await until(() => push.sent.length === 1);
  assert.match(push.sent[0].aps.alert.body, /^proj — /);
  r.ws.close(); close();
});

test('teamSummary never counts a working worker on a lost session as running', () => {
  assert.deepEqual(teamSummary([{ team_state: 'working', team_wait: 0, status: 'lost' }, { team_state: 'working', team_wait: 0, status: 'running' }]), { working: 1, waiting: 0, done: 0, stopped: 0, failed: 0, lost: 1 });
});

// ------------------------------------------------------------ lost workers ---

test('a worker whose session is lost or errored gets team_state lost; finished states are left alone; resume restores it', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  await r.acked(spawn(r, W2, { parent: mgr.id }));
  store.update(W2, { team_state: 'merged' });
  hub.ingest(store.get(W1), null, Date.now(), { k: 'status', status: 'lost', detail: 'gone' });
  hub.ingest(store.get(W2), null, Date.now(), { k: 'status', status: 'lost', detail: 'gone' });
  assert.equal(store.get(W1).team_state, 'lost');
  assert.equal(store.get(W2).team_state, 'merged', 'a finished worker is not rewritten');
  // Resume: a running status brings it back to working.
  hub.ingest(store.get(W1), null, Date.now(), { k: 'status', status: 'running' });
  assert.equal(store.get(W1).team_state, 'working');
  hub.ingest(store.get(W1), null, Date.now(), { k: 'status', status: 'error', detail: 'x' });
  assert.equal(store.get(W1).team_state, 'lost');
  r.ws.close(); close();
});

test('backfill: existing lost workers with a stale team_state are corrected once, idempotently', async () => {
  const { hub, store, r, mgr, close } = await withManager();
  await r.acked(spawn(r, W1, { parent: mgr.id }));
  await r.acked(spawn(r, W2, { parent: mgr.id }));
  store.update(W1, { status: 'lost', team_state: 'asking', team_wait: 2 });
  store.update(W2, { status: 'lost', team_state: 'done' });
  assert.equal(hub.backfillLostWorkers(), 1);
  assert.deepEqual([store.get(W1).team_state, store.get(W1).team_wait, store.get(W2).team_state], ['lost', 0, 'done']);
  assert.equal(hub.backfillLostWorkers(), 0);
  r.ws.close(); close();
});
