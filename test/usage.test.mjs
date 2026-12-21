/*
 * Usage analytics: the efficiency maths against a hand-computed fixture, the
 * nudge thresholds, the burn rate, scan-frame storage, and that missing data
 * is a visible error rather than a zero. Then the runner protocol end to end:
 * `welcome.features`, the scan frame's ack, Compact and Fresh start.
 * Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { WebSocketServer, WebSocket } from 'ws';
import {
  DEFAULT_SETTINGS, PACE_MIN_ELAPSED, projectOf, UsageService, WINDOW_MS, paceForecast, windowsOf, UsageStore, burnRate, extractHandoff, nudgeFor, replay, resumeWarnFor, sumEff, validateSettings, weightFor, weighted,
} from '../dist/usage.js';
import { ClaudeHub, ClaudeStore, FEATURES, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';

const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const W = [{ model: 'm', input: 1, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 }];
let n = 0;
const resp = (o) => ({
  msg_id: `msg-${++n}`, runner: 'r', account: 'personal', session_id: 's1', agent_id: null, sidechain: 0, agent_type: null,
  ts: 1000 + n, model: 'm', input: 10, output: 1000, cache_read: 0, cache_write: 0, cw_1h: null, cw_5m: null, tools: [], cwd: '/p', entrypoint: 'cli', ...o,
});

// ------------------------------------------------------------ the maths ---

test('EFFICIENCY, hand-computed: growth-only writes, reads capped at CAP, input/output fixed', () => {
  const CAP = 100_000;
  const rows = [
    // 1. first turn: everything is new.                      actual = ideal = 10 + 10,000 + 100,000          = 110,010
    resp({ cache_write: 50_000 }),
    // 2. grows by 100K; the 50K read fits under CAP only after the write: ideal read = max(0, 100K-100K-10) = 0
    //    actual = 10 + 10,000 + 5,000 + 200,000 = 215,010   ideal = 210,010   rereads 5,000
    resp({ cache_read: 50_000, cache_write: 100_000 }),
    // 3. cache expired: 150K RE-STORED at the 5m rate, no growth.  ideal write 0, ideal read clamped to actual (0)
    //    actual = 10 + 10,000 + 187,500 = 197,510   ideal = 10,010   re-stores 187,500
    resp({ cache_write: 150_000, cw_5m: 150_000, cw_1h: 0 }),
    // 4. 160K context: 10K growth written, reads capped at 100K-10K-10 = 89,990
    //    actual = 10 + 0 + 15,000 + 20,000 = 35,010   ideal = 10 + 8,999 + 20,000 = 29,009   rereads 6,001
    resp({ output: 0, cache_read: 150_000, cache_write: 10_000 }),
  ];
  const { scored, unknown } = replay([...rows].reverse(), CAP, W);   // input order must not matter
  assert.equal(unknown.size, 0);
  const by = Object.fromEntries(scored.map((s) => [s.r.msg_id, s]));
  const [a, b, c, d] = rows.map((r) => by[r.msg_id]);
  close(a.actual, 110_010 / 1e6); close(a.ideal, 110_010 / 1e6);
  close(b.actual, 215_010 / 1e6); close(b.ideal, 210_010 / 1e6); close(b.rereads, 5_000 / 1e6);
  close(c.actual, 197_510 / 1e6); close(c.ideal, 10_010 / 1e6); close(c.restores, 187_500 / 1e6);
  close(d.actual, 35_010 / 1e6); close(d.ideal, 29_009 / 1e6); close(d.rereads, 6_001 / 1e6);
  const e = sumEff(scored);
  close(e.actual, 557_540 / 1e6); close(e.ideal, 359_039 / 1e6);
  close(e.rereads, 11_001 / 1e6); close(e.restores, 187_500 / 1e6);
  close(e.score, 359_039 / 557_540);
  close(e.actual - e.ideal, e.rereads + e.restores, 1e-12);
  assert.equal([a, b, c, d].map((x) => x.ctx).join(), '50010,150010,150010,160010');
});

test('streams replay separately: a subagent does not inherit its parent\'s context', () => {
  const main = resp({ cache_write: 100_000 });
  const sub = resp({ agent_id: 'abc', sidechain: 1, cache_write: 20_000 });
  const { scored } = replay([main, sub], 1e9, W);
  for (const s of scored) close(s.ideal, s.actual);   // both are pure growth from 0
});

test('weights: longest prefix wins; an unknown model is COUNTED, never zero-weighted silently', () => {
  const t = [{ ...W[0], model: 'claude-opus-5' }, { ...W[0], model: 'claude-opus-5-5', input: 4 }];
  assert.equal(weightFor('claude-opus-5-5', t).input, 4);
  assert.equal(weightFor('claude-opus-5-20260101', t).input, 1);
  assert.equal(weightFor('gpt-x', t), null);
  const { scored, unknown } = replay([resp({ model: 'zzz-unknown', cache_write: 5 }), resp({ cache_write: 5 })], 1e6, W);
  assert.equal(scored.length, 1);
  assert.deepEqual([...unknown], [['zzz-unknown', 1]]);
  // Unbroken-down writes count at the 1h rate.
  close(weighted({ input: 0, output: 0, cache_read: 0, cache_write: 10, cw_1h: null, cw_5m: null }, W[0]).cache_write, 20 / 1e6);
});

// --------------------------------------------------------------- nudges ---

test('NUDGE: context over the threshold AND active recently; both thresholds are the stored ones', () => {
  const s = { ...DEFAULT_SETTINGS };
  const now = 10_000_000;
  assert.equal(nudgeFor({ ctx: 250_000, last_ts: now - 5 * 60_000 }, s, now).on, true);
  assert.equal(nudgeFor({ ctx: 250_000, last_ts: now - 16 * 60_000 }, s, now).on, false, 'not active in 15 min');
  assert.equal(nudgeFor({ ctx: 200_000, last_ts: now }, s, now).on, false, 'strictly over');
  assert.equal(nudgeFor({ ctx: 150_000, last_ts: now }, { ...s, nudge_ctx: 100_000 }, now).on, true, 'tunable');
  assert.equal(nudgeFor({ ctx: null, last_ts: null }, s, now).on, false);
  assert.match(nudgeFor({ ctx: 250_000, last_ts: now }, s, now).why, /250K is over 200K/);
});

test('RESUME-AFTER-IDLE: idle past the cache TTL with a large context offers compact-first', () => {
  const s = { ...DEFAULT_SETTINGS };
  const now = 100_000_000;
  const w = resumeWarnFor({ ctx: 300_000, last_ts: now - 61 * 60_000 }, s, now);
  assert.deepEqual([w.on, w.idle_min], [true, 61]);
  assert.match(w.why, /re-stores all of it/);
  assert.equal(resumeWarnFor({ ctx: 300_000, last_ts: now - 59 * 60_000 }, s, now).on, false);
  assert.equal(resumeWarnFor({ ctx: 50_000, last_ts: now - 600 * 60_000 }, s, now).on, false, 'small context: nothing to save');
});

test('settings: only known keys inside bounds; problems named', () => {
  assert.deepEqual(validateSettings({ cap: '250000', nudge_ctx: 180000 }), { ok: { cap: 250000, nudge_ctx: 180000 }, problems: [] });
  const bad = validateSettings({ cap: 5, nope: 1, nudge_active_min: 'x' });
  assert.equal(bad.problems.length, 3);
  assert.deepEqual(bad.ok, {});
});

test('burn rate: from two+ snapshots in the CURRENT window; otherwise it says why', () => {
  const h = 3_600_000;
  const now = 50 * h;
  const resets = (now + 1 * h) / 1000;
  const r = burnRate([{ ts: now - 2 * h, util: 0.2, resets }, { ts: now - h, util: 0.4, resets }], now);
  close(r.per_hour, 0.2);
  assert.equal(r.limited_by, 'reset', '0.6 left at 0.2/h = 3h after the last snapshot, but the window resets in 1h');
  assert.equal(r.eta, null);
  const r2 = burnRate([{ ts: now - 2 * h, util: 0.2, resets: (now + 10 * h) / 1000 }, { ts: now - h, util: 0.6, resets: (now + 10 * h) / 1000 }], now);
  assert.equal(r2.limited_by, 'limit');
  assert.equal(r2.eta, now - h + h);   // 0.4 left at 0.4/h
  assert.match(burnRate([], now).error, /no utilization snapshot/);
  assert.match(burnRate([{ ts: now - h, util: 0.5, resets }], now).error, /needs two/);
  assert.match(burnRate([{ ts: now - 9 * h, util: 0.5, resets: (now - h) / 1000 }], now).error, /reset since/);
  // A snapshot from the previous window does not pair with the current one.
  assert.match(burnRate([{ ts: now - 2 * h, util: 0.9, resets: (now - h) / 1000 }, { ts: now - 0.5 * h, util: 0.1, resets }], now).error, /needs two/);
});

test('handoff extraction', () => {
  assert.equal(extractHandoff('ok\n<handoff>\n# Goal\nship it\n</handoff>\nbye'), '# Goal\nship it');
  assert.equal(extractHandoff('no block'), null);
  assert.equal(extractHandoff('<handoff>  </handoff>'), null);
});

// ---------------------------------------------------------------- store ---

const row = (id, o = {}) => ({ id, sid: 's1', ts: 1_000, model: 'claude-opus-5-5', in: 1, out: 1, cr: 0, cw: 100, w1h: 100, w5m: 0, tools: [], cwd: '/p', ent: 'cli', ...o });

test('ingest: idempotent by message.id, per-field max and tools union across frames', () => {
  const st = new UsageStore(new Database(':memory:'));
  st.ingestScan('ct105', 'personal', { rows: [row('m1', { out: 1, tools: ['Read'] })] });
  st.ingestScan('ct105', 'personal', { rows: [row('m1', { out: 338, tools: ['Bash'] }), row('m2')] });
  st.ingestScan('ct105', 'personal', { rows: [row('m1', { out: 2 })] });     // a stale copy re-sent
  const rows = st.rowsSince(0);
  assert.equal(rows.length, 2);
  const m1 = rows.find((r) => r.msg_id === 'm1');
  assert.equal(m1.output, 338);
  assert.deepEqual(m1.tools.sort(), ['Bash', 'Read']);
  assert.equal(st.scans()[0].frames, 3);
  // Garbage is ignored, not stored as zeros.
  st.ingestScan('ct105', 'personal', { rows: [{ nope: 1 }, null, 'x'] });
  assert.equal(st.rowsSince(0).length, 2);
});

function service(st, { casa = new Set(), runners = [{ id: 'ct105', accounts: ['personal'], machine: 'CT105', online: true }], snaps = [] } = {}) {
  return new UsageService(st, { tz: 'America/Chicago', casaIds: () => casa, runners: () => runners, snaps: () => snaps });
}

test('SOURCE: casa\'s own index overrides the runner\'s tag; cron and interactive from the scan', () => {
  const st = new UsageStore(new Database(':memory:'));
  const now = Date.now();
  st.ingestScan('ct105', 'personal', {
    rows: [row('a', { sid: 'casa-1', ts: now - 1000 }), row('b', { sid: 'cron-1', ts: now - 1000 }), row('c', { sid: 'tty-1', ts: now - 1000 })],
    sessions: [{ sid: 'casa-1', ent: 'sdk-ts', source: 'cron' }, { sid: 'cron-1', ent: 'sdk-cli', source: 'cron' }, { sid: 'tty-1', ent: 'cli', source: 'interactive' }],
  });
  const o = service(st, { casa: new Set(['casa-1']) }).overview({ now });
  assert.deepEqual(Object.fromEntries(o.sources.map((s) => [s.key, s.responses])), { casa: 1, cron: 1, interactive: 1 });
  assert.equal(o.sessions.find((s) => s.id === 'casa-1').in_casa, true);
});

test('MISSING DATA IS A VISIBLE ERROR: no scan from a runner, a stale scanner, no snapshot, an unseen session', () => {
  const st = new UsageStore(new Database(':memory:'));
  const now = Date.now();
  let o = service(st).overview({ now });
  assert.equal(o.totals.responses, 0);
  assert.ok(o.problems.some((p) => p.level === 'error' && /never sent usage/.test(p.text)), 'zero responses is never presented as "no use"');
  assert.match(o.accounts[0].five_hour.error, /no utilization snapshot/);
  assert.equal(o.accounts[0].weighted_today, null, 'an account that never reported has no number, not 0');

  st.ingestScan('ct105', 'personal', { rows: [row('m1', { ts: now - 1000 })], stats: { files: 1 } });
  o = service(st).overview({ now });
  assert.equal(o.problems.filter((p) => p.level === 'error').length, 0, 'positive control: a fresh scanner shows no error');
  o = service(st).overview({ now: now + 30 * 60_000 });
  assert.ok(o.problems.some((p) => /last reported 30 min ago/.test(p.text)));

  st.ingestScan('ct105', 'personal', { rows: [row('m9', { model: 'claude-mystery-9', ts: now - 500 })] });
  o = service(st).overview({ now });
  assert.ok(o.problems.some((p) => /claude-mystery-9 have no relative weight/.test(p.text)));

  const m = service(st).meter('never-seen', now);
  assert.equal(m.ok, false);
  assert.match(m.error, /No usage recorded/);
});

test('meter: context, per-hour, shares of today and the week, score, nudge', () => {
  const st = new UsageStore(new Database(':memory:'));
  const now = Date.now();
  st.ingestScan('ct105', 'personal', {
    rows: [
      row('a', { sid: 'big', ts: now - 5 * 60_000, cr: 0, cw: 240_000, w1h: 240_000 }),
      row('b', { sid: 'other', ts: now - 6 * 60_000, cw: 240_000, w1h: 240_000 }),
      row('c', { sid: 'big', ts: now - 4 * 60_000, agent: 'sub1', side: 1, cw: 5_000, w1h: 5_000 }),
    ],
  });
  const m = service(st).meter('big', now);
  assert.equal(m.ok, true);
  assert.equal(m.ctx, 240_001, 'the MAIN thread\'s context, not a subagent\'s');
  assert.equal(m.nudge.on, true);
  assert.ok(m.share_today > 0.5 && m.share_today < 0.52, `share_today ${m.share_today}`);
  assert.ok(m.per_hour > 0);
  st.setSettings({ nudge_ctx: 300_000 }, 'devon');
  assert.equal(service(st).meter('big', now).nudge.on, false, 'the stored threshold is the one used');
});

// ------------------------------------------------- the protocol, end to end ---

const SECRET = 'u'.repeat(48);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-usage-')));
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (a.ok) hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: {} }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'T', projects: [{ name: 'proj', path: '/srv/proj' }], live: [] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  const ev = (sid, e) => ws.send(JSON.stringify({ type: 'ev', id: `e-${Math.random()}`, sid, ts: Date.now(), e }));
  return { hub, store, ws, got, ev, close: () => { ws.close(); wss.close(); } };
}

test('protocol: welcome advertises scan1; a scan frame is stored, acked, and still v1', async () => {
  const h = await setup();
  const welcome = h.got.find((f) => f.type === 'welcome');
  assert.deepEqual(welcome.features, [...FEATURES]);
  assert.ok(welcome.features.includes('scan1'));
  h.ws.send(JSON.stringify({ type: 'scan', id: 'scan-1', v: 1, account: 'personal', rows: [row('m1', { ts: Date.now() })], sessions: [{ sid: 's1', ent: 'cli', source: 'interactive' }], stats: { files: 3 } }));
  await until(() => h.got.some((f) => f.type === 'ack' && f.ids.includes('scan-1')));
  assert.equal(h.hub.useStore.rowsSince(0).length, 1);
  assert.equal(h.hub.useStore.rowsSince(0)[0].account, 'personal', 'the account is casa\'s pinned one, not the frame\'s');
  // A replay of the same frame (outbox after a reconnect) lands once.
  h.ws.send(JSON.stringify({ type: 'scan', id: 'scan-1', v: 1, rows: [row('m1', { ts: Date.now() })] }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.hub.useStore.rowsSince(0).length, 1);
  h.close();
});

test('Compact: sends /compact as a plain-string prompt through send, logged as a command', async () => {
  const h = await setup();
  const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  await h.hub.compact(h.store.get(s.id), 'devon');
  const req = h.got.filter((f) => f.type === 'req' && f.op === 'send').at(-1);
  assert.equal(req.args.content, '/compact');
  assert.ok(h.store.events(s.id).some((x) => x.e.k === 'user' && x.e.text === '/compact' && x.e.command));
  h.close();
});

// Fresh start is the Hand off procedure now: test/handoff.test.mjs.

test('audit additions: fresh-session overhead, idle wakes, subagent share by model', () => {
  const st = new UsageStore(new Database(':memory:'));
  const now = Date.now();
  const H = 3_600_000;
  st.ingestScan('ct105', 'personal', {
    rows: [
      // s1: starts at 30K, grows to 300K, goes idle 2 h, wakes (re-stores 300K).
      row('a1', { sid: 's1', ts: now - 5 * H, cw: 30_000, w1h: 30_000 }),
      row('a2', { sid: 's1', ts: now - 4.9 * H, cr: 30_000, cw: 270_000, w1h: 270_000 }),
      row('a3', { sid: 's1', ts: now - 2.9 * H, cw: 300_000, w1h: 300_000 }),
      // s2: starts at 50K, idle 3 h but small: not a wake.
      row('b1', { sid: 's2', ts: now - 6 * H, cw: 50_000, w1h: 50_000 }),
      row('b2', { sid: 's2', ts: now - 3 * H, cw: 50_000, w1h: 50_000 }),
      // s3: started 9 days ago; its in-window response is NOT a fresh start.
      row('c1', { sid: 's3', ts: now - H, cr: 900_000 }),
      // subagents on two models
      row('d1', { sid: 's1', ts: now - 4.8 * H, agent: 'x', side: 1, atype: 'Explore', cw: 10_000, w1h: 10_000, model: 'claude-haiku-5-5' }),
      row('d2', { sid: 's1', ts: now - 4.7 * H, agent: 'y', side: 1, atype: 'Explore', cw: 10_000, w1h: 10_000 }),
    ],
    sessions: [{ sid: 's1', first: now - 5 * H }, { sid: 's2', first: now - 6 * H }, { sid: 's3', first: now - 9 * 24 * H }],
  });
  const o = service(st).overview({ now });
  assert.deepEqual([o.fresh_overhead.n, o.fresh_overhead.median], [2, 40_001], 'median of 30,001 and 50,001; s3 excluded');
  assert.deepEqual([o.idle_wakes.wakes, o.idle_wakes.sessions], [1, 1]);
  const a3 = replay(st.rowsSince(0), st.settings().cap, st.weights()).scored.find((x) => x.r.msg_id === 'a3').actual;
  close(o.idle_wakes.wake_share, a3 / o.totals.weighted.total, 1e-9);
  assert.deepEqual(o.agent_models.map((m) => m.key).sort(), ['claude-haiku-5-5', 'claude-opus-5-5']);
  close(o.agent_models.reduce((a, m) => a + m.share, 0), o.subagent_share, 1e-9);
});

// ------------------------------------------------- plan-window pace forecast ---
// Fixed clocks: a 7-day window resetting at R, measured `f` of the way through.
const W7 = WINDOW_MS.seven_day;
const R = Date.UTC(2026, 11, 4, 10) / 1000;
const at7 = (f) => R * 1000 - W7 + f * W7;

test('pace: exactly on pace (util = elapsed) stays neutral and lasts until the reset', () => {
  const f = paceForecast(0.5, R, W7, at7(0.5));
  assert.equal(f.tone, 'neutral');
  assert.equal(f.judged, true);
  assert.ok(Math.abs(f.early) < 1e-9);
  assert.equal(paceForecast(0.4, R, W7, at7(0.6)).tone, 'neutral', 'behind pace is neutral');
});

test('pace: slightly ahead is amber, way ahead is red, at the 0.25 margin', () => {
  const amber = paceForecast(0.55, R, W7, at7(0.5));   // runs out at 0.909 of the window: 9% early
  assert.equal(amber.tone, 'amber');
  assert.ok(amber.early > 0 && amber.early < 0.25);
  assert.ok(Math.abs(amber.runout - (at7(0.5) + (0.45 * 0.5 / 0.55) * W7)) < 1);
  assert.ok(Math.abs(amber.early_ms - amber.early * W7) < 1);
  const red = paceForecast(0.75, R, W7, at7(0.4));     // runs out at 0.533: 47% early
  assert.equal(red.tone, 'red');
  assert.ok(red.early >= 0.25);
  assert.equal(paceForecast(0.5, R, W7, at7(0.3)).tone, 'red', 'runs out at 0.6: 40% early');
  assert.equal(paceForecast(0.3, R, W7, at7(0.24)).tone, 'amber', 'runs out at 0.8: 20% early');
  assert.equal(paceForecast(1, R, W7, at7(0.9)).tone, 'amber', 'already at the limit: runs out now');
  assert.equal(paceForecast(0.55, R, W7, at7(0.5), { floor: 0.25, red: 0.05 }).tone, 'red', 'the red margin is a setting');
});

test('pace: under the 25% floor is neutral, whatever the pace', () => {
  const f = paceForecast(0.2, R, W7, at7(0.1));        // would run out at half-time
  assert.equal(f.tone, 'neutral');
  assert.equal(f.judged, false);
  assert.match(f.why, /under 25%/);
  assert.equal(paceForecast(0.2, R, W7, at7(0.1), { floor: 0.1, red: 0.25 }).tone, 'red', 'the floor is a setting');
});

test('pace: very early in the window is neutral even far ahead of pace', () => {
  assert.equal(PACE_MIN_ELAPSED, 0.05);
  const f = paceForecast(0.3, R, W7, at7(0.04));
  assert.equal(f.tone, 'neutral');
  assert.match(f.why, /too early/);
  assert.equal(paceForecast(0.3, R, W7, at7(0.06)).tone, 'red');
});

test('pace settings: defaults and bounds', () => {
  assert.equal(DEFAULT_SETTINGS.pace_floor_pct, 25);
  assert.equal(DEFAULT_SETTINGS.pace_red_pct, 25);
  assert.deepEqual(validateSettings({ pace_floor_pct: 30, pace_red_pct: 10 }).ok, { pace_floor_pct: 30, pace_red_pct: 10 });
  assert.equal(validateSettings({ pace_red_pct: 0 }).problems.length, 1);
});

test('windowsOf: latest snapshot per window, forecast from its own instant, none after a reset or never', () => {
  const now = at7(0.5);
  const r5 = Math.round((now + 3_600_000) / 1000);     // 5h window: 4 h in, 1 h to go
  const rows = [
    { ts: now - 120_000, five_hour_util: 0.5, five_hour_resets: r5, seven_day_util: 0.70, seven_day_resets: R },
    { ts: now - 60_000, five_hour_util: 0.7, five_hour_resets: r5, seven_day_util: null, seven_day_resets: null },
  ];
  const w = windowsOf(rows, now);
  assert.equal(w.five_hour.util, 0.7);
  assert.equal(w.five_hour.forecast.tone, 'neutral', '70% at 80% of the window: lasts until the reset');
  assert.equal(w.seven_day.util, 0.70, 'a row without the 7-day window does not hide the earlier one');
  assert.equal(w.seven_day.forecast.tone, 'red');
  const after = windowsOf(rows, R * 1000 + 1000);
  assert.equal(after.seven_day.forecast, null, 'the window reset since the snapshot: no forecast, no colour');
  assert.match(after.seven_day.error, /reset/);
  const none = windowsOf([], now);
  assert.equal(none.five_hour.util, null);
  assert.equal(none.five_hour.forecast, null);
});

test('overview: each runner\'s accounts carry their windows (the list header refreshes them)', async () => {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-usage-')));
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)},workpc:work:${secretHash('w'.repeat(48))}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's' });
  const resets = Math.round(Date.now() / 1000) + 3600;
  store.addRateLimit({ runner: 'ct105', account: 'personal', session_id: null, ts: Date.now() - 1000, info: {},
    windows: { five_hour: { utilization: 0.12, resetsAt: resets }, seven_day: { utilization: 0.75, resetsAt: resets + 6 * 86_400 - 3600 } } });   // 1 day into 7
  const [p0, w0] = hub.overview().runners;
  const p = p0.accounts[0];
  const w = w0.accounts[0];
  assert.equal(p.limits.five_hour.util, 0.12);
  assert.equal(p.limits.seven_day.util, 0.75);
  assert.equal(p.limits.seven_day.forecast.tone, 'red');
  assert.equal(p.limits.five_hour.forecast.judged, false, '12% is under the floor');
  assert.equal(w.limits.five_hour.util, null, 'the work account has never reported: no number, not zero');
  hub.useStore.setSettings({ pace_floor_pct: 0 }, 't');
  assert.equal(hub.overview().runners[0].accounts[0].limits.five_hour.forecast.judged, true, 'the floor setting reaches the header');
});

// ------------------------------------------------------ by project ---

test('BY PROJECT: worktrees roll up to the project, Linux and Windows paths', () => {
  assert.equal(projectOf('/home/agent/.config/casa-runner/worktrees/casa/84d0fe28'), 'casa');
  assert.equal(projectOf('/home/agent/.casa-runner/worktrees/notivelo/ad94eaa5/web'), 'notivelo');
  assert.equal(projectOf('C:\\Users\\d\\AppData\\Roaming\\casa-runner\\worktrees\\notivelo\\ad94eaa5'), 'notivelo');
  assert.equal(projectOf('C:/Users/d/.casa-runner/worktrees/Notivelo/ad94eaa5'), 'notivelo');
  assert.equal(projectOf('/home/agent/casa/.claude/worktrees/fix-x'), 'casa');
  assert.equal(projectOf('D:\\code\\Notivelo\\.claude\\worktrees\\fix-x'), 'notivelo');
  assert.equal(projectOf('/home/agent/casa/'), 'casa');
  assert.equal(projectOf('C:\\Code\\Notivelo'), 'notivelo');
  assert.equal(projectOf('C:\\'), 'c:');
  assert.equal(projectOf(null), '(unknown)');
});

test('BY PROJECT: one row per project, an Other row for the rest, shares sum to 100%', () => {
  const st = new UsageStore(new Database(':memory:'));
  const now = Date.now();
  const rows = [];
  const casa = ['/home/agent/casa', '/home/agent/.config/casa-runner/worktrees/casa/aa', '/home/agent/.config/casa-runner/worktrees/casa/bb', '/home/agent/casa/.claude/worktrees/x'];
  casa.forEach((cwd, i) => rows.push(row(`c${i}`, { sid: `sc${i}`, ts: now - 1000, cwd, out: 100 })));
  for (let i = 0; i < 20; i++) rows.push(row(`p${i}`, { sid: `sp${i}`, ts: now - 1000, cwd: `/srv/proj${i}`, out: 1 }));
  st.ingestScan('ct105', 'personal', { rows });
  const o = service(st).overview({ now });
  assert.equal(o.projects.length, 16);
  assert.equal(o.projects[0].key, 'casa');
  assert.equal(o.projects[0].sessions, 4);
  assert.equal(o.projects[0].responses, 4);
  const other = o.projects.at(-1);
  assert.equal(other.key, 'Other (6 projects)');
  assert.equal(other.responses, 6);
  assert.equal(other.sessions, 6);
  close(o.projects.reduce((a, p) => a + p.share, 0), 1, 1e-9);
  assert.ok(other.score > 0 && other.score <= 1);
});

test('default weights know Opus/Sonnet 5.6 (same list price as 5.5) and match the runner\'s copy', async () => {
  const { DEFAULT_WEIGHTS } = await import('../dist/usage.js');
  const { WEIGHTS } = await import('../runner/src/allowance.mjs');
  assert.equal(weightFor('claude-opus-5-6', DEFAULT_WEIGHTS).model, 'claude-opus-5-6');   // not the dearer claude-opus-5 row
  assert.deepEqual({ ...weightFor('claude-opus-5-6', DEFAULT_WEIGHTS), model: '' }, { ...weightFor('claude-opus-5-5', DEFAULT_WEIGHTS), model: '' });
  assert.deepEqual({ ...weightFor('claude-sonnet-5-6', DEFAULT_WEIGHTS), model: '' }, { ...weightFor('claude-sonnet-5-5', DEFAULT_WEIGHTS), model: '' });
  for (const w of DEFAULT_WEIGHTS) assert.deepEqual(WEIGHTS.find((r) => r.model === w.model), w, w.model);
});
