/*
 * Archive, hide and delete on the Claude page (src/claude-archive.ts):
 *   - the claude_projects migration (hidden columns) and the tombstone table;
 *   - archive / unarchive of a manager's whole tree, stopping what runs first
 *     through the team code's own ops (stop_worker, close), and the guard
 *     against the runner waking an archived manager;
 *   - hidden projects filtered from the overview;
 *   - delete removing exactly the right rows, and usage totals unchanged.
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { DELETED_SID, watchForWake } from '../dist/claude-archive.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)},other:personal:${secretHash('o'.repeat(48))}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const W2 = '22222222-aaaa-4aaa-8aaa-222222222222';
const SUBW = '33333333-aaaa-4aaa-8aaa-333333333333';
const F1 = '55555555-aaaa-4aaa-8aaa-555555555555';
const F2 = '66666666-aaaa-4aaa-8aaa-666666666666';

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-archive-'));
  const store = new ClaudeStore(dir);
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  const call = (method, url, payload) => app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
  const close = () => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); };
  closers.push(close); // a failed assertion must not leave sockets holding the process open
  return { dir, hub, store, app, call, url: `ws://127.0.0.1:${wss.address().port}`, close };
}

async function fakeRunner(url, { onReq, features = ['team1'] } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }, { name: 'other', path: '/srv/other' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  let n = 0;
  const send = (f) => { const fid = `f-${++n}-${Math.random()}`; ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  const acked = (fid) => until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid)));
  const ev = async (sid, e) => { const fid = send({ type: 'ev', sid, ts: Date.now(), e }); await acked(fid); };
  const reqs = (op) => got.filter((f) => f.type === 'req' && f.op === op);
  return { ws, got, send, ev, acked, reqs };
}

const spawn = async (r, sid, o) => {
  const fid = r.send({ type: 'spawn', sid, parent: o.parent, root: o.root, depth: o.depth ?? 1, role: o.role ?? 'worker', project: 'proj', cwd: `/wt/${sid.slice(0, 8)}`, title: `task ${sid.slice(0, 4)}`, task: 'do it', model: 'haiku', model_reason: 'cheap', scope: ['src'], branch: `casa/${sid.slice(0, 8)}`, worktree: `/wt/${sid.slice(0, 8)}`, budget: { minutes: 90, units: 4e6 }, ts: Date.now() });
  await r.acked(fid);
};

/** A manager with sub-manager W1 (working) → SUBW (working, under W1), and W2 (done). */
async function withTree(opts) {
  const h = await setup();
  const r = await fakeRunner(h.url, opts);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  await spawn(r, W1, { parent: mgr.id, root: mgr.id, role: 'manager' });
  await spawn(r, SUBW, { parent: W1, root: mgr.id, depth: 2 });
  await spawn(r, W2, { parent: mgr.id, root: mgr.id });
  await r.ev(W1, { k: 'team', state: 'working' });
  await r.ev(SUBW, { k: 'team', state: 'working' });
  await r.ev(W2, { k: 'team', state: 'done' });
  await r.ev(W2, { k: 'status', status: 'done' });
  await r.ev(mgr.id, { k: 'status', status: 'running' });
  return { ...h, r, mgr };
}

const archivedFlags = (store, ids) => ids.map((id) => store.get(id)?.archived);

// ------------------------------------------------------------ migration ---
test('migration: an old claude_projects gains hidden columns, keeps its rows, and the tombstone table exists; reopening is a no-op', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-archive-mig-'));
  const old = new Database(join(dir, 'casa.db'));
  old.exec(`CREATE TABLE claude_projects (
    runner TEXT NOT NULL, project TEXT NOT NULL, manager_default INTEGER NOT NULL DEFAULT 0,
    ask_deploy INTEGER NOT NULL DEFAULT 0, models TEXT, updated_at INTEGER, updated_by TEXT,
    PRIMARY KEY (runner, project))`);
  old.prepare('INSERT INTO claude_projects (runner, project, manager_default, ask_deploy) VALUES (?, ?, 1, 1)').run('ct105', 'casa');
  old.close();

  const store = new ClaudeStore(dir);
  const cols = new Set(store.db.prepare('PRAGMA table_info(claude_projects)').all().map((c) => c.name));
  for (const c of ['hidden', 'hidden_at', 'hidden_by', 'repo_url']) assert.ok(cols.has(c), `claude_projects.${c}`);
  const row = store.db.prepare('SELECT * FROM claude_projects').get();
  assert.equal(row.hidden, 0, 'existing projects are not hidden');
  assert.equal(row.manager_default, 1, 'existing settings survive');
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'claude_deleted'").get());
  store.db.close();

  const again = new ClaudeStore(dir); // idempotent
  assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM claude_projects').get().n, 1);
  again.db.close();
});

// -------------------------------------------------------------- archive ---
test('archive a manager: plan counts, workers stopped through stop_worker, manager closed, whole tree archived; unarchive brings the tree back', async () => {
  const { hub, store, call, r, mgr, close } = await withTree();
  const tree = [mgr.id, W1, SUBW, W2];

  const plan = (await call('GET', `/api/v1/claude/sessions/${mgr.id}/archive`)).json();
  assert.equal(plan.members, 3);
  assert.deepEqual(plan.workers.map((w) => w.id).sort(), [W1, SUBW].sort(), 'only working workers are stopped; a done one is not');
  assert.equal(plan.live, true);

  // A worker on its own is not archivable: it goes with its manager.
  assert.equal((await call('POST', `/api/v1/claude/sessions/${W1}/archive`, {})).statusCode, 400);
  assert.equal((await call('GET', `/api/v1/claude/sessions/${W1}/archive`)).statusCode, 400);

  const res = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(res.statusCode, 200, res.body);
  const d = res.json();
  assert.equal(d.ids, 4);
  assert.equal(d.stopped, 2);
  assert.equal(d.closed, true);
  assert.deepEqual(r.reqs('stop_worker').map((f) => f.args.sid), [W1, SUBW], 'parent first (the runner stops children first and answers "already" after)');
  assert.deepEqual(r.reqs('close').map((f) => f.args.sid), [mgr.id], 'close goes to the manager only, never a worker');
  assert.deepEqual(archivedFlags(store, tree), [1, 1, 1, 1]);

  const ov = hub.overview();
  assert.equal(ov.sessions.filter((s) => tree.includes(s.id)).length, 0, 'the tree leaves the list');
  const arch = (await call('GET', '/api/v1/claude/archived')).json();
  assert.deepEqual(arch.sessions.map((s) => s.id), [mgr.id], 'Archived shows the manager standing for its tree');
  assert.equal(arch.sessions[0].members, 3);

  const un = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, { archived: false });
  assert.equal(un.statusCode, 200);
  assert.equal(un.json().ids, 4);
  assert.deepEqual(archivedFlags(store, tree), [0, 0, 0, 0]);
  assert.equal(r.reqs('stop_worker').length, 2, 'unarchive stops nothing and starts nothing');
  assert.equal(r.got.filter((f) => f.type === 'req' && ['start', 'send'].includes(f.op)).length, 1, 'only the original start');
  close();
});

test('archive: a refused stop archives nothing; an offline runner is refused unless forced', async () => {
  const { store, call, r, mgr, hub, close } = await withTree({ onReq: (f) => (f.op === 'stop_worker' ? new Error('worktree busy') : { ok: true }) });
  const tree = [mgr.id, W1, SUBW, W2];
  const res = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(res.statusCode, 422);
  assert.match(res.json().detail, /worktree busy/);
  assert.deepEqual(archivedFlags(store, tree), [0, 0, 0, 0], 'nothing archived on a half-known state');
  assert.equal(r.reqs('close').length, 0);

  r.ws.close();
  await until(() => !hub.online('ct105'));
  const off = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(off.statusCode, 409);
  assert.equal(off.json().error, 'runner_offline');
  assert.match(off.json().detail, /2 working workers/);
  assert.deepEqual(archivedFlags(store, tree), [0, 0, 0, 0]);
  const forced = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, { force: true });
  assert.equal(forced.statusCode, 200);
  assert.equal(forced.json().forced, true);
  assert.deepEqual(archivedFlags(store, tree), [1, 1, 1, 1]);
  close();
});

test('archive: a plain idle session is archived without any runner call', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
  await r.ev(s.id, { k: 'status', status: 'done' });
  const before = r.got.filter((f) => f.type === 'req').length;
  const res = await h.call('POST', `/api/v1/claude/sessions/${s.id}/archive`, {});
  assert.equal(res.json().stopped, 0);
  assert.equal(res.json().closed, false);
  assert.equal(r.got.filter((f) => f.type === 'req').length, before);
  assert.equal(h.store.get(s.id).archived, 1);
  h.close();
});

test('the wake guard: the runner waking an archived manager to report its stopped workers is closed again, with a note', async () => {
  const { store, call, r, mgr, close } = await withTree();
  await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(r.reqs('close').length, 1);
  // What team.mjs wake() does ~1.5 s after a worker is stopped by Devon.
  await r.ev(mgr.id, { k: 'user', text: '[team] Updates from your workers:\n- 11111111 was stopped', by: 'team' });
  await until(() => r.reqs('close').length === 2);
  await until(() => store.events(mgr.id).some((x) => x.e.k === 'note' && /closed it again/.test(String(x.e.text))));
  close();
});

test('watchForWake: no wake inside the window means no extra close', async () => {
  const calls = [];
  const fake = { store: { get: () => ({ id: 'x' }), events: () => [], lastSeq: () => 0 }, online: () => true, request: async (...a) => { calls.push(a); }, stopWorker: async () => {}, ingest: () => 0 };
  assert.equal(await watchForWake(fake, { id: 'x', runner: 'ct105' }, 0, { ms: 30, every: 5 }), false);
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------- projects ---
test('hidden projects: gone from the overview (picker, popover) and listed under Archived; other runners and settings untouched; restorable', async () => {
  const h = await setup();
  await fakeRunner(h.url);
  const names = () => h.hub.overview().runners.find((x) => x.id === 'ct105').projects.map((p) => p.name);
  assert.deepEqual(names(), ['proj', 'other']);
  assert.deepEqual(h.hub.overview().hidden_projects, []);
  h.store.setProjectSettings('ct105', 'other', { manager_default: true }, 'devon');

  assert.equal((await h.call('POST', '/api/v1/claude/projects/ct105/other/hide', {})).statusCode, 200);
  assert.deepEqual(names(), ['proj'], 'hidden from the runner list the picker reads');
  assert.deepEqual(h.hub.overview().hidden_projects.map((p) => `${p.runner}/${p.project}`), ['ct105/other']);
  assert.equal(h.store.projectSettings('ct105', 'other').manager_default, true, 'hiding keeps its settings');
  assert.deepEqual((await h.call('GET', '/api/v1/claude/archived')).json().projects.map((p) => p.project), ['other']);
  // The same name on another runner is a different project.
  assert.equal((await h.call('GET', '/api/v1/claude')).json().hidden_projects[0].runner, 'ct105');
  assert.equal((await h.call('POST', '/api/v1/claude/projects/nosuch/other/hide', {})).statusCode, 404);
  // Hiding is a view: a session can still start there.
  const s = await h.hub.start({ runner: 'ct105', project: 'other', text: 'still works', owner: 'devon' });
  assert.equal(s.project, 'other');

  assert.equal((await h.call('POST', '/api/v1/claude/projects/ct105/other/hide', { hidden: false })).statusCode, 200);
  assert.deepEqual(names(), ['proj', 'other']);
  assert.deepEqual((await h.call('GET', '/api/v1/claude/archived')).json().projects, []);
  h.close();
});

// --------------------------------------------------------------- delete ---
const count = (db, table, where = '1', ...args) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args).n;

test('delete: removes exactly the tree\'s own rows, keeps turn and rate-limit history (unlinked), leaves usage totals unchanged', async () => {
  const { hub, store, call, r, mgr, dir, close } = await withTree();
  const tree = [mgr.id, W1, SUBW, W2];
  const keep = await hub.start({ runner: 'ct105', project: 'proj', text: 'unrelated', owner: 'devon' });
  // History on every table keyed by session id, for the tree AND the unrelated session.
  for (const sid of [mgr.id, W1, keep.id]) {
    await r.ev(sid, { k: 'text', text: `hello from ${sid.slice(0, 4)}` });
    await r.ev(sid, { k: 'turn', subtype: 'success', usage: { input: 100, output: 50, cache_read: 10, cache_write: 5 }, models: ['opus'] });
    await r.ev(sid, { k: 'limit', info: { status: 'allowed' }, windows: { five_hour: { utilization: 0.2, resetsAt: Date.now() + 1e6 } } });
  }
  await r.ev(mgr.id, { k: 'ask', rid: 'rid-1', tool: 'Bash', input: {} });
  await r.ev(keep.id, { k: 'ask', rid: 'rid-2', tool: 'Bash', input: {} });
  for (const [fid, sid] of [[F1, mgr.id], [F2, keep.id]]) { const f = r.send({ type: 'file', sid, fid, name: 'a.txt', mime: 'text/plain', data: Buffer.from('x').toString('base64') }); await r.acked(f); }
  // The scanner's usage rows (what the Usage view totals): one per session's transcript.
  const scan = r.send({ type: 'scan', rows: [mgr.id, W1, keep.id].map((sid, i) => ({ id: `msg-${i}`, sid, ts: Date.now() - 1000, model: 'claude-opus-5-5', in: 100, out: 50, cr: 10, cw: 5, w1h: 5, w5m: 0, tools: [], cwd: '/srv/proj', ent: 'sdk-ts' })), sessions: [] });
  await r.acked(scan);
  const db = store.db;
  const inTree = `session_id IN (${tree.map(() => '?').join(', ')})`;
  const usageTotals = () => hub.use.overview({ days: 7, now: Date.now() }).totals;
  const turnSums = () => db.prepare('SELECT COUNT(*) AS n, SUM(input_tokens) AS i, SUM(output_tokens) AS o FROM claude_turns').get();

  // Only an archived top session can be deleted.
  assert.equal((await call('DELETE', `/api/v1/claude/sessions/${mgr.id}`)).statusCode, 409);
  assert.equal((await call('DELETE', `/api/v1/claude/sessions/${W1}`)).statusCode, 400);
  assert.equal(count(store.db, 'claude_sessions'), 5, 'a refused delete deletes nothing');

  await r.ev(mgr.id, { k: 'status', status: 'done' });
  assert.equal((await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {})).statusCode, 200);

  // Positive control: the rows to be deleted are really there, through the same queries.
  const before = {
    sessions: count(db, 'claude_sessions'), events: count(db, 'claude_events'), pending: count(db, 'claude_pending'), files: count(db, 'claude_files'),
    treeEvents: count(db, 'claude_events', inTree, ...tree), keepEvents: count(db, 'claude_events', 'session_id = ?', keep.id),
    turns: turnSums(), limits: count(db, 'claude_ratelimits'), treeLimits: count(db, 'claude_ratelimits', inTree, ...tree),
    usageRows: count(db, 'claude_usage'), usage: usageTotals(),
  };
  assert.equal(before.sessions, 5);
  assert.ok(before.treeEvents > 0 && before.keepEvents > 0);
  assert.equal(before.pending, 2);
  assert.equal(before.files, 2);
  assert.equal(before.turns.n, 3);
  assert.ok(before.treeLimits >= 2);
  assert.equal(before.usageRows, 3);
  assert.equal(before.usage.responses, 3);
  assert.ok(existsSync(join(dir, 'claude-files', F1)) && existsSync(join(dir, 'claude-files', F2)));

  const del = await call('DELETE', `/api/v1/claude/sessions/${mgr.id}`);
  assert.equal(del.statusCode, 200, del.body);
  const d = del.json();
  assert.equal(d.sessions, 4);
  assert.equal(d.events, before.treeEvents);
  assert.equal(d.pending, 1);
  assert.equal(d.files, 1);
  assert.equal(d.turns_unlinked, 2);

  // Exactly the tree's rows are gone.
  assert.equal(count(db, 'claude_sessions'), 1);
  assert.ok(store.get(keep.id));
  for (const id of tree) assert.equal(store.get(id), null);
  assert.equal(count(db, 'claude_events', inTree, ...tree), 0);
  assert.equal(count(db, 'claude_events'), before.events - before.treeEvents);
  assert.equal(count(db, 'claude_events', 'session_id = ?', keep.id), before.keepEvents, 'the unrelated log is untouched');
  assert.equal(count(db, 'claude_pending'), 1);
  assert.equal(count(db, 'claude_files'), 1);
  assert.ok(!existsSync(join(dir, 'claude-files', F1)), "casa's copy of the tree's attachment is gone");
  assert.ok(existsSync(join(dir, 'claude-files', F2)), 'the unrelated attachment stays');

  // History kept: same turns, same token sums, only unlinked.
  assert.deepEqual(turnSums(), before.turns);
  assert.equal(count(db, 'claude_turns', 'session_id = ?', DELETED_SID), 2);
  assert.equal(count(db, 'claude_turns', 'session_id = ?', keep.id), 1);
  assert.equal(count(db, 'claude_ratelimits'), before.limits);
  assert.equal(count(db, 'claude_ratelimits', inTree, ...tree), 0);
  // The Usage view: same rows, same totals, still attributed to casa.
  assert.equal(count(db, 'claude_usage'), before.usageRows);
  const after = usageTotals();
  assert.deepEqual(after, before.usage);
  assert.equal(hub.use.overview({ days: 7, now: Date.now() }).sources.find((s) => s.key === 'casa')?.responses, 3);

  // Tombstones keep the transcripts from reappearing as terminal sessions.
  assert.equal(count(db, 'claude_deleted'), 4);
  await call('GET', '/api/v1/claude/external?runner=ct105');
  const ext = r.reqs('external_list').at(-1);
  for (const id of tree) assert.ok(ext.args.owned.includes(id), `owned carries deleted ${id.slice(0, 8)}`);
  assert.ok(ext.args.owned.includes(keep.id));

  // Gone means gone: 404, and a late event from the runner is not resurrected into a row.
  assert.equal((await call('GET', `/api/v1/claude/sessions/${mgr.id}`)).statusCode, 404);
  await r.ev(mgr.id, { k: 'text', text: 'late' });
  assert.equal(store.get(mgr.id), null);
  assert.equal(count(db, 'claude_events', 'session_id = ?', mgr.id), 0);
  assert.deepEqual((await call('GET', '/api/v1/claude/archived')).json().sessions, []);
  close();
});

// ---------------------------------------------------------------- views ---
const views = async () => ({
  ...(await import('../web/assets/handoff-view.js')),
  ...(await import('../web/assets/claude-view.js')),
  ...(await import('../web/assets/team-view.js')),
});

test('views: Archive sits beside Hand off on a top session only; the home\'s Projects Edit offers Archive and Hide project', async () => {
  const { sessionHeadHtml, listHtml } = await views();
  const base = { id: 'aaaaaaaa-0000-4000-8000-000000000000', title: 'T', project: 'proj', runner: 'ct105', status: 'idle', mode: 'default', archived: 0, kind: 'session' };
  const { sessionSheetHtml } = await import('../web/assets/session-sheet.js');
  const sheet = (s) => sessionSheetHtml({ s, ov: { runners: [] }, online: true });
  assert.match(sheet(base), /data-handoff[\s\S]*data-archive="aaaaaaaa-0000-4000-8000-000000000000"/, 'Archive comes after Hand off, in the sheet');
  assert.doesNotMatch(sessionHeadHtml(base, { runners: [] }, true), /data-archive/, 'not in the header any more');
  assert.doesNotMatch(sheet({ ...base, parent_id: 'p' }), /data-archive/, 'a worker goes with its manager');
  assert.doesNotMatch(sheet({ ...base, archived: 1 }), /data-archive/, 'already archived: Archived brings it back');
  const ov = { runners: [{ id: 'ct105', online: true, projects: [] }], sessions: [{ ...base, role: 'manager', pending: 0 }, { id: W1, parent_id: base.id, root_id: base.id, team_state: 'working', title: 'w' }] };
  assert.doesNotMatch(listHtml(ov, {}, 1), /data-archive=|data-hide-project/, 'not until Edit');
  const edit = listHtml(ov, {}, 1, {}, { edit: true });
  assert.match(edit, /data-proj-edit aria-pressed="true">Done/);
  assert.match(edit, /data-archive="aaaaaaaa-0000-4000-8000-000000000000">Archive</);
  assert.match(edit, /data-hide-project="proj" data-hide-runner="ct105">Hide project</);
  assert.doesNotMatch(edit, /<button[^>]*data-sid[^>]*>(?:(?!<\/button>)[\s\S])*data-archive/, 'never nested inside the row\'s open button');
});

test('views: the Archived filter offers Unarchive and Delete for casa sessions, and Show again for hidden projects', async () => {
  const { archivedHtml } = await views();
  const html = archivedHtml({
    sessions: [{ id: W1, title: 'Lead', project: 'proj', last_activity: 1, members: 3 }, { id: W2, title: 'Moved', project: 'proj', last_activity: 1, moved_to: SUBW, moved_title: 'New' }],
    terminal: [], projects: [{ runner: 'ct105', project: 'old-proj', hidden_at: 1 }],
  });
  assert.match(html, new RegExp(`data-unarchive-sid="${W1}"`));
  assert.match(html, new RegExp(`data-delete-sid="${W1}"`));
  assert.match(html, /3 in its team/);
  assert.doesNotMatch(html, new RegExp(`data-unarchive-sid="${W2}"`), 'a handed-off session is history: no unarchive');
  assert.match(html, new RegExp(`data-delete-sid="${W2}"`));
  assert.match(html, /Hidden projects[\s\S]*data-unhide-project="old-proj" data-hide-runner="ct105"/);
  assert.equal(archivedHtml({ sessions: [], terminal: [], projects: [] }), '<p class="empty">Nothing archived.</p>');
});

test('views: the confirmations say how many workers stop, and that transcripts are not touched', async () => {
  const { archiveConfirm, deleteConfirm } = await views();
  const a = archiveConfirm({ title: 'Lead' }, { members: 3, workers: [{}, {}], live: true });
  assert.match(a.title, /Lead.*and its team/);
  assert.match(a.body, /3 sessions in its team/);
  assert.match(a.body, /2 working workers will be stopped and the manager will be closed/);
  assert.equal(a.yes, 'Stop and archive');
  const quiet = archiveConfirm({ title: 'Chat' }, { members: 0, workers: [], live: false });
  assert.doesNotMatch(quiet.body, /stopped|closed/);
  assert.equal(quiet.yes, 'Archive');
  const d = deleteConfirm({ title: 'Lead', members: 3 });
  assert.match(d.body, /transcripts on the machines are NOT touched/);
  assert.match(d.body, /usage history stays/);
  assert.match(d.title, /and its team/);
});

test('views: the new-session picker drops hidden projects (server-filtered) and offers Hide for the chosen one', async () => {
  const { newHtml } = await views();
  const ov = { runners: [{ id: 'ct105', online: true, account: 'personal', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], features: [] }], sessions: [], projects: [] };
  const html = newHtml(ov, {});
  assert.match(html, /data-hide-project="proj" data-hide-runner="ct105"/);
  assert.doesNotMatch(html, /other/);
});

// ------------------------------------------ retire1: stop_manager, no race ---
test('retire1: archiving a manager is ONE stop_manager (no stop_worker, no close, no wake guard); unarchive sends unretire', async () => {
  const { store, call, r, mgr, close } = await withTree({ features: ['team1', 'retire1'], onReq: (f) => (f.op === 'stop_manager' ? { retired: true, stopped: 2, closed: true } : { ok: true }) });
  const tree = [mgr.id, W1, SUBW, W2];
  const res = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual({ stopped: res.json().stopped, closed: res.json().closed, retired: res.json().retired, forced: res.json().forced }, { stopped: 2, closed: true, retired: true, forced: false });
  assert.deepEqual(r.reqs('stop_manager').map((f) => f.args.sid), [mgr.id]);
  assert.equal(r.reqs('stop_worker').length, 0);
  assert.equal(r.reqs('close').length, 0);
  assert.deepEqual(archivedFlags(store, tree), [1, 1, 1, 1]);
  // Even if an event like the old wake shows up, casa does not race to close it: the runner retired it.
  await r.ev(mgr.id, { k: 'status', status: 'running' });
  await new Promise((x) => setTimeout(x, 200));
  assert.equal(r.reqs('close').length, 0);

  const un = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, { archived: false });
  assert.equal(un.json().unretired, true);
  assert.deepEqual(r.reqs('unretire').map((f) => f.args.sid), [mgr.id]);
  assert.deepEqual(archivedFlags(store, tree), [0, 0, 0, 0]);
  close();
});

test('retire1: an idle manager is still retired; a refused stop_manager archives nothing; a refused unretire leaves a note', async () => {
  let fail = true;
  const { store, call, r, mgr, close } = await withTree({ features: ['team1', 'retire1'], onReq: (f) => (f.op === 'stop_manager' && fail ? new Error('git busy') : f.op === 'unretire' ? new Error('gone') : { retired: true, stopped: 0, closed: false }) });
  const tree = [mgr.id, W1, SUBW, W2];
  const bad = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(bad.statusCode, 422);
  assert.deepEqual(archivedFlags(store, tree), [0, 0, 0, 0]);

  // Nothing running at all: the manager is retired anyway, so no late report can wake it.
  for (const id of [W1, SUBW]) { await r.ev(id, { k: 'team', state: 'done' }); await r.ev(id, { k: 'status', status: 'done' }); }
  await r.ev(mgr.id, { k: 'status', status: 'done' });
  fail = false;
  const ok = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, {});
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().retired, true);
  assert.equal(ok.json().forced, false);
  assert.equal(r.reqs('stop_manager').length, 2);

  const un = await call('POST', `/api/v1/claude/sessions/${mgr.id}/archive`, { archived: false });
  assert.equal(un.statusCode, 200);
  assert.equal(un.json().unretired, false);
  assert.ok(store.events(mgr.id).some((x) => x.e.k === 'note' && /did not clear its retired mark/.test(String(x.e.text))));
  close();
});

test('retire1 only applies to a manager: a plain live session is still closed with close', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { features: ['team1', 'retire1'] });
  const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
  await r.ev(s.id, { k: 'status', status: 'idle' });
  const res = await h.call('POST', `/api/v1/claude/sessions/${s.id}/archive`, {});
  assert.equal(res.json().closed, true);
  assert.equal(r.reqs('close').length, 1);
  assert.equal(r.reqs('stop_manager').length, 0);
  h.close();
});

test('archive-old: only finished, quiet workers; never live, lost, a live team, a manager or a phone chat; dry run changes nothing', async () => {
  const { call, store, hub, r, mgr, close } = await withTree();
  await spawn(r, F1, { parent: W1, root: mgr.id, depth: 2 });          // merged, under the LIVE sub-manager W1
  await spawn(r, F2, { parent: mgr.id, root: mgr.id });                // lost
  const REC = '77777777-aaaa-4aaa-8aaa-777777777777';
  await spawn(r, REC, { parent: mgr.id, root: mgr.id });               // done, but recent
  await r.ev(F1, { k: 'team', state: 'merged' }); await r.ev(F1, { k: 'status', status: 'done' });
  await r.ev(F2, { k: 'team', state: 'lost' });
  await r.ev(REC, { k: 'team', state: 'done' }); await r.ev(REC, { k: 'status', status: 'done' });
  const chat = await hub.start({ runner: 'ct105', project: 'proj', text: 'chat', owner: 'devon' });
  const day = 86_400_000;
  const age = (id, days) => store.db.prepare('UPDATE claude_sessions SET last_activity = ? WHERE id = ?').run(Date.now() - days * day, id);
  for (const id of [W1, SUBW, W2, F1, F2, mgr.id, chat.id]) age(id, 9);
  age(REC, 1);
  assert.equal((await call('POST', '/api/v1/claude/archive-old', { days: 0 })).statusCode, 400);
  const dry = (await call('POST', '/api/v1/claude/archive-old', { days: 5, dry_run: true })).json();
  assert.equal(dry.count, 2); assert.equal(dry.ids, undefined); assert.equal(dry.runners.ct105, 2);
  assert.deepEqual(archivedFlags(store, [W2]), [0], 'a dry run changes nothing');
  const res = (await call('POST', '/api/v1/claude/archive-old', { days: 5, from: 'agent', as: 'tester' })).json();
  assert.deepEqual([...res.ids].sort(), [W2, F1].sort());
  // F1 (merged) is archived while its sub-manager W1, which still has a live team, is kept; F2 is lost; REC is recent; the manager and the chat are not workers.
  assert.deepEqual(archivedFlags(store, [W2, F1, F2, REC, W1, SUBW, mgr.id, chat.id]), [1, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal((await call('POST', '/api/v1/claude/archive-old', { days: 5, dry_run: true })).json().count, 0, 'idempotent');
  close();
});
