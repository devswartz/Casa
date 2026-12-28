/*
 * The account rule (src/accounts.mjs decide; Devon, 2026-12-28). Hard gates first (5h 92 %, a new
 * worker 85 %, week 97 %, 99.5 % near its reset, sessions just started counted). Then: a 5h window
 * heading for its cap goes last, a week about to be lost first, an account WITH a 5-hour window next
 * (unused windows are lost) unless its week runs ahead of its pace, and the others share by unused
 * week and time to reset. No account is named: only "has a 5-hour window or not" tells them apart.
 * Also: the pin, unknown usage, refusals, and what the book keeps and shows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountBook, COST_K, COST_PRIOR, DEFAULT_POLICY, FIVE_HOUR_CEILING, NEAR_RESET_CEILING_MS, RESERVE_MS, RESERVE_PER_SESSION, SESSION_WEEK_SHARE,
  SNAP_FULL_MS, SNAP_THIN_MS, SPREAD_FIVE_HOUR, SPREAD_HORIZON_MS, STALE_MS, TARGET_LEAD_MS, WASTE_MIN_UNUSED, WASTE_WINDOW_MS, WEEK_CEILING,
  WEEK_CEILING_NEAR_RESET, WEEK_S, WINDOWED_AHEAD, decide, deficitOf, dur, paceOf, paceWord, policyFromEnv, spareOf, thinSnaps,
} from '../src/accounts.mjs';

const H = 3_600_000;
const D = 24 * H;
const WEEK = WEEK_S * 1000;
const NOW = Date.UTC(2026, 11, 28, 12, 7);
/** A fresh evaluation resetting in `left` ms, `u7` used, no 5-hour window. */
const ev = (name, u7, left, x = {}) => ({ name, hard: false, fresh: true, u7, resets: NOW + left, u5: null, r5: null, why: `is at ${Math.round(u7 * 100)}% of its week`, ...x });
const stavro = (u7, left, x) => ev('stavro', u7, left, x);
const personal = (u7, left, x) => ev('personal', u7, left, x);
/** Work with a live 5-hour window at `u5` (resetting in 2 h). */
const work = (u7, left, u5, x = {}) => ev('work', u7, left, { u5, r5: NOW + 2 * H, ...x });
const hard = (name, why) => ({ name, hard: true, why });
const unk = (name, why = 'usage never seen') => ({ name, hard: false, fresh: false, why });
const pick = (evs, o = {}) => decide(evs, { now: NOW, ...o });
const who = (evs, o) => pick(evs, o).account;

test('constants, and what an account has to spare', () => {
  assert.equal(FIVE_HOUR_CEILING, 0.92);
  assert.equal(WEEK_CEILING, 0.97);
  assert.equal(WINDOWED_AHEAD, 0.05);
  assert.equal(SESSION_WEEK_SHARE, 0.01);
  assert.equal(TARGET_LEAD_MS, 24 * H);
  assert.equal(SPREAD_FIVE_HOUR, 0.9);
  assert.equal(SPREAD_HORIZON_MS, 5 * H);
  assert.equal(RESERVE_PER_SESSION, 0.015);
  assert.equal(RESERVE_MS, 5 * 60_000);
  assert.equal(WASTE_WINDOW_MS, 24 * H);
  assert.equal(WASTE_MIN_UNUSED, 0.02);
  assert.equal(NEAR_RESET_CEILING_MS, 12 * H);
  assert.equal(WEEK_CEILING_NEAR_RESET, 0.995);
  assert.deepEqual(policyFromEnv({}), { ...DEFAULT_POLICY });
  assert.equal(spareOf(ev('x', 0, WEEK), NOW), 1, 'a fresh week: exactly on pace');
  assert.ok(Math.abs(spareOf(ev('x', 0.5, 4 * D), NOW) - 1) < 1e-9, 'half used, half of the way to its target: on pace');
  assert.ok(Math.abs(spareOf(ev('x', 0.5, 4 * D, { busy: 5 }), NOW) - 0.9) < 1e-9, 'each running session counts as 1% of the week');
  assert.ok(Number.isFinite(spareOf(ev('x', 0.5, 0), NOW)), 'at its reset: high, never infinite');
  assert.ok(Math.abs(deficitOf(0.3, NOW + WEEK / 2, NOW) - 0.2) < 1e-9, '50% of the week gone, 30% used: 20% behind');
  assert.equal(dur(16 * H), '16 h');
  assert.equal(dur(6 * D + 23 * H), '6 d 23 h');
  assert.equal(dur(40 * 60_000), '40 min');
});

// ------------------------------------------------- the two without a 5-hour window ---

test("2026-12-28's numbers: personal (4% used) before stavro (85%), and work first while it has room and is on pace", () => {
  const st = stavro(0.85, 3 * D + 20 * H);
  const pe = personal(0.04, 5 * D);
  assert.equal(who([hard('work', 'is at its 5-hour limit until 14:00'), st, pe]), 'personal');
  assert.equal(who([st, pe]), 'personal');
  // Work 84% used with a day and a half left is on its pace line: its 5h window (8% used) goes first.
  const r = pick([work(0.84, 36 * H, 0.08), st, pe]);
  assert.equal(r.account, 'work');
  assert.equal(r.reason, 'work: room in its 5h window (8% used), which is lost if unused; 16% of its week unused, resets in 36 h (personal 96% of its week unused, resets in 5 d; stavro 15% of its week unused, resets in 3 d 20 h)');
  // The same 84% with four days left is far ahead of its week: it is kept, and personal carries the load.
  const k = pick([work(0.84, 4 * D, 0.08), st, pe]);
  assert.equal(k.account, 'personal');
  assert.match(k.reason, /work is 34% ahead of its week's pace/);
});

test('stavro and personal are identical: swapping their numbers swaps the pick, everywhere', () => {
  const shares = [0, 0.2, 0.5, 0.8, 0.96, 0.98];
  const lefts = [3 * H, 20 * H, 30 * H, 3 * D, 6 * D];
  let n = 0;
  const other = { work: 'work', stavro: 'personal', personal: 'stavro' };
  for (const a of shares) for (const b of shares) for (const la of lefts) for (const lb of lefts) {
    if (a === b && la === lb) continue;
    for (const w of [[], [work(0.4, 4 * D, 0.3)], [work(0.9, 4 * D, 0.3)]]) {
      const p = (evs) => { try { return who(evs); } catch { return null; } };
      const one = p([...w, stavro(a, la), personal(b, lb)]);
      const two = p([...w, stavro(b, lb), personal(a, la)]);
      assert.equal(two, one === null ? null : other[one], `stavro ${a}/${la / H}h vs personal ${b}/${lb / H}h`);
      n += 1;
    }
  }
  assert.ok(n > 2000, `${n} pairs`);
});

test('nothing hangs on the names: any account with a 5-hour window gets work\'s place', () => {
  assert.equal(who([ev('zeta', 0.4, 4 * D, { u5: 0.2, r5: NOW + 2 * H }), ev('alpha', 0.1, 4 * D)]), 'zeta');
  assert.equal(who([ev('work', 0.4, 4 * D), ev('alpha', 0.1, 4 * D)]), 'alpha');
});

test('without a 5-hour window: most unused week per hour left; a week about to be lost first', () => {
  assert.equal(who([stavro(0.5, 5 * D), personal(0.5, 3 * D)]), 'personal', 'the same share, less time');
  assert.equal(who([stavro(0.2, 4 * D), personal(0.5, 4 * D)]), 'stavro', 'the same time, more left');
  const r = pick([work(0.03, 6 * D, 0.01), stavro(0.1, 6 * D), personal(0.91, 9 * H)]);
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: 9% of its week unused, resets in 9 h, lost otherwise \(/);
  // 2% or less is not worth it; nor is a week with more than a day left.
  assert.equal(who([work(0.45, 4 * D, 0), personal(0.981, 3 * H)]), 'work');
  assert.equal(who([work(0.03, 6 * D, 0.01), personal(0.78, 25 * H)]), 'work');
  assert.equal(who([work(0.03, 6 * D, 0.01), personal(0.91, 9 * H)], { policy: policyFromEnv({ CASA_ACCOUNT_WASTE_H: '6' }) }), 'work', 'configurable');
  // Sessions already running on it use that last bit up: the next one goes elsewhere.
  assert.equal(who([work(0.03, 6 * D, 0.01), personal(0.95, 9 * H, { busy: 4 })]), 'work');
});

test('a burst of starts splits near-level between the two, and does not ping-pong when one is clearly emptier', () => {
  const run = (s, p, n) => {
    const got = { stavro: 0, personal: 0 };
    for (let i = 0; i < n; i += 1) got[who([stavro(s, 5 * D, { started: got.stavro }), personal(p, 5 * D, { started: got.personal })])] += 1;
    return got;
  };
  assert.deepEqual(run(0.4, 0.4, 10), { stavro: 5, personal: 5 });
  assert.deepEqual(run(0.42, 0.4, 10), { stavro: 4, personal: 6 });
  assert.deepEqual(run(0.8, 0.1, 10), { stavro: 0, personal: 10 }, 'a big difference is worked off first');
});

// ------------------------------------------------------- work: preferred, but never into its cap ---

test('work is preferred while it has room, up to 5% ahead of its pace; behind or on pace it always is', () => {
  const o = [stavro(0.1, 4 * D), personal(0.1, 5 * D)];
  for (const u7 of [0.1, 0.4, 0.5, 0.54]) assert.equal(who([work(u7, 4 * D, 0.3), ...o]), 'work', `${u7} used, line at 0.5`);
  const r = pick([work(0.57, 4 * D, 0.3), ...o]);
  assert.equal(r.account, 'stavro');
  assert.equal(r.reason, 'stavro: 90% of its week unused, resets in 4 d (personal 90% of its week unused, resets in 5 d; work is 7% ahead of its week\'s pace (43% of its week unused, resets in 4 d))');
  assert.equal(who([work(0.57, 4 * D, 0.3), ...o], { policy: policyFromEnv({ CASA_ACCOUNT_WINDOWED_AHEAD: '10' }) }), 'work', 'configurable');
  // Ahead of its pace it still shares by what it has to spare, and it is there when the others are full.
  assert.equal(who([work(0.57, 4 * D, 0.3), stavro(0.98, 4 * D), personal(0.98, 5 * D)]), 'work');
  assert.equal(who([work(0.57, 4 * D, 0.3), stavro(0.9, 4 * D), personal(0.9, 5 * D)]), 'work');
});

test('work spills BEFORE its 5-hour cap: at its load the window would pass 90%', () => {
  const o = personal(0.1, 5 * D);
  // 60% with 2 h of its window to run: 1 session more is 70%, four busy is 60 + 5 x 5 x 2 = 110%.
  assert.equal(who([work(0.4, 4 * D, 0.6), o]), 'work');
  const r = pick([work(0.4, 4 * D, 0.6, { busy: 4 }), o]);
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /work's 5h window is 60% used and would reach 110% soon at its load\)$/);
  assert.equal(who([work(0.4, 4 * D, 0.6, { burn: 0.2 }), o]), 'personal', 'a measured burn counts too');
  assert.equal(who([work(0.4, 4 * D, 0.6, { busy: 4, r5: NOW + 20 * 60_000 }), o]), 'work', 'its window resets in 20 min: only those count');
  assert.equal(who([work(0.4, 4 * D, 0.6, { busy: 4 }), personal(0.98, 5 * D)]), 'work', 'nobody else has room: never refused on a projection');
  assert.equal(who([work(0.4, 4 * D, 0.95, { r5: NOW - 60_000 }), o]), 'work', 'a window that has reset is empty');
  const p = policyFromEnv({ CASA_ACCOUNT_SPREAD_5H: '100', CASA_ACCOUNT_SPREAD_H: '1' });
  assert.equal(who([work(0.4, 4 * D, 0.6, { busy: 4 }), o], { policy: p }), 'work', '85% within the hour');
});

test('a burst of starts (no reading in between) does not all land on work', () => {
  const got = { work: 0, stavro: 0, personal: 0 };
  for (let i = 0; i < 12; i += 1) {
    got[who([work(0.4, 4 * D, 0.08, { r5: NOW + 4 * H, started: got.work, reserved: got.work * RESERVE_PER_SESSION }), stavro(0.4, 4 * D, { started: got.stavro }), personal(0.4, 4 * D, { started: got.personal })])] += 1;
  }
  assert.ok(got.work >= 2 && got.work <= 4, JSON.stringify(got));
  assert.ok(Math.abs(got.stavro - got.personal) <= 1, JSON.stringify(got));
});

// ------------------------------------------------------------- the gates ---

test('hard gates: 5h 92%, week 97%, and 99.5% within 12 h of the reset', () => {
  const r = pick([work(0.30, 3 * D, 0.95), personal(0.30, 5 * D)]);
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, "personal: 70% of its week unused, resets in 5 d (work's 5h window is full (95%, ceiling 92%))");
  assert.match(pick([work(0.98, 2 * D, 0.1), personal(0.6, 2 * D)]).reason, /^personal: .*work's week is nearly used \(98%, ceiling 97%\)/);
  assert.equal(who([work(0.7, 2 * D, 0.6), personal(0.98, 13 * H)]), 'work');
  const near = pick([work(0.5, 4 * D, 0.5), personal(0.97, 3 * H)]);
  assert.equal(near.account, 'personal');
  assert.match(near.reason, /^personal: 3% of its week unused, resets in 3 h, its ceiling raised to 99\.5% this close to its reset, lost otherwise/);
  assert.throws(() => pick([work(0.5, 4 * D, 0.95), personal(0.996, 3 * H)]), /personal's week is nearly used \(100%, ceiling 99\.5%\)/);
  assert.equal(who([work(0.96, 3 * H, 0.5), personal(0.5, 5 * D)]), 'work');
  assert.match(pick([work(0.96, 3 * H, 0.95), personal(0.5, 5 * D)]).reason, /work's 5h window is full \(95%, ceiling 92%\)/);
  const p = policyFromEnv({ CASA_ACCOUNT_NEAR_RESET_H: '2', CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET: '99' });
  assert.equal(p.nearResetMs, 2 * H);
  assert.equal(p.weekCeilingNearReset, 0.99);
  assert.equal(who([work(0.5, 4 * D, 0.5), personal(0.975, 3 * H)], { policy: p }), 'work');
});

test('sessions just started count as 5-hour use', () => {
  const r = pick([work(0.3, 3 * D, 0.89, { reserved: 0.03, r5: NOW + 60_000 }), personal(0.5, 3 * D)]);
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /work's 5h window is full \(92%, counting 3% just started, ceiling 92%\)/);
  assert.equal(who([work(0.3, 3 * D, 0.89, { r5: NOW + 60_000 }), personal(0.5, 3 * D)]), 'work');
});

test('nobody has room -> refused with every reason; no token here -> simply unavailable', () => {
  assert.throws(() => pick([work(0.3, 3 * D, 0.95), personal(0.98, 2 * D)]),
    /^Error: no account can take a session: work's 5h window is full \(95%, ceiling 92%\); personal's week is nearly used \(98%, ceiling 97%\)$/);
  const a = pick([work(0.3, 3 * D, 0.4), hard('personal', 'has no token on this PC')]);
  assert.equal(a.account, 'work');
  assert.match(a.reason, /\(personal has no token on this PC\)$/);
  assert.throws(() => pick([work(0.3, 3 * D, 0.95), hard('personal', 'has no token on this PC')]), /work's 5h window is full/);
  assert.deepEqual(pick([ev('work', 0.9, D)]), { account: 'work', reason: null }, 'one account: nothing to choose');
});

test('unknown usage is never counted as room: an account with known room first; only with none, the unknown one', () => {
  const r = pick([unk('work'), personal(0.4, 3 * D)]);
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /work's usage is unknown \(usage never seen\)/);
  assert.equal(who([work(0.9, 3 * D, 0.2), unk('personal')]), 'work', 'even one far ahead of its pace');
  const k = pick([work(0.3, 3 * D, 0.95), unk('personal')]);
  assert.equal(k.account, 'personal');
  assert.match(k.reason, /^personal: no account has known room, so the least recently used one whose usage is unknown \(personal usage never seen\); work's 5h window is full/);
  assert.equal(who([unk('work'), unk('personal')], { lastUsed: { personal: NOW - 1000 } }), 'work', 'least recently used');
});

test('the pin overrides the rule', () => {
  const p = pick([work(0.45, 4 * D, 0), personal(0.40, 4 * D)], { mode: 'personal' });
  assert.equal(p.account, 'personal');
  assert.match(p.reason, /^personal: pinned by Devon/);
  assert.equal(who([work(0.5, 3 * D, 0.95), personal(0.1, 3 * D)], { mode: 'work' }), 'work', 'pinned to work even over its 5h ceiling');
});

test('policy from the env: share or percent; bad and retired values are said, never used', () => {
  const logs = [];
  const log = (m) => logs.push(m);
  const p = policyFromEnv({ CASA_ACCOUNT_5H_CEILING: '80', CASA_ACCOUNT_WEEK_CEILING: '0.9', CASA_ACCOUNT_RESERVE: '2', CASA_ACCOUNT_RESERVE_MIN: '10', CASA_ACCOUNT_SESSION_WEEK: '0.02' }, log);
  assert.deepEqual({ ...p }, { ...DEFAULT_POLICY, fiveHourCeiling: 0.8, weekCeiling: 0.9, reservePerSession: 0.02, reserveMs: 10 * 60_000, sessionWeekShare: 0.02 });
  assert.deepEqual(logs, []);
  assert.equal(policyFromEnv({ CASA_ACCOUNT_5H_CEILING: 'lots' }, log).fiveHourCeiling, FIVE_HOUR_CEILING);
  assert.equal(logs.length, 1);
  assert.deepEqual({ ...policyFromEnv({ CASA_ACCOUNT_BURN_H: 'personal=24', CASA_ACCOUNT_FILL_BONUS: '2' }, log) }, { ...DEFAULT_POLICY });
  assert.match(logs.slice(1).join('\n'), /CASA_ACCOUNT_BURN_H/);
  assert.match(logs.slice(1).join('\n'), /CASA_ACCOUNT_FILL_BONUS/);
  assert.deepEqual({ ...policyFromEnv({ CASA_ACCOUNT_ALLOWANCE: 'work=1,stavro=2.5' }, log) }, { ...DEFAULT_POLICY }, 'measured and set in casa since 2026-12-28');
  assert.match(logs.at(-1), /CASA_ACCOUNT_ALLOWANCE does nothing/);
});

test('pace: utilization over the elapsed share of the account\'s OWN week, floored at 6 h; plain words', () => {
  assert.equal(paceOf(0.5, NOW + WEEK / 2, NOW).pace, 1);
  assert.ok(Math.abs(paceOf(0.2, NOW + WEEK / 2, NOW).pace - 0.4) < 1e-9);
  assert.equal(paceOf(0.05, NOW + WEEK - 60_000, NOW).pace, 0.05 * 28, 'a week minutes old reads high, not infinite');
  assert.equal(paceWord(1.05), 'on pace');
  assert.equal(paceWord(1.8), 'ahead');
  assert.equal(paceWord(0.6), 'behind');
});

test('thinSnaps: every reading of the last 6 h, one per 25 min before that, every reset kept', () => {
  const s = [];
  for (let t = NOW - 2 * D; t <= NOW; t += 60_000) s.push({ ts: t, u7: 0.5, r7: 1000 });
  const out = thinSnaps(s, NOW);
  const recent = out.filter((x) => x.ts >= NOW - SNAP_FULL_MS);
  assert.equal(recent.length, SNAP_FULL_MS / 60_000 + 1);
  const old = out.filter((x) => x.ts < NOW - SNAP_FULL_MS);
  for (let i = 1; i < old.length; i += 1) assert.ok(old[i].ts - old[i - 1].ts >= SNAP_THIN_MS);
  assert.equal(old[0].ts, NOW - 2 * D, 'the oldest is kept: the rate window still reaches back');
  // A weekly reset between two thinned readings is kept.
  const r = thinSnaps([{ ts: NOW - D, r7: 1000 }, { ts: NOW - D + 60_000, r7: 1000 + 7 * 86_400 }], NOW);
  assert.equal(r.length, 2);
});

// ------------------------------------------------------------- the book ---

const tok = (c) => 'sk-ant-oat01-' + c.repeat(40);
function book({ busy = {}, statePath = null, probe, names = ['personal', 'work'] } = {}) {
  const clock = { t: NOW };
  const probes = [];
  const b = new AccountBook({
    accounts: names.map((name) => ({ name, tokenFile: `/${name}` })),
    readToken: (n) => tok(n[0].toUpperCase()), statePath, now: () => clock.t, busy: (n) => busy[n] ?? 0, policy: {},
    ...(probe ? { probe: async (n) => { probes.push(n); return probe(n); } } : {}),
  });
  return { b, clock, busy, probes };
}
const R7W = (NOW + 3.5 * D) / 1000;   // work: 2.5 of the 6 days to its target left, line at 58%
const R7P = (NOW + 6 * D) / 1000;
const w = (u7, r7, u5, r5) => ({ five_hour: { utilization: u5, resetsAt: r5 }, seven_day: { utilization: u7, resetsAt: r7 } });
/** What a rate_limit_event on a plan without a 5-hour limit gives (src/normalize.mjs windowsOf): no five_hour key. */
const weekOnly = (u7, r7) => ({ seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });
const in1h = NOW / 1000 + 3600;

test('book: an account with NO 5-hour window is fresh, not stale or unknown, and is never re-probed for it', async () => {
  const { b, clock, probes } = book({ probe: (n) => (n === 'work' ? w(0.5, R7W, 0.2, in1h) : weekOnly(0.1, R7P)) });
  b.note('personal', weekOnly(0.1, R7P));
  b.note('work', w(0.5, R7W, 0.2, in1h));
  const e = b.evaluateNow('personal');
  assert.deepEqual([e.hard, e.fresh, e.u5, e.r5], [false, true, null, null]);
  assert.equal(b.limitOf('personal'), null);
  b.note('personal', { five_hour: null, seven_day: { utilization: 0.1, resetsAt: R7P } });
  assert.equal(b.evaluateNow('personal').fresh, true, 'a null five_hour reads the same');
  clock.t += 10 * 60_000;
  for (let i = 0; i < 5; i += 1) await b.choose();
  await b.freshenStale(1000);
  assert.deepEqual(probes, [], 'no probe loop for a missing 5-hour window');
  assert.match((await b.choose()).reason, /^work: room in its 5h window \(20% used\)/);
  const s = b.summary();
  assert.equal(s.accounts.find((a) => a.name === 'personal').fault, null);
  assert.equal(s.routing.accounts.find((a) => a.name === 'personal').word, 'behind');
  // Past 30 minutes it is stale like any account (by age, never by the 5-hour window): one probe each.
  clock.t += STALE_MS;
  await b.choose();
  assert.deepEqual(probes.sort(), ['personal', 'work']);
  assert.equal(b.evaluateNow('personal').fresh, true);
});

test('book: the pin (worker-account) overrides the rule in pickNow and choose', async () => {
  const { b } = book();
  b.note('personal', weekOnly(0.1, R7P));
  b.note('work', w(0.3, R7W, 0.1, in1h));
  assert.equal(b.pickNow().account, 'work');
  b.setMode('personal');
  assert.equal(b.pickNow().account, 'personal');
  assert.match((await b.choose()).reason, /^personal: pinned by Devon/);
  assert.equal(b.summary().routing, null, 'pinned: nothing is routed');
  b.setMode('auto');
  assert.equal(b.pickNow().account, 'work');
});

test('book: session cost is learned per account from its own readings, from one shared prior', () => {
  const { b, clock, busy } = book();
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  busy.work = 2;
  const r5 = NOW / 1000 + 4 * 3600;
  for (let i = 0; i <= 12; i += 1) { clock.t = NOW + i * 30 * 60_000; b.note('work', w(0.3, R7W, 0.05 + 0.1 * (i % 6), r5)); }
  const c = b.costOf('work');
  assert.ok(c.samples >= 8, `learned from several stretches (${c.samples})`);
  assert.ok(c.cost > COST_PRIOR && c.cost < 0.1, `moves toward 0.1 per session-hour, shrunk by the prior (${c.cost})`);
  assert.ok(COST_K > 0);
  assert.equal(b.costOf('personal').cost, COST_PRIOR, 'one account\'s readings never move another\'s');
});

test('book: evaluateNow carries the 5-hour picture; routing says where the next session goes', () => {
  const { b, clock, busy } = book();
  const r5 = NOW / 1000 + 3 * 3600;
  busy.work = 1;
  b.note('work', w(0.50, R7W, 0.10, r5));
  b.note('personal', weekOnly(0.09, R7P));
  clock.t = NOW + 20 * 60_000;
  b.note('work', w(0.51, R7W, 0.12, r5));
  const e = b.evaluateNow('work');
  assert.equal(e.u5, 0.12);
  assert.equal(e.r5, r5 * 1000);
  assert.equal(e.busy, 1);
  assert.ok(Math.abs(e.burn - 0.06) < 1e-9, '2 points in 20 min = 0.06 of a window per hour');
  let s = b.summary();
  assert.equal(s.routing.next, 'work');
  assert.equal(s.routing.policy.rule, 'five-hour-first');
  assert.equal(s.routing.level, null);
  assert.deepEqual(s.routing.accounts.map((a) => [a.name, a.word]).sort(), [['personal', 'behind'], ['work', 'on pace']]);
  assert.ok(!('forecast' in s), 'the capacity forecast is casa\'s, over every machine');
  // Its window burning fast: the next one goes to personal.
  clock.t += 10 * 60_000;
  b.note('work', w(0.52, R7W, 0.40, r5));
  s = b.summary();
  assert.equal(s.routing.next, 'personal');
  // Nobody has room: no next, said as such.
  b.note('work', w(0.99, R7W, 0.40, r5));
  b.note('personal', weekOnly(0.99, R7P));
  assert.equal(b.summary().routing.next, null);
});

test('book: an older state file (snaps without r5/busy) loads and routes', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'rule-')), 'accounts.json');
  writeFileSync(p, JSON.stringify({ mode: 'auto', snaps: { work: [{ ts: NOW - H, u7: 0.3, r7: R7W, u5: 0.1 }] }, usage: { work: { windows: w(0.3, R7W, 0.1, in1h), at: NOW - 60_000 }, personal: { windows: weekOnly(0.5, R7P), at: NOW - 60_000 } }, sessions: {}, lastUsed: {} }));
  const { b } = book({ statePath: p });
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  assert.equal(b.evaluateNow('work').burn, null);
  assert.equal(b.pickNow().account, 'work');
});

test('book: each NEW session counts for 5 minutes (1.5% of a 5-hour window, 1% of a week); a sticky relaunch does not', () => {
  const { b, clock } = book({ names: ['personal', 'stavro', 'work'] });
  b.note('personal', weekOnly(0.4, R7P));
  b.note('stavro', weekOnly(0.4, R7P + 1800));
  b.note('work', w(0.3, R7W, 0.88, NOW / 1000 + 600));
  assert.equal(b.pickNow().account, 'work', 'its window ends in 10 min');
  b.setSessionAccount('s1', 'work');
  b.setSessionAccount('s1', 'work');   // the same session relaunched: no new load
  assert.equal(b.evaluateNow('work').reserved, RESERVE_PER_SESSION);
  b.setSessionAccount('s2', 'work');
  b.setSessionAccount('s3', 'work');
  // 88% + 4.5% is over the ceiling; the two others then take turns.
  const got = [];
  for (let i = 4; i < 10; i += 1) { const r = b.pickNow(); if (i === 4) assert.match(r.reason, /counting 5% just started/); got.push(r.account); b.setSessionAccount(`s${i}`, r.account); }
  assert.deepEqual([got.filter((x) => x === 'personal').length, got.filter((x) => x === 'stavro').length], [3, 3], got.join(' '));
  clock.t += RESERVE_MS + 1;
  assert.equal(b.evaluateNow('work').reserved, 0);
  assert.equal(b.pickNow().account, 'work', 'the reservation lapses');
});

test('book: a NEW WORKER prefers 5-hour headroom (85%); a phone session keeps 92%; none under 85% falls back (2026-12-10)', async () => {
  const { b } = book();
  b.note('work', w(0.2, R7W, 0.88, NOW / 1000 + 300));
  b.note('personal', weekOnly(0.1, R7P));
  assert.equal(b.pickNow().account, 'work', 'a phone session: 88% is under the 92% ceiling');
  const c = await b.choose();
  assert.equal(c.account, 'personal', 'a worker would meet work\'s 5h limit mid-task');
  assert.match(c.reason, /work's 5h window is full \(88%.*ceiling 85%\)/);
  b.note('personal', weekOnly(0.98, R7P));
  assert.equal((await b.choose()).account, 'work', 'the ordinary ceilings decide rather than refusing the worker');
});

test('book: an account without a 5-hour window REFUSED on one counts as full until its reset, through later readings and a restart', () => {
  const statePath = join(mkdtempSync(join(tmpdir(), 'rule-')), 'accounts.json');
  const names = ['personal', 'stavro'];
  const a = book({ statePath, names });
  a.b.note('personal', weekOnly(0.1, R7P));
  a.b.note('stavro', weekOnly(0.5, R7P + 86_400));
  assert.equal(a.b.pickNow().account, 'personal');
  a.b.noteLimit('personal', { resetsAt: in1h, type: 'five_hour' });
  assert.equal(a.b.pickNow().account, 'stavro');
  a.b.note('personal', weekOnly(0.1, R7P));   // the next reading shows no 5-hour window
  assert.equal(a.b.atLimit('personal'), true);
  assert.deepEqual(a.b.summary().accounts.find((x) => x.name === 'personal').limit, { window: 'five_hour', until: in1h * 1000 });
  const c = book({ statePath, names });
  assert.equal(c.b.pickNow().account, 'stavro', 'kept over a restart');
  c.clock.t = in1h * 1000 + 1;
  assert.equal(c.b.limitOf('personal'), null);
  assert.equal(c.b.pickNow().account, 'personal');
});
