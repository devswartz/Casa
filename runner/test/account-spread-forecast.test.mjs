/*
 * Never block (Devon, 2026-12-16): SPREAD keeps 5-hour headroom (a 5h account that would reach its cap
 * soon at its load goes last while another account has room), and the CAPACITY FORECAST warns days
 * ahead when the recent burn would run every account dry (or past what their 5-hour limits can take)
 * before a reset brings relief. Also the snapshot thinning the forecast's rate depends on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountBook, DEFAULT_POLICY, FORECAST_ALERT_EVERY_MS, FORECAST_HORIZON_MS, FORECAST_RATE_MS, SNAP_FULL_MS, SNAP_THIN_MS, decide, forecastOf, policyFromEnv, thinSnaps } from '../src/accounts.mjs';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 11, 16, 18, 0);
const ev = (name, u7, left, x = {}) => ({ name, hard: false, fresh: true, u7, resets: NOW + left, why: `is at ${Math.round(u7 * 100)}% of its week`, ...x });
const work = (u7, left, u5, x = {}) => ev('work', u7, left, { u5, r5: NOW + 3 * H, ...x });
const stavro = (u7, left, u5, x = {}) => ev('stavro', u7, left, { u5, r5: NOW + 3 * H, ...x });
const ultra = (u7, left) => ev('personal', u7, left, { u5: null, r5: null });

test('spread: a 5h account that would reach its cap soon at its load goes last while another has room', () => {
  // Stavro is the most urgent (70% used... no: 30% used, 38 h left, behind its pace) but its 5h window is at
  // 70% with 4 sessions busy: 70% + 5 x 5% x 3 h = 145% (past the 90% spread line) -> the session goes to work (10% of its 5h used).
  const evs = [work(0.10, 6 * D, 0.10), stavro(0.30, 38 * H, 0.70, { busy: 4 })];
  const r = decide(evs, { now: NOW });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: stavro's 5h window is 70% used and would reach 145% soon at its load, so the load spreads to work \(its week resets in 6 d with 90% unused/);
  // Idle there, the same 70% is fine (70% + 1 x 5% x 3 h = 85%): stavro, the urgent one.
  assert.equal(decide([work(0.10, 6 * D, 0.10), stavro(0.30, 38 * H, 0.70)], { now: NOW }).account, 'stavro');
  // A measured burn counts too (20 points an hour: 70% + 60%).
  assert.equal(decide([work(0.10, 6 * D, 0.10), stavro(0.30, 38 * H, 0.70, { burn: 0.2 })], { now: NOW }).account, 'work');
  // Its window resets in 30 min: only that half hour counts (70% + 5 x 5% x 0.5 = 82.5%), so stavro.
  assert.equal(decide([work(0.10, 6 * D, 0.10), stavro(0.30, 38 * H, 0.70, { busy: 4, r5: NOW + 30 * 60_000 })], { now: NOW }).account, 'stavro');
  // Personal (no 5-hour window) always has room: a hot stavro yields to it.
  assert.equal(decide([stavro(0.30, 38 * H, 0.70, { busy: 4 }), ultra(0.2, 4 * D)], { now: NOW }).account, 'personal');
  // Both 5h accounts hot and nothing else: no spread, the usual order (never refuse on a projection).
  assert.equal(decide([work(0.10, 6 * D, 0.80, { busy: 4 }), stavro(0.30, 38 * H, 0.70, { busy: 4 })], { now: NOW }).account, 'stavro');
  // Configurable: spread at 90% within 1 h (70% + 1 x 5% x 1 h = 75%: still fine; 4 busy: 95% -> spread).
  const p = policyFromEnv({ CASA_ACCOUNT_SPREAD_5H: '90', CASA_ACCOUNT_SPREAD_H: '1' });
  assert.equal(p.spreadFiveHour, 0.9);
  assert.equal(p.spreadHorizonMs, H);
  assert.equal(decide([work(0.10, 6 * D, 0.10), stavro(0.30, 38 * H, 0.70)], { now: NOW, policy: p }).account, 'stavro');
  assert.equal(decide([work(0.10, 6 * D, 0.10), stavro(0.30, 38 * H, 0.70, { busy: 4 })], { now: NOW, policy: p }).account, 'work');
});

test('forecastOf: no warning while the burn fits; allowance runs dry; demand past the 5-hour limits', () => {
  const acc = (name, allowance, u7, left, rate, burnH) => ({ name, allowance, u7, resets: NOW + left, rate, burnH });
  // Calm: 0.01 work-weeks an hour for 3 days is 0.72 of the 3.9 left.
  const ok = forecastOf([acc('work', 1, 0.5, 5 * D, 0.005, 90), acc('personal', 3, 0.5, 2 * D, 0.005, 24)], NOW);
  assert.equal(ok.warn, false);
  assert.equal(ok.why, null);
  assert.ok(Math.abs(ok.remaining - 2) < 1e-9);
  assert.equal(ok.horizonMs, FORECAST_HORIZON_MS);
  // Overuse: 0.03 an hour, 1.1 left, no reset within the horizon -> dry after ~37 h; relief = the first reset after.
  const dry = forecastOf([acc('spare', 1, 0.8, 5 * D, 0.015, 24), acc('personal', 3, 0.7, 4 * D, 0.015, 24)], NOW);
  assert.equal(dry.warn, true);
  assert.equal(dry.why, 'allowance');
  assert.equal(dry.runsOutAt, NOW + 36 * H);
  assert.deepEqual(dry.relief, { name: 'personal', at: NOW + 4 * D });
  // The same burn on a large and a small 5h account: once the large one is dry, work's 5-hour limit
  // (1/90 of its week an hour) cannot carry it, with allowance left -> 'rate', sooner.
  const slow = forecastOf([acc('work', 1, 0.8, 5 * D, 0.015, 90), acc('personal', 3, 0.7, 4 * D, 0.015, 24)], NOW);
  assert.equal(slow.why, 'rate');
  assert.ok(slow.runsOutAt < dry.runsOutAt);
  assert.ok(dry.shortBy > 0);
  // A reset inside the horizon refills: 0.35 left at 0.03 an hour lasts 11 h, and personal resets in 10 h.
  assert.equal(forecastOf([acc('spare', 1, 0.8, 5 * D, 0.015, 24), acc('personal', 3, 0.95, 10 * H, 0.015, 24)], NOW, { horizonMs: 30 * H }).warn, false);
  assert.equal(forecastOf([acc('spare', 1, 0.8, 5 * D, 0.015, 24), acc('personal', 3, 0.95, 4 * D, 0.015, 24)], NOW, { horizonMs: 30 * H }).runsOutAt, NOW + 11 * H);
  // Rate: plenty of allowance on two 5h accounts, but 0.06 an hour is past 1/90 + 3/120 = 0.036 -> sessions would block now.
  const rate = forecastOf([acc('work', 1, 0, 5 * D, 0.03, 90), acc('stavro', 3, 0, 5 * D, 0.03, 120)], NOW);
  assert.equal(rate.why, 'rate');
  assert.equal(rate.runsOutAt, NOW);
  // An account with no reading (rate null) adds room, no demand.
  assert.equal(forecastOf([acc('work', 1, 0.5, 5 * D, null, 90)], NOW).rate, 0);
});

test('book: forecast() measures the burn, warns, and alerts (once per 12 h) only once a day of readings backs it', () => {
  const clock = { t: NOW };
  let changed = 0;
  const logs = [];
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p', allowance: 3 }, { name: 'work', tokenFile: '/w' }],
    readToken: (n) => 'sk-ant-oat01-' + (n === 'work' ? 'W' : 'P').repeat(40), statePath: null, now: () => clock.t,
    busy: () => 0, changed: () => { changed += 1; }, log: (m) => logs.push(m),
  });
  const R7W = (NOW + 6 * D) / 1000;
  const R7P = (NOW + 5 * D) / 1000;
  const read = (i) => {
    b.note('work', { five_hour: { utilization: 0.3, resetsAt: clock.t / 1000 + 3600 }, seven_day: { utilization: 0.1 + 0.02 * i, resetsAt: R7W } });
    b.note('personal', { seven_day: { utilization: 0.1 + 0.02 * i, resetsAt: R7P } });
  };
  read(0);
  assert.equal(b.forecast(), null, 'under 2 h of readings: no forecast');
  for (let i = 1; i <= 12; i += 1) { clock.t = NOW + i * H; read(i); }
  // 2 points an hour on each: 0.02 + 0.06 = 0.08 work-weeks an hour (1.92 a day) against 0.66 + 1.98 left.
  // Personal (resetting first) carries it for a day; then work alone cannot take 0.08 an hour under its
  // 5-hour limit, with allowance left: sessions would block ('rate').
  const f = b.forecast();
  assert.equal(f.warn, true);
  assert.equal(f.why, 'rate');
  assert.equal(f.runs_out_at, NOW + 36 * H);
  assert.equal(f.rate_per_day, 1.92);
  assert.equal(f.remaining, 2.64);
  assert.equal(f.unit, 'work-weeks');
  assert.equal(f.horizon_h, 72);
  assert.equal(f.alert, null, '12 h of readings is not a trend: no alert (no push) yet');
  assert.match(f.text, /^At the last 12 h's burn \(1\.92 work-weeks a day\) demand outpaces what the accounts with room can take per hour \(their 5-hour limits\) in 24 h, 3 d 12 h before personal resets: sessions would block \(2\.64 work-weeks left across accounts\)$/);
  assert.deepEqual(f.accounts.map((a) => a.name).sort(), ['personal', 'work']);
  for (let i = 13; i <= 24; i += 1) { clock.t = NOW + i * H; read(i); }
  const changedBefore = changed;
  const a = b.forecast().alert;
  assert.ok(a, 'a day of readings: the alert');
  assert.equal(a.fresh, false, 'it was raised (and casa told) by the reading that crossed the day');
  assert.ok(changed >= 1 && changed === changedBefore);
  assert.equal(logs.filter((m) => m.startsWith('accounts: capacity warning:')).length, 1);
  assert.deepEqual(b.summary().forecast.alert, { id: a.id, at: a.at, text: b.forecast().text });
  // Still warning 6 h later: the same alert (no second push).
  clock.t += 6 * H;
  assert.equal(b.forecast().alert.id, a.id);
  // 12 h after it: a new one.
  clock.t = a.at + FORECAST_ALERT_EVERY_MS;
  const a2 = b.forecast().alert;
  assert.notEqual(a2.id, a.id);
  assert.equal(a2.fresh, true);
});

test('book: no warning at a calm burn; forecast horizon and rate window from the env', () => {
  const clock = { t: NOW };
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    readToken: (n) => 'sk-ant-oat01-' + (n === 'work' ? 'W' : 'P').repeat(40), statePath: null, now: () => clock.t, busy: () => 0,
  });
  for (let i = 0; i <= 30; i += 1) {
    clock.t = NOW + i * H;
    b.note('work', { five_hour: { utilization: 0.1, resetsAt: clock.t / 1000 + 3600 }, seven_day: { utilization: 0.2 + 0.002 * i, resetsAt: (NOW + 6 * D) / 1000 } });
    b.note('personal', { seven_day: { utilization: 0.2 + 0.002 * i, resetsAt: (NOW + 5 * D) / 1000 } });
  }
  const f = b.forecast();
  assert.equal(f.warn, false);
  assert.equal(f.alert, null);
  assert.equal(f.text, null);
  assert.equal(b.summary().forecast.warn, false);
  const logs = [];
  const p = policyFromEnv({ CASA_ACCOUNT_FORECAST_H: '48', CASA_ACCOUNT_FORECAST_RATE_H: '24', CASA_ACCOUNT_ALLOWANCE: 'work=1,stavro=2.5,big=0' }, (m) => logs.push(m));
  assert.equal(p.forecastHorizonMs, 48 * H);
  assert.equal(p.forecastRateMs, 24 * H);
  assert.deepEqual({ ...p.allowance }, { work: 1, stavro: 2.5, personal: 2 });
  assert.deepEqual([...p.allowanceSet], ["work", "stavro"]);
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.equal(DEFAULT_POLICY.forecastRateMs, FORECAST_RATE_MS);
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
