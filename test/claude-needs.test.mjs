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
import { setProjectLead } from '../dist/claude-groups.js';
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
const TURN = { k: 'turn', subtype: 'success', usage: { input: 1, output: 1 } };
const tick = () => new Promise((r) => setTimeout(r, 3));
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
  // Seeing a worker marks its manager seen as well (a new turn finished first: real news).
  await h.ev(m.id, TURN);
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

test('request_more_workers: the manager\'s ask is a Needs-you question card with a button per size and duration, and Deny', () => {
  const row = { id: 's', runner: 'ct105', machine: 'HomeLab', project: 'casa', title: 'casa' };
  const question = 'casa: let this manager run up to 15 workers at once for a while? (10 without asking) Why: ten independent ports';
  const options = [
    ...[15, 20].flatMap((k) => [4, 24].map((x) => ({ label: `Approve ${k} for ${x} h`, description: `Up to ${k} active workers in casa for ${x} hours, then back to 10` }))),
    { label: 'Deny', description: 'Stay at 10' },
  ];
  const n = pendingNeed(row, { rid: 'r1', tool: 'AskUserQuestion', input: { questions: [{ question, header: 'More workers', multiSelect: false, options }] } }, 1);
  assert.equal(n.kind, 'question');
  assert.match(n.headline, /^casa: let this manager run up to 15 workers at once for a while\?/);
  assert.equal(n.body, 'Approve 15 for 4 h · Approve 15 for 24 h · Approve 20 for 4 h · Approve 20 for 24 h · Deny');
  assert.equal(n.ask.input.questions[0].question, question, 'the reason reaches Devon whole');
  assert.deepEqual(n.ask.input.questions[0].options.map((o) => o.label), ['Approve 15 for 4 h', 'Approve 15 for 24 h', 'Approve 20 for 4 h', 'Approve 20 for 24 h', 'Deny']);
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

test('migration: attention_at is seeded from real news only (turn, fault, error), not housekeeping', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-needs-mig2-'));
  const s0 = new ClaudeStore(dir);
  const row = (id, extra = {}) => ({ id, runner: 'ct105', account: 'personal', machine: 'm', project: 'proj', cwd: '/x', title: id, status: 'done', mode: 'default', model: null, owner: 'devon',
    created_at: 1, last_activity: 900, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0, moved_to: null, account_reason: null, ...extra });
  s0.create(row('a', { role: 'manager' }));
  s0.create(row('b'));
  s0.append('a', null, 100, { k: 'turn', subtype: 'success' });
  s0.append('a', null, 900, { k: 'note', text: 'Closed after being idle; send a message to resume' });
  s0.append('a', null, 900, { k: 'status', status: 'done' });
  s0.append('b', null, 300, { k: 'status', status: 'error' });
  s0.append('b', null, 800, { k: 'init' });
  s0.db.close();
  const db = new Database(join(dir, 'casa.db'));
  db.exec('ALTER TABLE claude_sessions DROP COLUMN attention_at');
  db.close();
  const s = new ClaudeStore(dir);
  assert.equal(s.get('a').attention_at, 100);
  assert.equal(s.get('b').attention_at, 300);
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
  assert.equal(needs[0].body, '1 worker: 1 lost (needs resume)');
});

/*
 * Regressions: a card Devon has read must stay dismissed until there is NEW
 * news (a turn finishing, a fault, an error, the team newly finishing).
 * Before, the cards compared seen_at with last_activity, which every event
 * bumps; on the live box (2026-12-04) the runner's idle close ("Closed after
 * being idle" + status done, ~20 min after the last turn; 133 on managers in
 * three days) put "Team finished" back on Perception after Devon had read it.
 */
async function finishedTeamSeen(h) {
  const m = await mgr(h);
  await h.spawn(W1, m.id, m.id);
  await h.ev(W1, { k: 'team', state: 'working' });
  await h.ev(W1, { k: 'team', state: 'done' });
  await h.ev(m.id, TURN);
  await h.ev(m.id, { k: 'status', status: 'idle' });
  assert.equal(h.hub.overview().needs[0]?.kind, 'team');
  await tick();
  h.store.markSeen(m.id);
  assert.deepEqual(h.hub.overview().needs, []);
  await tick();
  return m;
}

test('seen stays seen: the runner closing an idle manager is not news', async () => {
  const h = await setup();
  const m = await finishedTeamSeen(h);
  await h.ev(m.id, { k: 'note', text: 'Closed after being idle; send a message to resume' });
  await h.ev(m.id, { k: 'status', status: 'done' });
  assert.deepEqual(h.hub.overview().needs, []);
});

test('seen stays seen: a reconcile after a runner restart (idle -> done) is not news', async () => {
  const h = await setup();
  const m = await finishedTeamSeen(h);
  h.hub.reconcile('ct105', []); // the runner came back without it
  assert.equal(h.store.get(m.id).status, 'done');
  assert.ok(h.store.get(m.id).last_activity > h.store.get(m.id).seen_at, 'last_activity did move');
  assert.deepEqual(h.hub.overview().needs, []);
});

test('seen stays seen: a resume\'s housekeeping (status, init, account, mode, limit, notes, autoresume) is not news', async () => {
  const h = await setup();
  const m = await finishedTeamSeen(h);
  for (const e of [{ k: 'status', status: 'running' }, { k: 'init', model: 'opus', mode: 'default' }, { k: 'account', apiKeySource: 'none' },
    { k: 'mode', mode: 'acceptEdits' }, { k: 'limit', info: { status: 'allowed' } }, { k: 'note', level: 'warn', text: 'Queued: delivers when HomeLab reconnects' },
    { k: 'autoresume', state: 'off' }, { k: 'status', status: 'idle' }, { k: 'status', status: 'done' }]) await h.ev(m.id, e);
  assert.deepEqual(h.hub.overview().needs, []);
});

test('seen stays seen: a finished worker re-marked or backfilled is not news', async () => {
  const h = await setup();
  const m = await finishedTeamSeen(h);
  await h.ev(W1, { k: 'team', state: 'done' });  // re-marked
  await h.ev(W1, { k: 'status', status: 'lost' });  // its finished session then reconciled away
  h.hub.backfillLostWorkers();
  assert.deepEqual(h.hub.overview().needs, []);
});

test('new news after seen brings the card back: a new turn, a new fault, a new error', async () => {
  const h = await setup();
  const m = await finishedTeamSeen(h);
  await h.ev(m.id, TURN);
  assert.equal(h.hub.overview().needs[0]?.kind, 'team', 'a new turn finished');
  await tick(); h.store.markSeen(m.id); await tick();
  assert.deepEqual(h.hub.overview().needs, []);
  await h.ev(m.id, { k: 'fault', code: 'billing_guard', detail: 'x' });
  assert.equal(h.hub.overview().needs[0]?.kind, 'fault');
  await tick(); h.store.markSeen(m.id); await tick();
  assert.deepEqual(h.hub.overview().needs, []);
  await h.ev(m.id, { k: 'note', text: 'more housekeeping' });
  assert.deepEqual(h.hub.overview().needs, [], 'a note on a faulted session is not a new fault');
  await h.ev(m.id, { k: 'status', status: 'error', detail: 'boom' });
  assert.equal(h.hub.overview().needs[0]?.kind, 'fault', 'a new error');
});

test('a team that newly finishes again (a worker came back and stopped) is news; seen on a worker clears it', async () => {
  const h = await setup();
  const m = await finishedTeamSeen(h);
  await h.ev(W1, { k: 'team', state: 'working' });
  assert.deepEqual(h.hub.overview().needs, [], 'working again');
  await h.ev(W1, { k: 'status', status: 'lost' });
  assert.equal(h.hub.overview().needs[0]?.kind, 'team', 'its team just finished again');
  await tick(); h.store.markSeen(W1); await tick();
  assert.deepEqual(h.hub.overview().needs, []);
});

test('seen_at and attention_at are casa\'s clock, not the runner\'s event ts', async () => {
  const h = await setup();
  const m = await mgr(h);
  const handlers = {};
  h.hub.attachPhone({ readyState: 1, on: (ev, fn) => { handlers[ev] = fn; }, send: () => {} }, { user: 'devon', role: 'admin' });
  await tick();
  handlers.message(JSON.stringify({ type: 'focus', sid: m.id, visible: true }));
  // A runner whose clock is an hour ahead finishes a turn while Devon reads.
  const ahead = Date.now() + 3_600_000;
  h.store.update(m.id, {}); // no-op
  h.hub.ingest(h.store.get(m.id), null, ahead, TURN);
  const r = h.store.get(m.id);
  assert.ok(r.seen_at <= Date.now() && r.attention_at <= Date.now(), 'stamped with casa\'s clock');
  assert.ok(r.seen_at >= r.attention_at);
  handlers.message(JSON.stringify({ type: 'focus', sid: null, visible: true }));
  await tick();
  // The next real turn, from the same fast-clock runner, still reads as new news.
  h.hub.ingest(h.store.get(m.id), null, ahead - 1_800_000, TURN);
  assert.ok(h.store.get(m.id).attention_at > h.store.get(m.id).seen_at);
});

test('a sub-manager project is tagged with its stored lead; its finished team carries counts', async () => {
  const h = await setup();
  const lead = await mgr(h, 'proj');
  const sub = await mgr(h, 'other');
  setProjectLead(h.store.db, 'ct105', 'other', 'proj', 'test');
  await h.spawn(W1, sub.id, sub.id);
  await h.ev(W1, { k: 'team', state: 'done' });
  await h.ev(W1, { k: 'status', status: 'done' });
  await h.ev(sub.id, { k: 'status', status: 'idle' });
  const n = h.hub.overview().needs.find((x) => x.sid === sub.id);
  assert.equal(n.kind, 'team');
  assert.equal(n.lead, 'proj');
  assert.equal(n.lead_sid, lead.id);
  assert.equal(n.crew.total, 1);
  assert.equal(n.crew.done, 1);
});
