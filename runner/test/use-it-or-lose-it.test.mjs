/*
 * The use-it-or-lose-it account policy (src/accounts.mjs decide; Devon, 2026-12-09):
 * new sessions go to the account whose unused week must be burned fastest by ITS OWN
 * reset (pressure), work gets a soft bonus while its 5-hour window is nearly empty,
 * hard gates are the 5h (92%) and weekly (97%) ceilings. Also: the in-memory start
 * reservation, the env policy, an account with no 5-hour window is never "unknown"
 * or re-probed for it; the pin overrides; the per-account pace and session cost the
 * Usage cards show.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountBook, COST_K, COST_PRIOR, DEFAULT_POLICY, FILL_ACCOUNT, FILL_BONUS, FILL_FLOOR, FILL_MIN_PRESSURE, FIVE_HOUR_CEILING,
  NEAR_RESET_CEILING_MS, RESERVE_MS, RESERVE_PER_SESSION, STALE_MS, WASTE_MIN_UNUSED, WASTE_WINDOW_MS, WEEK_CEILING, WEEK_CEILING_NEAR_RESET, WEEK_S, decide, dur, paceOf, paceWord, policyFromEnv, pressureOf,
} from '../src/accounts.mjs';

const H = 3_600_000;
const D = 24 * H;
const WEEK = WEEK_S * 1000;
const NOW = Date.UTC(2026, 11, 9, 18, 0);
/** A fresh evaluation resetting in `left` ms, `u7` used; optional 5-hour fields. */
const ev = (name, u7, left, x = {}) => ({ name, hard: false, fresh: true, u7, resets: NOW + left, why: `is at ${Math.round(u7 * 100)}% of its week`, ...x });
const hard = (name, why) => ({ name, hard: true, why });
const unk = (name, why = 'usage never seen') => ({ name, hard: false, fresh: false, why });
/** Personal on Ultra: no 5-hour fields at all. */
const ultra = (u7, left) => ev('personal', u7, left, { u5: null, r5: null });
/** Work with a live 5-hour window at `u5` (resetting in 2 h). */
const work = (u7, left, u5, x = {}) => ev('work', u7, left, { u5, r5: NOW + 2 * H, ...x });

test('constants and pressure: unused week over the share of the week still to run', () => {
  assert.equal(FILL_ACCOUNT, 'work');
  assert.equal(FIVE_HOUR_CEILING, 0.92);
  assert.equal(WEEK_CEILING, 0.97);
  assert.equal(FILL_FLOOR, 0.30);
  assert.equal(FILL_BONUS, 1.5);
  assert.equal(FILL_MIN_PRESSURE, 0.7);
  assert.equal(RESERVE_PER_SESSION, 0.015);
  assert.equal(RESERVE_MS, 5 * 60_000);
  assert.equal(WASTE_WINDOW_MS, 24 * H);
  assert.equal(WASTE_MIN_UNUSED, 0.02);
  assert.equal(NEAR_RESET_CEILING_MS, 12 * H);
  assert.equal(WEEK_CEILING_NEAR_RESET, 0.995);
  assert.deepEqual(policyFromEnv({}), { ...DEFAULT_POLICY });
  assert.equal(pressureOf(0.5, NOW + WEEK / 2, NOW), 1, 'half used, half left: on pace');
  assert.ok(Math.abs(pressureOf(0.56, NOW + 38 * H, NOW) - 0.44 / (38 / 168)) < 1e-9);
  assert.ok(Number.isFinite(pressureOf(0.5, NOW, NOW)), 'at its reset: high, never infinite');
  assert.equal(dur(16 * H), '16 h');
  assert.equal(dur(6 * D + 23 * H), '6 d 23 h');
  assert.equal(dur(40 * 60_000), '40 min');
});

test("Devon's Thursday example: personal 75% resetting in 16 h vs work 50% in 6 days -> personal, work conserved", () => {
  const r = decide([work(0.50, 6 * D, 0.10), ultra(0.75, 16 * H)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: its week resets in 16 h with 25% unused (work conserved: 50% unused, resets in 6 d; needs 2.63x pace vs 0.58x)');
});

test("today's real numbers: work 2% with 7 days left, 5h empty; personal 56% with 38 h left -> personal (the bonus does not override)", () => {
  const r = decide([work(0.02, 7 * D - H, 0), ultra(0.56, 38 * H)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: its week resets in 38 h with 44% unused \(work conserved: 98% unused, resets in 6 d 23 h; needs 1\.95x pace vs 0\.99x\)$/);
});

test('near tie with work\'s 5h window empty -> work (the soft bonus); the same with work\'s 5h half used -> personal', () => {
  const r = decide([work(0.45, 4 * D, 0), ultra(0.40, 4 * D)], { now: NOW });
  assert.equal(r.account, 'work');
  assert.equal(r.reason, 'work: its 5h window is empty and its week is on pace, so work fills it first (needs 0.96x pace vs personal 1.05x)');
  assert.match(decide([work(0.45, 4 * D, 0.12), ultra(0.40, 4 * D)], { now: NOW }).reason, /^work: its 5h window is only 12% used/);
  assert.equal(decide([work(0.45, 4 * D, 0.5), ultra(0.40, 4 * D)], { now: NOW }).account, 'personal');
  // No bonus when work's own week is being spent too fast (pressure under 0.7), even with an empty 5h window.
  assert.equal(decide([work(0.80, 4 * D, 0), ultra(0.70, 5 * D)], { now: NOW }).account, 'personal');
  // A 5-hour window that has reset counts as empty.
  assert.equal(decide([work(0.45, 4 * D, 0.95, { r5: NOW - 60_000 }), ultra(0.40, 4 * D)], { now: NOW }).account, 'work');
  // Work clearly behind its week wins on pressure alone, saying personal is conserved.
  const w = decide([work(0.20, 2 * D, 0.6), ultra(0.30, 5 * D)], { now: NOW });
  assert.equal(w.account, 'work');
  assert.match(w.reason, /^work: its week resets in 2 d with 80% unused \(personal conserved/);
});

test("Devon's 2026-12-10 case: personal 9% unused resetting in 9 h vs work 3% used with 6 days left, 5h 1% -> personal (no fill bonus while personal would waste)", () => {
  const evs = [work(0.03, 6 * D, 0.01), ultra(0.91, 9 * H)];
  const r = decide(evs, { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: resets in 9 h with 9% unused, wasting it otherwise; work conserved (needs 1.68x pace vs work 1.13x, its 5h fill preference set aside)');
  // The bonus alone would have flipped it (1.13 x 1.5 = 1.70 > 1.68): with personal's reset beyond 24 h it applies again.
  assert.ok(pressureOf(0.03, NOW + 6 * D, NOW) * FILL_BONUS > pressureOf(0.91, NOW + 9 * H, NOW));
  const far = decide([work(0.03, 6 * D, 0.01), ultra(0.78, 25 * H)], { now: NOW });
  assert.ok(pressureOf(0.78, NOW + 25 * H, NOW) < pressureOf(0.03, NOW + 6 * D, NOW) * FILL_BONUS);
  assert.equal(far.account, 'work', 'outside the 24 h window the soft fill preference is back');
  // 2% or less unused at personal's reset is not worth setting the preference aside for.
  assert.equal(decide([work(0.45, 4 * D, 0), ultra(0.981, 3 * H)], { now: NOW }).account, 'work');
  // Work's raw pressure higher than the wasting account's: work still (the preference is off, pressure is not).
  const w2 = decide([work(0.03, 6 * D, 0.01), ultra(0.97, 10 * H)], { now: NOW });
  assert.equal(w2.account, 'work');
  assert.match(w2.reason, /^work: its week resets in 6 d with 97% unused \(personal conserved/);
  // Configurable: a 6 h waste window gives work its bonus back at 9 h.
  assert.equal(decide(evs, { now: NOW, policy: policyFromEnv({ CASA_ACCOUNT_WASTE_H: '6' }) }).account, 'work');
  // No fill account involved: unaffected.
  assert.equal(decide([work(0.03, 6 * D, 0.6), ultra(0.91, 9 * H)], { now: NOW }).account, 'personal');
});

test('near its reset (< 12 h) an account may use its week up to 99.5%; the 5h ceiling still applies', () => {
  // Personal 98% used resetting in 3 h: over the usual 97%, under 99.5% this close -> it takes the session.
  const r = decide([work(0.5, 4 * D, 0.5), ultra(0.98, 3 * H)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: its week resets in 3 h with 2% unused, its ceiling raised to 99.5% this close to its reset (work conserved: 50% unused, resets in 4 d; needs 1.12x pace vs 0.88x)');
  // 13 h from its reset the usual 97% ceiling holds.
  assert.match(decide([work(0.5, 4 * D, 0.5), ultra(0.98, 13 * H)], { now: NOW }).reason, /^work: personal's week is nearly used \(98%, ceiling 97%\)/);
  // At 99.5% even near the reset: over.
  assert.throws(() => decide([work(0.5, 4 * D, 0.95), ultra(0.996, 3 * H)], { now: NOW }), /personal's week is nearly used \(100%, ceiling 99\.5%\)/);
  // Work near its reset: the raised week ceiling, but its 5h ceiling still holds.
  assert.equal(decide([work(0.98, 3 * H, 0.5), ultra(0.5, 5 * D)], { now: NOW }).account, 'work');
  assert.match(decide([work(0.98, 3 * H, 0.95), ultra(0.5, 5 * D)], { now: NOW }).reason, /^personal: work's 5h window is full \(95%, ceiling 92%\)/);
  // Configurable.
  const p = policyFromEnv({ CASA_ACCOUNT_NEAR_RESET_H: '2', CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET: '99' });
  assert.equal(p.nearResetMs, 2 * H);
  assert.equal(p.weekCeilingNearReset, 0.99);
  assert.equal(decide([work(0.5, 4 * D, 0.5), ultra(0.98, 3 * H)], { now: NOW, policy: p }).account, 'work');
});

test('work 5h at 95% (or at the 92% ceiling) -> personal; work weekly 98% -> personal', () => {
  const r = decide([work(0.30, 3 * D, 0.95), ultra(0.30, 5 * D)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, "personal: work's 5h window is full (95%, ceiling 92%), so personal (its week resets in 5 d with 70% unused)");
  assert.equal(decide([work(0.30, 6 * D, 0.92), ultra(0.9, 6 * D)], { now: NOW }).account, 'personal', 'the ceiling itself is full');
  const k = decide([work(0.98, D, 0.1), ultra(0.6, 2 * D)], { now: NOW });
  assert.equal(k.account, 'personal');
  assert.match(k.reason, /^personal: work's week is nearly used \(98%, ceiling 97%\)/);
  // And the other way: personal at its weekly ceiling (more than 12 h from its reset) -> work.
  assert.equal(decide([work(0.7, 2 * D, 0.6), ultra(0.98, 13 * H)], { now: NOW }).account, 'work');
});

test('both over a ceiling (or exhausted) -> refused with a clear message', () => {
  assert.throws(() => decide([work(0.3, 3 * D, 0.95), ultra(0.98, D)], { now: NOW }),
    /^Error: no account can take a session: work's 5h window is full \(95%, ceiling 92%\); personal's week is nearly used \(98%, ceiling 97%\)$/);
  assert.throws(() => decide([hard('work', 'is at its 5-hour limit until Mon 21:00'), hard('personal', 'has used its whole 7-day window')], { now: NOW }),
    /^Error: no account can take a session: work is at its 5-hour limit until Mon 21:00; personal has used its whole 7-day window$/);
});

test('no token on this PC: that account is simply unavailable', () => {
  const a = decide([work(0.3, 3 * D, 0.4), hard('personal', 'has no token on this PC')], { now: NOW });
  assert.equal(a.account, 'work');
  assert.equal(a.reason, 'work: personal has no token on this PC, so work (its week resets in 3 d with 70% unused)');
  assert.equal(decide([hard('work', 'has no token on this PC'), ultra(0.1, 3 * D)], { now: NOW }).account, 'personal');
  assert.throws(() => decide([work(0.3, 3 * D, 0.95), hard('personal', 'has no token on this PC')], { now: NOW }), /work's 5h window is full/);
});

test('unknown usage is never counted as room: the account with known room, said; only with none known, the unknown one', () => {
  const r = decide([unk('work'), ultra(0.4, 3 * D)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, "personal: work's usage is unknown (usage never seen), so personal (its week resets in 3 d with 60% unused)");
  assert.equal(decide([work(0.3, 3 * D, 0.2), unk('personal')], { now: NOW }).account, 'work');
  // Work over its ceiling, personal unknown: the unknown one, said plainly (its probe already ran).
  const k = decide([work(0.3, 3 * D, 0.95), unk('personal')], { now: NOW });
  assert.equal(k.account, 'personal');
  assert.match(k.reason, /^personal: no account has known room, so the least recently used one whose usage is unknown \(personal usage never seen\); work's 5h window is full/);
  const u = decide([unk('work', 'usage unknown for 45 min (checks capped at 2/hour)'), unk('personal')], { now: NOW, lastUsed: { personal: NOW - 1000 } });
  assert.equal(u.account, 'work', 'least recently used (never used counts as oldest)');
});

test('reservation: sessions just started count as extra 5-hour load, for the gate and for the floor', () => {
  const r = decide([work(0.3, 3 * D, 0.89, { reserved: 0.03 }), ultra(0.5, 3 * D)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, "personal: work's 5h window is full (92%, counting 3% just started, ceiling 92%), so personal (its week resets in 3 d with 50% unused)");
  // 28% + 3% reserved is over the 30% floor: no bonus, so the near tie goes to personal.
  assert.equal(decide([work(0.45, 4 * D, 0.28), ultra(0.40, 4 * D)], { now: NOW }).account, 'work');
  assert.equal(decide([work(0.45, 4 * D, 0.28, { reserved: 0.03 }), ultra(0.40, 4 * D)], { now: NOW }).account, 'personal');
});

test('the pin overrides the policy', () => {
  const evs = [work(0.45, 4 * D, 0), ultra(0.40, 4 * D)];
  assert.equal(decide(evs, { now: NOW }).account, 'work');
  const p = decide(evs, { mode: 'personal', now: NOW });
  assert.equal(p.account, 'personal');
  assert.match(p.reason, /^personal: pinned by Devon/);
  assert.equal(decide([work(0.5, 3 * D, 0.95), ultra(0.1, 3 * D)], { mode: 'work', now: NOW }).account, 'work', 'pinned to work even over its 5h ceiling');
});

test('policy: from the env (share or percent), bad values ignored with a log line; passed to decide', () => {
  const logs = [];
  const p = policyFromEnv({ CASA_ACCOUNT_5H_CEILING: '80', CASA_ACCOUNT_WEEK_CEILING: '0.9', CASA_ACCOUNT_RESERVE: '2', CASA_ACCOUNT_RESERVE_MIN: '10', CASA_ACCOUNT_5H_FLOOR: '50', CASA_ACCOUNT_FILL_BONUS: '2', CASA_ACCOUNT_FILL_MIN_PRESSURE: '0.5' }, (m) => logs.push(m));
  assert.deepEqual({ ...p }, { fill: 'work', fiveHourCeiling: 0.8, workerFiveHourCeiling: 0.85, weekCeiling: 0.9, reservePerSession: 0.02, reserveMs: 10 * 60_000, fillFloor: 0.5, fillBonus: 2, fillMinPressure: 0.5, wasteWindowMs: 24 * H, wasteMinUnused: 0.02, nearResetMs: 12 * H, weekCeilingNearReset: 0.995 });
  assert.deepEqual(logs, []);
  const q = policyFromEnv({ CASA_ACCOUNT_5H_CEILING: 'lots', CASA_ACCOUNT_FILL: 'Bad Name', CASA_ACCOUNT_FILL_BONUS: '0.5' }, (m) => logs.push(m));
  assert.equal(q.fiveHourCeiling, FIVE_HOUR_CEILING);
  assert.equal(q.fill, 'work');
  assert.equal(q.fillBonus, FILL_BONUS);
  assert.equal(logs.length, 3);
  assert.equal(decide([work(0.3, 3 * D, 0.85), ultra(0.1, 6 * D)], { now: NOW, policy: p }).account, 'personal', '85% is over an 80% ceiling');
  assert.equal(decide([work(0.3, 3 * D, 0.85), ultra(0.1, 6 * D)], { now: NOW }).account, 'work');
});

test('no fill account on this box: pressure alone; one account: nothing to choose', () => {
  assert.equal(decide([ev('alpha', 0.6, 3 * D), ev('beta', 0.3, 3 * D)], { now: NOW }).account, 'beta');
  assert.deepEqual(decide([ev('work', 0.9, D)], { now: NOW }), { account: 'work', reason: null });
});

test('pace: utilization over the elapsed share of the account\'s OWN week, floored at 6 h; plain words', () => {
  assert.equal(paceOf(0.5, NOW + WEEK / 2, NOW).pace, 1);
  assert.ok(Math.abs(paceOf(0.2, NOW + WEEK / 2, NOW).pace - 0.4) < 1e-9);
  assert.equal(paceOf(0.05, NOW + WEEK - 60_000, NOW).pace, 0.05 * 28, 'a week minutes old reads high, not infinite');
  assert.equal(paceWord(1.05), 'on pace');
  assert.equal(paceWord(1.8), 'ahead');
  assert.equal(paceWord(0.6), 'behind');
});

// ------------------------------------------------------------- the book ---

const tok = (c) => 'sk-ant-oat01-' + c.repeat(40);
function book({ busy = {}, statePath = null, probe } = {}) {
  const clock = { t: NOW };
  const probes = [];
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    readToken: (n) => tok(n === 'work' ? 'W' : 'P'), statePath, now: () => clock.t,
    busy: (n) => busy[n] ?? 0,
    ...(probe ? { probe: async (n) => { probes.push(n); return probe(n); } } : {}),
  });
  return { b, clock, busy, probes };
}
const R7W = (NOW + 3.5 * D) / 1000;   // work: half its week gone, line at 49%
const R7P = (NOW + 6 * D) / 1000;
const w = (u7, r7, u5, r5) => ({ five_hour: { utilization: u5, resetsAt: r5 }, seven_day: { utilization: u7, resetsAt: r7 } });
/** What a rate_limit_event on the Ultra plan gives (src/normalize.mjs windowsOf): no five_hour key. */
const weekOnly = (u7, r7) => ({ seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });

test('book: personal with NO 5-hour window is fresh, not stale or unknown, and is never re-probed for it', async () => {
  const { b, clock, probes } = book({ probe: (n) => (n === 'work' ? w(0.6, R7W, 0.2, NOW / 1000 + 3600) : weekOnly(0.1, R7P)) });
  b.note('personal', weekOnly(0.1, R7P));
  b.note('work', w(0.6, R7W, 0.2, NOW / 1000 + 3600));
  const e = b.evaluateNow('personal');
  assert.equal(e.hard, false);
  assert.equal(e.fresh, true, 'a missing 5-hour window is not "unknown"');
  assert.equal(e.u5, null);
  assert.equal(e.r5, null);
  assert.equal(b.limitOf('personal'), null);
  // A null five_hour (not just absent) reads the same.
  b.note('personal', { five_hour: null, seven_day: { utilization: 0.1, resetsAt: R7P } });
  assert.equal(b.evaluateNow('personal').fresh, true);
  // Inside the 30 minutes nothing is probed, however often a session is picked.
  clock.t += 10 * 60_000;
  for (let i = 0; i < 5; i += 1) await b.choose();
  await b.freshenStale(1000);
  assert.deepEqual(probes, [], 'no probe loop for a missing 5-hour window');
  // Work (60% used, half its week left: 0.8x, 5h only 20% used: x1.5) vs personal (10% used, 6 days left: 1.05x): work.
  const r = await b.choose();
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: its 5h window is only 20% used/);
  // The summary shows no fault and a pace word for it.
  const s = b.summary();
  assert.equal(s.accounts.find((a) => a.name === 'personal').fault, null);
  assert.equal(s.routing.accounts.find((a) => a.name === 'personal').word, 'behind');
  // Past 30 minutes it is stale like any account (by age, never by the 5-hour window): one probe each.
  clock.t += STALE_MS;
  await b.choose();
  assert.deepEqual(probes.sort(), ['personal', 'work']);
  assert.equal(b.evaluateNow('personal').fresh, true);
});

test('book: the pin (worker-account) overrides the policy in pickNow and choose', async () => {
  const { b } = book();
  b.note('personal', weekOnly(0.1, R7P));
  b.note('work', w(0.3, R7W, 0.1, NOW / 1000 + 3600));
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

test('book: evaluateNow carries the 5-hour picture; burn is measured; routing shows pace words, no demand level', () => {
  const { b, clock, busy } = book();
  const r5 = NOW / 1000 + 3 * 3600;
  busy.work = 1;
  b.note('work', w(0.66, R7W, 0.10, r5));
  b.note('personal', weekOnly(0.09, R7P));
  clock.t = NOW + 20 * 60_000;
  b.note('work', w(0.67, R7W, 0.20, r5));
  const e = b.evaluateNow('work');
  assert.equal(e.u5, 0.2);
  assert.equal(e.r5, r5 * 1000);
  assert.equal(e.busy, 1);
  assert.ok(Math.abs(e.burn - 0.3) < 1e-9, '10 points in 20 min = 0.3 of a window per hour');
  const s = b.summary();
  assert.equal(s.routing.level, null);
  assert.equal(s.routing.accounts.find((a) => a.name === 'work').word, 'ahead');
  assert.equal(s.routing.accounts.find((a) => a.name === 'personal').word, 'behind');
  assert.equal(b.pickNow().account, 'personal');
});

test('book: an older state file (snaps without r5/busy) loads and routes', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const p = join(mkdtempSync(join(tmpdir(), 'uiolo-')), 'accounts.json');
  writeFileSync(p, JSON.stringify({ mode: 'auto', snaps: { work: [{ ts: NOW - H, u7: 0.3, r7: R7W, u5: 0.1 }] }, usage: { work: { windows: w(0.3, R7W, 0.1, NOW / 1000 + 3600), at: NOW - 60_000 }, personal: { windows: w(0.5, R7P, 0.1, NOW / 1000 + 3600), at: NOW - 60_000 } }, sessions: {}, lastUsed: {} }));
  const { b } = book({ statePath: p });
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  assert.equal(b.evaluateNow('work').burn, null);
  assert.equal(b.pickNow().account, 'work');
});

test('book: each NEW session on an account reserves 1.5% of its 5-hour window for 5 minutes; a sticky relaunch reserves nothing', () => {
  const { b, clock } = book();
  b.note('personal', weekOnly(0.5, R7P));
  b.note('work', w(0.3, R7W, 0.88, NOW / 1000 + 3600));
  assert.equal(b.pickNow().account, 'work');
  b.setSessionAccount('s1', 'work');
  b.setSessionAccount('s1', 'work');   // the same session relaunched: no new load
  assert.equal(b.evaluateNow('work').reserved, RESERVE_PER_SESSION);
  b.setSessionAccount('s2', 'work');
  assert.equal(b.pickNow().account, 'work', '88% + 3% is under 92%');
  b.setSessionAccount('s3', 'work');
  const r = b.pickNow();
  assert.equal(r.account, 'personal', '88% + 4.5% reaches the ceiling');
  assert.match(r.reason, /counting 5% just started/);
  clock.t += RESERVE_MS + 1;
  assert.equal(b.evaluateNow('work').reserved, 0);
  assert.equal(b.pickNow().account, 'work', 'the reservation lapses');
  assert.equal(b.summary().routing.policy.rule, 'use-it-or-lose-it');
});

test('book: a NEW WORKER prefers 5-hour headroom (85 %); a phone session keeps 92 %; none under 85 % falls back (2026-12-10)', async () => {
  const { b } = book();
  // Work must be burned fast (resets in a day, 80 % unused) but its 5h window is at 88 %.
  b.note('work', w(0.2, NOW / 1000 + 86_400, 0.88, NOW / 1000 + 3600));
  b.note('personal', weekOnly(0.1, R7P));
  assert.equal(b.pickNow().account, 'work', 'a phone session: 88 % is under the 92 % ceiling');
  const c = await b.choose();
  assert.equal(c.account, 'personal', 'a worker would meet work\'s 5h limit mid-task');
  assert.match(c.reason, /work's 5h window is full \(88%.*ceiling 85%\)/);
  // Personal nearly out too: the ordinary ceilings decide rather than refusing the worker.
  b.note('personal', weekOnly(0.98, R7P));
  assert.equal((await b.choose()).account, 'work');
});
