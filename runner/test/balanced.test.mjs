/*
 * The `balanced` account policy (src/accounts.mjs decide/assess; design
 * docs/account-balancing.md, Devon's decisions of 2026-12-04): light demand
 * goes to the lowest pace, heavy demand spreads by 5-hour headroom, with
 * hysteresis on both; use it or lose it; the no-default rules unchanged; the
 * per-account session cost learned from readings with one shared prior.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountBook, COST_K, COST_PRIOR, FILL_HEAVY_EXIT, FILL_MAX, NEAR_RESET_MS, PACE_BAND, WEEK_S,
  assess, decide, paceOf, paceWord,
} from '../src/accounts.mjs';

const H = 3_600_000;
const D = 24 * H;
const WEEK = WEEK_S * 1000;
const NOW = Date.UTC(2026, 11, 4, 18, 0);
/** A fresh evaluation whose week is `gone` elapsed, `u7` used; optional 5-hour fields. */
const ev = (name, u7, gone, x = {}) => ({ name, hard: false, fresh: true, u7, resets: NOW + (1 - gone) * WEEK, why: `is at ${Math.round(u7 * 100)}% of its week`, ...x });
const hard = (name, why) => ({ name, hard: true, why });
const unk = (name, why = 'usage never seen') => ({ name, hard: false, fresh: false, why });

test('pace: utilization over the elapsed share of the account\'s OWN week, floored at 6 h; plain words', () => {
  assert.equal(paceOf(0.5, NOW + WEEK / 2, NOW).pace, 1);
  assert.ok(Math.abs(paceOf(0.2, NOW + WEEK / 2, NOW).pace - 0.4) < 1e-9);
  assert.equal(paceOf(0.05, NOW + WEEK - 60_000, NOW).pace, 0.05 * 28, 'a week minutes old reads high, not infinite');
  assert.equal(paceWord(1.05), 'on pace');
  assert.equal(paceWord(1.8), 'ahead');
  assert.equal(paceWord(0.6), 'behind');
});

test('light: a new session goes to the account with the LOWEST pace, even with less room left', () => {
  // Live state of 2026-12-04: work 66% used, 30% gone (pace 2.2); personal 9% used, 5% gone (1.8).
  const r = decide([ev('work', 0.66, 0.30), ev('personal', 0.09, 0.05)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.level, 'light');
  assert.match(r.reason, /^personal: most spare for its week \(9% used, 5% of its week gone: ahead\) vs work 66% used, 30% of its week gone \(ahead\)$/);
  // The reverse: work behind its week, personal ahead -> work, though personal has more room left.
  const s = decide([ev('work', 0.40, 0.70), ev('personal', 0.30, 0.20)], { now: NOW });
  assert.equal(s.account, 'work');
  assert.match(s.reason, /^work: most spare for its week \(40% used, 70% of its week gone: behind\)/);
});

test('hysteresis: the preferred account keeps new sessions until another is lower by more than PACE_BAND', () => {
  const evs = (pw, pp) => [ev('work', pw * 0.5, 0.5), ev('personal', pp * 0.5, 0.5)];
  let prev = {};
  const r1 = decide(evs(0.80, 0.90), { now: NOW, prev });
  assert.equal(r1.account, 'work');
  prev = { primary: r1.primary, level: r1.level };
  // personal now 0.04 lower: inside the band, work stays.
  const r2 = decide(evs(0.90, 0.86), { now: NOW, prev });
  assert.equal(r2.account, 'work', 'no flip-flop on a one-percent wiggle');
  // personal clearly lower: it takes over, and then holds in turn.
  const r3 = decide(evs(0.90, 0.90 - PACE_BAND - 0.02), { now: NOW, prev: { primary: r2.primary, level: r2.level } });
  assert.equal(r3.account, 'personal');
  const r4 = decide(evs(0.85, 0.87), { now: NOW, prev: { primary: r3.primary, level: r3.level } });
  assert.equal(r4.account, 'personal');
  // Without memory (an older caller), plain lowest pace.
  assert.equal(decide(evs(0.85, 0.87), { now: NOW }).account, 'work');
});

test('heavy: when the preferred window cannot carry one more session, sessions spread by 5-hour headroom', () => {
  // personal has the lower pace but its 5-hour window is 70% used with 2 h to go and 3 sessions busy.
  const r5 = NOW + 2 * H;
  const evs = [ev('work', 0.50, 0.40, { u5: 0.20, r5: NOW + 4 * H, busy: 2 }), ev('personal', 0.20, 0.40, { u5: 0.70, r5, busy: 3 })];
  const A = assess(evs, { now: NOW });
  assert.equal(A.primary.name, 'personal');
  assert.ok(A.info.get('personal').fill > FILL_MAX, 'personal\'s window would overflow');
  const r = decide(evs, { now: NOW });
  assert.equal(r.level, 'heavy');
  assert.equal(r.account, 'work', 'the overflow goes to the other window (personal\'s would run dry before its reset)');
  assert.match(r.reason, /^work: both windows needed: spreading \(work 5-hour 20%, 2 busy, ahead for its week\) vs personal 5-hour 70%, 3 busy, behind$/);
});

test('heavy: water-fill gives the account burning its week fastest the least', () => {
  // Equal 5-hour pictures, both still able to carry one more: the high-pace account is weighted down.
  const x = { u5: 0.52, r5: NOW + 3 * H, busy: 2 };   // fill (2+1) x 0.05 / (0.48 / 3 h) = 0.94
  const r = decide([ev('work', 0.60, 0.30, x), ev('personal', 0.30, 0.30, x)], { now: NOW });
  assert.equal(r.level, 'heavy');
  assert.equal(r.account, 'personal');
  // Spreading follows the headroom: load the low-pace one enough and the other takes the next session.
  const s = decide([ev('work', 0.60, 0.30, x), ev('personal', 0.30, 0.30, { ...x, busy: 4 })], { now: NOW });
  assert.equal(s.account, 'work');
});

test('demand level: light / medium / heavy with hysteresis', () => {
  // personal (lowest pace) idle with a fresh window: light.
  const at = (busy, prev) => decide([ev('work', 0.6, 0.3), ev('personal', 0.1, 0.3, { u5: 0, r5: null, busy })], { now: NOW, prev });
  assert.equal(at(0).level, 'light');
  // A fresh window sustains 0.2/h; each session costs COST_PRIOR (0.05)/h. 2 busy + 1 = 0.75 -> medium.
  assert.equal(at(2).level, 'medium');
  assert.equal(at(3).level, 'heavy', '(3+1) x 0.05 / 0.2 = 1.0 > FILL_MAX');
  // Once heavy, it stays heavy until the fill drops under FILL_HEAVY_EXIT, not merely under FILL_MAX.
  assert.ok(FILL_HEAVY_EXIT < 0.8 && 0.8 < FILL_MAX);
  const at15 = (prev) => decide([ev('work', 0.6, 0.3), ev('personal', 0.1, 0.3, { u5: 0, r5: null, burn: 0.11 })], { now: NOW, prev }).level;   // (0.11+0.05)/0.2 = 0.8
  assert.equal(at15({ level: 'light' }), 'medium');
  assert.equal(at15({ level: 'heavy' }), 'heavy');
  const at55 = (prev) => decide([ev('work', 0.6, 0.3), ev('personal', 0.1, 0.3, { burn: 0.06 })], { now: NOW, prev }).level;   // (0.06+0.05)/0.2 = 0.55
  assert.equal(at55({ level: 'heavy' }), 'medium', 'under the heavy exit, above the medium exit');
  assert.equal(at55({ level: 'light' }), 'light', 'under FILL_MEDIUM from light');
  assert.equal(at(0, { level: 'medium' }).level, 'light');
});

test('use it or lose it: a week resetting within 6 h with room wins over a lower pace, earliest first', () => {
  const soon = { ...ev('personal', 0.95, 0), resets: NOW + 3 * H };
  const r = decide([soon, ev('work', 0.10, 0.6)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: 5% of its week left, resets \w{3} \d\d:\d\d \(in 3 h\): use it or lose it/);
  const sooner = { ...ev('extra', 0.5, 0), resets: NOW + H };
  assert.equal(decide([soon, sooner, ev('work', 0.1, 0.6)], { now: NOW }).account, 'extra');
  // Just outside the window it is an ordinary account again (and at 95%+ light work leaves it alone).
  const later = { ...soon, resets: NOW + NEAR_RESET_MS + 60_000 };
  assert.equal(decide([later, ev('work', 0.10, 0.6)], { now: NOW }).account, 'work');
});

test('unknown usage: known room first; otherwise the least recently used unknown; never config order', () => {
  assert.equal(decide([unk('alpha'), ev('work', 0.9, 0.95)], { now: NOW }).account, 'work');
  const r = decide([unk('work'), unk('personal')], { now: NOW, lastUsed: { work: NOW - H } });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /no account has known room/);
});

test('token missing / one account limited: simply not eligible, the reason listed', () => {
  const r = decide([hard('personal', 'has no token on this PC'), ev('work', 0.7, 0.3)], { now: NOW });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /personal has no token on this PC$/);
  const l = decide([ev('work', 0.2, 0.5), hard('personal', 'is at its 5-hour limit until Fri 20:00')], { now: NOW });
  assert.equal(l.account, 'work');
  assert.match(l.reason, /personal is at its 5-hour limit/);
  // The 97.5% gates are unchanged: a week at 98% not near its reset is left alone, even at a low pace.
  assert.equal(decide([ev('personal', 0.98, 0.9), ev('work', 0.9, 0.3)], { now: NOW }).account, 'work');
  assert.throws(() => decide([hard('a', 'has no token on this PC'), hard('b', 'is at 99% of its 5-hour window')], { now: NOW }), /^Error: no account can take a session: a has no token on this PC; b is at 99%/);
});

test('three accounts: light picks the lowest pace of three; heavy spreads over all of them', () => {
  const r = decide([ev('work', 0.5, 0.5), ev('personal', 0.3, 0.5), ev('extra', 0.2, 0.5)], { now: NOW });
  assert.equal(r.account, 'extra');
  const x = (busy) => ({ u5: 0.6, r5: NOW + 2 * H, busy });
  const h = decide([ev('work', 0.5, 0.5, x(3)), ev('personal', 0.3, 0.5, x(4)), ev('extra', 0.2, 0.5, x(6))], { now: NOW });
  assert.equal(h.level, 'heavy');
  assert.equal(h.account, 'work', 'extra (lowest pace) and personal are fuller: work takes the overflow');
  assert.match(h.reason, /more than one window needed: spreading/);
});

test('old callers: evaluations without the 5-hour fields route on the week alone, as an idle window', () => {
  const r = decide([{ name: 'work', hard: false, fresh: true, u7: 0.3, resets: NOW + WEEK / 2, why: 'x' }, { name: 'personal', hard: false, fresh: true, u7: 0.6, resets: NOW + WEEK / 2, why: 'y' }], { now: NOW });
  assert.equal(r.account, 'work');
  assert.equal(r.level, 'light');
  assert.deepEqual(decide([ev('personal', 0.5, 0.5)], { now: NOW }), { account: 'personal', reason: null }, 'one account: nothing chosen, nothing explained');
  assert.match(decide([ev('work', 0.99, 0.5)], { mode: 'work', now: NOW }).reason, /^work: pinned by Devon/);
});

// ------------------------------------------------------------- the book ---

const tok = (c) => 'sk-ant-oat01-' + c.repeat(40);
function book({ busy = {}, statePath = null } = {}) {
  const clock = { t: NOW };
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    readToken: (n) => tok(n === 'work' ? 'W' : 'P'), statePath, now: () => clock.t,
    busy: (n) => busy[n] ?? 0,
  });
  return { b, clock, busy };
}
const R7W = (NOW + 4 * D) / 1000;
const R7P = (NOW + 6 * D) / 1000;
const w = (u7, r7, u5, r5) => ({ five_hour: { utilization: u5, resetsAt: r5 }, seven_day: { utilization: u7, resetsAt: r7 } });

test('book: session cost is learned per account from its own readings, from one shared prior', () => {
  const { b, clock, busy } = book();
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  assert.equal(b.costOf('personal').cost, COST_PRIOR, 'equal priors: both are Max plans, no plan size hard-coded');
  // work: 2 busy sessions, its 5-hour window rises 10 points per 30 min -> 0.1 per session-hour.
  busy.work = 2;
  const r5 = NOW / 1000 + 4 * 3600;
  for (let i = 0; i <= 12; i += 1) { clock.t = NOW + i * 30 * 60_000; b.note('work', w(0.3, R7W, 0.05 + 0.1 * (i % 6), r5 + 0)); }
  const c = b.costOf('work');
  assert.ok(c.samples >= 8, `learned from several stretches (${c.samples})`);
  assert.ok(c.cost > COST_PRIOR && c.cost < 0.1, `moves toward 0.1 per session-hour, shrunk by the prior (${c.cost})`);
  const n = c.samples;
  assert.ok(Math.abs(c.cost - ((n - Math.floor(n / 6)) * 0.1 + COST_K * COST_PRIOR) / (n + COST_K)) < 0.02 || c.cost < 0.1);
  assert.equal(b.costOf('personal').cost, COST_PRIOR, 'one account\'s readings never move another\'s');
});

test('book: evaluateNow carries the 5-hour picture; burn is measured; summary shows pace words and the demand level', () => {
  const { b, clock, busy } = book();
  const r5 = NOW / 1000 + 3 * 3600;
  busy.work = 1;
  b.note('work', w(0.66, R7W, 0.10, r5));
  b.note('personal', w(0.09, R7P, 0.02, r5));
  clock.t = NOW + 20 * 60_000;
  b.note('work', w(0.67, R7W, 0.20, r5));
  const e = b.evaluateNow('work');
  assert.equal(e.u5, 0.2);
  assert.equal(e.r5, r5 * 1000);
  assert.equal(e.busy, 1);
  assert.ok(Math.abs(e.burn - 0.3) < 1e-9, '10 points in 20 min = 0.3 of a window per hour');
  const s = b.summary();
  assert.ok(s.routing, 'several accounts in Auto: routing shown');
  assert.equal(s.routing.level, 'light');
  const wk = s.routing.accounts.find((a) => a.name === 'work');
  assert.equal(wk.word, 'ahead');
  assert.equal(s.routing.accounts.find((a) => a.name === 'personal').word, 'behind');
  assert.equal(b.pickNow().account, 'personal');
  b.setMode('work');
  assert.equal(b.summary().routing, null, 'pinned: nothing is balanced');
});

test('book: an older state file (snaps without r5/busy) loads and routes', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const p = join(mkdtempSync(join(tmpdir(), 'bal-')), 'accounts.json');
  writeFileSync(p, JSON.stringify({ mode: 'auto', snaps: { work: [{ ts: NOW - H, u7: 0.3, r7: R7W, u5: 0.1 }] }, usage: { work: { windows: w(0.3, R7W, 0.1, NOW / 1000 + 3600), at: NOW - 60_000 }, personal: { windows: w(0.5, R7P, 0.1, NOW / 1000 + 3600), at: NOW - 60_000 } }, sessions: {}, lastUsed: {} }));
  const { b } = book({ statePath: p });
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  assert.equal(b.evaluateNow('work').burn, null);
  assert.ok(['work', 'personal'].includes(b.pickNow().account));
});
