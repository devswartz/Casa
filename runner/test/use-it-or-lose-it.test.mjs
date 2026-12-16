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
  AccountBook, BURN_HOURS, BURN_HOURS_5H, BURN_HOURS_NO_5H, COST_K, COST_PRIOR, DEFAULT_POLICY, FILL_ACCOUNT, FILL_BONUS, FILL_FLOOR, FIVE_HOUR_CEILING, PACE_SLACK, PACE_WEIGHT,
  NEAR_RESET_CEILING_MS, RESERVE_MS, RESERVE_PER_SESSION, SPREAD_FIVE_HOUR, SPREAD_HORIZON_MS, STALE_MS, TARGET_LEAD_MS, WASTE_MIN_UNUSED, WASTE_WINDOW_MS, WEEK_CEILING, WEEK_CEILING_NEAR_RESET, WEEK_S, decide, deficitOf, dur, paceOf, paceWord, policyFromEnv, pressureOf, scoreOf, urgencyOf,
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
/** Stavro: as large a week as personal, but behind a 5-hour limit (window resetting in 3 h). */
const stavro = (u7, left, u5 = 0.2, x = {}) => ev('stavro', u7, left, { u5, r5: NOW + 3 * H, ...x });

test('constants and pressure: unused week over the share of the week still to run', () => {
  assert.equal(FILL_ACCOUNT, 'work');
  assert.equal(FIVE_HOUR_CEILING, 0.92);
  assert.equal(WEEK_CEILING, 0.97);
  assert.equal(FILL_FLOOR, 0.30);
  assert.equal(FILL_BONUS, 1.5);
  assert.equal(PACE_SLACK, 0.02);
  assert.equal(PACE_WEIGHT, 1);
  assert.deepEqual({ ...BURN_HOURS }, { work: 90, stavro: 120, personal: 24 });
  assert.equal(BURN_HOURS_5H, 90);
  assert.equal(BURN_HOURS_NO_5H, 24);
  assert.equal(TARGET_LEAD_MS, 24 * H);
  assert.equal(SPREAD_FIVE_HOUR, 0.9);
  assert.equal(SPREAD_HORIZON_MS, 3 * H);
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
  // Urgency: unused x burn hours / hours left (+ pace x deficit). Half used, half a week left, 84 burn hours: 0.5.
  assert.equal(urgencyOf(0.5, NOW + WEEK / 2, NOW, 84), 0.5);
  assert.ok(Math.abs(deficitOf(0.3, NOW + WEEK / 2, NOW) - 0.2) < 1e-9, '50% of the week gone, 30% used: 20% behind');
  assert.ok(Math.abs(urgencyOf(0.3, NOW + WEEK / 2, NOW, 84, 1) - (0.7 + 0.2)) < 1e-9);
  assert.ok(Math.abs(urgencyOf(0.9, NOW + WEEK / 2, NOW, 84, 1) - 0.1) < 1e-9, 'ahead of pace: no deficit term');
  // The target: with a 24 h lead the same account has 60 h, not 84, and its pace line runs over 6 days.
  assert.ok(Math.abs(urgencyOf(0.5, NOW + WEEK / 2, NOW, 84, 0, TARGET_LEAD_MS) - 0.5 * 84 / 60) < 1e-9);
  assert.ok(Math.abs(deficitOf(0.3, NOW + WEEK / 2, NOW, TARGET_LEAD_MS) - (3.5 / 6 - 0.3)) < 1e-9);
  assert.equal(urgencyOf(0.5, NOW + 20 * H, NOW, 24, 0, TARGET_LEAD_MS), 12, 'past its target: 1 h floor, very urgent, not cut off');
  assert.equal(urgencyOf(0.5, NOW, NOW, 24), 12, 'at its reset: 1 h floor, never infinite');
  // scoreOf: a 5-hour window means the pace term and the 5h default; none means neither.
  assert.equal(scoreOf(ev('x', 0.5, WEEK / 2, { u5: 0.1, r5: NOW + H }), NOW), urgencyOf(0.5, NOW + WEEK / 2, NOW, BURN_HOURS_5H, 1, TARGET_LEAD_MS));
  assert.equal(scoreOf(ev('x', 0.3, WEEK / 2), NOW), urgencyOf(0.3, NOW + WEEK / 2, NOW, BURN_HOURS_NO_5H, 0, TARGET_LEAD_MS));
  assert.equal(dur(16 * H), '16 h');
  assert.equal(dur(6 * D + 23 * H), '6 d 23 h');
  assert.equal(dur(40 * 60_000), '40 min');
});

test("Devon's Thursday example: personal 75% resetting in 16 h vs work 50% in 6 days (ahead of its pace) -> personal, work conserved", () => {
  const r = decide([work(0.50, 6 * D, 0.10), ultra(0.75, 16 * H)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: its week resets in 16 h with 25% unused (work conserved: 50% unused, resets in 6 d; urgency 6.00 vs 0.38)');
});

test('personal (no 5h limit, burnable hard at the end) stays lowest until its reset is near; at 100% it is out', () => {
  // Idle with 5 days left: loses to a 5h account behind its pace (work 10% used, 2 of its 6 target days gone)...
  const behind = decide([work(0.10, 5 * D, 0.4), ultra(0, 5 * D)], { now: NOW });
  assert.equal(behind.account, 'work');
  assert.match(behind.reason, /^work: its week resets in 5 d with 90% unused, 23% behind its pace \(personal conserved: 100% unused, resets in 5 d; urgency 1\.08 vs 0\.25\)$/);
  // ...and even to a freshly reset one (0.62 vs 0.25: a fresh 5h week is a steady draw-down, personal can catch up later).
  assert.equal(decide([work(0.02, 7 * D - H, 0.4), ultra(0, 5 * D)], { now: NOW }).account, 'work');
  assert.equal(decide([work(0.02, 7 * D - H, 0), ultra(0.56, 38 * H)], { now: NOW }).account, 'work', 'personal 44% unused in 38 h: about 11 h flat out, not yet (0.75 vs work 0.62 x 1.5)');
  // Idle with a day left: past its target (a day before its reset), about to be wasted -> personal.
  const idle = decide([work(0.02, 7 * D - H, 0), stavro(0.02, 7 * D - 2 * H)], { now: NOW });
  assert.equal(idle.account, 'work', 'control: without personal, fresh work fills its empty 5h first');
  const late = decide([work(0.02, 7 * D - H, 0), stavro(0.02, 7 * D - 2 * H), ultra(0, 23 * H)], { now: NOW });
  assert.equal(late.account, 'personal');
  assert.match(late.reason, /^personal: its week resets in 23 h with 100% unused \(stavro conserved/);
  // Personal at 100% with 41 h left: out (its week is used), the others decide.
  const gone = decide([work(0.02, 7 * D - H, 0.5), stavro(0.70, 38 * H), ev('personal', 1, 41 * H, { u5: null, r5: null })], { now: NOW });
  assert.equal(gone.account, 'stavro');
  assert.throws(() => decide([ev('personal', 1, 41 * H, { u5: null, r5: null }), hard('work', 'has no token on this PC')], { now: NOW }), /personal's week is nearly used \(100%, ceiling 97%\)/);
});

test("Devon's 2026-12-16 case: work just reset (2% used, 7 d left, 5h nearly empty) vs stavro 70% used with 38 h left -> stavro", () => {
  const gone = hard('personal', 'has used its week (100%), resets in 41 h');
  // Target a day before each reset: work 0.98 x 90 / 143 h = 0.62 (a fresh week: no urgency);
  // stavro 0.30 x 120 / 14 h + 20% behind its pace = 2.77.
  for (const u5 of [0, 0.1, 0.29, 0.41]) {
    const r = decide([work(0.02, 7 * D - H, u5), stavro(0.70, 38 * H), gone], { now: NOW });
    assert.equal(r.account, 'stavro', `work 5h at ${u5}`);
  }
  assert.equal(decide([work(0.02, 7 * D - H, 0), stavro(0.70, 38 * H), gone], { now: NOW }).reason,
    'stavro: its week resets in 38 h with 30% unused, 20% behind its pace (work conserved: 98% unused, resets in 6 d 23 h; urgency 2.77 vs 0.62)');
  // Before 2026-12-16 the pressure ratio (0.99x vs 1.33x) plus work's 1.5x fill bonus (1.48) gave it to work whenever its 5h was under 30%.
  assert.ok(pressureOf(0.02, NOW + 7 * D - H, NOW) * FILL_BONUS > pressureOf(0.70, NOW + 38 * H, NOW));
  // The live reading (CT105 accounts-state.json, 2026-12-16 19:36Z): work 8% / 6 d 20 h / 5h 51%, stavro 72% / 36 h / 5h 19%.
  const live = decide([work(0.08, 164.4 * H, 0.51), stavro(0.72, 36.4 * H, 0.19), gone], { now: NOW });
  assert.equal(live.account, 'stavro');
  assert.match(live.reason, /^stavro: its week resets in 36 h with 28% unused, 19% behind its pace \(work conserved: 92% unused, resets in 6 d 20 h; urgency 2\.90 vs 0\.59\)$/);
  // Stavro's 5h full: the hard gate still sends it to work.
  assert.equal(decide([work(0.02, 7 * D - H, 0), stavro(0.70, 38 * H, 0.95), gone], { now: NOW }).account, 'work');
});

test('work 80% used 6 days into its week vs stavro fresh -> work (behind its pace); 80% used 1 day in -> stavro', () => {
  const fresh = stavro(0.02, 7 * D - H, 0.1);
  // 20% unused at 24 h: at its target already (1 h floor), about to be wasted; stavro fresh: 0.98 x 120 / 143 = 0.82.
  const r = decide([work(0.80, D, 0.4), fresh], { now: NOW });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: its week resets in 24 h with 20% unused, 20% behind its pace \(stavro conserved: 98% unused, resets in 6 d 23 h; urgency 18\.20 vs 0\.82\)$/);
  // Far ahead of its pace (20% left for 6 days): no bonus even with an empty 5h -> stavro.
  assert.equal(decide([work(0.80, 6 * D, 0), fresh], { now: NOW }).account, 'stavro');
  // Both freshly reset, work's 5h empty: a near tie (0.62 x 1.5 = 0.93 vs 0.82), the soft fill preference -> work; 5h half used -> stavro.
  assert.equal(decide([work(0.02, 7 * D - H, 0), fresh], { now: NOW }).account, 'work');
  assert.equal(decide([work(0.02, 7 * D - H, 0.5), fresh], { now: NOW }).account, 'stavro');
});

test("near tie with work's 5h window empty -> work (the soft bonus); work's 5h half used -> stavro", () => {
  // Both on their pace lines (half of the 6 days to target gone), 72 h to target: work 0.50 x 90 / 72 = 0.63, stavro 0.51 x 120 / 72 = 0.86.
  const r = decide([work(0.50, 4 * D, 0), stavro(0.49, 4 * D)], { now: NOW });
  assert.equal(r.account, 'work');
  assert.equal(r.reason, 'work: its 5h window is empty and its week is on pace, so work fills it first (urgency 0.63 vs stavro 0.86)');
  assert.match(decide([work(0.50, 4 * D, 0.12), stavro(0.49, 4 * D)], { now: NOW }).reason, /^work: its 5h window is only 12% used/);
  assert.equal(decide([work(0.50, 4 * D, 0.5), stavro(0.49, 4 * D)], { now: NOW }).account, 'stavro');
  // No bonus when work's own week is ahead of its pace line, even with an empty 5h window.
  assert.equal(decide([work(0.60, 4 * D, 0), stavro(0.49, 4 * D)], { now: NOW }).account, 'stavro');
  // None while stavro is behind its pace (it cannot catch up later; work has time).
  assert.equal(decide([work(0.50, 4 * D, 0), stavro(0.44, 4 * D)], { now: NOW }).account, 'stavro');
  // A 5-hour window that has reset counts as empty.
  assert.equal(decide([work(0.50, 4 * D, 0.95, { r5: NOW - 60_000 }), stavro(0.49, 4 * D)], { now: NOW }).account, 'work');
});

test("Devon's 2026-12-10 case: personal 9% unused resetting in 9 h vs work 3% used with 6 days left, 5h 1% -> personal (a soon-to-reset allowance is never wasted)", () => {
  const evs = [work(0.03, 6 * D, 0.01), ultra(0.91, 9 * H)];
  const r = decide(evs, { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: its week resets in 9 h with 9% unused (work conserved: 97% unused, resets in 6 d; urgency 2.16 vs 0.86)');
  // Outside the 24 h window personal (22% unused in 25 h) waits an hour more; work is 14% behind its pace.
  assert.equal(decide([work(0.03, 6 * D, 0.01), ultra(0.78, 25 * H)], { now: NOW }).reason, 'work: resets in 6 d with 97% unused, 14% behind its pace; personal conserved (urgency 0.86 vs personal 5.28)');
  assert.equal(decide([work(0.03, 6 * D, 0.01), ultra(0.78, 25 * H)], { now: NOW }).account, 'work');
  // 2% or less unused at personal's reset is not worth it.
  assert.equal(decide([work(0.45, 4 * D, 0), ultra(0.981, 3 * H)], { now: NOW }).account, 'work');
  // Configurable: a 6 h waste window gives it back to work at 9 h.
  assert.equal(decide(evs, { now: NOW, policy: policyFromEnv({ CASA_ACCOUNT_WASTE_H: '6' }) }).account, 'work');
  // With work's 5h busy too.
  assert.equal(decide([work(0.03, 6 * D, 0.6), ultra(0.91, 9 * H)], { now: NOW }).account, 'personal');
});

test('burn hours and pace weight are configurable (env; `burnHours` on an account in the runner config)', () => {
  const logs = [];
  const p = policyFromEnv({ CASA_ACCOUNT_BURN_H: 'work=40,stavro=160,bad name=3,x=0', CASA_ACCOUNT_BURN_H_5H: '50', CASA_ACCOUNT_BURN_H_NO5H: '10', CASA_ACCOUNT_PACE_WEIGHT: '2', CASA_ACCOUNT_PACE_SLACK: '5' }, (m) => logs.push(m));
  assert.deepEqual({ ...p.burnHours }, { work: 40, stavro: 160, personal: 24 });
  assert.equal(p.burnHours5h, 50);
  assert.equal(p.burnHoursNo5h, 10);
  assert.equal(p.paceWeight, 2);
  assert.equal(p.paceSlack, 0.05);
  assert.equal(logs.length, 2, logs.join('\n'));
  // Work at 40 burn hours is less urgent than stavro fresh at 160: the fill bonus no longer covers it.
  const evs = [work(0.02, 7 * D - H, 0), stavro(0.02, 7 * D - 2 * H, 0.1)];
  assert.equal(decide(evs, { now: NOW }).account, 'work');
  assert.equal(decide(evs, { now: NOW, policy: p }).account, 'stavro');
});

test('near its reset (< 12 h) an account may use its week up to 99.5%; the 5h ceiling still applies', () => {
  // Personal 98% used resetting in 3 h: over the usual 97%, under 99.5% this close -> it takes the session.
  const r = decide([work(0.5, 4 * D, 0.5), ultra(0.98, 3 * H)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: resets in 3 h with 2% unused, wasting it otherwise, its ceiling raised to 99.5% this close to its reset; work conserved (urgency 0.48 vs work 0.63)');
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
  assert.equal(a.reason, 'work: personal has no token on this PC, so work (its week resets in 3 d with 70% unused, 37% behind its pace)');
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
  // 28% + 3% reserved is over the 30% floor: no bonus, so the near tie goes to stavro.
  assert.equal(decide([work(0.50, 4 * D, 0.28), stavro(0.49, 4 * D)], { now: NOW }).account, 'work');
  assert.equal(decide([work(0.50, 4 * D, 0.28, { reserved: 0.03 }), stavro(0.49, 4 * D)], { now: NOW }).account, 'stavro');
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
  const p = policyFromEnv({ CASA_ACCOUNT_5H_CEILING: '80', CASA_ACCOUNT_WEEK_CEILING: '0.9', CASA_ACCOUNT_RESERVE: '2', CASA_ACCOUNT_RESERVE_MIN: '10', CASA_ACCOUNT_5H_FLOOR: '50', CASA_ACCOUNT_FILL_BONUS: '2' }, (m) => logs.push(m));
  assert.deepEqual({ ...p }, { ...DEFAULT_POLICY, fiveHourCeiling: 0.8, weekCeiling: 0.9, reservePerSession: 0.02, reserveMs: 10 * 60_000, fillFloor: 0.5, fillBonus: 2 });
  assert.deepEqual(logs, []);
  const q = policyFromEnv({ CASA_ACCOUNT_5H_CEILING: 'lots', CASA_ACCOUNT_FILL: 'Bad Name', CASA_ACCOUNT_FILL_BONUS: '0.5' }, (m) => logs.push(m));
  assert.equal(q.fiveHourCeiling, FIVE_HOUR_CEILING);
  assert.equal(q.fill, 'work');
  assert.equal(q.fillBonus, FILL_BONUS);
  assert.equal(logs.length, 3);
  assert.equal(decide([work(0.3, 3 * D, 0.85), ultra(0.1, 6 * D)], { now: NOW, policy: p }).account, 'personal', '85% is over an 80% ceiling');
  // (Under the default spread, 85% + a session's cost for 3 h passes the 90% line and personal has room: personal.)
  assert.equal(decide([work(0.3, 3 * D, 0.85), ultra(0.1, 6 * D)], { now: NOW }).account, 'personal');
  assert.equal(decide([work(0.3, 3 * D, 0.85), ultra(0.1, 6 * D)], { now: NOW, policy: OLD_SPREAD }).account, 'work');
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
/** The spread line before the 2026-12-16 tuning (its cap within 2 h): the gate and reservation tests sit near a 5h ceiling, where today's line (90 % within 3 h) would already spread. */
const OLD_SPREAD = { spreadFiveHour: 1, spreadHorizonMs: 2 * H };
function book({ busy = {}, statePath = null, probe, policy } = {}) {
  const clock = { t: NOW };
  const probes = [];
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    readToken: (n) => tok(n === 'work' ? 'W' : 'P'), statePath, now: () => clock.t,
    busy: (n) => busy[n] ?? 0,
    ...(policy ? { policy: { ...DEFAULT_POLICY, ...policy } } : {}),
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
  // Work (40% unused in 60 h to its target: 0.60) vs personal (90% unused, 6 days left, no 5-hour limit: 0.18): work.
  const r = await b.choose();
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: its week resets in 3 d 12 h with 40% unused \(personal conserved: 90% unused, resets in 6 d; urgency 0\.60 vs 0\.18\)$/);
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
  const { b, clock, busy } = book({ policy: OLD_SPREAD });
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
  // Ahead of its pace, work still has the more urgent week (33% unused in 60 h to its target: 0.50)
  // than personal (91% unused, 6 days left, burnable hard at the end: 0.18).
  assert.equal(b.pickNow().account, 'work');
  // Today's spread line: 20% + 0.3 an hour for 3 h passes 90%, and personal has room.
  b.policy = { ...DEFAULT_POLICY };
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
  const { b, clock } = book({ policy: OLD_SPREAD });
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
  const { b } = book({ policy: OLD_SPREAD });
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
