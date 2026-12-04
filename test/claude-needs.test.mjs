/*
 * "Needs you" data (src/claude-needs.ts): pending questions, plans and
 * approvals with their real text; faults and finished teams until seen;
 * seen_at stamped on focus; workers, archived sessions and hidden projects
 * never listed; the migration. Synthetic data only; a fake runner over a real
 * WebSocket (same harness as claude-archive.test.mjs).
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { needsView, pendingNeed } from '../dist/claude-needs.js';
import { setProjectHidden } from '../dist/claude-archive.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-needs-'));
  const store = new ClaudeStore(dir);
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => { const f = JSON.parse(String(b)); got.push(f); if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: { ok: true } })); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }, { name: 'other', path: '/srv/other' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  let n = 0;
  const ev = async (sid, e) => { const fid = `f-${++n}`; ws.send(JSON.stringify({ id: fid, type: 'ev', sid, ts: Date.now(), e })); await until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid))); };
  const spawn = async (sid, parent, root) => { const fid = `s-${++n}`; ws.send(JSON.stringify({ id: fid, type: 'spawn', sid, parent, root, depth: 1, role: 'worker', project: 'proj', cwd: '/wt/x', title: 'w', task: 't', model: 'haiku', scope: [], ts: Date.now() })); await until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid))); };
  return { hub, store, ev, spawn };
}
const mgr = (h, project = 'proj') => h.hub.start({ runner: 'ct105', project, text: 'lead', owner: 'devon', manager: true });
const Q = { k: 'ask', rid: 'r1', tool: 'AskUserQuestion', input: { questions: [{ question: 'Draft the brief now?', header: 'Brief', options: [{ label: 'Yes', description: 'go' }, { label: 'Wait' }] }] } };

test('a pending question carries its real text and options, and answers by rid', async () => {
  const h = await setup();
  const m = await mgr(h);
  await h.ev(m.id, Q);
  const needs = h.hub.overview().needs;
  assert.equal(needs.length, 1);
  const n = needs[0];
  assert.equal(n.kind, 'question');
  assert.equal(n.sid, m.id);
  assert.equal(n.rid, 'r1');
  assert.equal(n.headline, 'Draft the brief now?');
  assert.equal(n.body, 'Yes · Wait');
  assert.equal(n.ask.input.questions[0].options[0].label, 'Yes');
  assert.equal(n.project, 'proj');
  // Answered: gone.
  await h.ev(m.id, { k: 'answered', rid: 'r1', behavior: 'allow' });
  assert.deepEqual(h.hub.overview().needs, []);
});

test('plans and tool approvals are cards too; answerable ones come before faults and teams', async () => {
  const h = await setup();
  const a = await mgr(h, 'proj');
  const b = await mgr(h, 'other');
  await h.ev(a.id, { k: 'ask', rid: 'p1', tool: 'ExitPlanMode', input: { plan: '# Ship the thing\n\n1. build it\n2. test it' } });
  await h.ev(b.id, { k: 'ask', rid: 'b1', tool: 'Bash', input: { command: 'npm run deploy', description: 'deploy' } });
  const needs = h.hub.overview().needs;
  const plan = needs.find((x) => x.kind === 'plan');
  const appr = needs.find((x) => x.kind === 'approval');
  assert.equal(plan.headline, 'Ship the thing');
  assert.match(plan.body, /build it/);
  assert.equal(plan.ask.input.plan.startsWith('# Ship'), true);
  assert.equal(appr.headline, 'Wants to use Bash');
  assert.equal(appr.body, 'npm run deploy');
});

test('a fault shows until the session is focused; focus stamps seen_at and clears it', async () => {
  const h = await setup();
  const m = await mgr(h);
  await h.ev(m.id, { k: 'fault', code: 'billing_guard', detail: 'api key in use' });
  let needs = h.hub.overview().needs;
  assert.equal(needs[0].kind, 'fault');
  assert.match(needs[0].body, /billing_guard/);
  // Focus over a phone socket.
  const sent = [];
  const handlers = {};
  h.hub.attachPhone({ readyState: 1, on: (ev, fn) => { handlers[ev] = fn; }, send: (s) => sent.push(JSON.parse(s)) }, { user: 'devon', role: 'admin' });
  await new Promise((r) => setTimeout(r, 3));
  handlers.message(JSON.stringify({ type: 'focus', sid: m.id, visible: true }));
  assert.ok(h.store.get(m.id).seen_at > 0);
  assert.deepEqual(h.hub.overview().needs, []);
  assert.deepEqual(sent.at(-1).needs, [], 'the phone is sent the emptied overview');
  // An event while he is looking at it stays seen.
  await h.ev(m.id, { k: 'status', status: 'error' });
  assert.deepEqual(h.hub.overview().needs, []);
  // Not while the page is hidden.
  handlers.message(JSON.stringify({ type: 'focus', sid: m.id, visible: false }));
  await h.ev(m.id, { k: 'fault', code: 'x', detail: 'again' });
  assert.equal(h.hub.overview().needs.length, 1);
});

test('a team that finished is a card until seen; running workers, workers and archived managers are not', async () => {
  const h = await setup();
  const m = await mgr(h);
  await h.spawn(W1, m.id, m.id);
  await h.ev(W1, { k: 'team', state: 'working' });
  await h.ev(m.id, { k: 'status', status: 'idle' });
  assert.deepEqual(h.hub.overview().needs, [], 'a worker still runs');
  await h.ev(W1, { k: 'team', state: 'done' });
  await h.ev(W1, { k: 'status', status: 'done' });
  await h.ev(m.id, { k: 'status', status: 'idle' });
  let needs = h.hub.overview().needs;
  assert.equal(needs.length, 1);
  assert.equal(needs[0].kind, 'team');
  assert.equal(needs[0].body, '1 worker: 1 done');
  assert.ok(!needs.some((x) => x.sid === W1));
  h.store.markSeen(m.id, Date.now());
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.hub.overview().needs, []);
  // Seeing a worker marks its manager seen as well.
  await h.ev(m.id, { k: 'status', status: 'idle' });
  assert.equal(h.hub.overview().needs.length, 1);
  assert.equal(h.store.markSeen(W1, Date.now()), true);
  assert.deepEqual(h.hub.overview().needs, []);
  // Archived: never listed, even with a pending ask.
  await h.ev(m.id, Q);
  h.store.update(m.id, { archived: 1 });
  assert.deepEqual(h.hub.overview().needs, []);
});

test('old unseen cards go stale; hidden projects are left out', async () => {
  const h = await setup();
  const m = await mgr(h);
  await h.ev(m.id, { k: 'fault', code: 'x', detail: 'old' });
  assert.equal(needsView(h.store.db, Date.now() + 25 * 3_600_000).length, 0);
  await h.ev(m.id, Q);
  assert.equal(h.hub.overview().needs.length, 2);
  setProjectHidden(h.store.db, 'ct105', 'proj', true, 'devon');
  assert.deepEqual(h.hub.overview().needs, []);
});

test('pendingNeed copes with a malformed ask', () => {
  const row = { id: 's', runner: 'r', machine: 'm', project: 'p', title: 't' };
  assert.equal(pendingNeed(row, {}, 1), null);
  const n = pendingNeed(row, { rid: 'x', tool: 'AskUserQuestion', input: {} }, 1);
  assert.equal(n.headline, 'Claude has a question');
  assert.deepEqual(n.ask.input.questions, []);
});

test('migration: an old claude_sessions gains seen_at and keeps its rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-needs-mig-'));
  new ClaudeStore(dir).db.close();
  const db = new Database(join(dir, 'casa.db'));
  db.exec('ALTER TABLE claude_sessions DROP COLUMN seen_at');
  db.close();
  const s = new ClaudeStore(dir);
  assert.ok(s.db.prepare('PRAGMA table_info(claude_sessions)').all().some((c) => c.name === 'seen_at'));
  new ClaudeStore(dir); // reopening is a no-op
});

test('a lost worker does not block "Team finished" and the reason is visible', async () => {
  const h = await setup();
  const m = await mgr(h);
  await h.spawn(W1, m.id, m.id);
  await h.ev(W1, { k: 'team', state: 'working' });
  await h.ev(m.id, { k: 'status', status: 'idle' });
  assert.deepEqual(h.hub.overview().needs, [], 'a worker still runs');
  await h.ev(W1, { k: 'status', status: 'lost', detail: 'the runner restarted while this was running' });
  await h.ev(m.id, { k: 'status', status: 'idle' });
  const needs = h.hub.overview().needs;
  assert.equal(needs.length, 1);
  assert.equal(needs[0].kind, 'team');
  assert.equal(needs[0].body, '1 worker: 1 stopped (session ended)');
});
