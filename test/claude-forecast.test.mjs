/*
 * The one usage warning (src/claude-forecast.ts): it is about ALL accounts together, worked out by casa
 * from every runner's readings, and pushed once however many runners there are. Synthetic data only.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { burned, capacityForecast, untilWords, walk, HOLD_MS, PUSH_GAP_MS } from '../dist/claude-forecast.js';
import { machineCardHtml } from '../web/assets/machines-view.js';

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const W = { work: 1, stavro: 2, personal: 2 };
const s = (ms) => ms / 1000;

const cap = (name, left, resetH, o = {}) => ({ name, allowance: W[name], left, resets: NOW + resetH * H, windowed: name === 'work', rate: 0, ...o });
const machine = (o = {}) => ({ online: true, token_state: 'ok', token: 'ok', fault: null, runner_fault: null, limit: null, ...o });
/** An account as accountsView() gives it. */
const acct = (name, util, resetH, o = {}) => ({
  name, as_of: NOW - 60_000, machines: [machine()],
  limits: { five_hour: name === 'work' ? { util: 0.1, resets: s(NOW + 3 * H) } : { absent: true }, seven_day: { util, resets: s(NOW + resetH * H) } }, ...o,
});
/** Stored readings: `perH` of its week burned per hour over the last 72 h, ending at `util`. */
const history = (rows) => (name) => {
  const [util, perH, resetH] = rows[name] ?? [];
  if (util == null) return [];
  return Array.from({ length: 37 }, (_, i) => ({ ts: NOW - (72 - 2 * i) * H, seven_day_util: util - perH * (72 - 2 * i), seven_day_resets: s(NOW + resetH * H) }));
};
const fc = (accounts, rows = {}) => capacityForecast(accounts, history(rows), W, NOW);

// ------------------------------------------------------------------ the sum ---

test('walk: one or two full accounts are no warning while another has room; all full is', () => {
  assert.equal(walk([cap('work', 0, 50), cap('stavro', 0.5, 90)], NOW).warn, false);
  assert.equal(walk([cap('work', 0, 50), cap('stavro', 0, 90), cap('personal', 0.5, 100)], NOW).warn, false);
  const w = walk([cap('work', 0, 50), cap('stavro', 0, 90)], NOW);
  assert.deepEqual([w.warn, w.why, w.relief], [true, 'now', { name: 'work', at: NOW + 50 * H }]);
  assert.equal(walk([], NOW).warn, false);
});

test('walk: demand that outruns everything before the next reset warns, with the hour; a reset in time does not', () => {
  // 0.2 work-weeks left in all, 0.02 burned per hour: dry in 10 h.
  const dry = walk([cap('stavro', 0.1, 60, { rate: 0.02 }), cap('personal', 0, 65)], NOW);
  assert.equal(dry.why, 'demand');
  assert.ok(Math.abs(dry.at - (NOW + 10 * H)) <= H);
  assert.equal(dry.relief.name, 'stavro');
  assert.equal(walk([cap('stavro', 0.1, 8, { rate: 0.02 }), cap('personal', 0, 65)], NOW).warn, false);
  // Short for less than SHORT_H: a blip.
  assert.equal(walk([cap('stavro', 0.1, 13, { rate: 0.02 }), cap('personal', 0, 65)], NOW).warn, false);
});

test('walk: a 5-hour window caps how much of the demand its account can take', () => {
  // Plenty of work-week, but it can only take 0.02 an hour of 0.05.
  assert.equal(walk([cap('work', 0.9, 160, { rate: 0.05 })], NOW).warn, true);
  assert.equal(walk([cap('stavro', 0.95, 160, { rate: 0.02 })], NOW).warn, false);
});

test('burned: only rises in the same week count; machines out of step and late readings add nothing', () => {
  const r = s(NOW); const r2 = r + 7 * 86_400;
  const x = (u, w) => ({ ts: 0, seven_day_util: u, seven_day_resets: w });
  assert.ok(Math.abs(burned([x(0.1, r), x(0.3, r), x(0.2, r), x(0.3, r), x(0.35, r)]) - 0.25) < 1e-9);
  assert.ok(Math.abs(burned([x(0.9, r), x(0.05, r2), x(0.9, r), x(0.1, r2)]) - 0.1) < 1e-9);
  assert.equal(burned([x(null, r), x(0.4, null)]), 0);
});

// ------------------------------------------------------- accounts as they are ---

test("2026-12-28's numbers: stavro 85%, work 84%, personal 4% is no warning", () => {
  const f = fc([acct('work', 0.84, 60), acct('stavro', 0.85, 92), acct('personal', 0.04, 150)], { work: [0.84, 0.005, 60], stavro: [0.85, 0.008, 92], personal: [0.04, 0.0005, 150] });
  assert.deepEqual([f.warn, f.text, f.uncounted], [false, null, []]);
});

test('one account full, or refused at its 5-hour limit, with room elsewhere: no warning', () => {
  assert.equal(fc([acct('work', 0.99, 60), acct('stavro', 0.99, 92), acct('personal', 0.3, 150)]).warn, false);
  const refused = acct('stavro', 0.3, 92, { machines: [machine({ limit: { window: 'five_hour', until: NOW + 2 * H } })] });
  assert.equal(fc([refused, acct('personal', 0.3, 150)]).warn, false);
});

test('no account has room: warned, with who is back first', () => {
  const f = fc([acct('work', 0.98, 60), acct('stavro', 0.98, 20), acct('personal', 0.99, 150)]);
  assert.equal(f.why, 'now');
  assert.equal(f.text, 'No Claude account has room now. Stavro has room again in ~20 hours.');
  // Weekly room does not help while its 5-hour window is full: that window's reset is the relief.
  const work = acct('work', 0.5, 60); work.limits.five_hour.util = 0.95;
  const g = fc([work, acct('stavro', 0.98, 20)]);
  assert.equal(g.text, 'No Claude account has room now. Work has room again in ~3 hours.');
});

test('demand outruns them all: warned days ahead', () => {
  const f = fc([acct('work', 0.8, 150), acct('stavro', 0.8, 160), acct('personal', 0.8, 165)], { work: [0.8, 0.005, 150], stavro: [0.8, 0.006, 160], personal: [0.8, 0.006, 165] });
  assert.equal(f.why, 'demand');
  assert.match(f.text, /^At the pace of the last days, all accounts together run out in ~\d+ (hours|days)\. Work has room again in ~6 days\.$/);
});

test('an unread account is never spare room on the card, and never the cause of a warning', () => {
  const unread = acct('personal', null, 0, { as_of: null, limits: null });
  const f = fc([acct('work', 0.99, 60), acct('stavro', 0.99, 92), unread]);
  assert.equal(f.warn, false, 'it may well have room');
  assert.deepEqual(f.uncounted, [{ name: 'personal', why: 'no reading yet' }]);
  const passed = acct('personal', 0.5, -1);
  assert.deepEqual(fc([acct('work', 0.5, 60), passed]).uncounted, [{ name: 'personal', why: 'its week reset, no reading since' }]);
  const old = acct('personal', 0.5, 90, { as_of: NOW - 30 * H });
  assert.deepEqual(fc([acct('work', 0.5, 60), old]).uncounted, [{ name: 'personal', why: 'last read 30 h ago' }]);
  const failed = acct('personal', 0.5, 90, { machines: [machine({ fault: { code: 'probe_failed', detail: 'usage check timed out' } })] });
  assert.deepEqual(fc([acct('work', 0.99, 60), failed]), { warn: false, why: null, text: null, runs_out_at: null, relief: null, uncounted: [{ name: 'personal', why: 'usage check timed out' }] });
});

test('an account no machine can use is no capacity: it is named, and the rest decide', () => {
  const none = acct('personal', 0.04, 150, { machines: [machine({ token_state: 'missing', token: 'has no token on this PC' })] });
  const bad = acct('personal', 0.04, 150, { machines: [machine({ fault: { code: 'auth', detail: 'token expired' } })] });
  assert.equal(fc([acct('work', 0.5, 60), none]).warn, false, 'work has room');
  const f = fc([acct('work', 0.99, 60), none]);
  assert.equal(f.text, 'No Claude account has room now. Work has room again in ~3 days. Not usable: Personal: no token on any connected machine.');
  assert.match(fc([acct('work', 0.99, 60), bad]).text, /Not usable: Personal: token expired\.$/);
  // A token on one connected machine is enough.
  assert.equal(fc([acct('work', 0.99, 60), { ...none, machines: [...none.machines, machine()] }]).warn, false);
});

test('untilWords is plain', () => {
  assert.equal(untilWords(NOW + 5 * H, NOW), 'in ~5 hours');
  assert.equal(untilWords(NOW + 1 * H, NOW), 'in ~1 hour');
  assert.equal(untilWords(NOW + 72 * H, NOW), 'in ~3 days');
  assert.equal(untilWords(NOW - 1, NOW), 'now');
});

// ----------------------------------------------------------------- the push ---

const closers = [];
after(() => { for (const c of closers) c(); });
const SECRET = { ct105: 'r'.repeat(48), homepc: 'h'.repeat(48) };

function hubWith(dir = mkdtempSync(join(tmpdir(), 'casa-fc-'))) {
  const sent = [];
  const push = { configured: () => true, chatDonePref: () => true, devicesFor: () => ['t'], send: async (_t, p) => { sent.push({ p }); return { status: 200, body: '' }; }, sendToUser: async (u, p) => { sent.push({ u, p }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } };
  const { entries } = parseRunners(Object.entries(SECRET).map(([r, k]) => `${r}:personal+stavro+work:${secretHash(k)}`).join(','));
  const store = new ClaudeStore(dir);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: () => {}, signingSecret: 's', queueTickMs: 3_600_000 });
  return { dir, hub, sent, store, entries };
}
const reading = (store, account, util, ts, resets = NOW + 90 * H) => store.addRateLimit({ runner: 'ct105', account, session_id: null, ts, info: {}, windows: { seven_day: { utilization: util, resetsAt: s(resets), status: 'allowed' } } });

test('one full account pushes nothing; all full pushes once, after it held 10 minutes', async (t) => {
  let clock = NOW;
  t.mock.method(Date, 'now', () => clock);
  const { dir, hub, sent, store } = hubWith();
  for (const a of ['personal', 'stavro', 'work']) reading(store, a, a === 'personal' ? 0.3 : 0.99, NOW);
  for (const at of [0, HOLD_MS, 3 * HOLD_MS]) { clock = NOW + at; await hub.capacityPush(); }
  assert.equal(sent.length, 0);
  reading(store, 'personal', 0.98, clock);
  const from = clock + 60_000;
  clock = from; await hub.capacityPush();
  clock = from + HOLD_MS - 1000; await hub.capacityPush();
  assert.equal(sent.length, 0, 'not before it held');
  for (const at of [HOLD_MS, HOLD_MS + 60_000, 3 * H]) { clock = from + at; await hub.capacityPush(); }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].u, 'devon');
  assert.equal(sent[0].p.aps.alert.title, 'Claude usage: all accounts');
  assert.match(sent[0].p.aps.alert.body, /^No Claude account has room now\./);
  // casa restarts: no second push until the gap is over, then one more while it still lasts.
  const again = hubWith(dir);
  for (const at of [4 * H, 5 * H]) { clock = from + at; await again.hub.capacityPush(); }
  assert.equal(again.sent.length, 0);
  clock = from + HOLD_MS + PUSH_GAP_MS; await again.hub.capacityPush();
  assert.equal(again.sent.length, 1);
});

test('a warning that comes and goes does not add up to the 10 minutes', async () => {
  const { hub, sent } = hubWith();
  let warn = true;
  hub.capacity = () => ({ warn, text: 'x' });
  await hub.capacityPush(NOW);
  warn = false; await hub.capacityPush(NOW + HOLD_MS / 2);
  warn = true; await hub.capacityPush(NOW + HOLD_MS);
  assert.equal(sent.length, 0);
  await hub.capacityPush(NOW + 2 * HOLD_MS);
  assert.equal(sent.length, 1);
});

test("several runners, old ones with their own forecast alert and allowances too: both are ignored", async () => {
  const { hub, sent, entries, store } = hubWith();
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (a.ok) hub.attachRunner(ws, a.entry, '127.0.0.1'); else ws.close(); });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  const now = Date.now();
  const forecast = (id) => ({ warn: true, why: 'allowance', text: 'short', alert: { id, at: now, text: 'short' }, runs_out_at: now + 72 * H });
  for (const [runner, k] of Object.entries(SECRET)) {
    const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.${runner}.${k}` } });
    const welcome = new Promise((r) => ws.on('message', (b) => { if (JSON.parse(String(b)).type === 'welcome') r(); }));
    await new Promise((r) => ws.on('open', r));
    const allowances = { ref: 'work', accounts: [['personal', 0.95], ['stavro', 1.23], ['work', 1]].map(([name, allowance]) => ({ name, allowance, source: 'measured', measured: true, samples: 9, wu: 300, spread: [1, 2] })) };
    const accounts = { mode: 'auto', forecast: forecast(`${runner}-1`), allowances, accounts: ['personal', 'stavro', 'work'].map((name) => ({ name, token: 'ok', token_state: 'ok', checked: true, fault: null, usage: { at: now, windows: { seven_day: { utilization: name === 'work' ? 0.99 : 0.2, resetsAt: Math.round((now + 90 * H) / 1000), status: 'allowed' } } } })) };
    ws.send(JSON.stringify({ type: 'hello', v: 1, runner, account: 'personal', machine: runner, projects: [], models: [], commands: [], live: [], features: ['team1', 'accounts1'], accounts }));
    await welcome;
  }
  assert.equal(hub.runnerList().filter((r) => r.online).length, 2);
  for (const a of ['personal', 'stavro', 'work']) reading(store, a, a === 'work' ? 0.99 : 0.2, now, now + 90 * H);
  await hub.capacityPush(now + 1); await hub.capacityPush(now + 2 * HOLD_MS);
  assert.equal(sent.length, 0);
  const { pace } = hub.overview();
  assert.equal(pace.forecast_warn, false);
  assert.deepEqual([pace.estimated, pace.accounts.map((a) => a.width)], [true, [1, 1, 1]], 'the allowances they send are ignored: nothing measured yet, so the fallback');
});

test("a machine's card has no usage forecast of its own", () => {
  const r = { id: 'ct105', online: true, accounts: [{ name: 'work' }, { name: 'personal' }], projects: [], forecast: { warn: true, text: 'we run dry in 3 d' } };
  assert.doesNotMatch(machineCardHtml(r, { sessions: [] }), /Usage forecast|run dry/);
});
