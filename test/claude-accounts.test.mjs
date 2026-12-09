/*
 * Several accounts on one machine — casa's half (runner/src/accounts.mjs is
 * the runner's): the CASA_CLAUDE_RUNNERS `+` form, hellos and frames checked
 * against the configured set, usage kept per ACCOUNT, workers recorded on
 * their own account, scanned rows counted against it, the worker-account
 * route, and the page's selector and worker chips.
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash, teamView } from '../dist/claude.js';
import { workerAccountHtml } from '../web/assets/claude-view.js';
import { machineCardHtml } from '../web/assets/machines-view.js';
import { acctChip, workerHeadHtml } from '../web/assets/team-view.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal+work:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-bbbb-4bbb-8bbb-111111111111';
const W2 = '22222222-bbbb-4bbb-8bbb-222222222222';
const R_PERSONAL = Date.UTC(2026, 11, 4, 10) / 1000;
const R_WORK = Date.UTC(2026, 11, 2, 12) / 1000;
const win = (u7, r7) => ({ five_hour: { utilization: 0.1, resetsAt: r7 - 86_400, status: 'allowed' }, seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });
// A current runner's summary: no default anywhere (runner/src/accounts.mjs summary()).
const summary = (o = {}) => ({
  mode: 'auto',
  accounts: [
    { name: 'personal', token: 'ok', token_state: 'ok', usage: null, checked: true, fault: null },
    { name: 'work', token: 'ok', token_state: 'ok', usage: { windows: win(0.3, R_WORK), at: Date.now() - 1000 }, checked: true, fault: null },
  ],
  ...o,
});
// A runner from before 2026-12-04: `default` at the top and on each account.
const oldSummary = (def = 'personal') => ({
  mode: 'auto', default: def,
  accounts: [
    { name: 'personal', default: def === 'personal', token: 'ok', usage: null, checked: true, fault: null },
    { name: 'work', default: def === 'work', token: 'has no usable token (ENOENT: no such file or directory)', usage: null, checked: false, fault: null },
  ],
});

async function setup(spec = ENTRY) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-acct-'));
  const store = new ClaudeStore(dir);
  const logs = [];
  const { entries } = parseRunners(spec);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: (m) => logs.push(m), signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  return { hub, store, logs, url: `ws://127.0.0.1:${wss.address().port}`, close: () => wss.close() };
}

async function fakeRunner(url, { accounts = summary(), features = ['team1', 'handoff1', 'accounts1'], onReq, account = 'personal' } = {}) {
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account, machine: 'HomeLab', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features, ...(accounts ? { accounts } : {}) }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  let n = 0;
  const send = (f) => { const fid = `f-${++n}-${Math.random()}`; ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  const acked = (fid) => until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid)));
  return { ws, got, send, acked };
}

test('CASA_CLAUDE_RUNNERS: id:a+b:hash still parses (order means nothing, no default); the single form is unchanged; bad lists are reported', () => {
  const h = secretHash(SECRET);
  const { entries, problems } = parseRunners(`ct105:work+personal:${h},workpc:work:${h}`);
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map((e) => [e.id, e.accounts]), [['ct105', ['work', 'personal']], ['workpc', ['work']]]);
  assert.ok(entries.every((e) => !('account' in e)), 'no default account on an entry');
  assert.match(parseRunners(`a:personal+personal:${h}`).problems[0], /listed twice/);
  assert.match(parseRunners(`a:personal+Work PC:${h}`).problems[0], /lowercase/);
});

test('hello: accounts within the configured set are accepted in any order; a stray account is refused; an old runner\'s default is ignored', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  assert.ok(r.got.some((f) => f.type === 'welcome' && f.features.includes('accounts1')));
  const rl = h.hub.runnerList()[0];
  assert.deepEqual(rl.accounts.map((a) => [a.name, a.token_state]), [['personal', 'ok'], ['work', 'ok']]);
  assert.ok(!('account' in rl) && rl.accounts.every((a) => !('default' in a)), 'no default on the runner row');
  assert.equal(rl.worker_account, 'auto');
  // work's reading rode the hello summary: casa has it at once.
  assert.equal(h.hub.usage.get('work').windows.seven_day.utilization, 0.3);
  r.ws.close();
  // casa keeps a live first instance and probes before letting a second one in;
  // a closed one is gone once casa has seen the close.
  await until(() => !h.hub.runners.get('ct105'));

  const stray = await fakeRunner(h.url, { accounts: summary({ accounts: [...summary().accounts, { name: 'other', default: false, token: 'ok', usage: null, checked: false, fault: null }] }) });
  const rej = stray.got.find((f) => f.type === 'reject');
  assert.ok(rej, 'refused');
  assert.match(rej.reason, /accounts casa does not allow for ct105: other.*ct105:personal\+work\+other/);
  // An OLD runner whose default is the SECOND configured account, naming it in its hello: accepted (order means nothing).
  const old = await fakeRunner(h.url, { account: 'work', accounts: oldSummary('work') });
  assert.ok(old.got.some((f) => f.type === 'welcome'), 'an old runner with any of its accounts as "default" is welcome');
  const rl2 = h.hub.runnerList()[0];
  assert.ok(rl2.accounts.every((a) => !('default' in a)));
  assert.equal(rl2.accounts.find((a) => a.name === 'work').token_state, 'missing', 'derived from an old runner\'s words: no token on this PC');
  // An old runner's usage frame naming no account is filed under the account its hello named.
  old.send({ type: 'usage', windows: win(0.66, R_WORK), at: Date.now() + 1000 });
  await until(() => h.hub.usage.get('work')?.windows.seven_day.utilization === 0.66);
  old.ws.close();
  await until(() => !h.hub.runners.get('ct105'));
  // A hello claiming an account casa does not have for this runner is still refused.
  const bad = await fakeRunner(h.url, { account: 'stranger' });
  assert.match(bad.got.find((f) => f.type === 'reject').reason, /hello claims account stranger, configured personal\+work/);
  h.close();
});

test('usage frames are kept per ACCOUNT; one for an account the runner is not configured for is ignored', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  // Two minutes on: casa keeps one burn-rate snapshot per account per minute.
  const at = Date.now() + 120_000;
  r.send({ type: 'usage', account: 'work', windows: win(0.42, R_WORK), at });
  r.send({ type: 'usage', account: 'personal', windows: win(0.84, R_PERSONAL), at });
  r.send({ type: 'usage', account: 'stranger', windows: win(0.01, R_WORK), at });
  r.send({ type: 'usage', windows: win(0.85, R_PERSONAL), at: at + 240_000 });   // an older runner names none: its hello's account
  await until(() => h.hub.usage.get('personal')?.windows.seven_day.utilization === 0.85);
  assert.equal(h.hub.usage.get('work').windows.seven_day.utilization, 0.42);
  assert.equal(h.hub.usage.get('stranger'), undefined);
  assert.ok(h.logs.some((l) => /account stranger, which it is not configured for/.test(l)));
  assert.equal(h.hub.usage.get('ct105'), undefined, 'nothing is keyed by runner id any more');
  // The burn-rate snapshots land under the right account.
  assert.equal(h.store.rateLimitSnaps('work', 0).at(-1).seven_day_util, 0.42);
  assert.equal(h.store.rateLimitSnaps('personal', 0).at(-1).seven_day_util, 0.85);
  // The overview gives each account its own windows.
  const ov = h.hub.overview();
  const accts = ov.runners[0].accounts;
  assert.equal(accts.find((a) => a.name === 'work').limits.seven_day.util, 0.42);
  assert.equal(accts.find((a) => a.name === 'personal').limits.seven_day.util, 0.85);
  // An accounts frame updates the summary (Devon pinned work on the runner).
  r.send({ type: 'accounts', ...summary({ mode: 'work' }) });
  await until(() => h.hub.runnerList()[0].worker_account === 'work');
  assert.equal(h.hub.runnerList()[0].routing, null, 'an older runner sends no routing: nothing shown');
  // The balanced router's view rides the summary: demand level and pace words, checked; junk dropped.
  r.send({ type: 'accounts', ...summary(), routing: { level: 'medium', accounts: [{ name: 'work', pace: 2.204, word: 'ahead', busy: 2 }, { name: 'personal', pace: 0.4, word: 'behind', busy: 0 }, { name: 'stranger', pace: 1, word: 'on pace' }, { name: 'work', pace: 1, word: 'fast' }] } });
  await until(() => h.hub.runnerList()[0].routing?.level === 'medium');
  assert.deepEqual(h.hub.runnerList()[0].routing.accounts, [{ name: 'work', pace: 2.2, word: 'ahead', busy: 2 }, { name: 'personal', pace: 0.4, word: 'behind', busy: 0 }]);
  // The pace on the overview comes from the displayed 7-day reading, never the runner's snapshot (2.2). These
  // readings' resets (R_WORK, 2026-12-02) have passed, so there is no pace at all rather than a stale one.
  assert.equal(h.hub.overview().accounts.find((a) => a.name === 'work').pace, null);
  r.ws.close(); h.close();
});

test('a worker spawned on another account is recorded on it, with the reason; its scanned rows count against it', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  const reason = 'work: 61% projected at Fri reset vs personal 88%';
  const sp = (sid, extra) => r.send({ type: 'spawn', sid, parent: mgr.id, root: mgr.id, depth: 1, role: 'worker', project: 'proj', cwd: '/wt/x', title: 't', task: 'do', model: 'haiku', scope: ['src'], branch: 'b', worktree: '/wt/x', budget: { minutes: 90, units: 4e6 }, ts: Date.now(), ...extra });
  await r.acked(sp(W1, { account: 'work', account_reason: reason }));
  const w = h.store.get(W1);
  assert.equal(w.account, 'work');
  assert.equal(w.account_reason, reason);
  assert.equal(h.store.get(mgr.id).account, 'personal', 'a runner without account events (no retire1): the account its hello named');
  const tv = teamView(h.hub, h.store.get(mgr.id));
  const m = tv.members.find((x) => x.id === W1);
  assert.deepEqual([m.account, m.account_reason], ['work', reason]);
  // A worker on an account casa does not allow for this runner is refused.
  await r.acked(sp(W2, { account: 'stranger' }));
  assert.equal(h.store.get(W2), null);
  assert.ok(h.logs.some((l) => /account stranger is not one ct105 is configured for/.test(l)));
  // Scanned usage: the worker's rows are work's, the manager's personal's.
  const fid = r.send({ type: 'scan', v: 1, account: 'personal', rows: [
    { id: 'msg-w1', sid: W1, ts: Date.now(), model: 'claude-haiku', in: 10, out: 5, cr: 100, cw: 10 },
    { id: 'msg-m1', sid: mgr.id, ts: Date.now(), model: 'claude-opus', in: 10, out: 5, cr: 100, cw: 10 },
    { id: 'msg-t1', sid: 'terminal-session-not-casa', ts: Date.now(), model: 'claude-opus', in: 1, out: 1, cr: 1, cw: 1 },
  ], sessions: [], stats: { files: 1 } });
  await r.acked(fid);
  const acct = (id) => h.store.db.prepare('SELECT account FROM claude_usage WHERE msg_id = ?').get(id).account;
  assert.deepEqual([acct('msg-w1'), acct('msg-m1'), acct('msg-t1')], ['work', 'personal', 'personal']);
  r.ws.close(); h.close();
});

test('worker-account: sent to the runner, its answer checked and kept; refused for an unknown account or an old runner', async () => {
  const h = await setup();
  const asked = [];
  const r = await fakeRunner(h.url, { onReq: (f) => { asked.push(f); return f.op === 'worker_account' ? summary({ mode: f.args.mode }) : { ok: true }; } });
  const s = await h.hub.setWorkerAccount('ct105', 'work');
  assert.equal(s.mode, 'work');
  assert.deepEqual(asked.map((f) => [f.op, f.args.mode]), [['worker_account', 'work']]);
  assert.equal(h.hub.runnerList()[0].worker_account, 'work');
  await assert.rejects(h.hub.setWorkerAccount('ct105', 'stranger'), /unknown account stranger/);
  r.ws.close();
  await until(() => !h.hub.runnerList()[0].online);
  await assert.rejects(h.hub.setWorkerAccount('ct105', 'auto'), /offline/);
  const old = await fakeRunner(h.url, { accounts: null, features: ['team1', 'handoff1'] });
  await assert.rejects(h.hub.setWorkerAccount('ct105', 'auto'), /predates several accounts/);
  old.ws.close();
  h.close();
});

// ------------------------------------------------------------------ page ---

const NOW = Date.now();
const runner = (o = {}) => ({
  id: 'ct105', machine: 'HomeLab', online: true, features: ['team1', 'handoff1', 'accounts1'], projects: [{ name: 'proj', path: '/p' }],
  worker_account: 'auto', limits: null,
  accounts: [
    { name: 'personal', token: 'ok', token_state: 'ok', checked: true, fault: null, usage: null, limits: { five_hour: { util: 0.1, resets: R_PERSONAL - 86_400, as_of: NOW }, seven_day: { util: 0.84, resets: R_PERSONAL, as_of: NOW } } },
    { name: 'work', token: 'has no token on this PC', token_state: 'missing', checked: false, fault: null, usage: null, limits: null },
  ],
  ...o,
});

test('page: the Usage page\'s machine card has the Auto/Personal/Work choice; one account looks as before', () => {
  const r = runner();
  const card = machineCardHtml(r, { runners: [r] }, {}, NOW);
  assert.match(card, /New sessions/);
  assert.match(card, /runs on the account whose unused week must be used fastest before its own reset \(use it or lose it\); the other is conserved\. Work is favoured while its short-term window is nearly empty, and neither is used past its ceilings\. There is no default/);
  for (const o of ['auto', 'personal', 'work']) assert.match(card, new RegExp(`data-wacct="${o}"`));
  assert.match(card, /data-wacct="auto"[^>]*aria-pressed="true"/);
  assert.match(card, /Personal · Work <s>no token on this PC<\/s>/);
  assert.doesNotMatch(card, /manager|default<\/s>/);
  assert.doesNotMatch(card, /5-hour|7-day|5h|7d/, 'windows live on the account cards, not the machine');
  // Offline or an old runner: the buttons are there but disabled.
  assert.match(workerAccountHtml(runner({ online: false })), /disabled/);
  // One account: no selector, the plain Account row.
  const one = runner({ accounts: [runner().accounts[0]], limits: runner().accounts[0].limits });
  const c1 = machineCardHtml(one, { runners: [one] }, {}, NOW);
  assert.doesNotMatch(c1, /data-wacct|New sessions/);
  assert.match(c1, /<dt>Account<\/dt><dd>Personal<\/dd>/);
});

test('page: a worker chosen onto an account shows it and why; a one-account worker shows nothing new', () => {
  assert.equal(acctChip({ account: 'personal', account_reason: null }), '');
  assert.match(acctChip({ account: 'work', account_reason: 'work: 61% projected' }), /class="cacct">work</);
  const head = workerHeadHtml({ id: W1, parent_id: 'm', role: 'worker', model: 'haiku', account: 'work', account_reason: 'work: 61% projected at Fri reset vs personal 88%', team_state: 'working', scope: '["src"]' }, { root: { id: 'm', title: 'Casa' }, members: [] });
  assert.match(head, /class="cacct">work</);
  assert.match(head, /Account: work: 61% projected at Fri reset vs personal 88%/);
});

// ------------------------------------- the account a session ACTUALLY runs on ---
test('a session moved to another account: the runner\'s account event moves the row, says so, and readings and turns follow it', async () => {
  // The manager ran on personal; this resume runs on work (personal at its limit).
  const h = await setup(`ct105:work+personal:${secretHash(SECRET)}`);
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: { resumed: true } }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'work', machine: 'HomeLab', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features: ['team1', 'handoff1', 'accounts1', 'retire1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  let n = 0;
  const ev = async (sid, e) => { const id = `a-${++n}-${Math.random()}`; ws.send(JSON.stringify({ type: 'ev', id, sid, ts: Date.now(), e })); await until(() => got.some((f) => f.type === 'ack' && f.ids.includes(id))); };

  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  h.store.update(row.id, { account: 'personal' }); // it ran on personal before
  await ev(row.id, { k: 'status', status: 'done' });
  await h.hub.send(h.store.get(row.id), { text: 'carry on', by: 'devon' });
  assert.ok(got.some((f) => f.type === 'req' && f.op === 'send'));

  // An older runner's account event (no name) changes nothing.
  await ev(row.id, { k: 'account', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' });
  assert.equal(h.store.get(row.id).account, 'personal');

  // The resume ran on work: the row follows, with a visible note.
  await ev(row.id, { k: 'account', name: 'work', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' });
  assert.equal(h.store.get(row.id).account, 'work');
  const notes = h.store.events(row.id).filter((x) => x.e.k === 'note').map((x) => String(x.e.text));
  assert.ok(notes.some((t) => /Now running on work \(this session was on personal\)/.test(t)), notes.join(' | '));

  // Its readings and turns are filed under work, never the stale personal.
  const windows = win(0.42, R_WORK);
  await ev(row.id, { k: 'limit', info: { status: 'allowed' }, windows });
  await ev(row.id, { k: 'turn', subtype: 'success', usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, models: ['claude-test'] });
  const rl = h.store.db.prepare('SELECT account FROM claude_ratelimits WHERE session_id = ?').all(row.id).map((x) => x.account);
  assert.deepEqual(rl, ['work']);
  const turns = h.store.db.prepare('SELECT account FROM claude_turns WHERE session_id = ?').all(row.id).map((x) => x.account);
  assert.deepEqual(turns, ['work']);
  assert.equal(h.hub.usage.get('work').windows.seven_day.utilization, 0.42);
  assert.equal(h.hub.usage.get('personal'), undefined, 'personal got none of work\'s readings');

  // The same account again: no second note.
  await ev(row.id, { k: 'account', name: 'work', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' });
  assert.equal(h.store.events(row.id).filter((x) => x.e.k === 'note' && /Now running on/.test(String(x.e.text))).length, 1);

  // An account casa does not allow this runner: the row is not moved, and nothing is filed under any account.
  await ev(row.id, { k: 'account', name: 'stranger', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' });
  assert.equal(h.store.get(row.id).account, 'work');
  assert.ok(h.store.events(row.id).some((x) => x.e.k === 'note' && x.e.level === 'error' && /stranger/.test(String(x.e.text))));
  await ev(row.id, { k: 'limit', info: { status: 'allowed' }, windows: win(0.9, R_WORK) });
  await ev(row.id, { k: 'turn', subtype: 'success', usage: { input: 1, output: 1 } });
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM claude_ratelimits WHERE session_id = ?').get(row.id).n, 1);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM claude_turns WHERE session_id = ?').get(row.id).n, 1);
  // A valid account event clears it again.
  await ev(row.id, { k: 'account', name: 'personal', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' });
  assert.equal(h.store.get(row.id).account, 'personal');
  await ev(row.id, { k: 'turn', subtype: 'success', usage: { input: 1, output: 1 } });
  assert.deepEqual(h.store.db.prepare('SELECT account FROM claude_turns WHERE session_id = ? ORDER BY id').all(row.id).map((x) => x.account), ['work', 'personal']);
  ws.terminate();
  h.close();
});

test('no default: a new session\'s row has no account until the runner says which one it picked, and why; no "was on" note for that', async () => {
  const h = await setup(`ct105:work+personal:${secretHash(SECRET)}`);
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: {} }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'work', machine: 'HomeLab', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features: ['team1', 'handoff1', 'accounts1', 'retire1'], accounts: summary() }));
  await until(() => got.some((f) => f.type === 'welcome'));
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
  assert.equal(h.store.get(row.id).account, '', 'not the first configured account: nothing picked yet');
  const id = `a-${Math.random()}`;
  const reason = 'personal: most room left, 70% of its week left (resets Fri 04:00) vs work at 98% of its week';
  ws.send(JSON.stringify({ type: 'ev', id, sid: row.id, ts: Date.now(), e: { k: 'account', name: 'personal', reason, tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' } }));
  await until(() => got.some((f) => f.type === 'ack' && f.ids.includes(id)));
  const r2 = h.store.get(row.id);
  assert.equal(r2.account, 'personal');
  assert.equal(r2.account_reason, reason);
  assert.ok(!h.store.events(row.id).some((x) => x.e.k === 'note' && /Now running on/.test(String(x.e.text))), 'a first pick is not a move');
  ws.terminate();
  h.close();
});
